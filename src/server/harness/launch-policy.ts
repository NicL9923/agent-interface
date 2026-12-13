import { Conflict, InvalidInput } from "../../shared/errors.js";
import type {
  CredentialRecord,
  ManagedBotRecord,
  NativeHarnessKind,
} from "../../shared/harness.js";
import type { FileRef } from "../../shared/types.js";
import type { HarnessFallbackConfig } from "../config.js";
import { assertCredentialPolicy } from "../credential-policy.js";
import {
  resolveCredentialEnv as resolveSharedCredentialEnv,
  type CredentialEnv,
} from "../credential-env.js";
import { VENDOR_KEY_ENVIRONMENT } from "../provider-methods.js";
import type { Store } from "../store.js";
import {
  isQuotaOrRateLimitMessage,
  normalizeHarnessId,
  sanitizeUsage,
  type HarnessDriver,
  type HarnessDriverId,
  type HarnessEvent,
  type HarnessMcpServerSpec,
  type HarnessSession,
  type HarnessSessionSpec,
} from "./driver.js";
import { otherHarnessUser } from "./process-spawn.js";

export const DEFAULT_FALLBACK_COOLDOWN_MS = 5 * 60_000;

export interface LaunchTarget {
  driver: HarnessDriver;
  model: string;
  provider: string | undefined;
  env: Record<string, string> | undefined;
  /** Ambient names the credential strips from the harness process. */
  unset?: string[];
  osUser: string | undefined;
  credentialRevision?: string;
  isFallback: boolean;
}

export interface TurnUsageAccumulator {
  reported: boolean;
  inputTokens: number;
  outputTokens: number;
  contextTokens?: number;
  contextWindow?: number;
}

export function createTurnUsage(): TurnUsageAccumulator {
  return { reported: false, inputTokens: 0, outputTokens: 0 };
}

export function applyUsageEvent(
  usage: TurnUsageAccumulator,
  event: Extract<HarnessEvent, { type: "usage.reported" }>,
) {
  const sanitized = sanitizeUsage(event);
  const isDelta = event.mode === "delta";
  if (sanitized.inputTokens !== undefined) {
    usage.inputTokens = isDelta ? usage.inputTokens + sanitized.inputTokens : sanitized.inputTokens;
    usage.reported = true;
  }
  if (sanitized.outputTokens !== undefined) {
    usage.outputTokens = isDelta
      ? usage.outputTokens + sanitized.outputTokens
      : sanitized.outputTokens;
    usage.reported = true;
  }
  if (sanitized.contextTokens !== undefined) {
    usage.contextTokens = sanitized.contextTokens;
    usage.reported = true;
  }
  if (sanitized.contextWindow !== undefined) {
    usage.contextWindow = sanitized.contextWindow;
    usage.reported = true;
  }
}

export function errorText(error: unknown): string | undefined {
  if (error instanceof Error) return error.message;
  return typeof error === "string" ? error : undefined;
}

export interface SessionSpecInput {
  bot: ManagedBotRecord;
  target: LaunchTarget;
  cwd: string;
  systemPrompt: string;
  mcpServers?: HarnessMcpServerSpec[];
  sessionKey?: string;
  resumeSessionId?: string;
  fullPermissions?: boolean;
}

/** Per-attempt state shared with MCP, which can run ahead of driver tool events. */
export interface CollectedTurn {
  botId: string;
  files: FileRef[];
  toolDispatched?: boolean;
}

class NonReplayableTurnError extends Error {}

export interface CollectSessionTurnInput {
  session: HarnessSession;
  turnId: string;
  promptText: string;
  signal: AbortSignal;
  subscribe: (listener: (event: HarnessEvent) => void) => () => void;
  onUsage: (usage: TurnUsageAccumulator) => void;
  onFailure?: () => void;
  onAbort?: () => void;
  redactText?: (text: string) => string;
  botId: string;
  registry: Map<string, CollectedTurn>;
}

/**
 * Executes one non-interactive turn on an already-opened harness session, collecting text,
 * turn-scoped token usage, and one-shot/group artifacts while handling aborts, errors, and
 * `turn.completed` with `stopReason === "error"`.
 */
export async function collectSessionTurn({
  session,
  turnId,
  promptText,
  signal,
  subscribe,
  onUsage,
  onFailure,
  onAbort,
  redactText = (value) => value,
  botId,
  registry,
}: CollectSessionTurnInput): Promise<{ text: string; files: FileRef[] }> {
  signal.throwIfAborted();
  let text = "";
  let finished = false;
  let failure: string | undefined;
  const turn: CollectedTurn = { botId, files: [] };
  let interrupted = false;
  const usage = createTurnUsage();
  let usageFlushed = false;
  const flushUsage = () => {
    if (usageFlushed) return;
    usageFlushed = true;
    onUsage(usage);
  };
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  const finishTurn = () => {
    if (finished) return;
    finished = true;
    // Some drivers still hold startTurn open after the terminal event.
    registry.delete(session.id);
    resolveDone();
  };
  const handleAbort = () => {
    onAbort?.();
    finishTurn();
    void session.interrupt(turnId).catch(() => undefined);
  };
  signal.addEventListener("abort", handleAbort, { once: true });
  const unsubscribe = subscribe((event) => {
    if (finished || ("turnId" in event && event.turnId !== turnId)) return;
    if (event.type === "tool.started" || event.type === "tool.completed") {
      turn.toolDispatched = true;
    } else if (event.type === "text.delta") {
      text += event.delta;
    } else if (event.type === "usage.reported") {
      applyUsageEvent(usage, event);
    } else if (event.type === "turn.completed") {
      if (event.stopReason === "interrupted") {
        interrupted = true;
        failure = "The harness interrupted the reply.";
        onFailure?.();
      } else if (event.stopReason === "error") {
        failure = "The harness reported a turn failure.";
        onFailure?.();
      } else if (event.text !== undefined) {
        text = event.text;
      }
      finishTurn();
    } else if (event.type === "turn.failed") {
      failure = event.message || "The harness reported a turn failure.";
      onFailure?.();
      finishTurn();
    } else if (event.type === "session.closed") {
      failure = event.reason || "Session closed unexpectedly.";
      finishTurn();
    }
  });
  try {
    if (!finished) {
      registry.set(session.id, turn);
      await session.startTurn({ turnId, text: promptText });
    }
    await done;
    signal.throwIfAborted();
    if (failure) throw new Error(failure);
  } catch (error) {
    if (!signal.aborted && (interrupted || turn.toolDispatched || turn.files.length)) {
      throw new NonReplayableTurnError(errorText(error) ?? "The harness turn failed.", {
        cause: error,
      });
    }
    throw error;
  } finally {
    finishTurn();
    unsubscribe();
    signal.removeEventListener("abort", handleAbort);
    flushUsage();
  }
  return {
    text: redactText(text.trim()),
    files: turn.files,
  };
}

export interface LaunchPolicyOptions {
  store: Store;
  drivers: Partial<Record<HarnessDriverId, HarnessDriver>>;
  authRoot: string;
  sharedOsUser?: string;
  fallback?: HarnessFallbackConfig;
  fallbackCooldownMs?: number;
  clock?: () => number;
  extraEnvForBot: (botId: string) => Record<string, string>;
  hostEnv?: NodeJS.ProcessEnv;
}

export function createLaunchPolicy({
  store,
  drivers,
  authRoot,
  sharedOsUser,
  fallback,
  fallbackCooldownMs = DEFAULT_FALLBACK_COOLDOWN_MS,
  clock = Date.now,
  extraEnvForBot,
  hostEnv = process.env,
}: LaunchPolicyOptions) {
  const credentialRevisions = new Map<string, number>();
  const primaryCooldownUntil = new Map<string, number>();

  const driverFor = (bot: Pick<ManagedBotRecord, "harness">): HarnessDriver | undefined => {
    const id = normalizeHarnessId(bot.harness);
    return id ? drivers[id] : undefined;
  };

  const requireDriver = (bot: ManagedBotRecord): HarnessDriver => {
    const driver = driverFor(bot);
    if (!driver) throw new Conflict("This assistant's harness is unavailable.", "not_configured");
    return driver;
  };

  function effectiveOsUserFor(
    bot: Pick<ManagedBotRecord, "ownerOsUser" | "shared">,
  ): string | undefined {
    if (!bot.shared && sharedOsUser) {
      if (!bot.ownerOsUser || bot.ownerOsUser === sharedOsUser) {
        throw new Conflict(
          "Personal assistants require a dedicated owner Unix account while Unix user isolation is enabled.",
        );
      }
      return bot.ownerOsUser;
    }
    return bot.ownerOsUser || (bot.shared && sharedOsUser ? sharedOsUser : undefined);
  }

  function credentialFor(bot: ManagedBotRecord): CredentialRecord {
    const credential = bot.credentialId && store.managedBots.getCredential(bot.credentialId);
    if (!credential) throw new InvalidInput("Choose a credential for this native harness.");
    assertCredentialPolicy(bot, credential, { kind: "configure" });
    // A legacy subscription names a Unix account's own CLI login. Provider accounts record their
    // source and run as the server user, against an isolated auth home or the host login.
    const effectiveUser = effectiveOsUserFor(bot);
    if (credential.kind === "subscription" && credential.source === undefined && !effectiveUser)
      throw new InvalidInput("Set the Unix account that owns this subscription login.");
    if (effectiveUser) otherHarnessUser(effectiveUser);
    return credential;
  }

  function resolveCredentialEnv(
    credential: CredentialRecord,
    harness: NativeHarnessKind = credential.allowedHarnesses[0],
  ): CredentialEnv {
    return resolveSharedCredentialEnv(credential, harness, {
      authRoot,
      secrets: store.secrets,
    });
  }

  function bumpCredentialRevision(credentialId: string): number {
    const next = (credentialRevisions.get(credentialId) ?? 0) + 1;
    credentialRevisions.set(credentialId, next);
    return next;
  }

  function credentialRevisionFor(credential: CredentialRecord | undefined): string | undefined {
    return credential
      ? `${credential.id}:${credentialRevisions.get(credential.id) ?? 0}`
      : undefined;
  }

  /**
   * The credential a new or changed assistant uses: a usable preferred one, else the owner's own
   * subscription, then a household subscription for shared assistants, then the owner's personal
   * key for personal assistants, then a household key. A tier with several candidates picks the
   * last one seen healthy, then the oldest.
   */
  function pickCredential(
    target: { harness: NativeHarnessKind; ownerId: string; shared: boolean },
    preferredId?: string | null,
  ): CredentialRecord | undefined {
    const all = store.managedBots
      .listCredentials()
      .filter((credential) => credential.allowedHarnesses.includes(target.harness));
    const usable = (credential: CredentialRecord) => {
      try {
        assertCredentialPolicy(
          {
            harness: target.harness,
            ownerId: target.ownerId,
            ownerOsUser: credential.osUser ?? "",
            shared: target.shared,
          },
          credential,
          { kind: "configure" },
        );
        return true;
      } catch {
        return false;
      }
    };
    if (preferredId) {
      const preferred = all.find((credential) => credential.id === preferredId);
      if (preferred && usable(preferred)) return preferred;
    }
    const owned = (credential: CredentialRecord) =>
      Boolean(target.ownerId) && credential.ownerId === target.ownerId;
    const tiers: ((credential: CredentialRecord) => boolean)[] = [
      (credential) => credential.kind === "subscription" && owned(credential),
      // Legacy household/host subscriptions stay preferred for shared bots (#482) without
      // silently binding a shared bot to another member's personal isolated CLI sign-in.
      (credential) =>
        target.shared &&
        credential.kind === "subscription" &&
        (credential.ownerId === undefined || credential.source === undefined),
      (credential) => !target.shared && credential.kind === "api_key" && owned(credential),
      (credential) => credential.kind === "api_key" && credential.ownerId === undefined,
    ];
    for (const tier of tiers) {
      const candidates = all.filter((credential) => tier(credential) && usable(credential));
      if (!candidates.length) continue;
      return candidates.find((credential) => credential.lastState === "connected") ?? candidates[0];
    }
    return undefined;
  }

  const primaryCooldownKey = (bot: ManagedBotRecord) =>
    `${bot.id}\0${bot.harness}\0${bot.credentialId ?? ""}\0${bot.model}`;

  function isPrimaryInCooldown(bot: ManagedBotRecord): boolean {
    if (fallbackCooldownMs <= 0) return false;
    const key = primaryCooldownKey(bot);
    const until = primaryCooldownUntil.get(key);
    if (until === undefined) return false;
    if (clock() >= until) {
      primaryCooldownUntil.delete(key);
      return false;
    }
    return true;
  }

  function notePrimaryFailure(bot: ManagedBotRecord, message: string | undefined) {
    if (fallbackCooldownMs <= 0 || !isQuotaOrRateLimitMessage(message)) return;
    primaryCooldownUntil.set(primaryCooldownKey(bot), clock() + fallbackCooldownMs);
  }

  function clearPrimaryCooldown(bot: ManagedBotRecord) {
    primaryCooldownUntil.delete(primaryCooldownKey(bot));
  }

  function resolvePrimary(
    bot: ManagedBotRecord,
    overrides?: { model?: string | null; provider?: string | null; driver?: HarnessDriver },
  ): LaunchTarget {
    const driver = overrides?.driver ?? requireDriver(bot);
    const credential = credentialFor(bot);
    const { env, unset } = resolveCredentialEnv(credential, bot.harness);
    return {
      driver,
      model: overrides?.model ?? bot.model,
      provider: overrides?.provider ?? (bot.provider || undefined),
      env,
      unset,
      osUser: effectiveOsUserFor(bot),
      credentialRevision: credentialRevisionFor(credential),
      isFallback: false,
    };
  }

  function resolveFallback(bot: ManagedBotRecord): LaunchTarget | undefined {
    if (!fallback) return undefined;
    if (bot.harness === fallback.harness && bot.model === fallback.model) return undefined;
    const driver = drivers[fallback.harness];
    if (!driver) return undefined;
    let requiredOsUser: string | undefined;
    try {
      requiredOsUser = effectiveOsUserFor(bot);
    } catch {
      return undefined;
    }
    const all = store.managedBots.listCredentials();
    const usableFallback = (entry: CredentialRecord) => {
      if (!entry.allowedHarnesses.includes(fallback.harness)) return false;
      // Fallback must never silently bill a member's personal API key.
      if (entry.kind === "api_key" && entry.ownerId !== undefined) return false;
      try {
        assertCredentialPolicy(
          {
            harness: fallback.harness,
            ownerId: bot.ownerId,
            ownerOsUser: entry.osUser ?? bot.ownerOsUser,
            shared: bot.shared,
          },
          entry,
          { kind: "configure" },
        );
        return true;
      } catch {
        return false;
      }
    };
    const explicit = fallback.credentialId
      ? store.managedBots.getCredential(fallback.credentialId)
      : undefined;
    const credential = fallback.credentialId
      ? explicit && usableFallback(explicit)
        ? explicit
        : undefined
      : (all.find(
          (entry) =>
            entry.kind === "api_key" && entry.vendor === fallback.provider && usableFallback(entry),
        ) ?? all.find((entry) => entry.kind === "api_key" && usableFallback(entry)));
    let env: Record<string, string> | undefined;
    let unset: string[] = [];
    if (credential) {
      if (!credential.allowedHarnesses.includes(fallback.harness)) return undefined;
      if (
        credential.kind === "subscription" &&
        requiredOsUser &&
        credential.osUser &&
        credential.osUser !== requiredOsUser
      ) {
        return undefined;
      }
      try {
        ({ env, unset } = resolveCredentialEnv(credential, fallback.harness));
      } catch {
        return undefined;
      }
    } else {
      const envKey = VENDOR_KEY_ENVIRONMENT[fallback.provider as CredentialRecord["vendor"]];
      const secret = envKey && Object.hasOwn(hostEnv, envKey) ? hostEnv[envKey] : undefined;
      if (!envKey || !secret) return undefined;
      env = { [envKey]: secret };
    }
    return {
      driver,
      model: fallback.model,
      provider: fallback.provider,
      env,
      unset,
      // Always preserve the bot's Unix isolation account across fallback launches!
      osUser:
        requiredOsUser ?? (credential?.kind === "subscription" ? credential.osUser : undefined),
      credentialRevision: credentialRevisionFor(credential),
      isFallback: true,
    };
  }

  /**
   * Resolves the launch target for an interactive turn: honors an explicit override, routes
   * straight to fallback during primary cooldown, or builds the primary target.
   */
  function resolveInteractiveTarget(bot: ManagedBotRecord, override?: LaunchTarget): LaunchTarget {
    if (override) return override;
    if (isPrimaryInCooldown(bot)) {
      const cooledFallback = resolveFallback(bot);
      if (cooledFallback) return cooledFallback;
    }
    return resolvePrimary(bot);
  }

  /**
   * Records a primary failure (starting cooldown on quota/rate-limit errors) and returns the
   * fallback target when one is eligible and not yet attempted.
   */
  function fallbackAfterFailure(
    bot: ManagedBotRecord,
    message: string | undefined,
    fallbackAttempted: boolean,
  ): LaunchTarget | undefined {
    if (fallbackAttempted) return undefined;
    notePrimaryFailure(bot, message);
    return resolveFallback(bot);
  }

  /**
   * Unified cooldown + primary + fallback runner for non-interactive prompts (one-shot prompts,
   * routines, maintenance, and pooled group turns).
   */
  async function runWithFallback<T>(input: {
    bot: ManagedBotRecord;
    signal: AbortSignal;
    modelOverride?: string | null;
    providerOverride?: string | null;
    run: (target: LaunchTarget) => Promise<T>;
    runOnFailureFallback?: (target: LaunchTarget) => Promise<T>;
  }): Promise<T> {
    const { bot, signal, modelOverride, providerOverride, run, runOnFailureFallback } = input;
    const useCooldown = !modelOverride && !providerOverride;
    if (useCooldown && isPrimaryInCooldown(bot)) {
      const cooledFallback = resolveFallback(bot);
      if (cooledFallback) return run(cooledFallback);
    }
    try {
      const primary = resolvePrimary(bot, {
        model: modelOverride,
        provider: providerOverride,
      });
      const result = await run(primary);
      if (useCooldown) clearPrimaryCooldown(bot);
      return result;
    } catch (error) {
      if (signal.aborted) throw error;
      if (useCooldown) notePrimaryFailure(bot, errorText(error));
      if (error instanceof NonReplayableTurnError) throw error;
      const fallbackTarget = resolveFallback(bot);
      if (!fallbackTarget) throw error;
      return (runOnFailureFallback ?? run)(fallbackTarget);
    }
  }

  /**
   * Integration keys join the credential's env, but never replace a credential-owned variable or
   * re-add one the credential strips, so an integration's OPENAI_API_KEY cannot flip a
   * subscription session onto API billing.
   */
  function mergedEnvFor(
    bot: ManagedBotRecord,
    baseEnv: Record<string, string> | undefined,
    unset: readonly string[] = [],
  ): Record<string, string> | undefined {
    const extra = extraEnvForBot(bot.id);
    const blocked = new Set([...unset, ...Object.keys(baseEnv ?? {})]);
    const allowed = Object.entries(extra).filter(([key]) => !blocked.has(key));
    if (!allowed.length) return baseEnv;
    return { ...Object.fromEntries(allowed), ...baseEnv };
  }

  function buildSessionSpec(input: SessionSpecInput & { sessionKey: string }): HarnessSessionSpec;
  function buildSessionSpec(
    input: SessionSpecInput & { sessionKey?: undefined },
  ): Omit<HarnessSessionSpec, "sessionKey">;
  function buildSessionSpec({
    bot,
    target,
    cwd,
    systemPrompt,
    mcpServers,
    sessionKey,
    resumeSessionId,
    fullPermissions = true,
  }: SessionSpecInput): HarnessSessionSpec | Omit<HarnessSessionSpec, "sessionKey"> {
    const caps = target.driver.capabilities;
    const base: Omit<HarnessSessionSpec, "sessionKey"> = {
      botId: bot.id,
      ...(resumeSessionId !== undefined ? { resumeSessionId } : {}),
      cwd,
      osUser: target.osUser,
      model: target.model,
      provider: target.provider || undefined,
      reasoning: caps.supportsReasoning ? bot.reasoning : undefined,
      speed: caps.supportsSpeed ? bot.speed : undefined,
      systemPrompt,
      env: mergedEnvFor(bot, target.env, target.unset),
      unsetEnv: target.unset,
      mcpServers: caps.supportsMcp ? mcpServers : undefined,
      fullPermissions,
    };
    return sessionKey !== undefined ? { ...base, sessionKey } : base;
  }

  return {
    driverFor,
    requireDriver,
    effectiveOsUserFor,
    credentialFor,
    resolveCredentialEnv,
    bumpCredentialRevision,
    credentialRevisionFor,
    pickCredential,
    isPrimaryInCooldown,
    notePrimaryFailure,
    clearPrimaryCooldown,
    resolvePrimary,
    resolveFallback,
    resolveInteractiveTarget,
    fallbackAfterFailure,
    runWithFallback,
    mergedEnvFor,
    buildSessionSpec,
  };
}

export type HarnessLaunchPolicy = ReturnType<typeof createLaunchPolicy>;
