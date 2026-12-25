// @vitest-environment jsdom
import { act, createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearResponseCache, setCsrf } from "../src/client-api";
import {
  chatStream,
  LIVE_POLL_MS,
  reportStream,
  resetStreamHealth,
} from "../src/app/stream-health";
import { QUEUE_EVENT } from "../src/app/use-conversation";
import { Composer, useStopResponse } from "../src/app/Composer";
import type { Draft } from "../src/app/storage";
import { QUEUE_POLL_MS, QueuePanel } from "../src/components/QueuePanel";
import type { QueuedMessage } from "../src/shared/queue";
import type { Bootstrap, Bot } from "../src/shared/types";
import { deferredReply, advance, button, mountRoot, typeInto, type Mount } from "./ui-harness";
import { bodyText } from "./helpers/wire-text";

// The panel runs through the real client API against a fake server at fetch, which refuses and
// records any request the test did not configure.
type Reply = { status?: number; body: unknown };
let routes: Record<string, (body: unknown) => Reply | Promise<Reply>>;
let calls: { call: string; body: unknown }[];
let unexpected: string[];
let mount: Mount;
let queue: QueuedMessage[];

const item = (id: string, text = `Message ${id}`): QueuedMessage => ({ id, text });
const boot = (queueManagement?: boolean) =>
  ({
    capabilities:
      queueManagement === undefined ? {} : { queueManagement: { supported: queueManagement } },
  }) as Bootstrap;
const codex: Bot = {
  id: "ranch",
  name: "Ranch hand",
  model: "m",
  shared: true,
  activity: "idle",
  harness: "codex",
};
const render = (
  props: {
    boot?: Bootstrap;
    bot?: Bot;
    active?: boolean;
    onMoveToDraft?: (item: QueuedMessage) => void;
    canMoveToDraft?: boolean;
  } = {},
) =>
  mount.render(
    createElement(QueuePanel, {
      boot: props.boot ?? boot(true),
      bot: props.bot ?? codex,
      active: props.active ?? false,
      onMoveToDraft: props.onMoveToDraft,
      canMoveToDraft: props.canMoveToDraft,
    }),
  );
const texts = () =>
  Array.from(mount.container.querySelectorAll(".queue-text")).map((row) => row.textContent);
const labelled = (label: string) =>
  mount.container.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!;
const press = (label: string) => act(async () => labelled(label).click());
const reads = () => calls.filter(({ call }) => call === "GET /api/bots/ranch/queue").length;

beforeEach(() => {
  vi.useFakeTimers();
  clearResponseCache();
  setCsrf("csrf");
  calls = [];
  unexpected = [];
  queue = [item("a"), item("b"), item("c")];
  routes = { "GET /api/bots/ranch/queue": () => ({ body: { items: queue } }) };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string, init: RequestInit = {}) => {
      const call = `${init.method ?? "GET"} ${input}`;
      const body = init.body ? JSON.parse(bodyText(init.body)) : undefined;
      calls.push({ call, body });
      const route = routes[call];
      if (!route) {
        unexpected.push(call);
        throw new TypeError(`Unexpected request ${call}`);
      }
      const reply = await route(body);
      return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200 });
    }),
  );
  mount = mountRoot();
});
afterEach(() => {
  resetStreamHealth();
  expect(unexpected).toEqual([]);
});

describe("when it shows", () => {
  it.each([
    ["the runtime has no queue management", boot(false), codex],
    ["a server from before harnesses sends no queue capability", boot(), codex],
    [
      "the bot's own harness turns queue management off",
      boot(true),
      { ...codex, capabilities: { queueManagement: { supported: false } } },
    ],
  ])("stays hidden and never reads the queue when %s", async (_, bootstrap, bot) => {
    await render({ boot: bootstrap, bot });
    await advance(QUEUE_POLL_MS * 2);
    expect(mount.container.querySelector(".queue-panel")).toBeNull();
    expect(calls).toEqual([]);
  });

  it("follows the bot's own capability over the bootstrap's", async () => {
    await render({
      boot: boot(false),
      bot: { ...codex, capabilities: { queueManagement: { supported: true } } },
    });
    await advance(0);
    expect(texts()).toEqual(["Message a", "Message b", "Message c"]);
  });

  it("stays hidden while nothing waits, and polls only while a turn runs or messages wait", async () => {
    queue = [];
    await render();
    await advance(0);
    expect(mount.container.querySelector(".queue-panel")).toBeNull();
    await advance(QUEUE_POLL_MS * 3);
    expect(reads()).toBe(1);
    // A turn starting reads at once, then keeps reading while it runs.
    await render({ active: true });
    await advance(0);
    expect(reads()).toBe(2);
    queue = [item("a", "Check the north fence")];
    await advance(QUEUE_POLL_MS);
    expect(texts()).toEqual(["Check the north fence"]);
    expect(mount.container.querySelector("h2")?.textContent).toContain("1 message queued");
  });

  it("leaves the queue to the stream's notices while it is live, and polls again when it drops", async () => {
    await render({ active: true });
    await advance(0);
    queue = [item("z", "Queued before the stream was listening")];
    await act(async () => reportStream(chatStream("ranch"), true));
    await advance(0);
    // A notice sent before the stream connected is lost, so connecting reads.
    expect(texts()).toEqual(["Queued before the stream was listening"]);
    const connected = reads();
    await advance(LIVE_POLL_MS - 1);
    expect(reads()).toBe(connected);
    // The safety poll, for a notice that never came.
    await advance(1);
    expect(reads()).toBe(connected + 1);
    await act(async () => reportStream(chatStream("ranch"), false));
    await advance(0);
    const dropped = reads();
    await advance(QUEUE_POLL_MS);
    expect(reads()).toBe(dropped + 1);
  });

  it("reloads immediately on wildbots:queue events for its own assistant without waiting for the poll", async () => {
    queue = [];
    await render();
    await advance(0);
    expect(reads()).toBe(1);
    // Notices for another assistant are ignored.
    await act(async () => {
      window.dispatchEvent(new CustomEvent(QUEUE_EVENT, { detail: { botId: "other" } }));
    });
    await advance(0);
    expect(reads()).toBe(1);
    queue = [item("x", "Arrived over SSE")];
    await act(async () => {
      window.dispatchEvent(new CustomEvent(QUEUE_EVENT, { detail: { botId: "ranch" } }));
    });
    await advance(0);
    expect(reads()).toBe(2);
    expect(texts()).toEqual(["Arrived over SSE"]);
  });
});

describe("changes", () => {
  beforeEach(async () => {
    await render();
    await advance(0);
  });

  it.each([
    ["the second message up goes before the first", "Move queued message 2 up", "b", "a", "bac"],
    ["the first message down goes before the third", "Move queued message 1 down", "a", "c", "bac"],
    ["the second message down goes to the end", "Move queued message 2 down", "b", null, "acb"],
  ] as const)("reorders when %s", async (_, label, moved, before, order) => {
    routes[`POST /api/bots/ranch/queue/${moved}/reorder`] = () => {
      const rest = queue.filter((entry) => entry.id !== moved);
      const at = before ? rest.findIndex((entry) => entry.id === before) : rest.length;
      rest.splice(
        at,
        0,
        queue.find((entry) => entry.id === moved)!,
      );
      return { body: { items: rest } };
    };
    await press(label);
    expect(calls.at(-1)).toEqual({
      call: `POST /api/bots/ranch/queue/${moved}/reorder`,
      body: { beforeItemId: before },
    });
    expect(texts()).toEqual(order.split("").map((id) => `Message ${id}`));
    // Focus stays on the control that moved it, or the other move button once that one ends.
    expect(document.activeElement?.getAttribute("aria-label")).toMatch(/^Move queued message/);
  });

  it("offers no move past either end", () => {
    expect(labelled("Move queued message 1 up").disabled).toBe(true);
    expect(labelled("Move queued message 3 down").disabled).toBe(true);
  });

  it("edits a message's text, refusing an unchanged or empty edit, and Escape keeps the original", async () => {
    await press("Edit queued message 2");
    const field = () => mount.container.querySelector<HTMLTextAreaElement>(".queue-edit textarea")!;
    expect(document.activeElement).toBe(field());
    expect(button("Save").disabled).toBe(true);
    await typeInto(field(), "   ");
    expect(button("Save").disabled).toBe(true);
    await act(async () =>
      field().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
    );
    expect(mount.container.querySelector(".queue-edit")).toBeNull();
    expect(document.activeElement).toBe(labelled("Edit queued message 2"));
    await press("Edit queued message 2");
    await typeInto(field(), "Feed the horses first");
    routes["PATCH /api/bots/ranch/queue/b"] = (body) => ({
      body: { items: [item("a"), { id: "b", ...(body as { text: string }) }, item("c")] },
    });
    await act(async () => button("Save").click());
    expect(calls.at(-1)).toEqual({
      call: "PATCH /api/bots/ranch/queue/b",
      body: { text: "Feed the horses first" },
    });
    expect(texts()).toEqual(["Message a", "Feed the horses first", "Message c"]);
    expect(mount.container.querySelector(".queue-edit")).toBeNull();
  });

  it("sends a message now and cancels another, hiding once the queue empties", async () => {
    routes["POST /api/bots/ranch/queue/a/send-now"] = () => ({
      body: { items: [item("b"), item("c")] },
    });
    await press("Send queued message 1 now");
    expect(calls.at(-1)?.call).toBe("POST /api/bots/ranch/queue/a/send-now");
    expect(texts()).toEqual(["Message b", "Message c"]);
    routes["DELETE /api/bots/ranch/queue/b"] = () => ({ body: { items: [item("c")] } });
    await press("Cancel queued message 1");
    expect(calls.at(-1)?.call).toBe("DELETE /api/bots/ranch/queue/b");
    routes["DELETE /api/bots/ranch/queue/c"] = () => ({ body: { items: [] } });
    await press("Cancel queued message 1");
    expect(mount.container.querySelector(".queue-panel")).toBeNull();
  });

  it("explains a message that already started, and shows what still waits", async () => {
    routes["POST /api/bots/ranch/queue/a/send-now"] = () => ({
      status: 409,
      body: { error: "Queue item is running." },
    });
    queue = [item("b"), item("c")];
    await press("Send queued message 1 now");
    await advance(0);
    expect(mount.container.querySelector('[role="alert"]')?.textContent).toBe(
      "That message already started, so it can't be changed. The queue now shows what is still waiting.",
    );
    expect(texts()).toEqual(["Message b", "Message c"]);
  });

  it("shows any other refusal as the server gave it, and keeps the queue", async () => {
    routes["DELETE /api/bots/ranch/queue/a"] = () => ({
      status: 400,
      body: { error: "Messages from another person can't be cancelled." },
    });
    await press("Cancel queued message 1");
    expect(mount.container.querySelector('[role="alert"]')?.textContent).toBe(
      "Messages from another person can't be cancelled.",
    );
    expect(texts()).toEqual(["Message a", "Message b", "Message c"]);
  });

  it("moves a queued item to draft only after cancelling succeeds, and respects canMoveToDraft", async () => {
    const moved: QueuedMessage[] = [];
    const withFiles: QueuedMessage = {
      id: "a",
      text: "Check the barn",
      attachments: [{ id: "f1", name: "barn.png", mime: "image/png" }],
    };
    queue = [withFiles, item("b")];
    await act(async () => {
      window.dispatchEvent(new CustomEvent(QUEUE_EVENT, { detail: { botId: "ranch" } }));
    });
    await render({ onMoveToDraft: (entry) => moved.push(entry), canMoveToDraft: false });
    await advance(0);
    expect(labelled("Move queued message 1 to draft").disabled).toBe(true);

    await render({ onMoveToDraft: (entry) => moved.push(entry), canMoveToDraft: true });
    routes["DELETE /api/bots/ranch/queue/a"] = () => ({
      status: 409,
      body: { error: "Queue item is running." },
    });
    await press("Move queued message 1 to draft");
    await advance(0);
    expect(moved).toEqual([]);

    routes["DELETE /api/bots/ranch/queue/a"] = () => ({ body: { items: [item("b")] } });
    await press("Move queued message 1 to draft");
    expect(moved).toEqual([withFiles]);
    expect(texts()).toEqual(["Message b"]);
  });

  it("shows compact attachment filename pills instead of only a count", async () => {
    queue = [
      {
        id: "a",
        text: "Review these",
        attachments: [
          { id: "f1", name: "invoice.pdf", mime: "application/pdf" },
          { id: "f2", name: "photo.jpg", mime: "image/jpeg" },
        ],
      },
    ];
    await act(async () => {
      window.dispatchEvent(new CustomEvent(QUEUE_EVENT, { detail: { botId: "ranch" } }));
    });
    await advance(0);
    const pills = [...mount.container.querySelectorAll(".queue-attachment-pill")];
    expect(pills.map((pill) => pill.textContent)).toEqual(["invoice.pdf", "photo.jpg"]);
    expect(pills.map((pill) => pill.getAttribute("title"))).toEqual([
      "invoice.pdf (PDF)",
      "photo.jpg (Image)",
    ]);
    expect(texts()).toEqual(["Review these"]);
  });

  it("lets long queued messages expand and collapse without entering edit mode", async () => {
    const longText =
      "Line one of a detailed request\nLine two with extra context\nLine three with the final ask";
    queue = [item("a", longText), item("b", "Short note")];
    await act(async () => {
      window.dispatchEvent(new CustomEvent(QUEUE_EVENT, { detail: { botId: "ranch" } }));
    });
    await advance(0);
    const toggles = [...mount.container.querySelectorAll<HTMLButtonElement>(".queue-expand")];
    expect(toggles).toHaveLength(1);
    expect(toggles[0]!.textContent).toBe("Show more");
    expect(toggles[0]!.getAttribute("aria-expanded")).toBe("false");
    expect(mount.container.querySelectorAll(".queue-text")[0]!.className).toContain("line-clamp-2");

    await act(async () => toggles[0]!.click());
    expect(toggles[0]!.textContent).toBe("Show less");
    expect(toggles[0]!.getAttribute("aria-expanded")).toBe("true");
    expect(mount.container.querySelectorAll(".queue-text")[0]!.className).not.toContain(
      "line-clamp-2",
    );
  });

  it("keeps controls on other queued items active while one item is being edited", async () => {
    await press("Edit queued message 2");
    const field = () => mount.container.querySelector<HTMLTextAreaElement>(".queue-edit textarea")!;
    await typeInto(field(), "Draft edit in progress");

    // Controls on items 1 and 3 remain enabled while item 2 is in edit mode.
    expect(labelled("Move queued message 1 down").disabled).toBe(false);
    expect(labelled("Send queued message 1 now").disabled).toBe(false);
    expect(labelled("Cancel queued message 1").disabled).toBe(false);
    expect(labelled("Move queued message 3 up").disabled).toBe(false);

    routes["DELETE /api/bots/ranch/queue/a"] = () => ({ body: { items: [item("b"), item("c")] } });
    await press("Cancel queued message 1");
    // Item 2 stays in edit mode with its unsaved text preserved.
    expect(field().value).toBe("Draft edit in progress");
  });

  it("offers Clear all when multiple messages are queued and cancels them cleanly", async () => {
    expect(button("Clear all")).toBeDefined();
    await act(async () => button("Clear all").click());
    expect(button("Confirm clear (3)")).toBeDefined();
    expect(button("Keep")).toBeDefined();
    expect(document.activeElement).toBe(button("Keep"));

    // Keeping cancels confirmation without issuing requests and returns focus to Clear all.
    await act(async () => button("Keep").click());
    expect(button("Clear all")).toBeDefined();
    expect(document.activeElement).toBe(button("Clear all"));

    await act(async () => button("Clear all").click());
    routes["DELETE /api/bots/ranch/queue/c"] = () => ({ body: { items: [item("a"), item("b")] } });
    routes["DELETE /api/bots/ranch/queue/b"] = () => ({ body: { items: [item("a")] } });
    routes["DELETE /api/bots/ranch/queue/a"] = () => ({ body: { items: [] } });
    await act(async () => button("Confirm clear (3)").click());
    expect(calls.slice(-3).map((entry) => entry.call)).toEqual([
      "DELETE /api/bots/ranch/queue/c",
      "DELETE /api/bots/ranch/queue/b",
      "DELETE /api/bots/ranch/queue/a",
    ]);
    expect(mount.container.querySelector(".queue-panel")).toBeNull();
  });

  it("offers no change to another member's private message, and clears around it", async () => {
    queue = [item("a"), { ...item("b", "This message is private."), restricted: true }, item("c")];
    await act(async () => {
      window.dispatchEvent(new CustomEvent(QUEUE_EVENT, { detail: { botId: "ranch" } }));
    });
    await advance(0);
    for (const label of [
      "Edit queued message 2",
      "Move queued message 2 up",
      "Move queued message 2 down",
      "Send queued message 2 now",
      "Cancel queued message 2",
    ])
      expect(labelled(label)).toBeNull();
    expect(labelled("Cancel queued message 3")).not.toBeNull();

    await act(async () => button("Clear all").click());
    routes["DELETE /api/bots/ranch/queue/c"] = () => ({ body: { items: queue.slice(0, 2) } });
    routes["DELETE /api/bots/ranch/queue/a"] = () => ({ body: { items: queue.slice(1, 2) } });
    await act(async () => button("Confirm clear (2)").click());
    expect(calls.slice(-2).map((entry) => entry.call)).toEqual([
      "DELETE /api/bots/ranch/queue/c",
      "DELETE /api/bots/ranch/queue/a",
    ]);
    expect(mount.container.textContent).toContain("Cleared 2 queued messages.");
    expect(mount.container.textContent).not.toContain("Cleared all");
  });

  it("hides Clear all when only one message is queued", async () => {
    queue = [item("a")];
    await act(async () => {
      window.dispatchEvent(new CustomEvent(QUEUE_EVENT, { detail: { botId: "ranch" } }));
    });
    await advance(0);
    expect(mount.container.querySelector(".queue-clear-all")).toBeNull();
  });

  it("keeps an unsaved edit when its message starts and lets the person move it to the message box or discard it", async () => {
    const moved: QueuedMessage[] = [];
    queue = [item("a", "Original question")];
    await render({ onMoveToDraft: (entry) => moved.push(entry), canMoveToDraft: true });
    await advance(0);

    await press("Edit queued message 1");
    const field = mount.container.querySelector<HTMLTextAreaElement>(".queue-edit textarea")!;
    await typeInto(field, "Rewritten follow-up");

    // The queued item starts and leaves the queue while being edited.
    queue = [];
    await act(async () => {
      window.dispatchEvent(new CustomEvent(QUEUE_EVENT, { detail: { botId: "ranch" } }));
    });
    await advance(0);

    expect(mount.container.textContent).toContain(
      "That message already started. Your edit was not sent.",
    );
    expect(mount.container.textContent).toContain("Rewritten follow-up");

    await act(async () => button("Move to message box").click());
    expect(moved).toEqual([{ id: "a", text: "Rewritten follow-up" }]);
    expect(mount.container.querySelector(".queue-panel")).toBeNull();

    // Also verify Discard drops the recovered edit cleanly.
    queue = [item("b", "Second message")];
    await act(async () => {
      window.dispatchEvent(new CustomEvent(QUEUE_EVENT, { detail: { botId: "ranch" } }));
    });
    await advance(0);
    await press("Edit queued message 1");
    await typeInto(
      mount.container.querySelector<HTMLTextAreaElement>(".queue-edit textarea")!,
      "Temporary rewrite",
    );
    queue = [];
    await act(async () => {
      window.dispatchEvent(new CustomEvent(QUEUE_EVENT, { detail: { botId: "ranch" } }));
    });
    await advance(0);
    expect(mount.container.textContent).toContain("Temporary rewrite");
    await act(async () => button("Discard").click());
    expect(mount.container.querySelector(".queue-panel")).toBeNull();
  });

  it("closes an unchanged edit quietly when its message starts", async () => {
    queue = [item("a", "Original question")];
    await act(async () => {
      window.dispatchEvent(new CustomEvent(QUEUE_EVENT, { detail: { botId: "ranch" } }));
    });
    await advance(0);

    await press("Edit queued message 1");
    queue = [];
    await act(async () => {
      window.dispatchEvent(new CustomEvent(QUEUE_EVENT, { detail: { botId: "ranch" } }));
    });
    await advance(0);

    expect(mount.container.textContent).not.toContain("Your edit was not sent");
    expect(mount.container.querySelector(".queue-panel")).toBeNull();
  });

  it("still announces cancellation and shows errors when the last queued item leaves", async () => {
    queue = [item("a")];
    await act(async () => {
      window.dispatchEvent(new CustomEvent(QUEUE_EVENT, { detail: { botId: "ranch" } }));
    });
    await advance(0);

    routes["DELETE /api/bots/ranch/queue/a"] = () => ({ body: { items: [] } });
    await press("Cancel queued message 1");
    expect(mount.container.querySelector(".queue-panel")).toBeNull();
    expect(mount.container.querySelector('[role="status"]')?.textContent).toBe(
      "Cancelled the message.",
    );

    // A 409 on the last item still shows the error after the queue empties.
    queue = [item("b")];
    await act(async () => {
      window.dispatchEvent(new CustomEvent(QUEUE_EVENT, { detail: { botId: "ranch" } }));
    });
    await advance(0);
    routes["DELETE /api/bots/ranch/queue/b"] = () => ({
      status: 409,
      body: { error: "Queue item is running." },
    });
    queue = [];
    await press("Cancel queued message 1");
    await advance(0);
    expect(mount.container.querySelector('[role="alert"]')?.textContent).toContain(
      "That message already started",
    );
  });
});

describe("a paused queue", () => {
  const paused = (reason: "failures" | "interrupted") => {
    routes["GET /api/bots/ranch/queue"] = () => ({ body: { items: queue, paused: reason } });
  };

  it.each([
    ["failures", "Paused because the last two replies failed."],
    ["interrupted", "Paused because the last reply was interrupted."],
  ] as const)("says why after %s and resumes from the first message", async (reason, words) => {
    paused(reason);
    await render();
    await advance(0);
    expect(mount.container.querySelector(".queue-paused")?.textContent).toContain(words);
    expect(mount.container.textContent).not.toContain("sends after the current reply");
    routes["POST /api/bots/ranch/queue/a/send-now"] = () => ({
      body: { items: [item("b"), item("c")] },
    });
    await act(async () => button("Resume queue").click());
    expect(calls.at(-1)?.call).toBe("POST /api/bots/ranch/queue/a/send-now");
    expect(mount.container.querySelector(".queue-paused")).toBeNull();
  });

  it("resumes from the first message this person may send", async () => {
    queue = [{ ...item("a"), restricted: true }, item("b")];
    paused("failures");
    await render();
    await advance(0);
    routes["POST /api/bots/ranch/queue/b/send-now"] = () => ({ body: { items: [item("a")] } });
    await act(async () => button("Resume queue").click());
    expect(calls.at(-1)?.call).toBe("POST /api/bots/ranch/queue/b/send-now");
  });

  it("offers Send now for the message already first in line while the assistant is idle", async () => {
    queue = [{ ...item("a"), priority: "send_now" }];
    await render();
    await advance(0);
    expect(labelled("Send queued message 1 now").disabled).toBe(false);
    expect(labelled("Send queued message 1 now").textContent).toBe("Send now");
  });

  it("only reorders while a reply runs", async () => {
    queue = [{ ...item("a"), priority: "send_now" }, item("b")];
    await render({ active: true });
    await advance(0);
    expect(labelled("Send queued message 1 now").disabled).toBe(true);
    expect(labelled("Send queued message 1 now").textContent).toBe("Next up");
    expect(labelled("Send queued message 2 now").textContent).toBe("Send next");
    expect(mount.container.textContent).toContain("sends after the current reply");
  });
});

describe("durable Move to draft handoff in Composer", () => {
  const fullBoot: Bootstrap = {
    user: { id: "one", name: "One", email: "one@example.test" },
    household: [],
    preferences: {
      theme: "system",
      presentation: "simple",
      startPage: "assistant",
      favorites: [],
      sections: [],
      followBots: [],
    },
    bots: [],
    capabilities: Object.fromEntries(
      [
        "chat",
        "steering",
        "queueManagement",
        "approvals",
        "uploads",
        "generatedFiles",
        "botConfiguration",
        "tools",
        "skills",
        "routines",
        "durableEvents",
        "idempotency",
        "imageGeneration",
        "stop",
        "portraitGeneration",
        "avatarMetadata",
      ].map((cap) => [cap, { supported: true }]),
    ) as Bootstrap["capabilities"],
    connection: { connected: true },
    csrfToken: "csrf",
  };
  const botB: Bot = {
    ...codex,
    id: "kitchen",
    name: "Kitchen",
    harness: "claude-code",
    capabilities: { queueManagement: { supported: false } },
  };

  it("checks available space before cancellation and holds a whole move if a slot is taken in flight", async () => {
    const file = (id: string) => ({ id, name: id + ".txt", mime: "text/plain" });
    const files = Array.from({ length: 9 }, (_, i) => file(String(i)));
    const draftsByBot: Record<string, Draft> = {
      ranch: { botId: "ranch", userId: "one", text: "Note", attachments: files },
    };
    const cancel = deferredReply<Reply>();
    let uploading = true;
    routes["GET /api/bots/ranch/queue"] = () => ({
      body: {
        items: [
          { id: "q1", text: "Whole move", attachments: [files[0], file("extra"), file("extra")] },
        ],
      },
    });
    routes["DELETE /api/bots/ranch/queue/q1"] = () => cancel.promise;
    const renderComposer = (bot: Bot, sending = false, draftReady = true) =>
      mount.render(
        createElement(Composer, {
          boot: fullBoot,
          selected: bot,
          botId: bot.id,
          prompts: [],
          state: "working",
          active: true,
          connectionLost: false,
          connectionShown: false,
          draft: draftsByBot[bot.id]!,
          setDraft: (update) => {
            draftsByBot[bot.id] = update(draftsByBot[bot.id]!);
          },
          draftReady,
          uploads: uploading
            ? [
                {
                  id: "up",
                  userId: "one",
                  botId: "ranch",
                  status: "queued",
                  file: new File(["x"], "photo.txt"),
                  progress: 0,
                },
              ]
            : [],
          refusals: [],
          dismissRefusals: vi.fn(),
          previews: {},
          uploading: false,
          upload: vi.fn(),
          retryUpload: vi.fn(),
          cancelUpload: vi.fn(),
          pending: null,
          receipt: null,
          sending,
          send: vi.fn(async () => {}),
          retry: vi.fn(),
          discard: vi.fn(),
          reviewed: false,
          setReviewed: vi.fn(),
          stopping: false,
          onStop: vi.fn(),
        }),
      );

    await renderComposer(codex);
    await advance(0);
    await press("Move queued message 1 to draft");
    expect(calls.some(({ call }) => call.startsWith("DELETE"))).toBe(false);
    expect(mount.container.textContent).toContain("Free 1 attachment slot");
    uploading = false;
    await renderComposer(codex);
    await press("Move queued message 1 to draft");
    draftsByBot.ranch = { ...draftsByBot.ranch, attachments: [...files, file("late")] };
    await renderComposer(codex);
    await act(async () => cancel.resolve({ body: { items: [] } }));
    expect(draftsByBot.ranch.text).toBe("Note");
    expect(mount.container.textContent).toContain("Free 1 attachment slot");
    draftsByBot.ranch = { ...draftsByBot.ranch, attachments: files };
    await renderComposer(codex);
    expect(draftsByBot.ranch.text).toBe("Note\n\nWhole move");
    expect(draftsByBot.ranch.attachments).toEqual([...files, file("extra")]);
  });
  it.each(["another assistant", "a panel without a composer"])(
    "keeps a queued message when opening %s before cancellation finishes",
    async (destination) => {
      const draftsByBot: Record<string, Draft> = {
        ranch: { botId: "ranch", userId: "one", text: "Existing note", attachments: [] },
        kitchen: { botId: "kitchen", userId: "one", text: "Kitchen draft", attachments: [] },
      };
      let resolveCancel!: (reply: Reply) => void;
      routes["GET /api/bots/ranch/queue"] = () => ({
        body: { items: [{ id: "q1", text: "Move me safely" }] },
      });
      routes["DELETE /api/bots/ranch/queue/q1"] = () =>
        new Promise<Reply>((resolve) => {
          resolveCancel = resolve;
        });

      const renderComposer = (bot: Bot, sending = false, draftReady = true) =>
        mount.render(
          createElement(Composer, {
            boot: fullBoot,
            selected: bot,
            botId: bot.id,
            prompts: [],
            state: "working",
            active: true,
            connectionLost: false,
            connectionShown: false,
            draft: draftsByBot[bot.id]!,
            setDraft: (update) => {
              draftsByBot[bot.id] = update(draftsByBot[bot.id]!);
            },
            draftReady,
            uploads: [],
            refusals: [],
            dismissRefusals: vi.fn(),
            previews: {},
            uploading: false,
            upload: vi.fn(),
            retryUpload: vi.fn(),
            cancelUpload: vi.fn(),
            pending: null,
            receipt: null,
            sending,
            send: vi.fn(async () => {}),
            retry: vi.fn(),
            discard: vi.fn(),
            reviewed: false,
            setReviewed: vi.fn(),
            stopping: false,
            onStop: vi.fn(),
          }),
        );

      await renderComposer(codex);
      await advance(0);
      expect(texts()).toEqual(["Move me safely"]);

      // Click Move to draft -> DELETE is in flight
      await press("Move queued message 1 to draft");

      if (destination === "another assistant") await renderComposer(botB);
      else await mount.render(createElement("div"));
      expect(draftsByBot.kitchen!.text).toBe("Kitchen draft");

      // Cancellation resolves with no composer for the original assistant.
      await act(async () => {
        resolveCancel({ body: { items: [] } });
      });
      expect(draftsByBot.ranch!.text).toBe("Existing note");
      expect(draftsByBot.kitchen!.text).toBe("Kitchen draft");
      // User switches back to Ranch -> staged message merges cleanly into Ranch's draft
      await renderComposer(codex);
      expect(draftsByBot.ranch!.text).toBe("Existing note\n\nMove me safely");
    },
  );

  it("preserves cancelled queued message when a send starts before DELETE resolves, and merges once sending ends", async () => {
    let draft: Draft = { botId: "ranch", userId: "one", text: "", attachments: [] };
    let resolveCancel!: (reply: Reply) => void;
    routes["GET /api/bots/ranch/queue"] = () => ({
      body: { items: [{ id: "q2", text: "Do not drop me" }] },
    });
    routes["DELETE /api/bots/ranch/queue/q2"] = () =>
      new Promise<Reply>((resolve) => {
        resolveCancel = resolve;
      });

    const renderComposer = (sending: boolean) =>
      mount.render(
        createElement(Composer, {
          boot: fullBoot,
          selected: codex,
          botId: codex.id,
          prompts: [],
          state: "working",
          active: true,
          connectionLost: false,
          connectionShown: false,
          draft,
          setDraft: (update) => {
            draft = update(draft);
          },
          draftReady: true,
          uploads: [],
          refusals: [],
          dismissRefusals: vi.fn(),
          previews: {},
          uploading: false,
          upload: vi.fn(),
          retryUpload: vi.fn(),
          cancelUpload: vi.fn(),
          pending: null,
          receipt: null,
          sending,
          send: vi.fn(async () => {}),
          retry: vi.fn(),
          discard: vi.fn(),
          reviewed: false,
          setReviewed: vi.fn(),
          stopping: false,
          onStop: vi.fn(),
        }),
      );

    await renderComposer(false);
    await advance(0);
    await press("Move queued message 1 to draft");

    // Send starts while DELETE is in flight
    await renderComposer(true);
    await act(async () => {
      resolveCancel({ body: { items: [] } });
    });
    // Not merged yet while sending is true
    expect(draft.text).toBe("");

    // Send finishes -> staged message merges into draft
    await renderComposer(false);
    expect(draft.text).toBe("Do not drop me");
  });

  it("disables queued message actions while the connection is lost", async () => {
    routes["GET /api/bots/ranch/queue"] = () => ({
      body: { items: [item("q1", "Hold until back online")] },
    });
    const renderComposer = (connectionLost: boolean) =>
      mount.render(
        createElement(Composer, {
          boot: fullBoot,
          selected: codex,
          botId: codex.id,
          prompts: [],
          state: "working",
          active: true,
          connectionLost,
          connectionShown: connectionLost,
          draft: { botId: "ranch", userId: "one", text: "", attachments: [] },
          setDraft: vi.fn(),
          draftReady: true,
          uploads: [],
          refusals: [],
          dismissRefusals: vi.fn(),
          previews: {},
          uploading: false,
          upload: vi.fn(),
          retryUpload: vi.fn(),
          cancelUpload: vi.fn(),
          pending: null,
          receipt: null,
          sending: false,
          send: vi.fn(async () => {}),
          retry: vi.fn(),
          discard: vi.fn(),
          reviewed: false,
          setReviewed: vi.fn(),
          stopping: false,
          onStop: vi.fn(),
        }),
      );

    await renderComposer(true);
    await advance(0);
    for (const label of [
      "Cancel queued message 1",
      "Send queued message 1 now",
      "Move queued message 1 to draft",
    ])
      expect(labelled(label).disabled, label).toBe(true);

    await renderComposer(false);
    for (const label of [
      "Cancel queued message 1",
      "Send queued message 1 now",
      "Move queued message 1 to draft",
    ])
      expect(labelled(label).disabled, label).toBe(false);
  });
});

it.each([true, false])(
  "clears only the completed stop when chats overlap, first finishes first %s",
  async (inOrder) => {
    const a = deferredReply<Reply>(),
      b = deferredReply<Reply>();
    routes["POST /api/bots/a/stop"] = () => a.promise;
    routes["POST /api/bots/b/stop"] = () => b.promise;
    const report = vi.fn();
    function Controls({ id }: { id: string }) {
      const { stopping, stop } = useStopResponse(id, report);
      return createElement("button", { disabled: stopping, onClick: () => stop() }, "Stop");
    }
    const show = (id: string) => mount.render(createElement(Controls, { id }));
    const control = () => mount.container.querySelector("button")!;
    await show("a");
    await act(async () => control().click());
    await show("b");
    await act(async () => control().click());
    await show("a");
    expect(control().disabled).toBe(true);
    await show(inOrder ? "b" : "a");
    await act(async () => (inOrder ? a : b).resolve({ status: 400, body: { error: "Wrong run" } }));
    expect(report).not.toHaveBeenCalled();
    expect(control().disabled).toBe(true);
    await show(inOrder ? "a" : "b");
    expect(control().disabled).toBe(false);
    await act(async () => (inOrder ? b : a).resolve({ body: {} }));
    await show(inOrder ? "b" : "a");
    expect(control().disabled).toBe(false);
  },
);
