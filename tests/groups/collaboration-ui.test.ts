// @vitest-environment jsdom
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { api, ApiError, write } from "../../src/client-api";
import { agentEnvelope } from "../../src/shared/collaboration";
import { GroupRoomView } from "../../src/components/GroupChats";
import { GroupCreate } from "../../src/components/GroupCreate";
import { RoutineResults } from "../../src/components/RoutineResults";
import { AgentExchange } from "../../src/components/AgentExchange";
import { defaultPreferences, type Bootstrap } from "../../src/shared/types";
import { click, mountRoot, renderedProps, stubMatchMedia, typeInto } from "../ui-harness";
import { FakeEventSource } from "../fake-event-source";
import { GROUP_FALLBACK_POLL_MS, GROUPS_EVENT } from "../../src/app/use-session";
vi.mock("../../src/client-api", async (original) =>
  (await import("../helpers/request-mock")).withRequest(
    await (async (original) => ({
      ...(await original<typeof import("../../src/client-api")>()),
      api: vi.fn(),
      write: vi.fn(),
    }))(original),
  ),
);
let root: Root, container: HTMLDivElement;
const bootstrap = {
  user: { id: "one" },
  bots: [
    { id: "ranch", name: "Ranch hand" },
    { id: "planner", name: "Planner" },
  ],
  preferences: defaultPreferences,
  connection: { connected: true },
} as Bootstrap;
const room = {
  room_id: "room",
  name: "Weekend plans",
  members: [
    { member_id: "ranch", profile: "ranch", handle: "ranch", display_name: "Ranch hand" },
    { member_id: "planner", profile: "planner", handle: "planner", display_name: "Planner" },
  ],
};
const onChanged = vi.fn();
const view = (props: Partial<Parameters<typeof GroupRoomView>[0]> = {}) =>
  createElement(GroupRoomView, { bootstrap, roomId: "room", canSend: true, onChanged, ...props });
beforeEach(() => {
  onChanged.mockReset();
  localStorage.clear();
  vi.mocked(api).mockReset();
  vi.mocked(write).mockReset();
  vi.useFakeTimers();
  ({ container, root } = mountRoot());
  HTMLDialogElement.prototype.showModal = vi.fn();
  HTMLDialogElement.prototype.close = vi.fn();
});
it("renders bot envelopes, multiline and legacy deliveries while preserving attributed human text", async () => {
  for (const text of [
    "Message from 🤖 Planner (@planner): Bring water\nand a picnic",
    "[Message from agent 'planner'] Bring water",
  ]) {
    expect(agentEnvelope({ role: "user", text })?.text).toContain("Bring water");
  }
  expect(
    agentEnvelope({ role: "user", text: "I got a Message from 🤖 Planner: yesterday" }),
  ).toBeNull();
  expect(
    agentEnvelope({
      role: "user",
      text: "Message from 🤖 Planner: I wrote this",
      sender: { id: "one", name: "One" },
    }),
  ).toBeNull();
  await act(async () =>
    root.render(
      createElement(AgentExchange, {
        message: {
          id: "agent",
          role: "user",
          text: "Message from 🤖 Planner (@planner): Bring water",
        },
        recipient: "Ranch hand",
      }),
    ),
  );
  expect(container.textContent).toContain("Planner → Ranch hand");
  expect(container.textContent).toContain("Bring water");
});
it("reads a notification-selected routine history and displays the saved output", async () => {
  vi.mocked(api).mockImplementation(async (path) =>
    path === "/routines"
      ? [{ id: "morning", botId: "ranch", name: "Morning check" }]
      : path.endsWith("/results")
        ? [{ id: "run-one", title: "Morning", previewOnly: false }]
        : {
            messages: [
              { id: "reply", role: "assistant", text: "The north gate battery needs replacing." },
            ],
            previewOnly: false,
          },
  );
  await act(async () =>
    root.render(
      createElement(RoutineResults, { botId: "ranch", routineId: "morning", onClose: vi.fn() }),
    ),
  );
  expect(api).toHaveBeenCalledWith(
    "/bots/ranch/routines/morning/results/run-one",
    expect.anything(),
  );
  expect(container.textContent).toContain("north gate battery");
  expect(container.querySelector("h2")?.textContent).toBe("Morning check results");
});
it("keeps routine history readable when the routine-name lookup fails", async () => {
  vi.mocked(api).mockImplementation(async (path) => {
    if (path === "/routines") throw new Error("Names unavailable");
    return path.endsWith("/results")
      ? [{ id: "run-one", title: "Morning", previewOnly: false }]
      : {
          messages: [{ id: "reply", role: "assistant", text: "The gate is closed." }],
          previewOnly: false,
        };
  });
  await act(async () =>
    root.render(
      createElement(RoutineResults, { botId: "ranch", routineId: "morning", onClose: vi.fn() }),
    ),
  );
  expect(container.querySelector("h2")?.textContent).toBe("Routine results");
  expect(container.textContent).toContain("The gate is closed.");
  expect(container.querySelector('[role="alert"]')).toBeNull();
});
it("keeps an explicitly opened resultId selected even when it is absent from the recent results list", async () => {
  vi.mocked(api).mockImplementation(async (path) =>
    path === "/routines"
      ? [{ id: "morning", botId: "ranch", name: "Morning check" }]
      : path.endsWith("/results")
        ? [
            { id: "run-new", title: "Newest", previewOnly: false },
            { id: "run-prev", title: "Previous", previewOnly: false },
          ]
        : path.endsWith("/results/saved-old")
          ? {
              messages: [{ id: "old-msg", role: "assistant", text: "Saved older output." }],
              previewOnly: false,
            }
          : {
              messages: [{ id: "new-msg", role: "assistant", text: "Newest output." }],
              previewOnly: false,
            },
  );
  await act(async () =>
    root.render(
      createElement(RoutineResults, {
        botId: "ranch",
        routineId: "morning",
        resultId: "saved-old",
        onClose: vi.fn(),
      }),
    ),
  );
  expect(api).toHaveBeenCalledWith(
    "/bots/ranch/routines/morning/results/saved-old",
    expect.anything(),
  );
  const select = container.querySelector<HTMLSelectElement>("select");
  expect(select?.value).toBe("saved-old");
  expect(Array.from(select?.options ?? []).some((opt) => opt.value === "saved-old")).toBe(true);
  expect(container.textContent).toContain("Saved older output.");
  expect(container.textContent).not.toContain("Newest output.");
});
it("reports a saved routine output as a notice, not an error", async () => {
  vi.mocked(api).mockImplementation(async (path) =>
    path === "/routines"
      ? [{ id: "morning", botId: "ranch", name: "Morning check" }]
      : path.endsWith("/results")
        ? [{ id: "run-one", title: "Morning", previewOnly: false }]
        : {
            messages: [
              { id: "reply", role: "assistant", text: "The north gate battery needs replacing." },
            ],
            previewOnly: false,
          },
  );
  vi.mocked(write).mockResolvedValueOnce({});
  await act(async () =>
    root.render(
      createElement(RoutineResults, { botId: "ranch", routineId: "morning", onClose: vi.fn() }),
    ),
  );
  await click("Save output");
  expect(write).toHaveBeenCalledWith(
    "/saved",
    expect.objectContaining({
      kind: "routine",
      botId: "ranch",
      routineId: "morning",
      resultId: "run-one",
    }),
  );
  expect(container.querySelector('[role="status"].form-notice')?.textContent).toBe(
    "Saved to your saved items.",
  );
  expect(container.querySelector('[role="alert"]')).toBeNull();
  vi.mocked(write).mockRejectedValueOnce(new Error("Could not save."));
  await click("Save output");
  expect(container.querySelector('[role="alert"].form-error')?.textContent).toBe("Could not save.");
  expect(container.textContent).not.toContain("Saved to your saved items.");
});
it("restores an uncertain group send and retries the exact same saved request after refresh", async () => {
  const pending = {
    requestId: crypto.randomUUID(),
    threadId: crypto.randomUUID(),
    text: "Plan Saturday",
  };
  const key = "agent-interface:group-send:one:room";
  localStorage.setItem(key, JSON.stringify(pending));
  vi.mocked(api).mockImplementation(async (path) =>
    path === "/groups"
      ? { supported: true, canSend: true, rooms: [room] }
      : {
          state: { room, driver_status: { working: false, blocked: false, pending_actions: [] } },
          events: [],
          cursor: 0,
          has_more: false,
        },
  );
  vi.mocked(write)
    .mockRejectedValueOnce(new Error("Connection lost"))
    .mockResolvedValue({ accepted: true });
  await act(async () => root.render(view()));
  await click("Retry same saved message");
  expect(write).toHaveBeenLastCalledWith("/groups/room/messages", pending);
  expect(localStorage.getItem(key)).toBe(JSON.stringify(pending));
  await act(async () => vi.advanceTimersByTimeAsync(15000));
  expect(write).toHaveBeenCalledTimes(1);
  await click("Retry same saved message");
  expect(write).toHaveBeenLastCalledWith("/groups/room/messages", pending);
  expect(localStorage.getItem(key)).toBeNull();
});
it("disables creation and sending when native group coordinator is unavailable", async () => {
  vi.mocked(api).mockImplementation(async () => ({
    state: { room, driver_status: { working: false, blocked: false, pending_actions: [] } },
    events: [],
    cursor: 0,
    has_more: false,
  }));
  await act(async () =>
    root.render(view({ canSend: false, reason: "Coordinator is unavailable." })),
  );
  expect(container.textContent).toContain("Coordinator is unavailable.");
  expect(container.querySelector<HTMLTextAreaElement>("#group-message")?.disabled).toBe(true);
  await act(async () =>
    root.render(
      createElement(GroupCreate, {
        bootstrap,
        canSend: false,
        onClose: vi.fn(),
        onCreated: vi.fn(),
      }),
    ),
  );
  await typeInto(
    container.querySelector<HTMLInputElement>(".group-create input:not([type=checkbox])")!,
    "Garden crew",
  );
  for (const box of container.querySelectorAll<HTMLInputElement>(
    ".group-create input[type=checkbox]",
  ))
    await act(async () => box.click());
  expect(
    Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent === "Create group",
    )?.disabled,
  ).toBe(true);
  expect(write).not.toHaveBeenCalled();
});
it("keeps a saved group creation until the server answers, and retries the same request", async () => {
  const saved = {
    requestId: crypto.randomUUID(),
    name: "Garden crew",
    botIds: ["ranch", "planner"],
  };
  localStorage.setItem("agent-interface:group-create:one", JSON.stringify(saved));
  const onCreated = vi.fn();
  vi.mocked(write)
    .mockRejectedValueOnce(new Error("Connection lost"))
    .mockResolvedValue({ room: { ...room, room_id: saved.requestId, name: "Garden crew" } });
  await act(async () =>
    root.render(
      createElement(GroupCreate, { bootstrap, canSend: true, onClose: vi.fn(), onCreated }),
    ),
  );
  expect(container.textContent).toContain("Finish creating group");
  expect(container.textContent).toContain("Garden crew · 2 assistants");
  await click("Retry saved group request");
  expect(write).toHaveBeenLastCalledWith("/groups", saved);
  expect(localStorage.getItem("agent-interface:group-create:one")).toBe(JSON.stringify(saved));
  expect(container.querySelector('[role="alert"]')?.textContent).toContain(
    "Retry the saved request to check this room",
  );
  expect(onCreated).not.toHaveBeenCalled();
  await click("Retry saved group request");
  expect(write).toHaveBeenLastCalledWith("/groups", saved);
  expect(write).toHaveBeenCalledTimes(2);
  expect(localStorage.getItem("agent-interface:group-create:one")).toBeNull();
  expect(onCreated).toHaveBeenCalledWith(expect.objectContaining({ room_id: saved.requestId }));
});
it("WEB-22: explains blocked storage without claiming a saved request and keeps a stable id on recovery", async () => {
  const onCreated = vi.fn();
  vi.mocked(write).mockResolvedValue({
    room: { ...room, room_id: "recovered-room", name: "Barn crew" },
  });
  await act(async () =>
    root.render(
      createElement(GroupCreate, { bootstrap, canSend: true, onClose: vi.fn(), onCreated }),
    ),
  );
  await typeInto(
    container.querySelector<HTMLInputElement>(".group-create input:not([type=checkbox])")!,
    "Barn crew",
  );
  const boxes = [
    ...container.querySelectorAll<HTMLInputElement>(".group-create input[type=checkbox]"),
  ];
  await act(async () => boxes[0]!.click());
  await act(async () => boxes[1]!.click());

  const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new DOMException("Quota exceeded", "QuotaExceededError");
  });
  try {
    await click("Create group");
    expect(write).not.toHaveBeenCalled();
    const alert = container.querySelector('[role="alert"]')?.textContent ?? "";
    expect(alert).toContain("Couldn't save this request in your browser");
    expect(alert).not.toContain("Retry the saved request");
    expect(
      container.querySelector<HTMLInputElement>(".group-create input:not([type=checkbox])")!.value,
    ).toBe("Barn crew");
  } finally {
    setItem.mockRestore();
  }

  // Once storage recovers, retrying persists and posts with a valid requestId.
  await click("Create group");
  expect(write).toHaveBeenCalledTimes(1);
  const sent = vi.mocked(write).mock.calls[0]![1] as { requestId: string; name: string };
  expect(sent.requestId).toMatch(/^[0-9a-f-]{36}$/);
  expect(sent.name).toBe("Barn crew");
  expect(onCreated).toHaveBeenCalledWith(expect.objectContaining({ room_id: "recovered-room" }));
});
it("creates a group from a name and two to six assistants, then hands the new room back", async () => {
  const onCreated = vi.fn();
  vi.mocked(write).mockResolvedValue({
    room: { ...room, room_id: "new-room", name: "Garden crew" },
  });
  await act(async () =>
    root.render(
      createElement(GroupCreate, { bootstrap, canSend: true, onClose: vi.fn(), onCreated }),
    ),
  );
  const submit = () =>
    Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent === "Create group",
    )!;
  expect(submit().disabled).toBe(true);
  await typeInto(
    container.querySelector<HTMLInputElement>(".group-create input:not([type=checkbox])")!,
    "  Garden crew ",
  );
  const boxes = [
    ...container.querySelectorAll<HTMLInputElement>(".group-create input[type=checkbox]"),
  ];
  await act(async () => boxes[0]!.click());
  expect(submit().disabled).toBe(true);
  await act(async () => boxes[1]!.click());
  expect(submit().disabled).toBe(false);
  await act(async () => submit().click());
  expect(write).toHaveBeenCalledWith("/groups", {
    requestId: expect.any(String),
    name: "Garden crew",
    botIds: ["ranch", "planner"],
  });
  expect(onCreated).toHaveBeenCalledWith(expect.objectContaining({ room_id: "new-room" }));
});
describe("closing the new group form with work in it", () => {
  const closer = { current: null as null | { close(onStay: () => void): void; sheet: object } };
  const mount = async (onClose: () => void) => {
    closer.current = null;
    await act(async () =>
      root.render(
        createElement(GroupCreate, {
          bootstrap,
          canSend: true,
          closer,
          onClose,
          onCreated: vi.fn(),
        }),
      ),
    );
  };
  const fill = async () => {
    await typeInto(
      container.querySelector<HTMLInputElement>(".group-create input:not([type=checkbox])")!,
      "Garden crew",
    );
    await act(async () =>
      container.querySelector<HTMLInputElement>(".group-create input[type=checkbox]")!.click(),
    );
  };
  const question = () => container.querySelector('[role="alert"]')?.textContent ?? "";
  it("asks before the app closes it, keeps the form when told to keep editing, and closes it when told to discard", async () => {
    const onClose = vi.fn(),
      onStay = vi.fn();
    await mount(onClose);
    await fill();
    await act(async () => closer.current!.close(onStay));
    expect(question()).toContain("Discard your unsaved changes?");
    expect(onClose).not.toHaveBeenCalled();
    expect(onStay).not.toHaveBeenCalled();
    expect(
      container.querySelector<HTMLInputElement>(".group-create input:not([type=checkbox])")!.value,
    ).toBe("Garden crew");
    await click("Keep editing");
    expect(question()).toBe("");
    expect(onStay).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => closer.current!.close(onStay));
    await click("Discard changes");
    expect(onClose).toHaveBeenCalledTimes(1);
  });
  it("closes at once, asking nothing, when the form has nothing entered or is a saved request", async () => {
    const onClose = vi.fn(),
      onStay = vi.fn();
    await mount(onClose);
    await act(async () => closer.current!.close(onStay));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(question()).toBe("");
    expect(onStay).not.toHaveBeenCalled();
    // A name of spaces alone is nothing to keep.
    await typeInto(
      container.querySelector<HTMLInputElement>(".group-create input:not([type=checkbox])")!,
      "   ",
    );
    await act(async () => closer.current!.close(onStay));
    expect(onClose).toHaveBeenCalledTimes(2);
    localStorage.setItem(
      "agent-interface:group-create:one",
      JSON.stringify({
        requestId: crypto.randomUUID(),
        name: "Garden crew",
        botIds: ["ranch", "planner"],
      }),
    );
    onClose.mockClear();
    await mount(onClose);
    await act(async () => closer.current!.close(onStay));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(question()).toBe("");
  });
  it("asks for the close button, and Cancel discards without asking", async () => {
    const onClose = vi.fn();
    await mount(onClose);
    await fill();
    await act(async () =>
      container.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click(),
    );
    expect(question()).toContain("Discard your unsaved changes?");
    expect(onClose).not.toHaveBeenCalled();
    await click("Cancel");
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
it("leaves a group that disappears, tells home to refresh, and says that a personal assistant keeps a new group to its owner", async () => {
  let exists = true,
    reads = 0;
  vi.mocked(api).mockImplementation(async () => {
    reads++;
    if (!exists) throw new ApiError("Group chat not found", 404);
    return {
      state: { room, driver_status: { working: false, blocked: false, pending_actions: [] } },
      events: [],
      cursor: 0,
      has_more: false,
    };
  });
  await act(async () => root.render(view()));
  expect(container.textContent).toContain("@planner");
  exists = false;
  onChanged.mockClear();
  await act(async () => vi.advanceTimersByTimeAsync(GROUP_FALLBACK_POLL_MS));
  expect(container.textContent).toContain("That group chat is no longer available to you.");
  expect(container.textContent).not.toContain("@planner");
  expect(onChanged).toHaveBeenCalled();
  const settled = reads;
  await act(async () => vi.advanceTimersByTimeAsync(3 * GROUP_FALLBACK_POLL_MS));
  expect(reads).toBe(settled);
  const mine = {
    ...bootstrap,
    bots: [...bootstrap.bots, { id: "books", name: "Ranch books", shared: false, ownerId: "one" }],
  } as Bootstrap;
  await act(async () =>
    root.render(
      createElement(GroupCreate, {
        bootstrap: mine,
        canSend: true,
        onClose: vi.fn(),
        onCreated: vi.fn(),
      }),
    ),
  );
  expect(container.textContent).not.toContain("Only you will see this group");
  await act(async () =>
    Array.from(container.querySelectorAll("label"))
      .find((label) => label.textContent === "Ranch books")!
      .querySelector("input")!
      .click(),
  );
  expect(container.textContent).toContain(
    "Only you will see this group, because it includes your personal assistant.",
  );
});
it("clears a vanished group at once, without waiting for home to refresh", async () => {
  let gone = false;
  vi.mocked(api).mockImplementation(async () => {
    if (gone) throw new ApiError("Group chat not found", 404);
    return {
      state: { room, driver_status: { working: false, blocked: false, pending_actions: [] } },
      events: [
        {
          event_id: "e",
          seq: 1,
          kind: "message.member",
          actor: { id: "planner" },
          payload: { text: "The secret ledger total", member_id: "planner" },
          created_at: 1,
        },
      ],
      cursor: 1,
      has_more: false,
    };
  });
  await act(async () => root.render(view()));
  expect(container.textContent).toContain("The secret ledger total");
  gone = true;
  await act(async () => vi.advanceTimersByTimeAsync(GROUP_FALLBACK_POLL_MS));
  for (const leak of ["The secret ledger total", "Weekend plans", "@planner"])
    expect(container.textContent).not.toContain(leak);
  expect(container.textContent).toContain("That group chat is no longer available to you.");
});
it("clears a group that left this person's list as soon as the household stream says their rooms changed", async () => {
  let gone = false,
    reads = 0;
  vi.mocked(api).mockImplementation(async (path) => {
    if (path.startsWith("/groups/room/log")) reads++;
    if (gone) throw new ApiError("Group chat not found", 404);
    return {
      state: { room, driver_status: { working: false, blocked: false, pending_actions: [] } },
      events: [],
      cursor: 0,
      has_more: false,
    };
  });
  await act(async () => root.render(view()));
  const before = reads;
  await act(async () => window.dispatchEvent(new Event(GROUPS_EVENT)));
  expect(reads).toBe(before + 1);
  gone = true;
  await act(async () => window.dispatchEvent(new Event(GROUPS_EVENT)));
  expect(container.textContent).toContain("That group chat is no longer available to you.");
  expect(container.textContent).not.toContain("Weekend plans");
});
it("shows a sent group message at once even while a background check is still running", async () => {
  const state = { room, driver_status: { working: false, blocked: false, pending_actions: [] } };
  const sent = {
    event_id: "sent",
    seq: 1,
    kind: "message.user",
    actor: { id: "one" },
    payload: { text: "Plan Saturday" },
    created_at: 1,
  };
  let reads = 0,
    delivered = false,
    held: ((value: unknown) => void) | undefined;
  vi.mocked(api).mockImplementation(async (path) => {
    if (path === "/groups") return { supported: true, canSend: true, rooms: [room] };
    if (path.startsWith("/groups/room/log"))
      return ++reads === 2
        ? new Promise((done) => {
            held = done;
          })
        : {
            state,
            events: delivered ? [sent] : [],
            cursor: delivered ? 1 : 0,
            has_more: false,
          };
    return state;
  });
  vi.mocked(write).mockImplementation(async () => {
    delivered = true;
    return { accepted: true };
  });
  await act(async () => root.render(view()));
  await act(async () => vi.advanceTimersByTimeAsync(GROUP_FALLBACK_POLL_MS));
  expect(held).toBeDefined();
  const field = container.querySelector<HTMLTextAreaElement>("#group-message")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      field,
      "Plan Saturday",
    );
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const enter = (init: KeyboardEventInit) =>
    act(async () => {
      field.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init }),
      );
    });
  // Safari's Enter that confirms an IME word reports isComposing false and keyCode 229. It only confirms the word.
  // oxlint-disable-next-line typescript/no-deprecated -- Safari IME confirmation reports keyCode 229 with isComposing false.
  await enter({ keyCode: 229 });
  expect(vi.mocked(write).mock.calls.filter(([path]) => path === "/groups/room/messages")).toEqual(
    [],
  );
  await enter({});
  expect(write).toHaveBeenCalledWith(
    "/groups/room/messages",
    expect.objectContaining({ text: "Plan Saturday" }),
  );
  expect(container.querySelector(".group-message")?.textContent).toContain("Plan Saturday");
  await act(async () => held!({ state, events: [], cursor: 0, has_more: false }));
  expect(container.querySelectorAll(".group-message")).toHaveLength(1);
});
it("starts a new line on Return from a touch screen, and sends with the Send button", async () => {
  // A phone: its only pointer is a finger.
  stubMatchMedia((query) => query === "(any-pointer: coarse)");
  const state = { room, driver_status: { working: false, blocked: false, pending_actions: [] } };
  vi.mocked(api).mockImplementation(async (path) =>
    path === "/groups"
      ? { supported: true, canSend: true, rooms: [room] }
      : { state, events: [], cursor: 0, has_more: false },
  );
  vi.mocked(write).mockResolvedValue({ accepted: true });
  await act(async () => root.render(view()));
  await act(async () => vi.advanceTimersByTimeAsync(0));
  const field = container.querySelector<HTMLTextAreaElement>("#group-message")!;
  expect(field.getAttribute("enterkeyhint")).toBe("enter");
  await typeInto(field, "Plan Saturday");
  const press = (init: KeyboardEventInit) =>
    act(async () =>
      field.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }),
      ),
    );
  // An iPhone's on-screen Shift and Caps Lock fire these too.
  await press({ key: "Shift", shiftKey: true });
  await press({ key: "CapsLock" });
  expect(field.getAttribute("enterkeyhint")).toBe("enter");
  // Left to the browser, which inserts the line break.
  expect(await press({ key: "Enter" })).toBe(true);
  expect(vi.mocked(write).mock.calls.filter(([path]) => path === "/groups/room/messages")).toEqual(
    [],
  );
  await act(async () =>
    container.querySelector<HTMLButtonElement>('[aria-label="Send to group"]')!.click(),
  );
  expect(write).toHaveBeenCalledWith(
    "/groups/room/messages",
    expect.objectContaining({ text: "Plan Saturday" }),
  );
});
it.each([
  ["Ctrl", { ctrlKey: true }],
  ["Cmd", { metaKey: true }],
])("sends with %s+Enter from a touch screen", async (_, chord) => {
  stubMatchMedia((query) => query === "(any-pointer: coarse)");
  const state = { room, driver_status: { working: false, blocked: false, pending_actions: [] } };
  vi.mocked(api).mockImplementation(async (path) =>
    path === "/groups"
      ? { supported: true, canSend: true, rooms: [room] }
      : { state, events: [], cursor: 0, has_more: false },
  );
  vi.mocked(write).mockResolvedValue({ accepted: true });
  await act(async () => root.render(view()));
  await act(async () => vi.advanceTimersByTimeAsync(0));
  const field = container.querySelector<HTMLTextAreaElement>("#group-message")!;
  await typeInto(field, "Plan Saturday");
  let unhandled = true;
  await act(async () => {
    unhandled = field.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...chord }),
    );
  });
  expect(unhandled).toBe(false);
  expect(write).toHaveBeenCalledWith(
    "/groups/room/messages",
    expect.objectContaining({ text: "Plan Saturday" }),
  );
});
it("reads a room log from the start again after leaving and returning to it", async () => {
  const other = { ...room, room_id: "other", name: "Fence repair" };
  const state = { room, driver_status: { working: false, blocked: false, pending_actions: [] } };
  const first = {
    event_id: "one",
    seq: 1,
    kind: "message.user",
    actor: { id: "one" },
    payload: { text: "Bring water" },
    created_at: 1,
  };
  vi.mocked(api).mockImplementation(async (path) => {
    if (path.startsWith("/groups/other/log")) return new Promise(() => {});
    return path.includes("since=0")
      ? { state, events: [first], cursor: 1, has_more: false }
      : { state, events: [], cursor: 1, has_more: false };
  });
  await act(async () => root.render(view()));
  expect(container.querySelector(".group-message")?.textContent).toContain("Bring water");
  await act(async () => root.render(view({ roomId: other.room_id })));
  expect(container.querySelector(".group-message")).toBeNull();
  await act(async () => root.render(view()));
  expect(vi.mocked(api).mock.calls.at(-1)?.[0]).toBe("/groups/room/log?since=0&state=1");
  expect(container.querySelector(".group-message")?.textContent).toContain("Bring water");
});
it("keeps the newly selected room when an action from a room that left the list finishes", async () => {
  const other = {
    ...room,
    room_id: "other",
    name: "Fence repair",
    members: [
      { member_id: "ranch", profile: "ranch", handle: "ranch", display_name: "Fence hand" },
      room.members[1],
    ],
  };
  const idle = { driver_status: { working: false, blocked: false, pending_actions: [] } };
  let removed = false,
    finish: ((value: unknown) => void) | undefined;
  vi.mocked(api).mockImplementation(async (path) => {
    if (path.startsWith("/groups/room/log")) {
      if (removed) throw new ApiError("Not found", 404);
      return {
        state: { room, driver_status: { ...idle.driver_status, working: true } },
        events: [],
        cursor: 0,
        has_more: false,
      };
    }
    return { state: { room: other, ...idle }, events: [], cursor: 0, has_more: false };
  });
  vi.mocked(write).mockImplementation(
    () =>
      new Promise((done) => {
        finish = done;
      }),
  );
  await act(async () => root.render(view()));
  await click("Stop discussion");
  expect(write).toHaveBeenCalledWith("/groups/room/stop", expect.anything());
  // Another member made the room personal, so home drops it and the person moves to the next one.
  await act(async () => root.render(view({ roomId: "other" })));
  expect(container.querySelector(".group-heading p")?.textContent).toContain("Fence hand");
  const reads = vi
    .mocked(api)
    .mock.calls.filter(([path]) => String(path).startsWith("/groups/room/log")).length;
  removed = true;
  await act(async () => finish!({ ok: true }));
  expect(container.querySelector(".group-heading p")?.textContent).toContain("Fence hand");
  expect(container.textContent).not.toContain("That group chat is no longer available to you.");
  expect(
    vi.mocked(api).mock.calls.filter(([path]) => String(path).startsWith("/groups/room/log"))
      .length,
  ).toBe(reads);
});

describe("group conversation", () => {
  const state = { room, driver_status: { working: false, blocked: false, pending_actions: [] } };
  const serve = (events: unknown[] = []) =>
    vi
      .mocked(api)
      .mockImplementation(async (path) =>
        path === "/groups"
          ? { supported: true, canSend: true, rooms: [room] }
          : path.includes("/log")
            ? { state, events, cursor: events.length, has_more: false }
            : state,
      );
  const field = () => container.querySelector<HTMLTextAreaElement>("#group-message")!;
  const type = (text: string, caret = text.length) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        field(),
        text,
      );
      field().setSelectionRange(caret, caret);
      field().dispatchEvent(new Event("input", { bubbles: true }));
    });
  const press = (key: string) =>
    act(async () =>
      field().dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })),
    );
  const suggestions = () =>
    [...container.querySelectorAll('.mention-list [role="option"]')].map(
      (option) => option.querySelector("small")!.textContent,
    );

  it("names who sent each human message, falling back for older servers", async () => {
    serve([
      {
        event_id: "a",
        seq: 1,
        kind: "message.user",
        actor: { kind: "user", id: "app" },
        payload: { text: "From Nic" },
        created_at: 1,
        sender: { id: "one", name: "Nicolas" },
      },
      {
        event_id: "b",
        seq: 2,
        kind: "message.user",
        actor: { kind: "user", id: "app" },
        payload: { text: "From somebody" },
        created_at: 2,
      },
    ]);
    await act(async () => root.render(view()));
    expect(
      [...container.querySelectorAll(".group-message strong")].map((name) => name.textContent),
    ).toEqual(["You", "Household member"]);
  });

  it("offers members for @, and completes one with the arrows and Enter without sending", async () => {
    serve();
    await act(async () => root.render(view()));
    await type("Ask @");
    expect(suggestions()).toEqual(["@ranch", "@planner"]);
    expect(field().getAttribute("role")).toBeNull();
    expect(field().getAttribute("aria-haspopup")).toBeNull();
    expect(field().getAttribute("aria-expanded")).toBeNull();
    expect(field().getAttribute("aria-autocomplete")).toBe("list");
    expect(field().getAttribute("aria-controls")).toBe(
      container.querySelector(".mention-list")!.id,
    );
    await press("ArrowDown");
    expect(field().getAttribute("aria-activedescendant")).toBe(
      container.querySelector('[aria-selected="true"]')!.id,
    );
    await press("Enter");
    expect(field().value).toBe("Ask @planner ");
    expect(write).not.toHaveBeenCalled();
    expect(container.querySelector(".mention-list")).toBeNull();
    expect(field().getAttribute("aria-controls")).toBeNull();
    expect(field().getAttribute("aria-activedescendant")).toBeNull();
    await type("Ask @planner and @r");
    expect(suggestions()).toEqual(["@ranch"]);
    expect(field().getAttribute("aria-controls")).toBe(
      container.querySelector(".mention-list")!.id,
    );
    await press("Escape");
    expect(container.querySelector(".mention-list")).toBeNull();
    expect(field().getAttribute("aria-controls")).toBeNull();
    expect(field().getAttribute("aria-activedescendant")).toBeNull();
    await type("Ask @planner and @ra");
    await press("Tab");
    expect(field().value).toBe("Ask @planner and @ranch ");
    expect(field().getAttribute("aria-controls")).toBeNull();
    expect(field().getAttribute("aria-activedescendant")).toBeNull();
  });

  // Ctrl+Enter and Cmd+Enter send everywhere, so the list of members must not take them as a pick.
  it.each([
    ["Ctrl", { ctrlKey: true }],
    ["Cmd", { metaKey: true }],
  ])(
    "sends with %s+Enter while members are suggested, leaving the mention as typed",
    async (_, chord) => {
      serve();
      vi.mocked(write).mockResolvedValue({ accepted: true });
      await act(async () => root.render(view()));
      await type("Ask @ra");
      expect(suggestions()).toEqual(["@ranch"]);
      await act(async () =>
        field().dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...chord }),
        ),
      );
      expect(write).toHaveBeenCalledWith(
        "/groups/room/messages",
        expect.objectContaining({ text: "Ask @ra" }),
      );
    },
  );

  it("reads new events when the stream names this room, instead of polling every few seconds", async () => {
    FakeEventSource.reset();
    vi.stubGlobal("EventSource", FakeEventSource);
    serve();
    await act(async () => root.render(view()));
    const logs = () =>
      vi.mocked(api).mock.calls.filter(([path]) => String(path).includes("/log")).length;
    const stream = [...FakeEventSource.streams].find(
      (item) => item.url === "/api/events?group=room&ping=10",
    )!;
    expect(stream).toBeDefined();
    const before = logs();
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(logs()).toBe(before);
    await act(async () => stream.emit("group", JSON.stringify({ roomId: "other", latestSeq: 4 })));
    expect(logs()).toBe(before);
    await act(async () => stream.emit("group", JSON.stringify({ roomId: "room", latestSeq: 4 })));
    expect(logs()).toBe(before + 1);
    await act(async () => root.render(createElement("div")));
    expect(FakeEventSource.streams.has(stream)).toBe(false);
  });

  it("reloads a driver status change at the current cursor, sharing one reload between notices that arrive during a load", async () => {
    FakeEventSource.reset();
    vi.stubGlobal("EventSource", FakeEventSource);
    serve([
      {
        event_id: "a",
        seq: 1,
        kind: "message.user",
        actor: { kind: "user", id: "app" },
        payload: { text: "Hello" },
        created_at: 1,
      },
    ]);
    await act(async () => root.render(view()));
    const reads = () =>
      vi.mocked(api).mock.calls.filter(([path]) => String(path).startsWith("/groups/room/log"))
        .length;
    const stream = [...FakeEventSource.streams].find(
      (item) => item.url === "/api/events?group=room&ping=10",
    )!;
    const before = reads();
    // The cursor is 1; a new pending approval announces the same sequence.
    await act(async () => stream.emit("group", JSON.stringify({ roomId: "room", latestSeq: 1 })));
    expect(reads()).toBe(before + 1);
    let finish!: () => void;
    const previous = vi.mocked(api).getMockImplementation()!;
    vi.mocked(api).mockImplementation(async (path, ...rest) => {
      if (String(path).startsWith("/groups/room/log"))
        await new Promise<void>((done) => {
          finish = done;
        });
      return previous(path, ...rest);
    });
    await act(async () => stream.emit("group", JSON.stringify({ roomId: "room", latestSeq: 1 })));
    await act(async () => stream.emit("group", JSON.stringify({ roomId: "room", latestSeq: 1 })));
    await act(async () => stream.emit("group", JSON.stringify({ roomId: "room", latestSeq: 1 })));
    expect(reads()).toBe(before + 2);
    await act(async () => finish());
    expect(reads()).toBe(before + 3);
    await act(async () => finish());
    expect(reads()).toBe(before + 3);
  });

  it("toggles data-find-highlights on the transcript when Find opens and closes", async () => {
    serve([
      {
        event_id: "e1",
        seq: 1,
        kind: "message.user",
        actor: { kind: "user", id: "one" },
        payload: { text: "Check the north gate", thread_id: "t1" },
        created_at: 1,
      },
    ]);
    await act(async () => root.render(view()));
    const transcript = container.querySelector<HTMLElement>(".group-transcript")!;
    expect(transcript.hasAttribute("data-find-highlights")).toBe(false);

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '.group-heading-actions button[aria-label="Find in group chat"]',
        )!
        .click();
    });
    expect(transcript.hasAttribute("data-find-highlights")).toBe(true);

    const findInput = container.querySelector<HTMLInputElement>(".group-find-bar input")!;
    await act(async () => {
      findInput.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    expect(transcript.hasAttribute("data-find-highlights")).toBe(false);
  });

  it("exposes a single Group conversation region landmark and coarse touch targets on actions", async () => {
    serve([
      {
        event_id: "e1",
        seq: 1,
        kind: "message.user",
        actor: { kind: "user", id: "one" },
        payload: { text: "Check the north gate", thread_id: "t1" },
        created_at: 1,
      },
      {
        event_id: "e2",
        seq: 2,
        kind: "message.member",
        actor: { kind: "member", id: "planner" },
        payload: { text: "Separate dinner update.", thread_id: "t2", member_id: "planner" },
        created_at: 2,
      },
      {
        event_id: "e3",
        seq: 3,
        kind: "message.member",
        actor: { kind: "member", id: "ranch" },
        payload: { text: "Latch secured.", thread_id: "t1", member_id: "ranch" },
        created_at: 3,
      },
    ]);
    await act(async () => root.render(view()));
    const regions = [
      ...container.querySelectorAll('[role="region"][aria-label="Group conversation"]'),
    ];
    expect(regions).toHaveLength(1);
    expect(container.querySelectorAll('section[aria-label="Group conversation"]')).toHaveLength(0);

    for (const selector of [".group-thread-context", ".group-thread-filter-pill"]) {
      const button = container.querySelector<HTMLButtonElement>(selector)!;
      expect(button, selector).not.toBeNull();
      expect(button.className, selector).toContain("coarse:min-h-[44px]");
    }
    // A group message has the same action row as a one-to-one reply: icon buttons, each with a name.
    const actions = container.querySelector('[data-event-id="e1"] [aria-label="Message actions"]')!;
    expect(actions.classList).toContain("message-actions");
    for (const [selector, name] of [
      [".group-copy", "Copy message"],
      [".group-quote", "Quote "],
      [".group-reply", "Reply in thread to "],
    ] as const) {
      const button = actions.querySelector<HTMLButtonElement>(selector)!;
      expect(button.getAttribute("aria-label"), selector).toContain(name);
      expect(button.textContent, selector).toBe("");
      expect(button.className, selector).toContain("coarse:h-[44px]");
      expect(button.className, selector).toContain("coarse:w-[44px]");
    }
    expect(actions.querySelector(".group-view-thread")!.className).toContain("coarse:h-[44px]");
  });

  it("does not re-render transcript rows while typing in the group composer", async () => {
    serve([
      {
        event_id: "e1",
        seq: 1,
        kind: "message.user",
        actor: { kind: "user", id: "one" },
        payload: { text: "Morning check", thread_id: "t1" },
        created_at: 1,
      },
      {
        event_id: "e2",
        seq: 2,
        kind: "message.member",
        actor: { kind: "member", id: "ranch" },
        payload: { text: "Gate is latched.", thread_id: "t1", member_id: "ranch" },
        created_at: 2,
      },
    ]);
    await act(async () => root.render(view()));
    const frame = container.querySelector<HTMLElement>(".transcript-frame")!;
    const elements = [frame, ...frame.querySelectorAll<HTMLElement>("*")];
    const before = new Map(elements.map((element) => [element, renderedProps(element)]));
    const fieldBefore = renderedProps(field());
    expect(field().getAttribute("role")).toBeNull();
    expect(field().getAttribute("aria-expanded")).toBeNull();
    for (const text of ["O", "On", "On ", "On i", "On it"]) await type(text);
    expect(field().value).toBe("On it");
    expect(renderedProps(field())).not.toBe(fieldBefore);
    const rerendered = elements.filter((element) => renderedProps(element) !== before.get(element));
    expect(rerendered.map((element) => `${element.localName}.${element.className}`)).toEqual([]);
  });

  it("debounces group draft writes and flushes on pagehide, room switch, unmount, and send", async () => {
    const draftKey = "agent-interface:group-send:one:room:draft";
    const other = { ...room, room_id: "other", name: "Fence repair" };
    vi.mocked(api).mockImplementation(async (path) =>
      path === "/groups"
        ? { supported: true, canSend: true, rooms: [room, other] }
        : path.startsWith("/groups/other/log")
          ? {
              state: {
                room: other,
                driver_status: { working: false, blocked: false, pending_actions: [] },
              },
              events: [],
              cursor: 0,
              has_more: false,
            }
          : { state, events: [], cursor: 0, has_more: false },
    );
    vi.mocked(write).mockResolvedValue({ accepted: true });

    await act(async () => root.render(view()));
    const readDraft = () =>
      JSON.parse(localStorage.getItem(draftKey) || "null") as { text: string; rev: string } | null;
    await type("Check the well");
    // Not written synchronously on every keystroke.
    expect(localStorage.getItem(draftKey)).toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(readDraft()).toMatchObject({ text: "Check the well", rev: expect.any(String) });

    // pagehide flushes immediately before debounce expires.
    await type("Check the pump");
    expect(readDraft()?.text).toBe("Check the well");
    await act(async () => window.dispatchEvent(new Event("pagehide")));
    expect(readDraft()?.text).toBe("Check the pump");

    // Switching rooms flushes immediately before debounce expires and restores on return.
    await type("Check the trough");
    await act(async () => root.render(view({ roomId: "other" })));
    expect(readDraft()?.text).toBe("Check the trough");
    await act(async () => root.render(view({ roomId: "room" })));
    expect(field().value).toBe("Check the trough");

    // Sending cancels the pending debounce write so the sent draft is not resurrected.
    await type("Sending soon");
    await act(async () => field().form!.requestSubmit());
    expect(localStorage.getItem(draftKey)).toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(500));
    expect(localStorage.getItem(draftKey)).toBeNull();

    // Clearing the box removes the saved draft after debounce.
    await type("Temporary");
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(readDraft()?.text).toBe("Temporary");
    await type("");
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(localStorage.getItem(draftKey)).toBeNull();

    // Unmount flushes an unsaved draft immediately.
    await type("Keep on unmount");
    expect(localStorage.getItem(draftKey)).toBeNull();
    await act(async () => root.render(createElement("div")));
    expect(readDraft()?.text).toBe("Keep on unmount");
  });
});

it("shows thread context, focuses the composer and sends the selected thread ID", async () => {
  const events = [
    {
      event_id: "root",
      seq: 1,
      kind: "message.user",
      actor: { id: "one" },
      sender: { id: "one", name: "Nicolas" },
      payload: { text: "Plan a short walk", thread_id: "walk-thread" },
      created_at: 1,
    },
    {
      event_id: "other",
      seq: 2,
      kind: "message.member",
      actor: { id: "planner" },
      payload: { text: "A separate dinner topic", thread_id: "dinner-thread" },
      created_at: 2,
    },
    {
      event_id: "reply",
      seq: 3,
      kind: "message.member",
      actor: { id: "ranch" },
      payload: { text: "Bring water for the walk", thread_id: "walk-thread" },
      created_at: 3,
    },
    {
      event_id: "reply2",
      seq: 4,
      kind: "message.member",
      actor: { id: "planner" },
      payload: { text: "Wear boots", thread_id: "walk-thread" },
      created_at: 4,
    },
  ];
  vi.mocked(api).mockImplementation(async (path) =>
    path === "/groups"
      ? { supported: true, canSend: true, rooms: [room] }
      : {
          state: { room, driver_status: { working: false, blocked: false, pending_actions: [] } },
          events,
          cursor: 3,
          has_more: false,
        },
  );
  vi.mocked(write).mockResolvedValue({ accepted: true });
  await act(async () => root.render(view()));
  const rows = [...container.querySelectorAll(".group-message")];
  expect(rows[0]!.querySelector(".group-speaker")?.textContent).toBe("You");
  expect(rows[2]!.querySelector(".group-thread-context")?.textContent).toBe(
    "In thread with You: Plan a short walk",
  );
  expect(rows[1]!.querySelector(".group-thread-context")).toBeNull();
  expect(rows[3]!.querySelector(".group-thread-context")).toBeNull();
  expect(rows[2]!.querySelector(".avatar-wrap")?.getAttribute("aria-label")).toMatch(
    /^Ranch hand: /,
  );
  const field = container.querySelector<HTMLTextAreaElement>("#group-message")!;
  await typeInto(field, "Keep it under an hour");
  await act(async () => rows[0]!.querySelector<HTMLButtonElement>(".group-reply")!.click());
  expect(document.activeElement).toBe(field);
  expect(rows[0]!.classList.contains("selected")).toBe(true);
  expect(container.querySelector(".group-thread")?.textContent).toContain("You: Plan a short walk");
  expect(rows[0]!.querySelector(".group-reply")?.getAttribute("aria-label")).toContain(
    "You: Plan a short walk",
  );
  await click("New topic");
  expect(container.querySelector(".group-thread")).toBeNull();
  expect(field.value).toBe("Keep it under an hour");
  await act(async () => rows[0]!.querySelector<HTMLButtonElement>(".group-reply")!.click());
  await act(async () => field.form!.requestSubmit());
  expect(write).toHaveBeenCalledWith(
    "/groups/room/messages",
    expect.objectContaining({ threadId: "walk-thread", text: "Keep it under an hour" }),
  );
  expect(field.value).toBe("");
  expect(container.querySelector(".group-message.selected")).toBeNull();
});
it("explains the six-assistant selection limit and restores choices after deselection", async () => {
  const many = {
    ...bootstrap,
    bots: Array.from({ length: 7 }, (_, i) => ({ id: "bot-" + i, name: "Assistant " + i })),
  } as Bootstrap;
  await act(async () =>
    root.render(
      createElement(GroupCreate, {
        bootstrap: many,
        canSend: true,
        onClose: vi.fn(),
        onCreated: vi.fn(),
      }),
    ),
  );
  const choices = [
    ...container.querySelectorAll<HTMLInputElement>(".group-create input[type=checkbox]"),
  ];
  for (const choice of choices.slice(0, 6)) await act(async () => choice.click());
  expect(container.querySelector("legend")?.textContent).toContain("6 chosen");
  expect(choices[6]!.disabled).toBe(true);
  expect(container.textContent).toContain(
    "Six assistants selected. Deselect one to choose another.",
  );
  await act(async () => choices[0]!.click());
  expect(choices[6]!.disabled).toBe(false);
});
it("tells home when a room gets a message, so its preview stays current", async () => {
  let events: unknown[] = [];
  vi.mocked(api).mockImplementation(async () => ({
    state: { room, driver_status: { working: false, blocked: false, pending_actions: [] } },
    events,
    cursor: events.length,
    has_more: false,
  }));
  await act(async () => root.render(view()));
  expect(onChanged).not.toHaveBeenCalled();
  events = [
    {
      event_id: "a",
      seq: 1,
      kind: "message.member",
      actor: { id: "planner" },
      payload: { text: "Brisket is ready" },
      created_at: 1,
    },
  ];
  await act(async () => vi.advanceTimersByTimeAsync(GROUP_FALLBACK_POLL_MS));
  expect(onChanged).toHaveBeenCalledTimes(1);
});

it("follows the conversation end without moving readers above the bottom or on uncertain sends", async () => {
  const event = (seq: number) => ({
    event_id: "event-" + seq,
    seq,
    kind: "message.member",
    actor: { id: "ranch" },
    payload: { text: "Reply " + seq, thread_id: "walk" },
    created_at: seq,
  });
  let rows = [event(1)];
  vi.mocked(api).mockImplementation(async (path) =>
    path === "/groups"
      ? { supported: true, canSend: true, rooms: [room] }
      : {
          state: {
            room,
            driver_status: {
              working: false,
              blocked: false,
              pending_actions: [
                {
                  kind: "approval",
                  task_id: "weather",
                  member_id: "ranch",
                  approval: { description: "Read the weather" },
                },
              ],
            },
          },
          events: rows,
          cursor: rows.length,
          has_more: false,
        },
  );
  await act(async () => root.render(view()));
  const panel = container.querySelector<HTMLElement>(".group-transcript")!;
  Object.defineProperties(panel, {
    scrollHeight: { configurable: true, value: 1000 },
    clientHeight: { configurable: true, value: 400 },
  });
  panel.scrollTop = 0;
  rows = [...rows, event(2)];
  await act(async () => vi.advanceTimersByTimeAsync(GROUP_FALLBACK_POLL_MS));
  expect(panel.scrollTop).toBe(0);
  panel.scrollTop = 600;
  rows = [...rows, event(3)];
  await act(async () => vi.advanceTimersByTimeAsync(GROUP_FALLBACK_POLL_MS));
  expect(panel.scrollTop).toBe(1000);
  const field = container.querySelector<HTMLTextAreaElement>("#group-message")!;
  panel.scrollTop = 0;
  vi.mocked(write).mockImplementationOnce(async () => {
    rows = [...rows, event(4)];
    return { accepted: true };
  });
  await typeInto(field, "A new group message");
  await act(async () => field.form!.requestSubmit());
  expect(panel.scrollTop).toBe(1000);
  panel.scrollTop = 0;
  vi.mocked(write).mockRejectedValueOnce(new Error("Connection lost"));
  await typeInto(field, "Uncertain send");
  await act(async () => field.form!.requestSubmit());
  expect(panel.scrollTop).toBe(0);
  expect(field.value).toBe("Uncertain send");
});
it("keeps the next oldest page at the reader position when Load more is pressed", async () => {
  let count = 1,
    more = true;
  vi.mocked(api).mockImplementation(async (path) =>
    path === "/groups"
      ? { supported: true, canSend: true, rooms: [room] }
      : {
          state: { room, driver_status: { working: false, blocked: false, pending_actions: [] } },
          events: Array.from({ length: count }, (_, i) => ({
            event_id: "page-" + i,
            seq: i + 1,
            kind: "message.user",
            actor: { id: "one" },
            payload: { text: "History " + i },
            created_at: i + 1,
          })),
          cursor: count,
          has_more: more,
        },
  );
  await act(async () => root.render(view()));
  const panel = container.querySelector<HTMLElement>(".group-transcript")!;
  Object.defineProperties(panel, {
    scrollHeight: { configurable: true, value: 1000 },
    clientHeight: { configurable: true, value: 400 },
  });
  panel.scrollTop = 600;
  count = 4;
  more = false;
  await click("Load more messages");
  expect(panel.scrollTop).toBe(600);
  expect(container.textContent).toContain("History 3");
});

describe("GroupRoomView stream effect live guard", () => {
  it("does not trigger a queued retry reload after unmount", async () => {
    FakeEventSource.reset();
    vi.stubGlobal("EventSource", FakeEventSource);
    let resolveReload!: (value: unknown) => void;
    let roomReads = 0;
    const roomState = {
      state: {
        room: {
          room_id: "room-1",
          title: "Barn Crew",
          members: [{ id: "ranch", handle: "ranch", name: "Ranch", kind: "bot" }],
          created_by: "one",
        },
        driver: { state: "idle" },
      },
      events: [],
      cursor: 1,
      has_more: false,
    };

    vi.mocked(api).mockImplementation((path) => {
      if (String(path).startsWith("/groups/room-1/log")) {
        roomReads++;
        if (roomReads === 1) return Promise.resolve(roomState) as never;
        return new Promise((resolve) => {
          resolveReload = resolve;
        });
      }
      return Promise.resolve({}) as never;
    });

    const boot = {
      user: { id: "one", name: "One", email: "one@example.test" },
      household: [],
      preferences: { theme: "system", presentation: "simple", startPage: "assistant" },
      bots: [{ id: "ranch", name: "Ranch", shared: true, model: "m", activity: "idle" }],
      capabilities: {
        uploads: { supported: false },
        generatedFiles: { supported: false },
      },
      connection: { connected: true },
      csrfToken: "csrf",
    } as unknown as Bootstrap;

    const ui = mountRoot();
    await ui.render(
      createElement(GroupRoomView, {
        roomId: "room-1",
        bootstrap: boot,
        canSend: true,
        onChanged: vi.fn(),
      }),
    );
    expect(roomReads).toBe(1);

    // First GROUPS_EVENT starts reload #2 (in flight); second GROUPS_EVENT sets `again = true`.
    await act(async () => {
      window.dispatchEvent(new CustomEvent(GROUPS_EVENT));
      window.dispatchEvent(new CustomEvent(GROUPS_EVENT));
    });
    expect(roomReads).toBe(2);

    // Unmount before reload #2 settles; finally MUST NOT fire reload #3.
    await act(async () => {
      ui.root.unmount();
    });
    await act(async () => {
      resolveReload(roomState);
    });
    expect(roomReads).toBe(2);
  });
});
