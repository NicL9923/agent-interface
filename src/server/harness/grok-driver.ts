/*
 * Adapted from pingdotgg/t3code, MIT License, Copyright (c) 2026 T3 Tools Inc.
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

import { reasoningLevels, type ModelProvider } from "../../shared/types.js";
import {
  ACP_CANCEL_SETTLE_GRACE_MS,
  ACP_CANCELLED,
  acpCancelUnsettled,
  acpToolError,
  acpTokenCount,
  ACP_PROMPT_TIMEOUT_MS,
  acpAdvertisedValues,
  acpAttachmentBlock,
  acpContentTexts,
  acpErrorMessage,
  acpFindConfig,
  acpFormatValue,
  acpMcpServer,
  acpPermissionOutcome,
  acpRecords,
  acpString,
  acpUsageEvent,
  isUnsupportedAcpOption,
  type AcpObject,
} from "./acp-protocol.js";
import { AcpRpcError, AcpStdio, acpRecord, deferred } from "./json-rpc-stdio.js";
import { createModelCache } from "./model-cache.js";
import { childEnv, type ChildEnv } from "../child-env.js";
import { unsupportedCliVersion } from "./cli-version-policy.js";
import { probeCliVersion } from "./cli-probe.js";
import { checkVendorKey, deliverHarnessEvent } from "./driver.js";
import { runAsAccount, startBrowserLogin } from "./account-login.js";
import { otherHarnessUser } from "./process-spawn.js";
import type {
  HarnessAuthContext,
  HarnessAuthStatus,
  HarnessDriver,
  HarnessEvent,
  HarnessQuestion,
  HarnessSession,
  HarnessSessionSpec,
  HarnessTurnInput,
} from "./driver.js";

const DEFAULT_MODEL = "grok-build";
const XAI_SESSION_UPDATES = new Set([
  "x.ai/session_notification",
  "_x.ai/session_notification",
  "_x.ai/session/update",
]);
const XAI_PROMPT_COMPLETE = new Set([
  "x.ai/session/prompt_complete",
  "_x.ai/session/prompt_complete",
]);
const XAI_QUESTIONS = new Set(["x.ai/ask_user_question", "_x.ai/ask_user_question"]);

export interface GrokDriverOptions {
  command?: string;
  /** Prefix arguments for a launcher. The Grok arguments follow this prefix. */
  args?: readonly string[];
  env?: Record<string, string>;
  probeTimeoutMs?: number;
  requestTimeoutMs?: number;
  /** Opt in to spawning sessions under another Unix user via `sudo -n -u <osUser>`. Default false. */
  allowUserSwitch?: boolean;
  promptTimeoutMs?: number;
  /** Grace window (ms) after `session/cancel` before the session is closed. Default 1s. */
  cancelSettleGraceMs?: number;
  /** How long a discovered model catalog stays cached. Default 5 minutes. */
  modelCacheTtlMs?: number;
  /** Clock for model cache expiry. Defaults to `Date.now`. */
  now?: () => number;
}

async function initialize(client: AcpStdio) {
  // Grok supports the v1 session/load contract and final session/prompt response.
  const response = acpRecord(
    await client.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "WildBots", version: "0.1.0" },
      _meta: { clientType: "extension" },
    }),
  );
  if (response?.protocolVersion !== 1) {
    throw new Error(
      `Grok returned an unsupported ACP protocol version: ${String(response?.protocolVersion)}`,
    );
  }
  const version = acpString(
    acpRecord(response._meta)?.agentVersion ?? acpRecord(response.agentInfo)?.version,
  );
  const reason = version && unsupportedCliVersion("grok", version);
  if (reason) throw new Error(reason);
  return response;
}

function supportsKey(response: AcpObject) {
  return (
    acpRecord(response._meta)?.defaultAuthMethodId === "xai.api_key" ||
    acpRecords(response.authMethods).some((method) => method.id === "xai.api_key")
  );
}

function grokAuth(response: AcpObject, ctx?: HarnessAuthContext): HarnessAuthStatus {
  if (ctx?.env?.XAI_API_KEY)
    return supportsKey(response)
      ? { state: "connected", accountLabel: "API key" }
      : {
          state: "unavailable",
          detail:
            "This Grok CLI cannot use the selected API key. Please sign in with Grok instead.",
        };
  const method = acpRecord(response._meta)?.defaultAuthMethodId;
  return method === "grok.com" || method === "cached_token"
    ? { state: "connected", accountLabel: "Grok subscription" }
    : { state: "signed_out", detail: "Grok is not signed in." };
}

async function setupSession(
  client: AcpStdio,
  initialized: AcpObject,
  spec: HarnessSessionSpec,
  mcpServers: AcpObject[],
  env: ChildEnv,
) {
  const params = { cwd: spec.cwd, mcpServers };
  const apiKey = Boolean(env.get("XAI_API_KEY")?.trim());
  const current = acpRecord(initialized._meta)?.defaultAuthMethodId;
  // Grok can prefer a cached subscription even with an explicit key in its environment.
  const switchToKey = apiKey && current !== "xai.api_key";
  if (switchToKey) {
    if (!supportsKey(initialized))
      throw new Error("Grok could not authenticate the selected API key.");
    await client.request("authenticate", { methodId: "xai.api_key" });
  }
  if (!apiKey && current === "xai.api_key")
    throw new Error("Sign in to Grok to use the selected subscription.");
  const setup = () =>
    spec.resumeSessionId
      ? client.request("session/load", { ...params, sessionId: spec.resumeSessionId })
      : client.request("session/new", params);
  try {
    return acpRecord(await setup()) ?? {};
  } catch (error) {
    if (switchToKey || !(error instanceof AcpRpcError) || error.code !== -32000) throw error;
    const methodId = apiKey ? "xai.api_key" : "cached_token";
    const advertised = acpRecords(initialized.authMethods).find((method) => method.id === methodId);
    // An unconfigured login can require a browser. Only retry headless methods.
    if (!advertised || (advertised.type != null && advertised.type !== "agent")) throw error;
    await client.request("authenticate", { methodId });
    return acpRecord(await setup()) ?? {};
  }
}

async function configureSession(
  client: AcpStdio,
  sessionId: string,
  setup: AcpObject,
  initialized: AcpObject,
  spec: HarnessSessionSpec,
) {
  let options = acpRecords(setup.configOptions);
  const modelOption = acpFindConfig(options, "model", ["model"]);
  const effortIds = ["thought_level", "reasoning_effort", "reasoningEffort"];
  const models = acpRecord(setup.models) ?? acpRecord(acpRecord(initialized._meta)?.modelState);
  const selected = spec.model.trim();
  const currentModel = acpString(modelOption?.currentValue ?? models?.currentModelId);
  const model = selected && selected !== DEFAULT_MODEL ? selected : currentModel;
  const effort = spec.reasoning?.trim();

  if (modelOption && model && model !== currentModel) {
    const response = acpRecord(
      await client.request("session/set_config_option", {
        sessionId,
        configId: modelOption.id,
        value: model,
      }),
    );
    if (Array.isArray(response?.configOptions)) options = acpRecords(response.configOptions);
  }

  const effortOption = acpFindConfig(options, "thought_level", effortIds);
  if (
    effortOption &&
    effort &&
    effort !== effortOption.currentValue &&
    acpAdvertisedValues(effortOption.options).some((option) => option.value === effort)
  ) {
    try {
      await client.request("session/set_config_option", {
        sessionId,
        configId: effortOption.id,
        value: effort,
      });
    } catch (error) {
      if (!isUnsupportedAcpOption(error)) throw error;
    }
  }

  if (modelOption || !model) return;
  const modelData = acpRecords(models?.availableModels).find((entry) => entry.modelId === model);
  const meta = acpRecord(modelData?._meta);
  const allowed = acpRecords(meta?.reasoningEfforts);
  const legacyEffort =
    !effortOption &&
    effort &&
    meta?.supportsReasoningEffort !== false &&
    /^[a-z0-9][a-z0-9._-]{0,31}$/i.test(effort) &&
    (allowed.length === 0 || allowed.some((option) => (option.value ?? option.id) === effort))
      ? effort
      : undefined;
  if (currentModel === model && (!legacyEffort || legacyEffort === meta?.reasoningEffort)) return;
  const params = { sessionId, modelId: model };
  if (legacyEffort) {
    try {
      await client.request("session/set_model", {
        ...params,
        _meta: { reasoningEffort: legacyEffort },
      });
      return;
    } catch (error) {
      if (!isUnsupportedAcpOption(error)) throw error;
    }
  }
  if (currentModel !== model) await client.request("session/set_model", params);
}

interface ActiveTurn {
  id: string;
  promptId: string;
  abort: AbortController;
  complete: ReturnType<typeof deferred<unknown>>;
  tools: Map<string, AcpObject>;
  text: string[];
  sent: boolean;
  cancelling: boolean;
  /** Resolves when the turn ends, however it ends. */
  settled: ReturnType<typeof deferred<void>>;
}

type ReplyToQuestion = (answers?: Record<string, string>) => void;

function questionsFrom(params: AcpObject): HarnessQuestion[] {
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
        header: acpString(item.header),
        question,
        options: options.length > 0 ? options : undefined,
        multiple: item.multiSelect === true || item.multiple === true,
      },
    ];
  });
}

function xaiAnswer(questions: HarnessQuestion[], answers: Record<string, string>): AcpObject {
  const chosen: [string, string[]][] = [];
  const annotations: [string, { notes: string }][] = [];
  for (const question of questions) {
    const answer = Object.hasOwn(answers, question.id)
      ? acpString(answers[question.id])?.trim()
      : undefined;
    if (!answer) continue;
    const isOption = question.options?.includes(answer);
    chosen.push([question.question, [isOption ? answer : "Other"]]);
    if (!isOption) annotations.push([question.question, { notes: answer }]);
  }
  return {
    outcome: "accepted",
    answers: Object.fromEntries(chosen),
    ...(annotations.length ? { annotations: Object.fromEntries(annotations) } : {}),
  };
}

class GrokSession implements HarnessSession {
  private readonly listeners = new Set<(event: HarnessEvent) => void>();
  private readonly questions = new Map<string, ReplyToQuestion>();
  private turn?: ActiveTurn | undefined;
  private closedEvent?: Extract<HarnessEvent, { type: "session.closed" }> | undefined;
  private closing = false;
  private nextQuestion = 0;
  private nextPrompt = 0;
  private systemPrompt?: string | undefined;

  constructor(
    private readonly client: AcpStdio,
    readonly id: string,
    readonly providerSessionId: string,
    private readonly fullPermissions: boolean,
    systemPrompt: string | undefined,
    private readonly promptTimeoutMs: number,
    private readonly cancelSettleGraceMs: number,
  ) {
    this.systemPrompt = systemPrompt?.trim() ? systemPrompt : undefined;
    void client.closed.then(({ reason, unexpected }) => {
      this.closedEvent = { type: "session.closed", reason: reason.message, unexpected };
      this.cancelQuestions();
      if (unexpected && this.turn) this.failTurn(this.turn, reason);
      this.emit(this.closedEvent);
      this.listeners.clear();
    });
  }

  events(listener: (event: HarnessEvent) => void): () => void {
    // A closed session is silent: its one session.closed already went to the listeners it had.
    if (this.closedEvent) return () => undefined;
    this.listeners.add(listener);
    listener({ type: "session.ready", providerSessionId: this.providerSessionId });
    return () => this.listeners.delete(listener);
  }

  async startTurn(input: HarnessTurnInput): Promise<void> {
    if (this.closing || this.closedEvent) throw new Error("Grok session is closed");
    if (this.turn) throw new Error("Grok already has an active turn");

    const turn: ActiveTurn = {
      id: input.turnId,
      promptId: `wildbots-${++this.nextPrompt}`,
      abort: new AbortController(),
      complete: deferred(),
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

    const prompt = [{ type: "text", text: input.text }, ...attachments];
    if (this.systemPrompt) prompt.unshift({ type: "text", text: this.systemPrompt });
    this.systemPrompt = undefined;
    turn.sent = true;
    const request = this.client.request(
      "session/prompt",
      {
        sessionId: this.providerSessionId,
        prompt,
        _meta: { promptId: turn.promptId, requestId: turn.promptId },
      },
      { timeoutMs: this.promptTimeoutMs, signal: turn.abort.signal },
    );
    void Promise.race([request, turn.complete.promise])
      .then((response) => this.completeTurn(turn, acpRecord(response)))
      .catch((error: unknown) => this.failTurn(turn, error));
  }

  async answerQuestion(requestId: string, answers: Record<string, string>): Promise<void> {
    const reply = this.questions.get(requestId);
    if (!reply) throw new Error(`Unknown Grok question request: ${requestId}`);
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
      .notify("session/cancel", {
        sessionId: this.providerSessionId,
        _meta: { cancelTrigger: "ctrl_c" },
      })
      .catch(() => undefined);
    this.cancelQuestions();
    await cancel;
    const unsettled = await acpCancelUnsettled(turn.settled.promise, this.cancelSettleGraceMs);
    if (!unsettled || this.turn !== turn) return;
    // Grok cannot respawn inside a session, so ignoring a cancel ends it. Marked as closing first,
    // so that nothing starts on it from the turn's last event.
    this.closing = true;
    this.clearTurn(turn);
    this.emit({
      type: "turn.completed",
      turnId: turn.id,
      text: turn.text.join(""),
      stopReason: "interrupted",
    });
    await this.client.close();
  }

  async close(): Promise<void> {
    this.closing = true;
    if (this.turn) this.clearTurn(this.turn);
    await this.client.close();
  }

  onRequest(method: string, value: unknown): unknown {
    const outer = acpRecord(value);
    const params = acpRecord(outer?.params) ?? outer;
    const turn = this.turn;
    const current = turn?.sent && !turn.cancelling && params?.sessionId === this.providerSessionId;
    if (method === "session/request_permission") {
      if (!current) return { outcome: ACP_CANCELLED };
      return acpPermissionOutcome(acpRecords(params?.options), this.fullPermissions);
    }
    const xai = XAI_QUESTIONS.has(method);
    if (!xai && method !== "session/request_user_input") return undefined;
    if (!current || !turn || !params) return ACP_CANCELLED;
    const questions = questionsFrom(params);
    if (questions.length === 0)
      throw new AcpRpcError(-32602, "Grok question request has no questions");
    const requestId = `question-${++this.nextQuestion}`;
    const pending = deferred<unknown>();
    this.questions.set(requestId, (answers) => {
      pending.resolve(
        answers === undefined ? ACP_CANCELLED : xai ? xaiAnswer(questions, answers) : { answers },
      );
    });
    this.emit({
      type: "question.asked",
      turnId: turn.id,
      requestId,
      title: acpString(params.title),
      prompt: acpString(params.prompt) ?? questions.map((question) => question.question).join("\n"),
      questions,
    });
    return pending.promise;
  }

  onNotification(method: string, value: unknown) {
    const params = acpRecord(value);
    const turn = this.turn;
    if (!turn?.sent || params?.sessionId !== this.providerSessionId) return;
    const update = acpRecord(params.update);
    const promptId = acpString(
      params.promptId ?? acpRecord(params._meta)?.promptId ?? update?.prompt_id ?? update?.promptId,
    );
    if (promptId && promptId !== turn.promptId) return;
    const extensionCompletion = XAI_PROMPT_COMPLETE.has(method);
    const matchedTurnUpdate =
      promptId === turn.promptId &&
      XAI_SESSION_UPDATES.has(method) &&
      update?.sessionUpdate === "turn_completed";
    if (extensionCompletion || matchedTurnUpdate) {
      turn.complete.resolve({
        stopReason: params.stopReason ?? update?.stop_reason ?? update?.stopReason,
        message: params.agentResult ?? update?.agent_result,
        usage: params.usage ?? update?.usage,
      });
      return;
    }
    if (method !== "session/update" || !update) return;
    const content = acpRecord(update.content);
    const delta = content?.type === "text" ? acpString(content.text) : undefined;
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
        if (!delta) return;
        turn.text.push(delta);
        this.emit({ type: "text.delta", turnId: turn.id, delta });
        break;
      case "agent_thought_chunk":
        if (delta) this.emit({ type: "reasoning.delta", turnId: turn.id, delta });
        break;
      case "tool_call":
      case "tool_call_update":
        this.toolUpdate(turn, update);
        break;
      case "usage_update":
        this.emitUsage(turn.id, update);
        break;
    }
  }

  private toolUpdate(turn: ActiveTurn, update: AcpObject) {
    const callId = acpString(update.toolCallId);
    if (!callId) return;
    const previous = turn.tools.get(callId);
    if (previous?.status === "completed" || previous?.status === "failed") return;
    const state = { ...previous, ...update };
    turn.tools.set(callId, state);
    const name = acpString(state.title ?? state.kind) ?? "Tool";
    if (!previous) {
      this.emit({
        type: "tool.started",
        turnId: turn.id,
        callId,
        name,
        arguments: acpFormatValue(state.rawInput),
      });
    }
    if (state.status !== "completed" && state.status !== "failed") {
      if (previous) this.emit({ type: "activity", turnId: turn.id });
      return;
    }
    const raw = acpRecord(state.rawOutput);
    const result = acpRecord(raw?.Result ?? raw?.result);
    const content = acpContentTexts(state.content);
    this.emit({
      type: "tool.completed",
      turnId: turn.id,
      callId,
      name,
      output:
        acpString(raw?.text ?? raw?.output_for_prompt ?? raw?.output ?? result?.output) ??
        (content.length ? content.join("\n") : acpFormatValue(state.rawOutput)),
      error: acpToolError(state, raw, "Grok"),
    });
  }

  private emitUsage(turnId: string, value: unknown) {
    const event = acpUsageEvent(turnId, value);
    const usage = acpRecord(value);
    const cached = acpTokenCount(usage?.cachedReadTokens);
    const ticks = acpTokenCount(usage?.costUsdTicks);
    if (!event && cached === undefined && ticks === undefined) return;
    // Grok includes cache reads in input. WildBots keeps cache writes in ordinary input.
    const report = event ?? { type: "usage.reported" as const, turnId };
    this.emit({
      ...report,
      ...(cached === undefined
        ? {}
        : {
            cachedInputTokens: cached,
            ...(event?.inputTokens === undefined
              ? {}
              : { inputTokens: Math.max(0, event.inputTokens - cached) }),
          }),
      ...(ticks === undefined ? {} : { cost: { usd: ticks / 1e10 } }),
    });
  }

  private completeTurn(turn: ActiveTurn, result?: AcpObject) {
    if (this.turn !== turn) return;
    const reason = acpString(result?.stopReason);
    this.emitUsage(turn.id, result?.usage ?? acpRecord(result?._meta)?.usage);
    switch (reason) {
      case "cancelled":
      case "end_turn":
      case "max_tokens":
      case "max_turn_requests":
        this.clearTurn(turn);
        this.emit({
          type: "turn.completed",
          turnId: turn.id,
          text: turn.text.join(""),
          stopReason: reason === "cancelled" ? "interrupted" : "end_turn",
        });
        break;
      case undefined:
      default:
        this.failTurn(
          turn,
          acpString(result?.message) ?? `Grok stopped the turn: ${reason ?? "missing stop reason"}`,
        );
    }
  }

  private failTurn(turn: ActiveTurn, error: unknown) {
    if (this.turn !== turn) return;
    this.clearTurn(turn);
    this.emit({
      type: "turn.failed",
      turnId: turn.id,
      message: acpErrorMessage(error),
    });
  }

  private clearTurn(turn: ActiveTurn) {
    this.turn = undefined;
    turn.abort.abort();
    turn.settled.resolve();
    this.cancelQuestions();
  }

  private cancelQuestions() {
    for (const reply of this.questions.values()) reply();
    this.questions.clear();
  }

  private emit(event: HarnessEvent) {
    for (const listener of this.listeners) deliverHarnessEvent(listener, event);
  }
}

/** Launch options for a session that only reads its prompt. */
const NO_TOOLS_ARGS = [
  "--disallowed-tools",
  [
    "run_terminal_cmd",
    "read_file",
    "list_dir",
    "grep",
    "search_replace",
    "write",
    "Delete",
    "EditNotebook",
    "web_search",
    "web_fetch",
    "monitor",
    "Agent",
    "image_gen",
    "image_edit",
    "image_to_video",
    "reference_to_video",
    "AskUserQuestion",
    "CallMcpTool",
  ].join(","),
  "--disable-web-search",
  "--no-memory",
  "--no-subagents",
];

export function createGrokDriver(options: GrokDriverOptions = {}): HarnessDriver {
  const command = options.command ?? "grok";
  const modelCache = createModelCache<ModelProvider[]>({
    ttlMs: options.modelCacheTtlMs,
    now: options.now,
  });
  const args = (tail: string[]) => [...(options.args ?? []), "--no-auto-update", ...tail];
  const environment = (sessionEnv?: Record<string, string>, unsetEnv?: readonly string[]) =>
    childEnv({
      driver: "grok",
      configured: options.env,
      unset: unsetEnv,
      values: sessionEnv,
    }).with({ GROK_DISABLE_AUTOUPDATER: "1" });
  const accountCommand = (osUser: string, ...tail: string[]) => ({
    command,
    osUser,
    args: args(tail),
    env: { GROK_DISABLE_AUTOUPDATER: "1" },
  });
  function authClient(ctx?: HarnessAuthContext) {
    const osUser = otherHarnessUser(ctx?.osUser);
    if (osUser && !options.allowUserSwitch) throw new Error("Grok account switching is disabled.");
    return new AcpStdio({
      command,
      args: sessionArgs(false),
      env: osUser
        ? childEnv({ inherit: "nothing", values: { GROK_DISABLE_AUTOUPDATER: "1" } })
        : environment(ctx?.env, ctx?.unsetEnv),
      ...(osUser ? { osUser, cwd: "/" } : {}),
      requestTimeoutMs: options.requestTimeoutMs,
    });
  }
  /** Grok reports its default sign-in method during the ACP handshake. */
  async function authStatus(ctx?: HarnessAuthContext): Promise<HarnessAuthStatus> {
    const client = authClient(ctx);
    try {
      return grokAuth(await initialize(client), ctx);
    } catch (error) {
      return { state: "unavailable", detail: acpErrorMessage(error) };
    } finally {
      await client.close();
    }
  }
  const sessionArgs = (fullPermissions: boolean, noTools = false) =>
    args([
      ...(noTools ? NO_TOOLS_ARGS : []),
      ...(fullPermissions ? [] : ["--permission-mode", "default"]),
      "agent",
      "stdio",
    ]);

  return {
    id: "grok",
    displayName: "Grok",
    capabilities: {
      nativeSteering: false,
      resumable: true,
      supportsMcp: true,
      supportsImages: true,
      supportsReasoning: true,
      supportsSpeed: false,
    },
    probe() {
      return probeCliVersion({
        command,
        args: args(["--version"]),
        env: environment(),
        timeoutMs: options.probeTimeoutMs ?? 10_000,
        maxBytes: 4096,
        label: "Grok",
        unsupportedVersion: (version) => unsupportedCliVersion("grok", version),
        streams: "both",
        parseVersion: (output) => /\b\d+\.\d+\.\d+(?:-[\w.-]+)?\b/.exec(output)?.[0],
        messages: {
          missing: "Grok CLI is missing or not on PATH",
          timeout: "Grok version probe timed out",
          noVersion: "Grok returned no version",
          error: (error) => acpErrorMessage(error),
        },
      });
    },
    listModels(ctx?: HarnessAuthContext): Promise<ModelProvider[]> {
      return modelCache.get(ctx?.cacheKey ?? "", async () => {
        const client = authClient(ctx);
        let authenticated = false;
        let warning: string | undefined;
        const models: ModelProvider["models"] = [];
        try {
          const response = await initialize(client);
          const meta = acpRecord(response._meta);
          const auth = grokAuth(response, ctx);
          authenticated = auth.state === "connected";
          if (auth.state === "unavailable") warning = auth.detail;
          const modelState = acpRecord(response.models ?? meta?.modelState);
          for (const model of acpRecords(modelState?.availableModels)) {
            const id = acpString(model.modelId);
            if (!id) continue;
            const info = acpRecord(model._meta);
            const options = acpRecords(info?.reasoningEfforts);
            const levels = reasoningLevels.filter((level) =>
              options.some((option) => (option.value ?? option.id) === level),
            );
            const preferred = levels.find((level) => level === info?.reasoningEffort);
            models.push({
              id,
              name: acpString(model.name) ?? id,
              available: true,
              ...(levels.length
                ? { reasoning: { levels, ...(preferred ? { default: preferred } : {}) } }
                : {}),
            });
          }
        } catch (error) {
          warning = acpErrorMessage(error);
        } finally {
          await client.close();
        }
        if (models.length === 0)
          models.push({ id: DEFAULT_MODEL, name: "Grok Build", available: !warning });
        const providers: ModelProvider[] = [
          {
            id: "grok",
            name: "Grok",
            authenticated,
            models,
            ...(warning !== undefined ? { warning } : {}),
          },
        ];
        return { value: providers, cacheable: authenticated && !warning };
      });
    },
    invalidateModels(cacheKey) {
      modelCache.invalidate(cacheKey);
    },
    auth: {
      status: authStatus,
      async validateKey(key, signal) {
        const result = await checkVendorKey("xai", key, signal);
        return result.state === "connected" ? authStatus({ env: { XAI_API_KEY: key } }) : result;
      },
    },
    ...(options.allowUserSwitch
      ? {
          accountAuth: {
            status: authStatus,
            startLogin: (ctx) =>
              startBrowserLogin({
                ...accountCommand(ctx.osUser, "login", "--device-auth"),
                signInUrl: (url) => {
                  // Unified Grok uses Cursor's CLI challenge. Do not forward other login redirects.
                  if (
                    url.origin !== "https://cursor.com" ||
                    url.pathname !== "/api/auth/login" ||
                    url.username ||
                    url.password
                  )
                    return false;
                  const redirect = url.searchParams.get("redirect_uri");
                  if (!redirect?.startsWith("/loginDeepControl?")) return false;
                  const params = new URL(redirect, url.origin).searchParams;
                  return (
                    params.get("redirectTarget") === "cli" &&
                    !!params.get("challenge") &&
                    !!params.get("uuid")
                  );
                },
                status: () => authStatus(ctx),
              }),
            async logout(ctx) {
              const result = await runAsAccount(accountCommand(ctx.osUser, "logout"));
              if (result.code !== 0) throw new Error("Grok could not sign out of this account.");
            },
          },
        }
      : {}),
    async openSession(spec) {
      const otherUser = otherHarnessUser(spec.osUser);
      if (otherUser && !options.allowUserSwitch) {
        throw new Error(`Grok must be launched by the session's OS user: ${spec.osUser}`);
      }
      const mcpServers = (spec.mcpServers ?? []).map((server) => acpMcpServer(server, "Grok"));
      // Cross-user spawns must never inherit ambient server environment variables.
      const env = otherUser
        ? childEnv({
            inherit: "nothing",
            values: { ...spec.env, GROK_DISABLE_AUTOUPDATER: "1" },
          })
        : environment(spec.env, spec.unsetEnv);
      let session: GrokSession | undefined;
      const client = new AcpStdio({
        command,
        args: sessionArgs(spec.fullPermissions, spec.noTools),
        cwd: spec.cwd,
        env,
        ...(otherUser ? { osUser: otherUser } : {}),
        requestTimeoutMs: options.requestTimeoutMs,
        onNotification: (method, params) => session?.onNotification(method, params),
        onRequest: (method, params) =>
          session
            ? session.onRequest(method, params)
            : method === "session/request_permission"
              ? { outcome: ACP_CANCELLED }
              : undefined,
      });
      try {
        const initialized = await initialize(client);
        const setup = await setupSession(client, initialized, spec, mcpServers, env);
        const providerSessionId = spec.resumeSessionId ?? acpString(setup.sessionId);
        if (!providerSessionId) throw new Error("Grok did not return an ACP session ID");
        await configureSession(client, providerSessionId, setup, initialized, spec);
        session = new GrokSession(
          client,
          spec.sessionKey,
          providerSessionId,
          spec.fullPermissions,
          spec.systemPrompt,
          options.promptTimeoutMs ?? ACP_PROMPT_TIMEOUT_MS,
          options.cancelSettleGraceMs ?? ACP_CANCEL_SETTLE_GRACE_MS,
        );
        return session;
      } catch (error) {
        await client.close();
        throw error;
      }
    },
  };
}
