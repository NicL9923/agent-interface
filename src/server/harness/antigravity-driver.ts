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

import { execFile } from "node:child_process";
import { constants as fsConstants, mkdirSync } from "node:fs";
import { mkdtemp, open, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { reasoningLevels, type ModelProvider } from "../../shared/types.js";
import {
  ACP_CANCELLED,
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
import { createCrossUserStagingDir, otherHarnessUser } from "./process-spawn.js";
import { AcpRpcError, AcpStdio, acpRecord, deferred } from "./json-rpc-stdio.js";
import { createModelCache } from "./model-cache.js";
import {
  parseAntigravityResetAt,
  recordAntigravityQuotaHit,
  watchAntigravityPromptOutcome,
  type AntigravityTurnFailure,
} from "./antigravity-outcome.js";
import { checkVendorKey, isQuotaOrRateLimitMessage, reasoningInfo } from "./driver.js";
import type {
  HarnessAuthContext,
  HarnessDriver,
  HarnessEvent,
  HarnessQuestion,
  HarnessSession,
  HarnessSessionSpec,
  HarnessTurnInput,
} from "./driver.js";

const exec = promisify(execFile);
const DEFAULT_MODEL = "gemini-4-neon";
const DEFAULT_MODEL_NAME = "Gemini 4 Neon";
const DEFAULT_MAX_RATE_LIMIT_RETRIES = 2;
const DEFAULT_LOG_POLL_INTERVAL_MS = 500;
const MAX_LOG_CHUNK_BYTES = 64 * 1024;
const INLINE_ERROR_BANNER = /^⚠\uFE0F?\s+(.+)$/s;
const INLINE_ERROR_DETAIL =
  /^(?:UNAVAILABLE|INTERNAL|DEADLINE_EXCEEDED|PERMISSION_DENIED|UNAUTHENTICATED|FAILED_PRECONDITION|ABORTED|INVALID_ARGUMENT|DATA_LOSS|OVERLOADED)\b|\(code\s+(?:4\d\d|5\d\d)\)|\bHTTP\s+(?:4\d\d|5\d\d)\b/i;
const RETRY_QUOTA_LINE =
  /Run:\s+attempt\s+(\d+)\s+failed\s+\(.*(?:ResourceExhausted|RESOURCE_EXHAUSTED|HTTP\s+429|code\s+429).*?\),\s*retrying\s+in\b/i;
const MINIMUM_VERSION = [1, 5, 0] as const;
const OPEN_MODEL_ACCESS_VERSION = [1, 5, 1] as const;
const REMOVED_ENV_KEYS = new Set([
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  "GOOGLE_CLOUD_QUOTA_PROJECT",
  "GOOGLE_GENAI_USE_VERTEXAI",
  "GCLOUD_PROJECT",
  "CLOUDSDK_CORE_PROJECT",
  "AGY_ACP_CCPA_PROJECT",
  "AGY_ACP_ENABLE_OAUTH",
  "DISPLAY",
  "WAYLAND_DISPLAY",
]);

export interface AntigravityDriverOptions {
  command?: string;
  /** Prefix arguments for a launcher (such as `node mock-acp.mjs`). Antigravity args follow. */
  args?: readonly string[];
  /** Directory storing Antigravity ACP profile and OAuth state (`--gemini-dir`). Defaults to `~/.gemini`. */
  geminiDir?: string;
  env?: NodeJS.ProcessEnv;
  probeTimeoutMs?: number;
  requestTimeoutMs?: number;
  /** Opt in to spawning sessions under another Unix user via `sudo -n -u <osUser>`. Default false. */
  allowUserSwitch?: boolean;
  promptTimeoutMs?: number;
  /** How long a discovered model catalog stays cached. Default 5 minutes. */
  modelCacheTtlMs?: number;
  /** Clock for model cache expiry. Defaults to `Date.now`. */
  now?: () => number;
  /** Fail fast after this many HTTP 429 / RESOURCE_EXHAUSTED retry attempts logged by `agy acp` before any output. Default 2 (0 disables). */
  maxRateLimitRetries?: number;
  /** Poll interval (ms) for checking the per-session ACP log during silent turns. Default 500ms. */
  logPollIntervalMs?: number;
}

/** Default Antigravity profile directory (`WILDBOTS_ANTIGRAVITY_GEMINI_DIR`, `GEMINI_HOME`, or `~/.gemini`). */
export function defaultAntigravityProfileDir(env: NodeJS.ProcessEnv = process.env): string {
  return (
    env.WILDBOTS_ANTIGRAVITY_GEMINI_DIR?.trim() ||
    env.GEMINI_HOME?.trim() ||
    join(homedir(), ".gemini")
  );
}

/**
 * Antigravity ACP surfaces exhausted upstream errors (such as HTTP 429 RESOURCE_EXHAUSTED)
 * as a single `⚠ ...` assistant message chunk followed by `stopReason: "end_turn"` instead of
 * rejecting `session/prompt`. Recognize those banners so the runtime fails the turn and falls back.
 */
export function extractAntigravityInlineError(text: string): string | undefined {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 512 || trimmed.includes("\n\n")) return undefined;
  const match = INLINE_ERROR_BANNER.exec(trimmed);
  if (!match) return undefined;
  const detail = match[1]!.trim();
  if (!detail || (!INLINE_ERROR_DETAIL.test(detail) && !isQuotaOrRateLimitMessage(detail)))
    return undefined;
  return detail;
}

function parseVersion(version: string | undefined): [number, number, number] | undefined {
  const match = /\b(\d+)\.(\d+)\.(\d+)/.exec(version?.trim() ?? "");
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
}

function compareVersions(
  left: readonly [number, number, number],
  right: readonly [number, number, number],
): number {
  for (let index = 0; index < 3; index++) {
    const diff = left[index]! - right[index]!;
    if (diff !== 0) return diff;
  }
  return 0;
}

function supportsSystemPromptAppend(initialized: AcpObject): boolean {
  const capabilities = acpRecord(initialized.agentCapabilities);
  const meta = acpRecord(capabilities?._meta);
  const antigravity = acpRecord(meta?.antigravity);
  const systemPrompt = acpRecord(antigravity?.systemPrompt);
  return systemPrompt?.append === true;
}

async function initialize(client: AcpStdio, version?: string) {
  const parsed = parseVersion(version);
  const clientInfo =
    parsed === undefined || compareVersions(parsed, OPEN_MODEL_ACCESS_VERSION) >= 0
      ? { name: "wildbots", title: "WildBots", version: "0.1.0" }
      : { name: "zed", version: "0.0.0" };
  const response = acpRecord(
    await client.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
      clientInfo,
    }),
  );
  if (response?.protocolVersion !== 1 && response?.protocolVersion !== 2) {
    throw new Error(
      `Antigravity returned an unsupported ACP protocol version: ${String(response?.protocolVersion)}`,
    );
  }
  return response;
}

async function authenticate(
  client: AcpStdio,
  initialized: AcpObject,
  apiKey: string | undefined,
): Promise<void> {
  const methodId = apiKey ? "gemini-api-key" : "oauth-personal";
  const methods = acpRecords(initialized.authMethods);
  if (methods.length > 0 && !methods.some((entry) => entry.id === methodId)) return;
  await client.request("authenticate", { methodId });
}

async function setupSession(
  client: AcpStdio,
  initialized: AcpObject,
  spec: HarnessSessionSpec,
  mcpServers: AcpObject[],
  apiKey: string | undefined,
): Promise<{ setup: AcpObject; systemPromptApplied: boolean }> {
  await authenticate(client, initialized, apiKey);
  const appendPrompt =
    Boolean(spec.systemPrompt?.trim()) && supportsSystemPromptAppend(initialized);
  const meta = appendPrompt
    ? { _meta: { antigravity: { systemPrompt: { append: spec.systemPrompt!.trim() } } } }
    : {};
  const baseParams: AcpObject = { cwd: spec.cwd, mcpServers, ...meta };
  let result: unknown;
  if (spec.resumeSessionId) {
    // Prefer session/resume (agy 1.5+), falling back to session/load when the runtime lacks it.
    try {
      result = await client.request("session/resume", {
        ...baseParams,
        sessionId: spec.resumeSessionId,
      });
    } catch (error) {
      if (!isUnsupportedAcpOption(error)) throw error;
      result = await client.request("session/load", {
        ...baseParams,
        sessionId: spec.resumeSessionId,
      });
    }
  } else {
    result = await client.request("session/new", baseParams);
  }
  return { setup: acpRecord(result) ?? {}, systemPromptApplied: appendPrompt };
}

async function configureSession(
  client: AcpStdio,
  sessionId: string,
  setup: AcpObject,
  spec: HarnessSessionSpec,
) {
  let options = acpRecords(setup.configOptions);
  const modelOption = acpFindConfig(options, "model", ["model"]);
  const models = acpRecord(setup.models);
  const selected = spec.model.trim();
  const currentModel = acpString(modelOption?.currentValue ?? models?.currentModelId);
  const model = selected || currentModel;
  const effort = spec.reasoning?.trim();

  if (model && model !== currentModel) {
    const listedModels = acpAdvertisedValues(modelOption?.options)
      .map((option) => acpString(option.value))
      .filter((value): value is string => Boolean(value));
    const isLegacyFamily =
      !listedModels.includes(model) &&
      listedModels.some((family) => model.startsWith(`${family}-`));
    if (modelOption && isLegacyFamily) {
      try {
        const response = acpRecord(
          await client.request("session/set_config_option", {
            sessionId,
            configId: modelOption.id,
            value: model,
          }),
        );
        if (Array.isArray(response?.configOptions)) options = acpRecords(response.configOptions);
      } catch (error) {
        if (!isUnsupportedAcpOption(error)) throw error;
      }
    } else {
      try {
        await client.request("session/set_model", { sessionId, modelId: model });
      } catch (error) {
        if (!modelOption || !isUnsupportedAcpOption(error)) throw error;
        const response = acpRecord(
          await client.request("session/set_config_option", {
            sessionId,
            configId: modelOption.id,
            value: model,
          }),
        );
        if (Array.isArray(response?.configOptions)) options = acpRecords(response.configOptions);
      }
    }
  }

  const effortOption = acpFindConfig(options, "thought_level", [
    "thought_level",
    "reasoning_effort",
  ]);
  if (
    effortOption &&
    effort &&
    effort !== "none" &&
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
}

interface ActiveTurn {
  id: string;
  abort: AbortController;
  tools: Map<string, AcpObject>;
  text: string[];
  pendingText: string;
  streamed: boolean;
  sent: boolean;
  cancelling: boolean;
  logWatcher?: ReturnType<typeof setInterval>;
  logOffset: number;
  logRemainder: string;
  rateLimitRetries: number;
  checkOutcome?: (stopReason: string | undefined) => Promise<AntigravityTurnFailure | undefined>;
}

type ReplyToQuestion = (answers?: Record<string, string>) => void;

function isInteractionRequest(params: AcpObject | undefined): boolean {
  const toolCall = acpRecord(params?.toolCall);
  const id = acpString(toolCall?.toolCallId);
  return id !== undefined && id.startsWith("interaction_");
}

function questionFromPermission(params: AcpObject): {
  question: HarnessQuestion;
  options: AcpObject[];
} | null {
  const toolCall = acpRecord(params.toolCall);
  const id = acpString(toolCall?.toolCallId);
  const options = acpRecords(params.options).filter(
    (option) => typeof option.optionId === "string" && option.optionId.trim().length > 0,
  );
  if (!id || options.length === 0) return null;
  const prompt = acpString(toolCall?.title)?.trim() || "Choose an option.";
  return {
    question: {
      id,
      header: "Question",
      question: prompt,
      options: options.map((option) => acpString(option.name)?.trim() || String(option.optionId)),
      multiple: false,
    },
    options,
  };
}

function matchPermissionOption(
  options: AcpObject[],
  questionId: string,
  answers: Record<string, string>,
): AcpObject {
  const raw = Object.hasOwn(answers, questionId)
    ? acpString(answers[questionId])?.trim()
    : Object.values(answers)
        .map((value) => acpString(value)?.trim())
        .find(Boolean);
  if (!raw) return { outcome: ACP_CANCELLED };
  const exactId = options.find((option) => option.optionId === raw);
  if (exactId) return { outcome: { outcome: "selected", optionId: exactId.optionId } };
  const byLabel = options.find(
    (option) => (acpString(option.name)?.trim() || String(option.optionId)) === raw,
  );
  if (byLabel) return { outcome: { outcome: "selected", optionId: byLabel.optionId } };
  return { outcome: ACP_CANCELLED };
}

function modelsFromSetup(setup: AcpObject): ModelProvider["models"] {
  const seen = new Set<string>();
  const models: ModelProvider["models"] = [];
  const options = acpRecords(setup.configOptions);
  const modelOption = acpFindConfig(options, "model", ["model"]);
  // The session advertises one thought level list for whichever model it runs.
  const effortOption = acpFindConfig(options, "thought_level", [
    "thought_level",
    "reasoning_effort",
  ]);
  const reasoning = reasoningInfo(
    acpAdvertisedValues(effortOption?.options).flatMap(
      (option) => reasoningLevels.find((level) => level === acpString(option.value)) ?? [],
    ),
  );
  const info = (id: string, name: string) => ({
    id,
    name,
    available: true,
    ...(reasoning ? { reasoning } : {}),
  });
  for (const option of acpAdvertisedValues(modelOption?.options)) {
    const id = acpString(option.value);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    models.push(info(id, acpString(option.name) ?? id));
  }
  const modelState = acpRecord(setup.models);
  for (const entry of acpRecords(modelState?.availableModels)) {
    const id = acpString(entry.modelId);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    models.push(info(id, acpString(entry.name) ?? id));
  }
  return models;
}

class AntigravitySession implements HarnessSession {
  private readonly listeners = new Set<(event: HarnessEvent) => void>();
  private readonly questions = new Map<string, ReplyToQuestion>();
  private turn?: ActiveTurn;
  private closedEvent?: Extract<HarnessEvent, { type: "session.closed" }>;
  private closing = false;
  private nextQuestion = 0;
  private systemPrompt?: string;

  constructor(
    private readonly client: AcpStdio,
    readonly id: string,
    readonly providerSessionId: string,
    private readonly fullPermissions: boolean,
    systemPrompt: string | undefined,
    private readonly promptTimeoutMs: number,
    private readonly tempDir?: string,
    private readonly logFile?: string,
    private readonly maxRateLimitRetries = DEFAULT_MAX_RATE_LIMIT_RETRIES,
    private readonly logPollIntervalMs = DEFAULT_LOG_POLL_INTERVAL_MS,
    private readonly profileDir?: string,
  ) {
    this.systemPrompt = systemPrompt?.trim() ? systemPrompt.trim() : undefined;
    void client.closed.then(({ reason, unexpected }) => {
      this.closedEvent = { type: "session.closed", reason: reason.message, unexpected };
      this.cancelQuestions();
      if (unexpected && this.turn) this.failTurn(this.turn, reason, false);
      this.emit(this.closedEvent);
      this.listeners.clear();
      if (this.tempDir) {
        void rm(this.tempDir, { recursive: true, force: true }).catch(() => undefined);
      }
    });
  }

  events(listener: (event: HarnessEvent) => void): () => void {
    if (this.closedEvent) return () => undefined;
    this.listeners.add(listener);
    listener({ type: "session.ready", providerSessionId: this.providerSessionId });
    return () => this.listeners.delete(listener);
  }

  async startTurn(input: HarnessTurnInput): Promise<void> {
    if (this.closing || this.closedEvent) throw new Error("Antigravity session is closed");
    if (this.turn) throw new Error("Antigravity already has an active turn");

    const turn: ActiveTurn = {
      id: input.turnId,
      abort: new AbortController(),
      tools: new Map(),
      text: [],
      pendingText: "",
      streamed: false,
      sent: false,
      cancelling: false,
      logOffset: 0,
      logRemainder: "",
      rateLimitRetries: 0,
    };
    this.turn = turn;
    this.emit({ type: "turn.started", turnId: turn.id });
    let attachments: AcpObject[];
    let initialLogOffset = 0;
    let checkOutcome:
      | ((stopReason: string | undefined) => Promise<AntigravityTurnFailure | undefined>)
      | undefined;
    try {
      [attachments, initialLogOffset, checkOutcome] = await Promise.all([
        Promise.all((input.attachments ?? []).map(acpAttachmentBlock)),
        this.logFile
          ? open(
              this.logFile,
              fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
            )
              .then(async (handle) => {
                try {
                  const info = await handle.stat();
                  return info.isFile() ? info.size : 0;
                } finally {
                  await handle.close();
                }
              })
              .catch(() => 0)
          : Promise.resolve(0),
        watchAntigravityPromptOutcome(this.profileDir, this.providerSessionId),
      ]);
    } catch (error) {
      this.failTurn(turn, error, true);
      return;
    }
    if (this.turn !== turn || this.closing || this.closedEvent) return;
    turn.logOffset = initialLogOffset;
    turn.checkOutcome = checkOutcome;

    const prompt = [{ type: "text", text: input.text }, ...attachments];
    if (this.systemPrompt) prompt.unshift({ type: "text", text: this.systemPrompt });
    this.systemPrompt = undefined;
    turn.sent = true;
    this.startLogWatch(turn);
    const request = this.client.request(
      "session/prompt",
      { sessionId: this.providerSessionId, prompt },
      { timeoutMs: this.promptTimeoutMs, signal: turn.abort.signal },
    );
    void request
      .then((response) => this.completeTurn(turn, acpRecord(response)))
      .catch((error: unknown) => this.failTurn(turn, error, error instanceof AcpRpcError));
  }

  async answerQuestion(requestId: string, answers: Record<string, string>): Promise<void> {
    const reply = this.questions.get(requestId);
    if (!reply) throw new Error(`Unknown Antigravity question request: ${requestId}`);
    this.questions.delete(requestId);
    reply(answers);
  }

  async interrupt(turnId?: string): Promise<void> {
    const turn = this.turn;
    if (!turn || turn.cancelling || (turnId !== undefined && turnId !== turn.id)) return;
    turn.cancelling = true;
    this.stopLogWatch(turn);
    if (!turn.sent) {
      await this.completeTurn(turn, { stopReason: "cancelled" });
      return;
    }
    const cancel = this.client.notify("session/cancel", { sessionId: this.providerSessionId });
    this.cancelQuestions();
    await cancel;
  }

  async close(): Promise<void> {
    this.closing = true;
    if (this.turn) this.clearTurn(this.turn);
    await this.client.close();
    if (this.tempDir) {
      await rm(this.tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  onRequest(method: string, value: unknown): unknown {
    const params = acpRecord(value);
    const turn = this.turn;
    const current = turn?.sent && !turn.cancelling && params?.sessionId === this.providerSessionId;
    if (method !== "session/request_permission") return undefined;
    if (!current || !turn || !params) return { outcome: ACP_CANCELLED };
    if (isInteractionRequest(params)) {
      const parsed = questionFromPermission(params);
      if (!parsed) return { outcome: ACP_CANCELLED };
      const requestId = `question-${++this.nextQuestion}`;
      const pending = deferred<unknown>();
      this.questions.set(requestId, (answers) => {
        pending.resolve(
          answers === undefined
            ? { outcome: ACP_CANCELLED }
            : matchPermissionOption(parsed.options, parsed.question.id, answers),
        );
      });
      this.emit({
        type: "question.asked",
        turnId: turn.id,
        requestId,
        title: "Question",
        prompt: parsed.question.question,
        questions: [parsed.question],
      });
      return pending.promise;
    }
    return acpPermissionOutcome(acpRecords(params.options), this.fullPermissions);
  }

  onNotification(method: string, value: unknown) {
    if (method !== "session/update") return;
    const params = acpRecord(value);
    const turn = this.turn;
    if (!turn?.sent || params?.sessionId !== this.providerSessionId) return;
    const update = acpRecord(params.update);
    if (!update) return;
    const content = acpRecord(update.content);
    const delta = content?.type === "text" ? acpString(content.text) : undefined;
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
        if (!delta) return;
        this.handleMessageChunk(turn, delta);
        break;
      case "agent_thought_chunk":
        if (delta) {
          this.stopLogWatch(turn);
          this.emit({ type: "reasoning.delta", turnId: turn.id, delta });
        }
        break;
      case "tool_call":
      case "tool_call_update":
        this.stopLogWatch(turn);
        this.flushPendingText(turn);
        this.toolUpdate(turn, update);
        break;
      case "usage_update":
        this.emitUsage(turn.id, update);
        break;
    }
  }

  private handleMessageChunk(turn: ActiveTurn, delta: string) {
    turn.text.push(delta);
    if (turn.streamed) {
      this.emit({ type: "text.delta", turnId: turn.id, delta });
      return;
    }
    turn.pendingText += delta;
    const trimmed = turn.pendingText.trimStart();
    if (!trimmed) return;
    if (
      !trimmed.startsWith("⚠") ||
      trimmed.length > 512 ||
      trimmed.includes("\n\n") ||
      trimmed.split("\n").length > 2
    ) {
      this.flushPendingText(turn);
    }
  }

  private flushPendingText(turn: ActiveTurn) {
    if (turn.streamed || !turn.pendingText) return;
    const delta = turn.pendingText;
    turn.pendingText = "";
    turn.streamed = true;
    this.stopLogWatch(turn);
    this.emit({ type: "text.delta", turnId: turn.id, delta });
  }

  private startLogWatch(turn: ActiveTurn) {
    if (!this.logFile || this.maxRateLimitRetries <= 0) return;
    let polling = false;
    const poll = async () => {
      if (
        polling ||
        this.turn !== turn ||
        turn.cancelling ||
        turn.streamed ||
        turn.tools.size > 0
      ) {
        if (this.turn !== turn || turn.streamed || turn.tools.size > 0) {
          this.stopLogWatch(turn);
        }
        return;
      }
      polling = true;
      try {
        const handle = await open(
          this.logFile!,
          fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
        ).catch(() => undefined);
        if (!handle) return;
        let chunk: string;
        try {
          const info = await handle.stat();
          if (!info.isFile() || info.size <= turn.logOffset) return;
          const toRead = Math.min(info.size - turn.logOffset, MAX_LOG_CHUNK_BYTES);
          const buffer = Buffer.allocUnsafe(toRead);
          const { bytesRead } = await handle.read(buffer, 0, toRead, turn.logOffset);
          turn.logOffset += bytesRead;
          chunk = buffer.toString("utf8", 0, bytesRead);
        } finally {
          await handle.close();
        }
        if (this.turn !== turn || turn.cancelling || turn.streamed || turn.tools.size > 0) {
          this.stopLogWatch(turn);
          return;
        }
        const combined = turn.logRemainder + chunk;
        const lines = combined.split("\n");
        turn.logRemainder = lines.pop() ?? "";
        for (const line of lines) {
          const match = RETRY_QUOTA_LINE.exec(line);
          if (!match) continue;
          const attempt = Number(match[1]);
          turn.rateLimitRetries = Math.max(
            turn.rateLimitRetries + 1,
            Number.isFinite(attempt) ? attempt : 0,
          );
          if (turn.rateLimitRetries >= this.maxRateLimitRetries) {
            this.stopLogWatch(turn);
            void this.client
              .notify("session/cancel", { sessionId: this.providerSessionId })
              .catch(() => undefined);
            this.failTurn(
              turn,
              "RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).",
              true,
            );
            return;
          }
        }
      } catch {
        // Best-effort log tailing; inline error detection remains the fallback.
      } finally {
        polling = false;
      }
    };
    turn.logWatcher = setInterval(() => {
      void poll();
    }, this.logPollIntervalMs);
    turn.logWatcher.unref?.();
  }

  private stopLogWatch(turn: ActiveTurn) {
    if (!turn.logWatcher) return;
    clearInterval(turn.logWatcher);
    turn.logWatcher = undefined;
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
    if (state.status !== "completed" && state.status !== "failed") return;
    const raw = acpRecord(state.rawOutput);
    const content = acpContentTexts(state.content);
    this.emit({
      type: "tool.completed",
      turnId: turn.id,
      callId,
      name,
      output:
        acpString(
          raw?.combinedOutput ??
            raw?.combined_output ??
            raw?.text ??
            raw?.output ??
            state.rawOutput,
        ) ?? (content.length ? content.join("\n") : acpFormatValue(state.rawOutput)),
      error:
        state.status === "failed"
          ? (acpString(state.error ?? raw?.error) ?? "Antigravity tool failed")
          : undefined,
    });
  }

  private emitUsage(turnId: string, value: unknown) {
    const event = acpUsageEvent(turnId, value);
    if (event) this.emit(event);
  }

  private async completeTurn(turn: ActiveTurn, result?: AcpObject) {
    if (this.turn !== turn) return;
    const reason = acpString(result?.stopReason);
    this.emitUsage(turn.id, result?.usage ?? acpRecord(result?._meta)?.usage);
    switch (reason) {
      case "cancelled":
        if (
          !turn.streamed &&
          turn.pendingText &&
          !extractAntigravityInlineError(turn.pendingText)
        ) {
          this.flushPendingText(turn);
        }
        this.clearTurn(turn);
        this.emit({
          type: "turn.completed",
          turnId: turn.id,
          text: turn.streamed ? turn.text.join("") : "",
          stopReason: "interrupted",
        });
        break;
      case "refusal":
      case "end_turn":
      case "max_tokens":
      case "max_turn_requests": {
        const outcome = await turn.checkOutcome?.(reason).catch(() => undefined);
        if (this.turn !== turn) return;
        if (outcome) {
          if (outcome.kind === "usage_limit" && this.profileDir) {
            recordAntigravityQuotaHit(this.profileDir, {
              resetAt: outcome.resetAt,
              message: outcome.message,
            });
          }
          this.failTurn(turn, outcome.message, outcome.recoverable);
          if (outcome.brokenSession) {
            void this.client.close().catch(() => undefined);
          }
          return;
        }
        if (reason === "refusal") {
          const resetAt = parseAntigravityResetAt(turn.pendingText || turn.text.join(""));
          const message = "You have reached your Antigravity quota for this period.";
          if (this.profileDir) {
            recordAntigravityQuotaHit(this.profileDir, { resetAt, message });
          }
          this.failTurn(turn, message, true);
          return;
        }
        if (!turn.streamed && turn.pendingText) {
          const inlineError = extractAntigravityInlineError(turn.pendingText);
          if (inlineError) {
            const resetAt = parseAntigravityResetAt(inlineError);
            if (this.profileDir && isQuotaOrRateLimitMessage(inlineError)) {
              recordAntigravityQuotaHit(this.profileDir, { resetAt, message: inlineError });
            }
            this.failTurn(turn, inlineError, true);
            return;
          }
          this.flushPendingText(turn);
        }
        this.clearTurn(turn);
        this.emit({
          type: "turn.completed",
          turnId: turn.id,
          text: turn.text.join(""),
          stopReason: "end_turn",
        });
        break;
      }
      default:
        this.failTurn(
          turn,
          acpString(result?.message) ??
            `Antigravity stopped the turn: ${reason ?? "missing stop reason"}`,
          true,
        );
    }
  }

  private failTurn(turn: ActiveTurn, error: unknown, recoverable: boolean) {
    if (this.turn !== turn) return;
    this.clearTurn(turn);
    this.emit({
      type: "turn.failed",
      turnId: turn.id,
      message: acpErrorMessage(error),
      recoverable,
    });
  }

  private clearTurn(turn: ActiveTurn) {
    this.stopLogWatch(turn);
    this.turn = undefined;
    turn.abort.abort();
    this.cancelQuestions();
  }

  private cancelQuestions() {
    for (const reply of this.questions.values()) reply();
    this.questions.clear();
  }

  private emit(event: HarnessEvent) {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (error) {
        process.emitWarning(acpErrorMessage(error));
      }
    }
  }
}

export function createAntigravityDriver(options: AntigravityDriverOptions = {}): HarnessDriver {
  const command = options.command ?? "agy";
  const prefixArgs = [...(options.args ?? [])];
  const geminiDir =
    options.geminiDir ?? defaultAntigravityProfileDir({ ...process.env, ...options.env });
  const modelCache = createModelCache<ModelProvider[]>({
    ttlMs: options.modelCacheTtlMs,
    now: options.now,
  });
  let discoveredVersion: string | undefined;

  const buildEnv = (
    sessionEnv?: Record<string, string>,
    unsetEnv?: readonly string[],
  ): { env: NodeJS.ProcessEnv; apiKey?: string; profileDir: string } => {
    const merged: NodeJS.ProcessEnv = { ...process.env, ...options.env };
    const unset = new Set(unsetEnv);
    const clean: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(merged)) {
      if (!REMOVED_ENV_KEYS.has(key.toUpperCase()) && !unset.has(key)) clean[key] = value;
    }
    const apiKey = sessionEnv?.GEMINI_API_KEY?.trim() || undefined;
    const profileDir = sessionEnv?.GEMINI_HOME?.trim() || geminiDir;
    return {
      apiKey,
      profileDir,
      env: {
        ...clean,
        ...sessionEnv,
        ...(apiKey ? { GEMINI_API_KEY: apiKey } : {}),
        GEMINI_HOME: profileDir,
        AGY_ACP_FORCE_FILE_STORAGE: "1",
        AGY_CLI_DISABLE_AUTO_UPDATE: "1",
        PYTHONUNBUFFERED: "1",
        // agy 1.5+ keeps file-stored OAuth tokens when it sees SSH_CONNECTION, avoiding OS keyring issues on headless Linux.
        ...(apiKey ? {} : { SSH_CONNECTION: clean.SSH_CONNECTION || "127.0.0.1 0 127.0.0.1 0" }),
      },
    };
  };

  const acpArgs = (
    fullPermissions: boolean,
    logFile?: string,
    includeGeminiDir = true,
    dir = geminiDir,
  ) => [
    ...prefixArgs,
    "acp",
    ...(includeGeminiDir ? ["--gemini-dir", dir] : []),
    "--app-data-dir",
    "antigravity-acp",
    ...(logFile ? ["--log-file", logFile] : []),
    ...(fullPermissions ? ["--dangerously-skip-permissions"] : []),
  ];

  const ensureProfileDir = (dir = geminiDir) => {
    mkdirSync(join(dir, "antigravity-acp"), { recursive: true, mode: 0o700 });
  };

  return {
    id: "antigravity",
    displayName: "Antigravity",
    capabilities: {
      nativeSteering: false,
      resumable: true,
      supportsMcp: true,
      supportsImages: true,
      supportsReasoning: true,
      supportsSpeed: false,
    },
    async probe() {
      try {
        const { stdout, stderr } = await exec(command, [...prefixArgs, "--version"], {
          env: buildEnv().env,
          timeout: options.probeTimeoutMs ?? 10_000,
          killSignal: "SIGKILL",
          maxBuffer: 4096,
          windowsHide: true,
        });
        const version = /\b\d+\.\d+\.\d+(?:-[\w.-]+)?\b/.exec(`${stdout}\n${stderr}`)?.[0];
        if (!version) return { available: false, reason: "Antigravity CLI returned no version" };
        const parsed = parseVersion(version);
        if (parsed && compareVersions(parsed, MINIMUM_VERSION) < 0) {
          return {
            available: false,
            version,
            reason: `Antigravity CLI ${version} is too old; upgrade to 1.5.0 or newer.`,
          };
        }
        discoveredVersion = version;
        return { available: true, version };
      } catch (error) {
        const failure = error as NodeJS.ErrnoException & { killed?: boolean };
        const reason =
          failure.code === "ENOENT"
            ? "Antigravity CLI (agy) is missing or not on PATH"
            : failure.killed
              ? "Antigravity version probe timed out"
              : acpErrorMessage(error);
        return { available: false, reason };
      }
    },
    listModels(ctx?: HarnessAuthContext): Promise<ModelProvider[]> {
      return modelCache.get(ctx?.cacheKey ?? "", async () => {
        const scratch = await mkdtemp(join(tmpdir(), "wildbots-agy-models-"));
        const { env, apiKey, profileDir } = buildEnv(ctx?.env, ctx?.unsetEnv);
        ensureProfileDir(profileDir);
        const client = new AcpStdio({
          command,
          args: acpArgs(false, undefined, true, profileDir),
          cwd: scratch,
          env,
          requestTimeoutMs: options.requestTimeoutMs ?? 30_000,
        });
        let authenticated = false;
        let warning: string | undefined;
        let models: ModelProvider["models"] = [];
        try {
          const initialized = await initialize(client, discoveredVersion);
          const { setup } = await setupSession(
            client,
            initialized,
            {
              botId: "probe",
              sessionKey: "probe",
              cwd: scratch,
              model: DEFAULT_MODEL,
              fullPermissions: false,
            },
            [],
            apiKey,
          );
          authenticated = true;
          models = modelsFromSetup(setup);
        } catch (error) {
          warning = acpErrorMessage(error);
        } finally {
          await client.close().catch(() => undefined);
          await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
        }
        if (models.length === 0) {
          models = [{ id: DEFAULT_MODEL, name: DEFAULT_MODEL_NAME, available: authenticated }];
        }
        const providers: ModelProvider[] = [
          {
            id: "google",
            name: "Antigravity (Google)",
            aliases: ["antigravity"],
            authenticated,
            models,
            ...(warning ? { warning } : {}),
          },
        ];
        return { value: providers, cacheable: authenticated };
      });
    },
    invalidateModels(cacheKey) {
      modelCache.invalidate(cacheKey);
    },
    auth: {
      validateKey: (key, signal) => checkVendorKey("google", key, signal),
    },
    async openSession(spec) {
      const otherUser = otherHarnessUser(spec.osUser);
      if (otherUser && !options.allowUserSwitch) {
        throw new Error(`Antigravity must be launched by the session's OS user: ${spec.osUser}`);
      }
      const mcpServers = (spec.mcpServers ?? []).map((server) =>
        acpMcpServer(server, "Antigravity"),
      );
      let env: NodeJS.ProcessEnv;
      let apiKey: string | undefined;
      let profileDir: string | undefined;
      if (otherUser) {
        // Cross-user spawns must never inherit ambient server environment variables.
        apiKey = spec.env?.GEMINI_API_KEY?.trim() || undefined;
        env = {
          ...spec.env,
          ...(apiKey ? { GEMINI_API_KEY: apiKey } : {}),
          AGY_ACP_FORCE_FILE_STORAGE: "1",
          AGY_CLI_DISABLE_AUTO_UPDATE: "1",
          PYTHONUNBUFFERED: "1",
        };
      } else {
        ({ env, apiKey, profileDir } = buildEnv(spec.env, spec.unsetEnv));
        ensureProfileDir(profileDir);
      }
      // Service-owned 0o700 staging dir outside spec.cwd with a targeted ACL for otherUser.
      const sessionTempDir = otherUser
        ? await createCrossUserStagingDir("wildbots-agy-session-", otherUser, {
            writableByUser: true,
          })
        : await mkdtemp(join(tmpdir(), "wildbots-agy-session-"));
      const logFile = join(sessionTempDir, "acp.log");
      let session: AntigravitySession | undefined;
      const client = new AcpStdio({
        command,
        args: acpArgs(spec.fullPermissions, logFile, !otherUser, profileDir ?? geminiDir),
        cwd: spec.cwd,
        env,
        ...(otherUser ? { osUser: otherUser, headlessFileStorage: !apiKey } : {}),
        requestTimeoutMs: options.requestTimeoutMs ?? 30_000,
        onNotification: (method, params) => session?.onNotification(method, params),
        onRequest: (method, params) =>
          session
            ? session.onRequest(method, params)
            : method === "session/request_permission"
              ? { outcome: ACP_CANCELLED }
              : undefined,
      });
      try {
        const initialized = await initialize(client, discoveredVersion);
        const { setup, systemPromptApplied } = await setupSession(
          client,
          initialized,
          spec,
          mcpServers,
          apiKey,
        );
        const providerSessionId = spec.resumeSessionId ?? acpString(setup.sessionId);
        if (!providerSessionId) throw new Error("Antigravity did not return an ACP session ID");
        await configureSession(client, providerSessionId, setup, spec);
        session = new AntigravitySession(
          client,
          spec.sessionKey,
          providerSessionId,
          spec.fullPermissions,
          systemPromptApplied ? undefined : spec.systemPrompt,
          options.promptTimeoutMs ?? ACP_PROMPT_TIMEOUT_MS,
          sessionTempDir,
          logFile,
          options.maxRateLimitRetries ?? DEFAULT_MAX_RATE_LIMIT_RETRIES,
          options.logPollIntervalMs ?? DEFAULT_LOG_POLL_INTERVAL_MS,
          profileDir,
        );
        return session;
      } catch (error) {
        await client.close();
        await rm(sessionTempDir, { recursive: true, force: true }).catch(() => undefined);
        throw error;
      }
    },
  };
}
