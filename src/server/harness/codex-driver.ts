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
import { promisify } from "node:util";
import {
  reasoningLevels,
  type ModelProvider,
  type ReasoningLevel,
  type ServiceTier,
} from "../../shared/types.js";
import {
  checkVendorKey,
  isModelImageMime,
  launchEnvironment,
  reasoningInfo,
  speedInfo,
  type HarnessAuthContext,
  type HarnessAuthStatus,
  type HarnessDriver,
  type HarnessEvent,
  type HarnessLoginFlow,
  type HarnessMcpServerSpec,
  type HarnessQuestion,
  type HarnessSession,
  type HarnessSessionSpec,
  type HarnessTurnInput,
} from "./driver.js";
import {
  JsonRpcError,
  openJsonRpcStdio,
  type JsonRpcId,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type JsonRpcRespond,
} from "./json-rpc-stdio.js";
import { createModelCache } from "./model-cache.js";
import { otherHarnessUser } from "./process-spawn.js";

const execFileAsync = promisify(execFile);
/** ChatGPT device codes stay valid for 15 minutes. */
const DEVICE_LOGIN_TTL_MS = 15 * 60_000;
const API_KEY_PROVIDER = "openai-api";
/**
 * With an OpenAI API key, Codex must bill the Platform API key instead of a ChatGPT login. This
 * provider reads OPENAI_API_KEY and never asks for ChatGPT auth.
 */
const API_KEY_PROVIDER_ARGS = [
  "-c",
  `model_provider="${API_KEY_PROVIDER}"`,
  "-c",
  `model_providers.${API_KEY_PROVIDER}.name="OpenAI"`,
  "-c",
  `model_providers.${API_KEY_PROVIDER}.base_url="https://api.openai.com/v1"`,
  "-c",
  `model_providers.${API_KEY_PROVIDER}.env_key="OPENAI_API_KEY"`,
  "-c",
  `model_providers.${API_KEY_PROVIDER}.wire_api="responses"`,
  "-c",
  `model_providers.${API_KEY_PROVIDER}.requires_openai_auth=false`,
] as const;
const APP_SERVER_CONFIG_ARGS = ["-c", "thread_unload_delay_secs=0"] as const;
const ARCHIVED_THREAD_ERROR = /\bsession \S+ is archived\b|\bcodex unarchive\b/i;
const GPT_6_ASTRA_MODEL = /^gpt-6-astra(?=$|[-@])/i;
const CODEX_RESET_DATE_TIME_RE =
  /\btry again at\s+([a-z]+)\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})(?:,|\s+at)?\s+(\d{1,2}):(\d{2})\s*(am|pm)\b/i;
const CODEX_RESET_TIME_ONLY_RE = /\btry again at\s+(\d{1,2}):(\d{2})\s*(am|pm)\b/i;
const CODEX_RESET_MONTHS: Record<string, number> = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
};
const SIGNED_OUT_WARNING = "Sign in to Codex with ChatGPT or connect an OpenAI API key.";
type Rpc = ReturnType<typeof openJsonRpcStdio>;
type WireObject = Record<string, unknown>;

export interface CodexDriverOptions {
  command?: string;
  args?: readonly string[];
  versionArgs?: readonly string[];
  env?: NodeJS.ProcessEnv;
  requestTimeoutMs?: number;
  probeTimeoutMs?: number;
  /** How long a discovered model catalog stays cached. Default 5 minutes. */
  modelCacheTtlMs?: number;
  /** Clock for model cache expiry. Defaults to `Date.now`. */
  now?: () => number;
  /** Opt in to spawning sessions under another Unix user via `sudo -n -u <osUser>`. Default false. */
  allowUserSwitch?: boolean;
}

export interface CodexModelProvider extends ModelProvider {
  models: (ModelProvider["models"][number] & {
    supportedReasoningEfforts: string[];
    defaultReasoningEffort?: string;
    serviceTiers: { id: string; name: string; description?: string }[];
    defaultServiceTier: string;
  })[];
}

interface ActiveTurn {
  id: string;
  providerId?: string;
  ready: Promise<boolean>;
  resolveReady(ready: boolean): void;
  started: boolean;
  streamedText: string;
  finalText?: string;
  failure?: string;
  inputTokens?: number;
  outputTokens?: number;
  lastContextTokens?: number;
  lastContextWindow?: number;
}

interface PendingQuestion {
  id: JsonRpcId;
  turn: ActiveTurn;
  respond: JsonRpcRespond;
}

function object(value: unknown): WireObject {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as WireObject) : {};
}

function objects(value: unknown): WireObject[] {
  return Array.isArray(value) ? value.map(object) : [];
}

function string(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function render(value: unknown): string | undefined {
  return value == null ? undefined : typeof value === "string" ? value : JSON.stringify(value);
}

function mcpConfig(servers: HarnessMcpServerSpec[]) {
  return Object.fromEntries(
    servers.map((server) => {
      if (!server.name || !(server.transport === "stdio" ? server.command : server.url))
        throw new Error("Codex MCP configuration requires a name and a command or URL");
      return [
        server.name,
        server.transport === "stdio"
          ? { command: server.command, args: server.args, env: server.env }
          : { url: server.url, http_headers: server.headers },
      ];
    }),
  );
}

function turnInput(input: HarnessTurnInput) {
  const text = [input.text];
  const images = [];
  for (const attachment of input.attachments ?? []) {
    if (isModelImageMime(attachment.mime)) {
      images.push({ type: "localImage", path: attachment.path });
    } else {
      // The app-server has no generic file input. Give Codex the local path as user text.
      text.push(
        `Attached file ${JSON.stringify(attachment.name)}: ${JSON.stringify(attachment.path)}`,
      );
    }
  }
  const prompt = text.filter(Boolean).join("\n");
  return [...(prompt ? [{ type: "text", text: prompt, text_elements: [] }] : []), ...images];
}

/** Codex tier IDs WildBots offers: Standard is `normal`, Fast/priority is `fast`, Ultrafast is `ultrafast`. */
function codexSpeed(tierId: string): ServiceTier | undefined {
  if (tierId === "default") return "normal";
  if (tierId === "fast" || tierId === "priority") return "fast";
  if (tierId === "ultrafast") return "ultrafast";
  return undefined;
}

function codexReasoning(effort: string): ReasoningLevel | undefined {
  return reasoningLevels.find((level) => level === effort);
}

/** Inserts config overrides before the `app-server` subcommand so they apply to the whole CLI. */
function withConfigArgs(args: readonly string[], extra: readonly string[]): string[] {
  if (!extra.length) return [...args];
  const at = args.lastIndexOf("app-server");
  return at < 0 ? [...args, ...extra] : [...args.slice(0, at), ...extra, ...args.slice(at)];
}

const usesApiKey = (env: Record<string, string> | undefined) => Boolean(env?.OPENAI_API_KEY);

function mapModel(model: WireObject, authenticated: boolean): CodexModelProvider["models"] {
  const id = string(model.model) ?? string(model.id);
  if (!id || model.hidden === true) return [];
  const tiers = objects(model.serviceTiers).flatMap((tier) => {
    const id = string(tier.id);
    return id ? [{ id, name: string(tier.name) ?? id, description: string(tier.description) }] : [];
  });
  if (!tiers.length && Array.isArray(model.additionalSpeedTiers)) {
    for (const id of model.additionalSpeedTiers) {
      if (typeof id === "string" && id !== "default")
        tiers.push({
          id,
          name: id === "fast" ? "Fast" : id === "ultrafast" ? "Ultrafast" : id,
          description: undefined,
        });
    }
  }
  if (!tiers.some((tier) => tier.id === "default"))
    tiers.unshift({ id: "default", name: "Standard", description: undefined });
  const supportedReasoningEfforts = objects(model.supportedReasoningEfforts).flatMap(
    ({ reasoningEffort }) => (typeof reasoningEffort === "string" ? [reasoningEffort] : []),
  );
  const overrideDefaultEffort = codexDefaultReasoningEffortOverride(id);
  const defaultReasoningEffort =
    overrideDefaultEffort && supportedReasoningEfforts.includes(overrideDefaultEffort)
      ? overrideDefaultEffort
      : string(model.defaultReasoningEffort);
  const defaultServiceTier =
    tiers.find((tier) => tier.id === model.defaultServiceTier)?.id ?? "default";
  const levels = supportedReasoningEfforts.flatMap((effort) => codexReasoning(effort) ?? []);
  const speeds = [...new Set(tiers.flatMap((tier) => codexSpeed(tier.id) ?? []))];
  const reasoning = reasoningInfo(
    levels,
    defaultReasoningEffort ? codexReasoning(defaultReasoningEffort) : undefined,
  );
  const speed = speedInfo(speeds, codexSpeed(defaultServiceTier));
  return [
    {
      id,
      name: string(model.displayName) ?? id,
      available: authenticated,
      ...(reasoning ? { reasoning } : {}),
      ...(speed ? { speeds: speed } : {}),
      supportedReasoningEfforts,
      defaultReasoningEffort,
      serviceTiers: tiers,
      defaultServiceTier,
    },
  ];
}

type CodexModel = CodexModelProvider["models"][number];

/** Default reasoning effort override for Codex model families that should not inherit the catalog default. */
export function codexDefaultReasoningEffortOverride(modelId: string): string | undefined {
  return GPT_6_ASTRA_MODEL.test(modelId.trim()) ? "medium" : undefined;
}

/**
 * Effort Codex accepts for this model: uses the requested level when supported, otherwise falls
 * back to the model's catalog default effort (with any family override) when supported.
 */
export function codexEffort(
  reasoning: string | undefined,
  model: CodexModel | undefined,
): string | undefined {
  if (!model) return reasoning || undefined;
  if (reasoning && model.supportedReasoningEfforts.includes(reasoning)) return reasoning;
  const override = codexDefaultReasoningEffortOverride(model.id);
  if (override && model.supportedReasoningEfforts.includes(override)) return override;
  const fallback = model.defaultReasoningEffort;
  if (fallback && model.supportedReasoningEfforts.includes(fallback)) return fallback;
  return undefined;
}

/** The thread's service tier, translated to this model's tier IDs and dropped when unsupported. */
export function codexServiceTier(
  speed: string | undefined,
  model: CodexModel | undefined,
): string | undefined {
  if (speed === undefined || speed === "auto") return undefined;
  if (speed === "normal") return "default";
  if (!model) return speed;
  if (speed === "ultrafast") {
    if (model.serviceTiers.some((tier) => tier.id === "ultrafast")) return "ultrafast";
    return model.serviceTiers.find((tier) => codexSpeed(tier.id) === "fast")?.id;
  }
  if (speed === "fast")
    return model.serviceTiers.find((tier) => codexSpeed(tier.id) === "fast")?.id;
  return model.serviceTiers.some((tier) => tier.id === speed) ? speed : undefined;
}

function zonedParts(ms: number, formatter: Intl.DateTimeFormat) {
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let second = 0;
  for (const part of formatter.formatToParts(new Date(ms))) {
    switch (part.type) {
      case "year":
        year = Number(part.value);
        break;
      case "month":
        month = Number(part.value);
        break;
      case "day":
        day = Number(part.value);
        break;
      case "hour":
        hour = Number(part.value);
        break;
      case "minute":
        minute = Number(part.value);
        break;
      case "second":
        second = Number(part.value);
        break;
    }
  }
  if (hour === 24) hour = 0;
  return { year, month, day, hour, minute, second };
}

function zonedWallClockToUtcMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  formatter: Intl.DateTimeFormat,
): number {
  const targetUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  let guess = targetUtc;
  for (let i = 0; i < 3; i++) {
    const actual = zonedParts(guess, formatter);
    const actualAsUtc = Date.UTC(
      actual.year,
      actual.month - 1,
      actual.day,
      actual.hour,
      actual.minute,
      actual.second,
      0,
    );
    const diff = targetUtc - actualAsUtc;
    if (diff === 0) break;
    guess += diff;
  }
  return guess;
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  const check = new Date(Date.UTC(year, month - 1, day));
  return (
    check.getUTCFullYear() === year &&
    check.getUTCMonth() + 1 === month &&
    check.getUTCDate() === day
  );
}

/**
 * Parses a Codex `"Try again at ..."` reset timestamp into an ISO-8601 UTC string.
 * Supports both time-only (`"Try again at 3:37 PM."` for today in the given or local timezone)
 * and dated timestamps (`"try again at Nov 11th, 2026 3:37 PM."`), adding one minute because
 * Codex drops seconds, and returns `undefined` when the resolved instant is not after `failedAtMs`.
 */
export function codexMessageResetAt(
  message: string,
  failedAtMs: number = Date.now(),
  timeZone?: string,
): string | undefined {
  if (!Number.isFinite(failedAtMs)) return undefined;

  let formatter: Intl.DateTimeFormat | undefined;
  if (timeZone !== undefined) {
    try {
      formatter = new Intl.DateTimeFormat("en-US", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hourCycle: "h23",
      });
    } catch {
      return undefined;
    }
  }

  let year: number;
  let month: number;
  let day: number;
  let hour12: number;
  let minute: number;
  let meridiem: string;

  const datedMatch = CODEX_RESET_DATE_TIME_RE.exec(message);
  if (datedMatch) {
    const parsedMonth = CODEX_RESET_MONTHS[datedMatch[1]!.toLowerCase()];
    if (parsedMonth === undefined) return undefined;
    month = parsedMonth;
    day = Number(datedMatch[2]);
    year = Number(datedMatch[3]);
    hour12 = Number(datedMatch[4]);
    minute = Number(datedMatch[5]);
    meridiem = datedMatch[6]!.toUpperCase();
    if (!isValidCalendarDate(year, month, day)) return undefined;
  } else {
    const timeMatch = CODEX_RESET_TIME_ONLY_RE.exec(message);
    if (!timeMatch) return undefined;
    hour12 = Number(timeMatch[1]);
    minute = Number(timeMatch[2]);
    meridiem = timeMatch[3]!.toUpperCase();
    if (formatter) {
      const today = zonedParts(failedAtMs, formatter);
      year = today.year;
      month = today.month;
      day = today.day;
    } else {
      const today = new Date(failedAtMs);
      year = today.getFullYear();
      month = today.getMonth() + 1;
      day = today.getDate();
    }
  }

  if (hour12 < 1 || hour12 > 12 || minute < 0 || minute > 59) return undefined;
  const hour24 = (hour12 % 12) + (meridiem === "PM" ? 12 : 0);

  const wallMs = formatter
    ? zonedWallClockToUtcMs(year, month, day, hour24, minute, formatter)
    : new Date(year, month - 1, day, hour24, minute, 0, 0).getTime();
  const resetMs = wallMs + 60_000;
  if (!Number.isFinite(resetMs) || resetMs <= failedAtMs) return undefined;
  return new Date(resetMs).toISOString();
}

function isArchivedThreadError(error: unknown): boolean {
  if (!(error instanceof JsonRpcError)) return false;
  return ARCHIVED_THREAD_ERROR.test(error.peerMessage ?? error.message);
}

function accountLabel(account: WireObject): string | undefined {
  return (
    string(account.email) ??
    string(account.planType) ??
    (string(account.type) === "apiKey" ? "API key" : string(account.type))
  );
}

function accountStatus(response: WireObject, apiKey: boolean): HarnessAuthStatus {
  const account = response.account == null ? undefined : object(response.account);
  if (account) return { state: "connected", accountLabel: accountLabel(account) };
  if (response.requiresOpenaiAuth === false)
    return {
      state: "connected",
      ...(apiKey ? { accountLabel: "API key" } : {}),
    };
  return { state: "signed_out", detail: SIGNED_OUT_WARNING };
}

async function initialize(rpc: Rpc) {
  await rpc.request("initialize", {
    clientInfo: { name: "wildbots", title: "WildBots", version: "0.1.0" },
    capabilities: {
      experimentalApi: true,
      requestAttestation: false,
      optOutNotificationMethods: ["turn/diff/updated"],
    },
  });
  await rpc.notify("initialized");
}

export function createCodexDriver(options: CodexDriverOptions = {}): HarnessDriver & {
  listModels(ctx?: HarnessAuthContext): Promise<CodexModelProvider[]>;
} {
  const command = options.command ?? "codex";
  const args = options.args ?? ["app-server"];
  const environment = (ctx?: Pick<HarnessAuthContext, "env" | "unsetEnv">) =>
    launchEnvironment({ ...process.env, ...options.env }, ctx?.env, ctx?.unsetEnv);
  const requestTimeoutMs = options.requestTimeoutMs ?? 15_000;
  const transportFor = (env: Record<string, string> | undefined) => ({
    command,
    args: withConfigArgs(args, [
      ...(args.some((arg) => arg.startsWith("thread_unload_delay_secs="))
        ? []
        : APP_SERVER_CONFIG_ARGS),
      ...(usesApiKey(env) ? API_KEY_PROVIDER_ARGS : []),
    ]),
    requestTimeoutMs,
  });
  const clock = options.now ?? Date.now;
  const modelCache = createModelCache<CodexModelProvider[]>({
    ttlMs: options.modelCacheTtlMs,
    now: clock,
  });
  const keyOf = (ctx?: HarnessAuthContext) => ctx?.cacheKey ?? "";

  /** A short-lived app-server for one account, for catalog and auth calls. */
  async function withRpc<T>(
    ctx: HarnessAuthContext | undefined,
    work: (rpc: Rpc) => Promise<T>,
  ): Promise<T> {
    const rpc = openJsonRpcStdio({
      ...transportFor(ctx?.env),
      env: environment(ctx),
    });
    try {
      await initialize(rpc);
      return await work(rpc);
    } finally {
      await rpc.close();
    }
  }

  function knownModel(modelId: string): CodexModel | undefined {
    for (const providers of modelCache.values())
      for (const provider of providers) {
        const model = provider.models.find((candidate) => candidate.id === modelId);
        if (model) return model;
      }
    return undefined;
  }

  return {
    id: "codex",
    displayName: "Codex",
    capabilities: {
      nativeSteering: true,
      resumable: true,
      supportsMcp: true,
      supportsImages: true,
      supportsReasoning: true,
      supportsSpeed: true,
    },
    async probe() {
      try {
        const { stdout } = await execFileAsync(command, options.versionArgs ?? ["--version"], {
          env: environment(),
          timeout: options.probeTimeoutMs ?? 3_000,
          killSignal: "SIGKILL",
          maxBuffer: 4096,
          windowsHide: true,
        });
        const version = /(?:^|\s)v?(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)(?:\s|$)/u.exec(stdout)?.[1];
        return version
          ? { available: true, version }
          : { available: false, reason: "Codex did not report a version" };
      } catch (error) {
        const { code, killed } = error as NodeJS.ErrnoException & { killed?: boolean };
        const reason =
          code === "ENOENT"
            ? "Codex executable was not found"
            : killed
              ? "Codex version probe did not finish"
              : "Codex version probe failed";
        return { available: false, reason };
      }
    },
    listModels(ctx) {
      return modelCache.get(keyOf(ctx), () =>
        withRpc(ctx, async (rpc) => {
          const account = object(await rpc.request("account/read", { refreshToken: false }));
          const authenticated = account.requiresOpenaiAuth === false || account.account != null;
          const models = new Map<string, CodexModel>();
          const seenCursors = new Set<string>();
          let cursor: string | undefined;
          do {
            const page = object(await rpc.request("model/list", { cursor, includeHidden: false }));
            if (!Array.isArray(page.data)) throw new Error("Codex returned an invalid model list");
            for (const model of objects(page.data).flatMap((model) =>
              mapModel(model, authenticated),
            )) {
              models.set(model.id, model);
            }
            cursor = string(page.nextCursor);
            if (cursor && seenCursors.has(cursor))
              throw new Error("Codex repeated a model list cursor");
            if (cursor) seenCursors.add(cursor);
          } while (cursor);
          const providers: CodexModelProvider[] = [
            {
              id: "codex",
              name: "Codex",
              authenticated,
              ...(authenticated ? {} : { warning: SIGNED_OUT_WARNING }),
              models: [...models.values()],
            },
          ];
          return { value: providers, cacheable: authenticated };
        }),
      );
    },
    invalidateModels(cacheKey) {
      modelCache.invalidate(cacheKey);
    },
    auth: {
      status: (ctx) =>
        withRpc(ctx, async (rpc) =>
          accountStatus(
            object(await rpc.request("account/read", { refreshToken: false })),
            usesApiKey(ctx.env),
          ),
        ),
      async startLogin(ctx): Promise<HarnessLoginFlow> {
        let settle!: {
          resolve(status: HarnessAuthStatus): void;
          reject(error: Error): void;
        };
        const completion = new Promise<HarnessAuthStatus>((resolve, reject) => {
          settle = { resolve, reject };
        });
        // The caller may never await a failed completion, as when the person cancels.
        completion.catch(() => undefined);
        let loginId: string | undefined;
        let finished = false;
        const rpc = openJsonRpcStdio({
          ...transportFor(ctx.env),
          env: environment(ctx),
          onNotification: ({ method, params }) => {
            if (method !== "account/login/completed") return;
            const result = object(params);
            if (loginId === undefined || string(result.loginId) !== loginId) return;
            void finish(
              result.success === true
                ? undefined
                : new Error(string(result.error) ?? "Codex sign-in did not finish."),
            );
          },
          onClose: () => {
            if (!finished) void finish(new Error("Codex sign-in stopped before it finished."));
          },
        });
        const expiry = setTimeout(() => {
          void cancel().then(() => finish(new Error("The Codex sign-in code expired.")));
        }, DEVICE_LOGIN_TTL_MS);
        expiry.unref?.();
        async function finish(error?: Error) {
          if (finished) return;
          finished = true;
          clearTimeout(expiry);
          try {
            if (error) throw error;
            const status = accountStatus(
              object(await rpc.request("account/read", { refreshToken: false })),
              false,
            );
            settle.resolve(status);
          } catch (failure) {
            settle.reject(failure instanceof Error ? failure : new Error(String(failure)));
          } finally {
            await rpc.close().catch(() => undefined);
          }
        }
        async function cancel() {
          if (finished || loginId === undefined) return;
          await rpc.request("account/login/cancel", { loginId }).catch(() => undefined);
          await finish(new Error("Codex sign-in was cancelled."));
        }
        try {
          await initialize(rpc);
          const started = object(
            await rpc.request("account/login/start", {
              type: "chatgptDeviceCode",
            }),
          );
          loginId = string(started.loginId);
          const userCode = string(started.userCode);
          const url = string(started.verificationUrl);
          if (!loginId || !userCode || !url)
            throw new Error("Codex did not return a device sign-in code.");
          return {
            kind: "device_code",
            url,
            userCode,
            expiresAt: clock() + DEVICE_LOGIN_TTL_MS,
            completion,
            cancel,
          };
        } catch (error) {
          finished = true;
          clearTimeout(expiry);
          await rpc.close().catch(() => undefined);
          throw error;
        }
      },
      async logout(ctx) {
        await withRpc(ctx, (rpc) => rpc.request("account/logout"));
        modelCache.invalidate(keyOf(ctx));
      },
      validateKey: (key, signal) => checkVendorKey("openai", key, signal),
    },
    async openSession(spec) {
      const otherUser = otherHarnessUser(spec.osUser);
      // Never fall back to the host login unless cross-user process spawning is explicitly enabled.
      if (otherUser && !options.allowUserSwitch)
        throw new Error("Codex must be launched by the session's Unix account");
      const session = new CodexSession(
        spec,
        {
          ...transportFor(spec.env),
          ...(otherUser ? { osUser: otherUser } : {}),
          // Cross-user spawns must never inherit ambient server environment variables.
          env: otherUser
            ? { ...spec.env }
            : environment({ env: spec.env, unsetEnv: spec.unsetEnv }),
        },
        { apiKey: usesApiKey(spec.env), model: knownModel(spec.model) },
      );
      await session.open();
      return session;
    },
  };
}

class CodexSession implements HarnessSession {
  readonly id: string;
  #providerSessionId?: string;
  #rpc: Rpc;
  #requestTimeoutMs: number;
  #turn?: ActiveTurn;
  #usageBaseline?: { inputTokens: number; outputTokens: number };
  #starting = false;
  #questions = new Map<string, PendingQuestion>();
  #listeners = new Set<(event: HarnessEvent) => void>();
  #closedEvent?: Extract<HarnessEvent, { type: "session.closed" }>;

  constructor(
    private readonly spec: HarnessSessionSpec,
    transport: Pick<
      Parameters<typeof openJsonRpcStdio>[0],
      "command" | "args" | "env" | "osUser"
    > & {
      requestTimeoutMs: number;
    },
    private readonly launch: { apiKey: boolean; model?: CodexModel } = {
      apiKey: false,
    },
  ) {
    this.id = spec.sessionKey;
    this.#requestTimeoutMs = transport.requestTimeoutMs;
    this.#rpc = openJsonRpcStdio({
      ...transport,
      cwd: spec.cwd,
      onNotification: (notification) => this.#onNotification(notification),
      onRequest: (request, respond, signal) => this.#onRequest(request, respond, signal),
      onClose: (error, unexpected) => {
        this.#turn?.resolveReady(false);
        this.#turn = undefined;
        this.#closedEvent = { type: "session.closed", reason: error.message, unexpected };
        this.#emit(this.#closedEvent);
        this.#listeners.clear();
      },
    });
  }

  get providerSessionId() {
    return this.#providerSessionId;
  }

  async open() {
    const { spec } = this;
    try {
      const effort = codexEffort(spec.reasoning, this.launch.model);
      const config = {
        model_reasoning_effort: effort,
        mcp_servers: spec.mcpServers && mcpConfig(spec.mcpServers),
      };
      await initialize(this.#rpc);
      const resuming = Boolean(spec.resumeSessionId);
      const threadParams = {
        ...(resuming ? { threadId: spec.resumeSessionId, excludeTurns: true } : {}),
        cwd: spec.cwd,
        model: spec.model || undefined,
        modelProvider: this.launch.apiKey
          ? API_KEY_PROVIDER
          : spec.provider === "codex"
            ? undefined
            : spec.provider,
        developerInstructions: spec.systemPrompt,
        serviceTier: codexServiceTier(spec.speed, this.launch.model),
        sandbox: spec.fullPermissions ? "danger-full-access" : "workspace-write",
        approvalPolicy: spec.fullPermissions ? "never" : "on-request",
        config,
      };
      let rawResponse: unknown;
      if (resuming) {
        try {
          rawResponse = await this.#rpc.request("thread/resume", threadParams);
        } catch (error) {
          if (!isArchivedThreadError(error)) throw error;
          await this.#rpc.request("thread/unarchive", { threadId: spec.resumeSessionId });
          rawResponse = await this.#rpc.request("thread/resume", threadParams);
        }
      } else {
        rawResponse = await this.#rpc.request("thread/start", threadParams);
      }
      const response = object(rawResponse);
      const id = string(object(response.thread).id);
      if (!id || (resuming && id !== spec.resumeSessionId))
        throw new Error("Codex did not return the requested thread");
      this.#providerSessionId = id;
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  events(listener: (event: HarnessEvent) => void): () => void {
    // A closed session is silent: its one session.closed already went to the listeners it had.
    if (this.#closedEvent) return () => undefined;
    if (this.#providerSessionId)
      listener({ type: "session.ready", providerSessionId: this.#providerSessionId });
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  async startTurn(input: HarnessTurnInput): Promise<void> {
    if (this.#turn || this.#starting) throw new Error("A Codex turn is already active");
    let resolveReady!: (ready: boolean) => void;
    const ready = new Promise<boolean>((resolve) => {
      resolveReady = resolve;
    });
    const turn: ActiveTurn = {
      id: input.turnId,
      ready,
      resolveReady,
      started: false,
      streamedText: "",
    };
    this.#turn = turn;
    this.#starting = true;
    let readyTimer: NodeJS.Timeout | undefined;
    try {
      const response = await this.#rpc.request("turn/start", {
        threadId: this.#providerSessionId,
        clientUserMessageId: input.turnId,
        input: turnInput(input),
        effort: codexEffort(this.spec.reasoning, this.launch.model),
        summary: "auto",
      });
      const providerId = string(object(object(response).turn).id);
      if (!providerId || !this.#bindTurn(turn, providerId))
        throw new Error("Codex did not return the active turn");
      // The reply can precede the moment a steer or interrupt can reach the turn.
      readyTimer = setTimeout(() => turn.resolveReady(false), this.#requestTimeoutMs);
      readyTimer.unref?.();
      if (!(await turn.ready)) throw new Error("Codex did not report that the turn started");
    } catch (error) {
      if (this.#turn === turn) this.#clearTurn(turn);
      if (!(error instanceof JsonRpcError)) {
        // A missing or invalid acknowledgement can leave a turn running on the peer.
        await this.#rpc.terminate(new Error("Could not confirm Codex turn start"));
      }
      throw error;
    } finally {
      clearTimeout(readyTimer);
      this.#starting = false;
    }
  }

  async steer(input: HarnessTurnInput): Promise<void> {
    const turn = this.#turn;
    if (!turn || !(await turn.ready) || !turn.providerId || this.#turn !== turn)
      throw new Error("No active Codex turn to steer");
    await this.#rpc.request("turn/steer", {
      threadId: this.#providerSessionId,
      expectedTurnId: turn.providerId,
      clientUserMessageId: input.turnId,
      input: turnInput(input),
    });
  }

  async interrupt(turnId?: string): Promise<void> {
    const turn = this.#turn;
    if (!turn || (turnId !== undefined && turn.id !== turnId)) return;
    if (!(await turn.ready) || this.#turn !== turn) return;
    await this.#rpc.request("turn/interrupt", {
      threadId: this.#providerSessionId,
      turnId: turn.providerId,
    });
  }

  async answerQuestion(requestId: string, answers: Record<string, string>): Promise<void> {
    const pending = this.#questions.get(requestId);
    if (!pending) throw new Error("No pending Codex question with that request ID");
    this.#questions.delete(requestId);
    await pending.respond({
      answers: Object.fromEntries(
        Object.entries(answers).map(([id, answer]) => [id, { answers: [answer] }]),
      ),
    });
  }

  close(): Promise<void> {
    return this.#rpc.close();
  }

  #emit(event: HarnessEvent) {
    for (const listener of this.#listeners) {
      try {
        listener(event);
      } catch {
        // A subscriber must not stop the stdio reader or other subscribers.
      }
    }
  }

  #bindTurn(turn: ActiveTurn, providerId: string): boolean {
    if (turn.providerId !== undefined) return turn.providerId === providerId;
    if (this.#turn !== turn) return false;
    turn.providerId = providerId;
    return true;
  }

  #markTurnStarted(turn: ActiveTurn) {
    if (turn.started) return;
    turn.started = true;
    turn.resolveReady(true);
    this.#emit({ type: "turn.started", turnId: turn.id });
  }

  #clearTurn(turn: ActiveTurn) {
    this.#turn = undefined;
    turn.resolveReady(false);
    for (const question of this.#questions.values()) {
      if (question.turn === turn) this.#rpc.cancelServerRequest(question.id);
    }
  }

  #onNotification({ method, params: raw }: JsonRpcNotification) {
    const params = object(raw);
    if (this.#providerSessionId === undefined || params.threadId !== this.#providerSessionId)
      return;
    if (method === "thread/closed") {
      void this.close();
      return;
    }
    if (method === "serverRequest/resolved") {
      const id = params.requestId;
      if (typeof id === "number" || typeof id === "string") this.#rpc.cancelServerRequest(id);
      return;
    }
    if (method === "thread/tokenUsage/updated") {
      this.#onTokenUsage(params);
      return;
    }
    const turn = this.#turn;
    if (!turn) return;
    const reportedTurn = object(params.turn);
    const providerTurnId = string(params.turnId ?? reportedTurn.id);
    if (!providerTurnId) return;
    if (method === "turn/started") {
      if (this.#bindTurn(turn, providerTurnId)) this.#markTurnStarted(turn);
      return;
    }
    if (turn.providerId !== providerTurnId) return;

    const turnId = turn.id;
    switch (method) {
      case "item/agentMessage/delta":
      case "item/reasoning/summaryTextDelta":
      case "item/reasoning/textDelta": {
        const delta = string(params.delta);
        if (delta === undefined) break;
        if (method === "item/agentMessage/delta") {
          turn.streamedText += delta;
          this.#emit({ type: "text.delta", turnId, delta });
        } else {
          this.#emit({ type: "reasoning.delta", turnId, delta });
        }
        break;
      }
      case "item/started":
      case "item/completed": {
        const item = object(params.item);
        const completed = method === "item/completed";
        if (completed && item.type === "agentMessage" && item.phase !== "commentary")
          turn.finalText = string(item.text);
        const event = toolEvent(item, turnId, completed);
        if (event) this.#emit(event);
        break;
      }
      case "error":
        if (params.willRetry !== true) turn.failure = string(object(params.error).message);
        break;
      case "turn/completed": {
        const { status } = reportedTurn;
        if (status !== "completed" && status !== "interrupted" && status !== "failed") break;
        this.#markTurnStarted(turn);
        this.#clearTurn(turn);
        if (status === "failed") {
          const message =
            string(object(reportedTurn.error).message) ?? turn.failure ?? "Codex turn failed";
          this.#emit({ type: "turn.failed", turnId, message });
        } else {
          const finalItem = objects(reportedTurn.items).findLast(
            (item) => item.type === "agentMessage" && item.phase !== "commentary",
          );
          this.#emit({
            type: "turn.completed",
            turnId,
            text: turn.finalText ?? string(finalItem?.text) ?? (turn.streamedText || undefined),
            stopReason: status === "interrupted" ? "interrupted" : "end_turn",
          });
        }
        break;
      }
    }
  }

  #onTokenUsage(params: WireObject) {
    const usage = object(params.tokenUsage);
    const last = object(usage.last);
    const total = object(usage.total);
    const totalIn = count(total.inputTokens);
    const totalOut = count(total.outputTokens);
    const stepIn = count(last.inputTokens);
    const stepOut = count(last.outputTokens);
    const hasTotal = totalIn !== undefined && totalOut !== undefined;

    const reportedTurn = object(params.turn);
    const providerTurnId = string(params.turnId ?? reportedTurn.id);
    const turn = this.#turn;
    const matchesActiveTurn =
      turn !== undefined && providerTurnId !== undefined && turn.providerId === providerTurnId;

    if (!matchesActiveTurn) {
      // Advance the baseline even for late or idle updates so finished-turn tokens never bleed
      // into the next turn's delta.
      if (hasTotal) {
        this.#usageBaseline = { inputTokens: totalIn, outputTokens: totalOut };
      }
      return;
    }

    const baseline = this.#usageBaseline;
    const useTotalDelta =
      hasTotal &&
      baseline !== undefined &&
      totalIn >= baseline.inputTokens &&
      totalOut >= baseline.outputTokens;
    const deltaIn = useTotalDelta ? totalIn - baseline.inputTokens : stepIn;
    const deltaOut = useTotalDelta ? totalOut - baseline.outputTokens : stepOut;
    if (hasTotal) {
      this.#usageBaseline = { inputTokens: totalIn, outputTokens: totalOut };
    }

    const contextTokens = count(last.totalTokens);
    const contextWindow = count(usage.modelContextWindow);
    if (
      useTotalDelta &&
      deltaIn === 0 &&
      deltaOut === 0 &&
      contextTokens === turn.lastContextTokens &&
      contextWindow === turn.lastContextWindow
    ) {
      return;
    }
    if (deltaIn !== undefined) turn.inputTokens = (turn.inputTokens ?? 0) + deltaIn;
    if (deltaOut !== undefined) turn.outputTokens = (turn.outputTokens ?? 0) + deltaOut;
    turn.lastContextTokens = contextTokens;
    turn.lastContextWindow = contextWindow;
    this.#emit({
      type: "usage.reported",
      turnId: turn.id,
      inputTokens: turn.inputTokens,
      outputTokens: turn.outputTokens,
      contextTokens,
      contextWindow,
    });
  }

  #onRequest(
    { id, method, params: raw }: JsonRpcRequest,
    respond: JsonRpcRespond,
    signal: AbortSignal,
  ) {
    const params = object(raw);
    const turn = this.#turn;
    const matchesTurn =
      turn?.providerId !== undefined &&
      params.turnId === turn.providerId &&
      params.threadId === this.#providerSessionId;
    const allowed = this.spec.fullPermissions && matchesTurn;
    switch (method) {
      case "item/commandExecution/requestApproval":
        // Codex reserves these decisions for a person, even on a full-access thread.
        return respond({
          decision: allowed && params.kind !== "humanCommand" ? "accept" : "decline",
        });
      case "item/fileChange/requestApproval":
        return respond({ decision: allowed ? "accept" : "decline" });
      case "item/permissions/requestApproval":
        return respond({ permissions: allowed ? object(params.permissions) : {}, scope: "turn" });
      case "item/tool/requestUserInput": {
        if (!matchesTurn) throw new JsonRpcError(-32602, "No matching Codex turn for question");
        const questions: HarnessQuestion[] = objects(params.questions).flatMap((entry) => {
          const id = string(entry.id);
          const question = string(entry.question);
          if (!id || !question) return [];
          const options = objects(entry.options).flatMap(({ label }) =>
            typeof label === "string" ? [label] : [],
          );
          return [
            {
              id,
              question,
              header: string(entry.header),
              options: options.length ? options : undefined,
            },
          ];
        });
        if (!questions.length) throw new JsonRpcError(-32602, "No valid Codex questions");
        // Include the ID type so numeric and string JSON-RPC IDs cannot collide.
        const requestId = JSON.stringify(id);
        this.#questions.set(requestId, { id, turn, respond });
        signal.addEventListener("abort", () => this.#questions.delete(requestId), { once: true });
        this.#emit({
          type: "question.asked",
          turnId: turn.id,
          requestId,
          title: questions[0].header,
          prompt: questions.map(({ question }) => question).join("\n"),
          questions,
        });
        return;
      }
      default:
        throw new JsonRpcError(-32601, "Method not found");
    }
  }
}

function toolEvent(item: WireObject, turnId: string, completed: boolean): HarnessEvent | undefined {
  const callId = string(item.id);
  if (!callId) return;
  let name: string;
  let args: string | undefined;
  let output: string | undefined;
  let error: string | undefined;
  switch (item.type) {
    case "commandExecution":
      name = "commandExecution";
      args = string(item.command);
      output = string(item.aggregatedOutput);
      if (typeof item.exitCode === "number" && item.exitCode !== 0)
        error = `Command exited with code ${item.exitCode}`;
      break;
    case "fileChange":
      name = "fileChange";
      args = render(item.changes);
      output = args;
      break;
    case "mcpToolCall":
      name = [string(item.server), string(item.tool)].filter(Boolean).join("/") || "mcpToolCall";
      args = render(item.arguments);
      output = render(item.result);
      error = string(object(item.error).message);
      break;
    default:
      return;
  }
  if (!completed) return { type: "tool.started", turnId, callId, name, arguments: args };
  if (!error && (item.status === "failed" || item.status === "declined"))
    error = `Codex tool ${item.status}`;
  return { type: "tool.completed", turnId, callId, name, output, error };
}
