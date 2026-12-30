import { once } from "node:events";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  symlink,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { assertBotHandoffAllowed } from "../../src/server/credential-policy.js";
import { fileSigner } from "../../src/server/file-signer.js";
import type { BrowserPageBridge } from "../../src/server/harness/native-computer.js";
import { createWorkspaceFileStore } from "../../src/server/harness/workspace-files.js";
import { createArtifactMcpTools } from "../../src/server/mcp/artifact-tools.js";
import { createMacMcpTools } from "../../src/server/mcp/mac-tools.js";
import { assertRe2SafeJsonSchema, mcpInputSchema } from "../../src/server/mcp/schema.js";
import { wildbotsToolProviders } from "../../src/server/mcp/tool-providers.js";
import {
  createWildbotsMcpServer,
  type McpToolDefinition,
  type McpToolResult,
  type SecretInputOutcome,
  type SecretInputRequest,
  type WildbotsMcpOptions,
} from "../../src/server/mcp/wildbots-mcp.js";
import { wildbotsServer } from "../../src/server/native-harness.js";
import { SecretRepository, type SecretScope } from "../../src/server/store-secrets.js";
import { Store } from "../../src/server/store.js";
import type { ManagedBotRecord } from "../../src/shared/harness.js";
import type { FileRef } from "../../src/shared/types.js";
import { cleanupTurnFixtures, turnFixture } from "../turn-engine-fixture.js";

const personal = { botId: "personal", ownerId: "alice" as string | undefined, shared: false };
const shared = { botId: "shared", ownerId: undefined as string | undefined, shared: true };
const other = { botId: "other", ownerId: "bob" as string | undefined, shared: false };
const botScope = (id: string): SecretScope => ({ kind: "bot", id });
const ownerScope = (id: string): SecretScope => ({ kind: "owner", id });
const household: SecretScope = { kind: "household", id: "" };

type Server = Awaited<ReturnType<typeof createWildbotsMcpServer>>;
type Session = ReturnType<Server["createSessionSpec"]>;
type RpcReply<T> = {
  jsonrpc: string;
  id: number;
  result: T;
  error?: { code: number; message: string };
};

let directory: string;
let store: Store;
let server: Server | undefined;
let secrets: SecretRepository;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function register(bot: typeof personal, configuration: Partial<ManagedBotRecord> = {}) {
  if (!store.managedBots.getCredential("mcp-test-key")) {
    store.managedBots.upsertCredential({
      id: "mcp-test-key",
      label: "Test API key",
      vendor: "openai",
      kind: "api_key",
      allowedHarnesses: ["codex", "pi", "claude-code", "grok", "antigravity"],
      envVar: "OPENAI_API_KEY",
    });
  }
  return store.managedBots.upsertManagedBot({
    id: bot.botId,
    name: bot.botId,
    description: "",
    instructions: "",
    harness: "codex",
    model: "gpt-5.4",
    provider: "openai",
    reasoning: "",
    speed: "",
    ownerId: bot.ownerId ?? "",
    ownerOsUser: "wildbots",
    shared: bot.shared,
    credentialId: "mcp-test-key",
    enabledTools: [],
    enabledSkills: [],
    enabledMcpServers: [],
    ...configuration,
  });
}

function useFileStore() {
  store.close();
  store = new Store(join(directory, "app.sqlite"));
  secrets = new SecretRepository(store);
  for (const bot of [personal, shared, other]) register(bot);
}

beforeEach(async () => {
  vi.stubEnv("WILDBOTS_VAULT_KEY", undefined);
  directory = await mkdtemp(join(tmpdir(), "wildbots-mcp-"));
  store = new Store(":memory:");
  secrets = new SecretRepository(store);
  for (const bot of [personal, shared, other]) register(bot);
});

afterEach(async () => {
  try {
    await server?.close();
  } finally {
    server = undefined;
    store.close();
    await rm(directory, { recursive: true, force: true });
    vi.unstubAllEnvs();
    vi.useRealTimers();
  }
});

async function listen(options: Partial<WildbotsMcpOptions> = {}) {
  return (server = await createWildbotsMcpServer({
    store,
    secrets,
    turnRunning: () => true,
    ...options,
  }));
}

function send(
  session: Session,
  body: unknown,
  headers: Record<string, string> = {},
  authorization = session.spec.headers?.Authorization,
) {
  return fetch(session.spec.url!, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(authorization && { Authorization: authorization }),
      ...headers,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function rpc(method: string, params?: unknown, id = 1) {
  return { jsonrpc: "2.0", id, method, params };
}

async function connect(session: Session) {
  const result = await send(
    session,
    rpc("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    }),
  );
  expect(result.status).toBe(200);
  expect(await result.json()).toMatchObject({
    jsonrpc: "2.0",
    id: 1,
    result: {
      protocolVersion: "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "wildbots" },
    },
  });
  const ready = await send(
    session,
    { jsonrpc: "2.0", method: "notifications/initialized" },
    {
      "MCP-Protocol-Version": "2025-06-18",
    },
  );
  expect(ready.status).toBe(202);
  expect(await ready.text()).toBe("");
  return session;
}

async function call(session: Session, name: string, args?: Record<string, unknown>) {
  const response = await send(session, rpc("tools/call", { name, arguments: args }));
  expect(response.status).toBe(200);
  return (await response.json()) as RpcReply<McpToolResult>;
}

describe("WildBots loopback MCP", () => {
  it("rejects missing, malformed, incorrect, expired, and revoked session tokens", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const mcp = await listen({ sessionTtlMs: 60_000 });
    const session = mcp.createSessionSpec(personal);
    const authorization = session.spec.headers!.Authorization!;
    const incorrect = authorization.slice(0, -1) + (authorization.endsWith("A") ? "B" : "A");
    expect(new URL(session.spec.url!).hostname).toBe("127.0.0.1");
    for (const token of ["", "Bearer malformed", incorrect]) {
      const response = await send(session, rpc("ping"), {}, token);
      expect(response.status).toBe(401);
      expect(response.headers.get("www-authenticate")).toBe("Bearer");
    }
    expect((await send(session, rpc("ping"))).status).toBe(200);
    session.revoke();
    expect((await send(session, rpc("ping"))).status).toBe(401);

    const expiring = mcp.createSessionSpec(personal);
    vi.setSystemTime(Date.now() + 59_999);
    expect((await send(expiring, rpc("ping"))).status).toBe(200);
    // Sliding TTL extends the session by another full window after authorized activity.
    vi.setSystemTime(Date.now() + 59_999);
    expect((await send(expiring, rpc("ping"))).status).toBe(200);
    // Once idle for the full TTL without activity, the session expires.
    vi.setSystemTime(Date.now() + 60_000);
    expect((await send(expiring, rpc("ping"))).status).toBe(401);

    // An untouched idle session still expires at its initial TTL.
    const idleExpiring = mcp.createSessionSpec(personal);
    vi.setSystemTime(Date.now() + 60_000);
    expect((await send(idleExpiring, rpc("ping"))).status).toBe(401);
  });

  it("extends the expiry timer on active MCP usage and touch(), and ignores touch() after revoke()", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const mcp = await listen({ sessionTtlMs: 90 });
    const session = mcp.createSessionSpec(personal);
    for (let step = 0; step < 3; step += 1) {
      await vi.advanceTimersByTimeAsync(45);
      expect((await send(session, rpc("ping"))).status).toBe(200);
    }
    // External keepalive via touch() extends TTL even without MCP requests.
    for (let step = 0; step < 3; step += 1) {
      await vi.advanceTimersByTimeAsync(45);
      session.touch();
    }
    expect((await send(session, rpc("ping"))).status).toBe(200);
    session.revoke();
    // touch() after revoke() must be a safe no-op and must not resurrect the session.
    expect(() => session.touch()).not.toThrow();
    expect((await send(session, rpc("ping"))).status).toBe(401);

    const idle = mcp.createSessionSpec(personal);
    await vi.advanceTimersByTimeAsync(130);
    expect(() => idle.touch()).not.toThrow();
    expect((await send(idle, rpc("ping"))).status).toBe(401);
  });

  it("keeps a chat turn's MCP token alive past 30 minutes of silence and on the next turn", async () => {
    vi.useFakeTimers({
      toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    });
    const waitImmediate = async (check: () => boolean) => {
      for (let i = 0; i < 500; i += 1) {
        if (check()) return;
        await new Promise((resolve) => setImmediate(resolve));
      }
      throw new Error("Timed out waiting for turn state.");
    };
    let mcp: Server | undefined;
    try {
      const fixture = await turnFixture({
        defaultMcpServers: (bot) => (mcp ? [wildbotsServer(mcp, bot)] : []),
      });
      mcp = await createWildbotsMcpServer({
        store: fixture.store,
        secrets: new SecretRepository(fixture.store),
        turnRunning: () => true,
      });
      fixture.store.managedBots.upsertManagedBot({
        ...fixture.store.managedBots.getManagedBot(fixture.bot.id)!,
        enabledMcpServers: ["wildbots"],
      });

      await fixture.submit("req-1", "Long quiet turn");
      await waitImmediate(() => (fixture.driver.opened[0]?.turns.length ?? 0) >= 1);
      const liveSession = fixture.driver.opened[0]!;
      const mcpSpec = liveSession.spec.mcpServers?.find((s) => s.name === "wildbots");
      expect(mcpSpec?.url).toBeDefined();
      const mcpHandle: Session = { spec: mcpSpec!, touch: () => {}, revoke: () => {} };
      await connect(mcpHandle);

      // A long quiet tool stays within the 45-minute tool-idle watchdog but outlasts the 30-minute MCP TTL.
      liveSession.emit({
        type: "tool.started",
        turnId: liveSession.turnId,
        callId: "build-1",
        name: "shell",
      });
      vi.advanceTimersByTime(31 * 60_000);
      expect((await send(mcpHandle, rpc("tools/list"))).status).toBe(200);
      liveSession.emit({
        type: "tool.completed",
        turnId: liveSession.turnId,
        callId: "build-1",
        name: "shell",
        output: "ok",
      });

      liveSession.complete("Done.");
      await waitImmediate(
        () =>
          fixture.store.transcripts.listPage(fixture.bot.id, { limit: 10 }).messages.length >= 2,
      );

      await fixture.submit("req-2", "Second turn on reused session");
      await waitImmediate(() => (fixture.driver.opened[0]?.turns.length ?? 0) >= 2);
      expect(fixture.driver.opened).toHaveLength(1);
      expect((await send(mcpHandle, rpc("tools/list"))).status).toBe(200);

      liveSession.complete("Second done.");
    } finally {
      await mcp?.close();
      await cleanupTurnFixtures();
    }
  });

  it("keeps a routine run's MCP token alive past its TTL during silence", async () => {
    vi.useFakeTimers({
      toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    });
    const waitImmediate = async (check: () => boolean) => {
      for (let i = 0; i < 500; i += 1) {
        if (check()) return;
        await new Promise((resolve) => setImmediate(resolve));
      }
      throw new Error("Timed out waiting for routine state.");
    };
    let mcp: Server | undefined;
    try {
      const fixture = await turnFixture({
        defaultMcpServers: (bot) => (mcp ? [wildbotsServer(mcp, bot)] : []),
      });
      // NativeScheduler caps routine runs at 15 minutes; a 10-minute TTL tested at 11 minutes
      // crosses expiry while staying within the scheduler limit and requires the 5-minute keepalive.
      mcp = await createWildbotsMcpServer({
        store: fixture.store,
        secrets: new SecretRepository(fixture.store),
        turnRunning: () => true,
        sessionTtlMs: 10 * 60_000,
      });
      fixture.store.managedBots.upsertManagedBot({
        ...fixture.store.managedBots.getManagedBot(fixture.bot.id)!,
        enabledMcpServers: ["wildbots"],
      });

      const routine = await fixture.routine();
      await routine.run("run-quiet");
      await waitImmediate(() => (fixture.driver.opened[0]?.turns.length ?? 0) >= 1);
      const liveSession = fixture.driver.opened[0]!;
      const mcpSpec = liveSession.spec.mcpServers?.find((s) => s.name === "wildbots");
      expect(mcpSpec?.url).toBeDefined();
      const mcpHandle: Session = { spec: mcpSpec!, touch: () => {}, revoke: () => {} };
      await connect(mcpHandle);

      liveSession.emit({
        type: "tool.started",
        turnId: liveSession.turnId,
        callId: "build-1",
        name: "shell",
      });
      vi.advanceTimersByTime(11 * 60_000);
      expect((await send(mcpHandle, rpc("tools/list"))).status).toBe(200);
      liveSession.emit({
        type: "tool.completed",
        turnId: liveSession.turnId,
        callId: "build-1",
        name: "shell",
        output: "ok",
      });

      liveSession.complete("Brief ready.");
      await waitImmediate(() => routine.latest()?.status === "completed");
      expect((await send(mcpHandle, rpc("tools/list"))).status).toBe(401);
    } finally {
      await mcp?.close();
      await cleanupTurnFixtures();
    }
  });

  it("switches slow tools/call responses to SSE keepalives after 10 seconds while fast calls stay JSON", async () => {
    vi.useFakeTimers({
      toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    });
    const slowStarted = deferred<void>();
    const slowFinished = deferred<McpToolResult>();
    const mcp = await listen({
      extraToolProviders: [
        {
          listTools: () => [
            { name: "fast_tool", description: "Fast", inputSchema: { type: "object" } },
            { name: "slow_tool", description: "Slow", inputSchema: { type: "object" } },
          ],
          callTool(_ctx, name) {
            if (name === "fast_tool") return { content: [{ type: "text", text: "quick" }] };
            slowStarted.resolve();
            return slowFinished.promise;
          },
        },
      ],
    });
    const session = await connect(mcp.createSessionSpec(personal));

    // Fast call stays plain JSON.
    const fast = await send(session, rpc("tools/call", { name: "fast_tool", arguments: {} }, 10));
    expect(fast.status).toBe(200);
    expect(fast.headers.get("content-type")).toContain("application/json");
    expect(await fast.json()).toMatchObject({
      jsonrpc: "2.0",
      id: 10,
      result: { content: [{ type: "text", text: "quick" }] },
    });

    // Slow call over 10s switches to text/event-stream with keepalive comments, then returns result.
    const slowPromise = send(session, rpc("tools/call", { name: "slow_tool", arguments: {} }, 11));
    await slowStarted.promise;
    vi.advanceTimersByTime(12_000);
    const slowResponse = await slowPromise;
    expect(slowResponse.status).toBe(200);
    expect(slowResponse.headers.get("content-type")).toContain("text/event-stream");

    vi.advanceTimersByTime(15_000);
    slowFinished.resolve({ content: [{ type: "text", text: "done after wait" }] });
    const body = await slowResponse.text();
    expect(body).toContain(": keepalive");
    const dataLine = body
      .split("\n")
      .map((line) => (line.startsWith("data:") ? line.slice(5).trim() : ""))
      .find(Boolean);
    expect(dataLine).toBeDefined();
    expect(JSON.parse(dataLine!)).toMatchObject({
      jsonrpc: "2.0",
      id: 11,
      result: { content: [{ type: "text", text: "done after wait" }] },
    });
  });

  it("ends an SSE tool stream cleanly and aborts the tool on cancellation or session revocation", async () => {
    vi.useFakeTimers({
      toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    });
    const signals: AbortSignal[] = [];
    let currentStarted = deferred<void>();
    const mcp = await listen({
      extraToolProviders: [
        {
          listTools: () => [
            { name: "wait_human", description: "Wait", inputSchema: { type: "object" } },
          ],
          callTool(_ctx, _name, _args, signal) {
            signals.push(signal);
            currentStarted.resolve();
            return new Promise<McpToolResult>(() => {});
          },
        },
      ],
    });

    // 1. Mid-stream notifications/cancelled ends the stream, aborts the tool, and keeps the session valid.
    const session = await connect(mcp.createSessionSpec(personal));
    const cancelledCall = send(
      session,
      rpc("tools/call", { name: "wait_human", arguments: {} }, 20),
    );
    await currentStarted.promise;
    vi.advanceTimersByTime(12_000);
    const cancelledRes = await cancelledCall;
    expect(cancelledRes.status).toBe(200);
    expect(cancelledRes.headers.get("content-type")).toContain("text/event-stream");

    const cancelNotice = await send(session, {
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: 20 },
    });
    expect(cancelNotice.status).toBe(202);
    expect(signals[0]!.aborted).toBe(true);
    expect(await cancelledRes.text()).toContain(": keepalive");
    expect((await send(session, rpc("ping"), {}, session.spec.headers!.Authorization)).status).toBe(
      200,
    );

    // 2. Mid-stream session revocation ends the stream and aborts the tool.
    currentStarted = deferred<void>();
    const revokedCall = send(session, rpc("tools/call", { name: "wait_human", arguments: {} }, 21));
    await currentStarted.promise;
    vi.advanceTimersByTime(12_000);
    const revokedRes = await revokedCall;
    expect(revokedRes.status).toBe(200);
    expect(revokedRes.headers.get("content-type")).toContain("text/event-stream");

    session.revoke();
    expect(signals[1]!.aborted).toBe(true);
    expect(await revokedRes.text()).toContain(": keepalive");
    expect((await send(session, rpc("ping"))).status).toBe(401);
  });

  it("validates the request envelope, origin, and protocol version on the loopback endpoint", async () => {
    const session = (await listen()).createSessionSpec(shared);
    expect((await send(session, rpc("ping"), { Origin: "https://untrusted.example" })).status).toBe(
      403,
    );
    const get = await fetch(session.spec.url!, {
      headers: session.spec.headers ?? {},
    });
    expect(get.status).toBe(405);
    expect(get.headers.get("allow")).toBe("POST");
    const wrongType = await send(session, rpc("ping"), { "Content-Type": "text/plain" });
    expect(wrongType.status).toBe(415);
    const oversized = await send(session, " ".repeat(8 * 1024 * 1024 + 1));
    expect(oversized.status).toBe(413);
    expect(await oversized.json()).toEqual({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: "Request is larger than 8 MiB." },
    });
    const malformed = await send(session, "{");
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toMatchObject({ id: null, error: { code: -32700 } });
    const batch = await send(session, [rpc("ping")]);
    expect(batch.status).toBe(400);
    expect(await batch.json()).toMatchObject({ id: null, error: { code: -32600 } });
    expect(await (await send(session, rpc("tools/list"))).json()).toMatchObject({
      error: { message: "MCP session is not initialized" },
    });
    // initialize accepts a pre-populated MCP-Protocol-Version header and negotiates from params.protocolVersion.
    const initWithHeader = await send(
      session,
      rpc("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test", version: "1" },
      }),
      { "MCP-Protocol-Version": "2025-06-18" },
    );
    expect(initWithHeader.status).toBe(200);
    expect(await initWithHeader.json()).toMatchObject({
      result: { protocolVersion: "2025-06-18" },
    });
    const badProtocol = await send(session, rpc("ping"), { "MCP-Protocol-Version": "2024-11-05" });
    expect(badProtocol.status).toBe(400);
    expect(await badProtocol.json()).toMatchObject({
      error: { message: "Unsupported MCP protocol version" },
    });
    expect(
      await (await send(session, rpc("tools/call", { name: "secret_list", arguments: [] }))).json(),
    ).toMatchObject({ error: { message: "Invalid tool call parameters" } });
  });

  it("accepts advertised large inputs for mac_write_file (1 MiB) and file_share (48,000 CJK chars)", async () => {
    const relayCalls: unknown[] = [];
    store.presentations.savePresentation(personal.botId, {
      shared: false,
      ...(personal.ownerId !== undefined ? { ownerId: personal.ownerId } : {}),
    });
    const workspaceDir = join(directory, "workspace");
    await mkdir(workspaceDir, { recursive: true });
    const mcp = await listen({
      extraToolProviders: [
        createMacMcpTools({
          store,
          relay: {
            invoke: async (request) => {
              relayCalls.push(request);
              return { ok: true, value: { written: true } };
            },
          },
        }),
        createArtifactMcpTools({
          outputDir: join(directory, "artifacts"),
          files: fileSigner(store.files.fileKeys()),
          resolveWorkspaceDir: () => workspaceDir,
        }),
      ],
    });
    const session = await connect(mcp.createSessionSpec(personal));

    const oneMib = "a".repeat(1_048_576);
    const writeReply = await call(session, "mac_write_file", {
      path: "big.txt",
      content: oneMib,
    });
    expect(writeReply.result.isError).toBeUndefined();
    expect(relayCalls).toHaveLength(1);
    expect((relayCalls[0] as { args: { content: string } }).args.content.length).toBe(1_048_576);

    const cjk = "漢".repeat(48_000);
    const shareReply = await call(session, "file_share", {
      name: "notes.txt",
      content: cjk,
    });
    expect(shareReply.result.isError).toBeUndefined();
    expect(shareReply.result.structuredContent).toMatchObject({
      file: { name: "notes.txt", size: Buffer.byteLength(cjk, "utf8") },
    });
  });

  it("lists and calls only enabled tools with the server-owned chat session context", async () => {
    const mcp = await listen({
      extraToolProviders: [
        {
          listTools: (ctx) =>
            ctx.shared
              ? []
              : [
                  {
                    name: "private_extension",
                    description: "Example extension",
                    inputSchema: { type: "object" },
                  },
                ],
          callTool(ctx, name, args) {
            if (name !== "private_extension") throw new Error("Unexpected call");
            return {
              content: [],
              structuredContent: { args, sessionKey: ctx.sessionKey, botId: ctx.botId },
            };
          },
        },
      ],
    });
    const allowedTools = ["secret_list", "private_extension"];
    const session = await connect(
      mcp.createSessionSpec({ ...personal, sessionKey: "session-a", allowedTools }),
    );
    allowedTools.push("secret_get");
    const list = await send(session, rpc("tools/list"));
    const { result } = (await list.json()) as RpcReply<{ tools: { name: string }[] }>;
    expect(result.tools.map(({ name }) => name)).toEqual(["secret_list", "private_extension"]);
    expect((await call(session, "secret_get", { name: "anything" })).error).toMatchObject({
      message: "Tool not available",
    });
    expect(
      (await call(session, "private_extension", { botId: other.botId })).result.structuredContent,
    ).toEqual({ args: { botId: other.botId }, botId: personal.botId, sessionKey: "session-a" });
    const sharedSession = await connect(mcp.createSessionSpec(shared));
    expect((await call(sharedSession, "private_extension")).error).toMatchObject({
      message: "Tool not available",
    });
  });

  it("cancels an extension call without revoking its session", async () => {
    const started = deferred<AbortSignal>();
    const finished = deferred<McpToolResult>();
    const session = await connect(
      (
        await listen({
          extraToolProviders: [
            {
              listTools: () => [
                { name: "wait", description: "Wait", inputSchema: { type: "object" } },
              ],
              callTool(_ctx, _name, _args, signal) {
                started.resolve(signal);
                return finished.promise;
              },
            },
          ],
        })
      ).createSessionSpec(personal),
    );
    const pending = send(session, rpc("tools/call", { name: "wait" }, 10));
    const signal = await started.promise;
    try {
      const cancel = await send(session, {
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId: 10 },
      });
      expect(cancel.status).toBe(202);
      expect((await pending).status).toBe(202);
      expect(signal.aborted).toBe(true);
      expect((await send(session, rpc("ping"))).status).toBe(200);
    } finally {
      finished.resolve({ content: [] });
    }
  });

  it("aborts an in-flight tool call when the HTTP client disconnects", async () => {
    const started = deferred<AbortSignal>();
    const finished = deferred<McpToolResult>();
    const session = await connect(
      (
        await listen({
          extraToolProviders: [
            {
              listTools: () => [
                { name: "wait", description: "Wait", inputSchema: { type: "object" } },
              ],
              callTool(_ctx, _name, _args, signal) {
                started.resolve(signal);
                return finished.promise;
              },
            },
          ],
        })
      ).createSessionSpec(personal),
    );
    const client = new AbortController();
    const pending = fetch(session.spec.url!, {
      method: "POST",
      signal: client.signal,
      headers: {
        "Content-Type": "application/json",
        Authorization: session.spec.headers!.Authorization!,
      },
      body: JSON.stringify(rpc("tools/call", { name: "wait" }, 11)),
    }).catch(() => undefined);
    const signal = await started.promise;
    try {
      expect(signal.aborted).toBe(false);
      client.abort();
      await pending;
      await vi.waitFor(() => expect(signal.aborted).toBe(true));
      // The session itself survives a client that left.
      expect((await send(session, rpc("ping"))).status).toBe(200);
    } finally {
      finished.resolve({ content: [] });
    }
  });

  it("tells each harness session whether it was opened for a scheduled run", async () => {
    const seen: [boolean | undefined, boolean | undefined][] = [];
    const mcp = await listen({
      extraToolProviders: [
        {
          listTools: () => [{ name: "who", description: "Who", inputSchema: { type: "object" } }],
          async callTool(ctx) {
            seen.push([ctx.scheduled, ctx.mayAct]);
            return { content: [] };
          },
        },
      ],
    });
    const bot = store.managedBots.getManagedBot(personal.botId)!;
    const server = wildbotsServer(mcp, bot);
    for (const [scheduled, mayAct] of [
      [false, true],
      [true, true],
      [true, false],
    ] as const) {
      const sessionKey = `k-${scheduled}-${mayAct}`;
      const opened = server.open!({ sessionKey, scheduled, mayAct, ownerOnly: true });
      expect(typeof opened.touch).toBe("function");
      await call(
        await connect({
          spec: opened.spec,
          touch: opened.touch ?? (() => {}),
          revoke: opened.revoke ?? (() => {}),
        }),
        "who",
      );
    }
    expect(seen).toEqual([
      [false, true],
      [true, true],
      [true, false],
    ]);
  });

  it("stops serving an existing session after its bot is shared or changes owner", async () => {
    const mcp = await listen();
    const session = await connect(mcp.createSessionSpec(personal));
    const otherSession = await connect(mcp.createSessionSpec(other));
    register({ ...personal, shared: true });
    register({ ...other, ownerId: "charlie" });
    expect((await send(session, rpc("tools/list"))).status).toBe(401);
    expect((await send(otherSession, rpc("tools/list"))).status).toBe(401);
    expect(() => mcp.createSessionSpec(personal)).toThrow("session is no longer available");
  });
});

describe("WildBots mini-vault", () => {
  it("tracks scoped replacements, deletions, sharing, and owner changes within a stream", () => {
    const stream = secrets.streamRedactor(personal.botId);
    const own = botScope(personal.botId);
    const input = 'alice-key bob-key shared-key bot-key "new-key"!';
    expect(stream(input)).toBe(input);
    secrets.setSecret(ownerScope("alice"), "key", "alice-key", "alice");
    secrets.setSecret(ownerScope("bob"), "key", "bob-key", "bob");
    const row = secrets.setSecret(household, "key", "shared-key", "alice");
    secrets.setSecret(
      own,
      "mcp:site",
      JSON.stringify({ oauth: { accessToken: "bot-key" } }),
      "alice",
    );
    expect(stream(input)).toBe('[REDACTED] bob-key [REDACTED] [REDACTED] "new-key"!');
    register(personal, { ownerId: "bob" });
    expect(stream(input)).toBe('alice-key [REDACTED] [REDACTED] [REDACTED] "new-key"!');
    register(personal, { shared: true });
    store.secrets.setSecret(
      own,
      "mcp:site",
      JSON.stringify({ oauth: { refreshToken: '"new-key"' } }),
      "alice",
    );
    expect(stream(input)).toBe("alice-key bob-key [REDACTED] bot-key [REDACTED]!");
    expect(stream(JSON.stringify([input]))).toBe(
      '["alice-key bob-key [REDACTED] bot-key [REDACTED]!"]',
    );
    secrets.deleteSecretById(row.id, [household]);
    expect(stream(input)).toBe("alice-key bob-key shared-key bot-key [REDACTED]!");
    secrets.deleteSecret(own, "mcp:site");
    expect(stream(input)).toBe(input);
  });

  it("never keeps rolled-back literals and picks up commits from another store", () => {
    useFileStore();
    const peer = new Store(join(directory, "app.sqlite"));
    try {
      const stream = secrets.streamRedactor(personal.botId);
      secrets.setSecret(household, "key", "original", "alice");
      const input = "original temporary replacement!";
      expect(stream(input)).toBe("[REDACTED] temporary replacement!");
      expect(() =>
        store.transaction(() => {
          secrets.setSecret(household, "key", "temporary", "alice");
          expect(stream(input)).toBe("original [REDACTED] replacement!");
          throw new Error("rollback");
        }),
      ).toThrow("rollback");
      expect(stream(input)).toBe("[REDACTED] temporary replacement!");
      peer.secrets.setSecret(household, "key", "replacement", "alice");
      expect(stream(input)).toBe("original temporary [REDACTED]!");
    } finally {
      peer.close();
    }
  });

  it("stores AES-GCM ciphertext with a persistent local key and authenticates scope, name, and data", async () => {
    useFileStore();
    const value = "synthetic.*credential";
    const scope = botScope(personal.botId);
    const first = secrets.setSecret(scope, "key", value, "alice");
    const query = "SELECT ciphertext,iv,tag FROM bot_secrets WHERE name='key'";
    const initial = store.db.prepare(query).get() as {
      ciphertext: Uint8Array;
      iv: Uint8Array;
      tag: Uint8Array;
    };
    expect(Buffer.from(initial.ciphertext).toString()).not.toContain(value);
    expect(initial.iv.byteLength).toBe(12);
    expect(initial.tag.byteLength).toBe(16);
    expect((await stat(join(directory, "app.sqlite"))).mode & 0o777).toBe(0o600);

    const second = secrets.setSecret(scope, "key", value, "bob");
    const updated = store.db.prepare(query).get() as typeof initial;
    expect(updated.iv).not.toEqual(initial.iv);
    expect(updated.ciphertext).not.toEqual(initial.ciphertext);
    expect(second).toMatchObject({ id: first.id, createdBy: "alice", createdAt: first.createdAt });
    store.close();
    store = new Store(join(directory, "app.sqlite"));
    const reopened = new SecretRepository(store);
    expect(await reopened.getSecret(personal, "key")).toBe(value);

    store.db.exec("UPDATE bot_secrets SET name='swapped' WHERE name='key'");
    await expect(reopened.getSecret(personal, "swapped")).rejects.toThrow(
      /Unsupported state or unable to authenticate data/,
    );
    store.db.exec("UPDATE bot_secrets SET name='key',tag=zeroblob(16) WHERE name='swapped'");
    await expect(reopened.getSecret(personal, "key")).rejects.toThrow(
      /Unsupported state or unable to authenticate data/,
    );
  });

  it("uses the configured key without saving it and detects a different key on restart", async () => {
    const explicitStore = new Store(":memory:");
    try {
      vi.stubEnv("WILDBOTS_VAULT_KEY", "synthetic-configured-key");
      new SecretRepository(explicitStore).setSecret(household, "key", "synthetic-api-key", "alice");
      expect(
        explicitStore.db.prepare("SELECT value FROM metadata WHERE key='wildbots_vault_key'").get(),
      ).toBeUndefined();
      expect(await new SecretRepository(explicitStore).getSecret(shared, "key")).toBe(
        "synthetic-api-key",
      );
      expect(() => new SecretRepository(explicitStore, { key: "different" })).toThrow(
        "differs from the vault's original key",
      );
      expect(() => new SecretRepository(explicitStore, { key: " " })).toThrow("must not be empty");
    } finally {
      explicitStore.close();
    }
  });

  it("returns names without values and denies both shared and wrong-owner reads", async () => {
    const mcp = await listen();
    secrets.setSecret(botScope(personal.botId), "bot_key", "synthetic-bot-value", "alice");
    secrets.setSecret(ownerScope("alice"), "personal key", "synthetic-alice-value", "alice");
    secrets.setSecret(household, "house_key", "synthetic-house-value", "alice");
    const local = await connect(mcp.createSessionSpec(personal));
    const forShared = await connect(mcp.createSessionSpec(shared));
    const forOther = await connect(mcp.createSessionSpec(other));

    const list = await call(local, "secret_list");
    expect(list.result.structuredContent).toEqual({
      names: ["bot_key", "house_key", "personal key"],
    });
    expect(JSON.stringify(list)).not.toContain("synthetic");
    expect(
      (await call(local, "secret_get", { name: "personal key" })).result.structuredContent,
    ).toEqual({ value: "synthetic-alice-value" });
    for (const session of [forOther, forShared]) {
      expect((await call(session, "secret_list")).result.structuredContent).toEqual({
        names: ["house_key"],
      });
      for (const name of ["personal key", "bot_key"]) {
        expect((await call(session, "secret_get", { name })).result).toMatchObject({
          isError: true,
          content: [{ type: "text", text: "Secret not found." }],
        });
      }
      expect(
        (await call(session, "secret_get", { name: "house_key" })).result.structuredContent,
      ).toEqual({ value: "synthetic-house-value" });
    }
    // Values that hold one another, and regular-expression characters, redact whole; one under six characters stays.
    for (const [name, value] of [
      ["short", "abcde"],
      ["inner", "synthetic.*credential"],
      ["outer", "synthetic.*credential++"],
    ] as const)
      secrets.setSecret(botScope(personal.botId), name, value, "alice");
    expect(
      secrets.redactForBot(
        personal.botId,
        "abcde synthetic.*credential++ synthetic.*credential synthetic-credential",
      ),
    ).toBe("abcde [REDACTED] [REDACTED] synthetic-credential");
    expect(secrets.redactForBot(personal.botId, "seen synthetic-alice-value")).toBe(
      "seen [REDACTED]",
    );
    const quoted = 'synthetic "key"';
    secrets.setSecret(botScope(personal.botId), "quoted", quoted, "alice");
    expect(secrets.redactForBot(personal.botId, JSON.stringify({ value: quoted }))).toBe(
      '{"value":"[REDACTED]"}',
    );
  });

  it("passes authorized scopes to Headnet Vault and falls back to a local household secret", async () => {
    const scopes: SecretScope[] = [];
    const repository = new SecretRepository(store, {
      headnetVault: {
        async getSecret(name, scope) {
          scopes.push(scope);
          return name === "remote" && scope.kind === "owner" && scope.id === "alice"
            ? "remote-value"
            : undefined;
        },
        async listSecrets(scope) {
          scopes.push(scope);
          return scope.kind === "owner" && scope.id === "alice" ? ["remote"] : [];
        },
      },
    });
    repository.setSecret(household, "local", "local-value", "alice");
    const stream = repository.streamRedactor(personal.botId);
    expect(stream("used remote-value!")).toBe("used remote-value!");
    expect(await repository.getSecret(personal, "remote")).toBe("remote-value");
    expect(stream("used remote-val")).toBe("used ");
    expect(stream("used remote-value!")).toBe("used [REDACTED]!");
    expect(repository.streamRedactor(shared.botId)("used remote-value!")).toBe(
      "used remote-value!",
    );
    expect(scopes.splice(0)).toEqual([botScope(personal.botId), ownerScope("alice")]);
    expect(await repository.getSecret(personal, "local")).toBe("local-value");
    expect(scopes.splice(0)).toEqual([botScope(personal.botId), ownerScope("alice")]);
    expect(await repository.listSecrets(personal)).toEqual(["local", "remote"]);
    expect(scopes.splice(0)).toEqual([botScope(personal.botId), ownerScope("alice"), household]);
    expect(await repository.getSecret(shared, "remote")).toBeUndefined();
    expect(scopes.splice(0)).toEqual([botScope(shared.botId), household]);
    expect(await repository.listSecrets(shared)).toEqual(["local"]);
    expect(scopes).toEqual([botScope(shared.botId), household]);
    expect(repository.redactForBot(personal.botId, "used remote-value")).toBe("used [REDACTED]");
  });
});

describe("WildBots MCP callbacks", () => {
  it("publishes a secure input request and returns only status after a person optionally saves it", async () => {
    const card = deferred<SecretInputRequest>();
    const answer = deferred<SecretInputOutcome>();
    const received = "synthetic-new-credential";
    const session = await connect(
      (
        await listen({
          async onSecretRequest(request) {
            if (request.name === "do not save") return { status: "submitted" };
            if (request.name === "cancel") return { status: "cancelled" };
            if (request.name === "failed") throw new Error(received);
            card.resolve(request);
            return answer.promise;
          },
        })
      ).createSessionSpec({ ...personal, sessionKey: "card-session" }),
    );
    const arguments_ = { name: "new key", prompt: "Enter the key for the test service." };
    const pending = call(session, "secret_request", arguments_);
    const request = await card.promise;
    try {
      expect(request).toMatchObject({
        ...arguments_,
        context: { ...personal, sessionKey: "card-session" },
      });
      expect(await secrets.getSecret(personal, "new key")).toBeUndefined();
    } finally {
      answer.resolve({ status: "submitted", save: { value: received, createdBy: "alice" } });
    }
    const { result } = await pending;
    expect(result.structuredContent).toEqual({ status: "submitted", saved: true });
    expect(JSON.stringify(result)).not.toContain(received);
    expect(await secrets.getSecret(personal, "new key")).toBe(received);
    expect(await secrets.getSecret(shared, "new key")).toBeUndefined();
    const unsaved = await call(session, "secret_request", { ...arguments_, name: "do not save" });
    expect(unsaved.result.structuredContent).toEqual({ status: "submitted", saved: false });
    expect(await secrets.getSecret(personal, "do not save")).toBeUndefined();
    const cancelled = await call(session, "secret_request", { ...arguments_, name: "cancel" });
    expect(cancelled.result.structuredContent).toEqual({ status: "cancelled" });
    const failed = await call(session, "secret_request", { ...arguments_, name: "failed" });
    expect(failed.result.content).toEqual([
      { type: "text", text: "The secure input request could not be completed." },
    ]);
  });

  it("withdraws a pending secure card on revocation and discards a late answer", async () => {
    const card = deferred<AbortSignal>();
    const answer = deferred<SecretInputOutcome>();
    const session = await connect(
      (
        await listen({
          async onSecretRequest(_request, signal) {
            card.resolve(signal);
            return answer.promise;
          },
        })
      ).createSessionSpec(personal),
    );
    const pending = send(
      session,
      rpc("tools/call", {
        name: "secret_request",
        arguments: {
          name: "late",
          prompt: "Enter the key.",
        },
      }),
    );
    const signal = await card.promise;
    session.revoke();
    try {
      expect((await pending).status).toBe(401);
      expect(signal.aborted).toBe(true);
    } finally {
      answer.resolve({
        status: "submitted",
        save: { value: "synthetic-revoked-value", createdBy: "alice" },
      });
    }
    expect(await secrets.getSecret(personal, "late")).toBeUndefined();
  });

  it("delivers visible handoffs and blocks other members' private subscription bots", async () => {
    const credential = (ownerId: string) =>
      store.managedBots.upsertCredential({
        id: ownerId,
        label: ownerId,
        vendor: "openai",
        kind: "subscription",
        ownerId,
        allowedHarnesses: ["codex"],
        osUser: "wildbots",
      });
    const aliceCredential = credential("alice");
    const bobCredential = credential("bob");
    register(
      { ...personal, botId: "target" },
      { harness: "codex", credentialId: aliceCredential.id },
    );
    const bobTarget = register(other, { harness: "codex", credentialId: bobCredential.id });
    secrets.setSecret(ownerScope("alice"), "key", "synthetic-handoff-value", "alice");
    const sent: { targetBotId: string; message: string }[] = [];
    const mcp = await listen({
      async onMessageBot({ targetBotId, message }) {
        sent.push({ targetBotId, message });
      },
    });
    const session = await connect(mcp.createSessionSpec(personal));
    const sharedSession = await connect(mcp.createSessionSpec(shared));
    expect(
      (
        await call(session, "message_bot", {
          botId: "target",
          message: "hello synthetic-handoff-value",
        })
      ).result.structuredContent,
    ).toEqual({ status: "sent" });
    expect(
      (await call(session, "message_bot", { botId: other.botId, message: "hello" })).result,
    ).toMatchObject({ isError: true, content: [{ type: "text", text: "Assistant not found." }] });
    expect(
      (await call(sharedSession, "message_bot", { botId: "target", message: "hello" })).result,
    ).toMatchObject({ isError: true, content: [{ type: "text", text: "Assistant not found." }] });
    expect(() => assertBotHandoffAllowed(bobTarget, bobCredential)).not.toThrow();
    expect(() => assertBotHandoffAllowed(bobTarget, undefined)).toThrow(
      "This assistant's credential is unavailable.",
    );
    expect(sent).toEqual([{ targetBotId: "target", message: "hello [REDACTED]" }]);
  });

  it("sends a shared assistant exactly the text its member read", async () => {
    const sent: string[] = [];
    const mcp = await listen({
      async onMessageBot({ message }) {
        sent.push(message);
      },
    });
    const shown: string[] = [];
    store.confirmations.onChange((item) => {
      if (item.status !== "pending") return;
      shown.push(item.fields.map(({ value }) => value).join(""));
      queueMicrotask(() =>
        store.confirmations.decide(personal.botId, item.id, "approved", "alice"),
      );
    });
    const session = await connect(mcp.createSessionSpec({ ...personal, scheduled: false }));
    await call(session, "message_bot", {
      botId: shared.botId,
      message: "Dinner at 6.\u{E0061}\u{E0062}\u200B\u202E",
    });
    expect(shown).toEqual(["Dinner at 6."]);
    expect(sent).toEqual(shown);
  });

  it.each([
    ["its own assistant is archived", personal, { archivedAt: 1 }],
    ["its own assistant gets another owner", personal, { ownerId: "bob" }],
    ["the assistant it is for is archived", shared, { archivedAt: 1 }],
    ["the assistant it is for turns private", shared, { ownerId: "bob", shared: false }],
  ])("sends no handoff when %s while its member decides", async (_case, bot, change) => {
    const sent: string[] = [];
    const mcp = await listen({
      async onMessageBot({ message }) {
        sent.push(message);
      },
    });
    const asked = deferred<string>();
    store.confirmations.onChange((item) => {
      if (item.status === "pending") asked.resolve(item.id);
    });
    const session = await connect(mcp.createSessionSpec({ ...personal, scheduled: false }));
    const pending = call(session, "message_bot", { botId: shared.botId, message: "hello" });
    const confirmation = await asked.promise;
    register(bot, change);
    store.confirmations.decide(personal.botId, confirmation, "approved", "alice");
    expect((await pending).result.isError).toBe(true);
    expect(sent).toEqual([]);
  });

  it("publishes no picture for an assistant archived while it was being drawn", async () => {
    const provider = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        register(personal, { archivedAt: 1 });
        const b64_json =
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==";
        res.end(JSON.stringify({ data: [{ b64_json }] }));
      });
    });
    provider.listen(0, "127.0.0.1");
    await once(provider, "listening");
    try {
      const address = provider.address();
      if (!address || typeof address === "string") throw new Error("No provider address");
      const created: unknown[] = [];
      const mcp = await listen({
        onArtifactCreated: (entry) => created.push(entry),
        imageGeneration: {
          files: fileSigner(store.files.fileKeys()),
          outputDir: join(directory, "generated"),
          baseUrl: "http://127.0.0.1:" + address.port + "/v1",
          apiKey: "synthetic-image-key",
        },
      });
      const session = await connect(mcp.createSessionSpec(personal));
      expect(
        (await call(session, "image_generate", { prompt: "one red pixel" })).result,
      ).toMatchObject({
        isError: true,
        content: [{ type: "text", text: "This assistant's session is no longer available." }],
      });
      expect(created).toEqual([]);
    } finally {
      provider.close();
    }
  });

  it("writes and signs images from base64 and same-origin URLs without forwarding API credentials", async () => {
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==",
      "base64",
    );
    const webp = Buffer.from("UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA", "base64");
    const imageRequests: unknown[] = [];
    const downloads: unknown[] = [];
    const provider = createServer((req, res) => {
      if (req.url === "/generated.webp") {
        downloads.push(req.headers.authorization);
        res.end(webp);
        return;
      }
      if (req.url !== "/v1/images/generations" || req.method !== "POST") {
        res.statusCode = 404;
        res.end();
        return;
      }
      const parts: Buffer[] = [];
      req.on("data", (part: Buffer) => parts.push(part));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(parts).toString());
        imageRequests.push({ authorization: req.headers.authorization, body });
        const image =
          body.prompt === "use URL"
            ? { url: "http://" + req.headers.host + "/generated.webp" }
            : body.prompt === "incorrect bytes"
              ? { b64_json: Buffer.from("this is not an image").toString("base64") }
              : { b64_json: png.toString("base64") };
        res.end(JSON.stringify({ data: [image] }));
      });
    });
    provider.listen(0, "127.0.0.1");
    await once(provider, "listening");
    try {
      const address = provider.address();
      if (!address || typeof address === "string") throw new Error("No provider address");
      const files = fileSigner(store.files.fileKeys());
      const storage = join(directory, "storage");
      const alias = join(directory, "alias");
      await mkdir(storage);
      await symlink(storage, alias);
      const outputDir = join(alias, "generated");
      const createdArtifacts: { botId: string; file: FileRef }[] = [];
      const mcp = await listen({
        onArtifactCreated: ({ context, file }) =>
          createdArtifacts.push({ botId: context.botId, file }),
        imageGeneration: {
          files,
          outputDir,
          baseUrl: "http://127.0.0.1:" + address.port + "/v1",
          apiKey: "synthetic-image-key",
        },
      });
      const session = await connect(mcp.createSessionSpec(personal));
      for (const [prompt, mime, bytes] of [
        ["one red pixel", "image/png", png],
        ["use URL", "image/webp", webp],
      ] as const) {
        const response = await call(session, "image_generate", {
          prompt,
          size: "1024x1024",
          quality: "high",
        });
        expect(response.result.isError).toBeUndefined();
        const file = response.result.structuredContent?.file as FileRef;
        const registered = files.fileValue(file.id);
        expect(file).toMatchObject({ mime, size: bytes.length, url: "/api/files/" + file.id });
        expect(registered).toMatchObject({
          botId: personal.botId,
          kind: "artifact",
          mime,
          path: join(await realpath(storage), "generated", personal.botId, file.name),
        });
        expect(await readFile(registered.path)).toEqual(bytes);
        expect((await stat(registered.path)).mode & 0o777).toBe(0o600);
      }
      expect(downloads).toEqual([undefined]);
      expect(createdArtifacts.map((entry) => [entry.botId, entry.file.mime])).toEqual([
        [personal.botId, "image/png"],
        [personal.botId, "image/webp"],
      ]);
      expect(imageRequests[0]).toMatchObject({
        authorization: "Bearer synthetic-image-key",
        body: { prompt: "one red pixel", size: "1024x1024", quality: "high", n: 1 },
      });
      expect(
        (await call(session, "image_generate", { prompt: "incorrect bytes" })).result,
      ).toMatchObject({
        isError: true,
        content: [{ type: "text", text: "The image provider did not return a usable image." }],
      });
      const redirected = join(directory, "redirected");
      await mkdir(redirected);
      await rename(outputDir, join(storage, "original"));
      await symlink(redirected, outputDir);
      expect(
        (await call(session, "image_generate", { prompt: "one red pixel" })).result.isError,
      ).toBe(true);
      expect(await readdir(redirected)).toEqual([]);
    } finally {
      await new Promise<void>((resolve) => provider.close(() => resolve()));
    }
  });

  it("maps image service HTTP statuses and timeouts to distinct messages without leaking provider text or keys", async () => {
    const apiKey = "sk-synthetic-secret-image-key";
    let mode: number | "timeout" = 500;
    const provider = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        if (mode === "timeout") return;
        res.statusCode = mode;
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            error: {
              message: `raw provider detail leaking ${apiKey} at http://127.0.0.1/internal`,
            },
          }),
        );
      });
    });
    provider.listen(0, "127.0.0.1");
    await once(provider, "listening");
    try {
      const address = provider.address();
      if (!address || typeof address === "string") throw new Error("No provider address");
      const mcp = await listen({
        imageGeneration: {
          files: fileSigner(store.files.fileKeys()),
          outputDir: join(directory, "generated-errors"),
          baseUrl: `http://127.0.0.1:${address.port}/v1`,
          apiKey,
          timeoutMs: 60,
        },
      });
      const session = await connect(mcp.createSessionSpec(personal));
      const cases: Array<[number | "timeout", string]> = [
        [401, "The image service refused the server's key. Ask whoever runs WildBots to check it."],
        [403, "The image service refused the server's key. Ask whoever runs WildBots to check it."],
        [429, "The image service is over its limit. Try again later."],
        [400, "The image service refused this request. Try a different description."],
        ["timeout", "The image took too long. Try again or ask for lower quality."],
        [502, "The image provider did not return a usable image."],
      ];
      for (const [scenario, expectedMessage] of cases) {
        mode = scenario;
        const { result } = await call(session, "image_generate", { prompt: "a barn at sunrise" });
        expect(result.isError, String(scenario)).toBe(true);
        const text = result.content[0]?.type === "text" ? result.content[0].text : "";
        expect(text, String(scenario)).toBe(expectedMessage);
        expect(text).not.toContain(apiKey);
        expect(text).not.toContain("raw provider detail");
        expect(text).not.toContain("127.0.0.1");
      }
    } finally {
      provider.closeAllConnections();
      await new Promise<void>((resolve) => provider.close(() => resolve()));
    }
  });

  it("refuses secret_request immediately on scheduled runs without invoking onSecretRequest", async () => {
    const onSecretRequest = vi.fn(async (): Promise<SecretInputOutcome> => ({
      status: "submitted",
    }));
    const mcp = await listen({ onSecretRequest });
    const session = await connect(
      mcp.createSessionSpec({ ...personal, sessionKey: "routine-1", scheduled: true }),
    );
    const { result } = await call(session, "secret_request", {
      name: "api_key",
      prompt: "Enter your API key.",
    });
    expect(result).toMatchObject({
      isError: true,
      content: [
        { type: "text", text: "No person is present in this unattended run to enter a secret." },
      ],
    });
    expect(onSecretRequest).not.toHaveBeenCalled();
  });

  it("recognizes generated image artifacts as owned and downloadable in workspace-files while blocking cross-bot access", async () => {
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==",
      "base64",
    );
    const provider = createServer((req, res) => {
      if (req.url !== "/v1/images/generations" || req.method !== "POST") {
        res.statusCode = 404;
        res.end();
        return;
      }
      res.end(JSON.stringify({ data: [{ b64_json: png.toString("base64") }] }));
    });
    provider.listen(0, "127.0.0.1");
    await once(provider, "listening");
    try {
      const address = provider.address();
      if (!address || typeof address === "string") throw new Error("No provider address");
      const files = fileSigner(store.files.fileKeys());
      const workspaceRoot = join(directory, "ws");
      const workspaceFiles = createWorkspaceFileStore({
        workspaceRoot,
        files,
        getBot: (id) => store.managedBots.getManagedBot(id),
        requireBot: (id) => {
          const bot = store.managedBots.getManagedBot(id);
          if (!bot) throw new Error("Missing bot");
          return bot;
        },
        effectiveOsUserFor: () => undefined,
        isDeleting: () => false,
        isClosed: () => false,
        assertOpen: () => {},
        trackPreparation: (_botId, work) => work,
      });
      const mcp = await listen({
        imageGeneration: {
          files,
          outputDir: join(workspaceRoot, "artifacts"),
          baseUrl: `http://127.0.0.1:${address.port}/v1`,
          apiKey: "synthetic-image-key",
        },
      });
      const session = await connect(mcp.createSessionSpec(personal));
      const response = await call(session, "image_generate", { prompt: "one red pixel" });
      expect(response.result.isError).toBeUndefined();
      const file = response.result.structuredContent?.file as FileRef;

      expect(workspaceFiles.fileBotId(file.id)).toBe(personal.botId);
      const downloaded = await workspaceFiles.download(file.id, 1024, personal.botId);
      expect(downloaded.mime).toBe("image/png");
      expect(downloaded.size).toBe(png.length);
      expect(Buffer.from(await new Response(downloaded.body).arrayBuffer())).toEqual(png);

      // Another bot cannot download personal's artifact.
      await expect(workspaceFiles.download(file.id, 1024, other.botId)).rejects.toMatchObject({
        code: "file_not_found",
      });

      // An artifact signed outside the artifacts directory is still refused.
      const outside = files.signFile({
        path: join(directory, "outside.png"),
        name: "outside.png",
        mime: "image/png",
        botId: personal.botId,
        kind: "artifact",
        version: 1,
      });
      expect(workspaceFiles.fileBotId(outside.id)).toBeUndefined();
      await expect(workspaceFiles.download(outside.id, 1024, personal.botId)).rejects.toMatchObject(
        { code: "file_not_found" },
      );
      // Deleting the bot removes its per-bot artifact directory so a reused bot ID cannot reopen it.
      const registeredPath = files.fileValue(file.id).path;
      await workspaceFiles.removeBotFiles(personal.botId);
      await expect(stat(registeredPath)).rejects.toThrow(/ENOENT/);
      await expect(workspaceFiles.download(file.id, 1024, personal.botId)).rejects.toMatchObject({
        code: "file_not_found",
      });
    } finally {
      await new Promise<void>((resolve) => provider.close(() => resolve()));
    }
  });
});

describe("MCP tool schema registry and RE2 safety guard", () => {
  it("advertises RE2-safe object schemas without $schema across all MCP providers for personal and shared contexts", async () => {
    store.presentations.savePresentation(personal.botId, {
      shared: false,
      ...(personal.ownerId !== undefined ? { ownerId: personal.ownerId } : {}),
    });
    store.presentations.savePresentation(shared.botId, { shared: true });

    const files = fileSigner(store.files.fileKeys());
    const artifactsDir = join(directory, "artifacts");
    const unusedBrowserBridge: BrowserPageBridge = {
      async currentOrigin() {
        throw new Error("Unexpected currentOrigin call");
      },
      async fillLoginFields() {
        throw new Error("Unexpected fillLoginFields call");
      },
      async fillTotpField() {
        throw new Error("Unexpected fillTotpField call");
      },
    };

    const mcp = await listen({
      onSecretRequest: async () => {
        throw new Error("Unexpected onSecretRequest call");
      },
      onMessageBot: async () => {
        throw new Error("Unexpected onMessageBot call");
      },
      imageGeneration: {
        apiKey: "synthetic-image-key",
        outputDir: artifactsDir,
        files,
      },
      extraToolProviders: wildbotsToolProviders({
        store,
        config: { householdEmails: [], localDevAuth: true, production: false },
        artifacts: {
          outputDir: artifactsDir,
          files,
          resolveWorkspaceDir: () => directory,
        },
        redactForBot: (botId, value) => secrets.redactForBot(botId, value),
        turnOrigin: () => undefined,
        requester: () => undefined,
        macRelay: {
          invoke: async () => {
            throw new Error("Unexpected relay.invoke call");
          },
        },
        google: {
          connected: () => ["calendar", "gmail"],
          callTool: async () => {
            throw new Error("Unexpected google.callTool call");
          },
        },
        vault: {
          secrets,
          assertSession: () => {},
          browserBridge: unusedBrowserBridge,
          onRequestLogin: async () => {
            throw new Error("Unexpected onRequestLogin call");
          },
          onRequestCode: async () => {
            throw new Error("Unexpected onRequestCode call");
          },
        },
        computer: {
          backend: {
            execute: async () => {
              throw new Error("Unexpected backend.execute call");
            },
          },
          onHandoffRequest: async () => {
            throw new Error("Unexpected onHandoffRequest call");
          },
        },
      }),
    });

    const listFor = async (ctx: typeof personal | typeof shared, ownerOnly = false) => {
      const session = await connect(mcp.createSessionSpec({ ...ctx, ownerOnly }));
      const response = await send(session, rpc("tools/list"));
      expect(response.status).toBe(200);
      const { result } = (await response.json()) as RpcReply<{ tools: McpToolDefinition[] }>;
      return result.tools;
    };

    const personalTools = await listFor(personal, true);
    const sharedTools = await listFor(shared, false);

    const personalNames = new Set(personalTools.map((tool) => tool.name));
    const sharedNames = new Set(sharedTools.map((tool) => tool.name));

    // Confirm every provider contributed its tools.
    for (const expected of [
      "secret_list",
      "secret_request",
      "message_bot",
      "image_generate",
      "file_share",
      "memory_read",
      "skill_list",
      "conversation_search",
      "task_list",
      "reminder_create",
      "list_read",
      "action_confirm",
      "vault_list_logins",
      "vault_login_fill",
      "vault_request_code",
      "computer_status",
      "browser_navigate",
      "computer_request_handoff",
    ]) {
      expect(personalNames.has(expected), `personal missing ${expected}`).toBe(true);
      expect(sharedNames.has(expected), `shared missing ${expected}`).toBe(true);
    }
    expect(personalNames.has("mac_list")).toBe(true);
    expect(personalNames.has("mac_run")).toBe(true);
    expect(personalNames.has("google_calendar_list_events")).toBe(true);
    expect(personalNames.has("gmail_search_threads")).toBe(true);
    expect(sharedNames.has("mac_list")).toBe(false);
    expect(sharedNames.has("google_calendar_list_events")).toBe(false);
    expect(sharedNames.has("gmail_search_threads")).toBe(false);

    for (const [label, tools] of [
      ["personal", personalTools],
      ["shared", sharedTools],
    ] as const) {
      for (const tool of tools) {
        expect(tool.inputSchema.type, `${label}:${tool.name}`).toBe("object");
        expect("$schema" in tool.inputSchema, `${label}:${tool.name} has $schema`).toBe(false);
        expect(
          () => assertRe2SafeJsonSchema(tool.inputSchema, tool.name),
          `${label}:${tool.name}`,
        ).not.toThrow();
      }
    }
  });

  it("rejects RE2-incompatible regexes immediately at mcpInputSchema construction time", () => {
    const cases: Array<{ label: string; regex: RegExp; expectedReason: RegExp }> = [
      {
        label: "unicode escape \\u0000",
        // oxlint-disable-next-line no-control-regex -- intentionally testing RE2 rejection of \u0000
        regex: /^[^\u0000]+$/,
        expectedReason: /Unicode escape/,
      },
      {
        label: "positive lookbehind",
        regex: /(?<=a)b/,
        expectedReason: /lookbehind/,
      },
      {
        label: "negative lookbehind",
        regex: /(?<!a)b/,
        expectedReason: /negative lookbehind/,
      },
      {
        label: "positive lookahead",
        regex: /(?=a)b/,
        expectedReason: /lookahead/,
      },
      {
        label: "negative lookahead",
        regex: /(?!a)b/,
        expectedReason: /negative lookahead/,
      },
      {
        label: "backreference",
        regex: /(\w+)\1/,
        expectedReason: /backreference/,
      },
    ];

    for (const { label, regex, expectedReason } of cases) {
      expect(
        () => mcpInputSchema(z.strictObject({ value: z.string().regex(regex) }), "bad_tool"),
        label,
      ).toThrow(expectedReason);
    }

    // Also validates nested patternProperties directly.
    expect(() =>
      assertRe2SafeJsonSchema(
        {
          type: "object",
          patternProperties: { "(?=bad)key": { type: "string" } },
        },
        "nested_tool",
      ),
    ).toThrow(/nested_tool[\s\S]*lookahead/);

    // Escaped literal backslashes, RE2-supported \x hex escapes, and character classes containing ?= remain valid.
    const safe = mcpInputSchema(
      z.strictObject({
        literal: z.string().regex(/^\\u0000$/),
        // oxlint-disable-next-line no-control-regex -- RE2 supports \x hex escapes
        hex: z.string().regex(/^[^\x1f]+$/),
        chars: z.string().regex(/^[?=A-Za-z0-9_-]{1,64}$/),
      }),
      "safe_tool",
    );
    expect(safe.type).toBe("object");
    expect("$schema" in safe).toBe(false);
  });
});
