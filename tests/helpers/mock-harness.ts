import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileSigner } from "../../src/server/file-signer.js";
import type {
  HarnessDriver,
  HarnessEvent,
  HarnessMcpServerSpec,
  HarnessSession,
  HarnessSessionSpec,
  HarnessTurnInput,
} from "../../src/server/harness/driver.js";
import { createHarnessRuntime } from "../../src/server/harness/runtime.js";
import { Store } from "../../src/server/store.js";

export class MockSession implements HarnessSession {
  private listener: ((event: HarnessEvent) => void) | undefined;
  readonly turns: HarnessTurnInput[] = [];
  closed = false;
  interrupted = false;
  providerSessionId: string;
  beforeClose?: () => Promise<void>;
  onStartTurn?: (input: HarnessTurnInput, session: MockSession) => Promise<void> | void;
  onInterrupt?: (turnId?: string) => Promise<void> | void;

  constructor(
    readonly id: string,
    readonly spec: HarnessSessionSpec,
    providerSessionId?: string,
  ) {
    this.providerSessionId = providerSessionId ?? spec.resumeSessionId ?? `prov-${id}`;
  }

  events(listener: (event: HarnessEvent) => void) {
    this.listener = listener;
    listener({ type: "session.ready", providerSessionId: this.providerSessionId });
    return () => {
      this.listener = undefined;
    };
  }

  emit(event: HarnessEvent) {
    this.listener?.(event);
  }

  async startTurn(input: HarnessTurnInput) {
    this.turns.push(input);
    this.emit({ type: "turn.started", turnId: input.turnId });
    await this.onStartTurn?.(input, this);
  }

  async steer(input: HarnessTurnInput) {
    this.turns.push(input);
  }

  async answerQuestion() {}

  async interrupt(turnId?: string) {
    this.interrupted = true;
    await this.onInterrupt?.(turnId);
  }

  async close() {
    await this.beforeClose?.();
    this.closed = true;
  }
}

export class MockDriver implements HarnessDriver {
  readonly displayName: string;
  readonly capabilities = {
    nativeSteering: true,
    resumable: true,
    supportsMcp: true,
    supportsImages: true,
    supportsReasoning: true,
    supportsSpeed: true,
  };
  readonly opened: MockSession[] = [];
  onOpen?: (spec: HarnessSessionSpec) => Promise<MockSession> | MockSession;

  constructor(
    readonly id: "codex" | "claude-code" = "codex",
    private readonly withModels = false,
  ) {
    this.displayName = id;
  }

  async probe() {
    return { available: true };
  }

  async listModels() {
    if (!this.withModels) return [];
    return [
      {
        id: this.id === "codex" ? "openai" : "anthropic",
        name: this.displayName,
        authenticated: true,
        models: [
          {
            id: this.id === "codex" ? "gpt-5.4" : "claude-sonnet-4-6",
            name: this.id === "codex" ? "GPT-5.4" : "Claude Sonnet 4.6",
            available: true,
          },
        ],
      },
    ];
  }

  async openSession(spec: HarnessSessionSpec) {
    const session = this.onOpen ? await this.onOpen(spec) : new MockSession(spec.sessionKey, spec);
    this.opened.push(session);
    return session;
  }
}

export interface MockHarnessEnvOptions {
  tempPrefix?: string;
  withModels?: boolean;
  seedUsers?: Array<{ id: string; name: string; email: string }>;
  seedFallbackCredential?: boolean;
  backgroundMaintenance?: boolean;
  idleSessionTtlMs?: number;
  now?: () => number;
  store?: Store;
  workspaceRoot?: string;
  fallback?: { harness: "claude-code"; model: string; provider: string; credentialId?: string };
  fallbackCooldownMs?: number;
  defaultMcpServers?: (bot: { id: string }) => HarnessMcpServerSpec[];
  sharedOsUser?: string;
  memberOsUsers?: Record<string, string>;
  grantAcl?: (path: string, user: string, permissions: string) => Promise<void>;
  onTurnUsage?: (entry: {
    botId: string;
    runId?: string | null;
    model?: string | null;
    inputTokens: number;
    outputTokens: number;
    contextTokens?: number | null;
    contextWindow?: number | null;
  }) => void;
}

export function createMockHarnessEnv(
  cleanups: (() => Promise<void> | void)[],
  options: MockHarnessEnvOptions = {},
) {
  const dir =
    options.workspaceRoot ?? mkdtempSync(join(tmpdir(), options.tempPrefix ?? "wildbots-harness-"));
  const store = options.store ?? new Store(":memory:");
  const files = fileSigner(store.files.fileKeys());
  const codex = new MockDriver("codex", options.withModels);
  const claude = new MockDriver("claude-code", options.withModels);
  const runtime = createHarnessRuntime({
    store,
    drivers: { codex, "claude-code": claude },
    workspaceRoot: dir,
    files,
    backgroundMaintenance: options.backgroundMaintenance ?? false,
    idleSessionTtlMs: options.idleSessionTtlMs ?? 60_000,
    ...(options.now !== undefined ? { now: options.now } : {}),
    ...(options.fallback !== undefined ? { fallback: options.fallback } : {}),
    ...(options.fallbackCooldownMs !== undefined
      ? { fallbackCooldownMs: options.fallbackCooldownMs }
      : {}),
    ...(options.defaultMcpServers !== undefined
      ? { defaultMcpServers: options.defaultMcpServers }
      : {}),
    ...(options.sharedOsUser !== undefined ? { sharedOsUser: options.sharedOsUser } : {}),
    ...(options.memberOsUsers !== undefined ? { memberOsUsers: options.memberOsUsers } : {}),
    ...(options.grantAcl !== undefined ? { grantAcl: options.grantAcl } : {}),
    ...(options.onTurnUsage !== undefined ? { onTurnUsage: options.onTurnUsage } : {}),
  });

  if (!options.store) {
    const users = options.seedUsers ?? [{ id: "nic", name: "Nic", email: "nic@example.net" }];
    for (const user of users) store.accounts.user(user);
    const primaryOwner = users[0]!.id;
    store.managedBots.upsertCredential({
      id: "codex-cred",
      label: "Codex Subscription",
      vendor: "openai",
      kind: "subscription",
      source: "cli_login",
      ownerId: primaryOwner,
      allowedHarnesses: ["codex"],
    });
    if (options.seedFallbackCredential) {
      store.managedBots.upsertCredential({
        id: "claude-fallback-cred",
        label: "Claude Household Key",
        vendor: "anthropic",
        kind: "api_key",
        source: "stored_key",
        allowedHarnesses: ["claude-code"],
      });
      store.secrets.setSecret(
        { kind: "household", id: "" },
        "provider_key:claude-fallback-cred",
        "sk-ant-test-fallback-key",
        primaryOwner,
      );
    }
  }

  cleanups.push(async () => {
    await runtime.close().catch(() => {});
    if (!options.store) {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  return { dir, store, files, codex, claude, runtime };
}
