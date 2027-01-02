#!/usr/bin/env node
/**
 * Scripted OpenCode v2 ACP (`opencode acp`) mock for driver & contract tests.
 *
 * Speaks strict JSON-RPC 2.0 NDJSON over stdio matching `anomalyco/opencode` v2.7.0 ACP.
 */
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const logPath = process.env.OPENCODE_MOCK_LOG;
const contractDir = process.env.HARNESS_CONTRACT_DIR;

const DEFAULT_MODELS = [
  { value: "openrouter/deepseek/deepseek-v4.1-flash", name: "OpenRouter / DeepSeek V4.1 Flash" },
  { value: "openrouter/anthropic/claude-sonnet-4.5", name: "OpenRouter / Claude Sonnet 4.5" },
  { value: "openrouter/openrouter/auto", name: "OpenRouter / Auto Router" },
  { value: "anthropic/claude-sonnet-4-5", name: "Anthropic / Claude Sonnet 4.5" },
];

function log(entry) {
  if (!logPath) return;
  appendFileSync(logPath, `${JSON.stringify(entry)}\n`, "utf8");
}

function readStagedConfig() {
  const dir = process.env.OPENCODE_CONFIG_DIR;
  if (!dir) return null;
  const file = path.join(dir, "opencode.json");
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function registerContractPid() {
  if (!contractDir) return;
  const pidFile = path.join(contractDir, `${process.pid}.pid`);
  writeFileSync(pidFile, `${process.pid}\n`, "utf8");
  const cleanup = () => {
    try {
      rmSync(pidFile, { force: true });
    } catch {
      // Ignore cleanup races on abrupt exit.
    }
  };
  process.on("exit", cleanup);
  process.on("SIGTERM", () => {
    cleanup();
    process.exit(0);
  });
  process.on("SIGINT", () => {
    cleanup();
    process.exit(0);
  });
}

function buildConfigOptions(state) {
  const modelsMode = process.env.OPENCODE_MOCK_MODELS ?? "default";
  if (modelsMode === "missing-option") return [];
  const options =
    modelsMode === "empty"
      ? []
      : modelsMode === "non-openrouter"
        ? [{ value: "anthropic/claude-sonnet-4-5", name: "Anthropic / Claude Sonnet 4.5" }]
        : DEFAULT_MODELS;
  const effortOptions =
    state.currentModel === "openrouter/anthropic/claude-sonnet-4.5" ||
    state.currentModel === "openrouter/deepseek/deepseek-v4.1-flash"
      ? [
          { value: "default", name: "Default" },
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
          { value: "xhigh", name: "Xhigh" },
        ]
      : [];
  return [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: state.currentModel,
      options,
    },
    ...(effortOptions.length > 0
      ? [
          {
            id: "effort",
            name: "Effort",
            category: "thought_level",
            type: "select",
            currentValue: state.currentEffort,
            options: effortOptions,
          },
        ]
      : []),
    {
      id: "mode",
      name: "Session Mode",
      category: "mode",
      type: "select",
      currentValue: "build",
      options: [{ value: "build", name: "Build" }],
    },
  ];
}

function createTransport() {
  let nextClientReqId = 1000;
  const pendingClientRequests = new Map();
  const send = (msg) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
  const respond = (id, result) => send({ id, result });
  const fail = (id, code, message) => send({ id, error: { code, message } });
  const notify = (method, params) => send({ method, params });
  const sessionUpdate = (sessionId, update) => notify("session/update", { sessionId, update });
  const requestClient = (method, params) => {
    const id = nextClientReqId++;
    return new Promise((resolve, reject) => {
      pendingClientRequests.set(id, { resolve, reject });
      send({ id, method, params });
    });
  };
  const resolveClientResponse = (msg) => {
    const waiter = pendingClientRequests.get(msg.id);
    if (!waiter) return;
    pendingClientRequests.delete(msg.id);
    if (msg.error) waiter.reject(new Error(msg.error.message || "client rejected"));
    else waiter.resolve(msg.result);
  };
  return { respond, fail, sessionUpdate, requestClient, resolveClientResponse };
}

async function runPromptScenario(text, sessionId, state, io, turnState) {
  if (text === "refuse") return { stopReason: "refusal" };
  if (text === "contract text" || text === "stream utf8") {
    const chunks = text === "contract text" ? ["contract ", "reply"] : ["Héllo 🤠 ", "wörld!"];
    io.sessionUpdate(sessionId, {
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "Thinking carefully..." },
    });
    for (const chunk of chunks) {
      io.sessionUpdate(sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: chunk },
      });
    }
    state.runningCostUsd += 0.0125;
    io.sessionUpdate(sessionId, {
      sessionUpdate: "usage_update",
      used: 420,
      size: 200_000,
      cost: { amount: state.runningCostUsd, currency: "USD" },
    });
    return {
      stopReason: "end_turn",
      usage: {
        inputTokens: 100,
        cachedWriteTokens: 25,
        cachedReadTokens: 40,
        outputTokens: 30,
        thoughtTokens: 12,
        totalTokens: 207,
      },
    };
  }
  if (text === "contract tool") {
    io.sessionUpdate(sessionId, {
      sessionUpdate: "tool_call",
      toolCallId: "call-1",
      name: "contract_tool",
      title: "contract_tool",
      kind: "other",
      status: "pending",
      rawInput: { arg: "value" },
    });
    io.sessionUpdate(sessionId, {
      sessionUpdate: "tool_call_update",
      toolCallId: "call-1",
      status: "in_progress",
    });
    io.sessionUpdate(sessionId, {
      sessionUpdate: "tool_call_update",
      toolCallId: "call-1",
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: "tool ok" } }],
      rawOutput: { metadata: { ok: true } },
    });
    io.sessionUpdate(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "contract reply" },
    });
    return { stopReason: "end_turn" };
  }
  if (text === "tool fail") {
    io.sessionUpdate(sessionId, {
      sessionUpdate: "tool_call",
      toolCallId: "call-fail",
      name: "shell",
      title: "false",
      kind: "execute",
      status: "pending",
      rawInput: { command: "false" },
    });
    io.sessionUpdate(sessionId, {
      sessionUpdate: "tool_call_update",
      toolCallId: "call-fail",
      status: "failed",
      rawOutput: { error: "Permission denied: shell", exitCode: 1 },
    });
    return { stopReason: "end_turn" };
  }
  if (text === "contract question") {
    const res = await io.requestClient("elicitation/create", {
      mode: "form",
      sessionId,
      message: "Proceed with the contract check?",
      requestedSchema: {
        type: "object",
        properties: {
          "contract-choice": {
            type: "string",
            title: "Proceed with the contract check?",
            oneOf: [
              { const: "yes", title: "yes" },
              { const: "no", title: "no" },
            ],
          },
        },
        required: ["contract-choice"],
      },
    });
    log({ kind: "elicitation_response", response: res });
    const chosen = res?.action === "accept" ? res?.content?.["contract-choice"] : "cancelled";
    io.sessionUpdate(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: `Answered: ${chosen}` },
    });
    return { stopReason: "end_turn" };
  }
  if (text === "ask custom form") {
    const res = await io.requestClient("elicitation/create", {
      mode: "form",
      sessionId,
      message: "Pick destinations",
      requestedSchema: {
        type: "object",
        properties: {
          region: {
            type: "string",
            title: "Region",
            description: "Choose a region",
            oneOf: [
              { const: "us-east", title: "US East" },
              { const: "eu-west", title: "EU West" },
            ],
          },
          region_custom: { type: "string", title: "Region (other)" },
          tags: {
            type: "array",
            title: "Tags",
            items: {
              anyOf: [
                { const: "fast", title: "Fast" },
                { const: "cheap", title: "Cheap" },
              ],
            },
          },
          tags_custom: { type: "string", title: "Tags (other)" },
        },
      },
    });
    log({ kind: "elicitation_response", response: res });
    io.sessionUpdate(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: JSON.stringify(res) },
    });
    return { stopReason: "end_turn" };
  }
  if (text === "ask permission") {
    const res = await io.requestClient("session/request_permission", {
      sessionId,
      toolCall: {
        toolCallId: "perm-shell-1",
        name: "shell",
        title: "rm -rf /tmp/test",
        kind: "execute",
        rawInput: { command: "rm -rf /tmp/test" },
      },
      options: [
        { optionId: "once", kind: "allow_once", name: "Allow once" },
        { optionId: "always", kind: "allow_always", name: "Always allow" },
        { optionId: "reject", kind: "reject_once", name: "Reject" },
      ],
    });
    log({ kind: "permission_response", response: res });
    const selected = res?.outcome?.outcome === "selected" ? res.outcome.optionId : "cancelled";
    io.sessionUpdate(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: `Permission=${selected}` },
    });
    return { stopReason: "end_turn" };
  }
  if (text === "compact") {
    io.sessionUpdate(sessionId, {
      sessionUpdate: "compaction_update",
      compactionId: "cmp-1",
      status: "in_progress",
    });
    io.sessionUpdate(sessionId, {
      sessionUpdate: "compaction_update",
      compactionId: "cmp-1",
      status: "completed",
      summary: [{ type: "text", text: "Compacted." }],
    });
    io.sessionUpdate(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "after compaction" },
    });
    return { stopReason: "end_turn" };
  }
  if (text === "legacy compact") {
    io.sessionUpdate(sessionId, {
      sessionUpdate: "session_info_update",
      _meta: {
        "opencode/compaction": { status: "completed", messageId: "cmp-legacy", reason: "auto" },
      },
    });
    io.sessionUpdate(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "after legacy compaction" },
    });
    return { stopReason: "end_turn" };
  }
  if (text === "contract hang" || text === "hang ignore cancel") {
    io.sessionUpdate(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "working..." },
    });
    await new Promise((resolve) => {
      turnState.onCancel = () => {
        if (text !== "hang ignore cancel") resolve();
      };
    });
    return { stopReason: "cancelled" };
  }
  io.sessionUpdate(sessionId, {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: `echo:${text}` },
  });
  return { stopReason: "end_turn" };
}

async function handlePrompt(id, params, state, io) {
  const sessionId = params.sessionId;
  const blocks = Array.isArray(params.prompt) ? params.prompt : [];
  const text = blocks
    .filter((b) => b && b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n");
  log({
    kind: "prompt",
    sessionId,
    prompt: blocks,
    currentModel: state.currentModel,
    currentEffort: state.currentEffort,
  });
  if (text === "fail auth") {
    io.fail(id, -32000, "HTTP 401 unauthorized: invalid API key");
    return;
  }
  if (text === "fail rate limit") {
    io.fail(id, -32603, "429 Too Many Requests: rate limit exceeded");
    return;
  }
  const turnState = { cancelled: false, onCancel: null };
  state.activeTurns.set(sessionId, turnState);
  try {
    const result = await runPromptScenario(text, sessionId, state, io, turnState);
    if (state.activeTurns.get(sessionId) === turnState) state.activeTurns.delete(sessionId);
    io.respond(id, result);
  } catch (error) {
    if (state.activeTurns.get(sessionId) === turnState) state.activeTurns.delete(sessionId);
    io.fail(id, -32603, error instanceof Error ? error.message : String(error));
  }
}

function handleMessage(msg, state, io) {
  if (typeof msg.id === "number" && msg.method === undefined) {
    io.resolveClientResponse(msg);
    return;
  }
  switch (msg.method) {
    case "initialize":
      log({ kind: "initialize", params: msg.params });
      io.respond(msg.id, {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          mcpCapabilities: { http: true, sse: false },
          promptCapabilities: { embeddedContext: true, image: true },
          sessionCapabilities: process.env.OPENCODE_LOAD_ONLY ? {} : { close: {}, resume: {} },
        },
        agentInfo: { name: "OpenCode", version: process.env.OPENCODE_MOCK_VERSION_MODE === "v1" ? "1.4.2" : process.env.OPENCODE_MOCK_VERSION_MODE === "early" ? "2.0.17" : "2.7.0" },
      });
      return;
    case "session/new":
      log({ kind: "session/new", params: msg.params });
      if (process.env.OPENCODE_MOCK_MODELS === "fail") {
        io.fail(msg.id, -32603, "Internal error: No models are available");
        return;
      }
      io.respond(msg.id, {
        sessionId: `ses_mock_${++state.sessionCounter}`,
        configOptions: buildConfigOptions(state),
        modes: { currentModeId: "build", availableModes: [{ id: "build", name: "Build" }] },
      });
      return;
    case "session/resume":
      log({ kind: "session/resume", params: msg.params });
      if (process.env.OPENCODE_MOCK_NO_RESUME === "1") {
        io.fail(msg.id, -32601, "Method not found");
        return;
      }
      io.respond(msg.id, {
        configOptions: buildConfigOptions(state),
        modes: { currentModeId: "build", availableModes: [{ id: "build", name: "Build" }] },
      });
      return;
    case "session/load":
      log({ kind: "session/load", params: msg.params });
      io.sessionUpdate(msg.params.sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "replayed historical message" },
      });
      io.respond(msg.id, {
        configOptions: buildConfigOptions(state),
        modes: { currentModeId: "build", availableModes: [{ id: "build", name: "Build" }] },
      });
      return;
    case "session/set_config_option":
      log({ kind: "session/set_config_option", params: msg.params });
      if (msg.params.configId === "model") {
        if (process.env.OPENCODE_MOCK_REJECT_MODEL === "1") {
          io.fail(msg.id, -32602, `Invalid model: ${msg.params.value}`);
          return;
        }
        if (process.env.OPENCODE_MOCK_IGNORE_MODEL !== "1") state.currentModel = msg.params.value;
      }
      if (msg.params.configId === "effort") state.currentEffort = msg.params.value;
      io.respond(msg.id, { configOptions: buildConfigOptions(state) });
      return;
    case "session/prompt":
      void handlePrompt(msg.id, msg.params, state, io);
      return;
    case "session/cancel": {
      log({ kind: "session/cancel", params: msg.params });
      const turn = state.activeTurns.get(msg.params?.sessionId);
      if (turn) {
        turn.cancelled = true;
        turn.onCancel?.();
      }
      return;
    }
    case "session/close":
      log({ kind: "session/close", params: msg.params });
      io.respond(msg.id, {});
      return;
    default:
      if (msg.id !== undefined) io.fail(msg.id, -32601, `Unknown method ${msg.method}`);
  }
}

function runAcp() {
  registerContractPid();
  log({
    kind: "start",
    pid: process.pid,
    argv: args,
    cwd: process.cwd(),
    env: {
      OPENCODE_CONFIG_DIR: process.env.OPENCODE_CONFIG_DIR ?? null,
      OPENCODE_CONFIG: process.env.OPENCODE_CONFIG ?? null,
      OPENCODE_CONFIG_CONTENT: process.env.OPENCODE_CONFIG_CONTENT ?? null,
      OPENCODE_CONFIG_PROJECT_DISABLE: process.env.OPENCODE_CONFIG_PROJECT_DISABLE ?? null,
      OPENCODE_DISABLE_PROJECT_CONFIG: process.env.OPENCODE_DISABLE_PROJECT_CONFIG ?? null,
      OPENCODE_DISABLE_CLAUDE_CODE: process.env.OPENCODE_DISABLE_CLAUDE_CODE ?? null,
      OPENCODE_DISABLE_AUTOUPDATE: process.env.OPENCODE_DISABLE_AUTOUPDATE ?? null,
      OPENCODE_DISABLE_FILEWATCHER: process.env.OPENCODE_DISABLE_FILEWATCHER ?? null,
      OPENCODE_DISABLE_FREE_MODELS: process.env.OPENCODE_DISABLE_FREE_MODELS ?? null,
      OPENCODE_DISABLE_MODELS_FETCH: process.env.OPENCODE_DISABLE_MODELS_FETCH ?? null,
      OPENCODE_DB: process.env.OPENCODE_DB ?? null,
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME ?? null,
      XDG_DATA_HOME: process.env.XDG_DATA_HOME ?? null,
      XDG_STATE_HOME: process.env.XDG_STATE_HOME ?? null,
      XDG_CACHE_HOME: process.env.XDG_CACHE_HOME ?? null,
      OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY ?? null,
      CUSTOM_INTEGRATION_VAR: process.env.CUSTOM_INTEGRATION_VAR ?? null,
    },
    stagedConfig: readStagedConfig(),
  });

  const state = {
    currentModel: "openrouter/deepseek/deepseek-v4.1-flash",
    currentEffort: "default",
    sessionCounter: 0,
    runningCostUsd: 0,
    activeTurns: new Map(),
  };
  const io = createTransport();
  let buffer = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, idx).replace(/\r$/, "");
      buffer = buffer.slice(idx + 1);
      if (!line.trim()) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg && typeof msg === "object") handleMessage(msg, state, io);
    }
  });
}

if (args.includes("--version")) {
  const mode = process.env.OPENCODE_MOCK_VERSION_MODE ?? "ok";
  if (mode === "hang") setInterval(() => {}, 60_000);
  else if (mode === "fail") {
    process.stderr.write("version check failed\n");
    process.exit(2);
  } else if (mode === "v1") {
    process.stdout.write("opencode v1.4.2\n");
    process.exit(0);
  } else if (mode === "noversion") {
    process.stdout.write("opencode dev-build\n");
    process.exit(0);
  } else {
    process.stdout.write("opencode v2.7.0\n");
    process.exit(0);
  }
} else {
  runAcp();
}
