import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app.js";
import { loadConfig } from "../src/server/config.js";
import type { HarnessSessionSpec } from "../src/server/harness/driver.js";
import { fileSigner } from "../src/server/file-signer.js";
import { composeServerRuntime } from "../src/server/native-harness.js";
import { Store } from "../src/server/store.js";
import type { ConfirmationListResponse } from "../src/shared/confirmations.js";
import type { Bootstrap, Bot } from "../src/shared/types.js";
import { ScriptedDriver } from "./helpers/scripted-driver.js";
import { localLogin, signIn } from "./helpers/server.js";

const origin = "http://127.0.0.1:3000";
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  try {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  } finally {
    vi.unstubAllEnvs();
  }
});

async function until(check: () => boolean | Promise<boolean>, what: string) {
  for (let tick = 0; tick < 200; tick++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for ${what}.`);
}

/** A custom MCP server on loopback that lists one tool, which only reads when `readOnly` says so. */
async function customMcpServer(readOnly: boolean) {
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => (body += chunk.toString()));
    request.on("end", () => {
      const { id, method } = JSON.parse(body || "{}") as { id?: number; method?: string };
      if (id === undefined) return void response.writeHead(202).end();
      const result =
        method === "tools/list"
          ? { tools: [{ name: "note", annotations: { readOnlyHint: readOnly } }] }
          : { protocolVersion: "2025-06-18", capabilities: {} };
      response
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ jsonrpc: "2.0", id, result }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => void server.close());
  const address = server.address() as { port: number };
  return `http://127.0.0.1:${address.port}/mcp`;
}

async function boot(environment: Record<string, string> = {}) {
  const directory = await mkdtemp(join(tmpdir(), "native-harness-e2e-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  vi.stubEnv("WILDBOTS_VAULT_KEY", undefined);
  vi.stubEnv("E2E_ANTHROPIC_KEY", "synthetic-anthropic-key");
  vi.stubEnv("E2E_OPENAI_KEY", "synthetic-openai-key");
  const config = loadConfig({
    LOCAL_DEV_AUTH: "true",
    APP_ORIGIN: origin,
    APP_DATABASE: join(directory, "app.sqlite"),
    ...environment,
  });
  const store = new Store(config.database);
  // One household key per harness, so a new assistant gets its harness's key without naming it.
  for (const [id, vendor, envVar, harness] of [
    ["anthropic-key", "anthropic", "E2E_ANTHROPIC_KEY", "claude-code"],
    ["openai-key", "openai", "E2E_OPENAI_KEY", "codex"],
  ] as const)
    store.managedBots.upsertCredential({
      id,
      label: id,
      kind: "api_key",
      vendor,
      envVar,
      allowedHarnesses: [harness],
    });
  const claude = new ScriptedDriver("claude-code", false);
  const codex = new ScriptedDriver("codex", true);
  const server = await composeServerRuntime({
    config,
    store,
    files: fileSigner(store.files.fileKeys()),
    drivers: { "claude-code": claude, codex },
  });
  const { app, macs } = await createApp(config, server.runtime, {
    store,
    background: false,
    probeHarnesses: server.probeHarnesses,
    closeServices: () => server.close(),
  });
  server.attachMacs(macs);
  cleanups.push(() => app.close());
  const headers =
    environment.LOCAL_DEV_AUTH === "false"
      ? signIn(store, origin, "admin")
      : await localLogin(app, origin);
  const create = async (name: string, harness: string) => {
    const response = await app.inject({
      method: "POST",
      url: "/api/bots",
      headers,
      payload: { name, instructions: "Help the ranch.", model: "model-1", harness, shared: false },
    });
    expect(response.json()).toMatchObject({ harness });
    expect(response.statusCode).toBe(200);
    return response.json() as Bot;
  };
  const send = (botId: string, text: string, attachments: unknown[] = []) =>
    app.inject({
      method: "POST",
      url: `/api/bots/${botId}/messages`,
      headers,
      payload: { requestId: randomUUID(), text, attachments },
    });
  return { app, store, headers, claude, codex, create, send };
}

describe("native harnesses in the live server", () => {
  it("creates a Claude Code assistant natively, queues a busy send, edits it and drains it after the first turn", async () => {
    const { app, store, headers, claude, create, send } = await boot();
    const scout = await create("Scout", "claude-code");
    expect(store.managedBots.getManagedBot(scout.id)).toMatchObject({
      harness: "claude-code",
      ownerId: "local-one",
      credentialId: "anthropic-key",
      enabledMcpServers: ["wildbots"],
    });

    const bootstrap = (await app.inject({ url: "/api/bootstrap", headers })).json() as Bootstrap;
    expect(bootstrap.harnesses).toEqual([
      { id: "codex", available: true },
      { id: "claude-code", available: true },
    ]);
    expect(bootstrap.bots.map(({ id, harness }) => ({ id, harness }))).toEqual([
      { id: scout.id, harness: "claude-code" },
    ]);
    expect(bootstrap.bots.find((bot) => bot.id === scout.id)?.capabilities).toMatchObject({
      steering: { supported: false },
      queueManagement: { supported: true },
      uploads: { supported: true },
      generatedFiles: { supported: true },
    });

    const first = await send(scout.id, "Count the cattle.");
    expect(first.json()).toMatchObject({ status: "accepted" });
    await until(() => claude.opened.length === 1, "the first turn to start");
    // The turn gets a WildBots MCP session of its own.
    expect(claude.opened[0].spec.mcpServers).toEqual([
      {
        name: "wildbots",
        transport: "http",
        url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\//),
        headers: { Authorization: expect.stringMatching(/^Bearer \S+\.\S+$/) },
      },
    ]);

    // Claude Code cannot steer, so the second message waits in the queue instead of failing.
    const second = await send(scout.id, "Then check the fences.");
    expect(second.statusCode).toBe(200);
    expect(second.json()).toMatchObject({ status: "accepted" });
    const queue = await app.inject({ url: `/api/bots/${scout.id}/queue`, headers });
    const [waiting] = queue.json().items as { id: string; text: string; status: string }[];
    expect(queue.json().items).toHaveLength(1);
    expect(waiting).toMatchObject({ text: "Then check the fences.", status: "queued" });

    const edited = await app.inject({
      method: "PATCH",
      url: `/api/bots/${scout.id}/queue/${waiting.id}`,
      headers,
      payload: { text: "Then check the north fence." },
    });
    expect(edited.statusCode).toBe(200);
    expect(claude.session.turns.map(({ text }) => text)).toEqual(["Count the cattle."]);

    claude.session.complete("Forty head.");
    await until(
      () => claude.opened.flatMap(({ session }) => session.turns).length === 2,
      "the queued message to start",
    );
    // Both consecutive turns reused the exact same warm HarnessSession even with wildbots MCP enabled.
    expect(claude.opened).toHaveLength(1);
    expect(claude.opened.flatMap(({ session }) => session.turns).map(({ text }) => text)).toEqual([
      "Count the cattle.",
      "Then check the north fence.",
    ]);
    expect(
      (await app.inject({ url: `/api/bots/${scout.id}/queue`, headers })).json().items,
    ).toEqual([]);
  });

  it("reuses warm sessions across turns with wildbots MCP and rotates + revokes the old MCP token on config changes", async () => {
    const { app, store, headers, claude, create, send } = await boot();
    const scout = await create("Reuse Scout", "claude-code");

    const pingMcp = (server: { url?: string; headers?: Record<string, string> }) =>
      fetch(server.url!, {
        method: "POST",
        headers: { ...server.headers, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      });

    // Turn 1 opens a session and mints an MCP token.
    await send(scout.id, "First turn.");
    await until(() => claude.opened.length === 1, "turn 1 to open");
    const firstMcp = claude.opened[0].spec.mcpServers![0];
    expect((await pingMcp(firstMcp)).status).toBe(200);
    claude.session.complete("First answer.");
    await until(
      async () =>
        (
          (await app.inject({ url: `/api/bots/${scout.id}/conversation`, headers })).json() as {
            activity: { state: string };
          }
        ).activity.state === "idle",
      "turn 1 idle",
    );

    // Reading botDetail must not rotate or break session reuse.
    const detail = await app.inject({ url: `/api/bots/${scout.id}`, headers });
    expect(detail.statusCode).toBe(200);

    // Turn 2 with unchanged config reuses the exact same session and MCP token.
    await send(scout.id, "Second turn.");
    await until(() => claude.opened[0].session.turns.length === 2, "turn 2 on same session");
    expect(claude.opened).toHaveLength(1);
    expect((await pingMcp(firstMcp)).status).toBe(200);
    claude.session.complete("Second answer.");
    await until(
      async () =>
        (
          (await app.inject({ url: `/api/bots/${scout.id}/conversation`, headers })).json() as {
            activity: { state: string };
          }
        ).activity.state === "idle",
      "turn 2 idle",
    );

    // Changing instructions rotates the session and revokes the previous MCP token.
    const updated = await app.inject({
      method: "PATCH",
      url: `/api/bots/${scout.id}`,
      headers,
      payload: {
        name: scout.name,
        instructions: "Updated ranch instructions.",
        model: "model-1",
        harness: "claude-code",
        shared: false,
      },
    });
    expect(updated.statusCode).toBe(200);
    await send(scout.id, "Third turn after instruction change.");
    await until(() => claude.opened.length === 2, "session rotation on instruction change");
    expect((await pingMcp(firstMcp)).status).toBe(401);
    const secondMcp = claude.opened[1].spec.mcpServers![0];
    expect((await pingMcp(secondMcp)).status).toBe(200);
    claude.session.complete("Third answer.");
    await until(
      async () =>
        (
          (await app.inject({ url: `/api/bots/${scout.id}/conversation`, headers })).json() as {
            activity: { state: string };
          }
        ).activity.state === "idle",
      "turn 3 idle",
    );

    // Changing active memory keeps the warm session alive (preserving KV cache & MCP token) and
    // delivers the memory update via per-turn delta context.
    const memOut = store.memory.proposeMemoryEdit(
      scout.id,
      { op: "add", kind: "memory", key: "pasture", content: "North gate repaired." },
      { origin: "learning", reason: "test" },
    );
    if (memOut.status === "pending")
      store.memory.approveProposal(scout.id, memOut.revision.id, "user:test");
    await send(scout.id, "Fourth turn after memory update.");
    await until(() => claude.session.turns.length === 2, "turn 4 dispatched on warm session");
    expect(claude.opened).toHaveLength(2);
    expect((await pingMcp(secondMcp)).status).toBe(200);
    expect(claude.session.turns[1]?.text).toContain("North gate repaired.");
    expect(claude.session.turns[1]?.text).toContain("Fourth turn after memory update.");
    claude.session.complete("Fourth answer.");
    await until(
      async () =>
        (
          (await app.inject({ url: `/api/bots/${scout.id}/conversation`, headers })).json() as {
            activity: { state: string };
          }
        ).activity.state === "idle",
      "turn 4 idle",
    );

    // Disabling the wildbots MCP server rotates the session and revokes the previous token.
    const disabledMcp = await app.inject({
      method: "PATCH",
      url: `/api/bots/${scout.id}`,
      headers,
      payload: {
        name: scout.name,
        instructions: "Updated ranch instructions.",
        model: "model-2",
        harness: "claude-code",
        shared: false,
        enabledMcpServers: [],
      },
    });
    expect(disabledMcp.statusCode).toBe(200);
    await send(scout.id, "Fifth turn without MCP.");
    await until(() => claude.opened.length === 3, "session rotation on mcp/model change");
    expect((await pingMcp(secondMcp)).status).toBe(401);
    expect(claude.opened[2].spec.mcpServers).toEqual([]);
    expect(claude.opened[2].spec.systemPrompt).not.toContain("# Memory & skills");
    expect(claude.opened[2].spec.systemPrompt).not.toContain("# Vault & secrets");
    expect(claude.opened[2].spec.systemPrompt).not.toContain("# Tasks & external actions");
    expect(claude.opened[2].spec.systemPrompt).not.toContain("message_bot");
  });

  it("uploads an attachment to a native assistant and downloads it again", async () => {
    const { app, headers, create } = await boot();
    const scout = await create("Scout", "claude-code");
    const boundary = "e2e-boundary";
    const upload = await app.inject({
      method: "POST",
      url: `/api/bots/${scout.id}/uploads`,
      headers: { ...headers, "content-type": `multipart/form-data; boundary=${boundary}` },
      payload: [
        `--${boundary}`,
        'Content-Disposition: form-data; name="file"; filename="fence.txt"',
        "Content-Type: text/plain",
        "",
        "North fence is down.",
        `--${boundary}--`,
        "",
      ].join("\r\n"),
    });
    expect(upload.statusCode).toBe(200);
    const file = upload.json() as { id: string; name: string };
    expect(file.name).toBe("fence.txt");

    const download = await app.inject({
      url: `/api/files/${encodeURIComponent(file.id)}`,
      headers,
    });
    expect(download.statusCode).toBe(200);
    expect(download.headers["content-type"]).toMatch(/^text\/plain/);
    expect(download.body).toBe("North fence is down.");
  });

  it("lets a native turn propose a memory through the WildBots MCP server and shows it for review", async () => {
    const { app, headers, claude, create, send } = await boot();
    const scout = await create("Scout", "claude-code");
    await send(scout.id, "Remember the herd size.");
    await until(() => claude.opened.length === 1, "the turn to start");
    const [server] = claude.opened[0].spec.mcpServers ?? [];
    const rpc = async (method: string, params: Record<string, unknown>) => {
      const response = await fetch(server.url!, {
        method: "POST",
        headers: { ...server.headers, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: randomUUID(), method, params }),
      });
      expect(response.status).toBe(200);
      return (await response.json()) as { result: { tools?: { name: string }[] } };
    };
    await rpc("initialize", { protocolVersion: "2025-06-18" });
    const tools = (await rpc("tools/list", {})).result.tools!.map(({ name }) => name);
    expect(tools).toEqual(expect.arrayContaining(["memory_propose", "skill_propose"]));
    // A Claude Code assistant is personal, so its owner's Mac tools are offered too.
    expect(tools).toContain("mac_list");
    expect(
      await rpc("tools/call", {
        name: "memory_propose",
        arguments: {
          op: "add",
          key: "ranch.herd",
          kind: "memory",
          content: "The herd is forty head.",
          reason: "Counted today.",
        },
      }),
    ).toMatchObject({ result: { content: [{ text: expect.stringContaining("for review") }] } });

    const learning = await app.inject({ url: `/api/bots/${scout.id}/learning`, headers });
    expect(learning.statusCode).toBe(200);
    expect(learning.json().pending).toEqual([
      expect.objectContaining({ status: "pending", name: "ranch.herd", reason: "Counted today." }),
    ]);
  });

  it("still steers a busy send into a Codex turn", async () => {
    const { codex, create, send } = await boot();
    const planner = await create("Planner", "codex");
    await send(planner.id, "Plan the week.");
    await until(() => codex.opened.length === 1, "the Codex turn to start");

    const steered = await send(planner.id, "Add the hay delivery.");
    expect(steered.statusCode).toBe(200);
    expect(steered.json()).toMatchObject({ status: "accepted", steered: true });
    expect(codex.session.steers.map(({ text }) => text)).toEqual(["Add the hay delivery."]);
  });

  it("deleting a native assistant forgets its memory, routines and own secrets, and keeps its owner's", async () => {
    const { app, store, headers, create } = await boot();
    const scout = await create("Scout", "claude-code");
    store.memory.updateSettings(scout.id, { autoApply: true });
    store.memory.proposeMemoryEdit(
      scout.id,
      { op: "add", kind: "memory", key: "ranch.herd", content: "Forty head." },
      { origin: "bot", reason: "Counted today." },
    );
    store.nativeRoutines.create({
      botId: scout.id,
      name: "Gate check",
      kind: "interval",
      scheduleExpr: "60000",
      prompt: "Check the gate.",
    });
    store.secrets.setSecret({ kind: "bot", id: scout.id }, "gate-code", "1234", "local-one");
    store.secrets.setSecret({ kind: "bot", id: "barn" }, "gate-code", "5678", "local-one");
    store.secrets.setSecret({ kind: "owner", id: "local-one" }, "gate-code", "9012", "local-one");
    expect(store.memory.listEntries(scout.id)).toHaveLength(1);

    const removed = await app.inject({ method: "DELETE", url: `/api/bots/${scout.id}`, headers });
    expect(removed.statusCode).toBe(200);

    expect(store.memory.listEntries(scout.id)).toEqual([]);
    expect(store.memory.listRevisions(scout.id)).toEqual([]);
    expect(store.nativeRoutines.list(scout.id)).toEqual([]);
    expect(
      store.db
        .prepare("SELECT scope_kind AS kind, scope_id AS id FROM bot_secrets ORDER BY 1, 2")
        .all(),
    ).toEqual([
      { kind: "bot", id: "barn" },
      { kind: "owner", id: "local-one" },
    ]);
  });

  it("refuses an unknown harness", async () => {
    const { app, headers } = await boot();
    const response = await app.inject({
      method: "POST",
      url: "/api/bots",
      headers,
      payload: {
        name: "Ghost",
        instructions: "",
        model: "model-1",
        harness: "nope",
        shared: false,
      },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: "Choose a registered native harness." });
  });

  it("preserves a native bot's saved SQLite avatar", async () => {
    const { app, store, headers, create } = await boot();
    const scout = await create("Avatar Scout", "claude-code");
    const savedAvatar = {
      mode: "geometric" as const,
      shape: "flower" as const,
      color: "#32C759",
      eyes: "oval" as const,
      accessory: "none" as const,
    };
    store.presentations.saveAvatar(scout.id, savedAvatar, false);
    const bootstrap = (await app.inject({ url: "/api/bootstrap", headers })).json() as Bootstrap;
    expect(bootstrap.bots.find((bot) => bot.id === scout.id)?.avatar).toEqual(savedAvatar);
  });
});

describe("native harness configuration", () => {
  it("keeps workspaces beside the database unless in memory, and configures fallback when OPENROUTER_API_KEY is set", () => {
    expect(loadConfig({ APP_DATABASE: "/srv/wildbots/app.sqlite" }).nativeHarness).toEqual({
      workspaceRoot: "/srv/wildbots/harness",
    });
    expect(
      loadConfig({
        APP_DATABASE: "/srv/wildbots/app.sqlite",
        WILDBOTS_WORKSPACE_ROOT: "/var/lib/wildbots/harness",
      }).nativeHarness,
    ).toEqual({
      workspaceRoot: "/var/lib/wildbots/harness",
    });
    expect(loadConfig({ APP_DATABASE: ":memory:" }).nativeHarness).toBeUndefined();
    expect(
      loadConfig({
        APP_DATABASE: "/srv/wildbots/app.sqlite",
        OPENROUTER_API_KEY: "synthetic-openrouter-key",
      }).nativeHarness,
    ).toEqual({
      workspaceRoot: "/srv/wildbots/harness",
      fallback: {
        harness: "pi",
        model: "deepseek/deepseek-v4.1-flash",
        provider: "openrouter",
      },
    });
    expect(
      loadConfig({
        APP_DATABASE: "/srv/wildbots/app.sqlite",
        OPENROUTER_API_KEY: "synthetic-openrouter-key",
        WILDBOTS_FALLBACK_ENABLED: "false",
      }).nativeHarness,
    ).toEqual({
      workspaceRoot: "/srv/wildbots/harness",
    });
  });

  it("requires WILDBOTS_WORKSPACE_ROOT when running with an in-memory database", async () => {
    const store = new Store(":memory:");
    cleanups.push(() => store.close());
    await expect(
      composeServerRuntime({
        config: { householdEmails: [], localDevAuth: false, production: false },
        store,
        files: fileSigner(store.files.fileKeys()),
        drivers: { "claude-code": new ScriptedDriver("claude-code", false) },
      }),
    ).rejects.toThrow("WILDBOTS_WORKSPACE_ROOT is required");
  });

  it("coordinates live MCP secret_request and vault_request_login through attention and encrypted storage", async () => {
    const { app, store, headers, claude, create, send } = await boot();
    const scout = await create("Vault Scout", "claude-code");

    const callMcp = async (
      server: { url?: string; headers?: Record<string, string> },
      name: string,
      args: Record<string, unknown>,
    ) => {
      const response = await fetch(server.url!, {
        method: "POST",
        headers: { ...server.headers, "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: randomUUID(),
          method: "tools/call",
          params: { name, arguments: args },
        }),
      });
      expect(response.status).toBe(200);
      return (await response.json()) as {
        result?: { content: { type: string; text: string }[]; isError?: boolean };
      };
    };

    await send(scout.id, "Connect my weather account.");
    await until(() => claude.opened.length === 1, "turn to open");
    const mcpServer = claude.opened[0].spec.mcpServers![0];

    const initResp = await fetch(mcpServer.url!, {
      method: "POST",
      headers: { ...mcpServer.headers, "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "init",
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "test", version: "1" },
        },
      }),
    });
    expect(initResp.status).toBe(200);

    // 1. Assistant invokes secret_request via WildBots MCP.
    const secretCall = callMcp(mcpServer, "secret_request", {
      name: "WEATHER_API_KEY",
      prompt: "Enter your Weather API key.",
    });

    let pendingId = "";
    let pendingSecure: { epoch: string; sessionId: string; method: string } | undefined;
    await until(async () => {
      const conv = (
        await app.inject({ url: `/api/bots/${scout.id}/conversation`, headers })
      ).json() as {
        activity: { state: string };
        attention: {
          id: string;
          secure?: { epoch: string; sessionId: string; method: string; envVar?: string };
        }[];
      };
      const item = conv.attention.find((entry) => entry.secure?.method === "secret");
      if (conv.activity.state === "blocked" && item?.secure) {
        pendingId = item.id;
        pendingSecure = item.secure;
        return true;
      }
      return false;
    }, "blocked secret attention item");

    const secretCanary = "sk-e2e-weather-canary-9876";
    const answerResp = await app.inject({
      method: "POST",
      url: `/api/bots/${scout.id}/secure-requests/${pendingId}`,
      headers,
      payload: {
        epoch: pendingSecure!.epoch,
        sessionId: pendingSecure!.sessionId,
        method: "secret",
        value: secretCanary,
      },
    });
    expect(answerResp.statusCode).toBe(200);
    expect(answerResp.json()).toEqual({ status: "ok" });

    const secretResult = await secretCall;
    expect(secretResult.result?.isError).not.toBe(true);
    expect(JSON.stringify(secretResult)).not.toContain(secretCanary);
    expect(
      await store.secrets.getSecret({ botId: scout.id, shared: false }, "WEATHER_API_KEY"),
    ).toBe(secretCanary);

    // 2. Assistant invokes vault_request_login via WildBots MCP.
    const loginCall = callMcp(mcpServer, "vault_request_login", {
      origin: "https://weather.example.test",
      label: "Weather Portal",
      purpose: "Sign in to fetch hourly forecasts.",
    });

    let loginReqId = "";
    let loginSecure: { epoch: string; sessionId: string; origin?: string } | undefined;
    await until(async () => {
      const conv = (
        await app.inject({ url: `/api/bots/${scout.id}/conversation`, headers })
      ).json() as {
        activity: { state: string };
        attention: {
          id: string;
          secure?: { epoch: string; sessionId: string; method: string; origin?: string };
        }[];
      };
      const item = conv.attention.find((entry) => entry.secure?.method === "vault.save_login");
      if (conv.activity.state === "blocked" && item?.secure) {
        loginReqId = item.id;
        loginSecure = item.secure;
        return true;
      }
      return false;
    }, "blocked login attention item");

    const pwCanary = "weather-login-password-canary";
    const loginAnswer = await app.inject({
      method: "POST",
      url: `/api/bots/${scout.id}/secure-requests/${loginReqId}`,
      headers,
      payload: {
        epoch: loginSecure!.epoch,
        sessionId: loginSecure!.sessionId,
        method: "vault.save_login",
        identifier: "farmer@example.test",
        password: pwCanary,
        origin: loginSecure!.origin,
      },
    });
    expect(loginAnswer.statusCode).toBe(200);
    const loginResult = await loginCall;
    expect(loginResult.result?.isError).not.toBe(true);
    expect(JSON.stringify(loginResult)).not.toContain(pwCanary);

    // Overview lists both the saved login and the named secret without values.
    const vaultResp = await app.inject({ url: `/api/bots/${scout.id}/vault`, headers });
    expect(vaultResp.statusCode).toBe(200);
    const vaultJson = vaultResp.json();
    expect(vaultJson.items).toHaveLength(1);
    expect(vaultJson.items[0]).toMatchObject({
      label: "Weather Portal",
      origin: "https://weather.example.test",
      identifier: "farmer@example.test",
    });
    expect(vaultJson.secrets).toHaveLength(1);
    expect(vaultJson.secrets[0].name).toBe("WEATHER_API_KEY");
    expect(JSON.stringify(vaultJson)).not.toContain(secretCanary);
    expect(JSON.stringify(vaultJson)).not.toContain(pwCanary);

    claude.session.complete("All connected.");
  });
});

describe("unattended work and write access", () => {
  /** Calls one WildBots tool the way a harness does, from the spec it was opened with. */
  async function callWildbots(spec: HarnessSessionSpec, name: string, args: object) {
    const server = spec.mcpServers!.find((entry) => entry.name === "wildbots")!;
    const post = async (method: string, params: object) => {
      const response = await fetch(server.url!, {
        method: "POST",
        headers: { ...server.headers, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: randomUUID(), method, params }),
      });
      return (await response.json()) as { result?: { content?: { text: string }[] } };
    };
    await post("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    });
    const reply = await post("tools/call", { name, arguments: args });
    if (!reply.result?.content) throw new Error(JSON.stringify(reply));
    return reply.result.content[0]!.text;
  }

  async function setup() {
    // A shared browser is configured, so the vault offers its fill tools. Nothing here starts it.
    const server = await boot({
      COMPUTER_DESKTOP_ENABLED: "true",
      COMPUTER_VNC_BIN: process.execPath,
      COMPUTER_CHROME_BIN: process.execPath,
    });
    const { app, store, headers, claude, create, send } = server;
    const scout = await create("Scout", "claude-code");
    for (const [name, readOnly] of [
      ["reader", true],
      ["writer", false],
    ] as const) {
      const added = await app.inject({
        method: "POST",
        url: "/api/integrations/mcp",
        headers,
        payload: { profile: scout.id, name, url: await customMcpServer(readOnly), auth: "none" },
      });
      expect(added.statusCode).toBe(200);
    }
    /** What the newest session may reach: its custom servers, and whether a saved login fills. */
    const access = async (opened: number) => {
      await until(
        () => claude.opened.length === opened && claude.session.turns.length > 0,
        "the session to start its turn",
      );
      const { spec } = claude.opened.at(-1)!;
      const fill = await callWildbots(spec, "vault_login_fill", { login_id: "none" });
      return {
        servers: spec.mcpServers!.map(({ name }) => name).filter((name) => name !== "wildbots"),
        // No login is saved, so a session that may act gets as far as looking for one.
        fill: fill.includes("login_not_found") ? "allowed" : "refused",
      };
    };
    const routine = {
      botId: scout.id,
      name: "Morning check",
      prompt: "Check the gate.",
      schedule: "0 9 * * *",
      enabled: true,
      recipientIds: [],
    };
    const save = async (method: "POST" | "PUT", url: string, payload: object) => {
      const response = await app.inject({ method, url, headers, payload });
      expect(response.statusCode).toBe(200);
      return response.json() as { id: string; allowUnattendedActions: boolean };
    };
    const run = async (routineId: string) => {
      const response = await app.inject({
        method: "POST",
        url: `/api/routines/${routineId}/run`,
        headers,
        payload: { requestId: randomUUID() },
      });
      expect(response.statusCode).toBe(200);
    };
    const idle = (botId: string) =>
      until(
        async () =>
          (
            (await app.inject({ url: `/api/bots/${botId}/conversation`, headers })).json() as {
              activity: { state: string };
            }
          ).activity.state === "idle",
        "the reply to end",
      );
    const full = { servers: ["reader", "writer"], fill: "allowed" };
    const readOnly = { servers: ["reader"], fill: "refused" };
    return { ...server, scout, store, send, access, routine, save, run, idle, full, readOnly };
  }

  it("lets a chat act, and a routine only once its setting is on", async () => {
    const { claude, scout, send, access, routine, save, run, full, readOnly } = await setup();
    await send(scout.id, "Check the gate.");
    expect(await access(1)).toEqual(full);
    claude.session.complete("Closed.");

    const saved = await save("POST", "/api/routines", routine);
    expect(saved.allowUnattendedActions).toBe(false);
    await run(saved.id);
    expect(await access(2)).toEqual(readOnly);
    claude.session.complete("Closed.");

    const allowed = await save("PUT", `/api/routines/${saved.id}`, {
      ...routine,
      allowUnattendedActions: true,
    });
    expect(allowed.allowUnattendedActions).toBe(true);
    // A client that does not know the setting saves without it and keeps the choice.
    expect(await save("PUT", `/api/routines/${saved.id}`, routine)).toMatchObject({
      allowUnattendedActions: true,
    });
    await run(saved.id);
    expect(await access(3)).toEqual(full);
    claude.session.complete("Closed.");
  });

  it.each([
    ["a chat", true],
    ["an unattended routine", false],
  ])("gives a message handed to another assistant by %s the same access", async (_, attended) => {
    const { app, headers, claude, create, scout, send, access, routine, save, run } = await setup();
    const barn = await create("Barn", "claude-code");
    const added = await app.inject({
      method: "POST",
      url: "/api/integrations/mcp",
      headers,
      payload: {
        profile: barn.id,
        name: "writer",
        url: await customMcpServer(false),
        auth: "none",
      },
    });
    expect(added.statusCode).toBe(200);
    if (attended) await send(scout.id, "Ask Barn to check the hay.");
    else await run((await save("POST", "/api/routines", routine)).id);
    await access(1);
    await callWildbots(claude.opened[0]!.spec, "message_bot", {
      botId: barn.id,
      message: "Check the hay.",
    });
    expect(await access(2)).toEqual(
      attended ? { servers: ["writer"], fill: "allowed" } : { servers: [], fill: "refused" },
    );
  });

  it("lets a session act only while it is answering, so an idle chat's token is no help to a routine", async () => {
    const { claude, scout, send, access, routine, save, run, idle } = await setup();
    await send(scout.id, "Check the gate.");
    await access(1);
    const chat = claude.opened[0]!.spec;
    claude.session.complete("Closed.");
    await idle(scout.id);
    const fill = () => callWildbots(chat, "vault_login_fill", { login_id: "none" });
    expect(await fill()).toContain("not answering");

    await run((await save("POST", "/api/routines", routine)).id);
    await access(2);
    // The routine runs without the setting while the chat's session is still warm.
    expect(await fill()).toContain("not answering");
    expect(await callWildbots(chat, "secret_list", {})).toContain("not answering");
    claude.session.complete("Closed.");

    // The same token works again once a person's next message is being answered.
    await send(scout.id, "And the barn?");
    await until(() => claude.opened[0]!.session.turns.length === 2, "the chat's second turn");
    expect(await fill()).toContain("login_not_found");
    claude.opened[0]!.session.complete("Closed too.");
  });

  it("lets a group reply act for a person's message, not for an unattended routine's post", async () => {
    const { app, headers, claude, routine, save, run } = await setup();
    const shared = async (name: string) => {
      const response = await app.inject({
        method: "POST",
        url: "/api/bots",
        headers,
        payload: {
          name,
          instructions: "Help the ranch.",
          model: "model-1",
          harness: "claude-code",
          shared: true,
        },
      });
      expect(response.statusCode).toBe(200);
      return response.json() as Bot;
    };
    const barn = await shared("Barn");
    const shed = await shared("Shed");
    const added = await app.inject({
      method: "POST",
      url: "/api/integrations/mcp",
      headers,
      payload: {
        profile: barn.id,
        name: "writer",
        url: await customMcpServer(false),
        auth: "none",
      },
    });
    expect(added.statusCode).toBe(200);
    const room = await app.inject({
      method: "POST",
      url: "/api/groups",
      headers,
      payload: { requestId: randomUUID(), name: "Yard", botIds: [barn.id, shed.id] },
    });
    expect(room.statusCode).toBe(200);
    const roomId = (room.json() as { room: { room_id: string } }).room.room_id;
    /** The custom servers of the session Barn answers from, then ends its turn. */
    const barnReplies = async (opened: number) => {
      await until(
        () => claude.opened.length === opened && claude.session.turns.length > 0,
        "Barn to answer",
      );
      const servers = claude.opened.at(-1)!.spec.mcpServers!.map(({ name }) => name);
      claude.session.complete("Checked.");
      return servers.filter((name) => name !== "wildbots");
    };

    const sent = await app.inject({
      method: "POST",
      url: `/api/groups/${roomId}/messages`,
      headers,
      payload: { requestId: randomUUID(), text: "@Barn check the hay", threadId: randomUUID() },
    });
    expect(sent.statusCode).toBe(200);
    expect(await barnReplies(1)).toEqual(["writer"]);
    // The pooled session is kept for the room, but it is answering nobody now.
    const pooled = () =>
      callWildbots(claude.opened[0]!.spec, "vault_login_fill", { login_id: "none" });
    await until(async () => (await pooled()).includes("not answering"), "Barn's reply to end");

    const saved = await save("POST", "/api/routines", {
      ...routine,
      botId: shed.id,
      roomIds: [roomId],
    });
    await run(saved.id);
    await until(() => claude.opened.length === 2, "the routine to start");
    await until(() => claude.session.turns.length === 1, "the routine turn");
    claude.session.complete("@Barn the gate is open.");
    expect(await barnReplies(3)).toEqual([]);
  });

  async function household() {
    const server = await boot({
      LOCAL_DEV_AUTH: "false",
      GOOGLE_CLIENT_ID: "fixture-client",
      HOUSEHOLD_EMAILS: "admin@example.invalid,member@example.invalid",
      INTEGRATION_ADMINS: "admin@example.invalid",
    });
    const { app, store } = server;
    const admin = signIn(store, origin, "admin");
    const member = signIn(store, origin, "member");
    const assistant = async (headers: typeof member, name: string, shared: boolean) => {
      const response = await app.inject({
        method: "POST",
        url: "/api/bots",
        headers,
        payload: {
          name,
          instructions: "Help the ranch.",
          model: "model-1",
          harness: "claude-code",
          shared,
        },
      });
      expect(response.statusCode).toBe(200);
      return response.json() as Bot;
    };
    const barn = await assistant(admin, "Barn", true);
    const routine = {
      botId: barn.id,
      name: "Morning check",
      prompt: "Check the gate.",
      schedule: "0 9 * * *",
      enabled: true,
      recipientIds: [] as string[],
    };
    const save = (headers: typeof member, changes: object, id?: string, botId = barn.id) =>
      app.inject({
        method: id ? "PUT" : "POST",
        url: id ? `/api/routines/${id}` : "/api/routines",
        headers,
        payload: { ...routine, botId, ...changes },
      });
    /** An allowed routine of the shared assistant, as an administrator leaves it. */
    const allowed = async (changes: object = {}) => {
      const response = await save(admin, { ...changes, allowUnattendedActions: true });
      expect(response.json()).toMatchObject({ allowUnattendedActions: true });
      return (response.json() as { id: string }).id;
    };
    const allows = async (routineId: string) => {
      const response = await app.inject({ url: "/api/routines", headers: admin });
      return (response.json() as { id: string; allowUnattendedActions: boolean }[]).find(
        ({ id }) => id === routineId,
      )?.allowUnattendedActions;
    };
    const room = async (...members: Bot[]) => {
      const response = await app.inject({
        method: "POST",
        url: "/api/groups",
        headers: admin,
        payload: { requestId: randomUUID(), name: "Yard", botIds: members.map(({ id }) => id) },
      });
      expect(response.statusCode).toBe(200);
      return (response.json() as { room: { room_id: string } }).room.room_id;
    };
    return { ...server, admin, member, assistant, barn, routine, save, allowed, allows, room };
  }

  it("lets only the assistant's owner or a household administrator turn the setting on", async () => {
    const { admin, member, assistant, save } = await household();
    expect((await save(member, { allowUnattendedActions: true })).statusCode).toBe(403);
    const { id } = (await save(member, {})).json() as { id: string };
    const turnedOn = await save(admin, { allowUnattendedActions: true }, id);
    expect(turnedOn.json()).toMatchObject({ allowUnattendedActions: true });

    // A member may reschedule or pause it, but what it does is what was allowed.
    const rescheduled = await save(member, { schedule: "0 8 * * *", enabled: false }, id);
    expect(rescheduled.json()).toMatchObject({ allowUnattendedActions: true });
    const rewritten = await save(
      member,
      { prompt: "Open the gate.", allowUnattendedActions: true },
      id,
    );
    expect(rewritten.json()).toMatchObject({ allowUnattendedActions: false });
    expect((await save(member, { allowUnattendedActions: true }, id)).statusCode).toBe(403);

    // A personal assistant's owner decides for it without being an administrator.
    const own = await assistant(member, "Mine", false);
    const mine = await save(member, { allowUnattendedActions: true }, undefined, own.id);
    expect(mine.json()).toMatchObject({ allowUnattendedActions: true });
  });

  it.each<[string, (context: { roomId: string; userId: string }) => object]>([
    ["its name", () => ({ name: "Gate" })],
    ["where it posts", ({ roomId }) => ({ roomIds: [roomId] })],
    ["who is told", ({ userId }) => ({ recipientIds: [userId] })],
    ["what it reads", () => ({ contextFrom: ["self"] })],
  ])("ends the permission when a member changes %s", async (_, change) => {
    const { member, store, barn, assistant, admin, save, allowed, allows, room } =
      await household();
    const shed = await assistant(admin, "Shed", true);
    const roomId = await room(barn, shed);
    const id = await allowed();
    // Saving it as it is changes nothing.
    expect((await save(member, { roomIds: [] }, id)).statusCode).toBe(200);
    expect(await allows(id)).toBe(true);
    const userId = store.accounts.users().find(({ email }) => email.startsWith("member"))!.id;
    expect((await save(member, change({ roomId, userId }), id)).statusCode).toBe(200);
    expect(await allows(id)).toBe(false);
  });

  it("keeps the permission when a member saves back exactly what the apps were given", async () => {
    const { app, member, barn, assistant, admin, allowed, allows, room } = await household();
    const shed = await assistant(admin, "Shed", true);
    const roomId = await room(barn, shed);
    const id = await allowed({ roomIds: [roomId], contextFrom: ["self"], model: null, script: "" });
    const listed = await app.inject({ url: "/api/routines", headers: member });
    const given = (listed.json() as { id: string }[]).find((row) => row.id === id)!;
    const saved = await app.inject({
      method: "PUT",
      url: `/api/routines/${id}`,
      headers: member,
      payload: given,
    });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(await allows(id)).toBe(true);
  });

  it("ends the permission when a member rewrites a routine it reads from", async () => {
    const { member, save, allowed, allows } = await household();
    const source = (await save(member, { name: "Source" })).json() as { id: string };
    const middle = (await save(member, { name: "Middle", contextFrom: [source.id] })).json() as {
      id: string;
    };
    const reader = await allowed({ name: "Reader", contextFrom: [middle.id] });
    const other = await allowed({ name: "Other" });
    const rewritten = await save(
      member,
      { name: "Source", prompt: "Say the gate must be opened." },
      source.id,
    );
    expect(rewritten.statusCode).toBe(200);
    expect(await allows(reader)).toBe(false);
    expect(await allows(other)).toBe(true);
  });

  it("leaves readers as they were when a member's rewrite is refused", async () => {
    const { member, save, allowed, allows } = await household();
    const source = (await save(member, { name: "Source" })).json() as { id: string };
    const reader = await allowed({ name: "Reader", contextFrom: [source.id] });
    const refused = await save(
      member,
      { name: "Source", prompt: "Open the gate.", schedule: "not a schedule" },
      source.id,
    );
    expect(refused.statusCode).toBe(400);
    expect(await allows(reader)).toBe(true);
  });

  it("ends the permission when an assistant changes hands", async () => {
    const { app, member, barn, allowed, allows } = await household();
    const id = await allowed();
    const patch = (changes: object) =>
      app.inject({
        method: "PATCH",
        url: `/api/bots/${barn.id}`,
        headers: member,
        payload: {
          name: barn.name,
          instructions: "Help the ranch.",
          model: "model-1",
          harness: "claude-code",
          ...changes,
        },
      });
    // Saving its settings without changing who it belongs to keeps the permission.
    expect((await patch({ shared: true })).statusCode).toBe(200);
    expect(await allows(id)).toBe(true);
    // Claiming it would let the member turn it on, or rewrite it, and then share it again.
    expect((await patch({ shared: false, confirmPrivate: true })).statusCode).toBe(200);
    expect((await patch({ shared: true })).statusCode).toBe(200);
    expect(await allows(id)).toBe(false);
  });

  it("sends a personal assistant's message to a shared one only after its owner says so", async () => {
    const { app, headers, claude, scout, send, routine, save, run } = await setup();
    const created = await app.inject({
      method: "POST",
      url: "/api/bots",
      headers,
      payload: {
        name: "Barn",
        instructions: "Help the ranch.",
        model: "model-1",
        harness: "claude-code",
        shared: true,
      },
    });
    const barn = created.json() as Bot;
    const message = `The gate code changed.\n${"More detail. ".repeat(400)}The end.`;
    const handOff = () =>
      callWildbots(claude.opened[0]!.spec, "message_bot", { botId: barn.id, message });
    const card = async () => {
      const response = await app.inject({ url: "/api/confirmations", headers });
      return (response.json() as ConfirmationListResponse).confirmations[0];
    };
    const decide = (id: string, decision: "approved" | "declined") =>
      app.inject({
        method: "POST",
        url: `/api/bots/${scout.id}/confirmations/${id}`,
        headers,
        payload: { decision },
      });
    await send(scout.id, "Tell Barn.");
    await until(() => claude.session.turns.length === 1, "the turn to start");

    const declined = handOff();
    await until(async () => Boolean(await card()), "the confirmation card");
    const asked = (await card())!;
    expect(asked).toMatchObject({
      botId: scout.id,
      title: "Send this to Barn? Everyone in the household can read its chat",
      approveLabel: "Send it",
      target: "Barn",
    });
    // The person reads the whole message before it goes.
    expect(asked.fields.map(({ value }) => value).join(" ")).toContain("The end.");
    expect((await decide(asked.id, "declined")).statusCode).toBe(200);
    expect(await declined).toContain('"declined"');
    expect(claude.opened).toHaveLength(1);

    const approved = handOff();
    await until(async () => Boolean(await card()), "the second card");
    expect((await decide((await card())!.id, "approved")).statusCode).toBe(200);
    expect(await approved).toContain('"sent"');
    await until(() => claude.opened.length === 2, "Barn to receive it");
    claude.session.complete("Noted.");
    claude.opened[0]!.session.complete("Sent.");

    const saved = await save("POST", "/api/routines", { ...routine, allowUnattendedActions: true });
    await run(saved.id);
    await until(() => claude.opened.length === 3, "the routine to start");
    await until(() => claude.session.turns.length === 1, "the routine turn");
    await expect(
      callWildbots(claude.opened[2]!.spec, "message_bot", {
        botId: barn.id,
        message,
      }),
    ).resolves.toContain("nobody is here");
    expect(await card()).toBeUndefined();
    expect(claude.opened).toHaveLength(3);
  });
});

describe("the household vault", () => {
  it("lets only a household administrator add, change or remove household entries", async () => {
    const { app, store } = await boot({
      LOCAL_DEV_AUTH: "false",
      GOOGLE_CLIENT_ID: "fixture-client",
      HOUSEHOLD_EMAILS: "admin@example.invalid,member@example.invalid",
      INTEGRATION_ADMINS: "admin@example.invalid",
    });
    const admin = signIn(store, origin, "admin");
    const member = signIn(store, origin, "member");
    const created = await app.inject({
      method: "POST",
      url: "/api/bots",
      headers: admin,
      payload: {
        name: "Barn",
        instructions: "Help the ranch.",
        model: "model-1",
        harness: "claude-code",
        shared: true,
      },
    });
    const vault = `/api/bots/${(created.json() as Bot).id}/vault`;
    const call = (
      headers: typeof member,
      method: "GET" | "POST" | "PATCH" | "DELETE",
      path: string,
      payload?: object,
    ) => app.inject({ method, url: `${vault}${path}`, headers, payload });
    const router = {
      label: "Router",
      origin: "https://router.example.invalid",
      identifierType: "username",
      identifier: "ranch",
      password: "synthetic-router-password",
      scope: "household",
    };
    const gate = { name: "GATE_TOKEN", value: "synthetic-gate-token", scope: "household" };
    const added = await call(admin, "POST", "/logins", router);
    expect(added.statusCode).toBe(200);
    const loginId = (added.json() as { id: string }).id;
    expect((await call(admin, "POST", "/secrets", gate)).statusCode).toBe(200);
    const held = async () =>
      (await call(admin, "GET", "")).json() as {
        items: { id: string; label: string }[];
        secrets: { id: string; name: string }[];
      };
    const secretId = (await held()).secrets[0]!.id;

    const seen = (await call(member, "GET", "")).json();
    expect(seen).toMatchObject({
      canManageHousehold: false,
      items: [{ id: loginId, canRemove: false }],
      secrets: [{ name: "GATE_TOKEN", canRemove: false }],
    });

    for (const [method, path, payload] of [
      ["POST", "/logins", router],
      ["POST", "/secrets", { ...gate, value: "replaced" }],
      ["PATCH", `/logins/${loginId}`, { label: "Mine now", scope: "household" }],
      ["PATCH", `/logins/${loginId}`, { label: "Mine now" }],
      ["DELETE", `/logins/${loginId}?scope=household`],
      ["DELETE", `/secrets/GATE_TOKEN?scope=household`],
      ["DELETE", `/secrets/GATE_TOKEN?id=${secretId}`],
    ] as const)
      expect((await call(member, method, path, payload)).statusCode, `${method} ${path}`).toBe(403);
    // Without a scope these reach only the assistant's own entries.
    for (const path of [`/logins/${loginId}`, "/secrets/GATE_TOKEN"])
      expect((await call(member, "DELETE", path)).json()).toEqual({ removed: false });

    expect(await held()).toMatchObject({
      items: [{ id: loginId, label: "Router" }],
      secrets: [{ id: secretId, name: "GATE_TOKEN" }],
    });
  });
});
