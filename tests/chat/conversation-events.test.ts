import { afterEach, describe, expect, it, vi } from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { setTimeout as realDelay } from "node:timers/promises";
import { createServer, request as httpRequest } from "node:http";
import { connect as netConnect, type AddressInfo } from "node:net";
import type { FastifyReply } from "fastify";
import { createApp } from "../../src/server/app.js";
import { LIVE_TICK_MS, TURN_HOLD_MS, TURN_TICK_MS } from "../../src/server/conversation-routes.js";
import { loadConfig } from "../../src/server/config.js";
import {
  eventStreamConnection,
  FAST_PING_MS,
  MAX_STREAMS_PER_USER,
} from "../../src/server/event-stream.js";
import { hash } from "../../src/server/auth.js";
import { LiveTools } from "../../src/server/live-tools.js";
import type {
  Activity,
  Bot,
  ConversationListener,
  Inflight,
  Message,
  Runtime,
  ToolCall,
} from "../../src/shared/types.js";
const origin = "http://127.0.0.1:3000";
const apps: { close(): Promise<unknown>; server: { closeAllConnections(): void } }[] = [];
// Under concurrent load on Node 24, app.close() waited on an accepted socket that had sent no request, which
// Node 24 does not count as idle. Every connection here belongs to the test, so cleanup closes them first. The
// shutdown test below calls app.close() directly, with a stream open, so preClose stays covered.
afterEach(async () => {
  vi.useRealTimers();
  for (const app of apps.splice(0)) {
    app.server.closeAllConnections();
    await app.close();
  }
});

// The server throttles notices with setTimeout and Date.now (a second for roster and change notices, a quarter
// second for live reply growth). Every test runs those on virtual time, so a throttle costs nothing to wait out
// and its length is still observable. Sockets and streams stay real, so after moving the clock a test gives
// them a moment of real time to deliver whatever the server wrote.
const virtualClock: Parameters<typeof vi.useFakeTimers>[0] = {
  toFake: ["setTimeout", "clearTimeout", "Date"],
};
/** Waits in real time (without moving virtual timers) until a condition holds or 5 s pass. */
async function waitReal(ready: () => boolean, what: string, ms = 5_000) {
  const deadline = performance.now() + ms;
  while (!ready()) {
    if (performance.now() > deadline) throw new Error(what);
    await realDelay(5);
  }
}

/** Moves virtual time forward, then lets real sockets deliver what the server wrote meanwhile. */
async function pass(ms: number) {
  await vi.advanceTimersByTimeAsync(ms);
  await realDelay(25);
}

// An app contract double whose watched conversations change when a test says so.
function runtimeDouble() {
  const watchers = new Map<string, Set<ConversationListener>>();
  const rosterWatchers = new Set<() => void>();
  const bots: Bot[] = [
    { id: "shared", name: "Shared", model: "test", shared: true, activity: "idle" },
  ];
  const fixed: Partial<Runtime> = {
    watchRoster(changed) {
      rosterWatchers.add(changed);
      return () => {
        rosterWatchers.delete(changed);
      };
    },
    botDetail: async (botId) => ({
      id: botId,
      name: "Shared",
      model: "test",
      shared: true,
      activity: "idle",
      instructions: "Saved soul",
      enabledMcpServers: ["calendar"],
      availableMcpServers: ["calendar", "notes"],
      enabledTools: ["terminal"],
      enabledSkills: ["research"],
    }),
    status: async () => ({ connected: true }),
    capabilities: async () => new Proxy({}, { get: () => ({ supported: true }) }) as never,
    listBots: vi.fn(async () => bots),
    inflight: (botId) => ({
      botId,
      message: { id: "sid-inflight", role: "assistant", text: "Live reply" },
      activity: { state: "thinking" },
      toolCalls: [],
    }),
    conversation: async (botId) => ({
      botId,
      messages: [],
      activity: { state: "idle" },
      approvals: [],
      files: [],
    }),
    submit: async (input) => ({ requestId: input.requestId, status: "accepted", runId: "run" }),
    lookupSubmission: async () => null,
    routines: async () => [],
    discoverEvents: async (cursor) => ({ cursor, events: [] }),
    close: async () => {},
    watch(botId, changed) {
      const set = watchers.get(botId) ?? new Set();
      watchers.set(botId, set.add(changed));
      return () => set.delete(changed);
    },
  };
  return {
    bots,
    rosterChanged: () => {
      for (const changed of rosterWatchers) changed();
    },
    runtime: fixed as Runtime,
    change: (botId: string, ...args: Parameters<ConversationListener>) => {
      for (const changed of watchers.get(botId) ?? []) changed(...args);
    },
    watchers,
  };
}
function sessionCookie(response: Response): string {
  const cookie = response.headers.getSetCookie()[0]?.split(";")[0];
  if (!cookie) throw new Error("Expected Set-Cookie header on sign-in response.");
  return cookie;
}
async function setup() {
  const fake = runtimeDouble();
  const { app, store } = await createApp(
    loadConfig({ LOCAL_DEV_AUTH: "true", APP_DATABASE: ":memory:" }),
    fake.runtime,
    { background: false },
  );
  apps.push(app);
  const base = await app.listen({ port: 0, host: "127.0.0.1" });
  const signIn = await fetch(`${base}/api/auth/local`, {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ member: "one" }),
  });
  const cookie = sessionCookie(signIn);
  const { csrfToken } = (await signIn.json()) as { csrfToken: string };
  vi.useFakeTimers(virtualClock);
  return { ...fake, app, store, base, cookie, csrfToken };
}
/** Reads server-sent text as it arrives, so a test can wait for the next notice. Waiting moves virtual time too. */
async function stream(url: string, cookie: string, headers: Record<string, string> = { cookie }) {
  const response = await fetch(url, { headers });
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let text = "",
    done = false;
  const pump = (async () => {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) {
        done = true;
        return;
      }
      text += chunk.value;
    }
  })().catch(() => {
    done = true;
  });
  return {
    response,
    get text() {
      return text;
    },
    get done() {
      return done;
    },
    notices: () => text.split("data: change\n\n").length - 1,
    /** Waits in real time (without advancing virtual timers) for socket data already written. */
    waitFor: (ready: () => boolean, ms = 5_000) =>
      waitReal(ready, `Stream never got there: ${JSON.stringify(text)}`, ms),
    until: async (ready: () => boolean, ms = 5_000) => {
      // Real elapsed time bounds the wait, since Date is virtual.
      const deadline = performance.now() + ms;
      while (!ready()) {
        if (performance.now() > deadline)
          throw new Error(`Stream never got there: ${JSON.stringify(text)}`);
        await vi.advanceTimersByTimeAsync(10);
        await realDelay(2);
      }
    },
    close: () => reader.cancel().then(() => pump),
  };
}

describe("conversation change stream", () => {
  it("rebuilds inflight redaction when another assistant becomes private", async () => {
    const s = await setup();
    const events = await stream(`${s.base}/api/bots/shared/events?inflight=1`, s.cookie);
    await events.until(() => events.text.includes("retry"));
    s.runtime.inflight = (botId) => ({
      botId,
      message: {
        id: "sid-inflight",
        role: "assistant",
        text: "Private reply",
        reasoning: "Private thought",
        origin: { kind: "agent", visibility: "activity", handle: "hidden" },
      },
      activity: { state: "working" },
      toolCalls: [
        {
          id: "call",
          name: "message_agent",
          arguments: JSON.stringify({ target: "hidden", text: "private input" }),
          result: "private output",
          status: "running",
        },
      ],
    });
    s.store.presentations.savePresentation("hidden", { shared: false, ownerId: "local-two" });
    s.change("shared", "inflight");
    await events.until(() => events.text.includes("event: inflight"));
    expect(events.text).not.toContain("Private reply");
    expect(events.text).not.toContain("Private thought");
    expect(events.text).not.toContain("private input");
    expect(events.text).not.toContain("private output");
    expect(events.text).toContain("another member's assistant");
    await events.close();
  });
  it("sends a turn stream nothing live from a runtime that cannot read turns, and its change notices as before", async () => {
    const s = await setup();
    const events = await stream(`${s.base}/api/bots/shared/events?inflight=3`, s.cookie);
    await events.until(() => events.text.includes("retry"));
    s.change("shared", "inflight");
    await vi.advanceTimersByTimeAsync(300);
    s.change("shared");
    await events.until(() => events.notices() === 1);
    // Neither a live event nor an extra notice landed before the structural change arrived.
    expect(events.text).not.toContain("event:");
    expect(events.notices()).toBe(1);
    await events.close();
  });
  // An empty tick finds no reply because a structural read is pending. On ?inflight=1, as before turn streams,
  // it spends its quarter second; a turn stream gives it back, so the reply its server read restores goes at once.
  it.each([
    ["1", "inflight", 250],
    ["3", "turn", 0],
  ] as const)(
    "?inflight=%s sends the reply after an empty tick %s event at %i ms",
    async (mode, event, wait) => {
      const s = await setup();
      const events = await stream(`${s.base}/api/bots/shared/events?inflight=${mode}`, s.cookie);
      await events.until(() => events.text.includes("retry"));
      s.runtime.inflight = () => undefined;
      s.runtime.turn = () => undefined;
      s.change("shared", "inflight");
      await vi.advanceTimersByTimeAsync(10);
      const reply = {
        botId: "shared",
        message: { id: "sid-inflight", role: "assistant" as const, text: "Back" },
        activity: { state: "thinking" as const, runId: "run" },
        toolCalls: [],
      };
      s.runtime.inflight = () => reply;
      s.runtime.turn = () => ({ ...reply, version: "b:1:1", turn: { messages: [], after: null } });
      s.change("shared", "inflight");
      if (wait) {
        await pass(wait - 50);
        expect(events.text.includes(`event: ${event}`)).toBe(false);
        await vi.advanceTimersByTimeAsync(100);
      } else {
        await vi.advanceTimersByTimeAsync(0);
      }
      await events.waitFor(() => events.text.includes(`event: ${event}`));
      await events.close();
    },
  );
  describe("inflight growth notices", () => {
    const live = (
      text: string,
      extra: Partial<Message> = {},
      id = "sid-inflight",
      toolCalls: ToolCall[] = [],
      activity: Activity = { state: "thinking", runId: "run" },
    ) => ({
      botId: "shared",
      message: { id, role: "assistant" as const, text, ...extra },
      activity,
      toolCalls,
    });
    /**
     * Sets the live reply, notices it, and resolves with what the stream wrote for it, if anything.
     * Pass `writes: false` when the server should stay silent: it then waits out the throttle and a moment more.
     */
    async function send(
      s: Awaited<ReturnType<typeof setup>>,
      events: Awaited<ReturnType<typeof stream>>,
      value: Inflight,
      writes = true,
    ) {
      let reads = 0;
      s.runtime.inflight = () => {
        reads++;
        return value;
      };
      const before = events.text.length;
      s.change("shared", "inflight");
      await vi.advanceTimersByTimeAsync(250);
      if (writes)
        await events.until(() => events.text.length > before && events.text.endsWith("\n\n"));
      else {
        await events.until(() => reads > 0);
        await realDelay(25);
      }
      return events.text.slice(before);
    }
    const frames = (text: string) =>
      text
        .split("\n\n")
        .filter((frame) => frame.startsWith("event:"))
        .map((frame) => {
          const [event = "", data = ""] = frame.split("\n");
          return [event.slice(7), JSON.parse(data.slice(6))] as const;
        });

    it("keeps the ?inflight=1 payload as it was, whole on every notice", async () => {
      const s = await setup();
      const events = await stream(`${s.base}/api/bots/shared/events?inflight=1`, s.cookie);
      await events.until(() => events.text.includes("retry"));
      const first = await send(s, events, live("Hello"));
      const second = await send(s, events, live("Hello there", { reasoning: "Hmm" }));
      expect(first).toBe(
        'event: inflight\ndata: {"botId":"shared","message":{"id":"sid-inflight","role":"assistant","text":"Hello"},"activity":{"state":"thinking","runId":"run"},"toolCalls":[]}\n\n',
      );
      expect(second).toBe(
        'event: inflight\ndata: {"botId":"shared","message":{"id":"sid-inflight","role":"assistant","text":"Hello there","reasoning":"Hmm"},"activity":{"state":"thinking","runId":"run"},"toolCalls":[]}\n\n',
      );
      await events.close();
    });

    it("sends ?inflight=2 growth as a delta on a base, and everything else whole", async () => {
      const s = await setup();
      const events = await stream(`${s.base}/api/bots/shared/events?inflight=2`, s.cookie);
      await events.until(() => events.text.includes("retry"));
      const call: ToolCall = { id: "call", name: "web_search", arguments: "{}", status: "running" };
      const out = [
        await send(s, events, live("Hello")),
        await send(s, events, live("Hello there", { reasoning: "Hm" })),
        await send(
          s,
          events,
          live("Hello there, partner", { reasoning: "Hm, ok" }, "sid-inflight", [call], {
            state: "working",
            runId: "run",
          }),
        ),
        // Nothing grew: no event at all.
        await send(
          s,
          events,
          live("Hello there, partner", { reasoning: "Hm, ok" }, "sid-inflight", [call], {
            state: "working",
            runId: "run",
          }),
          false,
        ),
        // Not an extension of what was sent: whole again, then a delta from there.
        await send(s, events, live("Howdy", { reasoning: "Hm, ok" })),
        await send(s, events, live("Howdy y'all", { reasoning: "Hm, ok" })),
        // A new message id starts over.
        await send(s, events, live("Howdy y'all, again", {}, "next-inflight")),
        // Anything else about the message changing cannot ride on a delta.
        await send(
          s,
          events,
          live("Howdy y'all, again!", { createdAt: "2026-10-25T00:00:00Z" }, "next-inflight"),
        ),
      ];
      expect(out[3]).toBe("");
      expect(frames(out.join(""))).toEqual([
        ["inflight", live("Hello")],
        [
          "inflight-delta",
          {
            botId: "shared",
            messageId: "sid-inflight",
            baseTextLength: 5,
            baseReasoningLength: 0,
            appendText: " there",
            appendReasoning: "Hm",
            activity: { state: "thinking", runId: "run" },
          },
        ],
        [
          "inflight-delta",
          {
            botId: "shared",
            messageId: "sid-inflight",
            baseTextLength: 11,
            baseReasoningLength: 2,
            appendText: ", partner",
            appendReasoning: ", ok",
            activity: { state: "working", runId: "run" },
            toolCalls: [call],
          },
        ],
        ["inflight", live("Howdy", { reasoning: "Hm, ok" })],
        [
          "inflight-delta",
          {
            botId: "shared",
            messageId: "sid-inflight",
            baseTextLength: 5,
            baseReasoningLength: 6,
            appendText: " y'all",
            activity: { state: "thinking", runId: "run" },
          },
        ],
        ["inflight", live("Howdy y'all, again", {}, "next-inflight")],
        [
          "inflight",
          live("Howdy y'all, again!", { createdAt: "2026-10-25T00:00:00Z" }, "next-inflight"),
        ],
      ]);
      await events.close();
    });

    it("reuses the viewer's tool snapshot for growth until privacy or tool state changes", async () => {
      const s = await setup();
      const events = await stream(`${s.base}/api/bots/shared/events?inflight=2`, s.cookie);
      await events.until(() => events.text.includes("retry"));
      const tools = new LiveTools();
      let serialized = 0;
      const call = {
        id: "tool",
        name: "read",
        status: "completed" as const,
        result: "hidden's data",
        toJSON() {
          serialized++;
          return { ...this };
        },
      };
      tools.set(call);
      const grow = (text: string) => send(s, events, live(text, {}, "reply", tools.snapshot()));
      expect(await grow("Hi")).toContain("hidden's data");
      serialized = 0;
      expect(await grow("Hi!")).not.toContain("toolCalls");
      expect(serialized).toBe(0);
      s.store.presentations.savePresentation("hidden", { shared: false, ownerId: "local-two" });
      const hidden = await grow("Hi!!");
      expect(hidden).toContain("another member's assistant");
      expect(hidden).not.toContain("hidden's data");
      tools.set({ id: "tool", name: "read", status: "completed", result: "public result" });
      expect(await grow("Hi!!!")).toContain("public result");
      await events.close();
    });

    it("refreshes privacy before sending initial tools if sharing changed during setup", async () => {
      const s = await setup();
      s.store.presentations.savePresentation("already-private", {
        shared: false,
        ownerId: "local-two",
      });
      // A disconnected roster makes redaction fetch names again after the route's access check.
      let reads = 0;
      s.runtime.listBots = async () => {
        if (++reads === 2)
          s.store.presentations.savePresentation("new-private", {
            shared: false,
            ownerId: "local-two",
          });
        return s.bots.map((bot) => ({ ...bot, activity: "disconnected" as const }));
      };
      const tools = new LiveTools();
      tools.set({ id: "call", name: "read", status: "completed", result: "new-private output" });
      s.runtime.inflight = () => live("Hi", {}, "reply", tools.snapshot());
      const events = await stream(`${s.base}/api/bots/shared/events?inflight=2&state=1`, s.cookie);
      await events.until(() => events.text.includes("event: inflight"));
      expect(events.text).not.toContain("new-private output");
      expect(events.text).toContain("another member's assistant");
      await events.close();
    });

    it("keeps one tool snapshot private across viewers and whole turn updates", async () => {
      const s = await setup();
      const login = await fetch(`${s.base}/api/auth/local`, {
        method: "POST",
        headers: { origin, "content-type": "application/json" },
        body: JSON.stringify({ member: "two" }),
      });
      const other = sessionCookie(login);
      s.store.presentations.savePresentation("private-bot", {
        shared: false,
        ownerId: "local-one",
      });
      const tools = new LiveTools();
      tools.set({ id: "call", name: "read", status: "completed", result: "private-bot output" });
      let version = "b:1:1";
      s.runtime.turn = () => ({
        ...live("Hi", {}, "reply", tools.snapshot()),
        version,
        turn: { messages: [], after: null },
      });
      const url = `${s.base}/api/bots/shared/events?inflight=3&state=1`;
      const mine = await stream(url, s.cookie);
      await mine.until(() => mine.text.includes("private-bot output"));
      const theirs = await stream(url, other);
      await theirs.until(() => theirs.text.includes("event: turn"));
      version = "b:1:2";
      s.change("shared", "inflight");
      for (const opened of [mine, theirs]) await opened.until(() => opened.text.includes(version));
      expect(frames(mine.text).map(([, data]) => data.toolCalls[0].result)).toEqual([
        "private-bot output",
        "private-bot output",
      ]);
      expect(theirs.text).not.toContain("private-bot");
      expect(theirs.text).toContain("another member's assistant");
      await Promise.all([mine.close(), theirs.close()]);
    });

    it("detects in-place changes from runtimes that reuse mutable tool arrays", async () => {
      const s = await setup();
      const events = await stream(`${s.base}/api/bots/shared/events?inflight=2`, s.cookie);
      await events.until(() => events.text.includes("retry"));
      const calls: ToolCall[] = [{ id: "tool", name: "read", status: "running" }];
      await send(s, events, live("Hi", {}, "reply", calls));
      calls[0]!.status = "failed";
      calls[0]!.error = "unavailable";
      expect(frames(await send(s, events, live("Hi!", {}, "reply", calls)))).toMatchObject([
        ["inflight-delta", { appendText: "!", toolCalls: calls }],
      ]);
      await events.close();
    });

    it("starts again whole after a change notice, which clients answer by dropping the live reply", async () => {
      const s = await setup();
      const events = await stream(`${s.base}/api/bots/shared/events?inflight=2`, s.cookie);
      await events.until(() => events.text.includes("retry"));
      await send(s, events, live("Hello"));
      s.change("shared");
      await events.until(() => events.notices() === 1);
      expect(frames(await send(s, events, live("Hello there")))).toEqual([
        ["inflight", live("Hello there")],
      ]);
      await events.close();
    });

    it("measures growth on the redacted reply, so a hidden handoff never leaks through a delta", async () => {
      const s = await setup();
      const events = await stream(`${s.base}/api/bots/shared/events?inflight=2`, s.cookie);
      await events.until(() => events.text.includes("retry"));
      s.store.presentations.savePresentation("hidden", { shared: false, ownerId: "local-two" });
      const handoff = (text: string, reasoning: string, result: string): Inflight =>
        live(
          text,
          { reasoning, origin: { kind: "agent", visibility: "activity", handle: "hidden" } },
          "sid-inflight",
          [
            {
              id: "call",
              name: "message_agent",
              arguments: JSON.stringify({ target: "hidden", text: "private input" }),
              result,
              status: "running",
            },
          ],
        );
      const out = [
        await send(s, events, handoff("Private reply", "Private thought", "private output")),
        // Raw text keeps growing while what this person may see stays the same.
        await send(
          s,
          events,
          handoff("Private reply, more", "Private thought, more", "private output, more"),
          false,
        ),
        await send(s, events, live("Public now")),
      ].join("");
      expect(out).not.toMatch(/Private (reply|thought)|private (input|output)|more/);
      expect(frames(out).map(([event]) => event)).toEqual(["inflight", "inflight"]);
      await events.close();
    });

    it("delivers first text over pending reasoning immediately, then batches growth from that frame", async () => {
      const s = await setup();
      let value = live("");
      s.runtime.turn = () => ({ ...value, version: "b:1:1", turn: { messages: [], after: null } });
      s.runtime.inflight = () => value;
      const url = `${s.base}/api/bots/shared/events?state=1&inflight=`;
      const events = await stream(url + "3", s.cookie);
      const legacy = await stream(url + "2", s.cookie);
      await events.waitFor(() => frames(events.text).length === 1);
      await legacy.waitFor(() => frames(legacy.text).length === 1);
      expect(frames(events.text)[0]?.[0]).toBe("turn");
      expect(frames(legacy.text)[0]?.[0]).toBe("inflight");
      value = live("", { reasoning: "Thinking" });
      s.change("shared", "inflight");
      await pass(5);
      expect(frames(events.text)).toHaveLength(1);
      value = live("Hi", { reasoning: "Thinking" });
      s.change("shared", "inflight", undefined, true);
      await vi.advanceTimersByTimeAsync(0);
      await events.waitFor(() => frames(events.text).length === 2);
      expect(frames(events.text).slice(1)).toMatchObject([
        ["inflight-delta", { baseTextLength: 0, appendText: "Hi", appendReasoning: "Thinking" }],
      ]);
      value = live("Hi there", { reasoning: "Thinking" });
      s.change("shared", "inflight");
      await pass(TURN_TICK_MS - 1);
      expect(frames(events.text)).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1);
      await events.waitFor(() => frames(events.text).length === 3);
      expect(frames(events.text).slice(2)).toMatchObject([
        ["inflight-delta", { baseTextLength: 2, appendText: " there" }],
      ]);
      expect(frames(legacy.text)).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(LIVE_TICK_MS);
      await legacy.waitFor(() => frames(legacy.text).length === 2);
      expect(frames(legacy.text).slice(1)).toMatchObject([
        ["inflight-delta", { baseTextLength: 0, appendText: "Hi there" }],
      ]);
      await Promise.all([events.close(), legacy.close()]);
    });

    it.each([
      ["1", LIVE_TICK_MS],
      ["2", LIVE_TICK_MS],
      ["3", TURN_TICK_MS],
    ] as const)(
      "?inflight=%s sends growth at most once every %i ms, and nothing while nothing changes",
      async (mode, tick) => {
        const s = await setup();
        const events = await stream(`${s.base}/api/bots/shared/events?inflight=${mode}`, s.cookie);
        await events.until(() => events.text.includes("retry"));
        const grow = (text: string) => {
          const value = live(text);
          s.runtime.inflight = () => value;
          s.runtime.turn = () => ({
            ...value,
            version: "b:1:1",
            turn: { messages: [], after: null },
          });
          s.change("shared", "inflight");
        };
        const count = () => frames(events.text).length;
        // The first growth goes at once, and the clock stands still from here, so the window is measured from it.
        grow("Hello");
        await vi.advanceTimersByTimeAsync(0);
        await events.waitFor(() => count() === 1);
        grow("Hello there");
        await pass(tick - 1);
        expect(count()).toBe(1);
        await vi.advanceTimersByTimeAsync(1);
        await events.waitFor(() => count() === 2);
        // No timer runs without a notice: confirm with a later structural change on the same stream.
        await vi.advanceTimersByTimeAsync(tick * 5);
        s.change("shared");
        await events.until(() => events.notices() === 1);
        expect(count()).toBe(2);
        await events.close();
      },
    );

    it("sends a turn stream nothing when a notice finds the reply unchanged", async () => {
      const s = await setup();
      const events = await stream(`${s.base}/api/bots/shared/events?inflight=3`, s.cookie);
      await events.until(() => events.text.includes("retry"));
      let reads = 0;
      const value = live("Hello");
      s.runtime.inflight = () => value;
      s.runtime.turn = () => {
        reads++;
        return { ...value, version: "b:1:1", turn: { messages: [], after: null } };
      };
      s.change("shared", "inflight");
      await events.until(() => frames(events.text).length === 1);
      s.change("shared", "inflight");
      await events.until(() => reads === 2);
      await vi.advanceTimersByTimeAsync(TURN_TICK_MS);
      s.change("shared");
      await events.until(() => events.notices() === 1);
      expect(frames(events.text).map(([event]) => event)).toEqual(["turn"]);
      await events.close();
    });

    // A `?inflight=3` stream waits for the turn event a covered change brings, in place of its change notice. The runtime
    // names that change's version, calls `restored` when its read lands, and answers `turn` with what it built.
    describe("the change notice on a turn stream, for a change a turn event carries", () => {
      type Turn = NonNullable<ReturnType<NonNullable<Runtime["turn"]>>>;
      const turnOf = (text: string, version: string): Turn => ({
        ...live(text),
        version,
        turn: { messages: [], after: null },
      });
      async function turnStream(version = "b:1:1") {
        const s = await setup();
        let restored: (() => void) | undefined, built: Turn | undefined;
        s.runtime.followTurns = (_botId, callback) => {
          restored = callback;
          return () => {
            restored = undefined;
          };
        };
        s.runtime.turn = () => built;
        const events = await stream(`${s.base}/api/bots/shared/events?inflight=3`, s.cookie);
        await events.until(() => events.text.includes("retry"));
        return {
          s,
          events,
          version,
          /** The server's read landed with this live reply, or with none. */
          land: async (reply: Turn | undefined) => {
            built = reply;
            restored!();
            await vi.advanceTimersByTimeAsync(TURN_TICK_MS);
          },
        };
      }

      it("sends the turn event and no change notice when the event reaches the change", async () => {
        const { s, events, land } = await turnStream();
        s.change("shared", undefined, "b:1:2");
        await pass(TURN_HOLD_MS - 100);
        expect(events.notices()).toBe(0);
        await land(turnOf("Found it.", "b:1:2"));
        await events.waitFor(() => frames(events.text).length === 1);
        expect(frames(events.text).map(([event]) => event)).toEqual(["turn"]);
        await vi.advanceTimersByTimeAsync(TURN_HOLD_MS * 2);
        await land(turnOf("After hold.", "b:1:3"));
        await events.waitFor(() => frames(events.text).length === 2);
        expect(events.notices()).toBe(0);
        await events.close();
      });

      it("sends the change notice the moment a read lands that no turn event follows", async () => {
        const { s, events, land } = await turnStream();
        s.change("shared", undefined, "b:1:2");
        await land(undefined);
        await events.waitFor(() => events.notices() === 1);
        expect(frames(events.text)).toEqual([]);
        // Once: the hold ended with it.
        await vi.advanceTimersByTimeAsync(TURN_HOLD_MS * 2);
        await land(turnOf("Done.", "b:1:3"));
        await events.waitFor(() => frames(events.text).length === 1);
        expect(events.notices()).toBe(1);
        await events.close();
      });

      it("keeps waiting through a turn event from before the change, which does not carry it", async () => {
        const { s, events, land } = await turnStream();
        s.change("shared", undefined, "b:1:3");
        await land(turnOf("Early.", "b:1:2"));
        await events.waitFor(() => frames(events.text).length === 1);
        expect(frames(events.text).map(([event]) => event)).toEqual(["turn"]);
        expect(events.notices()).toBe(0);
        // The event that reaches it ends the wait; a version from another process orders against nothing and never does.
        await land(turnOf("Later.", "other:1:9"));
        await events.waitFor(() => frames(events.text).length === 2);
        expect(events.notices()).toBe(0);
        await vi.advanceTimersByTimeAsync(TURN_HOLD_MS);
        await events.waitFor(() => events.notices() === 1);
        await events.close();
      });

      it("holds one wait for several changes, for the newest of them", async () => {
        const { s, events, land } = await turnStream();
        s.change("shared", undefined, "b:1:2");
        s.change("shared", undefined, "b:1:4");
        s.change("shared", undefined, "b:1:3");
        await land(turnOf("Three.", "b:1:3"));
        await events.waitFor(() => frames(events.text).length === 1);
        expect(events.notices()).toBe(0);
        await land(turnOf("Four.", "b:1:4"));
        await events.waitFor(() => frames(events.text).length === 2);
        await vi.advanceTimersByTimeAsync(TURN_HOLD_MS * 2);
        await land(turnOf("Five.", "b:1:5"));
        await events.waitFor(() => frames(events.text).length === 3);
        expect(events.notices()).toBe(0);
        await events.close();
      });

      it("sends the change notice after TURN_HOLD_MS when no read lands, and not before", async () => {
        const { s, events } = await turnStream();
        s.change("shared", undefined, "b:1:2");
        await pass(TURN_HOLD_MS - 1);
        expect(events.notices()).toBe(0);
        await vi.advanceTimersByTimeAsync(2);
        await events.waitFor(() => events.notices() === 1);
        await events.close();
      });

      // The read that lands while the client has not taken what it was sent is answered once the client catches up, and
      // still counts as the read the held change waits for. If the stalled tick used it up, the change would wait out
      // the whole hold even though its read had landed.
      it("sends the change notice when the read that landed during a stalled client's backlog is answered", async () => {
        const s = await setup();
        let restored: (() => void) | undefined, built: Turn | undefined;
        s.runtime.followTurns = (_botId, callback) => {
          restored = callback;
          return () => {
            restored = undefined;
          };
        };
        s.runtime.turn = () => built;
        const responses: import("node:http").ServerResponse[] = [];
        s.app.server.on("request", (req, res) => {
          if (req.url?.includes("/events")) responses.push(res);
        });
        // A real client socket that stops reading after the stream opens, as a stalled phone does.
        const url = new URL(s.base);
        const response = await new Promise<import("node:http").IncomingMessage>((resolve) => {
          httpRequest(
            {
              host: url.hostname,
              port: url.port,
              path: "/api/bots/shared/events?inflight=3",
              headers: { cookie: s.cookie },
            },
            resolve,
          ).end();
        });
        let text = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => {
          text += chunk;
        });
        await waitReal(() => text.includes("retry"), "The stream never opened");
        response.pause();
        const socket = responses[0];
        if (!socket) throw new Error("Expected server response socket.");
        const write = socket.write.bind(socket) as (...args: unknown[]) => boolean;
        const noticeWrites: number[] = [];
        vi.spyOn(socket, "write").mockImplementation((...args: unknown[]) => {
          if (args[0] === "data: change\n\n") noticeWrites.push(Date.now());
          return write(...args);
        });
        // Grow the reply half a megabyte a tick until the socket holds an update the client has not taken. How much the
        // kernel takes before then differs between machines, so nothing here counts on a size for it.
        let reply = "";
        for (let tick = 0; !socket.writableNeedDrain; tick++) {
          if (tick >= 60) throw new Error("The socket never filled");
          reply += "x".repeat(512 * 1024);
          built = turnOf(reply, "b:1:1");
          s.change("shared", "inflight");
          await pass(TURN_TICK_MS);
        }
        // A change a turn event would carry, and the read that follows it landing with no live reply to send.
        const changedAt = Date.now();
        s.change("shared", undefined, "b:1:2");
        built = undefined;
        restored!();
        await pass(TURN_TICK_MS);
        expect(noticeWrites).toEqual([]);
        // The client catches up. The answer to that read finds nothing to send, so it releases the held notice now.
        response.resume();
        await waitReal(() => !socket.writableNeedDrain, "The client never caught up", 10_000);
        await vi.advanceTimersByTimeAsync(TURN_TICK_MS);
        await waitReal(() => noticeWrites.length === 1, "Held notice never wrote");
        expect(noticeWrites).toHaveLength(1);
        // The premise: this is before the hold would have ended on its own.
        expect(noticeWrites[0]! - changedAt).toBeLessThan(TURN_HOLD_MS);
        await pass(TURN_HOLD_MS * 2);
        expect(noticeWrites).toHaveLength(1);
        response.destroy();
      });

      it("sends a change that names no version at once, as a write's own notice and every other change do", async () => {
        const { s, events } = await turnStream();
        s.change("shared");
        await vi.advanceTimersByTimeAsync(0);
        await events.waitFor(() => events.notices() === 1);
        await events.close();
      });

      it("sends the change notice at once from a runtime that cannot read turns, whatever version it names", async () => {
        const s = await setup();
        const events = await stream(`${s.base}/api/bots/shared/events?inflight=3`, s.cookie);
        await events.until(() => events.text.includes("retry"));
        s.change("shared", undefined, "b:1:2");
        await vi.advanceTimersByTimeAsync(0);
        await events.waitFor(() => events.notices() === 1);
        await events.close();
      });

      it.each(["1", "2"])(
        "never waits on ?inflight=%s, which gets no turn events",
        async (mode) => {
          const s = await setup();
          s.runtime.followTurns = () => () => {};
          s.runtime.turn = () => undefined;
          const events = await stream(
            `${s.base}/api/bots/shared/events?inflight=${mode}`,
            s.cookie,
          );
          await events.until(() => events.text.includes("retry"));
          s.change("shared", undefined, "b:1:2");
          await vi.advanceTimersByTimeAsync(0);
          await events.waitFor(() => events.notices() === 1);
          await events.close();
        },
      );

      it("stops waiting when the stream closes, leaving no timer behind", async () => {
        const { s, events } = await turnStream();
        await events.close();
        // Watch the hold's own timer rather than the global count, which other timers of the app change on their
        // own schedule (a throttle firing during the wait made the count drop on a busy runner).
        const holds: unknown[] = [],
          cleared: unknown[] = [];
        const set = globalThis.setTimeout,
          clear = globalThis.clearTimeout;
        // Wrap the active fake timers directly instead of vi.spyOn: Vitest's restoreAllMocks()
        // would otherwise re-apply the captured fake function after vi.useRealTimers() restores
        // Node's real timers, stalling later files in a shared worker.
        globalThis.setTimeout = ((handler: () => void, ms?: number, ...rest: unknown[]) => {
          const timer = set(handler, ms, ...rest);
          if (ms === TURN_HOLD_MS) holds.push(timer);
          return timer;
        }) as typeof setTimeout;
        globalThis.clearTimeout = (timer?: Parameters<typeof clearTimeout>[0]) => {
          cleared.push(timer);
          return clear(timer);
        };
        try {
          const held = await stream(`${s.base}/api/bots/shared/events?inflight=3`, s.cookie);
          await held.until(() => held.text.includes("retry"));
          s.change("shared", undefined, "b:1:2");
          expect(holds).toHaveLength(1);
          await held.close();
          await waitReal(() => cleared.includes(holds[0]), "Hold timer was never cleared");
          expect(cleared).toContain(holds[0]);
        } finally {
          globalThis.setTimeout = set;
          globalThis.clearTimeout = clear;
        }
      });
    });

    // A mid-turn control barrier (such as tool.started or question.asked) arrives while live growth is
    // still waiting for its tick: flush the buffered update strictly before `data: change`, never after.
    it.each([
      ["1", ["Hello", "Hello there"]],
      ["2", ["Hello", " there"]],
    ] as const)(
      "?inflight=%s flushes pending growth before a control barrier's change notice, with nothing after",
      async (mode, expected) => {
        const s = await setup();
        const events = await stream(`${s.base}/api/bots/shared/events?inflight=${mode}`, s.cookie);
        await events.until(() => events.text.includes("retry"));
        s.runtime.inflight = () => live("Hello");
        s.change("shared", "inflight");
        await vi.advanceTimersByTimeAsync(0);
        await events.waitFor(() => frames(events.text).length === 1);
        s.runtime.inflight = () => live("Hello there");
        s.change("shared", "inflight");
        s.change("shared");
        await vi.advanceTimersByTimeAsync(0);
        await events.waitFor(() => events.notices() === 1);
        await vi.advanceTimersByTimeAsync(LIVE_TICK_MS * 2);
        s.change("shared");
        await events.until(() => events.notices() === 2);
        expect(
          frames(events.text).map(([, data]) => data.message?.text ?? data.appendText),
        ).toEqual(expected);
        // The flushed live frame must strictly precede the structural change notice on the wire.
        const changeIndex = events.text.indexOf("data: change\n\n");
        const lastEventIndex = events.text.lastIndexOf("event: ");
        expect(changeIndex).toBeGreaterThan(-1);
        expect(lastEventIndex).toBeLessThan(changeIndex);
        await events.close();
      },
    );

    // When the turn has already ended (no live reply left), the structural notice sends at once with no extra frame.
    it.each(["1", "2"])(
      "?inflight=%s sends no extra live frame when the turn already ended before the change notice",
      async (mode) => {
        const s = await setup();
        const events = await stream(`${s.base}/api/bots/shared/events?inflight=${mode}`, s.cookie);
        await events.until(() => events.text.includes("retry"));
        s.runtime.inflight = () => live("Hello");
        s.change("shared", "inflight");
        await vi.advanceTimersByTimeAsync(0);
        await events.waitFor(() => frames(events.text).length === 1);
        s.runtime.inflight = () => live("Hello there");
        s.change("shared", "inflight");
        s.runtime.inflight = () => undefined;
        s.change("shared");
        await vi.advanceTimersByTimeAsync(0);
        await events.waitFor(() => events.notices() === 1);
        await vi.advanceTimersByTimeAsync(LIVE_TICK_MS * 2);
        s.change("shared");
        await events.until(() => events.notices() === 2);
        expect(
          frames(events.text).map(([, data]) => data.message?.text ?? data.appendText),
        ).toEqual(["Hello"]);
        await events.close();
      },
    );

    // If privacy changed mid-turn, skip the synchronous barrier flush so hidden content never leaks.
    it("skips synchronous barrier flush when privacy version changed mid-turn", async () => {
      const s = await setup();
      const events = await stream(`${s.base}/api/bots/shared/events?inflight=2`, s.cookie);
      await events.until(() => events.text.includes("retry"));
      s.runtime.inflight = () => live("Hello");
      s.change("shared", "inflight");
      await vi.advanceTimersByTimeAsync(0);
      await events.waitFor(() => frames(events.text).length === 1);
      s.runtime.inflight = () =>
        live("Hello secret", {
          origin: { kind: "agent", visibility: "activity", handle: "hidden" },
        });
      s.store.presentations.savePresentation("hidden", { shared: false, ownerId: "local-two" });
      s.change("shared", "inflight");
      s.change("shared");
      await vi.advanceTimersByTimeAsync(0);
      await events.waitFor(() => events.notices() === 1);
      expect(events.text).not.toContain("secret");
      expect(frames(events.text).map(([, data]) => data.message?.text ?? data.appendText)).toEqual([
        "Hello",
      ]);
      await events.close();
    });

    // Unchanged privacyVersion across consecutive structural barriers keeps redaction warm without
    // rebuilding redactAgents or skipping the synchronous barrier flush.
    it("reuses redaction across structural barriers when privacyVersion is unchanged", async () => {
      const s = await setup();
      const events = await stream(`${s.base}/api/bots/shared/events?inflight=2`, s.cookie);
      await events.until(() => events.text.includes("retry"));
      const before = vi.mocked(s.runtime.listBots).mock.calls.length;
      s.runtime.inflight = () => live("First");
      s.change("shared", "inflight");
      await vi.advanceTimersByTimeAsync(0);
      await events.waitFor(() => frames(events.text).length === 1);
      // Two back-to-back structural barriers with buffered growth in between.
      s.runtime.inflight = () => live("First second");
      s.change("shared", "inflight");
      s.change("shared");
      s.runtime.inflight = () => live("First second third");
      s.change("shared", "inflight");
      s.change("shared");
      await vi.advanceTimersByTimeAsync(LIVE_TICK_MS);
      await events.waitFor(() => frames(events.text).length === 3);
      // Every buffered update was synchronously flushed because redact stayed populated.
      expect(frames(events.text).map(([, data]) => data.message?.text ?? data.appendText)).toEqual([
        "First",
        " second",
        " third",
      ]);
      expect(vi.mocked(s.runtime.listBots).mock.calls.length).toBe(before);
      await events.close();
    });

    it("?inflight=3 flushes buffered growth on a versioned control barrier and skips redundant hold when covered", async () => {
      const s = await setup();
      let built: NonNullable<ReturnType<NonNullable<Runtime["turn"]>>> | undefined;
      s.runtime.followTurns = () => () => {};
      s.runtime.turn = () => built;
      const events = await stream(`${s.base}/api/bots/shared/events?inflight=3`, s.cookie);
      await events.until(() => events.text.includes("retry"));
      built = { ...live("Hello"), version: "b:1:1", turn: { messages: [], after: null } };
      s.change("shared", "inflight");
      await vi.advanceTimersByTimeAsync(0);
      await events.waitFor(() => frames(events.text).length === 1);
      // Buffer growth within TURN_TICK_MS, then emit a versioned control barrier at b:1:2.
      built = { ...live("Hello there"), version: "b:1:2", turn: { messages: [], after: null } };
      s.change("shared", "inflight");
      s.change("shared", undefined, "b:1:2");
      await vi.advanceTimersByTimeAsync(0);
      await events.waitFor(() => frames(events.text).length === 2);
      expect(frames(events.text).map(([event, data]) => [event, data.message?.text])).toEqual([
        ["turn", "Hello"],
        ["turn", "Hello there"],
      ]);
      // Because the flushed turn event already reached b:1:2, no fallback change notice fires.
      await vi.advanceTimersByTimeAsync(TURN_HOLD_MS * 2);
      built = { ...live("Hello there!"), version: "b:1:3", turn: { messages: [], after: null } };
      s.change("shared", "inflight");
      await vi.advanceTimersByTimeAsync(TURN_TICK_MS);
      await events.waitFor(() => frames(events.text).length === 3);
      expect(events.notices()).toBe(0);
      await events.close();
    });

    it("writes nothing more to a client that stops reading until it catches up, then sends all it missed as one delta", async () => {
      const s = await setup();
      const responses: import("node:http").ServerResponse[] = [];
      s.app.server.on("request", (req, res) => {
        if (req.url?.includes("/events")) responses.push(res);
      });
      // A real client socket that stops reading after the stream opens, as a stalled phone does.
      const url = new URL(s.base);
      const response = await new Promise<import("node:http").IncomingMessage>((resolve) => {
        httpRequest(
          {
            host: url.hostname,
            port: url.port,
            path: "/api/bots/shared/events?inflight=2",
            headers: { cookie: s.cookie },
          },
          resolve,
        ).end();
      });
      let text = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => {
        text += chunk;
      });
      await events(() => text.includes("retry"));
      response.pause();
      // What the server writes, and whether the socket still held an earlier write when it did. How much the
      // kernel takes before the socket fills differs between machines, so nothing here counts on a size for it.
      const socket = responses[0];
      if (!socket) throw new Error("Expected server response socket.");
      const write = socket.write.bind(socket) as (...args: unknown[]) => boolean;
      let largest = 0;
      const writtenWhileFull: number[] = [];
      vi.spyOn(socket, "write").mockImplementation((...args: unknown[]) => {
        const size =
          typeof args[0] === "string" && args[0].startsWith("event: ")
            ? Buffer.byteLength(args[0])
            : 0;
        if (size && socket.writableNeedDrain) writtenWhileFull.push(size);
        largest = Math.max(largest, size);
        return write(...args);
      });
      // Each tick grows the reply by half a megabyte until the loopback socket applies backpressure.
      const piece = "x".repeat(512 * 1024);
      let reply = "",
        reads = 0,
        ticks = 0,
        ticksWhileFull = 0;
      for (let tick = 0; tick < 40; tick++) {
        ticks++;
        const fullBefore = socket.writableNeedDrain;
        reply += piece;
        const value = live(reply);
        s.runtime.inflight = () => {
          reads++;
          return value;
        };
        s.change("shared", "inflight");
        await pass(LIVE_TICK_MS);
        // The socket never holds more than the one update it has not finished sending. That update is everything
        // the client missed, so it can be several ticks' growth when the kernel took the one before it.
        expect(socket.writableLength).toBeLessThanOrEqual(largest + socket.writableHighWaterMark);
        if (fullBefore && socket.writableNeedDrain) {
          ticksWhileFull++;
          if (ticksWhileFull >= 3) break;
        }
      }
      // No update was written on top of one the client had not taken, and the ticks in between read nothing.
      expect(writtenWhileFull).toEqual([]);
      expect(ticksWhileFull).toBeGreaterThanOrEqual(3);
      expect(reads).toBeLessThan(ticks);
      response.resume();
      // Wait until the stream has delivered every byte of the reply, however it was split.
      const shown = () => {
        let held = "";
        for (const [event, data] of frames(text.slice(0, text.lastIndexOf("\n\n") + 2))) {
          if (event === "inflight") held = data.message.text;
          else {
            expect(data.baseTextLength).toBe(held.length);
            held += data.appendText ?? "";
          }
        }
        return held;
      };
      await events(() => shown().length === reply.length, 10_000);
      expect(shown()).toBe(reply);
      response.destroy();
      async function events(ready: () => boolean, ms = 3000) {
        const deadline = performance.now() + ms;
        while (!ready()) {
          if (performance.now() > deadline)
            throw new Error(`Stream never got there after ${text.length} characters`);
          await vi.advanceTimersByTimeAsync(10);
          await realDelay(5);
        }
      }
    });
  });

  it("returns configuration through the lazy detail route", async () => {
    const s = await setup();
    const response = await fetch(`${s.base}/api/bots/shared`, { headers: { cookie: s.cookie } });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      instructions: "Saved soul",
      enabledMcpServers: ["calendar"],
      enabledTools: ["terminal"],
      enabledSkills: ["research"],
    });
  });
  it("sends opted-in deltas without conversation notices and keeps legacy delta notices", async () => {
    const s = await setup();
    const current = await stream(`${s.base}/api/bots/shared/events?inflight=1`, s.cookie);
    const legacy = await stream(`${s.base}/api/bots/shared/events`, s.cookie);
    await current.until(() => current.text.includes("retry"));
    for (let i = 0; i < 20; i++) s.change("shared", "inflight");
    await current.until(() => current.text.includes("event: inflight"));
    await legacy.until(() => legacy.notices() === 1);
    expect(current.text).toContain('"text":"Live reply"');
    await pass(1100);
    expect(current.notices()).toBe(0);
    s.change("shared");
    await current.until(() => current.notices() === 1);
    await current.close();
    await legacy.close();
  });
  it("refuses a request without a session, as the conversation read does", async () => {
    const s = await setup();
    for (const path of ["events", "conversation"]) {
      const response = await fetch(`${s.base}/api/bots/shared/${path}`);
      expect([path, response.status, (await response.json()).code]).toEqual([
        path,
        401,
        "session_expired",
      ]);
    }
    expect(s.watchers.get("shared")?.size ?? 0).toBe(0);
  });

  it("sends a notice when the runtime reports a change, one per burst of streamed frames", async () => {
    const s = await setup();
    const events = await stream(`${s.base}/api/bots/shared/events`, s.cookie);
    expect(events.response.status).toBe(200);
    expect(events.response.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    // An encoded body would sit in Caddy's compressor instead of reaching the browser.
    expect(events.response.headers.get("content-encoding")).toBe("identity");
    expect(events.response.headers.get("cache-control")).toBe("no-store");
    await events.until(() => events.text.includes("retry: 3000"));
    for (let token = 0; token < 50; token++) s.change("shared");
    s.change("other");
    // Advance virtual time only to fire the initial 0ms timer, then wait in real time for socket I/O
    // so the 1s throttle window is not consumed while the loopback read catches up.
    await vi.advanceTimersByTimeAsync(0);
    await events.waitFor(() => events.notices() === 1);
    s.change("shared");
    await pass(500);
    // Still within a second of the last notice: held, then sent.
    expect(events.notices()).toBe(1);
    await vi.advanceTimersByTimeAsync(500);
    await events.waitFor(() => events.notices() === 2);
    await events.close();
    await events.waitFor(() => s.watchers.get("shared")?.size === 0);
  });

  it("notifies open chats of the app's own conversation writes", async () => {
    const s = await setup();
    const events = await stream(`${s.base}/api/bots/shared/events`, s.cookie);
    await events.until(() => events.text.includes("retry"));
    const sent = await fetch(`${s.base}/api/bots/shared/messages`, {
      method: "POST",
      headers: {
        cookie: s.cookie,
        origin,
        "x-csrf-token": s.csrfToken,
        "content-type": "application/json",
      },
      body: JSON.stringify({ requestId: randomUUID(), text: "Hello" }),
    });
    expect(sent.status).toBe(200);
    await events.until(() => events.notices() === 1);
    await events.close();
  });

  it("announces a person's new draft revisions only on their own opted-in streams, without the draft", async () => {
    const s = await setup();
    const login = await fetch(`${s.base}/api/auth/local`, {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ member: "two" }),
    });
    const other = sessionCookie(login);
    const mine = await stream(`${s.base}/api/bots/shared/events?drafts=1`, s.cookie);
    const theirs = await stream(`${s.base}/api/bots/shared/events?drafts=1`, other);
    // The iOS app reads every data line as a change, so a stream that did not ask hears no drafts.
    const legacy = await stream(`${s.base}/api/bots/shared/events?inflight=1`, s.cookie);
    for (const opened of [mine, theirs, legacy])
      await opened.until(() => opened.text.includes("retry"));
    const headers = {
      cookie: s.cookie,
      origin,
      "x-csrf-token": s.csrfToken,
      "content-type": "application/json",
    };
    const save = (text: string) =>
      fetch(`${s.base}/api/bots/shared/draft`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ text, attachments: [] }),
      });
    expect((await save("Buy feed")).status).toBe(200);
    await mine.until(() => mine.text.includes("event: draft\ndata: 1\n\n"));
    // The same content again is no new revision.
    expect((await save("Buy feed")).status).toBe(200);
    // Sending clears the draft, which is the next revision.
    const sent = await fetch(`${s.base}/api/bots/shared/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ requestId: randomUUID(), text: "Buy feed", draftBaseRevision: 1 }),
    });
    expect(sent.status).toBe(200);
    await mine.until(() => mine.text.includes("event: draft\ndata: 2\n\n"));
    expect(mine.text.match(/event: draft/g)).toHaveLength(2);
    expect(mine.text).not.toContain("Buy feed");
    await pass(1000);
    expect(theirs.text).not.toContain("event: draft");
    expect(legacy.text).not.toContain("event: draft");
    await mine.close();
    await theirs.close();
    await legacy.close();
  });

  it("announces queue changes only on ?queue=1 streams for actual bot_queue mutations, not tool calls or non-queue writes", async () => {
    const s = await setup();
    const optedIn = await stream(`${s.base}/api/bots/shared/events?queue=1`, s.cookie);
    const legacy = await stream(`${s.base}/api/bots/shared/events?inflight=2`, s.cookie);
    for (const opened of [optedIn, legacy]) await opened.until(() => opened.text.includes("retry"));
    const queueCount = (target: typeof optedIn) =>
      target.text.split("event: queue\ndata: queue\n\n").length - 1;
    const headers = {
      cookie: s.cookie,
      origin,
      "x-csrf-token": s.csrfToken,
      "content-type": "application/json",
    };

    // Structural turn changes / tool calls that only bump conversation version must NOT emit event: queue.
    s.store.queue.bumpVersion("shared");
    s.change("shared");
    // Non-queue conversation writes (runtimeDouble.submit does not write bot_queue) must NOT emit event: queue.
    expect(
      (
        await fetch(`${s.base}/api/bots/shared/messages`, {
          method: "POST",
          headers,
          body: JSON.stringify({ requestId: randomUUID(), text: "Hello" }),
        })
      ).status,
    ).toBe(200);
    await pass(200);
    expect(queueCount(optedIn)).toBe(0);

    // Enqueueing a queued item emits event: queue on ?queue=1.
    const first = s.store.queue.enqueue({
      botId: "shared",
      requestId: randomUUID(),
      senderId: "local-one",
      senderName: "First member",
      text: "Queued item",
    });
    await optedIn.until(() => queueCount(optedIn) === 1);
    const second = s.store.queue.enqueue({
      botId: "shared",
      requestId: randomUUID(),
      senderId: "local-one",
      senderName: "First member",
      text: "Second queued item",
    });
    await optedIn.until(() => queueCount(optedIn) === 2);

    // PATCH /queue/:itemId emits event: queue on ?queue=1.
    expect(
      (
        await fetch(`${s.base}/api/bots/shared/queue/${first.id}`, {
          method: "PATCH",
          headers,
          body: JSON.stringify({ text: "Updated queued item" }),
        })
      ).status,
    ).toBe(200);
    await optedIn.until(() => queueCount(optedIn) === 3);

    // A failed queue write (400) does not emit event: queue.
    expect(
      (
        await fetch(`${s.base}/api/bots/shared/queue/${first.id}`, {
          method: "PATCH",
          headers,
          body: JSON.stringify({ text: "   " }),
        })
      ).status,
    ).toBe(400);

    // POST /queue/:itemId/reorder emits event: queue.
    expect(
      (
        await fetch(`${s.base}/api/bots/shared/queue/${second.id}/reorder`, {
          method: "POST",
          headers,
          body: JSON.stringify({ beforeItemId: first.id }),
        })
      ).status,
    ).toBe(200);
    await optedIn.until(() => queueCount(optedIn) === 4);

    // DELETE /queue/:itemId emits event: queue.
    expect(
      (
        await fetch(`${s.base}/api/bots/shared/queue/${first.id}`, {
          method: "DELETE",
          headers: { cookie: s.cookie, origin, "x-csrf-token": s.csrfToken },
        })
      ).status,
    ).toBe(200);
    await optedIn.until(() => queueCount(optedIn) === 5);

    // Claiming and completing a queued item emits event: queue; another bot's mutation does not.
    s.store.queue.enqueue({
      botId: "other",
      requestId: randomUUID(),
      senderId: "local-one",
      senderName: "First member",
      text: "Other bot item",
    });
    s.store.queue.claimNext("shared", "run-1");
    await optedIn.until(() => queueCount(optedIn) === 6);
    s.store.queue.complete("shared", second.id);
    await optedIn.until(() => queueCount(optedIn) === 7);

    // Another tool call / structural bump still stays silent.
    s.store.queue.bumpVersion("shared");
    s.change("shared");
    await pass(200);
    expect(queueCount(optedIn)).toBe(7);
    expect(legacy.text).not.toContain("event: queue");
    await optedIn.close();
    await legacy.close();
  });

  it("runs bootstrap snapshot.read() concurrently with probeHarnesses() and runtime.status() concurrently with listBots()", async () => {
    const fake = runtimeDouble();
    let releaseBots!: () => void;
    let releaseStatus!: () => void;
    let releaseProbe!: () => void;
    let botsStarted = false;
    let statusStarted = false;
    let probeStarted = false;
    const botsGate = new Promise<void>((resolve) => {
      releaseBots = resolve;
    });
    const statusGate = new Promise<void>((resolve) => {
      releaseStatus = resolve;
    });
    const probeGate = new Promise<void>((resolve) => {
      releaseProbe = resolve;
    });
    fake.runtime.listBots = vi.fn(async () => {
      botsStarted = true;
      await botsGate;
      return fake.bots;
    });
    fake.runtime.status = vi.fn(async () => {
      statusStarted = true;
      await statusGate;
      return { connected: true };
    });
    const probeHarnesses = vi.fn(async () => {
      probeStarted = true;
      await probeGate;
      return [{ id: "codex", available: true }];
    });
    const { app } = await createApp(
      loadConfig({ LOCAL_DEV_AUTH: "true", APP_DATABASE: ":memory:" }),
      fake.runtime,
      { background: false, probeHarnesses },
    );
    apps.push(app);
    const base = await app.listen({ port: 0, host: "127.0.0.1" });
    const signIn = await fetch(`${base}/api/auth/local`, {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ member: "one" }),
    });
    const cookie = sessionCookie(signIn);

    const pending = fetch(`${base}/api/bootstrap?roster=lean`, { headers: { cookie } });
    // All three must start concurrently before any of them resolves.
    await vi.waitFor(() => {
      expect(botsStarted).toBe(true);
      expect(statusStarted).toBe(true);
      expect(probeStarted).toBe(true);
    });
    releaseBots();
    releaseStatus();
    releaseProbe();
    const response = await pending;
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      connection: { connected: boolean };
      harnesses: { id: string; available: boolean }[];
    };
    expect(body.connection).toEqual({ connected: true });
    expect(body.harnesses).toEqual([{ id: "codex", available: true }]);
  });

  it("ends the stream instead of notifying once its session is signed out", async () => {
    const s = await setup();
    const events = await stream(`${s.base}/api/bots/shared/events`, s.cookie);
    await events.until(() => events.text.includes("retry"));
    expect(
      (
        await fetch(`${s.base}/api/auth/logout`, {
          method: "POST",
          headers: { cookie: s.cookie, origin, "x-csrf-token": s.csrfToken },
        })
      ).status,
    ).toBe(200);
    s.change("shared");
    await events.until(() => events.done);
    expect(events.notices()).toBe(0);
    expect(s.watchers.get("shared")?.size).toBe(0);
  });

  it("serves the iOS app's bearer session and ends when that session is revoked", async () => {
    const s = await setup();
    const token = randomBytes(32).toString("base64url");
    s.store.accounts.nativeSession(hash(token), "local-one", Date.now() + 60_000);
    const events = await stream(`${s.base}/api/bots/shared/events`, "", {
      authorization: `Bearer ${token}`,
    });
    expect(events.response.status).toBe(200);
    await events.until(() => events.text.includes("retry"));
    s.change("shared");
    await events.until(() => events.notices() === 1);
    s.store.accounts.deleteNativeSession(hash(token));
    await pass(1100);
    s.change("shared");
    await events.until(() => events.done);
    expect(events.notices()).toBe(1);
  });

  it("closes open streams when the app shuts down", async () => {
    const s = await setup();
    const events = await stream(`${s.base}/api/bots/shared/events`, s.cookie);
    await events.until(() => events.text.includes("retry"));
    await apps.pop()!.close();
    await events.until(() => events.done);
    expect(events.done).toBe(true);
  });
});

describe("roster compatibility and household events", () => {
  it("keeps full configuration by default and omits it only for opted-in rosters", async () => {
    const s = await setup();
    for (const route of ["bootstrap", "bots"]) {
      const read = async (suffix: string) => {
        const response = await fetch(`${s.base}/api/${route}${suffix}`, {
          headers: { cookie: s.cookie },
        });
        expect(response.status).toBe(200);
        const value = await response.json();
        return route === "bootstrap" ? value.bots[0] : value[0];
      };
      const full = await read("");
      expect(full).toMatchObject({
        instructions: "Saved soul",
        enabledMcpServers: ["calendar"],
        availableMcpServers: ["calendar", "notes"],
        enabledTools: ["terminal"],
        enabledSkills: ["research"],
      });
      const lean = await read("?roster=lean");
      for (const key of [
        "instructions",
        "enabledMcpServers",
        "availableMcpServers",
        "enabledTools",
        "enabledSkills",
      ])
        expect(lean).not.toHaveProperty(key);
    }
  });

  it("rejects anonymous household subscriptions", async () => {
    const s = await setup();
    const response = await fetch(`${s.base}/api/events`);
    expect(response.status).toBe(401);
    expect((await response.json()).code).toBe("session_expired");
  });

  it("ignores unchanged frames, coalesces evaluations, and notifies only the private bot's owner", async () => {
    const s = await setup();
    s.bots.push({ ...s.bots[0]!, id: "private", name: "Secret assistant" });
    s.store.presentations.savePresentation("private", { shared: false, ownerId: "local-one" });
    const login = await fetch(`${s.base}/api/auth/local`, {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ member: "two" }),
    });
    const twoCookie = sessionCookie(login);
    const owner = await stream(`${s.base}/api/events`, s.cookie);
    const other = await stream(`${s.base}/api/events`, twoCookie);
    await owner.until(() => owner.text.includes("retry"));
    await other.until(() => other.text.includes("retry"));
    const notices = (value: typeof owner) => value.text.split("event: roster").length - 1;
    expect(notices(owner)).toBe(0);
    vi.mocked(s.runtime.listBots).mockClear();
    for (let i = 0; i < 40; i++) s.rosterChanged();
    await vi.advanceTimersByTimeAsync(1150);
    await waitReal(
      () => vi.mocked(s.runtime.listBots).mock.calls.length === 1,
      "Roster evaluation never ran",
    );
    expect(notices(owner)).toBe(0);
    expect(notices(other)).toBe(0);
    expect(s.runtime.listBots).toHaveBeenCalledOnce();
    s.bots[1]!.activity = "working";
    for (let i = 0; i < 40; i++) s.rosterChanged();
    await owner.until(() => notices(owner) === 1);
    await pass(1100);
    expect(notices(owner)).toBe(1);
    expect(notices(other)).toBe(0);
    expect(s.runtime.listBots).toHaveBeenCalledTimes(2);
    expect(owner.text).toBe("retry: 3000\n\nevent: roster\ndata: roster\n\n");
    expect(owner.text).not.toMatch(/private|Secret|working/);
    await owner.close();
    await other.close();
  });

  it("lets the bootstrap that follows a roster notice reuse the evaluation's read", async () => {
    const s = await setup();
    // Copies, as the runtime answers: a held read must not change because the double's rows did.
    s.runtime.listBots = vi.fn(async () => s.bots.map((bot) => ({ ...bot })));
    const events = await stream(`${s.base}/api/events`, s.cookie);
    await events.until(() => events.text.includes("retry"));
    s.bots[0]!.activity = "working";
    vi.mocked(s.runtime.listBots).mockClear();
    s.rosterChanged();
    await events.until(() => events.text.includes("event: roster"));
    expect(s.runtime.listBots).toHaveBeenCalledTimes(1);
    // The stream's own opening read is still inside the hold, so only the evaluation's read can show this.
    const read = async () =>
      (
        (await (
          await fetch(`${s.base}/api/bootstrap?roster=lean`, { headers: { cookie: s.cookie } })
        ).json()) as { bots: Bot[] }
      ).bots[0]!.activity;
    expect(await read()).toBe("working");
    expect(await read()).toBe("working");
    expect(s.runtime.listBots).toHaveBeenCalledTimes(1);
    await events.close();
  });

  it("keeps the newer roster evaluation when an older bootstrap read finishes after it", async () => {
    const s = await setup();
    const events = await stream(`${s.base}/api/events`, s.cookie);
    await events.until(() => events.text.includes("retry"));
    // The opening read is held for 1.5 s. Let it expire so the bootstrap below starts its own read.
    await pass(1600);
    const row = (activity: Bot["activity"]) => [{ ...s.bots[0], activity }];
    let releaseCapabilities!: () => void;
    const capabilitiesHeld = new Promise<void>((resolve) => {
      releaseCapabilities = resolve;
    });
    const everything = await s.runtime.capabilities();
    // The bootstrap's read sees an idle roster, then waits on capabilities. The evaluation's read, begun
    // later, sees the assistant working and finishes first.
    s.runtime.listBots = vi
      .fn()
      .mockResolvedValueOnce(row("idle"))
      .mockResolvedValue(row("working"));
    s.runtime.capabilities = vi
      .fn()
      .mockImplementationOnce(async () => {
        await capabilitiesHeld;
        return everything;
      })
      .mockResolvedValue(everything);
    const read = async () =>
      (
        (await (
          await fetch(`${s.base}/api/bootstrap?roster=lean`, { headers: { cookie: s.cookie } })
        ).json()) as { bots: Bot[] }
      ).bots[0]!.activity;
    const older = read();
    await events.until(() => vi.mocked(s.runtime.capabilities).mock.calls.length === 1);
    s.rosterChanged();
    await events.until(() => events.text.includes("event: roster"));
    expect(s.runtime.listBots).toHaveBeenCalledTimes(2);
    releaseCapabilities();
    expect(await older).toBe("idle");
    // The older read answered its own caller, but the evaluation's newer read is what the next bootstrap sees.
    expect(await read()).toBe("working");
    expect(s.runtime.listBots).toHaveBeenCalledTimes(2);
    await events.close();
  });

  it("notifies on an app write only when the visible roster changes and ends on sign-out", async () => {
    const s = await setup();
    const events = await stream(`${s.base}/api/events`, s.cookie);
    s.runtime.submit = async (input) => {
      s.bots[0]!.activity = "thinking";
      return { requestId: input.requestId, status: "accepted", runId: "run" };
    };
    const headers = {
      cookie: s.cookie,
      origin,
      "x-csrf-token": s.csrfToken,
      "content-type": "application/json",
    };
    const send = () =>
      fetch(`${s.base}/api/bots/shared/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ requestId: randomUUID(), text: "Hello" }),
      });
    expect((await send()).status).toBe(200);
    await events.until(() => events.text.includes("event: roster"));
    expect((await send()).status).toBe(200);
    await pass(1100);
    expect(events.text.split("event: roster")).toHaveLength(2);
    expect(
      (
        await fetch(`${s.base}/api/auth/logout`, {
          method: "POST",
          headers: { cookie: s.cookie, origin, "x-csrf-token": s.csrfToken },
        })
      ).status,
    ).toBe(200);
    s.rosterChanged();
    await events.until(() => events.done);
  });

  it("notifies open chat streams immediately on action confirmation creation and decision without throttling", async () => {
    const s = await setup();
    const events = await stream(`${s.base}/api/bots/shared/events?inflight=3`, s.cookie);
    await events.until(() => events.text.includes("retry"));

    // Fire an ordinary change first to arm the 1-second throttle window.
    s.change("shared");
    await vi.advanceTimersByTimeAsync(0);
    await events.waitFor(() => events.notices() === 1);

    // Creating a pending confirmation bypasses the 1-second throttle immediately.
    const created = s.store.confirmations.createPending({
      botId: "shared",
      kind: "send_email",
      title: "Send update email",
      summary: "Send the weekly summary to the household.",
    });
    await vi.advanceTimersByTimeAsync(0);
    await events.waitFor(() => events.notices() === 2);

    // Deciding the confirmation also notifies immediately.
    const decided = await fetch(`${s.base}/api/bots/shared/confirmations/${created.id}`, {
      method: "POST",
      headers: {
        cookie: s.cookie,
        origin,
        "x-csrf-token": s.csrfToken,
        "content-type": "application/json",
      },
      body: JSON.stringify({ decision: "approved" }),
    });
    expect(decided.status).toBe(200);
    await vi.advanceTimersByTimeAsync(0);
    await events.waitFor(() => events.notices() >= 3);
    await events.close();
  });

  it("evicts backpressured and stalled streams, frees stream slots, and ends on socket error", () => {
    vi.useFakeTimers({
      toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "Date"],
    });
    const fakeReply = (userId: string, query: Record<string, unknown> = {}) => {
      const raw = Object.assign(new EventEmitter(), {
        destroyed: false,
        writableEnded: false,
        writableLength: 0,
        writableNeedDrain: false,
        writeHead: vi.fn(),
        write: vi.fn(() => true),
        end: vi.fn(),
        destroy: vi.fn(),
      });
      return {
        raw,
        request: { query, user: { id: userId } },
        hijack: vi.fn(),
        getHeaders: () => ({}),
      } as unknown as FastifyReply & {
        raw: EventEmitter & {
          destroyed: boolean;
          writableEnded: boolean;
          writableLength: number;
          writableNeedDrain: boolean;
          writeHead: ReturnType<typeof vi.fn>;
          write: ReturnType<typeof vi.fn>;
          end: ReturnType<typeof vi.fn>;
          destroy: ReturnType<typeof vi.fn>;
        };
      };
    };

    const streams = new Set<() => void>();
    const firstReply = fakeReply("user-cap");
    const firstTeardown = vi.fn();
    const first = eventStreamConnection(firstReply).open(streams, {
      allowed: () => true,
      teardown: firstTeardown,
      maxBufferedBytes: 64,
    });
    for (let i = 1; i < MAX_STREAMS_PER_USER; i++) {
      eventStreamConnection(fakeReply("user-cap")).open(streams, {
        allowed: () => true,
        teardown: () => {},
      });
    }
    expect(() =>
      eventStreamConnection(fakeReply("user-cap")).open(streams, {
        allowed: () => true,
        teardown: () => {},
      }),
    ).toThrow(/Too many open live update streams/);

    // Exceeding maxBufferedBytes on send() destroys the stalled stream and releases its per-user slot.
    firstReply.raw.writableLength = 128;
    expect(first.send("data: change\n\n")).toBe(false);
    expect(firstTeardown).toHaveBeenCalledTimes(1);
    expect(firstReply.raw.destroy).toHaveBeenCalledTimes(1);
    expect(firstReply.raw.end).not.toHaveBeenCalled();
    expect(streams.size).toBe(MAX_STREAMS_PER_USER - 1);

    // Slot is now free for a new stream.
    const stalledReply = fakeReply("user-cap", { ping: "10" });
    const stalledTeardown = vi.fn();
    eventStreamConnection(stalledReply).open(streams, {
      allowed: () => true,
      teardown: stalledTeardown,
    });
    expect(streams.size).toBe(MAX_STREAMS_PER_USER);

    // A transient drain recovers without eviction.
    stalledReply.raw.writableNeedDrain = true;
    vi.advanceTimersByTime(FAST_PING_MS);
    expect(stalledTeardown).not.toHaveBeenCalled();
    stalledReply.raw.writableNeedDrain = false;
    stalledReply.raw.emit("drain");
    vi.advanceTimersByTime(FAST_PING_MS);
    expect(stalledTeardown).not.toHaveBeenCalled();

    // Staying writableNeedDrain across a full ping interval destroys the stalled client.
    stalledReply.raw.writableNeedDrain = true;
    vi.advanceTimersByTime(FAST_PING_MS);
    expect(stalledTeardown).not.toHaveBeenCalled();
    vi.advanceTimersByTime(FAST_PING_MS);
    expect(stalledTeardown).toHaveBeenCalledTimes(1);
    expect(stalledReply.raw.destroy).toHaveBeenCalledTimes(1);
    expect(stalledReply.raw.end).not.toHaveBeenCalled();
    expect(streams.size).toBe(MAX_STREAMS_PER_USER - 1);

    // Response error ends the stream gracefully and releases its slot.
    const errorReply = fakeReply("user-cap");
    const errorTeardown = vi.fn();
    eventStreamConnection(errorReply).open(streams, {
      allowed: () => true,
      teardown: errorTeardown,
    });
    errorReply.raw.emit("error", new Error("EPIPE"));
    expect(errorTeardown).toHaveBeenCalledTimes(1);
    expect(errorReply.raw.end).toHaveBeenCalledTimes(1);
    expect(errorReply.raw.destroy).not.toHaveBeenCalled();
    expect(streams.size).toBe(MAX_STREAMS_PER_USER - 1);
  });

  it("destroys a real ServerResponse over a stalled socket on backpressure eviction and frees its slot", async () => {
    let sawOverflow = false;
    let bufferedAtEviction = 0;
    const streams = new Set<() => void>();
    const teardown = vi.fn();
    let response!: import("node:http").ServerResponse;
    let finished!: () => void;
    const handled = new Promise<void>((resolve) => {
      finished = resolve;
    });
    const server = createServer((_req, res) => {
      response = res;
      const reply = {
        raw: res,
        request: { query: {}, user: { id: "user-real-socket" } },
        hijack: vi.fn(),
        getHeaders: () => ({}),
      } as unknown as FastifyReply;
      const opened = eventStreamConnection(reply).open(streams, {
        allowed: () => true,
        teardown,
        maxBufferedBytes: 64,
      });
      expect(streams.size).toBe(1);

      // Write bounded chunks against a paused TCP peer until the real socket backs up past
      // maxBufferedBytes and the next send evicts the stream.
      const chunk = `data: ${"x".repeat(64 * 1024)}\n\n`;
      for (let i = 0; i < 256; i++) {
        bufferedAtEviction = res.writableLength;
        if (!opened.send(chunk)) {
          sawOverflow = true;
          break;
        }
      }
      finished();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const client = netConnect(port, "127.0.0.1", () => {
      // Never drain the socket so the OS loopback send buffer stalls the server response.
      client.pause();
      client.write("GET /events HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
    });
    client.on("error", () => {});
    try {
      await handled;
      expect(sawOverflow).toBe(true);
      expect(bufferedAtEviction).toBeGreaterThan(64);
      expect(response.destroyed).toBe(true);
      expect(teardown).toHaveBeenCalledTimes(1);
      expect(streams.size).toBe(0);
    } finally {
      client.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("refuses /api/bots/:id/events before writeHead when session or privacy is revoked during setup", async () => {
    const s = await setup();
    const token = s.cookie.split("=")[1]!;
    s.store.presentations.savePresentation("other-private", {
      shared: false,
      ownerId: "local-two",
    });

    // Privacy revoked during redactAgents await -> 404 before writeHead, no watcher registered.
    let reads = 0;
    s.runtime.listBots = async () => {
      if (++reads === 2) {
        s.store.presentations.savePresentation("shared", {
          shared: false,
          ownerId: "local-two",
        });
      }
      return s.bots.map((bot) => ({ ...bot, activity: "disconnected" as const }));
    };
    const privateRes = await fetch(`${s.base}/api/bots/shared/events?inflight=1`, {
      headers: { cookie: s.cookie },
    });
    expect(privateRes.status).toBe(404);
    expect((await privateRes.json()).code).toBe("assistant_not_found");
    expect(s.watchers.get("shared")?.size ?? 0).toBe(0);

    // Restore visibility, then revoke session during redactAgents await -> 401 before writeHead.
    s.store.presentations.savePresentation("shared", { shared: true });
    reads = 0;
    s.runtime.listBots = async () => {
      if (++reads === 2) {
        s.store.accounts.deleteSession(hash(token));
      }
      return s.bots.map((bot) => ({ ...bot, activity: "disconnected" as const }));
    };
    const expiredRes = await fetch(`${s.base}/api/bots/shared/events?inflight=1`, {
      headers: { cookie: s.cookie },
    });
    expect(expiredRes.status).toBe(401);
    expect((await expiredRes.json()).code).toBe("session_expired");
    expect(s.watchers.get("shared")?.size ?? 0).toBe(0);

    // Also verify /api/events rejects with 401 before writeHead if session expires during setup.
    const freshSignIn = await fetch(`${s.base}/api/auth/local`, {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ member: "one" }),
    });
    const freshCookie = sessionCookie(freshSignIn);
    const freshToken = freshCookie.split("=")[1]!;
    s.runtime.listBots = async () => {
      s.store.accounts.deleteSession(hash(freshToken));
      return s.bots;
    };
    const householdRes = await fetch(`${s.base}/api/events`, {
      headers: { cookie: freshCookie },
    });
    expect(householdRes.status).toBe(401);
    expect((await householdRes.json()).code).toBe("session_expired");
  });

  it("does not re-arm timers or write after teardown when an in-flight redactAgents refresh settles", async () => {
    const s = await setup();
    let restored: (() => void) | undefined;
    s.runtime.followTurns = (_botId, callback) => {
      restored = callback;
      return () => {
        restored = undefined;
      };
    };
    s.runtime.turn = () => ({
      botId: "shared",
      version: "b:1:2",
      message: { id: "sid-inflight", role: "assistant", text: "Hello" },
      activity: { state: "working", runId: "run" },
      toolCalls: [],
      turn: { messages: [], after: null },
    });
    const responses: import("node:http").ServerResponse[] = [];
    s.app.server.on("request", (req, res) => {
      if (req.url?.includes("/events")) responses.push(res);
    });

    const events = await stream(`${s.base}/api/bots/shared/events?inflight=3`, s.cookie);
    await events.until(() => events.text.includes("retry"));
    const response = responses[0]!;
    const writeSpy = vi.spyOn(response, "write");

    // Expire Roster's 10s cache so redactAgents() actually calls listBots() and awaits listGate.
    await pass(11_000);
    let rejectList!: (error: Error) => void;
    const listGate = new Promise<Bot[]>((_, reject) => {
      rejectList = reject;
    });
    s.runtime.listBots = () => listGate;
    // Mark privacy changed so the next inflight tick awaits redactAgents().
    s.store.presentations.savePresentation("new-private", {
      shared: false,
      ownerId: "local-two",
    });
    s.change("shared", undefined, "b:1:2");
    restored?.();
    await pass(TURN_TICK_MS);
    writeSpy.mockClear();

    // Tear down the stream while redactAgents() is still pending and a held timer is armed.
    await events.close();
    await waitReal(() => (s.watchers.get("shared")?.size ?? 0) === 0, "Watcher never unregistered");
    expect(s.watchers.get("shared")?.size ?? 0).toBe(0);
    writeSpy.mockClear();

    // Rejecting the pending refresh and advancing past TURN_HOLD_MS must not write or re-arm timers.
    rejectList(new Error("late failure"));
    await pass(TURN_HOLD_MS * 2 + 2000);
    expect(writeSpy).not.toHaveBeenCalled();
  });
});
