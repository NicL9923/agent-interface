/**
 * OpenCode v2 (`opencode acp`) harness driver, scoped to OpenRouter.
 *
 * Targets the official OpenCode v2 CLI (`@opencode/cli` >= 2.0.0) over ACP v1 NDJSON JSON-RPC
 * stdio. Each session runs with an isolated `OPENCODE_CONFIG_DIR` (`0o600` config file), isolated
 * XDG roots on same-user launches, disabled project/Claude discovery, disabled ambient plugins,
 * skills, stored accounts, saved approvals, and free-tier models, and explicit permission rules so
 * non-read-only tools are never auto-approved when `fullPermissions` is false.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ModelProvider } from "../../shared/types.js";
import {
  ACP_CANCEL_SETTLE_GRACE_MS,
  ACP_CANCELLED,
  ACP_PROMPT_TIMEOUT_MS,
  acpAttachmentBlock,
  acpCancelUnsettled,
  acpContentTexts,
  acpErrorMessage,
  acpFindConfig,
  acpFormatValue,
  acpMcpServer,
  acpRecords,
  acpString,
  acpToolError,
  isUnsupportedAcpOption,
  type AcpObject,
} from "./acp-protocol.js";
import { unsupportedCliVersion } from "./cli-version-policy.js";
import { DEFAULT_CLI_PROBE_MAX_BYTES, probeCliVersion } from "./cli-probe.js";
import {
  checkVendorKey,
  deliverHarnessEvent,
  type HarnessAuthContext,
  type HarnessDriver,
  type HarnessDriverCapabilities,
  type HarnessEvent,
  type HarnessProbeResult,
  type HarnessQuestion,
  type HarnessSession,
  type HarnessSessionSpec,
  type HarnessTurnInput,
} from "./driver.js";
import { AcpRpcError, AcpStdio, acpRecord, deferred } from "./json-rpc-stdio.js";
import { createModelCache } from "./model-cache.js";
import {
  OPENCODE_DEFAULT_DB,
  OPENCODE_PROVIDER_ID,
  buildOpenCodeConfig,
  buildOpenCodeEnv,
  openCodeAutoPermissionOutcome,
  openCodeFallbackProviders,
  openCodeRejectPermissionOutcome,
  openCodeUsageFromPromptResult,
  openCodeUsageFromUpdate,
  openRouterModelsFromOption,
  parseOpenCodeElicitation,
  parseOpenCodeVersion,
  questionFromOpenCodePermission,
  resolveOpenCodeEffortValue,
  resolveOpenCodeModelValue,
  resolveOpenCodePermissionReply,
} from "./opencode-config.js";
import {
  createCrossUserStagingDir,
  grantStagingFileReadAcl,
  otherHarnessUser,
} from "./process-spawn.js";

export interface OpenCodeDriverOptions {
  /** Executable to run. Defaults to `opencode` on PATH. */
  command?: string;
  /** Arguments placed before OpenCode's own (`--version`, `acp`). */
  args?: readonly string[];
  /** Environment overrides applied on top of allowed ambient env for every OpenCode process. */
  env?: Record<string, string>;
  probeTimeoutMs?: number;
  requestTimeoutMs?: number;
  /** Opt in to spawning sessions under another Unix user via `sudo -n -u <osUser>`. Default false. */
  allowUserSwitch?: boolean;
  /** Maximum duration of a single `session/prompt` request. Defaults to 1 hour. */
  promptTimeoutMs?: number;
  /** Grace window (ms) after `session/cancel` before closing an unresponsive session. Default 1s. */
  cancelSettleGraceMs?: number;
  /** Directory for per-session isolated config staging dirs. Defaults to `os.tmpdir()`. */
  tempDir?: string;
  /**
   * Isolated XDG root directory used for persistent OpenCode session data/state/cache on same-user
   * launches. Keeps WildBots isolated from `~/.local/share/opencode` (including legacy `auth.json`
   * and personal `opencode.db`). Defaults to `<tempDir>/opencode-data` when `tempDir` is set, else
   * `~/.local/share/wildbots-opencode`.
   */
  dataDir?: string;
  /**
   * OpenCode SQLite database path or filename passed via `OPENCODE_DB`. Relative filenames resolve
   * under `$XDG_DATA_HOME/opencode/`. Defaults to `"wildbots.db"`.
   */
  dbPath?: string;
  /** How long a discovered model catalog stays cached. Default 5 minutes. */
  modelCacheTtlMs?: number;
  /** Clock for model cache expiry. Defaults to `Date.now`. */
  now?: () => number;
}

const DEFAULT_PROBE_TIMEOUT_MS = 10_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const SESSION_CLOSE_TIMEOUT_MS = 2_000;

const CAPABILITIES: HarnessDriverCapabilities = {
  nativeSteering: false,
  resumable: true,
  supportsMcp: true,
  supportsImages: true,
  supportsReasoning: true,
  supportsSpeed: false,
};

interface ActiveTurn {
  id: string;
  abort: AbortController;
  tools: Map<string, AcpObject>;
  text: string[];
  sent: boolean;
  cancelling: boolean;
  settled: ReturnType<typeof deferred<void>>;
}

type ReplyToQuestion = (answers?: Record<string, string>) => void;

interface StagedIsolation {
  tempDir: string;
  configDir: string;
  xdg?: {
    configHome: string;
    dataHome: string;
    stateHome: string;
    cacheHome: string;
  };
}

async function stageIsolation(
  spec: Pick<HarnessSessionSpec, "fullPermissions" | "noTools" | "systemPrompt">,
  otherUser: string | undefined,
  tempRoot: string | undefined,
  persistentDataRoot: string | undefined,
): Promise<StagedIsolation> {
  const tempDir = otherUser
    ? await createCrossUserStagingDir("wildbots-opencode-", otherUser, { writableByUser: false })
    : await mkdtemp(path.join(tempRoot ?? os.tmpdir(), "wildbots-opencode-"));
  try {
    const configDir = tempDir;
    const configPath = path.join(configDir, "opencode.json");
    // OpenCode expands file and environment templates in raw JSON before parsing it.
    // An escaped opening brace preserves the literal prompt without reading a host secret.
    const json = JSON.stringify(buildOpenCodeConfig(spec)).replace(/\{(?=env:|file:)/gi, "\\u007b");
    await writeFile(configPath, json, { mode: 0o600 });
    if (otherUser) {
      await grantStagingFileReadAcl(configPath, otherUser);
      return { tempDir, configDir };
    }
    const xdgConfigHome = path.join(tempDir, "xdg-config");
    const dataBase = persistentDataRoot ?? path.join(tempDir, "xdg");
    const xdgDataHome = path.join(dataBase, "data");
    const xdgStateHome = path.join(dataBase, "state");
    const xdgCacheHome = path.join(dataBase, "cache");
    await Promise.all(
      [xdgConfigHome, xdgDataHome, xdgStateHome, xdgCacheHome].map((dir) =>
        mkdir(dir, { recursive: true, mode: 0o700 }),
      ),
    );
    return {
      tempDir,
      configDir,
      xdg: {
        configHome: xdgConfigHome,
        dataHome: xdgDataHome,
        stateHome: xdgStateHome,
        cacheHome: xdgCacheHome,
      },
    };
  } catch (error) {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

async function initializeAcp(client: AcpStdio): Promise<AcpObject> {
  const response = acpRecord(
    await client.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {
        elicitation: { form: {} },
        session: { compaction: {} },
      },
      clientInfo: { name: "WildBots", version: "0.1.0" },
    }),
  );
  if (response?.protocolVersion !== 1) {
    throw new Error(
      `OpenCode returned an unsupported ACP protocol version: ${String(response?.protocolVersion)}`,
    );
  }
  const version = acpString(acpRecord(response.agentInfo)?.version);
  const reason = version && unsupportedCliVersion("opencode", version);
  if (reason) throw new Error(reason);
  return response;
}

async function openOrResumeAcpSession(
  client: AcpStdio,
  initialized: AcpObject,
  spec: HarnessSessionSpec,
  mcpServers: AcpObject[],
): Promise<AcpObject> {
  const params = { cwd: spec.cwd, mcpServers };
  if (!spec.resumeSessionId) {
    return acpRecord(await client.request("session/new", params)) ?? {};
  }
  const caps = acpRecord(initialized.agentCapabilities);
  const sessions = acpRecord(caps?.sessionCapabilities);
  const resume = { ...params, sessionId: spec.resumeSessionId };
  if (sessions?.resume || caps?.loadSession !== true) {
    try {
      return acpRecord(await client.request("session/resume", resume)) ?? {};
    } catch (error) {
      if (!(error instanceof AcpRpcError) || error.code !== -32601 || caps?.loadSession === false)
        throw error;
    }
  }
  return acpRecord(await client.request("session/load", resume)) ?? {};
}

async function configureAcpSession(
  client: AcpStdio,
  sessionId: string,
  setup: AcpObject,
  spec: HarnessSessionSpec,
): Promise<void> {
  let options = acpRecords(setup.configOptions);
  const modelOption = acpFindConfig(options, "model", ["model"]);
  if (!modelOption) {
    throw new Error("OpenCode did not advertise a model config option.");
  }
  const targetModel = resolveOpenCodeModelValue(spec.provider, spec.model, modelOption);
  const currentModel = acpString(modelOption.currentValue);

  if (targetModel !== currentModel) {
    const response = acpRecord(
      await client.request("session/set_config_option", {
        sessionId,
        configId: modelOption.id,
        value: targetModel,
      }),
    );
    if (Array.isArray(response?.configOptions)) {
      options = acpRecords(response.configOptions);
      const updated = acpFindConfig(options, "model", ["model"]);
      const applied = acpString(updated?.currentValue);
      if (applied !== undefined && applied !== targetModel) {
        throw new Error(
          `OpenCode selected model "${applied}" instead of requested "${targetModel}".`,
        );
      }
    }
  } else if (!currentModel.startsWith(`${OPENCODE_PROVIDER_ID}/`)) {
    throw new Error(`OpenCode selected non-OpenRouter model "${currentModel}".`);
  }

  const effortOption = acpFindConfig(options, "thought_level", [
    "effort",
    "thought_level",
    "reasoning_effort",
  ]);
  const targetEffort = resolveOpenCodeEffortValue(spec.reasoning, effortOption);
  if (effortOption && targetEffort && targetEffort !== effortOption.currentValue) {
    try {
      await client.request("session/set_config_option", {
        sessionId,
        configId: effortOption.id,
        value: targetEffort,
      });
    } catch (error) {
      if (!isUnsupportedAcpOption(error)) throw error;
    }
  }
}

function questionsFromUserInput(params: AcpObject): HarnessQuestion[] {
  const items = Array.isArray(params.questions) ? acpRecords(params.questions) : [params];
  return items.flatMap((item) => {
    const question = acpString(item.question ?? item.prompt);
    if (!question?.trim()) return [];
    const options = Array.isArray(item.options)
      ? item.options.flatMap(
          (option: unknown) => acpString(option) ?? acpString(acpRecord(option)?.label) ?? [],
        )
      : [];
    return [
      {
        id: acpString(item.id) ?? question,
        ...(acpString(item.header) ? { header: acpString(item.header) } : {}),
        question,
        ...(options.length > 0 ? { options } : {}),
        multiple: item.multiSelect === true || item.multiple === true,
      },
    ];
  });
}

class OpenCodeSession implements HarnessSession {
  private readonly listeners = new Set<(event: HarnessEvent) => void>();
  private readonly questions = new Map<string, ReplyToQuestion>();
  private turn: ActiveTurn | undefined;
  private closedEvent: Extract<HarnessEvent, { type: "session.closed" }> | undefined;
  private closing = false;
  private closePromise: Promise<void> | undefined;
  private nextQuestion = 0;

  constructor(
    private readonly client: AcpStdio,
    readonly id: string,
    readonly providerSessionId: string,
    private readonly resumed: boolean,
    private readonly fullPermissions: boolean,
    private readonly noTools: boolean,
    private readonly tempDir: string,
    private readonly promptTimeoutMs: number,
    private readonly cancelSettleGraceMs: number,
    private readonly onFinalized: (session: OpenCodeSession) => void,
  ) {
    void client.closed.then(({ reason, unexpected }) => {
      void this.finalize(reason.message, unexpected);
    });
  }

  events(listener: (event: HarnessEvent) => void): () => void {
    if (this.closedEvent) return () => undefined;
    this.listeners.add(listener);
    deliverHarnessEvent(listener, {
      type: "session.ready",
      providerSessionId: this.providerSessionId,
    });
    return () => this.listeners.delete(listener);
  }

  async startTurn(input: HarnessTurnInput): Promise<void> {
    if (this.closing || this.closedEvent) throw new Error("OpenCode session is closed");
    if (this.turn) throw new Error("OpenCode already has an active turn");

    const turn: ActiveTurn = {
      id: input.turnId,
      abort: new AbortController(),
      tools: new Map(),
      text: [],
      sent: false,
      cancelling: false,
      settled: deferred(),
    };
    this.turn = turn;
    this.emit({ type: "turn.started", turnId: turn.id });

    let attachments: AcpObject[];
    try {
      attachments = await Promise.all((input.attachments ?? []).map(acpAttachmentBlock));
    } catch (error) {
      this.failTurn(turn, error);
      return;
    }
    if (this.turn !== turn || this.closing || this.closedEvent) return;

    const prompt: AcpObject[] = [{ type: "text", text: input.text }, ...attachments];
    turn.sent = true;
    const request = this.client.request(
      "session/prompt",
      { sessionId: this.providerSessionId, prompt },
      { timeoutMs: this.promptTimeoutMs, signal: turn.abort.signal },
    );
    void request
      .then((response) => this.completeTurn(turn, acpRecord(response)))
      .catch((error: unknown) => this.failTurn(turn, error));
  }

  async answerQuestion(requestId: string, answers: Record<string, string>): Promise<void> {
    const reply = this.questions.get(requestId);
    if (!reply) throw new Error(`Unknown OpenCode question request: ${requestId}`);
    this.questions.delete(requestId);
    reply(answers);
  }

  async interrupt(turnId?: string): Promise<void> {
    const turn = this.turn;
    if (!turn || turn.cancelling || (turnId !== undefined && turnId !== turn.id)) return;
    turn.cancelling = true;
    if (!turn.sent) {
      this.completeTurn(turn, { stopReason: "cancelled" });
      return;
    }
    const cancel = this.client
      .notify("session/cancel", { sessionId: this.providerSessionId })
      .catch(() => undefined);
    this.cancelQuestions();
    await cancel;
    const unsettled = await acpCancelUnsettled(turn.settled.promise, this.cancelSettleGraceMs);
    if (!unsettled || this.turn !== turn) return;
    this.closing = true;
    this.clearTurn(turn);
    this.emit({
      type: "turn.completed",
      turnId: turn.id,
      text: turn.text.join(""),
      stopReason: "interrupted",
    });
    await this.close();
  }

  close(): Promise<void> {
    this.closePromise ??= (async () => {
      this.closing = true;
      if (this.turn) {
        const active = this.turn;
        this.clearTurn(active);
        this.emit({
          type: "turn.completed",
          turnId: active.id,
          text: active.text.join(""),
          stopReason: "interrupted",
        });
      }
      await this.client
        .request(
          "session/close",
          { sessionId: this.providerSessionId },
          { timeoutMs: SESSION_CLOSE_TIMEOUT_MS },
        )
        .catch(() => undefined);
      await this.client.close();
      await this.finalize("OpenCode session closed", false);
    })();
    return this.closePromise;
  }

  onRequest(method: string, value: unknown): unknown {
    const params = acpRecord(value);
    const turn = this.turn;
    const sessionMatches =
      params?.sessionId === undefined || params.sessionId === this.providerSessionId;
    const current = Boolean(turn?.sent && !turn.cancelling && sessionMatches);

    if (method === "session/request_permission") {
      const options = acpRecords(params?.options);
      if (!current || !turn || !params) return { outcome: ACP_CANCELLED };
      if (this.noTools) return openCodeRejectPermissionOutcome(options);
      if (this.fullPermissions) return openCodeAutoPermissionOutcome(options);
      const parsed = questionFromOpenCodePermission(params);
      const requestId = `permission-${++this.nextQuestion}`;
      const pending = deferred<unknown>();
      this.questions.set(requestId, (answers) => {
        pending.resolve(
          resolveOpenCodePermissionReply(parsed.options, parsed.question.id, answers),
        );
      });
      this.emit({
        type: "question.asked",
        turnId: turn.id,
        requestId,
        title: parsed.title,
        prompt: parsed.prompt,
        questions: [parsed.question],
      });
      return pending.promise;
    }

    if (method === "elicitation/create") {
      if (!current || !turn || !params) return { action: "cancel" };
      const parsed = parseOpenCodeElicitation(params);
      if (!parsed) return { action: "cancel" };
      const requestId = `question-${++this.nextQuestion}`;
      const pending = deferred<unknown>();
      this.questions.set(requestId, (answers) => {
        if (!answers || Object.keys(answers).length === 0) {
          pending.resolve({ action: "cancel" });
          return;
        }
        const content = parsed.buildContent(answers);
        pending.resolve(
          content === undefined ? { action: "cancel" } : { action: "accept", content },
        );
      });
      this.emit({
        type: "question.asked",
        requiresPerson: true,
        turnId: turn.id,
        requestId,
        ...(parsed.title ? { title: parsed.title } : {}),
        prompt: parsed.prompt,
        questions: parsed.questions,
      });
      return pending.promise;
    }

    if (method === "session/request_user_input") {
      if (!current || !turn || !params) return ACP_CANCELLED;
      const questions = questionsFromUserInput(params);
      if (questions.length === 0) {
        throw new AcpRpcError(-32602, "OpenCode question request has no questions");
      }
      const requestId = `question-${++this.nextQuestion}`;
      const pending = deferred<unknown>();
      this.questions.set(requestId, (answers) => {
        pending.resolve(answers === undefined ? ACP_CANCELLED : { answers });
      });
      this.emit({
        type: "question.asked",
        turnId: turn.id,
        requestId,
        ...(acpString(params.title) ? { title: acpString(params.title) } : {}),
        prompt:
          acpString(params.prompt) ?? questions.map((question) => question.question).join("\n"),
        questions,
      });
      return pending.promise;
    }

    return undefined;
  }

  onNotification(method: string, value: unknown): void {
    if (method !== "session/update") return;
    const params = acpRecord(value);
    if (params?.sessionId !== this.providerSessionId) return;
    const update = acpRecord(params.update);
    if (!update) return;

    const sessionUpdate = acpString(update.sessionUpdate);
    if (sessionUpdate === "compaction_update" && acpString(update.status) === "completed") {
      this.emit({
        type: "context.compacted",
        ...(this.turn ? { turnId: this.turn.id } : {}),
      });
      return;
    }
    if (sessionUpdate === "session_info_update") {
      const compaction = acpRecord(acpRecord(update._meta)?.["opencode/compaction"]);
      if (acpString(compaction?.status) === "completed") {
        this.emit({
          type: "context.compacted",
          ...(this.turn ? { turnId: this.turn.id } : {}),
        });
        return;
      }
    }

    const turn = this.turn;
    if (!turn?.sent) return;

    const content = acpRecord(update.content);
    const delta = content?.type === "text" ? acpString(content.text) : undefined;
    switch (sessionUpdate) {
      case "agent_message_chunk":
        if (!delta) return;
        turn.text.push(delta);
        this.emit({ type: "text.delta", turnId: turn.id, delta });
        return;
      case "agent_thought_chunk":
        if (delta) this.emit({ type: "reasoning.delta", turnId: turn.id, delta });
        return;
      case "tool_call":
      case "tool_call_update":
        this.toolUpdate(turn, update);
        return;
      case "usage_update": {
        const usage = openCodeUsageFromUpdate(turn.id, update, {
          id: this.providerSessionId,
          resumed: this.resumed,
        });
        if (usage) this.emit(usage);
        return;
      }
      case undefined:
      default:
        this.emit({ type: "activity", turnId: turn.id });
    }
  }

  private toolUpdate(turn: ActiveTurn, update: AcpObject): void {
    const callId = acpString(update.toolCallId);
    if (!callId) return;
    const previous = turn.tools.get(callId);
    if (previous?.status === "completed" || previous?.status === "failed") return;
    const state = { ...previous, ...update };
    turn.tools.set(callId, state);
    const name = acpString(state.name ?? state.title ?? state.kind) ?? "tool";
    if (!previous) {
      this.emit({
        type: "tool.started",
        turnId: turn.id,
        callId,
        name,
        ...(state.rawInput !== undefined ? { arguments: acpFormatValue(state.rawInput) } : {}),
      });
    }
    if (state.status !== "completed" && state.status !== "failed") {
      if (previous) this.emit({ type: "activity", turnId: turn.id });
      return;
    }
    const raw = acpRecord(state.rawOutput);
    const content = acpContentTexts(state.content);
    const output =
      content.length > 0
        ? content.join("\n")
        : (acpString(raw?.text ?? raw?.output) ?? acpFormatValue(state.rawOutput));
    const error = acpToolError(state, raw, "OpenCode");
    this.emit({
      type: "tool.completed",
      turnId: turn.id,
      callId,
      name,
      ...(error !== undefined
        ? { error }
        : output !== undefined && output.length > 0
          ? { output }
          : {}),
    });
  }

  private completeTurn(turn: ActiveTurn, result: AcpObject | undefined): void {
    if (this.turn !== turn) return;
    const usage = openCodeUsageFromPromptResult(turn.id, result?.usage);
    if (usage) this.emit(usage);
    const reason = acpString(result?.stopReason);
    switch (reason) {
      case "cancelled":
      case "end_turn":
      case "max_tokens":
      case "max_turn_requests":
      case "refusal":
        // A provider decision is final. Retrying on another model would replay the request.
        this.clearTurn(turn);
        this.emit({
          type: "turn.completed",
          turnId: turn.id,
          text:
            turn.text.join("") || (reason === "refusal" ? "OpenCode declined this request." : ""),
          stopReason:
            reason === "cancelled" || turn.cancelling
              ? "interrupted"
              : reason === "refusal"
                ? "refusal"
                : "end_turn",
        });
        return;
      case undefined:
      default:
        this.failTurn(
          turn,
          acpString(result?.message) ??
            `OpenCode stopped the turn: ${reason ?? "missing stop reason"}`,
        );
    }
  }

  private failTurn(turn: ActiveTurn, error: unknown): void {
    if (this.turn !== turn) return;
    this.clearTurn(turn);
    this.emit({
      type: "turn.failed",
      turnId: turn.id,
      message: acpErrorMessage(error),
    });
  }

  private clearTurn(turn: ActiveTurn): void {
    this.turn = undefined;
    turn.abort.abort();
    turn.settled.resolve();
    this.cancelQuestions();
  }

  private cancelQuestions(): void {
    for (const reply of this.questions.values()) reply();
    this.questions.clear();
  }

  private finalized: Promise<void> | undefined;

  private finalize(reason: string, unexpected: boolean): Promise<void> {
    this.finalized ??= (async () => {
      this.onFinalized(this);
      this.cancelQuestions();
      if (this.turn) {
        if (unexpected && !this.closing) {
          this.failTurn(this.turn, new Error(`OpenCode stopped unexpectedly: ${reason}`));
        } else {
          const active = this.turn;
          this.clearTurn(active);
          this.emit({
            type: "turn.completed",
            turnId: active.id,
            text: active.text.join(""),
            stopReason: "interrupted",
          });
        }
      }
      await rm(this.tempDir, { recursive: true, force: true }).catch(() => undefined);
      this.closedEvent = {
        type: "session.closed",
        reason,
        unexpected: unexpected && !this.closing,
      };
      this.emit(this.closedEvent);
      this.listeners.clear();
    })();
    return this.finalized;
  }

  private emit(event: HarnessEvent): void {
    for (const listener of this.listeners) deliverHarnessEvent(listener, event);
  }
}

export function createOpenCodeDriver(options: OpenCodeDriverOptions = {}): HarnessDriver {
  const command = options.command ?? "opencode";
  const prefixArgs = options.args ?? [];
  const probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const promptTimeoutMs = options.promptTimeoutMs ?? ACP_PROMPT_TIMEOUT_MS;
  const cancelSettleGraceMs = options.cancelSettleGraceMs ?? ACP_CANCEL_SETTLE_GRACE_MS;
  const dbPath = options.dbPath ?? OPENCODE_DEFAULT_DB;
  const persistentDataRoot =
    options.dataDir ??
    (options.tempDir
      ? path.join(options.tempDir, "opencode-data")
      : path.join(os.homedir(), ".local", "share", "wildbots-opencode"));
  const sessions = new Set<OpenCodeSession>();
  const modelCache = createModelCache<ModelProvider[]>({
    ttlMs: options.modelCacheTtlMs,
    now: options.now,
  });

  function probe(): Promise<HarnessProbeResult> {
    return probeCliVersion({
      command,
      args: [...prefixArgs, "--version"],
      env: buildOpenCodeEnv({ configured: options.env }),
      timeoutMs: probeTimeoutMs,
      maxBytes: DEFAULT_CLI_PROBE_MAX_BYTES,
      label: "OpenCode CLI",
      streams: "both",
      unsupportedVersion: (version) => unsupportedCliVersion("opencode", version),
      parseVersion: parseOpenCodeVersion,
      includeVersionOnNonZero: true,
      messages: {
        missing: `OpenCode CLI (${command}) was not found. Install @opencode/cli@2.`,
        timeout: `OpenCode CLI timed out running --version after ${probeTimeoutMs}ms.`,
        noVersion: "Could not read the OpenCode version from `opencode --version`.",
        nonZero: (code) => `OpenCode CLI exited with code ${code} running --version.`,
        error: (error) =>
          error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
            ? `OpenCode CLI --version output exceeded the size limit: ${error.message}.`
            : `OpenCode CLI could not start: ${error.message}`,
      },
    });
  }

  function listModels(ctx?: HarnessAuthContext): Promise<ModelProvider[]> {
    return modelCache.get(ctx?.cacheKey ?? "", async () => {
      const staged = await stageIsolation(
        { fullPermissions: false, noTools: true },
        undefined,
        options.tempDir,
        undefined,
      );
      const client = new AcpStdio({
        command,
        args: [...prefixArgs, "acp"],
        cwd: staged.tempDir,
        env: buildOpenCodeEnv({
          configured: options.env,
          values: ctx?.env,
          unset: ctx?.unsetEnv,
          configDir: staged.configDir,
          xdg: staged.xdg,
          dbPath: ":memory:",
          disableModelsFetch: true,
        }),
        requestTimeoutMs,
      });
      try {
        await initializeAcp(client);
        const setup = acpRecord(
          await client.request("session/new", { cwd: staged.tempDir, mcpServers: [] }),
        );
        const sessionId = acpString(setup?.sessionId);
        const modelOption = acpFindConfig(acpRecords(setup?.configOptions), "model", ["model"]);
        const providers = openRouterModelsFromOption(modelOption);
        if (sessionId) {
          await client
            .request("session/close", { sessionId }, { timeoutMs: SESSION_CLOSE_TIMEOUT_MS })
            .catch(() => undefined);
        }
        if (providers.length === 0) {
          return {
            value: openCodeFallbackProviders(
              "OpenCode reported no configured OpenRouter models for this account.",
            ),
            cacheable: false,
          };
        }
        return { value: providers, cacheable: true };
      } catch (error) {
        return {
          value: openCodeFallbackProviders(
            `OpenCode did not report its configured OpenRouter models: ${acpErrorMessage(error)}`,
          ),
          cacheable: false,
        };
      } finally {
        await client.close();
        await rm(staged.tempDir, { recursive: true, force: true }).catch(() => undefined);
      }
    });
  }

  function invalidateModels(cacheKey?: string): void {
    modelCache.invalidate(cacheKey);
  }

  async function openSession(spec: HarnessSessionSpec): Promise<HarnessSession> {
    const otherUser = otherHarnessUser(spec.osUser);
    if (otherUser && !options.allowUserSwitch) {
      throw new Error(
        `The OpenCode driver cannot run as OS user ${spec.osUser}; it runs as ${os.userInfo().username}.`,
      );
    }
    // Validate provider and model before creating staging files or spawning OpenCode.
    resolveOpenCodeModelValue(spec.provider, spec.model, undefined);

    const mcpServers = spec.noTools
      ? []
      : (spec.mcpServers ?? []).map((server) => acpMcpServer(server, "OpenCode"));
    const staged = await stageIsolation(spec, otherUser, options.tempDir, persistentDataRoot);
    const env = buildOpenCodeEnv({
      configured: options.env,
      values: spec.env,
      unset: spec.unsetEnv,
      otherUser: Boolean(otherUser),
      configDir: staged.configDir,
      xdg: staged.xdg,
      dbPath,
    });

    let session: OpenCodeSession | undefined;
    const client = new AcpStdio({
      command,
      args: [...prefixArgs, "acp"],
      cwd: spec.cwd,
      env,
      ...(otherUser ? { osUser: otherUser } : {}),
      requestTimeoutMs,
      onNotification: (method, params) => session?.onNotification(method, params),
      onRequest: (method, params) =>
        session
          ? session.onRequest(method, params)
          : method === "session/request_permission"
            ? { outcome: ACP_CANCELLED }
            : method === "elicitation/create"
              ? { action: "cancel" }
              : undefined,
    });

    try {
      const initialized = await initializeAcp(client);
      const setup = await openOrResumeAcpSession(client, initialized, spec, mcpServers);
      const providerSessionId = spec.resumeSessionId ?? acpString(setup.sessionId);
      if (!providerSessionId) {
        throw new Error("OpenCode did not return an ACP session ID");
      }
      await configureAcpSession(client, providerSessionId, setup, spec);
      session = new OpenCodeSession(
        client,
        spec.sessionKey,
        providerSessionId,
        Boolean(spec.resumeSessionId),
        spec.fullPermissions,
        spec.noTools === true,
        staged.tempDir,
        promptTimeoutMs,
        cancelSettleGraceMs,
        (finished) => sessions.delete(finished),
      );
      sessions.add(session);
      return session;
    } catch (error) {
      await client.close();
      await rm(staged.tempDir, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  }

  return {
    id: "opencode",
    displayName: "OpenCode",
    capabilities: CAPABILITIES,
    probe,
    listModels,
    invalidateModels,
    auth: {
      validateKey: (key, signal, vendor = OPENCODE_PROVIDER_ID) =>
        vendor === OPENCODE_PROVIDER_ID
          ? checkVendorKey(OPENCODE_PROVIDER_ID, key, signal)
          : Promise.resolve({
              state: "invalid",
              detail: `OpenCode only supports ${OPENCODE_PROVIDER_ID} API keys in WildBots.`,
            }),
    },
    openSession,
    async close() {
      await Promise.all([...sessions].map((session) => session.close()));
    },
  };
}
