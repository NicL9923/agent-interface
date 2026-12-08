import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import type { CredentialSource, NativeHarnessKind } from "../shared/harness.js";
import type { UsageWindow } from "../shared/account-usage.js";
import { defaultAntigravityProfileDir } from "./harness/antigravity-driver.js";
import { createClaudeJsonlFramer } from "./harness/claude-driver.js";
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
}

const SESSION_MINS = 5 * 60;
const WEEK_MINS = 7 * 24 * 60;
const MONTH_MINS = 30 * 24 * 60;
const PROBE_TIMEOUT_MS = 8_000;

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, value));
}

function isoFromEpochSeconds(value: unknown): string | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  return new Date(value * 1000).toISOString();
}

function isoFromString(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

function formatPlanName(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const clean = raw.trim().replace(/[_-]+/g, " ");
  return clean.replace(/\b[a-z]/g, (ch) => ch.toUpperCase());
}

function buildProbeEnv(
  overrides?: Record<string, string>,
  unsetEnv?: readonly string[],
): NodeJS.ProcessEnv {
  const unset = new Set(unsetEnv ?? []);
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!unset.has(key) && value !== undefined) env[key] = value;
  }
  if (overrides) {
    for (const [key, value] of Object.entries(overrides)) env[key] = value;
  }
  return env;
}

export function parseCodexRateLimitsResponse(raw: unknown): ProviderUsageProbeResult {
  if (!raw || typeof raw !== "object") {
    return { windows: [], transient: true };
  }
  const response = raw as {
    rateLimits?: Record<string, unknown> | null;
    rateLimitsByLimitId?: Record<string, Record<string, unknown>> | null;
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
  const isMonthlyPlan = planType === "free" || planType === "go";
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

  const bankedResets =
    typeof response.resetCredits?.availableCount === "number" &&
    Number.isFinite(response.resetCredits.availableCount)
      ? Math.max(0, Math.floor(response.resetCredits.availableCount))
      : 0;

  return {
    windows,
    plan: formatPlanName(planType),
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
  if (rl.five_hour && typeof rl.five_hour.utilization === "number") {
    windows.push({
      label: "Session",
      usedPercent: clampPercent(rl.five_hour.utilization),
      resetsAt: isoFromString(rl.five_hour.resets_at),
      detail: null,
      scope: "account",
    });
  }
  if (rl.seven_day && typeof rl.seven_day.utilization === "number") {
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
      if (typeof scoped.display_name !== "string" || typeof scoped.utilization !== "number")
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
    typeof rl.spend.limit?.amount_minor === "number" &&
    rl.spend.limit.amount_minor > 0 &&
    rl.spend.used.currency === rl.spend.limit.currency &&
    rl.spend.used.exponent === rl.spend.limit.exponent
  ) {
    spendPercent = clampPercent((rl.spend.used.amount_minor / rl.spend.limit.amount_minor) * 100);
  } else if (rl.extra_usage?.is_enabled === true) {
    if (
      typeof rl.extra_usage.used_credits === "number" &&
      typeof rl.extra_usage.monthly_limit === "number" &&
      rl.extra_usage.monthly_limit > 0
    ) {
      spendPercent = clampPercent(
        (rl.extra_usage.used_credits / rl.extra_usage.monthly_limit) * 100,
      );
    } else if (typeof rl.extra_usage.utilization === "number") {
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

async function probeCodexUsage(
  env: NodeJS.ProcessEnv,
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

async function probeClaudeUsage(
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<ProviderUsageProbeResult> {
  return await new Promise<ProviderUsageProbeResult>((resolve) => {
    const child = spawn(
      "claude",
      ["--print", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"],
      {
        stdio: ["pipe", "pipe", "ignore"],
        env,
        windowsHide: true,
      },
    );
    let settled = false;
    const initId = `init-${randomUUID()}`;
    const usageId = `usage-${randomUUID()}`;
    let plan: string | null = null;
    const decoder = new StringDecoder("utf8");
    const frame = createClaudeJsonlFramer();

    const finish = (result: ProviderUsageProbeResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.stdin.end();
      } catch {
        /* Already closed. */
      }
      try {
        child.kill("SIGTERM");
      } catch {
        /* Already exited. */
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
          const value = JSON.parse(line);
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

    child.on("error", () => finish({ windows: [], transient: true }));
    child.on("exit", () => finish({ windows: [], ...(plan ? { plan } : {}), transient: true }));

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

export async function probeNativeAccountUsage(
  target: ProviderUsageAccountTarget,
  options?: { timeoutMs?: number; fetchImpl?: typeof fetch; now?: () => number },
): Promise<ProviderUsageProbeResult> {
  const timeoutMs = options?.timeoutMs ?? PROBE_TIMEOUT_MS;
  const now = options?.now ?? Date.now;

  if (target.harness === "codex" && target.source === "cli_login") {
    return probeCodexUsage(buildProbeEnv(target.env, target.unsetEnv), timeoutMs);
  }
  if (target.harness === "claude-code" && target.source === "cli_login") {
    return probeClaudeUsage(buildProbeEnv(target.env, target.unsetEnv), timeoutMs);
  }
  if (target.vendor === "openrouter" && target.env?.OPENROUTER_API_KEY) {
    return probeOpenRouterUsage(target.env.OPENROUTER_API_KEY, timeoutMs, options?.fetchImpl);
  }
  if (target.harness === "antigravity" && target.source === "cli_login") {
    const profileDir = target.env?.GEMINI_HOME?.trim() || defaultAntigravityProfileDir(process.env);
    const hit = getAntigravityQuotaHit(profileDir, now());
    if (hit) {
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
    return { windows: [] };
  }
  return { windows: [] };
}
