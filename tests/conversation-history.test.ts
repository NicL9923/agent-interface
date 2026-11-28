import { describe, expect, it } from "vitest";
import { prependPage } from "../src/app/conversation-page";
import { readMessage } from "../src/server/conversation-view";
import type { ConversationPage } from "../src/shared/api";
import { HISTORY_PAGE_TURNS, historyWindow } from "../src/shared/history.js";
import type { Conversation, ConversationOptions, FileRef, Message } from "../src/shared/types";

describe("conversation history window", () => {
  // Each turn is a prompt, a tool row and a reply.
  const history = (turns: number, lead: Message[] = []): Message[] => [
    ...lead,
    ...Array.from({ length: turns }, (_, turn) => [
      { id: `p${turn}`, role: "user" as const, text: `Prompt ${turn}` },
      { id: `t${turn}`, role: "tool" as const, text: "" },
      { id: `a${turn}`, role: "assistant" as const, text: `Reply ${turn}` },
    ]).flat(),
  ];
  const ids = (messages: Message[]) => messages.map((message) => message.id);

  it("opens on the latest page, starting at a prompt", () => {
    const messages = history(HISTORY_PAGE_TURNS + 5);
    const page = historyWindow(messages, { turns: HISTORY_PAGE_TURNS });
    expect(page.messages[0].id).toBe("p5");
    expect(page.messages).toHaveLength(HISTORY_PAGE_TURNS * 3);
    expect(page.earlier).toBe(15);
  });

  it("keeps a loaded window in place as turns arrive and extends it by whole turns", () => {
    const messages = history(30);
    expect(historyWindow(messages, { start: "p25" }).messages[0].id).toBe("p25");
    const extended = historyWindow(messages, { start: "p25", turns: 3 });
    expect(extended.messages[0].id).toBe("p22");
    expect(extended.earlier).toBe(66);
  });

  it("includes replies before the first prompt once the window reaches the beginning", () => {
    const messages = history(2, [{ id: "welcome", role: "assistant", text: "Hello" }]);
    const page = historyWindow(messages, { start: "p1", turns: HISTORY_PAGE_TURNS });
    expect(ids(page.messages).slice(0, 2)).toEqual(["welcome", "p0"]);
    expect(page.earlier).toBe(0);
  });

  it("falls back to the latest page when the loaded start left the history", () => {
    const page = historyWindow(history(40), { start: "session-inflight" });
    expect(page.messages[0].id).toBe("p20");
    expect(page.earlier).toBe(60);
  });
});

describe("an earlier page in front of the view", () => {
  const file = (n: number): FileRef => ({
    id: `f${n}`,
    name: `fence-${n}.png`,
    mime: "image/png",
    url: `/api/files/f${n}`,
  });
  const turn = (n: number, files: FileRef[] = []): Message[] => [
    { id: `p${n}`, role: "user", text: `Prompt ${n}` },
    { id: `a${n}`, role: "assistant", text: `Reply ${n}`, ...(files.length ? { files } : {}) },
  ];
  const page = (messages: Message[], extra: Partial<ConversationPage> = {}): ConversationPage => ({
    botId: "shared",
    messages,
    files: [],
    approvals: [],
    activity: { state: "idle" },
    draft: null,
    readPosition: null,
    ...extra,
  });

  // The view a chat holds: a running turn after p2, with this person's draft and the live state its reads left.
  const view = {
    ...page([...turn(2, [file(2)]), { id: "sid-inflight", role: "assistant", text: "Checking" }], {
      files: [file(2)],
      earlier: 4,
      earlierFiles: 2,
      version: "b:1:9",
      activity: { state: "thinking", runId: "run-3" },
      draft: { text: "Unsent", attachments: [], revision: 3, reason: "edit", sentRevision: 0 },
    }),
  };

  it("puts the page's messages before the one it was read before, and takes its counts and files, each once and in order", () => {
    // f2 is also passed on in the page, by a reply the view's own messages come after.
    const earlier = page([...turn(0, [file(0)]), ...turn(1, [file(1), file(2)])], {
      files: [file(0), file(1), file(2)],
      earlier: 0,
      earlierFiles: 0,
      version: "b:1:7",
      activity: { state: "idle" },
      draft: null,
      before: "p2",
    });
    const shown = prependPage(view, earlier, "p2")!;
    expect(shown.messages.map((message) => message.id)).toEqual([
      "p0",
      "a0",
      "p1",
      "a1",
      "p2",
      "a2",
      "sid-inflight",
    ]);
    expect(shown).toMatchObject({ earlier: 0, earlierFiles: 0 });
    expect(shown.files!.map((item) => item.id)).toEqual(["f0", "f1", "f2"]);
    // Everything else stays as the view's reads left it: an earlier page carries no running turn.
    expect(shown).toMatchObject({
      version: "b:1:9",
      activity: { state: "thinking", runId: "run-3" },
      draft: { text: "Unsent" },
    });
  });

  it("drops whatever the view holds before that message, which the page holds itself", () => {
    const held = {
      ...view,
      messages: [{ id: "a1", role: "assistant" as const, text: "Reply 1" }, ...view.messages],
    };
    expect(
      prependPage(held, page(turn(1), { earlier: 2 }), "p2")!.messages.map((message) => message.id),
    ).toEqual(["p1", "a1", "p2", "a2", "sid-inflight"]);
  });

  it("places nothing when the view no longer holds that message", () => {
    expect(prependPage(view, page(turn(0), { before: "p9" }), "p9")).toBeUndefined();
  });
});

describe("readMessage", () => {
  /** Runtime at its edge: answers a window that starts at a held message, and the whole history. */
  function windowRuntime(messages: Message[]) {
    const reads: (ConversationOptions | undefined)[] = [];
    const conversation = async (
      _botId: string,
      options?: ConversationOptions,
    ): Promise<Conversation> => {
      reads.push(options);
      const base = {
        botId: "shared",
        approvals: [],
        files: [],
        activity: { state: "done" as const },
      };
      if (!options) return { ...base, messages };
      // A progress line is drawn from its reply's row and has no row of its own to start at.
      const start = messages.findIndex(
        (message) => message.id === options.window?.start && !message.interim,
      );
      if (!options.window?.start || options.window.turns !== undefined)
        throw new Error(`Unexpected read ${JSON.stringify(options)}`);
      // A start the runtime cannot find falls back to the latest page.
      return { ...base, messages: messages.slice(start < 0 ? -2 : start) };
    };
    return { runtime: { conversation }, reads };
  }

  const messages: Message[] = Array.from({ length: 40 }, (_, n) => ({
    id: `m${n}`,
    role: n % 2 ? ("assistant" as const) : ("user" as const),
    text: `Message ${n}`,
  }));

  it("finds a message in the window that starts at it, without reading the whole history", async () => {
    const { runtime, reads } = windowRuntime(messages);
    expect(await readMessage(runtime, "shared", "m31")).toEqual(messages[31]);
    expect(reads).toEqual([{ window: { start: "m31" } }]);
  });

  it("reads the whole history for a message the window does not hold, such as a progress line", async () => {
    const line: Message = {
      id: "m3-progress-0",
      role: "assistant",
      text: "Checking the gate",
      interim: true,
    };
    const { runtime, reads } = windowRuntime([...messages.slice(0, 4), line, ...messages.slice(4)]);
    expect(await readMessage(runtime, "shared", line.id)).toEqual(line);
    expect(reads).toEqual([{ window: { start: line.id } }, undefined]);
  });

  it("answers nothing for a message that is in neither", async () => {
    const { runtime } = windowRuntime(messages);
    expect(await readMessage(runtime, "shared", "gone")).toBeUndefined();
  });
});
