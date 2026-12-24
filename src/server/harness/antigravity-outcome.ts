/*
 * Adapted from pingdotgg/t3code, MIT License, Copyright (c) 2026 T3 Tools Inc.
 * Source: apps/server/src/provider/acp/AntigravityTurnOutcome.ts
 */
import { lstat, realpath } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isQuotaOrRateLimitMessage } from "./driver.js";

/** CORTEX_STEP_TYPE_USER_INPUT in the native trajectory. */
const USER_INPUT_STEP_TYPE = 14;
/** CORTEX_STEP_TYPE_ERROR_MESSAGE in the native trajectory. */
const ERROR_STEP_TYPE = 17;
/** CORTEX_STEP_TYPE_PLANNER_RESPONSE: the model answered within this turn. */
const PLANNER_RESPONSE_STEP_TYPE = 15;
/** CORTEX_STEP_STATUS_DONE in the native trajectory. */
const DONE_STEP_STATUS = 3;
/** Protobuf field numbers in exa.cortex_pb CortexStep / PlannerResponse. */
const STEP_PLANNER_RESPONSE_FIELD = 20;
const PLANNER_TOOL_CALLS_FIELD = 7;
/** The harness error text leads the payload; a Go stack trace follows it. */
const MAX_ERROR_PAYLOAD_BYTES = 16_384;
/** Upper bound when decoding a planner step payload to inspect tool calls. */
const MAX_PLANNER_PAYLOAD_BYTES = 1024 * 1024;
const NATIVE_SESSION_ID = /^[\w-]+$/;

const API_ERROR =
  /Error (\d{3}), Message: ((?:(?!, Status: |Error \d{3}, Message: ).)+), Status: ([A-Z_]+|\d{3}[^,\n]*)/s;
/**
 * Antigravity 1.5 writes "STATUS (code NNN): message", and a gateway can use the HTTP code as STATUS.
 * The protobuf length byte before a numeric STATUS can itself be an ASCII letter.
 */
const STATUS_ERROR = /((?<![A-Z_])[A-Z_]+|\d{3}) \(code (\d{3})\): (\P{Cc}+)/u;
const ERROR_JSON_START = /\{\s*"error"\s*:/g;
const QUOTA_EXHAUSTED = /\breason"?\s*:\s*"?QUOTA_EXHAUSTED\b/;
const INVALID_THINKING_SIGNATURE =
  /\bmessages\.\d+\.content\.\d+(?:\.thinking\.signature: Field required|: Invalid `signature` in `thinking` block)/;
/**
 * The harness refuses a history whose inline media outgrew its request budget. The media sits in
 * the native history, so every later prompt fails the same way.
 */
const INLINE_MEDIA_BUDGET_EXCEEDED = /\bmediaresolve: request inline media budget exceeded\b/;
/** Gemini rejects a saved empty, corrupted or malformed media item, again on every later prompt. */
const INVALID_MEDIA_MESSAGE =
  /^Unable to process input: the file or media data is empty, corrupted, or malformed\./;
const INVALID_MEDIA_GO_DETAILS =
  /Status: INVALID_ARGUMENT, Details: \[map\[[^\n]*\breason:INVALID_MEDIA\b/;
/** Go's HTTP client and Antigravity's stream reader write transport drops without an HTTP status. */
const STREAM_IDLE_TIMEOUT = /\brequest failed: stream idle timeout\b/;
const NETWORK_ISSUE_BANNER =
  /There was a network issue connecting to the server, please try again\./;
const TRANSPORT_ERROR_LINE =
  /\b(?:stream reading error|request failed: (?:Post|Get) "https?:\/\/[^"\n]{1,512}"): [^\n]{0,256}(?:unexpected EOF|(?<![A-Za-z0-9_])EOF|connection reset by peer|broken pipe|network is unreachable|no such host|TLS handshake timeout|i\/o timeout|context deadline exceeded|connection refused|use of closed network connection)(?![A-Za-z_])/;
const RESET_TIMESTAMP = /\bquotaResetTimeStamp"?\s*:\s*"?([^\s\]",}]+)/;
const RESET_DELAY =
  /\bquotaResetDelay"?\s*:\s*"?((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?=[\s\]",}])/;
const RETRY_DELAY =
  /\bretryDelay"?\s*:\s*"?((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?=[\s\]",}])/;
const RESETS_IN = /\bResets in ((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?!\w|\.\d)/;
const GO_DURATION_PART = /(\d+(?:\.\d+)?)(ns|us|µs|μs|ms|h|m|s)/g;
const GO_DURATION_UNIT_MS: Record<string, number> = {
  ns: 1e-6,
  us: 1e-3,
  µs: 1e-3,
  μs: 1e-3,
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
};

export interface AntigravityLastStep {
  readonly type: number;
  readonly payload: Uint8Array | null;
  readonly reachedModel: boolean;
  readonly plannerFinal?: boolean;
}

export interface AntigravityTurnFailure {
  readonly kind: "usage_limit" | "permission_error" | "provider_error";
  readonly message: string;
  readonly code?: string;
  readonly resetAt?: string;
  readonly verificationUrl?: string;
  readonly brokenSession: boolean;
  readonly recoverable: boolean;
}

export type AntigravityOutcomeCheckOptions =
  | number
  | {
      readonly nowMs?: number;
      readonly retired?: boolean;
    };

export type AntigravityOutcomeResult = AntigravityTurnFailure | "completed" | undefined;

export interface AntigravityOutcomeChecker {
  (
    stopReason: string | undefined,
    options?: number | { readonly nowMs?: number; readonly retired?: false },
  ): Promise<AntigravityTurnFailure | undefined>;
  (
    stopReason: string | undefined,
    options: { readonly nowMs?: number; readonly retired: true },
  ): Promise<AntigravityOutcomeResult>;
  (
    stopReason: string | undefined,
    options?: AntigravityOutcomeCheckOptions,
  ): Promise<AntigravityOutcomeResult>;
}

/**
 * Decodes length-delimited fields from a protobuf wire message, skipping varints and fixed fields.
 * Throws on malformed, truncated, or unsupported wire types so callers never mistake corrupt bytes
 * for valid proof.
 */
function readProtoLengthDelimitedFields(bytes: Uint8Array): Array<readonly [number, Uint8Array]> {
  const fields: Array<readonly [number, Uint8Array]> = [];
  let offset = 0;
  const readVarint = (): number => {
    let value = 0;
    for (let shift = 0; shift < 64; shift += 7) {
      const byte = bytes[offset++];
      if (byte === undefined) throw new Error("Truncated varint");
      if (shift === 63 && byte > 1) throw new Error("Overlong varint");
      value += (byte & 0x7f) * 2 ** shift;
      if (byte < 0x80) return value;
    }
    throw new Error("Overlong varint");
  };
  while (offset < bytes.length) {
    const key = readVarint();
    const wire = key % 8;
    const field = Math.floor(key / 8);
    if (field <= 0 || !Number.isSafeInteger(field)) throw new Error("Invalid field number");
    if (wire === 0) {
      readVarint();
    } else if (wire === 1) {
      if (offset + 8 > bytes.length) throw new Error("Truncated 64-bit field");
      offset += 8;
    } else if (wire === 5) {
      if (offset + 4 > bytes.length) throw new Error("Truncated 32-bit field");
      offset += 4;
    } else if (wire === 2) {
      const length = readVarint();
      if (!Number.isSafeInteger(length) || length < 0 || offset + length > bytes.length) {
        throw new Error("Truncated length-delimited field");
      }
      fields.push([field, bytes.subarray(offset, offset + length)]);
      offset += length;
    } else {
      throw new Error("Unsupported wire type");
    }
  }
  return fields;
}

/**
 * Inspects a binary protobuf `CortexStep` payload (`step_format === 0`) for a `planner_response`
 * (field 20) and reports whether it contains any `tool_calls` (field 7). Returns `undefined` when
 * the payload is malformed or lacks a `planner_response` message.
 */
export function antigravityPlannerStepHasToolCalls(payload: Uint8Array): boolean | undefined {
  try {
    const topFields = readProtoLengthDelimitedFields(payload);
    let sawPlannerResponse = false;
    for (const [field, value] of topFields) {
      if (field !== STEP_PLANNER_RESPONSE_FIELD) continue;
      sawPlannerResponse = true;
      const plannerFields = readProtoLengthDelimitedFields(value);
      for (const [plannerField] of plannerFields) {
        if (plannerField === PLANNER_TOOL_CALLS_FIELD) return true;
      }
    }
    return sawPlannerResponse ? false : undefined;
  } catch {
    return undefined;
  }
}

/** Records the latest observed Antigravity quota reset per profile dir so Usage can surface it. */
const observedQuotaResets = new Map<
  string,
  { resetAt?: string; observedAt: number; message: string }
>();

export function recordAntigravityQuotaHit(
  profileDir: string,
  info: { resetAt?: string; message: string },
  now = Date.now(),
): void {
  observedQuotaResets.set(profileDir, { ...info, observedAt: now });
}

export function getAntigravityQuotaHit(
  profileDir: string,
  now = Date.now(),
): { resetAt?: string; observedAt: number; message: string } | undefined {
  const entry = observedQuotaResets.get(profileDir);
  if (!entry) return undefined;
  if (entry.resetAt) {
    const resetMs = Date.parse(entry.resetAt);
    if (Number.isFinite(resetMs) && resetMs <= now) {
      observedQuotaResets.delete(profileDir);
      return undefined;
    }
  } else if (now - entry.observedAt > 30 * 60_000) {
    observedQuotaResets.delete(profileDir);
    return undefined;
  }
  return entry;
}

export function resetAntigravityQuotaHit(profileDir?: string): void {
  if (profileDir === undefined) observedQuotaResets.clear();
  else observedQuotaResets.delete(profileDir);
}

export function parseAntigravityResetAt(
  text: string,
  nowMs: number | null = Date.now(),
): string | undefined {
  const timestamp = RESET_TIMESTAMP.exec(text)?.[1];
  if (timestamp !== undefined && Number.isFinite(Date.parse(timestamp))) {
    return new Date(Date.parse(timestamp)).toISOString();
  }
  if (nowMs === null) return undefined;
  const delay =
    RESET_DELAY.exec(text)?.[1] ?? RETRY_DELAY.exec(text)?.[1] ?? RESETS_IN.exec(text)?.[1];
  if (!delay) return undefined;
  let delayMs = 0;
  for (const [, amount, unit] of delay.matchAll(GO_DURATION_PART)) {
    delayMs += Number(amount) * (GO_DURATION_UNIT_MS[unit!] ?? 0);
  }
  return delayMs > 0 ? new Date(nowMs + delayMs).toISOString() : undefined;
}

function formatResetSuffix(resetAt: string | undefined, nowMs: number | null): string {
  if (!resetAt || nowMs === null) return "";
  const ms = Date.parse(resetAt) - nowMs;
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const totalSeconds = Math.ceil(ms / 1000);
  if (totalSeconds < 60) return ` Resets in ${totalSeconds}s.`;
  const totalMinutes = Math.ceil(totalSeconds / 60);
  if (totalMinutes < 60) return ` Resets in ${totalMinutes}m.`;
  const hours = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  return mins > 0 ? ` Resets in ${hours}h ${mins}m.` : ` Resets in ${hours}h.`;
}

function statusError(text: string) {
  const match = STATUS_ERROR.exec(text);
  return match === null ? null : ([match[0], match[2], match[3], match[1]] as const);
}

function balancedJsonObject(text: string, start: number): string | undefined {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return undefined;
}

interface GoogleErrorInfo {
  "@type"?: unknown;
  domain?: unknown;
  reason?: unknown;
  metadata?: { validation_url?: unknown } | null;
}

/** The `ErrorInfo` details of every HTTP error body in `text` with this code and status. */
function errorInfos(text: string, code: number, status: string): GoogleErrorInfo[] {
  const infos: GoogleErrorInfo[] = [];
  for (const match of text.matchAll(ERROR_JSON_START)) {
    const json = balancedJsonObject(text, match.index ?? 0);
    if (!json) continue;
    try {
      const { error } = JSON.parse(json) as {
        error?: { code?: unknown; status?: unknown; details?: unknown } | null;
      };
      if (error?.code !== code || error.status !== status || !Array.isArray(error.details))
        continue;
      for (const detail of error.details) {
        if (!detail || typeof detail !== "object") continue;
        const info = detail as GoogleErrorInfo;
        if (info["@type"] === "type.googleapis.com/google.rpc.ErrorInfo") infos.push(info);
      }
    } catch {
      /* Ignore malformed JSON snippets. */
    }
  }
  return infos;
}

function verificationUrlFrom(text: string): string | undefined {
  const info = errorInfos(text, 403, "PERMISSION_DENIED").find(
    ({ domain, reason }) =>
      domain === "cloudcode-pa.googleapis.com" && reason === "VALIDATION_REQUIRED",
  );
  if (!info) return undefined;
  const url = info.metadata?.validation_url;
  return typeof url === "string" && /^https?:\/\//i.test(url) ? url : "";
}

function isInvalidMedia(text: string, httpStatus: string, message: string, status: string) {
  if (httpStatus !== "400" || status !== "INVALID_ARGUMENT") return false;
  return (
    INVALID_MEDIA_MESSAGE.test(message.trim()) ||
    INVALID_MEDIA_GO_DETAILS.test(text) ||
    errorInfos(text, 400, "INVALID_ARGUMENT").some(({ reason }) => reason === "INVALID_MEDIA")
  );
}

/** The saved conversation fails every later prompt, so only a fresh session can go on. */
function brokenConversation(code: string, problem: string): AntigravityTurnFailure {
  return {
    kind: "provider_error",
    message: `Antigravity's saved conversation ${problem}. The next message starts a fresh Antigravity session with this thread's context.`,
    code,
    brokenSession: true,
    recoverable: false,
  };
}

export function evaluateAntigravityTurnOutcome(
  stopReason: string | undefined,
  step: AntigravityLastStep | undefined,
  nowMs: number | null = Date.now(),
): AntigravityTurnFailure | undefined {
  const errorText =
    step?.type === ERROR_STEP_TYPE
      ? new TextDecoder().decode(step.payload ?? new Uint8Array())
      : undefined;
  // The Antigravity ACP agent maps QUOTA_EXHAUSTED stop reason to `refusal`.
  if (errorText === undefined && stopReason !== "refusal") return undefined;
  const text = errorText ?? "";
  const apiError = API_ERROR.exec(text) ?? statusError(text);
  const resetAt = parseAntigravityResetAt(text, nowMs);

  if (stopReason === "refusal" || QUOTA_EXHAUSTED.test(text)) {
    return {
      kind: "usage_limit",
      message: `You have reached your Antigravity quota for this period.${formatResetSuffix(resetAt, nowMs)}`,
      code: apiError?.[3] ?? "QUOTA_EXHAUSTED",
      ...(resetAt ? { resetAt } : {}),
      brokenSession: false,
      recoverable: true,
    };
  }

  if (INVALID_THINKING_SIGNATURE.test(text)) {
    return brokenConversation("INVALID_THINKING_SIGNATURE", "can no longer be sent to the model");
  }

  if (INLINE_MEDIA_BUDGET_EXCEEDED.test(text)) {
    return brokenConversation(
      "INLINE_MEDIA_BUDGET_EXCEEDED",
      "holds more images, audio or video than it can send to the model",
    );
  }

  const verificationUrl = verificationUrlFrom(text);
  if (verificationUrl !== undefined) {
    return {
      kind: "permission_error",
      message: verificationUrl
        ? `Verify your Google account (${verificationUrl}), then retry this turn.`
        : "Verify your Google account, then retry this turn.",
      code: "VALIDATION_REQUIRED",
      ...(verificationUrl ? { verificationUrl } : {}),
      brokenSession: false,
      recoverable: true,
    };
  }

  if (apiError === null) {
    const streamIdleTimeout = STREAM_IDLE_TIMEOUT.test(text);
    if (streamIdleTimeout || NETWORK_ISSUE_BANNER.test(text) || TRANSPORT_ERROR_LINE.test(text)) {
      return {
        kind: "provider_error",
        message: streamIdleTimeout
          ? "Antigravity timed out waiting for a response from the server. Retry this turn."
          : "There was a network issue connecting to Antigravity. Retry this turn.",
        code: streamIdleTimeout ? "STREAM_IDLE_TIMEOUT" : "NETWORK_ERROR",
        brokenSession: false,
        recoverable: true,
      };
    }
    const rateLimited = isQuotaOrRateLimitMessage(text);
    return {
      kind: rateLimited ? "usage_limit" : "provider_error",
      message: rateLimited
        ? `You have reached your Antigravity quota for this period.${formatResetSuffix(resetAt, nowMs)}`
        : "Antigravity stopped this turn because of an error.",
      ...(resetAt ? { resetAt } : {}),
      brokenSession: false,
      recoverable: true,
    };
  }

  const [, httpStatus, message, status] = apiError;
  if (isInvalidMedia(text, httpStatus!, message!, status!)) {
    return brokenConversation(
      "INVALID_MEDIA",
      "contains empty or corrupted media and can no longer be sent to the model",
    );
  }
  const rateLimited = httpStatus === "429" || isQuotaOrRateLimitMessage(status);
  // A 404 before the model answered indicates an unknown/unentitled model; after, a transient edge error.
  const unentitledNotFound = httpStatus === "404" && step?.reachedModel !== true;
  return {
    kind: rateLimited ? "usage_limit" : "provider_error",
    message: `${message!.trim()}${rateLimited ? formatResetSuffix(resetAt, nowMs) : ""}`,
    code: status,
    ...(resetAt ? { resetAt } : {}),
    brokenSession: false,
    recoverable: !unentitledNotFound,
  };
}

/**
 * Resolves a path under the Antigravity profile one component at a time, refusing links, so a file
 * an agent planted there never redirects a read.
 */
export async function resolveSafeManagedPath(
  root: string,
  segments: readonly string[],
  kind: "directory" | "file",
): Promise<{ path: string; dev: number; ino: number } | undefined> {
  let current = root;
  for (let i = 0; i < segments.length; i += 1) {
    current = join(current, segments[i]!);
    const info = await lstat(current).catch(() => undefined);
    if (!info || info.isSymbolicLink()) return undefined;
    const expectedDir = i < segments.length - 1 || kind === "directory";
    if (expectedDir ? !info.isDirectory() : !info.isFile()) return undefined;
    if (i === segments.length - 1) {
      const resolved = await realpath(current).catch(() => undefined);
      // `root` has no links in it, so any difference is a link that was just put in place.
      if (resolved !== current) return undefined;
      return { path: resolved, dev: info.dev, ino: info.ino };
    }
  }
  return undefined;
}

/** Nothing at all when the log cannot be read, and no `steps` when it has none yet. */
function readSteps<T>(
  file: string,
  fn: (db: DatabaseSync) => T,
): { steps: T | undefined } | undefined {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    db.exec("PRAGMA busy_timeout = 100");
    const hasSteps =
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'steps'").get() !==
      undefined;
    return { steps: hasSteps ? fn(db) : undefined };
  } catch {
    return undefined;
  } finally {
    try {
      db?.close();
    } catch {
      /* Already closed. */
    }
  }
}

/**
 * `steered` marks a prompt sent while the agent was still at work on an earlier one. A reply then
 * counts only once the agent has read this prompt, or the earlier work's last words would end it.
 */
export async function watchAntigravityPromptOutcome(
  profileDirectory: string | undefined,
  sessionId: string,
  steered = false,
): Promise<AntigravityOutcomeChecker> {
  const resolveOptions = (options?: AntigravityOutcomeCheckOptions) => {
    const opts = typeof options === "number" ? { nowMs: options } : options;
    const retired = opts?.retired === true;
    const nowMs = retired ? null : (opts?.nowMs ?? Date.now());
    return { retired, nowMs };
  };

  const typedOnly = (async (
    stopReason: string | undefined,
    options?: AntigravityOutcomeCheckOptions,
  ): Promise<AntigravityOutcomeResult> => {
    const { nowMs } = resolveOptions(options);
    return evaluateAntigravityTurnOutcome(stopReason, undefined, nowMs);
  }) as AntigravityOutcomeChecker;

  if (!profileDirectory || !NATIVE_SESSION_ID.test(sessionId)) return typedOnly;

  const root = await realpath(profileDirectory).catch(() => undefined);
  if (!root) return typedOnly;
  const conversationsDir = await resolveSafeManagedPath(
    root,
    ["antigravity-acp", "conversations"],
    "directory",
  );
  if (!conversationsDir) return typedOnly;

  const segments = ["antigravity-acp", "conversations", `${sessionId}.db`] as const;
  const before = await resolveSafeManagedPath(root, segments, "file");
  if (!before) {
    // If a foreign link/non-regular file already sits at that path, do not trust it.
    const exists = await lstat(join(root, ...segments)).then(
      () => true,
      () => false,
    );
    if (exists) return typedOnly;
  }

  const baseline = before
    ? readSteps(before.path, (db) => {
        const row = db.prepare("SELECT max(idx) AS idx FROM steps").get() as
          | { idx?: unknown }
          | undefined;
        return typeof row?.idx === "number" ? row.idx : -1;
      })
    : { steps: -1 };
  // Without a baseline an earlier prompt's error or reply would be taken for this one's.
  if (!baseline) return typedOnly;
  const startIndex = baseline.steps ?? -1;

  return (async (
    stopReason: string | undefined,
    options?: AntigravityOutcomeCheckOptions,
  ): Promise<AntigravityOutcomeResult> => {
    const { retired, nowMs } = resolveOptions(options);
    const after = await resolveSafeManagedPath(root, segments, "file");
    const sameFile =
      after !== undefined &&
      (before === undefined || (after.dev === before.dev && after.ino === before.ino));
    const step = sameFile
      ? readSteps(after.path, (db): AntigravityLastStep | undefined => {
          const columns = new Set(
            (
              db.prepare("SELECT name FROM pragma_table_info('steps')").all() as {
                name?: unknown;
              }[]
            )
              .map((col) => col.name)
              .filter((name): name is string => typeof name === "string"),
          );
          const hasStatus = columns.has("status");
          const hasFormat = columns.has("step_format");
          const row = db
            .prepare(
              `SELECT idx, step_type AS type,
                 ${hasStatus ? "status" : "NULL"} AS status,
                 ${hasFormat ? "step_format" : "NULL"} AS format,
                 substr(step_payload, 1, ?) AS payload
               FROM steps WHERE idx > ? ORDER BY idx DESC LIMIT 1`,
            )
            .get(MAX_ERROR_PAYLOAD_BYTES, startIndex) as
            | {
                idx?: unknown;
                type?: unknown;
                status?: unknown;
                format?: unknown;
                payload?: unknown;
              }
            | undefined;
          if (typeof row?.type !== "number" || typeof row.idx !== "number") return undefined;
          const reachedModel =
            db
              .prepare("SELECT 1 FROM steps WHERE idx > ? AND step_type = ? LIMIT 1")
              .get(startIndex, PLANNER_RESPONSE_STEP_TYPE) !== undefined;
          const status = typeof row.status === "number" ? row.status : null;
          let plannerFinal = row.type === PLANNER_RESPONSE_STEP_TYPE && status === DONE_STEP_STATUS;
          if (plannerFinal && steered) {
            plannerFinal =
              db
                .prepare("SELECT 1 FROM steps WHERE idx > ? AND idx < ? AND step_type = ? LIMIT 1")
                .get(startIndex, row.idx, USER_INPUT_STEP_TYPE) !== undefined;
          }
          if (plannerFinal && hasFormat) {
            if (row.format !== 0) {
              plannerFinal = false;
            } else {
              const fullRow = db
                .prepare(
                  "SELECT step_payload FROM steps WHERE idx = ? AND length(step_payload) <= ?",
                )
                .get(row.idx, MAX_PLANNER_PAYLOAD_BYTES) as { step_payload?: unknown } | undefined;
              plannerFinal =
                fullRow?.step_payload instanceof Uint8Array &&
                antigravityPlannerStepHasToolCalls(fullRow.step_payload) === false;
            }
          }
          return {
            type: row.type,
            payload: row.payload instanceof Uint8Array ? row.payload : null,
            reachedModel,
            plannerFinal,
          };
        })?.steps
      : undefined;
    const failure = evaluateAntigravityTurnOutcome(stopReason, step, nowMs);
    if (retired && failure === undefined && step?.plannerFinal === true) {
      return "completed";
    }
    return failure;
  }) as AntigravityOutcomeChecker;
}
