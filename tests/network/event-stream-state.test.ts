import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../src/server/app.js";
import { loadConfig } from "../../src/server/config.js";
import type { Runtime } from "../../src/shared/types.js";
import { botFixture } from "../helpers/runtime-fixtures.js";
import { fakeRuntime } from "../helpers/server.js";

const origin = "http://127.0.0.1:3000";

let app: Awaited<ReturnType<typeof createApp>>["app"];
let base: string;
let cookie: string;
let activeTurn: ReturnType<NonNullable<Runtime["turn"]>>;

beforeEach(async () => {
  activeTurn = undefined;
  const runtime: Runtime = fakeRuntime({
    status: async () => ({ connected: true }),
    close: async () => {},
    capabilities: async () => new Proxy({}, { get: () => ({ supported: true }) }) as never,
    listBots: async () => [botFixture({ id: "ranch", name: "Ranch" })],
    turn: (botId) => (botId === "ranch" ? activeTurn : undefined),
    watch: () => () => {},
    watchRoster: () => () => {},
  });
  ({ app } = await createApp(
    loadConfig({ LOCAL_DEV_AUTH: "true", APP_DATABASE: ":memory:" }),
    runtime,
    { background: false },
  ));
  base = await app.listen({ port: 0, host: "127.0.0.1" });
  const signIn = await fetch(`${base}/api/auth/local`, {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ member: "one" }),
  });
  cookie = signIn.headers.getSetCookie()[0]!.split(";")[0]!;
});

afterEach(async () => {
  await app.close();
});

async function openStream(path: string) {
  const controller = new AbortController();
  const response = await fetch(`${base}${path}`, {
    headers: { cookie },
    signal: controller.signal,
  });
  expect(response.status).toBe(200);
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  const got = { text: "" };
  void (async () => {
    for (;;) {
      const chunk = await reader.read().catch(() => ({ done: true, value: "" }));
      if (chunk.done) return;
      got.text += chunk.value;
    }
  })();
  const until = async (predicate: () => boolean) => {
    for (let i = 0; !predicate(); i++) {
      if (i > 100) throw new Error(`Timed out waiting for stream output. Got: ${got.text}`);
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
  };
  return {
    got,
    until,
    stop: async () => {
      controller.abort();
      await reader.cancel().catch(() => {});
    },
  };
}

describe("SSE ?state=1 opt-in initial state hints", () => {
  it("pipelines an initial rosterDigest state event on /api/events?state=1 without changing default /api/events", async () => {
    const legacy = await openStream("/api/events");
    await legacy.until(() => legacy.got.text.includes("retry: 3000\n\n"));
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(legacy.got.text).toBe("retry: 3000\n\n");
    await legacy.stop();

    const modern = await openStream("/api/events?ping=10&state=1");
    await modern.until(() => modern.got.text.includes("event: state\n"));
    expect(modern.got.text).toContain("event: ping\ndata: 10\n\n");
    const match = modern.got.text.match(/event: state\ndata: (.+)\n\n/);
    expect(match).not.toBeNull();
    const parsed = JSON.parse(match![1]!) as { rosterDigest?: string };
    expect(parsed.rosterDigest).toMatch(/^[0-9a-f]{16}$/);
    await modern.stop();
  });

  it("pipelines an active running turn immediately on /api/bots/:id/events?inflight=3&state=1", async () => {
    activeTurn = {
      botId: "ranch",
      version: "boot-1:1:1",
      turn: { messages: [{ id: "u1", role: "user", text: "Check the barn" }], after: null },
      message: { id: "sid-inflight", role: "assistant", text: "Checking now..." },
      activity: { state: "working", runId: "run-1" },
      toolCalls: [],
    };

    const legacy = await openStream("/api/bots/ranch/events?inflight=3");
    await legacy.until(() => legacy.got.text.includes("retry: 3000\n\n"));
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(legacy.got.text).not.toContain("event: turn");
    await legacy.stop();

    const modern = await openStream("/api/bots/ranch/events?inflight=3&ping=10&state=1");
    await modern.until(() => modern.got.text.includes("event: turn\n"));
    const match = modern.got.text.match(/event: turn\ndata: (.+)\n\n/);
    expect(match).not.toBeNull();
    const turn = JSON.parse(match![1]!) as { botId: string; message: { text: string } };
    expect(turn.botId).toBe("ranch");
    expect(turn.message.text).toBe("Checking now...");
    await modern.stop();
  });
});
