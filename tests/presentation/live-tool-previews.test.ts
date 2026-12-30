import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../../src/server/app.js";
import { loadConfig } from "../../src/server/config.js";
import { MAX_STREAM_BUFFERED_BYTES } from "../../src/server/event-stream.js";
import { fileSigner } from "../../src/server/file-signer.js";
import type {
  HarnessEvent,
  HarnessSession,
  HarnessTurnInput,
} from "../../src/server/harness/driver.js";
import { createHarnessRuntime } from "../../src/server/harness/runtime.js";
import { Store } from "../../src/server/store.js";
import { TOOL_PREVIEW_LIMIT } from "../../src/server/tool-preview.js";
import type { Conversation, Message, ToolCall, TurnEvent } from "../../src/shared/types.js";
import { localLogin } from "../helpers/server.js";

const origin = "http://127.0.0.1:3000";
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** The real app over the real harness, with a driver the test speaks for. */
async function setup() {
  const directory = mkdtempSync(join(tmpdir(), "wildbots-live-tools-"));
  const store = new Store(":memory:");
  let emit!: (event: HarnessEvent) => void;
  let turn: HarnessTurnInput | undefined;
  const session: HarnessSession = {
    id: "s",
    providerSessionId: "p",
    events(listener) {
      emit = listener;
      listener({ type: "session.ready", providerSessionId: "p" });
      return () => {};
    },
    async startTurn(input) {
      turn = input;
      emit({ type: "turn.started", turnId: input.turnId });
    },
    async answerQuestion() {},
    async interrupt() {},
    async close() {},
  };
  const runtime = createHarnessRuntime({
    store,
    drivers: {
      codex: {
        id: "codex",
        displayName: "codex",
        capabilities: {
          nativeSteering: true,
          resumable: true,
          supportsMcp: true,
          supportsImages: true,
          supportsReasoning: true,
          supportsSpeed: true,
        },
        probe: async () => ({ available: true }),
        listModels: async () => [],
        openSession: async () => session,
      },
    },
    workspaceRoot: directory,
    files: fileSigner(store.files.fileKeys()),
    backgroundMaintenance: false,
  });
  const { app } = await createApp(
    loadConfig({ LOCAL_DEV_AUTH: "true", APP_DATABASE: ":memory:" }),
    runtime,
    { store, background: false },
  );
  cleanups.push(
    () => rmSync(directory, { recursive: true, force: true }),
    async () => {
      app.server.closeAllConnections();
      // Closes the runtime and the store too.
      await app.close();
    },
  );
  const base = await app.listen({ port: 0, host: "127.0.0.1" });
  const headers = await localLogin(app, origin, "one");
  store.managedBots.upsertCredential({
    id: "cred",
    label: "Codex",
    vendor: "openai",
    kind: "subscription",
    source: "cli_login",
    ownerId: "local-one",
    allowedHarnesses: ["codex"],
  });
  const bot = await runtime.saveBot({
    name: "Scout",
    harness: "codex",
    model: "gpt-5.4",
    instructions: "Help.",
    credentialId: "cred",
    ownerId: "local-one",
    shared: true,
  });
  await runtime.submit({
    botId: bot.id,
    requestId: "request-1",
    text: "Check the barn",
    attachments: [],
    senderId: "local-one",
  });
  await until(() => turn !== undefined);
  return {
    app,
    base,
    headers,
    bot,
    store,
    emit: (
      event: HarnessEvent extends infer E ? (E extends unknown ? Omit<E, "turnId"> : never) : never,
    ) => emit({ ...event, turnId: turn!.turnId } as HarnessEvent),
  };
}

async function until(done: () => boolean) {
  for (let i = 0; !done(); i++) {
    if (i > 400) throw new Error("Timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function watch(s: Awaited<ReturnType<typeof setup>>, query: string) {
  const controller = new AbortController();
  cleanups.push(() => controller.abort());
  const response = await fetch(`${s.base}/api/bots/${s.bot.id}/events?${query}`, {
    headers: { cookie: s.headers.cookie },
    signal: controller.signal,
  });
  expect(response.status).toBe(200);
  const got = { text: "" };
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  void (async () => {
    for (;;) {
      const chunk = await reader.read().catch(() => ({ done: true, value: "" }));
      if (chunk.done) return;
      got.text += chunk.value;
    }
  })();
  const events = <T>(name: string) =>
    [...got.text.matchAll(new RegExp(`event: ${name}\\ndata: (.+)\\n\\n`, "g"))].map(
      (match) => JSON.parse(match[1]!) as T,
    );
  return { got, events };
}

const output = (n: number) => `call ${n}\n${"line of output\n".repeat(600)}`;
function runTools(s: Awaited<ReturnType<typeof setup>>, count: number, from = 0) {
  for (let n = from; n < from + count; n++) {
    s.emit({ type: "tool.started", callId: `c${n}`, name: "terminal", arguments: "ls" });
    s.emit({ type: "tool.completed", callId: `c${n}`, name: "terminal", output: output(n) });
  }
}
const settledIn = (event: TurnEvent | undefined, count: number) =>
  event?.toolCalls.filter((call) => call.status === "completed").length === count;

describe("tool results while a turn runs", () => {
  it("previews settled calls on a stream that asks, keeps running ones whole, and serves the rest on demand", async () => {
    const s = await setup();
    const older = await watch(s, "inflight=3");
    const current = await watch(s, "inflight=3&livePreviews=1");
    runTools(s, 2);
    s.emit({ type: "tool.started", callId: "live", name: "terminal", arguments: "x".repeat(900) });
    s.emit({ type: "text.delta", delta: "Looking." });
    const latest = (stream: typeof current) => stream.events<TurnEvent>("turn").at(-1);
    await until(
      () => latest(current)?.toolCalls.length === 3 && latest(older)?.toolCalls.length === 3,
    );

    const event = latest(current)!;
    const [first, , running] = event.toolCalls;
    expect(first).toMatchObject({ compacted: true, status: "completed" });
    expect(first!.result!.length).toBeLessThanOrEqual(TOOL_PREVIEW_LIMIT);
    expect(running).toMatchObject({ status: "running", arguments: "x".repeat(900) });
    expect(running!.compacted).toBeUndefined();
    const row = event.messages.find((message) => message.toolCall?.id === "c0")!;
    expect(row.toolCall).toEqual(first);
    expect(row.text).toBe(first!.result);
    // A stream that did not ask reads every call whole, as installed apps expect.
    expect(latest(older)!.toolCalls[0]).toMatchObject({ result: output(0) });
    expect(latest(older)!.toolCalls[0]!.compacted).toBeUndefined();
    expect(latest(older)!.messages.find((m) => m.id === row.id)!.text).toBe(output(0));

    // The call that just settled is read whole while the turn still runs.
    const whole = await s.app.inject({
      url: `/api/bots/${s.bot.id}/tool-calls/c1`,
      query: { messageId: event.messages.find((m) => m.toolCall?.id === "c1")!.id },
      headers: s.headers,
    });
    expect([whole.statusCode, whole.json<ToolCall>().result]).toEqual([200, output(1)]);

    const read = async (query: string) =>
      (
        await s.app.inject({
          url: `/api/bots/${s.bot.id}/conversation?${query}`,
          headers: s.headers,
        })
      ).json<Conversation>();
    const previewed = await read("compactTools=1&livePreviews=1");
    expect(previewed.toolCalls![0]).toMatchObject({ compacted: true });
    expect(previewed.toolCalls![2]!.arguments).toBe("x".repeat(900));
    // The older opt-in still keeps the running turn's calls whole.
    const before = await read("compactTools=1");
    expect(before.toolCalls![0]).toMatchObject({ result: output(0) });
    expect(before.messages.find((m: Message) => m.id === row.id)!.toolCall!.compacted).toBe(true);
  });

  it("keeps a long tool turn's updates far inside the slow-reader limit", async () => {
    const s = await setup();
    const current = await watch(s, "inflight=3&livePreviews=1");
    const older = await watch(s, "inflight=3");
    runTools(s, 150);
    s.emit({ type: "text.delta", delta: "Done looking." });
    await until(
      () =>
        settledIn(current.events<TurnEvent>("turn").at(-1), 150) &&
        settledIn(older.events<TurnEvent>("turn").at(-1), 150),
    );
    const largest = (stream: typeof current) =>
      Math.max(...stream.got.text.split("\n\n").map((frame) => Buffer.byteLength(frame)));
    // Whole results alone overflow the limit, which made a slow reader reconnect for ever.
    expect(largest(older)).toBeGreaterThan(MAX_STREAM_BUFFERED_BYTES);
    expect(largest(current)).toBeLessThan(MAX_STREAM_BUFFERED_BYTES / 4);
  });
});
