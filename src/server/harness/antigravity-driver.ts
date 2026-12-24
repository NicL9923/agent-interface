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

import { constants as fsConstants, mkdirSync } from "node:fs";
import { mkdtemp, open, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { reasoningLevels, type ModelProvider } from "../../shared/types.js";
import {
  ACP_CANCEL_SETTLE_GRACE_MS,
  ACP_CANCELLED,
  acpCancelUnsettled,
  acpToolError,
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
import { childEnv, type ChildEnv } from "../child-env.js";
import { execFileAsync } from "../child-process.js";
import { createCrossUserStagingDir, otherHarnessUser } from "./process-spawn.js";
import { runAsAccount, startPasteCodeLogin } from "./account-login.js";
import { AcpRpcError, AcpStdio, acpRecord, deferred } from "./json-rpc-stdio.js";
import { createModelCache } from "./model-cache.js";
import {
  parseAntigravityResetAt,
  recordAntigravityQuotaHit,
  watchAntigravityPromptOutcome,
  type AntigravityOutcomeChecker,
  type AntigravityTurnFailure,
} from "./antigravity-outcome.js";
import {
  isTrue,
  readAntigravityBackgroundWork,
  type AntigravityBackgroundWork,
} from "./antigravity-background.js";
import {
  BACKGROUND_HOLD_MS,
  checkVendorKey,
  isQuotaOrRateLimitMessage,
  reasoningInfo,
  resolveLinuxCaBundlePath,
  deliverHarnessEvent,
  saysSignedOut,
} from "./driver.js";
import type {
  HarnessAccountContext,
  HarnessAuthContext,
  HarnessAuthStatus,
  HarnessDriver,
  HarnessEvent,
  HarnessQuestion,
  HarnessSession,
  HarnessSessionSpec,
  HarnessTurnInput,
} from "./driver.js";

const DEFAULT_MODEL = "gemini-4-neon";
const DEFAULT_MODEL_NAME = "Gemini 4 Neon";
const DEFAULT_MAX_RATE_LIMIT_RETRIES = 2;
const DEFAULT_LOG_POLL_INTERVAL_MS = 500;
const DEFAULT_UNSETTLED_REPLY_VERIFY_GRACE_MS = 10_000;
const DEFAULT_UNREQUESTED_CANCEL_GRACE_MS = 3_000;
const MAX_LOG_CHUNK_BYTES = 64 * 1024;
const INLINE_ERROR_BANNER = /^⚠\uFE0F?\s+(.+)$/s;
const INLINE_ERROR_DETAIL =
  /^(?:UNAVAILABLE|INTERNAL|DEADLINE_EXCEEDED|PERMISSION_DENIED|UNAUTHENTICATED|FAILED_PRECONDITION|ABORTED|INVALID_ARGUMENT|DATA_LOSS|OVERLOADED)\b|\(code\s+(?:4\d\d|5\d\d)\)|\bHTTP\s+(?:4\d\d|5\d\d)\b/i;
const RETRY_QUOTA_LINE =
  /Run:\s+attempt\s+(\d+)\s+failed\s+\(.*(?:ResourceExhausted|RESOURCE_EXHAUSTED|HTTP\s+429|code\s+429).*?\),\s*retrying\s+in\b/i;
/** Quiet checks after which a reply agy settled counts as finished without proof from its log. */
const UNPROVEN_REPLY_CHECKS = 6;
/** Longest text to keep from an agent that wakes between two turns. */
const MAX_LATE_TEXT = 256 * 1024;
/** agy keeps its own `schedule` call in progress until the wake fires. */
const SCHEDULE_TITLES = new Set(["Run schedule", "Running schedule"]);
const LEFT_RUNNING = "Still running in the background.";
const MINIMUM_VERSION = [1, 5, 1] as const;
const ELICITATION_METHODS = new Set([
  "elicitation/create",
  "session/elicitation",
  "_session/elicitation",
]);
const QUESTION_ID_NUMERIC = /^q(\d+)$/;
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
  "CHROME_CRASHPAD_PIPE_NAME",
  "ELECTRON_RUN_AS_NODE",
  "DISPLAY",
  "WAYLAND_DISPLAY",
]);

export interface AntigravityDriverOptions {
  command?: string;
  /** Prefix arguments for a launcher (such as `node mock-acp.mjs`). Antigravity args follow. */
  args?: readonly string[];
  /** Directory storing Antigravity ACP profile and OAuth state (`--gemini-dir`). Defaults to `~/.gemini`. */
  geminiDir?: string;
  env?: Record<string, string>;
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
  /** Grace window (ms) after `usage_update` with assistant text to verify a silent completed prompt against SQLite. Default 10s (0 disables). */
  unsettledReplyVerifyGraceMs?: number;
  /** How long a replied turn stays open for background work that has gone quiet. Default 30 minutes. */
  backgroundHoldMs?: number;
  /** Grace window (ms) after an unrequested `stopReason: "cancelled"` to wait for an unexpected process exit. Default 3s (0 disables). */
  unrequestedCancelGraceMs?: number;
  /** Grace window (ms) after explicit `interrupt()` sends `session/cancel` before recycling a wedged prompt. Default 1s. */
  cancelSettleGraceMs?: number;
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

async function initialize(client: AcpStdio) {
  const response = acpRecord(
    await client.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        elicitation: { form: {} },
      },
      clientInfo: { name: "wildbots", title: "WildBots", version: "0.1.0" },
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

/** Errors from a `session/resume` or `session/load` request the provider refused. */
const refusedResumes = new WeakSet<Error>();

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
    try {
      const capabilities = acpRecord(initialized.agentCapabilities);
      const sessionCapabilities = acpRecord(capabilities?.sessionCapabilities);
      const advertisesResume = sessionCapabilities?.resume != null;
      const advertisesLoad = capabilities?.loadSession === true;
      if (!advertisesResume && advertisesLoad) {
        result = await client.request("session/load", {
          ...baseParams,
          sessionId: spec.resumeSessionId,
        });
      } else {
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
      }
    } catch (error) {
      if (error instanceof Error) refusedResumes.add(error);
      throw error;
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

  // agy can advertise a current model it has not bound yet, and then fails the first prompt.
  if (selected && selected === currentModel) {
    await client
      .request("session/set_model", { sessionId, modelId: selected })
      .catch((error: unknown) => {
        if (!isUnsupportedAcpOption(error)) throw error;
      });
  } else if (model && model !== currentModel) {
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
  settled: ReturnType<typeof deferred<void>>;
  tools: Map<string, AcpObject>;
  text: string[];
  pendingText: string;
  streamed: boolean;
  sent: boolean;
  cancelling: boolean;
  logWatcher?: ReturnType<typeof setInterval>;
  unsettledReplyTimer?: ReturnType<typeof setTimeout>;
  wakeUnrequestedCancelGrace?: () => void;
  logOffset: number;
  logRemainder: string;
  rateLimitRetries: number;
  checkOutcome?: AntigravityOutcomeChecker;
  /** Commands an earlier turn left running. */
  carried: ReadonlySet<string>;
  /** Counts what the agent did, so a check can tell that something happened while it read. */
  activity: number;
  quietSince: number;
  /** The reply was finished once and the turn stayed open for background work. */
  held: boolean;
  /** Nothing but background work is keeping the turn open right now. */
  waiting: boolean;
  /** `session/prompt` has been answered. */
  promptSettled: boolean;
}

/** A command or scheduled wake that agy goes on with after its reply. It answers by itself later. */
function isBackgroundTool(tool: AcpObject): boolean {
  return tool.kind === "execute" || SCHEDULE_TITLES.has(acpString(tool.title) ?? "");
}

const isDaemonTool = (tool: AcpObject) => isTrue(acpRecord(tool.rawInput)?.IsDaemon);

const isFinishedTool = (tool: AcpObject | undefined) =>
  tool?.status === "completed" || tool?.status === "failed";

type ReplyToQuestion = (answers?: Record<string, string>) => void;

/**
 * The ACP process behind a session. Only one process may exist at a time: a respawn waits for the
 * recycled process to exit, and every turn that needs a process joins the one in-flight respawn.
 */
type ClientState =
  | { readonly kind: "live"; readonly client: AcpStdio }
  /** No usable process. `exited` settles once the previous process (if any) has exited. */
  | { readonly kind: "recycling"; readonly exited: Promise<void> }
  /** `owner` is the turn that started the respawn; `abort` stops it when the session closes. */
  | {
      readonly kind: "respawning";
      readonly ready: Promise<AcpStdio>;
      readonly owner: ActiveTurn;
      readonly abort: AbortController;
    }
  | { readonly kind: "closed" };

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

function wrapElicitationResult(method: string, response: AcpObject): AcpObject {
  return method === "elicitation/create" ? response : { action: response };
}

type ElicitationChoiceOption = { readonly value: string; readonly label: string };
type ElicitationField =
  | { readonly kind: "text" }
  | { readonly kind: "number"; readonly integer: boolean }
  | { readonly kind: "boolean" }
  | { readonly kind: "choice"; readonly options: ElicitationChoiceOption[] }
  | {
      readonly kind: "multiChoice";
      readonly options: ElicitationChoiceOption[];
      readonly minItems: number;
      readonly maxItems: number;
    };

function parseElicitationEnumOptions(entries: unknown): ElicitationChoiceOption[] | undefined {
  if (
    !Array.isArray(entries) ||
    entries.length === 0 ||
    !entries.every((value): value is string => typeof value === "string")
  ) {
    return undefined;
  }
  return entries.map((value) => ({ value, label: value.trim() || value }));
}

function parseElicitationTitledOptions(entries: unknown): ElicitationChoiceOption[] | undefined {
  if (!Array.isArray(entries) || entries.length === 0) return undefined;
  const result: ElicitationChoiceOption[] = [];
  for (const entry of entries) {
    const record = acpRecord(entry);
    const value = acpString(record?.const);
    if (value === undefined) return undefined;
    const label = acpString(record?.title)?.trim() || value.trim() || value;
    result.push({ value, label });
  }
  return result;
}

function parseElicitationField(property: AcpObject): ElicitationField | undefined {
  switch (property.type) {
    case "string": {
      if ((property.enum ?? property.oneOf ?? undefined) === undefined) {
        return { kind: "text" };
      }
      const options = Array.isArray(property.oneOf)
        ? parseElicitationTitledOptions(property.oneOf)
        : parseElicitationEnumOptions(property.enum);
      return options ? { kind: "choice", options } : undefined;
    }
    case "array": {
      const items = acpRecord(property.items);
      const options =
        items?.type === "string"
          ? parseElicitationEnumOptions(items.enum)
          : Array.isArray(items?.anyOf)
            ? parseElicitationTitledOptions(items.anyOf)
            : Array.isArray(items?.oneOf)
              ? parseElicitationTitledOptions(items.oneOf)
              : undefined;
      if (!options) return undefined;
      const minItems =
        typeof property.minItems === "number" && Number.isFinite(property.minItems)
          ? Math.max(0, Math.trunc(property.minItems))
          : 0;
      const maxItems =
        typeof property.maxItems === "number" && Number.isFinite(property.maxItems)
          ? Math.trunc(property.maxItems)
          : Infinity;
      if (maxItems <= 0 || minItems > maxItems) return undefined;
      return { kind: "multiChoice", options, minItems, maxItems };
    }
    case "boolean":
      return { kind: "boolean" };
    case "number":
    case "integer":
      return { kind: "number", integer: property.type === "integer" };
    default:
      return undefined;
  }
}

function matchElicitationOption(
  options: readonly ElicitationChoiceOption[],
  candidate: string,
): ElicitationChoiceOption | undefined {
  const exact = options.find((option) => option.value === candidate);
  if (exact) return exact;
  const byLabel = options.find((option) => option.label === candidate);
  if (byLabel) return byLabel;
  const trimmed = candidate.trim();
  if (!trimmed) return undefined;
  return options.find((option) => option.value === trimmed || option.label === trimmed);
}

function decodeMultiChoiceItems(
  raw: string,
  options: readonly ElicitationChoiceOption[],
): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (
        Array.isArray(parsed) &&
        parsed.every((item): item is string => typeof item === "string")
      ) {
        return parsed.map((item) => item.trim()).filter(Boolean);
      }
    } catch {
      // Fall through to plain text matching.
    }
  }
  if (matchElicitationOption(options, raw)) return [raw];
  const split = raw
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  if (
    split.length > 1 &&
    split.every((part) => matchElicitationOption(options, part) !== undefined)
  ) {
    return split;
  }
  return [trimmed];
}

function sortNumericQuestionFields<T extends { readonly id: string }>(entries: readonly T[]): T[] {
  const numericIndices: number[] = [];
  const numericItems: { readonly num: number; readonly item: T }[] = [];
  for (let i = 0; i < entries.length; i += 1) {
    const match = QUESTION_ID_NUMERIC.exec(entries[i]!.id);
    if (!match) continue;
    numericIndices.push(i);
    numericItems.push({ num: Number(match[1]), item: entries[i]! });
  }
  if (numericItems.length <= 1) return [...entries];
  numericItems.sort((a, b) => a.num - b.num);
  const result = [...entries];
  for (let i = 0; i < numericIndices.length; i += 1) {
    result[numericIndices[i]!] = numericItems[i]!.item;
  }
  return result;
}

function parseElicitationForm(params: AcpObject): {
  readonly questions: HarnessQuestion[];
  readonly buildContent: (answers: Record<string, string>) => AcpObject | undefined;
} | null {
  if (params.mode !== "form") return null;
  const schema = acpRecord(params.requestedSchema);
  const properties = acpRecord(schema?.properties);
  if (!properties) return null;

  const required = new Set(
    Array.isArray(schema?.required)
      ? schema.required.filter((entry): entry is string => typeof entry === "string")
      : [],
  );
  const parsedEntries: Array<{
    readonly id: string;
    readonly property: AcpObject;
    readonly field: ElicitationField;
  }> = [];
  const byId = new Map<
    string,
    { readonly property: AcpObject; readonly field: ElicitationField }
  >();

  for (const [id, rawProperty] of Object.entries(properties)) {
    const property = acpRecord(rawProperty);
    if (!property || id.trim() !== id || !id) return null;
    const field = parseElicitationField(property);
    if (!field) return null;
    const entry = { id, property, field };
    parsedEntries.push(entry);
    byId.set(id, entry);
  }

  // Fold optional `<id>_other` (title === "Other") and `<id>__other` text fields into their parent
  // choice or multi-choice question so custom answers route cleanly back to the companion field.
  const companions = new Map<string, string>();
  for (const { id, field } of parsedEntries) {
    if (field.kind !== "choice" && field.kind !== "multiChoice") continue;
    const singleOther = `${id}_other`;
    const doubleOther = `${id}__other`;
    const singleEntry = byId.get(singleOther);
    if (
      singleEntry &&
      singleEntry.field.kind === "text" &&
      !required.has(singleOther) &&
      acpString(singleEntry.property.title)?.trim() === "Other"
    ) {
      companions.set(id, singleOther);
      continue;
    }
    const doubleEntry = byId.get(doubleOther);
    if (doubleEntry && doubleEntry.field.kind === "text" && !required.has(doubleOther)) {
      companions.set(id, doubleOther);
    }
  }
  const folded = new Set(companions.values());
  const visibleEntries = sortNumericQuestionFields(
    parsedEntries.filter(({ id }) => !folded.has(id)),
  );
  if (visibleEntries.length === 0) return null;

  const fallbackMessage = acpString(params.message)?.trim();
  const questions: HarnessQuestion[] = visibleEntries.map(({ id, property, field }, index) => {
    const title = acpString(property.title)?.trim() || undefined;
    const description = acpString(property.description)?.trim() || undefined;
    const header =
      description !== undefined ? (title ?? `Question ${index + 1}`) : `Question ${index + 1}`;
    const question = description !== undefined ? description : (title ?? fallbackMessage ?? id);
    const options =
      field.kind === "choice" || field.kind === "multiChoice"
        ? field.options.map((option) => option.label)
        : field.kind === "boolean"
          ? ["Yes", "No"]
          : undefined;
    return {
      id,
      header,
      question,
      ...(options ? { options } : {}),
      multiple: field.kind === "multiChoice",
    };
  });

  return {
    questions,
    buildContent(answers: Record<string, string>): AcpObject | undefined {
      const contentEntries: [string, unknown][] = [];
      for (const { id, field } of visibleEntries) {
        const raw = Object.hasOwn(answers, id) ? acpString(answers[id]) : undefined;
        const companionId = companions.get(id);
        switch (field.kind) {
          case "text": {
            if (raw !== undefined && raw.length > 0) {
              contentEntries.push([id, raw]);
            } else if (required.has(id)) {
              return undefined;
            }
            break;
          }
          case "boolean": {
            const normalized = raw?.trim().toLowerCase();
            if (normalized === "true" || normalized === "yes") {
              contentEntries.push([id, true]);
            } else if (normalized === "false" || normalized === "no") {
              contentEntries.push([id, false]);
            } else if (required.has(id)) {
              return undefined;
            }
            break;
          }
          case "number": {
            const parsedNum =
              raw !== undefined && raw.trim().length > 0 ? Number(raw.trim()) : Number.NaN;
            if (Number.isFinite(parsedNum) && (!field.integer || Number.isInteger(parsedNum))) {
              contentEntries.push([id, parsedNum]);
            } else if (required.has(id)) {
              return undefined;
            }
            break;
          }
          case "choice": {
            if (raw === undefined || raw.trim().length === 0) {
              if (required.has(id)) return undefined;
              break;
            }
            const matched = matchElicitationOption(field.options, raw);
            if (matched) {
              contentEntries.push([id, matched.value]);
            } else if (companionId) {
              contentEntries.push([companionId, raw.trim()]);
            } else if (required.has(id)) {
              return undefined;
            }
            break;
          }
          case "multiChoice": {
            if (raw === undefined || raw.trim().length === 0) {
              if (required.has(id) && field.minItems > 0) return undefined;
              if (required.has(id)) contentEntries.push([id, []]);
              break;
            }
            const items = decodeMultiChoiceItems(raw, field.options);
            const selectedValues: string[] = [];
            const seenValues = new Set<string>();
            const customTexts: string[] = [];
            for (const item of items) {
              const matched = matchElicitationOption(field.options, item);
              if (matched) {
                if (!seenValues.has(matched.value)) {
                  seenValues.add(matched.value);
                  selectedValues.push(matched.value);
                }
              } else if (item.trim().length > 0) {
                customTexts.push(item.trim());
              }
            }
            if (selectedValues.length > field.maxItems) return undefined;
            if (selectedValues.length > 0) {
              if (selectedValues.length < field.minItems) return undefined;
              contentEntries.push([id, selectedValues]);
            }
            if (companionId && customTexts.length > 0) {
              contentEntries.push([companionId, customTexts.join(", ")]);
            }
            if (selectedValues.length === 0 && !(companionId && customTexts.length > 0)) {
              if (required.has(id)) return undefined;
            }
            break;
          }
        }
      }
      return Object.fromEntries(contentEntries);
    },
  };
}

function advertisedModelsFromSetup(setup: AcpObject): Array<{ id: string; name: string }> {
  const seen = new Set<string>();
  const models: Array<{ id: string; name: string }> = [];
  const options = acpRecords(setup.configOptions);
  const modelOption = acpFindConfig(options, "model", ["model"]);
  for (const option of acpAdvertisedValues(modelOption?.options)) {
    const id = acpString(option.value);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    models.push({ id, name: acpString(option.name) ?? id });
  }
  const modelState = acpRecord(setup.models);
  for (const entry of acpRecords(modelState?.availableModels)) {
    const id = acpString(entry.modelId);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    models.push({ id, name: acpString(entry.name) ?? id });
  }
  return models;
}

function reasoningFromConfigOptions(configOptions: AcpObject[]) {
  const effortOption = acpFindConfig(configOptions, "thought_level", [
    "thought_level",
    "reasoning_effort",
  ]);
  return reasoningInfo(
    acpAdvertisedValues(effortOption?.options).flatMap(
      (option) => reasoningLevels.find((level) => level === acpString(option.value)) ?? [],
    ),
  );
}

class AntigravitySession implements HarnessSession {
  private readonly listeners = new Set<(event: HarnessEvent) => void>();
  private readonly questions = new Map<string, ReplyToQuestion>();
  private state: ClientState;
  private turn?: ActiveTurn;
  private closedEvent?: Extract<HarnessEvent, { type: "session.closed" }>;
  private closing = false;
  private nextQuestion = 0;
  private systemPrompt?: string;
  /** Tool calls the current process has not finished, across turns. */
  private readonly running = new Map<string, AcpObject>();
  private agentStartedAt = Date.now();
  /** Background work outlived its hold. It is left running, and no later turn waits for it. */
  private abandonedAt?: number;
  /** Commands left running by such a hold. */
  private readonly abandoned = new Set<string>();
  /** The last turn left an open prompt or work behind that can still make the agent speak. */
  private promptOpen = false;
  /** What it said since, for the next turn to show. */
  private lateText?: string;
  /** Settles once the process of a closed session is gone. */
  private exited: Promise<void> = Promise.resolve();

  constructor(
    initialClient: AcpStdio,
    readonly id: string,
    readonly providerSessionId: string,
    private readonly fullPermissions: boolean,
    systemPrompt: string | undefined,
    private readonly promptTimeoutMs: number,
    private readonly respawnClient: (signal: AbortSignal) => Promise<AcpStdio>,
    private readonly tempDir?: string,
    private readonly logFile?: string,
    private readonly maxRateLimitRetries = DEFAULT_MAX_RATE_LIMIT_RETRIES,
    private readonly logPollIntervalMs = DEFAULT_LOG_POLL_INTERVAL_MS,
    private readonly profileDir?: string,
    private readonly unsettledReplyVerifyGraceMs = DEFAULT_UNSETTLED_REPLY_VERIFY_GRACE_MS,
    private readonly unrequestedCancelGraceMs = DEFAULT_UNREQUESTED_CANCEL_GRACE_MS,
    private readonly cancelSettleGraceMs = ACP_CANCEL_SETTLE_GRACE_MS,
    private readonly backgroundHoldMs = BACKGROUND_HOLD_MS,
  ) {
    this.systemPrompt = systemPrompt?.trim() ? systemPrompt.trim() : undefined;
    this.state = this.attachClient(initialClient);
  }

  private get client(): AcpStdio | undefined {
    return this.state.kind === "live" ? this.state.client : undefined;
  }

  private attachClient(client: AcpStdio): ClientState {
    const live: ClientState = { kind: "live", client };
    this.state = live;
    this.agentStartedAt = Date.now();
    void client.closed.then(({ reason, unexpected }) => {
      // Ignore close events from a client we intentionally detached and recycled.
      if (this.state !== live) return;
      this.finalizeClosed(reason.message, unexpected);
    });
    return live;
  }

  private finalizeClosed(reason: string, unexpected: boolean) {
    if (this.closedEvent) return;
    if (this.state.kind === "recycling") this.exited = this.state.exited;
    this.state = { kind: "closed" };
    this.closedEvent = { type: "session.closed", reason, unexpected };
    this.cancelQuestions();
    if (unexpected && this.turn) this.failTurn(this.turn, new Error(reason), false);
    this.emit(this.closedEvent);
    this.listeners.clear();
    const { tempDir } = this;
    if (tempDir) {
      void this.exited
        .then(() => rm(tempDir, { recursive: true, force: true }))
        .catch(() => undefined);
    }
  }

  private recycleClient() {
    if (this.state.kind !== "live") return;
    // Everything the process was running ends with it.
    this.running.clear();
    this.abandoned.clear();
    this.abandonedAt = undefined;
    this.lateText = undefined;
    this.promptOpen = false;
    // AcpStdio.close() settles once the process exits (EOF, then SIGTERM and SIGKILL), so it is bounded.
    this.state = { kind: "recycling", exited: this.state.client.close().catch(() => undefined) };
  }

  /** Starts the one respawn this session may run. It waits for the recycled process to exit first. */
  private startRespawn(owner: ActiveTurn) {
    if (this.state.kind !== "recycling") return;
    const { exited } = this.state;
    const abort = new AbortController();
    const ready = exited.then(() => this.respawnClient(abort.signal));
    const respawning: ClientState = { kind: "respawning", ready, owner, abort };
    this.state = respawning;
    // Registered before any turn awaits `ready`, so the state is settled when they resume.
    void ready.then(
      (client) => {
        if (this.state !== respawning || this.closing || this.closedEvent) {
          const closed = client.close().catch(() => undefined);
          if (this.state === respawning) this.state = { kind: "recycling", exited: closed };
          return;
        }
        this.attachClient(client);
      },
      () => {
        if (this.state === respawning)
          this.state = { kind: "recycling", exited: Promise.resolve() };
      },
    );
  }

  /**
   * Returns the live client for `turn`, joining or starting the one respawn. A respawn failure
   * fails only the turn that is current when it settles. A turn that joined a respawn started by
   * an earlier (now stopped) turn retries once with its own respawn instead of inheriting that failure.
   */
  private async acquireClient(turn: ActiveTurn): Promise<AcpStdio | undefined> {
    while (true) {
      if (this.turn !== turn || this.closing || this.closedEvent) return undefined;
      const state = this.state;
      switch (state.kind) {
        case "live":
          return state.client;
        case "closed":
          return undefined;
        case "recycling":
          this.startRespawn(turn);
          continue;
        case "respawning":
          try {
            await state.ready;
          } catch (error) {
            if (this.turn !== turn || this.closing || this.closedEvent) return undefined;
            if (state.owner !== turn && this.state !== state) continue;
            // Anything before the resume request leaves the provider session as good as it was.
            this.failTurn(turn, error, false, error instanceof Error && refusedResumes.has(error));
            this.finalizeClosed(acpErrorMessage(error), true);
            return undefined;
          }
          continue;
      }
    }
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
      settled: deferred<void>(),
      tools: new Map(),
      text: [],
      pendingText: "",
      streamed: false,
      sent: false,
      cancelling: false,
      logOffset: 0,
      logRemainder: "",
      rateLimitRetries: 0,
      carried: new Set(this.running.keys()),
      activity: 0,
      quietSince: Date.now(),
      held: false,
      waiting: false,
      promptSettled: false,
    };
    this.turn = turn;
    this.emit({ type: "turn.started", turnId: turn.id });
    // Read the log offset and SQLite start index only after any recycled process has exited.
    const client = await this.acquireClient(turn);
    if (!client) return;
    let attachments: AcpObject[];
    let initialLogOffset = 0;
    let checkOutcome: AntigravityOutcomeChecker | undefined;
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
        watchAntigravityPromptOutcome(this.profileDir, this.providerSessionId, this.promptOpen),
      ]);
    } catch (error) {
      this.failTurn(turn, error, true);
      return;
    }
    if (this.turn !== turn || this.closing || this.closedEvent || this.client !== client) return;
    turn.logOffset = initialLogOffset;
    turn.checkOutcome = checkOutcome;

    const prompt = [{ type: "text", text: input.text }, ...attachments];
    if (this.systemPrompt) prompt.unshift({ type: "text", text: this.systemPrompt });
    this.systemPrompt = undefined;
    turn.sent = true;
    this.promptOpen = false;
    const late = this.lateText?.trim();
    this.lateText = undefined;
    if (late) {
      // What the work left by an earlier turn made the agent say in between. It is not this
      // prompt's answer, so it doesn't count as one.
      const delta = `${late}\n\n`;
      turn.text.push(delta);
      this.emit({ type: "text.delta", turnId: turn.id, delta });
    }
    this.startLogWatch(turn);
    const request = client.request(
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
    this.clearUnsettledReplyTimer(turn);
    turn.wakeUnrequestedCancelGrace?.();
    if (!turn.sent) {
      await this.completeTurn(turn, { stopReason: "cancelled" });
      return;
    }
    const cancel = this.client
      ? this.client
          .notify("session/cancel", { sessionId: this.providerSessionId })
          .catch(() => undefined)
      : Promise.resolve();
    this.cancelQuestions();
    await cancel;
    if (this.turn !== turn) return;
    const unsettled = await acpCancelUnsettled(turn.settled.promise, this.cancelSettleGraceMs);
    if (unsettled && this.turn === turn) {
      this.finishInterruptedTurn(turn);
      this.recycleClient();
    }
  }

  yieldTurn(turnId: string): void {
    const turn = this.turn;
    if (turn?.id === turnId && turn.waiting && !turn.cancelling) this.finishReply(turn);
  }

  async close(): Promise<void> {
    this.closing = true;
    if (this.turn) this.clearTurn(this.turn);
    // Leave no process behind: stop an in-flight respawn, then wait for whichever process remains.
    let state = this.state;
    while (state.kind === "respawning") {
      state.abort.abort();
      await state.ready.catch(() => undefined);
      state = this.state;
    }
    if (state.kind === "live") await state.client.close();
    else if (state.kind === "recycling") await state.exited;
    await this.exited;
    if (!this.closedEvent) {
      this.finalizeClosed("Antigravity session closed", false);
    }
    if (this.tempDir) {
      await rm(this.tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  onRequest(method: string, value: unknown): unknown {
    const params = acpRecord(value);
    const turn = this.turn;
    if (ELICITATION_METHODS.has(method)) {
      const currentElicitation =
        turn?.sent &&
        !turn.cancelling &&
        (params?.sessionId === undefined || params.sessionId === this.providerSessionId);
      if (!currentElicitation || !turn || !params) {
        return wrapElicitationResult(method, { action: "cancel" });
      }
      this.noteActivity(turn);
      const parsed = parseElicitationForm(params);
      if (!parsed) {
        return wrapElicitationResult(method, { action: "cancel" });
      }
      const requestId = `question-${++this.nextQuestion}`;
      const pending = deferred<unknown>();
      this.questions.set(requestId, (answers) => {
        if (answers === undefined) {
          pending.resolve(wrapElicitationResult(method, { action: "cancel" }));
          return;
        }
        const content = parsed.buildContent(answers);
        pending.resolve(
          wrapElicitationResult(
            method,
            content === undefined ? { action: "cancel" } : { action: "accept", content },
          ),
        );
      });
      this.emit({
        type: "question.asked",
        turnId: turn.id,
        requestId,
        title:
          parsed.questions.length === 1 ? (parsed.questions[0]?.header ?? "Question") : "Questions",
        prompt:
          acpString(params.message)?.trim() ||
          parsed.questions[0]?.question ||
          "Please answer the following question.",
        questions: parsed.questions,
      });
      return pending.promise;
    }
    if (method !== "session/request_permission") return undefined;
    const current = turn?.sent && !turn.cancelling && params?.sessionId === this.providerSessionId;
    if (!current || !turn || !params) return { outcome: ACP_CANCELLED };
    this.noteActivity(turn);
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
    if (params?.sessionId !== this.providerSessionId) return;
    const update = acpRecord(params.update);
    if (!update) return;
    const turn = this.turn;
    const content = acpRecord(update.content);
    const delta = content?.type === "text" ? acpString(content.text) : undefined;
    if (!turn?.sent) {
      // A command can outlive its turn, so its end is noted between turns too.
      if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update")
        this.trackTool(update);
      else if (
        update.sessionUpdate === "agent_message_chunk" &&
        this.lateText !== undefined &&
        this.lateText.length < MAX_LATE_TEXT &&
        this.state.kind === "live"
      )
        this.lateText += delta ?? "";
      return;
    }
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
        if (!delta) return;
        this.noteActivity(turn);
        this.handleMessageChunk(turn, delta);
        break;
      case "agent_thought_chunk":
        if (delta) {
          this.stopLogWatch(turn);
          this.noteActivity(turn);
          this.emit({ type: "reasoning.delta", turnId: turn.id, delta });
        }
        break;
      case "tool_call":
      case "tool_call_update":
        this.toolUpdate(turn, update);
        break;
      case "usage_update":
        this.emitUsage(turn.id, update);
        if (
          !turn.cancelling &&
          this.questions.size === 0 &&
          (turn.streamed || turn.pendingText.length > 0) &&
          this.unsettledReplyVerifyGraceMs > 0
        ) {
          this.scheduleUnsettledReplyVerify(turn);
        }
        break;
    }
  }

  private scheduleUnsettledReplyVerify(turn: ActiveTurn) {
    this.clearUnsettledReplyTimer(turn);
    if (this.unsettledReplyVerifyGraceMs <= 0) return;
    turn.unsettledReplyTimer = setTimeout(() => {
      turn.unsettledReplyTimer = undefined;
      void this.verifyUnsettledReply(turn);
    }, this.unsettledReplyVerifyGraceMs);
    turn.unsettledReplyTimer.unref?.();
  }

  private clearUnsettledReplyTimer(turn: ActiveTurn) {
    if (!turn.unsettledReplyTimer) return;
    clearTimeout(turn.unsettledReplyTimer);
    turn.unsettledReplyTimer = undefined;
  }

  /** The agent did something. A turn that was once held is checked again when it goes quiet. */
  private noteActivity(turn: ActiveTurn) {
    turn.activity += 1;
    turn.quietSince = Date.now();
    turn.waiting = false;
    this.clearUnsettledReplyTimer(turn);
    if (turn.held) this.scheduleUnsettledReplyVerify(turn);
  }

  /** What the agent process still runs behind the reply. */
  private async backgroundWork(turn: ActiveTurn): Promise<AntigravityBackgroundWork> {
    const running = [...this.running].filter(([, tool]) => isBackgroundTool(tool));
    const isAwaited = ([callId, tool]: [string, AcpObject]) =>
      !isDaemonTool(tool) && !this.abandoned.has(callId);
    // An open prompt agrees that the command is still awaited. After it settles, only agy's own
    // records do: a command whose end was never reported must not hold the turn.
    if (!turn.promptSettled && running.some(isAwaited)) return "awaited";
    const read = (since: number) =>
      readAntigravityBackgroundWork({
        profileDir: this.profileDir,
        sessionId: this.providerSessionId,
        since,
      });
    // Transcript times have whole seconds.
    const agentStartedAt = Math.floor(this.agentStartedAt / 1000) * 1000;
    try {
      const recorded = await read(this.abandonedAt ?? agentStartedAt);
      if (recorded !== "none") return recorded;
      // Work that outlived its hold is only kept alive.
      if (this.abandonedAt !== undefined && (await read(agentStartedAt)) !== "none")
        return "daemon";
    } catch {
      // Ending an open prompt kills whatever these records are about, so it waits. A settled one
      // leaves the process alone, and the same unreadable file must not hold every turn.
      return turn.promptSettled || this.abandonedAt !== undefined ? "daemon" : "awaited";
    }
    return running.some((entry) => !isAwaited(entry)) ? "daemon" : "none";
  }

  private async verifyUnsettledReply(turn: ActiveTurn) {
    // An open question means the prompt is waiting on the user, not silently finished.
    const isQuiet = () => this.turn === turn && !turn.cancelling && this.questions.size === 0;
    if (!isQuiet() || !turn.sent) return;
    const { activity } = turn;
    const outcome = await turn.checkOutcome?.("end_turn", { retired: true }).catch(() => undefined);
    if (!isQuiet() || turn.activity !== activity) return;
    if (outcome && outcome !== "completed") {
      this.failOutcome(turn, outcome);
      this.recycleClient();
      return;
    }
    // Without a finished reply in the log the agent is still at work, or the log cannot be read.
    if (!outcome && !turn.promptSettled) {
      turn.waiting = false;
      if (turn.held) this.scheduleUnsettledReplyVerify(turn);
      return;
    }
    const work = await this.backgroundWork(turn);
    if (!isQuiet() || turn.activity !== activity) return;
    if (!this.publishHeldText(turn)) {
      this.recycleClient();
      return;
    }
    const quietMs = Date.now() - turn.quietSince;
    if (work === "awaited") {
      // Held at least once, even when this check ran late.
      if (!turn.waiting || quietMs < this.backgroundHoldMs) return this.holdTurn(turn);
      this.abandonedAt = Date.now();
      for (const [callId, tool] of this.running)
        if (isBackgroundTool(tool)) this.abandoned.add(callId);
    } else if (!outcome && quietMs < this.unprovenReplyMs(turn)) {
      turn.waiting = false;
      this.scheduleUnsettledReplyVerify(turn);
      return;
    }
    // Nothing is left that could still answer the prompt, so the process is wedged.
    const wedged = work === "none" && !turn.promptSettled;
    this.finishReply(turn);
    if (wedged) this.recycleClient();
  }

  /** How long to give a woken agent whose reply cannot be seen in its log. */
  private unprovenReplyMs(turn: ActiveTurn): number {
    const usingTool = [...turn.tools].some(
      ([callId, tool]) =>
        !isFinishedTool(tool) && this.running.has(callId) && !isBackgroundTool(tool),
    );
    return usingTool
      ? this.backgroundHoldMs
      : UNPROVEN_REPLY_CHECKS * this.unsettledReplyVerifyGraceMs;
  }

  /** Keeps a replied turn open, because work in the background will wake the agent again. */
  private holdTurn(turn: ActiveTurn) {
    turn.held = true;
    turn.waiting = true;
    this.scheduleUnsettledReplyVerify(turn);
    // Last: a listener may answer by yielding the turn.
    this.emit({ type: "turn.waiting", turnId: turn.id });
  }

  /** Completes the turn with everything it said. Commands still running are left alone. */
  private finishReply(turn: ActiveTurn) {
    for (const [callId, tool] of turn.tools) {
      if (isFinishedTool(tool) || !this.running.has(callId) || !isBackgroundTool(tool)) continue;
      this.emit({
        type: "tool.completed",
        turnId: turn.id,
        callId,
        name: acpString(tool.title ?? tool.kind) ?? "Tool",
        output: LEFT_RUNNING,
      });
    }
    if (this.turn !== turn) return;
    // Work left behind can still wake the agent, ahead of the next prompt's answer.
    this.promptOpen = !turn.promptSettled || turn.held;
    if (this.promptOpen) this.lateText = "";
    this.clearTurn(turn);
    this.emit({
      type: "turn.completed",
      turnId: turn.id,
      text: turn.text.join(""),
      stopReason: "end_turn",
    });
  }

  /**
   * Publishes a reply too short to have been told from an error banner. Fails the turn and returns
   * false when it is one.
   */
  private publishHeldText(turn: ActiveTurn): boolean {
    if (turn.streamed || !turn.pendingText) return true;
    const inlineError = extractAntigravityInlineError(turn.pendingText);
    if (!inlineError) {
      this.flushPendingText(turn);
      return true;
    }
    if (this.profileDir && isQuotaOrRateLimitMessage(inlineError)) {
      recordAntigravityQuotaHit(this.profileDir, {
        resetAt: parseAntigravityResetAt(inlineError),
        message: inlineError,
      });
    }
    this.failTurn(turn, inlineError, true);
    return false;
  }

  private failOutcome(turn: ActiveTurn, outcome: AntigravityTurnFailure) {
    if (outcome.kind === "usage_limit" && this.profileDir) {
      recordAntigravityQuotaHit(this.profileDir, {
        resetAt: outcome.resetAt,
        message: outcome.message,
      });
    }
    // Resuming a broken conversation would fail every later turn too, so it must be forgotten.
    this.failTurn(turn, outcome.message, outcome.recoverable, outcome.brokenSession);
    // Closed before the engine can hand the next queued message to this process.
    if (outcome.brokenSession) {
      this.recycleClient();
      this.finalizeClosed(outcome.message, false);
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
              ?.notify("session/cancel", { sessionId: this.providerSessionId })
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

  /** Keeps what is known of a call until it finishes, whichever turn is running. */
  private trackTool(update: AcpObject): AcpObject | undefined {
    const callId = acpString(update.toolCallId);
    if (!callId) return undefined;
    const state = { ...this.running.get(callId), ...update };
    if (isFinishedTool(state)) {
      this.running.delete(callId);
      this.abandoned.delete(callId);
    } else this.running.set(callId, state);
    return state;
  }

  private toolUpdate(turn: ActiveTurn, update: AcpObject) {
    const callId = acpString(update.toolCallId);
    const previous = callId ? turn.tools.get(callId) : undefined;
    if (isFinishedTool(previous)) return;
    const tracked = this.trackTool(update);
    if (!callId || !tracked) return;
    const state = { ...previous, ...tracked };
    if (!isFinishedTool(state) && (previous || turn.carried.has(callId))) {
      // A command reporting its progress is not the agent back at work.
      if (previous) turn.tools.set(callId, state);
      turn.quietSince = Date.now();
      this.emit({ type: "activity", turnId: turn.id });
      return;
    }
    this.stopLogWatch(turn);
    this.noteActivity(turn);
    this.flushPendingText(turn);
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
    if (!isFinishedTool(state)) return;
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
      error: acpToolError(state, raw, "Antigravity"),
    });
  }

  private emitUsage(turnId: string, value: unknown) {
    const event = acpUsageEvent(turnId, value);
    if (event) this.emit(event);
  }

  private finishInterruptedTurn(turn: ActiveTurn) {
    if (this.turn !== turn) return;
    if (!turn.streamed && turn.pendingText && !extractAntigravityInlineError(turn.pendingText)) {
      this.flushPendingText(turn);
    }
    this.clearTurn(turn);
    const text = turn.text.join("");
    this.emit({
      type: "turn.completed",
      turnId: turn.id,
      // Without the part that was never shown.
      text: turn.streamed ? text : text.slice(0, text.length - turn.pendingText.length),
      stopReason: "interrupted",
    });
  }

  private async completeTurn(turn: ActiveTurn, result?: AcpObject) {
    if (this.turn !== turn) return;
    this.clearUnsettledReplyTimer(turn);
    const reason = acpString(result?.stopReason);
    this.emitUsage(turn.id, result?.usage ?? acpRecord(result?._meta)?.usage);
    switch (reason) {
      case "cancelled": {
        if (!turn.cancelling && this.unrequestedCancelGraceMs > 0 && this.client) {
          const client = this.client;
          let timer: ReturnType<typeof setTimeout> | undefined;
          const closedDuringGrace = await Promise.race([
            client.closed.then(({ unexpected }) => unexpected),
            new Promise<boolean>((resolve) => {
              turn.wakeUnrequestedCancelGrace = () => resolve(false);
              timer = setTimeout(() => resolve(false), this.unrequestedCancelGraceMs);
              timer.unref?.();
            }),
          ]).finally(() => {
            clearTimeout(timer);
            turn.wakeUnrequestedCancelGrace = undefined;
          });
          if (this.turn !== turn) return;
          if (closedDuringGrace) return;
        }
        const shouldRecycle = turn.cancelling && turn.sent;
        this.finishInterruptedTurn(turn);
        if (shouldRecycle) {
          this.recycleClient();
        }
        break;
      }
      case "refusal":
      case "end_turn":
      case "max_tokens":
      case "max_turn_requests": {
        const { activity } = turn;
        const outcome = await turn.checkOutcome?.(reason).catch(() => undefined);
        if (this.turn !== turn) return;
        if (outcome) {
          this.failOutcome(turn, outcome);
          return;
        }
        if (turn.cancelling && turn.sent) {
          this.finishInterruptedTurn(turn);
          this.recycleClient();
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
        if (!this.publishHeldText(turn)) return;
        turn.promptSettled = true;
        if (!turn.cancelling && this.unsettledReplyVerifyGraceMs > 0) {
          const work = await this.backgroundWork(turn);
          if (this.turn !== turn || turn.cancelling) return;
          if (turn.activity !== activity) {
            // Finished work has woken the agent already. The next quiet moment decides.
            turn.held = true;
            this.scheduleUnsettledReplyVerify(turn);
            return;
          }
          if (work === "awaited") return this.holdTurn(turn);
        }
        this.finishReply(turn);
        break;
      }
      case undefined:
      default:
        this.failTurn(
          turn,
          acpString(result?.message) ??
            `Antigravity stopped the turn: ${reason ?? "missing stop reason"}`,
          true,
        );
    }
  }

  private failTurn(turn: ActiveTurn, error: unknown, recoverable: boolean, resumeFailed = false) {
    if (this.turn !== turn) return;
    this.clearTurn(turn);
    this.emit({
      type: "turn.failed",
      turnId: turn.id,
      message: acpErrorMessage(error),
      recoverable,
      ...(resumeFailed ? { resumeFailed } : {}),
    });
  }

  private clearTurn(turn: ActiveTurn) {
    this.stopLogWatch(turn);
    this.clearUnsettledReplyTimer(turn);
    turn.wakeUnrequestedCancelGrace?.();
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

export function createAntigravityDriver(options: AntigravityDriverOptions = {}): HarnessDriver {
  const command = options.command ?? "agy";
  const prefixArgs = [...(options.args ?? [])];
  const geminiDir =
    options.geminiDir ?? defaultAntigravityProfileDir({ ...process.env, ...options.env });
  const modelCache = createModelCache<ModelProvider[]>({
    ttlMs: options.modelCacheTtlMs,
    now: options.now,
  });

  const buildEnv = (
    sessionEnv?: Record<string, string>,
    unsetEnv?: readonly string[],
  ): { env: ChildEnv; apiKey?: string; profileDir: string } => {
    const env = childEnv({
      driver: "antigravity",
      configured: options.env,
      unset: [...REMOVED_ENV_KEYS, ...(unsetEnv ?? [])],
      values: sessionEnv,
    });
    const apiKey = sessionEnv?.GEMINI_API_KEY?.trim() || undefined;
    const profileDir = sessionEnv?.GEMINI_HOME?.trim() || geminiDir;
    const caBundle = resolveLinuxCaBundlePath(env.variables);
    return {
      apiKey,
      profileDir,
      env: env.with({
        ...(caBundle ? { SSL_CERT_FILE: caBundle } : {}),
        ...(apiKey ? { GEMINI_API_KEY: apiKey } : {}),
        GEMINI_HOME: profileDir,
        AGY_ACP_FORCE_FILE_STORAGE: "1",
        AGY_CLI_DISABLE_AUTO_UPDATE: "true",
        PYTHONUNBUFFERED: "1",
        // agy 1.5+ keeps file-stored OAuth tokens when it sees SSH_CONNECTION, avoiding OS keyring issues on headless Linux.
        ...(apiKey
          ? {}
          : { SSH_CONNECTION: env.get("SSH_CONNECTION") || "127.0.0.1 0 127.0.0.1 0" }),
      }),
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

  /** Cross-user spawns must never inherit ambient server environment variables. */
  const crossUserEnv = (sessionEnv?: Record<string, string>): ChildEnv => {
    const apiKey = sessionEnv?.GEMINI_API_KEY?.trim() || undefined;
    return childEnv({
      inherit: "nothing",
      values: {
        ...sessionEnv,
        ...(apiKey ? { GEMINI_API_KEY: apiKey } : {}),
        AGY_ACP_FORCE_FILE_STORAGE: "1",
        AGY_CLI_DISABLE_AUTO_UPDATE: "true",
        PYTHONUNBUFFERED: "1",
      },
    });
  };

  const accountCommand = (ctx: HarnessAccountContext, ...args: string[]) => ({
    command,
    args: [...prefixArgs, ...args],
    osUser: ctx.osUser,
    env: ctx.env,
    headlessFileStorage: true,
  });

  const accountStatus = async (ctx: HarnessAccountContext): Promise<HarnessAuthStatus> => {
    const result = await runAsAccount(accountCommand(ctx, "login", "--status"));
    if (result.code === 0) return { state: "connected" };
    return saysSignedOut(result.output)
      ? { state: "signed_out", detail: "Antigravity is not signed in." }
      : { state: "unavailable", detail: "Antigravity did not answer." };
  };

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
        const { stdout, stderr } = await execFileAsync(command, [...prefixArgs, "--version"], {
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
            reason: `Antigravity CLI ${version} is too old; upgrade to 1.5.1 or newer.`,
          };
        }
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
        // A sign-in kept in another account is only readable there, so the probe runs there too.
        const account = otherHarnessUser(ctx?.osUser);
        const scratch = account
          ? await createCrossUserStagingDir("wildbots-agy-models-", account, {
              writableByUser: true,
            })
          : await mkdtemp(join(tmpdir(), "wildbots-agy-models-"));
        const { env, apiKey, profileDir } = buildEnv(ctx?.env, ctx?.unsetEnv);
        if (!account) ensureProfileDir(profileDir);
        let latestConfigOptions: AcpObject[] | undefined;
        const client = new AcpStdio({
          command,
          args: acpArgs(false, undefined, !account, account ? geminiDir : profileDir),
          cwd: scratch,
          env: account ? crossUserEnv(ctx?.env) : env,
          ...(account ? { osUser: account, headlessFileStorage: !apiKey } : {}),
          requestTimeoutMs: options.requestTimeoutMs ?? 30_000,
          onNotification: (method, value) => {
            if (method !== "session/update") return;
            const params = acpRecord(value);
            const update = acpRecord(params?.update);
            if (
              update?.sessionUpdate === "config_option_update" &&
              Array.isArray(update.configOptions)
            ) {
              latestConfigOptions = acpRecords(update.configOptions);
            }
          },
        });
        let authenticated = false;
        let warning: string | undefined;
        let models: ModelProvider["models"] = [];
        try {
          const initialized = await initialize(client);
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
          const advertised = advertisedModelsFromSetup(setup);
          const initialConfig = latestConfigOptions ?? acpRecords(setup.configOptions);
          let currentConfig = initialConfig;
          const modelOption = acpFindConfig(initialConfig, "model", ["model"]);
          const initialModelId = acpString(
            modelOption?.currentValue ?? acpRecord(setup.models)?.currentModelId,
          );
          const probeSessionId = acpString(setup.sessionId);
          const reasoningByModel = new Map<string, ReturnType<typeof reasoningInfo>>();
          if (initialModelId) {
            reasoningByModel.set(initialModelId, reasoningFromConfigOptions(initialConfig));
          }
          let switched = false;
          const probeSwitchTimeoutMs = Math.min(options.requestTimeoutMs ?? 30_000, 3_000);
          const probeBudgetMs = Math.min(options.requestTimeoutMs ?? 30_000, 10_000);
          const probeDeadline = (options.now ?? Date.now)() + probeBudgetMs;
          const switchProbeModel = async (modelId: string): Promise<"ok" | "skip" | "abort"> => {
            if (!probeSessionId) return "abort";
            const remainingMs = probeDeadline - (options.now ?? Date.now)();
            if (remainingMs <= 0) return "abort";
            const callTimeoutMs = Math.min(probeSwitchTimeoutMs, remainingMs);
            latestConfigOptions = undefined;
            try {
              const response = acpRecord(
                await client.request(
                  "session/set_model",
                  { sessionId: probeSessionId, modelId },
                  { timeoutMs: callTimeoutMs },
                ),
              );
              if (Array.isArray(response?.configOptions)) {
                latestConfigOptions = acpRecords(response.configOptions);
              }
              return "ok";
            } catch (error) {
              if (!isUnsupportedAcpOption(error)) {
                return error instanceof AcpRpcError ? "skip" : "abort";
              }
              if (!modelOption || typeof modelOption.id !== "string") return "skip";
              const fallbackRemainingMs = probeDeadline - (options.now ?? Date.now)();
              if (fallbackRemainingMs <= 0) return "abort";
              try {
                const response = acpRecord(
                  await client.request(
                    "session/set_config_option",
                    {
                      sessionId: probeSessionId,
                      configId: modelOption.id,
                      value: modelId,
                    },
                    { timeoutMs: Math.min(probeSwitchTimeoutMs, fallbackRemainingMs) },
                  ),
                );
                if (Array.isArray(response?.configOptions)) {
                  latestConfigOptions = acpRecords(response.configOptions);
                }
                return "ok";
              } catch (fallbackError) {
                return isUnsupportedAcpOption(fallbackError) || fallbackError instanceof AcpRpcError
                  ? "skip"
                  : "abort";
              }
            }
          };
          if (probeSessionId) {
            let aborted = false;
            for (const { id } of advertised) {
              if (id === initialModelId) continue;
              const outcome = await switchProbeModel(id);
              if (outcome === "abort") {
                aborted = true;
                break;
              }
              if (outcome === "ok") {
                switched = true;
                if (latestConfigOptions !== undefined) currentConfig = latestConfigOptions;
                reasoningByModel.set(id, reasoningFromConfigOptions(currentConfig));
              }
            }
            if (!aborted && switched && initialModelId) {
              await switchProbeModel(initialModelId).catch(() => undefined);
            }
          }
          const fallbackReasoning = switched
            ? undefined
            : reasoningFromConfigOptions(initialConfig);
          models = advertised.map(({ id, name }) => {
            const reasoning = reasoningByModel.has(id)
              ? reasoningByModel.get(id)
              : fallbackReasoning;
            return {
              id,
              name,
              available: true,
              ...(reasoning ? { reasoning } : {}),
            };
          });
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
    accountAuth: {
      status: accountStatus,
      startLogin: (ctx) =>
        startPasteCodeLogin({
          ...accountCommand(ctx, "login", "--no-browser"),
          signInUrl: (url) => url.hostname === "accounts.google.com",
          status: () => accountStatus(ctx),
        }),
      async logout(ctx) {
        const result = await runAsAccount(accountCommand(ctx, "logout"));
        modelCache.invalidate(ctx.cacheKey ?? "");
        if (result.code !== 0) throw new Error("Antigravity could not sign out.");
      },
    },
    async openSession(spec) {
      const otherUser = otherHarnessUser(spec.osUser);
      if (otherUser && !options.allowUserSwitch) {
        throw new Error(`Antigravity must be launched by the session's OS user: ${spec.osUser}`);
      }
      const mcpServers = (spec.mcpServers ?? []).map((server) =>
        acpMcpServer(server, "Antigravity"),
      );
      let env: ChildEnv;
      let apiKey: string | undefined;
      let profileDir: string | undefined;
      if (otherUser) {
        apiKey = spec.env?.GEMINI_API_KEY?.trim() || undefined;
        env = crossUserEnv(spec.env);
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
      const createClient = () =>
        new AcpStdio({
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
                : ELICITATION_METHODS.has(method)
                  ? wrapElicitationResult(method, { action: "cancel" })
                  : undefined,
        });

      const launchAndConfigure = async (resumeSessionId?: string, signal?: AbortSignal) => {
        signal?.throwIfAborted();
        const nextClient = createClient();
        // Closing the client rejects its pending requests, so an aborted launch fails fast.
        const stop = () => void nextClient.close().catch(() => undefined);
        signal?.addEventListener("abort", stop, { once: true });
        try {
          const initialized = await initialize(nextClient);
          const sessionSpec = resumeSessionId !== undefined ? { ...spec, resumeSessionId } : spec;
          const { setup, systemPromptApplied } = await setupSession(
            nextClient,
            initialized,
            sessionSpec,
            mcpServers,
            apiKey,
          );
          const providerSessionId = sessionSpec.resumeSessionId ?? acpString(setup.sessionId);
          if (!providerSessionId) throw new Error("Antigravity did not return an ACP session ID");
          await configureSession(nextClient, providerSessionId, setup, sessionSpec);
          return { client: nextClient, providerSessionId, systemPromptApplied };
        } catch (error) {
          await nextClient.close().catch(() => undefined);
          throw error;
        } finally {
          signal?.removeEventListener("abort", stop);
        }
      };

      try {
        const { client, providerSessionId, systemPromptApplied } = await launchAndConfigure(
          spec.resumeSessionId,
        );
        session = new AntigravitySession(
          client,
          spec.sessionKey,
          providerSessionId,
          spec.fullPermissions,
          systemPromptApplied ? undefined : spec.systemPrompt,
          options.promptTimeoutMs ?? ACP_PROMPT_TIMEOUT_MS,
          async (signal) => (await launchAndConfigure(providerSessionId, signal)).client,
          sessionTempDir,
          logFile,
          options.maxRateLimitRetries ?? DEFAULT_MAX_RATE_LIMIT_RETRIES,
          options.logPollIntervalMs ?? DEFAULT_LOG_POLL_INTERVAL_MS,
          profileDir,
          options.unsettledReplyVerifyGraceMs ?? DEFAULT_UNSETTLED_REPLY_VERIFY_GRACE_MS,
          options.unrequestedCancelGraceMs ?? DEFAULT_UNREQUESTED_CANCEL_GRACE_MS,
          options.cancelSettleGraceMs ?? ACP_CANCEL_SETTLE_GRACE_MS,
          options.backgroundHoldMs ?? BACKGROUND_HOLD_MS,
        );
        return session;
      } catch (error) {
        await rm(sessionTempDir, { recursive: true, force: true }).catch(() => undefined);
        throw error;
      }
    },
  };
}
