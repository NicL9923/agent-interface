#!/usr/bin/env node
// Fake `pi` CLI for tests/drivers/harness-pi-driver.test.ts. It speaks the documented `pi --mode rpc`
// protocol (Pi docs/rpc.md) over real stdio: LF-delimited JSON, responses echo the
// request `id`, events carry none, and extension dialogs block until an `extension_ui_response`.
//
// Environment:
//   PI_MOCK_LOG           JSONL file recording argv, env and every received command.
//   PI_MOCK_SESSION_DIR   Directory for generated session files.
//   PI_MOCK_VERSION_MODE  "hang" or "fail" to break `--version`.
//   PI_MOCK_MODELS        "fail" to reject get_available_models.
//   PI_MOCK_GATE_URL      Optional loopback HTTP URL for deterministic test gates (`?phase=...`).
//
// Prompt keywords pick a scripted turn: "tool", "ask", "confirm", "slow", "crash",
// "abort-crash", "fail"; anything else streams thinking + text.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as schedule } from "node:timers";

function shortTimer(callback, ms, ...args) {
  if (ms > 200) throw new Error("Use a PI_MOCK_GATE_URL phase for longer waits");
  return schedule(callback, ms, ...args);
}

const argv = process.argv.slice(2);
const log = (entry) => {
  if (process.env.PI_MOCK_LOG) appendFileSync(process.env.PI_MOCK_LOG, `${JSON.stringify(entry)}\n`);
};

function flag(name) {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

if (argv.includes("--version")) {
  if (process.env.PI_MOCK_VERSION_MODE === "hang") setInterval(() => undefined, 1_000);
  else if (process.env.PI_MOCK_VERSION_MODE === "fail") {
    process.stderr.write("pi: broken install\n");
    process.exit(2);
  } else {
    process.stdout.write((process.env.PI_MOCK_VERSION ?? "1.12.0") + "\n");
    process.exit(0);
  }
} else if (flag("--mode") !== "rpc") {
  process.stderr.write("mock only supports --mode rpc\n");
  process.exit(64);
} else {
  runRpc();
}

function logLaunch() {
  // The HarnessDriver contract kit counts and kills live harness processes through this directory.
  if (process.env.HARNESS_CONTRACT_DIR)
    writeFileSync(path.join(process.env.HARNESS_CONTRACT_DIR, `${process.pid}.pid`), "");
  const extensionPath = flag("--extension");
  const appendPromptArg = flag("--append-system-prompt");
  const mcpConfigPath = process.env.WILDBOTS_PI_MCP_CONFIG;
  log({
    kind: "start",
    pid: process.pid,
    argv,
    approval: process.env.WILDBOTS_PI_APPROVAL ?? null,
    extensionExists: extensionPath ? existsSync(extensionPath) : null,
    appendSystemPrompt:
      appendPromptArg && existsSync(appendPromptArg)
        ? readFileSync(appendPromptArg, "utf8")
        : (appendPromptArg ?? null),
    mcpConfig: mcpConfigPath ? JSON.parse(readFileSync(mcpConfigPath, "utf8")) : null,
    custom: process.env.PI_MOCK_CUSTOM ?? null,
  });
}

function runRpc() {
  logLaunch();
  // A session file restores its saved model and thinking level, ignoring CLI flags, the way a
  // resumed Pi session does.
  let sessionFile = flag("--session");
  let model = { provider: flag("--provider") ?? "anthropic", id: flag("--model") ?? "claude-sonnet-4-5" };
  let thinkingLevel = flag("--thinking") ?? "medium";
  if (argv.includes("--no-session")) {
    sessionFile = undefined;
  } else if (sessionFile && existsSync(sessionFile)) {
    const saved = JSON.parse(readFileSync(sessionFile, "utf8"));
    model = saved.model;
    thinkingLevel = saved.thinkingLevel;
  } else {
    sessionFile ??= path.join(process.env.PI_MOCK_SESSION_DIR ?? process.cwd(), `session-${process.pid}.jsonl`);
    writeFileSync(sessionFile, JSON.stringify({ model, thinkingLevel }));
  }
  const thinking = {
    "gemini-2.5-flash": { reasoning: true, thinkingLevelMap: { off: null, minimal: null, medium: null } },
    "claude-sonnet-4-5": { reasoning: true },
    extended: { reasoning: true, thinkingLevelMap: { xhigh: "extra", max: "max" } },
    limited: { reasoning: true, thinkingLevelMap: { xhigh: "extra", max: null } },
    "llama3.1": { reasoning: false },
  };
  const fullModel = () => ({
    ...model,
    name: model.id,
    reasoning: true,
    ...thinking[model.id],
    contextWindow: 200_000,
  });

  // Writes split every record into byte chunks, cutting through multi-byte UTF-8 sequences.
  const outQueue = [];
  let flushing = false;
  const emit = (record) => {
    const bytes = Buffer.from(`${JSON.stringify(record)}\n`, "utf8");
    for (let i = 0; i < bytes.length; i += 7) outQueue.push(bytes.subarray(i, i + 7));
    if (!flushing) flush();
  };
  function flush() {
    flushing = true;
    const chunk = outQueue.shift();
    if (chunk === undefined) {
      flushing = false;
      return;
    }
    process.stdout.write(chunk, () => setImmediate(flush));
  }
  const respond = (command, id, data, error) =>
    emit({
      type: "response",
      command,
      ...(id === undefined ? {} : { id }),
      success: error === undefined,
      ...(data === undefined ? {} : { data }),
      ...(error === undefined ? {} : { error }),
    });

  const waiters = new Map();
  const waitForUi = (id) => new Promise((resolve) => waiters.set(id, resolve));
  const gateUrl = process.env.PI_MOCK_GATE_URL;
  const waitForGate = (phase, signal) => {
    if (!gateUrl) return undefined;
    return fetch(`${gateUrl}?phase=${encodeURIComponent(phase)}`, { signal }).then(
      () => false,
      () => true,
    );
  };
  let abortTurn;
  let abortCrash = false;
  let streaming = false;
  let race = process.env.PI_MOCK_COMPACTION === "race";
  let compacting = false;
  function backgroundCompaction() {
    compacting = true;
    emit({ type: "compaction_start", reason: "manual" });
    void waitForGate("background").then(() => {
      compacting = false;
      emit({ type: "compaction_end", reason: "manual", aborted: true });
    });
  }
  let abortRetry;
  // "never": Pi before 0.80.4, which doesn't report that it settled. "unsaid": Pi before 0.75.4,
  // which doesn't say whether it will retry either.
  const OLD_PI = Boolean(process.env.PI_MOCK_SETTLES);
  const endRun = (last, willRetry) =>
    emit({
      type: "agent_end",
      messages: [last],
      ...(process.env.PI_MOCK_SETTLES === "unsaid" ? {} : { willRetry }),
    });

  const assistant = (text, stopReason = "stop", extra = {}) => ({
    role: "assistant",
    content: text ? [{ type: "text", text }] : [],
    provider: model.provider,
    model: model.id,
    usage: { input: 100, output: 20, cacheRead: 30, cacheWrite: 5, totalTokens: 155 },
    stopReason,
    ...extra,
  });
  const delta = (type, text) =>
    emit({ type: "message_update", message: {}, assistantMessageEvent: { type, contentIndex: 0, delta: text } });

  async function runTurn(message) {
    streaming = true;
    emit({ type: "agent_start" });
    emit({ type: "turn_start" });
    emit({ type: "message_start", message: { role: "assistant", content: [] } });
    let final;
    const contract = process.env.HARNESS_CONTRACT_DIR
      ? /^contract (text|tool|question|hang)$/.exec(message)?.[1]
      : undefined;
    // Plays one HarnessScript from tests/helpers/harness-driver-contract.ts.
    const reply = (prefix) => {
      delta("text_delta", `${prefix}contract`);
      delta("text_delta", " reply");
      return assistant(`${prefix}contract reply`);
    };
    if (contract === "text") {
      final = reply("");
    } else if (contract === "tool") {
      emit({ type: "tool_execution_start", toolCallId: "contract-call", toolName: "contract_tool", args: {} });
      emit({
        type: "tool_execution_end",
        toolCallId: "contract-call",
        toolName: "contract_tool",
        result: { content: [{ type: "text", text: "done" }], details: {} },
        isError: false,
      });
      final = reply("");
    } else if (contract === "question") {
      const id = "contract-ui-1";
      emit({
        type: "extension_ui_request",
        id,
        method: "select",
        title: "Proceed with the contract check?",
        options: ["yes", "no"],
      });
      const response = await waitForUi(id);
      final = reply(`${response.value} `);
    } else if (contract === "hang") {
      delta("text_delta", "working");
      await new Promise((resolve) => (abortTurn = resolve));
      final = assistant("working", "aborted");
    } else if (message.includes("abort-crash")) {
      abortCrash = true;
      await new Promise(() => undefined);
    } else if (message.includes("crash")) {
      delta("text_delta", "partial");
      shortTimer(() => process.exit(1), 20);
      return;
    } else if (message.includes("slow")) {
      delta("text_delta", "working");
      await new Promise((resolve) => (abortTurn = resolve));
      final = assistant("working", "aborted");
    } else if (message.includes("overloaded")) {
      const failed = assistant("", "error", { errorMessage: "overloaded_error" });
      emit({ type: "message_end", message: failed });
      endRun(failed, true);
      emit({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 20, errorMessage: "overloaded_error" });
      // An older Pi calls itself idle meanwhile.
      streaming = !OLD_PI;
      let timer;
      const ac = new AbortController();
      const stopped = await new Promise((resolve) => {
        const cancel = () => {
          ac.abort();
          resolve(true);
        };
        if (OLD_PI) abortRetry = cancel;
        else abortTurn = cancel;
        if (message.includes("patiently")) {
          const gated = waitForGate("retry", ac.signal);
          if (gated) {
            void gated.then((aborted) => resolve(aborted));
            return;
          }
        }
        // Without a gate URL, wait longer than the test driver's 50ms settle probe.
        timer = shortTimer(resolve, message.includes("patiently") ? 200 : 20, false);
      });
      clearTimeout(timer);
      if (stopped) {
        emit({ type: "auto_retry_end", success: false, attempt: 1, finalError: "Retry cancelled" });
        streaming = false;
        if (!OLD_PI) emit({ type: "agent_settled" });
        return;
      }
      streaming = true;
      emit({ type: "agent_start" });
      if (message.includes("for good")) final = failed;
      else {
        delta("text_delta", "Recovered");
        final = assistant("Recovered");
        emit({ type: "auto_retry_end", success: true, attempt: 1 });
      }
    } else if (message.includes("overflow")) {
      const failed = assistant("", "error", { errorMessage: "prompt is too long" });
      emit({ type: "message_end", message: failed });
      // Pi only learns that compacting will let it go on after it reports the run's end.
      endRun(failed, false);
      emit({ type: "compaction_start", reason: "overflow" });
      emit({ type: "compaction_end", reason: "overflow", result: { summary: "s" }, willRetry: true });
      // An older Pi calls itself idle meanwhile.
      if (OLD_PI) {
        streaming = false;
        const gated = waitForGate("overflow");
        if (gated) await gated;
        else await new Promise((resolve) => shortTimer(resolve, 200));
        streaming = true;
      }
      emit({ type: "agent_start" });
      delta("text_delta", "Fits now");
      final = assistant("Fits now");
    } else if (message.includes("fail")) {
      final = assistant("", "error", { errorMessage: "429 rate limited" });
    } else if (message.includes("tool")) {
      emit({ type: "message_end", message: assistant("", "toolUse") });
      emit({ type: "tool_execution_start", toolCallId: "call_1", toolName: "bash", args: { command: "ls" } });
      emit({
        type: "tool_execution_end",
        toolCallId: "call_1",
        toolName: "bash",
        result: { content: [{ type: "text", text: "README.md\n" }], details: {} },
        isError: false,
      });
      emit({ type: "tool_execution_start", toolCallId: "call_2", toolName: "read", args: { path: "missing" } });
      emit({
        type: "tool_execution_end",
        toolCallId: "call_2",
        toolName: "read",
        result: { content: [{ type: "text", text: "ENOENT: missing" }], details: {} },
        isError: true,
      });
      emit({ type: "turn_start" });
      emit({ type: "message_start", message: { role: "assistant", content: [] } });
      delta("text_delta", "Listed.");
      final = assistant("Listed.");
    } else if (message.includes("compact")) {
      const end = () =>
        emit({
          type: "compaction_end",
          reason: "threshold",
          ...(message.includes("compact-broken")
            ? { aborted: false, errorMessage: "summary failed" }
            : { result: { summary: "Earlier work.", tokensBefore: 150000 }, aborted: false }),
          willRetry: false,
        });
      // "compact-later" compacts once the turn is over, the others during it.
      if (message.includes("compact-later")) {
        const gated = waitForGate("compact-later");
        if (gated) void gated.then(end);
        else shortTimer(end, 100);
      } else {
        emit({ type: "compaction_start", reason: "threshold" });
        end();
      }
      delta("text_delta", "Tidied");
      final = assistant("Tidied");
    } else if (message.includes("expiring")) {
      emit({ type: "extension_ui_request", id: "ui-timed-1", method: "input", title: "Name it", timeout: 20 });
      const gated = waitForGate("expiring");
      if (gated) await gated;
      else await new Promise((resolve) => shortTimer(resolve, 200));
      delta("text_delta", "Carried on");
      final = assistant("Carried on");
    } else if (message.includes("ask") || message.includes("confirm")) {
      const id = message.includes("ask") ? "ui-select-1" : "ui-confirm-1";
      emit({ type: "extension_ui_request", id: "ui-status", method: "setStatus", statusKey: "x", statusText: "busy" });
      emit(
        message.includes("ask")
          ? { type: "extension_ui_request", id, method: "select", title: "Pick a color", options: ["red", "blue"] }
          : { type: "extension_ui_request", id, method: "confirm", title: "Allow bash?", message: "rm -rf build" },
      );
      const response = await waitForUi(id);
      const answer = JSON.stringify(response);
      delta("text_delta", answer);
      final = assistant(answer);
    } else {
      delta("thinking_delta", "Let me think… ");
      delta("thinking_delta", "done.");
      // Multi-byte text plus U+2028, which a readline-based client would split.
      delta("text_delta", "Héllo 🤠");
      delta("text_delta", " wörld !");
      final = assistant("Héllo 🤠 wörld !");
    }
    emit({ type: "message_end", message: final });
    emit({ type: "turn_end", message: final, toolResults: [] });
    streaming = false;
    endRun(final, false);
    if (OLD_PI) return;
    emit({ type: "agent_settled" });
  }

  let buffer = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      handle(JSON.parse(line));
    }
  });
  // Pi keeps running on SIGTERM only long enough to clean up.
  process.on("SIGTERM", () => {
    log({ kind: "sigterm" });
    process.exit(0);
  });

  // Non-protocol noise Pi can print before RPC starts; clients must skip it.
  process.stdout.write("Loading extensions...\n");

  function handle(command) {
    log({ kind: "command", command });
    const { id, type } = command;
    switch (type) {
      case "get_state":
        if (process.env.PI_MOCK_COMPACTION === "already") backgroundCompaction();
        respond(type, id, {
          model: fullModel(),
          thinkingLevel,
          isStreaming: streaming,
          ...(sessionFile ? { sessionFile } : {}),
          sessionId: "mock-session-id",
        });
        return;
      case "get_available_models":
        if (process.env.PI_MOCK_MODELS === "fail") return respond(type, id, undefined, "models unavailable");
        respond(type, id, {
          models: [
            { provider: "openrouter", id: "anthropic/claude-sonnet-4.5", name: "Claude Sonnet 4.5" },
            { provider: "openrouter", id: "google/gemini-2.5-pro", name: "Gemini 2.5 Pro" },
            { provider: "google", id: "gemini-2.5-flash", name: "Gemini 2.5 Flash" },
            { provider: "anthropic", id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" },
            { provider: "anthropic", id: "extended" },
            { provider: "anthropic", id: "limited" },
            { provider: "ollama", id: "llama3.1" },
          ].map((entry) => ({ ...entry, ...thinking[entry.id] })),
        });
        return;
      case "set_model":
        model = { provider: command.provider, id: command.modelId };
        if (sessionFile) writeFileSync(sessionFile, JSON.stringify({ model, thinkingLevel }));
        respond(type, id, fullModel());
        return;
      case "set_thinking_level":
        thinkingLevel = command.level;
        respond(type, id);
        return;
      case "prompt":
        if (race) {
          race = false;
          backgroundCompaction();
          respond(type, id, undefined, "Cannot submit a prompt while compaction is in progress");
          emit({ type: "extension_status" });
          return;
        }
        if (compacting) return respond(type, id, undefined, "Prompt arrived during background compaction");
        if (streaming) return respond(type, id, undefined, "Agent is already streaming");
        respond(type, id);
        void runTurn(command.message);
        return;
      case "abort":
        if (abortCrash) process.exit(1);
        respond(type, id);
        abortTurn?.();
        return;
      case "abort_retry":
        respond(type, id);
        abortRetry?.();
        return;
      case "extension_ui_response": {
        const waiter = waiters.get(id);
        waiters.delete(id);
        const { type: _type, id: _id, ...rest } = command;
        waiter?.(rest);
        return;
      }
      default:
        respond(type ?? "parse", id, undefined, `Unknown command: ${type}`);
    }
  }
}
