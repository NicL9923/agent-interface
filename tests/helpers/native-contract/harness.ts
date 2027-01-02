import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { expect, vi } from "vitest";
import { createApp } from "../../../src/server/app.js";
import { loadConfig } from "../../../src/server/config.js";
import { fileSigner } from "../../../src/server/file-signer.js";
import { createGoogleConnections } from "../../../src/server/google/connections.js";
import type {
  HarnessDriver,
  HarnessDriverId,
  HarnessEvent,
  HarnessSession,
  HarnessSessionSpec,
  HarnessTurnInput,
} from "../../../src/server/harness/driver.js";
import type { NativeComputerService } from "../../../src/server/harness/native-computer.js";
import {
  createHarnessRuntime,
  type HarnessVoiceDelegate,
} from "../../../src/server/harness/runtime.js";
import type { ProviderAccountsService } from "../../../src/server/provider-accounts.js";
import { Store } from "../../../src/server/store.js";
import type { ComputerStatus } from "../../../src/shared/computer.js";
import type {
  IntegrationCatalog,
  IntegrationConnection,
  IntegrationFlow,
} from "../../../src/shared/integrations.js";
import type {
  ProviderAccountsOverview,
  ProviderUpdateResult,
} from "../../../src/shared/provider-accounts.js";
import type {
  Avatar,
  FileRef,
  Message,
  ModelProvider,
  Preferences,
  Runtime,
  ToolCall,
} from "../../../src/shared/types.js";
import type { VoiceTranscript } from "../../../src/shared/voice.js";
import { fakeGoogle } from "../fake-google.js";
import { requireSecondLoopback, SECOND_LOOPBACK } from "../loopback.js";
import { at, NOW, ORIGIN, type RecordedFixture } from "./fixtures.js";

export const currentOsUser = userInfo().username;

export const GENERATED_FILE = {
  id: "plan.signature",
  name: "dinner-plan.pdf",
  mime: "application/pdf",
  size: 18432,
  url: "/api/files/plan.signature",
} satisfies FileRef;

export const ATTACHED_FILE = {
  id: "pantry.signature",
  name: "pantry.txt",
  mime: "text/plain",
  size: 120,
  url: "/api/files/pantry.signature",
} satisfies FileRef;

export const PORTRAIT_FILE = {
  id: "portrait.signature",
  name: "portrait.png",
  mime: "image/png",
  size: 52000,
  url: "/api/files/portrait.signature",
} satisfies FileRef;

export const HOUSEHOLD_AVATAR = {
  mode: "geometric",
  shape: "pebble",
  color: "#00BCA6",
  eyes: "oval",
  accessory: "glasses",
  eyeWidth: 1.1,
  eyeHeight: 0.9,
  eyeSpacing: 1.2,
  finish: "duotone",
  accentColor: "#38D6C4",
  pattern: "blush",
  mouth: "smile",
  eyeColor: "#FFF9EE",
  headwear: "sprout",
  eyewear: "glasses",
  flair: "sparkles",
  vibe: "lively",
} satisfies Avatar;

export const GARDEN_AVATAR = {
  mode: "geometric",
  shape: "fox",
  color: "#FF9800",
  eyes: "round",
  accessory: "hat",
  eyeWidth: 1,
  eyeHeight: 1,
  eyeSpacing: 1,
} satisfies Avatar;

export const ARCHIVE_AVATAR = {
  mode: "portrait",
  src: PORTRAIT_FILE.url,
  origin: "generated",
} satisfies Avatar;

const cards = {
  version: 1,
  cards: [
    {
      id: "groceries",
      type: "checklist",
      title: "Groceries",
      items: [
        { id: "milk", text: "Milk" },
        { id: "basil", text: "Basil" },
      ],
    },
  ],
};

// Long enough that a read asking for previews (`compactTools=1`) sends a preview of the result.
export const SEARCH_RESULT = JSON.stringify({
  ok: true,
  url: "https://recipes.example.test",
  snippet: "Five easy vegetarian dinners for a busy week. ".repeat(14).trim(),
});

const searchCall = {
  id: "call-search",
  name: "web_search",
  arguments: '{"query":"easy dinners"}',
  status: "completed",
  result: SEARCH_RESULT,
  startedAt: at("11:01"),
  completedAt: at("11:02"),
} satisfies ToolCall;

export const SEEDED_MESSAGES = [
  {
    id: "message-user",
    runId: "run-dinner",
    role: "user",
    text: "Plan five dinners",
    createdAt: at("11:00"),
    files: [ATTACHED_FILE],
    sender: { id: "local-one", name: "Local member one" },
  },
  {
    id: "message-tool",
    runId: "run-dinner",
    role: "tool",
    text: "",
    toolName: "web_search",
    toolCall: searchCall,
  },
  {
    id: "message-assistant",
    runId: "run-dinner",
    role: "assistant",
    text: "Here are five dinners.\n\n```agent-ui\n" + JSON.stringify(cards) + "\n```",
    createdAt: at("11:05"),
    reasoning: "Balanced the week around the pantry list.",
    files: [GENERATED_FILE],
  },
  {
    id: "message-steer",
    runId: "run-dinner",
    role: "user",
    text: "Keep it vegetarian",
    createdAt: at("11:06"),
    steered: true,
  },
  {
    id: "message-progress",
    runId: "run-dinner",
    role: "assistant",
    text: "I'll check the menu for meat first.",
    createdAt: at("11:07"),
    interim: true,
  },
] satisfies Message[];

export const PREFERENCES = {
  presentation: "advanced",
  theme: "dark",
  favorites: ["household"],
  modelFavorites: [{ provider: "anthropic", model: "claude-sonnet" }],
  defaultBotId: "household",
  sections: [{ id: "home", name: "Home", botIds: ["household", "garden"] }],
  followBots: ["household"],
  startPage: "today",
  chatStyle: "classic",
  ownBubble: "solid",
  notifications: {
    timezone: "America/Chicago",
    quietStart: "22:00",
    quietEnd: "07:00",
    batchMinutes: 15,
  },
} satisfies Preferences;

export const INTEGRATION_CONNECTION = {
  id: "google-calendar",
  name: "Google Calendar",
  category: "productivity",
  owner: "WildBots",
  profile: "household",
  account: "one@example.test",
  status: "connected",
  detail: "Reads the family calendar.",
  checkedAt: at("11:00"),
  capabilities: ["calendar.read"],
  botIds: ["household"],
  actions: { connect: true, check: true, disconnect: true },
  permissions: [
    { id: "calendar.read", name: "Read calendars", granted: true },
    { id: "calendar.write", name: "Change events", granted: false },
    { id: "contacts", name: "Contacts", granted: null },
  ],
  setup: [
    {
      key: "calendar",
      label: "Calendar",
      kind: "text",
      required: true,
      defaultValue: "primary",
      options: [{ value: "primary", label: "Primary" }],
    },
    { key: "token", label: "Token", kind: "secret", required: false },
  ],
} satisfies IntegrationConnection;

export const INTEGRATIONS_CATALOG = {
  profile: "household",
  canManage: false,
  connections: [
    INTEGRATION_CONNECTION,
    {
      id: "key:openai",
      name: "OpenAI",
      category: "providers",
      owner: "Household",
      profile: "household",
      scope: "household",
      fallback: "host_env",
      status: "connected",
      detail: "Encrypted key saved in household vault.",
      uses: "OPENAI_API_KEY",
      permissions: [],
      actions: { connect: true, check: true, disconnect: true },
      setup: [{ key: "api_key", label: "OpenAI API key", kind: "secret", required: true }],
      capabilities: ["Models"],
      botIds: ["household", "garden"],
    },
  ],
} satisfies IntegrationCatalog;

export const INTEGRATION_FLOW = {
  kind: "redirect",
  status: "pending",
  flowId: "flow_a1b2c3d4e5f6g7h8i9j0",
  url: "https://accounts.example.test/o/oauth2/auth?state=fixture",
  userCode: "WXYZ-1234",
  message: "Finish signing in with Google.",
  expiresAt: at("12:10"),
  callbackInput: true,
} satisfies IntegrationFlow;

const voiceTranscript = {
  text: " Add basil to the list. ",
  provider: "whisper",
} satisfies VoiceTranscript;

const providerOverview = {
  routing: {
    images: "prefer_native",
    serverDefault: null,
    fallbacks: null,
    openaiConfigured: true,
    xaiConfigured: false,
  },
  canManageHousehold: true,
  accounts: [
    {
      id: "cred-codex-1",
      label: "Household Codex",
      vendor: "openai",
      harnesses: ["codex"],
      source: "cli_login",
      useHostHome: true,
      scope: "household",
      mine: true,
      state: "connected",
      detail: "Signed in on host.",
      accountLabel: "one@localhost.invalid",
      checkedAt: NOW,
      usedBy: 2,
      canManage: true,
    },
  ],
  methods: [
    {
      harness: "codex",
      displayName: "Codex",
      vendor: "openai",
      cliAvailable: true,
      cliVersion: "0.119.0",
      capabilities: {
        mcp: true,
        imageInput: true,
        reasoning: true,
        speed: true,
        resume: true,
        steering: true,
        nativeImages: "image_generation",
      },
      sources: ["cli_login", "stored_key", "host_env"],
      defaultEnvVar: "OPENAI_API_KEY",
      hostLoginDetected: true,
      hostLoginLabel: "one@localhost.invalid",
      update: {
        latestVersion: "0.120.0",
        updateAvailable: true,
        canUpdate: true,
        state: "idle",
        message: "Update available: v0.120.0",
      },
    },
    {
      harness: "claude-code",
      displayName: "Claude Code",
      vendor: "anthropic",
      cliAvailable: true,
      cliVersion: "2.1.50",
      sources: ["cli_login", "stored_key", "host_env"],
      defaultEnvVar: "ANTHROPIC_API_KEY",
      update: {
        latestVersion: "2.1.50",
        updateAvailable: false,
        canUpdate: false,
        state: "idle",
      },
    },
  ],
} satisfies ProviderAccountsOverview;

const providerUpdateResult = {
  method: {
    ...providerOverview.methods[0]!,
    cliVersion: "0.120.0",
    update: {
      latestVersion: "0.120.0",
      updateAvailable: false,
      canUpdate: false,
      state: "succeeded",
      startedAt: NOW,
      finishedAt: NOW,
    },
  },
  message: "Updated Codex to v0.120.0.",
} satisfies ProviderUpdateResult;

export class FakeSession implements HarnessSession {
  private listener?: (event: HarnessEvent) => void;
  readonly providerSessionId: string;
  readonly turns: HarnessTurnInput[] = [];
  readonly steers: HarnessTurnInput[] = [];
  readonly answers: { requestId: string; answers: Record<string, string> }[] = [];
  readonly interrupts: (string | undefined)[] = [];
  closed = false;

  constructor(
    readonly id: string,
    supportsSteering: boolean,
    private readonly onTurn?: (session: FakeSession, input: HarnessTurnInput) => void,
  ) {
    this.providerSessionId = `provider-${id}`;
    if (supportsSteering) {
      this.steer = async (input) => {
        this.steers.push(input);
      };
    }
  }

  steer?: (input: HarnessTurnInput) => Promise<void>;

  events(listener: (event: HarnessEvent) => void) {
    this.listener = listener;
    return () => {
      delete this.listener;
    };
  }

  emit(event: HarnessEvent) {
    if (!this.listener) throw new Error("No harness event listener.");
    this.listener(event);
  }

  async startTurn(input: HarnessTurnInput) {
    this.turns.push(input);
    this.emit({ type: "turn.started", turnId: input.turnId });
    this.onTurn?.(this, input);
  }

  async answerQuestion(requestId: string, answers: Record<string, string>) {
    this.answers.push({ requestId, answers });
  }

  async interrupt(turnId?: string) {
    this.interrupts.push(turnId);
  }

  async close() {
    this.closed = true;
  }
}

export class FakeDriver implements HarnessDriver {
  readonly capabilities;
  readonly opened: { spec: HarnessSessionSpec; session: FakeSession }[] = [];
  private readonly turnWaiters = new Map<string, (session: FakeSession) => void>();
  onTurn?:
    | ((spec: HarnessSessionSpec, session: FakeSession, input: HarnessTurnInput) => void)
    | undefined;

  constructor(
    readonly id: HarnessDriverId,
    readonly displayName: string,
    nativeSteering: boolean,
    private readonly catalog: ModelProvider[],
  ) {
    this.capabilities = {
      nativeSteering,
      resumable: true,
      supportsMcp: true,
      supportsImages: true,
      supportsReasoning: true,
      supportsSpeed: nativeSteering,
    };
  }

  waitForTurn(turnId: string | undefined): Promise<FakeSession> {
    if (!turnId) return Promise.reject(new Error("Missing turnId"));
    const existing = this.opened.find(({ session }) =>
      session.turns.some((turn) => turn.turnId === turnId),
    )?.session;
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve) => {
      this.turnWaiters.set(turnId, resolve);
    });
  }

  async probe() {
    return { available: true };
  }

  async listModels(): Promise<ModelProvider[]> {
    return structuredClone(this.catalog);
  }

  async openSession(spec: HarnessSessionSpec) {
    const session = new FakeSession(
      spec.sessionKey,
      this.capabilities.nativeSteering,
      (s, input) => {
        const waiter = this.turnWaiters.get(input.turnId);
        if (waiter) {
          this.turnWaiters.delete(input.turnId);
          waiter(s);
        }
        this.onTurn?.(spec, s, input);
      },
    );
    this.opened.push({ spec, session });
    return session;
  }
}

function strictFakeDriver(driver: FakeDriver): HarnessDriver {
  return new Proxy(driver, {
    get(target, prop, receiver) {
      if (prop === "then") return undefined;
      if (prop in target) {
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      }
      if (prop === "invalidateModels" || prop === "close") return undefined;
      throw new Error(`Unexpected HarnessDriver call in contract test: ${String(prop)}`);
    },
  });
}

function createFakeComputerService(): NativeComputerService {
  let control: ComputerStatus["control"] = { kind: "bot", botId: "garden", name: "Garden" };
  const status = (): ComputerStatus => ({
    available: true,
    running: true,
    browserReady: true,
    label: "Household computer",
    control,
    terminal: { available: false, target: "" },
  });
  const impl = {
    enabled: true,
    async computerRequest(input: Parameters<NativeComputerService["computerRequest"]>[0]) {
      switch (input.action) {
        case "status":
          return status();
        case "observe":
          return {
            ticket: "desktop-ticket-fixture",
            path: "/api/display/ws",
            viewerId: input.viewerId ?? "viewer_contractFixture01",
          };
        case "take":
          control = {
            kind: "human",
            name: input.actorName ?? "Household member",
            mine: true,
            viewerId: input.viewerId,
          };
          return status();
        case "release":
          control = { kind: "idle" };
          return status();
        case "handoff":
          return { status: "ok" as const };
      }
    },
    listHandoffs: () => [],
    cancelHandoffs: () => {},
    close: async () => {},
  };
  return new Proxy(impl, {
    get(target, prop) {
      if (prop === "connectComputerDisplay") {
        return () => {
          throw new Error("Unexpected connectComputerDisplay call in contract test");
        };
      }
      if (prop in target) return target[prop as keyof typeof target];
      throw new Error(`Unexpected NativeComputerService call in contract test: ${String(prop)}`);
    },
  }) as unknown as NativeComputerService;
}

export interface ContractHarnessOptions {
  directRoutes?: boolean;
}

export interface ContractDomain {
  name: string;
  fixtures: readonly string[];
  options?: ContractHarnessOptions;
  run: (ctx: ContractContext) => Promise<void>;
}

export interface ContractContext {
  app: Awaited<ReturnType<typeof createApp>>["app"];
  store: Store;
  harnessRuntime: ReturnType<typeof createHarnessRuntime>;
  claudeRaw: FakeDriver;
  codexRaw: FakeDriver;
  google: ReturnType<typeof fakeGoogle>;
  authorization: string;
  exchangeJson: unknown;
  fixtures: Map<string, RecordedFixture>;
  pendingSecureAborts: AbortController[];
  setArchiveOffline: (offline: boolean) => void;
  record: <T = unknown>(
    name: string,
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    url: string,
    payload?: unknown,
    headers?: Record<string, string>,
  ) => Promise<T>;
}

export async function withContractHarness(
  options: ContractHarnessOptions | undefined,
  run: (ctx: ContractContext) => Promise<void>,
): Promise<Map<string, RecordedFixture>> {
  if (options?.directRoutes) await requireSecondLoopback();
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(NOW) });
  const defaultDateTimeOptions = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Chicago",
  }).resolvedOptions();
  vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockReturnValue(
    defaultDateTimeOptions,
  );

  const config = loadConfig({
    LOCAL_DEV_AUTH: "true",
    APP_DATABASE: ":memory:",
    MAC_LINK_KEY: "m".repeat(43),
  });
  config.apns = {
    teamId: "TEAM123456",
    keyId: "KEY1234567",
    topic: "dev.agentinterface.ios",
    privateKeyFile: "unused-by-contract-test",
    environment: "sandbox",
  };
  config.nativeApp = { latestBuild: 12, updateUrl: "https://testflight.apple.com/join/CONTRACT" };

  const tlsDirectory = options?.directRoutes
    ? mkdtempSync(join(tmpdir(), "contract-direct-"))
    : undefined;
  const workspaceDir = mkdtempSync(join(tmpdir(), "contract-harness-"));
  if (tlsDirectory) {
    config.directRoutes = { kinds: ["lan", "tailnet"], port: 0, stateDirectory: tlsDirectory };
  }

  const store = new Store(":memory:");
  const files = fileSigner(store.files.fileKeys());

  const claudeRaw = new FakeDriver("claude-code", "Claude Code", false, [
    {
      id: "anthropic",
      name: "Anthropic",
      aliases: ["claude"],
      authenticated: true,
      warning: "Usage is billed to the household account.",
      models: [
        {
          id: "claude-sonnet",
          name: "Claude Sonnet",
          available: true,
          reasoning: { levels: ["none", "low", "medium", "high"], default: "medium" },
        },
        { id: "claude-opus", name: "Claude Opus", available: false },
      ],
    },
  ]);
  const codexRaw = new FakeDriver("codex", "Codex", true, [
    {
      id: "openai",
      name: "OpenAI",
      aliases: ["codex"],
      authenticated: true,
      models: [
        {
          id: "gpt-mini",
          name: "GPT Mini",
          available: true,
          reasoning: { levels: ["none", "low", "medium", "high"], default: "medium" },
          speeds: { tiers: ["normal", "fast"], default: "normal" },
        },
      ],
    },
  ]);

  // Out-of-process external voice provider (OpenAI Realtime / Whisper / TTS).
  const voice: HarnessVoiceDelegate = {
    liveVoice: async () => ({ supported: true }),
    realtimeSession: async (input) => ({
      clientSecret: "ek_contract_fixture",
      expiresAt: 1790856600,
      model: "gpt-realtime",
      voice: input.voice,
      provider: "openai",
    }),
    transcribeVoice: async () => voiceTranscript,
    synthesizeVoice: async () => ({
      data: Buffer.from("fixture-spoken-audio"),
      mime: "audio/mpeg",
    }),
  };

  // Out-of-process external desktop display service (Xtigervnc / Chrome CDP).
  const computer = createFakeComputerService();

  const harnessRuntime = createHarnessRuntime({
    store,
    drivers: {
      "claude-code": strictFakeDriver(claudeRaw),
      codex: strictFakeDriver(codexRaw),
      opencode: strictFakeDriver(new FakeDriver("opencode", "OpenCode", false, [])),
    },
    workspaceRoot: join(workspaceDir, "workspaces"),
    files,
    defaultMcpServers: (bot) =>
      bot.id === "household" ? [{ name: "calendar", transport: "stdio", command: "true" }] : [],
    now: () => Date.now(),
    autoStart: false,
    startScheduler: false,
    backgroundMaintenance: false,
    voice,
    computer,
  });

  // Dedicated degraded-bot state only for `archive` during multi-bot overview/search/automations
  // reads, plus external OAuth/MCP integration provider stub (no live network/host-env probes).
  let simulateArchiveOffline = false;
  const archiveOffline = () =>
    Object.assign(new Error("The Archive assistant runtime is unavailable."), { statusCode: 503 });

  const runtime: Runtime = new Proxy(harnessRuntime, {
    get(target, prop, receiver) {
      if (prop === "conversation") {
        return async (botId: string, options?: Parameters<Runtime["conversation"]>[1]) => {
          if (simulateArchiveOffline && botId === "archive") throw archiveOffline();
          return target.conversation(botId, options);
        };
      }
      if (prop === "searchTranscripts") {
        return async (...args: Parameters<typeof target.searchTranscripts>) => {
          // The batch fails first. The single-assistant retry below identifies the offline bot.
          if (simulateArchiveOffline && args[0].includes("archive")) throw archiveOffline();
          return target.searchTranscripts(...args);
        };
      }
      if (prop === "experienceRequest") {
        return async (input: Parameters<NonNullable<Runtime["experienceRequest"]>>[0]) => {
          if (
            simulateArchiveOffline &&
            input.profile === "archive" &&
            (input.operation === "search" || input.operation === "usage")
          ) {
            throw archiveOffline();
          }
          return target.experienceRequest(input);
        };
      }
      if (prop === "integrationRequest") {
        return async (input: Parameters<NonNullable<Runtime["integrationRequest"]>>[0]) => {
          switch (input.operation) {
            case "list":
              return INTEGRATIONS_CATALOG;
            case "check":
            case "add_mcp":
              return INTEGRATION_CONNECTION;
            case "disconnect":
              return { ...INTEGRATION_CONNECTION, status: "not_connected" as const };
            case "cancel":
              return { ...INTEGRATION_FLOW, status: "cancelled" as const };
            default:
              return INTEGRATION_FLOW;
          }
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  const providerAccounts = new Proxy(
    {
      listOverview: async () => providerOverview,
      updateRouting: (_actor: unknown, body: unknown) => ({
        ...providerOverview.routing,
        ...(body as object),
      }),
      providerUpdates: async () => ({ methods: providerOverview.methods }),
      updateAllProviders: async () => ({
        methods: providerOverview.methods,
        batch: { id: "batch-1", items: [{ harness: "codex", state: "running" }] },
      }),
      updateProvider: async () => providerUpdateResult,
      resolveUsageTarget: () => undefined,
      close: async () => {},
    },
    {
      get(target, prop) {
        if (prop in target) return target[prop as keyof typeof target];
        throw new Error(`Unexpected providerAccounts call in contract test: ${String(prop)}`);
      },
    },
  ) as unknown as ProviderAccountsService;

  const google = fakeGoogle();
  const { app, directRoutes } = await createApp(config, runtime, {
    store,
    google: createGoogleConnections(store, { fetchImpl: google.fetchImpl }),
    background: false,
    sendApns: async () => {},
    providerAccounts,
    ...(options?.directRoutes
      ? {
          directAddresses: () => [
            { kind: "tailnet" as const, address: SECOND_LOOPBACK },
            { kind: "lan" as const, address: "127.0.0.1" },
          ],
        }
      : {}),
  });
  if (directRoutes) await directRoutes.start(3_600_000);

  const fixtures = new Map<string, RecordedFixture>();
  const pendingSecureAborts: AbortController[] = [];

  try {
    const signIn = async (member: "one" | "two") => {
      const state = randomBytes(32).toString("base64url");
      const codeVerifier = randomBytes(32).toString("base64url");
      const query = new URLSearchParams({
        state,
        code_challenge: createHash("sha256").update(codeVerifier).digest("base64url"),
        code_challenge_method: "S256",
      });
      const started = await app.inject(`/native/sign-in?${query}`);
      const completed = await app.inject({
        method: "POST",
        url: "/api/auth/native/complete",
        headers: { origin: ORIGIN, cookie: `native_flow=${started.cookies[0]!.value}` },
        payload: { member },
      });
      const code = new URL(completed.json().callback).searchParams.get("code");
      return app.inject({
        method: "POST",
        url: "/api/auth/native/exchange",
        payload: { code, state, codeVerifier },
      });
    };

    const exchange = await signIn("one");
    await signIn("two");
    const exchangeJson = exchange.json();
    const authorization = `Bearer ${exchangeJson.token}`;
    store.accounts.user({
      id: "local-one",
      email: "one@localhost.invalid",
      name: "Local member one",
      picture: "https://lh3.googleusercontent.com/a/contract-fixture",
    });

    const record: ContractContext["record"] = async <T = unknown>(
      name: string,
      method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
      url: string,
      payload?: unknown,
      headers: Record<string, string> = {},
    ): Promise<T> => {
      expect(fixtures.has(name), `duplicate fixture ${name}`).toBe(false);
      const response = await app.inject({
        method,
        url,
        ...(payload !== undefined ? { payload: payload as string | object } : {}),
        headers: { authorization, ...headers },
      });
      expect(response.statusCode, `${method} ${url}: ${response.body}`).toBe(200);
      const json = response.json<T>();
      fixtures.set(name, { request: `${method} ${url}`, response: json });
      return json;
    };

    await run({
      app,
      store,
      harnessRuntime,
      claudeRaw,
      codexRaw,
      google,
      authorization,
      exchangeJson,
      fixtures,
      pendingSecureAborts,
      setArchiveOffline: (offline) => {
        simulateArchiveOffline = offline;
      },
      record,
    });
    return fixtures;
  } finally {
    for (const controller of pendingSecureAborts) controller.abort();
    await app.close();
    if (tlsDirectory) rmSync(tlsDirectory, { recursive: true, force: true });
    rmSync(workspaceDir, { recursive: true, force: true });
  }
}
