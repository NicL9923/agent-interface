import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { mkdir, mkdtemp, open, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { CredentialSource, NativeHarnessKind } from "../shared/harness.js";
import type { UsageWindow } from "../shared/account-usage.js";
import { childEnv, type ChildEnv } from "./child-env.js";
import { execFileAsync, spawn } from "./child-process.js";
import { defaultAntigravityProfileDir } from "./harness/antigravity-driver.js";
import { createJsonlFramer } from "./harness/jsonl-framer.js";
import { resolveLinuxCaBundlePath } from "./harness/driver.js";
import { getAntigravityQuotaHit } from "./harness/antigravity-outcome.js";
import { openJsonRpcStdio } from "./harness/json-rpc-stdio.js";
import { VENDOR_KEY_PROBES } from "./provider-methods.js";

export interface ProviderUsageProbeResult {
  windows: UsageWindow[];
  plan?: string | null;
  details?: string[];
  bankedResets?: number;
  unavailableReason?: string | null;
  transient?: boolean;
}

export interface ProviderUsageAccountTarget {
  harness: NativeHarnessKind;
  vendor: string;
  source: CredentialSource;
  env?: Record<string, string>;
  unsetEnv?: string[];
  /** The account that holds this sign-in. Its limits are not readable from the server's account. */
  osUser?: string;
}

const SESSION_MINS = 5 * 60;
const WEEK_MINS = 7 * 24 * 60;
const MONTH_MINS = 30 * 24 * 60;
const PROBE_TIMEOUT_MS = 8_000;

const CODEX_PLAN_LABELS: Record<string, string> = {
  free: "Free",
  go: "Go",
  plus: "Plus",
  pro: "Pro",
  prolite: "Pro 100",
  promax: "Pro 500",
  self_serve_business_prolite: "Business Premium",
  self_serve_business_usage_based: "Business",
  team: "Business",
  business: "Business",
  ent26: "Enterprise",
  enterprise_cbp_automation: "Enterprise",
  enterprise_cbp_usage_based: "Enterprise",
  enterprise: "Enterprise",
  edu_plus: "Edu",
  edu_pro: "Edu",
  edu: "Edu",
};

const CLAUDE_PROBE_ARGS = [
  "--print",
  "--input-format",
  "stream-json",
  "--output-format",
  "stream-json",
  "--verbose",
  "--no-session-persistence",
  "--settings",
  JSON.stringify({ disableAllHooks: true }),
  "--mcp-config",
  JSON.stringify({ mcpServers: {} }),
  "--strict-mcp-config",
] as const;

const ANTIGRAVITY_STRIPPED_ENV_KEYS = new Set([
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_GENAI_USE_VERTEXAI",
  "GCLOUD_PROJECT",
  "CLOUDSDK_CORE_PROJECT",
  "AGY_ACP_CCPA_PROJECT",
  "AGY_ACP_ENABLE_OAUTH",
  "GEMINI_HOME",
  "CHROME_CRASHPAD_PIPE_NAME",
  "ELECTRON_RUN_AS_NODE",
]);

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, value));
}

function isoFromEpochSeconds(value: unknown): string | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  return new Date(value * 1000).toISOString();
}

function isoFromString(value: unknown, requirePositive = false): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed) || (requirePositive && parsed <= 0)) return null;
  return new Date(parsed).toISOString();
}

function formatPlanName(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const clean = raw.trim().replace(/[_-]+/g, " ");
  return clean.replace(/\b[a-z]/g, (ch) => ch.toUpperCase());
}

function formatCodexPlanName(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const mapped = CODEX_PLAN_LABELS[raw.trim().toLowerCase()];
  return mapped ?? formatPlanName(raw);
}

function buildProbeEnv(
  driver: NativeHarnessKind,
  overrides?: Record<string, string>,
  unsetEnv?: readonly string[],
): ChildEnv {
  return childEnv({
    driver,
    ...(unsetEnv !== undefined ? { unset: unsetEnv } : {}),
    ...(overrides !== undefined ? { values: overrides } : {}),
  });
}

export function parseCodexRateLimitsResponse(raw: unknown): ProviderUsageProbeResult {
  if (!raw || typeof raw !== "object") {
    return { windows: [], transient: true };
  }
  const response = raw as {
    rateLimits?: Record<string, unknown> | null;
    rateLimitsByLimitId?: Record<string, Record<string, unknown>> | null;
    rateLimitResetCredits?: { availableCount?: unknown } | null;
    resetCredits?: { availableCount?: unknown } | null;
  };
  const snapshot =
    (response.rateLimitsByLimitId && typeof response.rateLimitsByLimitId.codex === "object"
      ? response.rateLimitsByLimitId.codex
      : undefined) ?? response.rateLimits;
  if (!snapshot || typeof snapshot !== "object") {
    return { windows: [], transient: true };
  }
  const limitId = typeof snapshot.limitId === "string" ? snapshot.limitId : undefined;
  if (limitId && limitId !== "codex") {
    return { windows: [] };
  }
  const planType = typeof snapshot.planType === "string" ? snapshot.planType : undefined;
  const normalizedPlan = planType?.trim().toLowerCase();
  const isMonthlyPlan = normalizedPlan === "free" || normalizedPlan === "go";
  const windows: UsageWindow[] = [];

  const positions = [
    ["primary", snapshot.primary, isMonthlyPlan ? MONTH_MINS : SESSION_MINS],
    ["secondary", snapshot.secondary, WEEK_MINS],
  ] as const;

  for (const [, entry, fallbackMins] of positions) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as {
      usedPercent?: unknown;
      resetsAt?: unknown;
      windowDurationMins?: unknown;
    };
    if (typeof rec.usedPercent !== "number" || !Number.isFinite(rec.usedPercent)) continue;
    const mins =
      typeof rec.windowDurationMins === "number" && Number.isFinite(rec.windowDurationMins)
        ? rec.windowDurationMins
        : fallbackMins;
    const label = mins >= MONTH_MINS ? "Monthly" : mins >= WEEK_MINS ? "Weekly" : "Session";
    windows.push({
      label,
      usedPercent: clampPercent(rec.usedPercent),
      resetsAt: isoFromEpochSeconds(rec.resetsAt),
      detail: null,
      scope: "account",
    });
  }

  const individual = snapshot.individualLimit as
    | { remainingPercent?: unknown; resetsAt?: unknown }
    | null
    | undefined;
  if (
    individual &&
    typeof individual === "object" &&
    typeof individual.remainingPercent === "number" &&
    Number.isFinite(individual.remainingPercent)
  ) {
    windows.push({
      label: "Monthly credit limit",
      usedPercent: clampPercent(100 - individual.remainingPercent),
      resetsAt: isoFromEpochSeconds(individual.resetsAt),
      detail: null,
      scope: "account",
    });
  }

  const resetCredits = response.rateLimitResetCredits ?? response.resetCredits;
  const bankedResets =
    typeof resetCredits?.availableCount === "number" && Number.isFinite(resetCredits.availableCount)
      ? Math.max(0, Math.floor(resetCredits.availableCount))
      : 0;

  return {
    windows,
    plan: formatCodexPlanName(planType),
    bankedResets,
  };
}

export function parseClaudeUsageResponse(raw: unknown): ProviderUsageProbeResult {
  if (!raw || typeof raw !== "object") {
    return { windows: [], transient: true };
  }
  const response = raw as {
    rate_limits_available?: unknown;
    rate_limits?: {
      five_hour?: { utilization?: unknown; resets_at?: unknown } | null;
      seven_day?: { utilization?: unknown; resets_at?: unknown } | null;
      model_scoped?: unknown;
      spend?: {
        enabled?: unknown;
        used?: { amount_minor?: unknown; currency?: unknown; exponent?: unknown };
        limit?: { amount_minor?: unknown; currency?: unknown; exponent?: unknown };
      } | null;
      extra_usage?: {
        is_enabled?: unknown;
        used_credits?: unknown;
        monthly_limit?: unknown;
        utilization?: unknown;
      } | null;
    } | null;
  };
  if (!response.rate_limits_available || !response.rate_limits) {
    return { windows: [] };
  }
  const rl = response.rate_limits;
  const windows: UsageWindow[] = [];
  if (
    rl.five_hour &&
    typeof rl.five_hour.utilization === "number" &&
    Number.isFinite(rl.five_hour.utilization)
  ) {
    windows.push({
      label: "Session",
      usedPercent: clampPercent(rl.five_hour.utilization),
      resetsAt: isoFromString(rl.five_hour.resets_at),
      detail: null,
      scope: "account",
    });
  }
  if (
    rl.seven_day &&
    typeof rl.seven_day.utilization === "number" &&
    Number.isFinite(rl.seven_day.utilization)
  ) {
    windows.push({
      label: "Weekly",
      usedPercent: clampPercent(rl.seven_day.utilization),
      resetsAt: isoFromString(rl.seven_day.resets_at),
      detail: null,
      scope: "account",
    });
  }
  if (Array.isArray(rl.model_scoped)) {
    for (const entry of rl.model_scoped) {
      if (!entry || typeof entry !== "object") continue;
      const scoped = entry as {
        display_name?: unknown;
        utilization?: unknown;
        resets_at?: unknown;
      };
      if (
        typeof scoped.display_name !== "string" ||
        typeof scoped.utilization !== "number" ||
        !Number.isFinite(scoped.utilization)
      )
        continue;
      windows.push({
        label: `Weekly · ${scoped.display_name}`,
        usedPercent: clampPercent(scoped.utilization),
        resetsAt: isoFromString(scoped.resets_at),
        detail: null,
        scope: "model",
      });
    }
  }
  let spendPercent: number | undefined;
  if (
    rl.spend?.enabled &&
    typeof rl.spend.used?.amount_minor === "number" &&
    Number.isFinite(rl.spend.used.amount_minor) &&
    typeof rl.spend.limit?.amount_minor === "number" &&
    Number.isFinite(rl.spend.limit.amount_minor) &&
    rl.spend.limit.amount_minor > 0 &&
    rl.spend.used.currency === rl.spend.limit.currency &&
    rl.spend.used.exponent === rl.spend.limit.exponent
  ) {
    spendPercent = clampPercent((rl.spend.used.amount_minor / rl.spend.limit.amount_minor) * 100);
  } else if (rl.extra_usage?.is_enabled === true) {
    const monthlyLimit =
      typeof rl.extra_usage.monthly_limit === "number" &&
      Number.isFinite(rl.extra_usage.monthly_limit)
        ? rl.extra_usage.monthly_limit
        : undefined;
    if (monthlyLimit === 0) {
      // Zero spend cap: omit Monthly spend window rather than emitting a broken or NaN window.
    } else if (
      typeof rl.extra_usage.used_credits === "number" &&
      Number.isFinite(rl.extra_usage.used_credits) &&
      monthlyLimit !== undefined &&
      monthlyLimit > 0
    ) {
      spendPercent = clampPercent((rl.extra_usage.used_credits / monthlyLimit) * 100);
    } else if (
      typeof rl.extra_usage.utilization === "number" &&
      Number.isFinite(rl.extra_usage.utilization)
    ) {
      spendPercent = clampPercent(rl.extra_usage.utilization);
    }
  }
  if (spendPercent !== undefined) {
    windows.push({
      label: "Monthly spend",
      usedPercent: spendPercent,
      resetsAt: null,
      detail: null,
      scope: "account",
    });
  }
  return { windows };
}

export function parseAntigravityUsageOutput(stdout: string): ProviderUsageProbeResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { windows: [], transient: true };
  }
  if (!parsed || typeof parsed !== "object") {
    return { windows: [], transient: true };
  }
  const response = parsed as {
    status?: unknown;
    command?: {
      name?: unknown;
      data?: {
        groups?: unknown;
      } | null;
    } | null;
  };
  if (
    response.status !== "SUCCESS" ||
    response.command?.name !== "usage" ||
    !Array.isArray(response.command.data?.groups)
  ) {
    return { windows: [], transient: true };
  }
  const windows: UsageWindow[] = [];
  for (const rawGroup of response.command.data.groups) {
    if (!rawGroup || typeof rawGroup !== "object") continue;
    const group = rawGroup as { name?: unknown; buckets?: unknown };
    if (!Array.isArray(group.buckets)) continue;
    const groupName =
      typeof group.name === "string" && group.name.trim() ? group.name.trim() : "Antigravity";
    for (const rawBucket of group.buckets) {
      if (!rawBucket || typeof rawBucket !== "object") continue;
      const bucket = rawBucket as {
        id?: unknown;
        name?: unknown;
        window?: unknown;
        remaining_fraction?: unknown;
        reset_time?: unknown;
      };
      if (
        typeof bucket.remaining_fraction !== "number" ||
        !Number.isFinite(bucket.remaining_fraction)
      ) {
        continue;
      }
      const windowLabel =
        bucket.window === "5h"
          ? "5-hour"
          : bucket.window === "weekly"
            ? "Weekly"
            : typeof bucket.name === "string" && bucket.name.trim()
              ? bucket.name.trim()
              : "Quota";
      windows.push({
        label: `${groupName} · ${windowLabel}`,
        usedPercent: clampPercent((1 - bucket.remaining_fraction) * 100),
        resetsAt: isoFromString(bucket.reset_time, true),
        detail: null,
        scope: "account",
      });
    }
  }
  if (windows.length === 0) {
    return { windows: [], transient: true };
  }
  return { windows };
}

async function probeCodexUsage(
  env: ChildEnv,
  timeoutMs: number,
): Promise<ProviderUsageProbeResult> {
  const rpc = openJsonRpcStdio({
    command: "codex",
    args: ["app-server"],
    env,
    requestTimeoutMs: timeoutMs,
  });
  try {
    await rpc.request("initialize", {
      clientInfo: { name: "wildbots", title: "WildBots", version: "1.0.0" },
      capabilities: { experimentalApi: true },
    });
    const response = await rpc.request("account/rateLimits/read", null);
    return parseCodexRateLimitsResponse(response);
  } catch {
    return {
      windows: [],
      transient: true,
    };
  } finally {
    await rpc.close().catch(() => undefined);
  }
}

function buildClaudeProbeEnv(env: ChildEnv): ChildEnv {
  return env.without("FORCE_CODE_TERMINAL").with({
    ENABLE_CLAUDEAI_MCP_SERVERS: "false",
    CLAUDE_CODE_AUTO_CONNECT_IDE: "0",
    CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL: "1",
  });
}

async function probeClaudeUsage(
  env: ChildEnv,
  timeoutMs: number,
  claudeCommand = "claude",
): Promise<ProviderUsageProbeResult> {
  return await new Promise<ProviderUsageProbeResult>((resolve) => {
    const child = spawn(claudeCommand, [...CLAUDE_PROBE_ARGS], {
      stdio: ["pipe", "pipe", "ignore"],
      env: buildClaudeProbeEnv(env),
      windowsHide: true,
    });
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const initId = `init-${randomUUID()}`;
    const usageId = `usage-${randomUUID()}`;
    let plan: string | null = null;
    const decoder = new StringDecoder("utf8");
    const frame = createJsonlFramer();

    child.stdin.on("error", () => undefined);

    const finish = (result: ProviderUsageProbeResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.stdin.end();
      } catch {
        /* Already closed. */
      }
      if (child.exitCode === null && child.signalCode === null && (child.pid ?? 0) > 1) {
        try {
          child.kill("SIGTERM");
        } catch {
          /* Already exited. */
        }
        killTimer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            try {
              child.kill("SIGKILL");
            } catch {
              /* Already exited. */
            }
          }
        }, 500);
        killTimer.unref?.();
      }
      resolve(result);
    };

    const timer = setTimeout(() => finish({ windows: [], transient: true }), timeoutMs);
    timer.unref?.();

    const sendControl = (requestId: string, request: Record<string, unknown>) => {
      if (settled || child.stdin.destroyed) return;
      child.stdin.write(
        `${JSON.stringify({ type: "control_request", request_id: requestId, request })}\n`,
      );
    };

    child.stdout.on("data", (chunk: Buffer) => {
      for (const line of frame(decoder.write(chunk))) {
        let parsed: Record<string, unknown>;
        try {
          const value: unknown = JSON.parse(line);
          if (!value || typeof value !== "object") continue;
          parsed = value as Record<string, unknown>;
        } catch {
          continue;
        }
        if (
          parsed.type !== "control_response" ||
          !parsed.response ||
          typeof parsed.response !== "object"
        )
          continue;
        const resp = parsed.response as {
          subtype?: unknown;
          request_id?: unknown;
          response?: Record<string, unknown>;
        };
        if (resp.request_id === initId) {
          if (resp.subtype === "success") {
            const account = resp.response?.account as { subscriptionType?: unknown } | undefined;
            plan = formatPlanName(account?.subscriptionType);
            sendControl(usageId, { subtype: "get_usage", skip_behaviors: true });
          } else {
            finish({ windows: [], transient: true });
          }
        } else if (resp.request_id === usageId) {
          if (resp.subtype === "success" && resp.response) {
            const parsedUsage = parseClaudeUsageResponse(resp.response);
            finish({ ...parsedUsage, ...(plan ? { plan } : {}) });
          } else {
            finish({ windows: [], ...(plan ? { plan } : {}), transient: true });
          }
        }
      }
    });

    child.on("error", () => {
      clearTimeout(killTimer);
      finish({ windows: [], transient: true });
    });
    child.on("exit", () => {
      clearTimeout(killTimer);
      finish({ windows: [], ...(plan ? { plan } : {}), transient: true });
    });

    sendControl(initId, { subtype: "initialize" });
  });
}

async function probeOpenRouterUsage(
  apiKey: string,
  timeoutMs: number,
  fetchImpl: typeof fetch = fetch,
): Promise<ProviderUsageProbeResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const probe = VENDOR_KEY_PROBES.openrouter!;
    const response = await fetchImpl(probe.url, {
      headers: probe.headers(apiKey),
      signal: controller.signal,
    });
    if (!response.ok) return { windows: [], transient: response.status >= 500 };
    const body = (await response.json()) as {
      data?: {
        usage?: unknown;
        limit?: unknown;
        limit_remaining?: unknown;
        is_free_tier?: unknown;
      };
    };
    const data = body.data;
    if (!data || typeof data !== "object") return { windows: [] };
    const usage =
      typeof data.usage === "number" && Number.isFinite(data.usage) ? data.usage : undefined;
    const limit =
      typeof data.limit === "number" && Number.isFinite(data.limit) && data.limit > 0
        ? data.limit
        : undefined;
    const remaining =
      typeof data.limit_remaining === "number" && Number.isFinite(data.limit_remaining)
        ? data.limit_remaining
        : limit !== undefined && usage !== undefined
          ? Math.max(0, limit - usage)
          : undefined;
    const windows: UsageWindow[] = [];
    const details: string[] = [];
    if (limit !== undefined && usage !== undefined) {
      windows.push({
        label: "Credit limit",
        usedPercent: clampPercent((usage / limit) * 100),
        resetsAt: null,
        detail: `$${usage.toFixed(2)} of $${limit.toFixed(2)} used${remaining !== undefined ? ` ($${remaining.toFixed(2)} left)` : ""}`,
        scope: "account",
      });
    } else if (usage !== undefined) {
      details.push(`$${usage.toFixed(2)} spent on OpenRouter`);
    }
    return {
      windows,
      plan: data.is_free_tier === true ? "Free tier" : null,
      ...(details.length ? { details } : {}),
    };
  } catch {
    return { windows: [], transient: true };
  } finally {
    clearTimeout(timer);
  }
}

function antigravityQuotaHitResult(
  profileDir: string,
  nowMs: number,
): ProviderUsageProbeResult | undefined {
  const hit = getAntigravityQuotaHit(profileDir, nowMs);
  if (!hit) return undefined;
  return {
    windows: [
      {
        label: "Quota",
        usedPercent: 100,
        resetsAt: hit.resetAt ?? null,
        detail: null,
        scope: "account",
      },
    ],
  };
}

function buildAntigravityUsageEnv(
  overrides: Record<string, string> | undefined,
  unsetEnv: readonly string[] | undefined,
  usageHome: string | undefined,
): ChildEnv {
  const stripped = (key: string) =>
    ANTIGRAVITY_STRIPPED_ENV_KEYS.has(key) || key.startsWith("GOOGLE_CLOUD_");
  const unset = [
    ...(unsetEnv ?? []),
    ...ANTIGRAVITY_STRIPPED_ENV_KEYS,
    ...Object.keys(process.env).filter((key) => key.startsWith("GOOGLE_CLOUD_")),
  ];
  const env = childEnv({
    driver: "antigravity",
    unset,
    values: Object.fromEntries(Object.entries(overrides ?? {}).filter(([key]) => !stripped(key))),
  });
  const caBundle = resolveLinuxCaBundlePath(env.variables);
  return env.with({
    SSH_CONNECTION: env.get("SSH_CONNECTION") || "127.0.0.1 0 127.0.0.1 0",
    AGY_ACP_FORCE_FILE_STORAGE: "1",
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    ...(usageHome ? { HOME: usageHome, USERPROFILE: usageHome } : {}),
    ...(caBundle ? { SSL_CERT_FILE: caBundle } : {}),
  });
}

/**
 * Hold each directory open and address its children through the open directory's identity.
 * A later rename or symlink substitution cannot redirect a token read or legacy unlink.
 * Darwin's /dev/fd does not support child paths, so use its volume/file-ID namespace.
 */
async function withProfileDirectory<T>(
  path: string,
  action: (dir: string) => Promise<T>,
): Promise<T> {
  const dir = await open(
    path,
    fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW,
  );
  try {
    if (process.platform === "darwin") {
      const { dev, ino } = await dir.stat({ bigint: true });
      return await action(`/.vol/${dev}/${ino}`);
    }
    return await action(`/proc/self/fd/${dir.fd}`);
  } finally {
    await dir.close();
  }
}

const AGY_TOKEN = "antigravity-oauth-token";

async function readUsageToken(profileDir: string): Promise<Buffer | undefined> {
  return withProfileDirectory(join(profileDir, "antigravity-acp"), async (dir) => {
    const token = await open(
      join(dir, AGY_TOKEN),
      fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
    );
    try {
      const info = await token.stat();
      if (!info.isFile() || info.nlink !== 1) return undefined;
      return await token.readFile();
    } finally {
      await token.close();
    }
  });
}

/** Only remove the old token and empty directories. unlink never follows a final symlink. */
async function removeLegacyUsageHomeToken(profileDir: string): Promise<void> {
  const levels = ["usage-home", ".gemini", "antigravity-cli"];
  async function clean(parent: string, depth: number): Promise<void> {
    const part = levels[depth];
    if (!part) {
      await unlink(join(parent, AGY_TOKEN));
      return;
    }
    const path = join(parent, part);
    await withProfileDirectory(path, (dir) => clean(dir, depth + 1));
    await rmdir(path);
  }
  await clean(profileDir, 0);
}

interface StagedUsageHome {
  home: string;
  dispose(): Promise<void>;
}

/**
 * Copies the account's ACP token into a fresh private HOME for one `agy usage` run. The home is a
 * new 0700 `mkdtemp` directory outside the profile and is deleted after the run, so nothing an
 * agent can write in the profile decides where the token lands, and no copy stays at rest.
 */
async function stageAntigravityUsageHome(profileDir: string): Promise<StagedUsageHome | undefined> {
  const tokenBytes = await withProfileDirectory(profileDir, async (root) => {
    // Missing legacy paths and non-empty directories are normal.
    await removeLegacyUsageHomeToken(root).catch(() => undefined);
    return readUsageToken(root);
  });
  if (!tokenBytes) return undefined;
  const home = await mkdtemp(join(tmpdir(), "agy-usage-"));
  const dispose = () => rm(home, { recursive: true, force: true }).catch(() => undefined);
  try {
    const cliDir = join(home, ".gemini", "antigravity-cli");
    await mkdir(cliDir, { recursive: true, mode: 0o700 });
    await writeFile(join(cliDir, AGY_TOKEN), tokenBytes, {
      mode: 0o600,
      flag: "wx",
    });
  } catch (error) {
    await dispose();
    throw error;
  }
  return { home, dispose };
}

function classifyAntigravityStderr(
  stderr: string,
  profileDir: string,
  nowMs: number,
): ProviderUsageProbeResult | undefined {
  if (/please sign in/i.test(stderr)) {
    return (
      antigravityQuotaHitResult(profileDir, nowMs) ?? {
        windows: [],
        unavailableReason: "Sign in with Google to see Antigravity limits.",
      }
    );
  }
  if (/unexpected argument ["']usage["']/i.test(stderr)) {
    return (
      antigravityQuotaHitResult(profileDir, nowMs) ?? {
        windows: [],
        unavailableReason: "Update Antigravity to 1.5.22 or newer to see limits.",
      }
    );
  }
  return undefined;
}

async function probeAntigravityUsage(
  profileDir: string,
  signIn: Pick<ProviderUsageAccountTarget, "env" | "unsetEnv">,
  timeoutMs: number,
  options?: { now?: () => number; agyCommand?: string; isolatedProfile?: boolean },
): Promise<ProviderUsageProbeResult> {
  const now = options?.now ?? Date.now;
  let staged: StagedUsageHome | undefined;
  try {
    staged = await stageAntigravityUsageHome(profileDir);
  } catch {
    staged = undefined;
  }
  try {
    return await runAntigravityUsageProbe(profileDir, signIn, timeoutMs, staged?.home, {
      now,
      ...(options?.agyCommand !== undefined ? { agyCommand: options.agyCommand } : {}),
      ...(options?.isolatedProfile !== undefined
        ? { isolatedProfile: options.isolatedProfile }
        : {}),
    });
  } finally {
    await staged?.dispose();
  }
}

async function runAntigravityUsageProbe(
  profileDir: string,
  signIn: Pick<ProviderUsageAccountTarget, "env" | "unsetEnv">,
  timeoutMs: number,
  usageHome: string | undefined,
  options: { now: () => number; agyCommand?: string; isolatedProfile?: boolean },
): Promise<ProviderUsageProbeResult> {
  const now = options.now;
  // Never fall back to the server's real HOME for an isolated GEMINI_HOME account, or host
  // credentials/Keychain quotas would bleed onto another account's card.
  if (options.isolatedProfile && !usageHome) {
    return (
      antigravityQuotaHitResult(profileDir, now()) ?? {
        windows: [],
        unavailableReason: "Sign in with Google to see Antigravity limits.",
      }
    );
  }
  const cleanEnv = buildAntigravityUsageEnv(signIn.env, signIn.unsetEnv, usageHome);
  const command = options.agyCommand ?? "agy";
  try {
    const { stdout, stderr } = await execFileAsync(command, ["usage", "--json"], {
      env: cleanEnv,
      timeout: timeoutMs,
      killSignal: "SIGKILL",
      maxBuffer: 256 * 1024,
      windowsHide: true,
    });
    const parsed = parseAntigravityUsageOutput(String(stdout ?? ""));
    if (parsed.windows.length > 0) {
      return parsed;
    }
    const classified = classifyAntigravityStderr(String(stderr ?? ""), profileDir, now());
    if (classified) return classified;
    return antigravityQuotaHitResult(profileDir, now()) ?? { windows: [], transient: true };
  } catch (error) {
    const execErr = error as { stderr?: unknown };
    const stderr =
      typeof execErr?.stderr === "string"
        ? execErr.stderr
        : Buffer.isBuffer(execErr?.stderr)
          ? execErr.stderr.toString("utf8")
          : "";
    const classified = classifyAntigravityStderr(stderr, profileDir, now());
    if (classified) return classified;
    return antigravityQuotaHitResult(profileDir, now()) ?? { windows: [], transient: true };
  }
}

export interface ProbeNativeAccountUsageOptions {
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
  agyCommand?: string;
  claudeCommand?: string;
}

export async function probeNativeAccountUsage(
  target: ProviderUsageAccountTarget,
  options?: ProbeNativeAccountUsageOptions,
): Promise<ProviderUsageProbeResult> {
  const timeoutMs = options?.timeoutMs ?? PROBE_TIMEOUT_MS;
  const now = options?.now ?? Date.now;

  // Never read the server's own login in its place.
  if (target.osUser && target.source === "cli_login")
    return { windows: [], unavailableReason: "Limits are not shown for this kind of sign-in." };

  if (target.harness === "codex" && target.source === "cli_login") {
    return probeCodexUsage(buildProbeEnv("codex", target.env, target.unsetEnv), timeoutMs);
  }
  if (target.harness === "claude-code" && target.source === "cli_login") {
    return probeClaudeUsage(
      buildProbeEnv("claude-code", target.env, target.unsetEnv),
      timeoutMs,
      options?.claudeCommand,
    );
  }
  if (target.vendor === "openrouter" && target.env?.OPENROUTER_API_KEY) {
    return probeOpenRouterUsage(target.env.OPENROUTER_API_KEY, timeoutMs, options?.fetchImpl);
  }
  if (target.harness === "antigravity" && target.source === "cli_login") {
    const explicitProfileDir = target.env?.GEMINI_HOME?.trim() || undefined;
    const profileDir =
      explicitProfileDir || defaultAntigravityProfileDir({ ...process.env, ...target.env });
    return probeAntigravityUsage(profileDir, target, timeoutMs, {
      now,
      isolatedProfile: Boolean(explicitProfileDir),
      ...(options?.agyCommand !== undefined ? { agyCommand: options.agyCommand } : {}),
    });
  }
  return { windows: [] };
}
