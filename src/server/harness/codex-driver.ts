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
import {
  reasoningLevels,
  type ModelProvider,
  type ReasoningLevel,
  type ServiceTier,
} from "../../shared/types.js";
import {
  MCP_TOOL_TIMEOUT_MS,
  checkVendorKey,
  isModelImageMime,
  reasoningInfo,
  speedInfo,
  type HarnessAuthContext,
  type HarnessAuthStatus,
  type HarnessDriver,
  type HarnessEvent,
  type HarnessLoginFlow,
  type HarnessMcpServerSpec,
  type HarnessSession,
  type HarnessSessionSpec,
  type HarnessTurnInput,
  deliverHarnessEvent,
} from "./driver.js";
import {
  JsonRpcError,
  openJsonRpcStdio,
  type JsonRpcId,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type JsonRpcRespond,
} from "./json-rpc-stdio.js";
import { childEnv } from "../child-env.js";
import { codexApprovals, codexElicitation, codexUserInput } from "./codex-questions.js";
import { probeCliVersion } from "./cli-probe.js";
import { createModelCache } from "./model-cache.js";
import { otherHarnessUser } from "./process-spawn.js";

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
const SIGNED_OUT_WARNING = "Sign in to Codex with ChatGPT or connect an OpenAI API key.";
type Rpc = ReturnType<typeof openJsonRpcStdio>;
type WireObject = Record<string, unknown>;

export interface CodexDriverOptions {
  command?: string;
  args?: readonly string[];
  versionArgs?: readonly string[];
  env?: Record<string, string>;
  requestTimeoutMs?: number;
  /** How long a turn may take to be confirmed. Defaults to `requestTimeoutMs`. */
  turnStartTimeoutMs?: number;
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
  cachedInputTokens?: number;
  outputTokens?: number;
  lastContextTokens?: number;
  lastContextWindow?: number;
}

interface PendingQuestion {
  id: JsonRpcId;
  turn: ActiveTurn;
  answer(answers: Record<string, string>): Promise<void>;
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
  if (value == null || typeof value === "string") return value ?? undefined;
  // Tool metadata can include signed media URLs intended only for the MCP client.
  return JSON.stringify(value, (key, entry: unknown) => (key === "_meta" ? undefined : entry));
}

export function codexMcpConfig(servers: readonly HarnessMcpServerSpec[]) {
  const toolTimeoutSec = MCP_TOOL_TIMEOUT_MS / 1000;
  return Object.fromEntries(
    servers.map((server) => {
      if (!server.name || !(server.transport === "stdio" ? server.command : server.url))
        throw new Error("Codex MCP configuration requires a name and a command or URL");
      return [
        server.name,
        server.transport === "stdio"
          ? {
              command: server.command,
              args: server.args,
              env: server.env,
              tool_timeout_sec: toolTimeoutSec,
            }
          : {
              url: server.url,
              http_headers: server.headers,
              tool_timeout_sec: toolTimeoutSec,
            },
      ];
    }),
  );
}

/** Config overrides for a session that only reads its prompt. */
const NO_TOOLS_CONFIG = {
  web_search: "disabled",
  features: Object.fromEntries(
    [
      "shell_tool",
      "unified_exec",
      "view_image",
      "apps",
      "plugins",
      "hooks",
      "multi_agent",
      "browser_use",
      "in_app_browser",
      "computer_use",
      "image_generation",
    ].map((feature) => [feature, false]),
  ),
};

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

const codexReasoning = (effort: string): ReasoningLevel | undefined =>
  reasoningLevels.find((level) => level === effort);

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
  const tiers: CodexModelProvider["models"][number]["serviceTiers"] = objects(
    model.serviceTiers,
  ).flatMap((tier) => {
    const id = string(tier.id);
    const description = string(tier.description);
    return id
      ? [
          {
            id,
            name: string(tier.name) ?? id,
            ...(description !== undefined ? { description } : {}),
          },
        ]
      : [];
  });
  if (!tiers.length && Array.isArray(model.additionalSpeedTiers)) {
    for (const id of model.additionalSpeedTiers) {
      if (typeof id === "string" && id !== "default")
        tiers.push({
          id,
          name: id === "fast" ? "Fast" : id === "ultrafast" ? "Ultrafast" : id,
        });
    }
  }
  if (!tiers.some((tier) => tier.id === "default"))
    tiers.unshift({ id: "default", name: "Standard" });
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
      ...(defaultReasoningEffort !== undefined ? { defaultReasoningEffort } : {}),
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

/** Fall back to a supported family override or the catalog default. */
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
    childEnv({
      driver: "codex",
      configured: options.env,
      unset: ctx?.unsetEnv,
      values: ctx?.env,
    });
  const requestTimeoutMs = options.requestTimeoutMs ?? 15_000;
  const turnStartTimeoutMs = options.turnStartTimeoutMs ?? requestTimeoutMs;
  const transportFor = (env: Record<string, string> | undefined) => ({
    command,
    args: withConfigArgs(args, [
      ...(args.some((arg) => arg.startsWith("thread_unload_delay_secs="))
        ? []
        : APP_SERVER_CONFIG_ARGS),
      ...(usesApiKey(env) ? API_KEY_PROVIDER_ARGS : []),
    ]),
    requestTimeoutMs,
    turnStartTimeoutMs,
  });
  const clock = options.now ?? Date.now;
  const modelCache = createModelCache<CodexModelProvider[]>({
    ttlMs: options.modelCacheTtlMs,
    now: clock,
  });
  const keyOf = (ctx?: HarnessAuthContext) => ctx?.cacheKey ?? "";

  /** Where a catalog or auth call runs: the account that holds the sign-in, when it has its own. */
  const inAccount = (ctx?: HarnessAuthContext) =>
    ctx?.osUser ? { osUser: ctx.osUser, cwd: "/" } : {};

  /** A short-lived app-server for one account, for catalog and auth calls. */
  async function withRpc<T>(
    ctx: HarnessAuthContext | undefined,
    work: (rpc: Rpc) => Promise<T>,
  ): Promise<T> {
    const rpc = openJsonRpcStdio({
      ...transportFor(ctx?.env),
      ...inAccount(ctx),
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

  const driver = {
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
    probe() {
      return probeCliVersion({
        command,
        args: options.versionArgs ?? ["--version"],
        env: environment(),
        timeoutMs: options.probeTimeoutMs ?? 3_000,
        maxBytes: 4096,
        label: "Codex",
        minimum: "0.156.0",
        streams: "stdout",
        parseVersion: (output) =>
          /(?:^|\s)v?(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)(?:\s|$)/u.exec(output)?.[1],
        messages: {
          missing: "Codex executable was not found",
          timeout: "Codex version probe did not finish",
          noVersion: "Codex did not report a version",
          nonZero: () => "Codex version probe failed",
          error: () => "Codex version probe failed",
        },
      });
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
          ...inAccount(ctx),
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
      const model = knownModel(spec.model);
      const session = new CodexSession(
        spec,
        {
          ...transportFor(spec.env),
          ...(otherUser ? { osUser: otherUser } : {}),
          // Cross-user spawns must never inherit ambient server environment variables.
          env: otherUser
            ? childEnv({ inherit: "nothing", values: spec.env })
            : environment({ env: spec.env, unsetEnv: spec.unsetEnv }),
        },
        { apiKey: usesApiKey(spec.env), ...(model !== undefined ? { model } : {}) },
      );
      await session.open();
      return session;
    },
  } satisfies HarnessDriver;
  // Device-code sign-in already works headless, so an account only has to be the one running it.
  return { ...driver, accountAuth: driver.auth };
}

class CodexSession implements HarnessSession {
  readonly id: string;
  #providerSessionId?: string;
  #rpc: Rpc;
  #turnStartTimeoutMs: number;
  #turn?: ActiveTurn | undefined;
  #usageBaseline?: { inputTokens: number; cachedInputTokens: number; outputTokens: number };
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
      turnStartTimeoutMs: number;
    },
    private readonly launch: { apiKey: boolean; model?: CodexModel } = {
      apiKey: false,
    },
  ) {
    this.id = spec.sessionKey;
    this.#turnStartTimeoutMs = transport.turnStartTimeoutMs;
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
        mcp_servers: spec.noTools ? {} : spec.mcpServers && codexMcpConfig(spec.mcpServers),
        ...(spec.noTools && NO_TOOLS_CONFIG),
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
        sandbox: spec.noTools
          ? "read-only"
          : spec.fullPermissions
            ? "danger-full-access"
            : "workspace-write",
        ...codexApprovals(spec),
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
      const response = await this.#rpc.request(
        "turn/start",
        {
          threadId: this.#providerSessionId,
          clientUserMessageId: input.turnId,
          input: turnInput(input),
          effort: codexEffort(this.spec.reasoning, this.launch.model),
          summary: "auto",
        },
        { timeoutMs: this.#turnStartTimeoutMs },
      );
      const providerId = string(object(object(response).turn).id);
      if (!providerId || !this.#bindTurn(turn, providerId))
        throw new Error("Codex did not return the active turn");
      // The reply can precede the moment a steer or interrupt can reach the turn.
      readyTimer = setTimeout(() => turn.resolveReady(false), this.#turnStartTimeoutMs);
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
    await pending.answer(answers);
  }

  close(): Promise<void> {
    return this.#rpc.close();
  }

  #emit(event: HarnessEvent) {
    for (const listener of this.#listeners) deliverHarnessEvent(listener, event);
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
    // Compaction is about the thread, in a turn or not. Older releases only send the notification.
    if (
      method === "thread/compacted" ||
      (method === "item/completed" && object(params.item).type === "contextCompaction")
    ) {
      const turnId = this.#turn?.id;
      this.#emit({ type: "context.compacted", ...(turnId && { turnId }) });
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
        if (completed && item.type === "agentMessage" && item.phase !== "commentary") {
          const text = string(item.text);
          if (text !== undefined) turn.finalText = text;
          else delete turn.finalText;
        }
        this.#emit(toolEvent(item, turnId, completed) ?? { type: "activity", turnId });
        break;
      }
      case "error":
        if (params.willRetry !== true) {
          const msg = string(object(params.error).message);
          if (msg !== undefined) turn.failure = msg;
          else delete turn.failure;
        }
        break;
      default:
        // Command output, plan and diff updates and item kinds WildBots does not map.
        this.#emit({ type: "activity", turnId });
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
    // Codex counts cached input inside `inputTokens`.
    const totalCached = count(total.cachedInputTokens) ?? 0;
    const stepCached = count(last.cachedInputTokens);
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
        this.#usageBaseline = {
          inputTokens: totalIn,
          cachedInputTokens: totalCached,
          outputTokens: totalOut,
        };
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
    const deltaCached = useTotalDelta
      ? Math.max(0, totalCached - baseline.cachedInputTokens)
      : stepCached;
    if (hasTotal) {
      this.#usageBaseline = {
        inputTokens: totalIn,
        cachedInputTokens: totalCached,
        outputTokens: totalOut,
      };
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
    if (deltaCached) turn.cachedInputTokens = (turn.cachedInputTokens ?? 0) + deltaCached;
    if (contextTokens !== undefined) turn.lastContextTokens = contextTokens;
    else delete turn.lastContextTokens;
    if (contextWindow !== undefined) turn.lastContextWindow = contextWindow;
    else delete turn.lastContextWindow;
    this.#emit({
      type: "usage.reported",
      turnId: turn.id,
      inputTokens:
        turn.inputTokens === undefined
          ? undefined
          : Math.max(0, turn.inputTokens - (turn.cachedInputTokens ?? 0)),
      ...(turn.cachedInputTokens ? { cachedInputTokens: turn.cachedInputTokens } : {}),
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
    // MCP elicitations may carry a thread ID only. Other requests must name the active turn.
    const elicitation = method === "mcpServer/elicitation/request";
    const matchesTurn =
      turn?.providerId !== undefined &&
      (params.turnId === turn.providerId || (elicitation && params.turnId == null)) &&
      params.threadId === this.#providerSessionId;
    const allowed = !this.spec.noTools && this.spec.fullPermissions && matchesTurn;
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
      case "mcpServer/elicitation/request":
      case "item/tool/requestUserInput": {
        if (this.spec.noTools) return respond(elicitation ? { action: "cancel" } : { answers: {} });
        if (!matchesTurn) {
          if (elicitation) return respond({ action: "cancel" });
          throw new JsonRpcError(-32602, "No matching Codex turn for question");
        }
        const form = elicitation ? codexElicitation(params) : codexUserInput(params);
        if (!form) {
          if (elicitation) return respond({ action: "cancel" });
          throw new JsonRpcError(-32602, "No valid Codex questions");
        }
        // Include the ID type so numeric and string JSON-RPC IDs cannot collide.
        const requestId = JSON.stringify(id);
        this.#questions.set(requestId, {
          id,
          turn,
          answer: (answers) => respond(form.response(answers)),
        });
        signal.addEventListener(
          "abort",
          () => {
            if (this.#questions.delete(requestId))
              this.#emit({ type: "question.dropped", turnId: turn.id, requestId });
          },
          { once: true },
        );
        this.#emit({
          type: "question.asked",
          turnId: turn.id,
          requestId,
          ...(elicitation ? { requiresPerson: true as const } : {}),
          title: form.title,
          prompt: form.prompt,
          questions: form.questions,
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
  let name = String(item.type);
  let args: string | undefined;
  let output: string | undefined;
  let error: string | undefined;
  switch (item.type) {
    case "commandExecution":
      args = string(item.command);
      output = string(item.aggregatedOutput);
      if (typeof item.exitCode === "number" && item.exitCode !== 0)
        error = `Command exited with code ${item.exitCode}`;
      break;
    case "fileChange":
      args = output = render(item.changes);
      break;
    case "imageGeneration":
      output = string(item.savedPath);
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
