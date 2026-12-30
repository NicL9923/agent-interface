// @vitest-environment jsdom
import { act, createElement } from "react";
import type { ReactElement } from "react";
import type { Root } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vitest";
import { api, ApiError, write } from "../../src/client-api";
import { MemoryPanel, memoryDraftSize } from "../../src/components/MemoryPanel";
import type { ProfileMemory } from "../../src/shared/experience";
import { click, mountRoot, stubImmediateFrames, typeInto } from "../ui-harness";

vi.mock("../../src/client-api", async (original) =>
  (await import("../helpers/request-mock")).withRequest(
    await (async (original) => ({
      ...(await original<typeof import("../../src/client-api")>()),
      api: vi.fn(),
      write: vi.fn(),
    }))(original),
  ),
);

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.mocked(api).mockReset();
  vi.mocked(write).mockReset();
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
    configurable: true,
    value: vi.fn(),
  });
  stubImmediateFrames();
  ({ container, root } = mountRoot());
});

async function render(element: ReactElement) {
  await act(async () => root.render(element));
}

it("preserves another document's draft and original revision when saving profile memory", async () => {
  const memory: ProfileMemory = {
    botId: "ranch",
    profile: "ranch",
    scope: "profile",
    owner: "WildBots",
    notice: "Existing conversations keep their snapshot.",
    documents: [
      {
        target: "memory",
        label: "Assistant notes",
        revision: "a".repeat(64),
        enabled: true,
        charLimit: 5000,
        charCount: 5,
        entries: [{ id: "1", text: "First" }],
      },
      {
        target: "user",
        label: "About you",
        revision: "b".repeat(64),
        enabled: true,
        charLimit: 5000,
        charCount: 6,
        entries: [{ id: "2", text: "Second" }],
      },
    ],
  };
  vi.mocked(api).mockResolvedValue(memory);
  vi.mocked(write)
    .mockResolvedValueOnce({
      ...memory,
      documents: [
        {
          ...memory.documents[0],
          revision: "c".repeat(64),
          entries: [{ id: "3", text: "Changed first" }],
        },
        {
          ...memory.documents[1],
          revision: "d".repeat(64),
          entries: [{ id: "4", text: "External edit" }],
        },
      ],
    })
    .mockRejectedValueOnce(new ApiError("Memory changed. Reload before saving.", 409));
  await render(createElement(MemoryPanel, { name: "Ranch Hand", botId: "ranch" }));
  const fields = container.querySelectorAll<HTMLTextAreaElement>("textarea");
  await typeInto(fields[0]!, "Changed first");
  await typeInto(fields[1]!, "My unsaved second edit");
  await act(async () =>
    container.querySelectorAll<HTMLButtonElement>(".memory-document .primary")[0]!.click(),
  );
  expect(container.querySelectorAll<HTMLTextAreaElement>("textarea")[1]!.value).toBe(
    "My unsaved second edit",
  );
  await act(async () =>
    container.querySelectorAll<HTMLButtonElement>(".memory-document .primary")[1]!.click(),
  );
  expect(write).toHaveBeenLastCalledWith(
    "/bots/ranch/memory/user",
    { revision: "b".repeat(64), entries: [{ id: "2", text: "My unsaved second edit" }] },
    "PATCH",
  );
  expect(container.textContent).toContain("Your edits are kept");
  expect(container.querySelectorAll<HTMLTextAreaElement>("textarea")[1]!.value).toBe(
    "My unsaved second edit",
  );
});

function memoryForEditing(): ProfileMemory {
  return {
    botId: "ranch",
    profile: "ranch",
    scope: "profile",
    owner: "WildBots",
    notice: "Shared profile.",
    refresh: {
      revision: "",
      state: "applied",
      busy: false,
      message: "Saved in WildBots. No app memory refresh is pending.",
    },
    documents: [
      {
        target: "memory",
        label: "Assistant notes",
        revision: "a".repeat(64),
        enabled: true,
        charLimit: 2200,
        charCount: 5,
        entries: [{ id: "1", text: "First" }],
      },
      {
        target: "user",
        label: "About you",
        revision: "b".repeat(64),
        enabled: true,
        charLimit: 1375,
        charCount: 6,
        entries: [{ id: "2", text: "Second" }],
      },
    ],
  };
}
it("counts Unicode scalars and known separator overhead without guessing unknown overhead", () => {
  const firstDoc = memoryForEditing().documents[0]!;
  const document = {
    ...firstDoc,
    charCount: 11,
    entries: [
      { id: "1", text: "🧑‍🌾" },
      { id: "2", text: "élève" },
    ],
  };
  expect(
    memoryDraftSize(document, [
      { id: "1", text: " 🧑‍🌾 " },
      { id: "2", text: "🍏" },
    ]),
  ).toBe(7);
  expect(memoryDraftSize(firstDoc, document.entries)).toBeUndefined();
  expect(memoryDraftSize({ ...document, charCount: 1 }, document.entries)).toBeUndefined();
  expect(memoryDraftSize(document, [])).toBe(0);
});
it("does not announce a save on the first profile read", async () => {
  vi.mocked(api).mockResolvedValue(memoryForEditing());
  await render(createElement(MemoryPanel, { name: "Ranch Hand", botId: "ranch" }));
  expect(container.textContent).not.toContain("Saved in WildBots.");
  expect(container.textContent).toContain("About this profile");
});
it("keeps a filtered editor through replacement, blank input, focus changes and conflict", async () => {
  vi.mocked(api).mockResolvedValue(memoryForEditing());
  vi.mocked(write).mockRejectedValueOnce(new ApiError("A newer revision exists.", 409));
  await render(createElement(MemoryPanel, { name: "Ranch Hand", botId: "ranch" }));
  const filter = container.querySelector<HTMLInputElement>("input[type=search]")!;
  await typeInto(filter, "FIRST");
  const section = container.querySelector(".memory-document")!;
  const field = section.querySelector("textarea")!;
  await act(async () => field.focus());
  await typeInto(field, "D");
  expect(document.activeElement).toBe(field);
  await typeInto(field, "");
  expect(section.querySelector<HTMLButtonElement>("button.primary")!.disabled).toBe(true);
  await typeInto(field, "Dallas");
  await act(async () => filter.focus());
  await typeInto(filter, "missing");
  expect(section.querySelector("textarea")).toBe(field);
  await click("Save memories", section);
  expect(field.readOnly).toBe(true);
  expect(field.value).toBe("Dallas");
  await click("Discard edits", section);
  expect(container.querySelector("textarea")).toBeNull();
  expect(container.textContent).toContain("No saved memories match");
  expect(container.textContent).toContain("Assistant: Ranch Hand");
  await click("Clear filter");
  expect(document.activeElement).toBe(filter);
  expect(container.querySelectorAll("textarea")).toHaveLength(2);
  await click("Reload profile memory");
  await typeInto(filter, "Second");
  await click("Add memory", container.querySelector(".memory-document")!);
  expect(document.activeElement).toBe(container.querySelector(".memory-document textarea"));
});
it("keeps conflicted drafts selectable, confirms reload and preserves them if the reload fails", async () => {
  const memory = memoryForEditing();
  vi.mocked(api).mockResolvedValue(memory);
  vi.mocked(write).mockRejectedValueOnce(
    new ApiError("The server is being upgraded. Memory edits are paused.", 409),
  );
  await render(createElement(MemoryPanel, { name: "Ranch Hand", botId: "ranch" }));
  await typeInto(container.querySelector<HTMLTextAreaElement>("textarea")!, "Keep my draft");
  await click("Save memories", container.querySelector(".memory-document")!);
  const field = container.querySelector<HTMLTextAreaElement>("textarea")!;
  expect(field.readOnly).toBe(true);
  expect(field.disabled).toBe(false);
  await act(async () => field.focus());
  expect(document.activeElement).toBe(field);
  await click("Reload profile memory");
  await click("Keep editing");
  expect(api).toHaveBeenCalledTimes(1);
  expect(field.value).toBe("Keep my draft");
  vi.mocked(api).mockRejectedValueOnce(new Error("Could not reload memory."));
  await click("Reload profile memory");
  await click("Reload and discard edits");
  expect(container.textContent).toContain("Could not reload memory.");
  expect(container.querySelector<HTMLTextAreaElement>("textarea")!.value).toBe("Keep my draft");
  await click("Try loading again");
  await click("Reload and discard edits");
  const fresh = container.querySelector<HTMLTextAreaElement>("textarea")!;
  expect(fresh.value).toBe("First");
  expect(fresh.readOnly).toBe(false);
});
it("keeps the conflict explained after discarding the edited text", async () => {
  vi.mocked(api).mockResolvedValue(memoryForEditing());
  vi.mocked(write).mockRejectedValueOnce(new ApiError("Reload the newer profile memory.", 409));
  await render(createElement(MemoryPanel, { name: "Ranch Hand", botId: "ranch" }));
  await typeInto(container.querySelector<HTMLTextAreaElement>("textarea")!, "Edited");
  await click("Save memories", container.querySelector(".memory-document")!);
  await click("Discard edits");
  expect(container.textContent).not.toContain("Your edits are kept");
  expect(container.textContent).toContain("Reload profile memory before editing again.");
  expect(container.querySelector<HTMLTextAreaElement>("textarea")!.readOnly).toBe(true);
});
it("blocks reload during a document write and restores it when the write settles", async () => {
  const memory = memoryForEditing();
  vi.mocked(api).mockResolvedValue(memory);
  let finish!: (memory: ProfileMemory) => void;
  const pending = new Promise<ProfileMemory>((resolve) => {
    finish = resolve;
  });
  vi.mocked(write).mockReturnValueOnce(pending);
  await render(createElement(MemoryPanel, { name: "Ranch Hand", botId: "ranch" }));
  await typeInto(container.querySelector<HTMLTextAreaElement>("textarea")!, "Edited");
  await click("Save memories", container.querySelector(".memory-document")!);
  const reload = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (button) => button.textContent === "Reload profile memory",
  )!;
  expect(reload.disabled).toBe(true);
  expect(container.textContent).toContain("Saving memories...");
  await act(async () =>
    finish({
      ...memory,
      documents: [
        {
          ...memory.documents[0]!,
          revision: "c".repeat(64),
          entries: [{ id: "3", text: "Edited" }],
        },
        memory.documents[1]!,
      ],
    }),
  );
  expect(reload.disabled).toBe(false);
});
it("accepts server normalization even when the saved document revision is unchanged", async () => {
  const memory = memoryForEditing();
  vi.mocked(api).mockResolvedValue(memory);
  vi.mocked(write).mockResolvedValue(memory);
  await render(createElement(MemoryPanel, { name: "Ranch Hand", botId: "ranch" }));
  await typeInto(container.querySelector<HTMLTextAreaElement>("textarea")!, " First ");
  await click("Save memories", container.querySelector(".memory-document")!);
  expect(container.querySelector<HTMLTextAreaElement>("textarea")!.value).toBe("First");
  expect(container.querySelector<HTMLButtonElement>(".memory-document .primary")!.disabled).toBe(
    true,
  );
});
it.each(["saved", "failed"] as const)(
  "keeps the caret in the other document when a write %s",
  async (outcome) => {
    const memory = memoryForEditing();
    vi.mocked(api).mockResolvedValue(memory);
    let finish!: (value: ProfileMemory) => void, fail!: (reason: Error) => void;
    vi.mocked(write).mockReturnValueOnce(
      new Promise<ProfileMemory>((resolve, reject) => {
        finish = resolve;
        fail = reject;
      }),
    );
    await render(createElement(MemoryPanel, { name: "Ranch Hand", botId: "ranch" }));
    await typeInto(container.querySelector<HTMLTextAreaElement>("textarea")!, "Edited first");
    await click("Save memories", container.querySelector(".memory-document")!);
    const other = container.querySelectorAll<HTMLTextAreaElement>("textarea")[1]!;
    await act(async () => other.focus());
    await typeInto(other, "Continue typing in the second document");
    await act(async () => {
      if (outcome === "failed") fail(new Error("Memory write failed."));
      else
        finish({
          ...memory,
          documents: [
            {
              ...memory.documents[0]!,
              revision: "c".repeat(64),
              entries: [{ id: "3", text: "Edited first" }],
            },
            memory.documents[1]!,
          ],
        });
    });
    expect(document.activeElement).toBe(other);
    expect(other.value).toBe("Continue typing in the second document");
  },
);
it("keeps keyboard focus visible at the Memory heading after a clean reload", async () => {
  vi.mocked(api).mockResolvedValue(memoryForEditing());
  await render(createElement(MemoryPanel, { name: "Ranch Hand", botId: "ranch" }));
  const reload = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (button) => button.textContent === "Reload profile memory",
  )!;
  reload.focus();
  await click("Reload profile memory");
  expect(document.activeElement).toBe(container.querySelector(".memory-intro h2"));
});
it("moves keyboard focus to a newly added memory above its Add button", async () => {
  vi.mocked(api).mockResolvedValue(memoryForEditing());
  await render(createElement(MemoryPanel, { name: "Ranch Hand", botId: "ranch" }));
  const section = container.querySelector('.memory-document[data-memory-target="memory"]')!;
  await click("Add memory", section);
  expect(document.activeElement).toBe(section.querySelectorAll("textarea")[1]);
});
