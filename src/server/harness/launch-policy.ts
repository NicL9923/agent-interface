import { assistantAccount } from "../../../.agents/tools/assistant-account.ts";
import { Conflict, InvalidInput } from "../../shared/errors.js";
import {
  credentialSourceOf,
  type CredentialRecord,
  type ManagedBotRecord,
  type NativeHarnessKind,
} from "../../shared/harness.js";
import type { FileRef, MessageOrigin } from "../../shared/types.js";
import type { HarnessFallbackConfig } from "../config.js";
import { assertCredentialPolicy } from "../credential-policy.js";
import {
  loginAccountOf,
  loginAccounts,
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
  type UsageCost,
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
  unset?: string[] | undefined;
  osUser: string | undefined;
  credentialRevision?: string | undefined;
  /** The saved account this launch signs in with. */
  credentialId?: string | undefined;
  isFallback: boolean;
}

export interface TurnUsageAccumulator {
  reported: boolean;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  contextTokens?: number;
  contextWindow?: number;
  cost?: UsageCost;
}

export function createTurnUsage(): TurnUsageAccumulator {
  return { reported: false, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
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
  if (sanitized.cachedInputTokens !== undefined) {
    usage.cachedInputTokens = isDelta
      ? usage.cachedInputTokens + sanitized.cachedInputTokens
      : sanitized.cachedInputTokens;
    usage.reported = true;
  }
  const { cost } = event;
  if (cost && Number.isFinite(cost.usd) && cost.usd >= 0) {
    // A running total replaces itself. Separate costs add up across a turn's reports.
    const earlier = isDelta && !cost.runningSession ? (usage.cost?.usd ?? 0) : 0;
    usage.cost = { ...cost, usd: cost.usd + earlier };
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
  /** A call that only reads its prompt. It never gets permissions or MCP servers. */
  noTools?: boolean;
}

/** Per-attempt state shared with MCP, which can run ahead of driver tool events. */
export interface CollectedTurn {
  botId: string;
  files: FileRef[];
  toolDispatched?: boolean | undefined;
  /** The household member whose message a group turn is answering. */
  requester?: string | undefined;
  /** Whose private words the turn holds, as for a hand-off's turn. */
  handoffOrigin?: MessageOrigin | undefined;
}

/** The provider could not resume the session, and nothing ran: a fresh session can try again. */
export class ResumeFailedError extends Error {
  override readonly name = "ResumeFailedError";
}

/** Runs a turn once more on a fresh session when the provider could not resume the old one. */
export async function retryingLostSession<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (!(error instanceof ResumeFailedError)) throw error;
    return run();
  }
}

class NonReplayableTurnError extends Error {}

/** The answer to any question a harness asks in a turn that has no person watching. */
export const UNATTENDED_ANSWER =
  "No person is present in this run, so nobody can answer. Do not take any step that cannot be " +
  "undone. Finish what you safely can, then say plainly what you need from a person.";

export interface TurnInput {
  turnId: string;
  text: string;
  signal: AbortSignal;
}

export interface TurnPolicy {
  botId: string;
  registry: Map<string, CollectedTurn>;
  onUsage: (usage: TurnUsageAccumulator) => void;
  redactText?: ((text: string) => string) | undefined;
  requester?: string | undefined;
  handoffOrigin?: MessageOrigin | undefined;
  /** Hears every event of this turn, for a caller that watches whether it is still working. */
  observe?: ((event: HarnessEvent) => void) | undefined;
  /** Where events come from, when the session's listener is already taken (a pooled session). */
  subscribe?: ((listener: (event: HarnessEvent) => void) => () => void) | undefined;
  /** Take the reply as it stands instead of waiting for what background work adds to it. */
  yieldToBackground?: boolean | undefined;
}

/**
 * Runs one turn that nobody is watching (one-shot, routine or group) on an open session: collects
 * the reply, usage and files, and answers questions. Throws when the turn fails or is aborted, and
 * the caller then has to discard the session. Direct chats have their own event loop.
 */
export async function runTurn(
  session: HarnessSession,
  { turnId, text: promptText, signal }: TurnInput,
  {
    botId,
    registry,
    requester,
    handoffOrigin,
    onUsage,
    redactText = (value) => value,
    observe,
    subscribe = (listener) => session.events(listener),
    yieldToBackground = false,
  }: TurnPolicy,
): Promise<{ text: string; files: FileRef[] }> {
  signal.throwIfAborted();
  let text = "";
  let finished = false;
  let failure: string | undefined;
  const turn: CollectedTurn = { botId, files: [], requester, handoffOrigin };
  let interrupted = false;
  let resumeFailed = false;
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
    finishTurn();
    void session.interrupt(turnId).catch(() => undefined);
  };
  signal.addEventListener("abort", handleAbort, { once: true });
  const fail = (reason: string) => {
    failure = reason;
    finishTurn();
  };
  const unsubscribe = subscribe((event) => {
    if (finished || ("turnId" in event && event.turnId !== turnId)) return;
    observe?.(event);
    switch (event.type) {
      case "text.delta":
        text += event.delta;
        return;
      case "tool.started":
      case "tool.completed":
        // What follows a tool call is a new paragraph, not the end of the last sentence.
        if (text.trim() && !/\n\s*$/.test(text)) text += "\n\n";
        turn.toolDispatched = true;
        return;
      case "question.asked": {
        const answers = Object.fromEntries(
          event.questions.map(({ id }) => [id, UNATTENDED_ANSWER]),
        );
        void session.answerQuestion(event.requestId, answers).catch(() => {
          if (finished) return;
          fail("The harness asked a question that could not be answered.");
          void session.interrupt(turnId).catch(() => undefined);
        });
        return;
      }
      case "usage.reported":
        applyUsageEvent(usage, event);
        return;
      case "turn.waiting":
        if (yieldToBackground) session.yieldTurn?.(turnId);
        return;
      case "turn.completed":
        if (event.stopReason === "interrupted") {
          interrupted = true;
          fail("The harness interrupted the reply.");
        } else if (event.stopReason === "error") {
          fail("The harness reported a turn failure.");
        } else {
          if (event.text !== undefined) text = event.text;
          finishTurn();
        }
        return;
      case "turn.failed":
        resumeFailed = event.resumeFailed === true;
        fail(event.message || "The harness reported a turn failure.");
        return;
      case "session.closed":
        failure = event.reason || "Session closed unexpectedly.";
        finishTurn();
        return;
      // Nothing to collect: reasoning is never posted, and both lifecycle events are the runtime's own.
      case "reasoning.delta":
      case "question.dropped":
      case "activity":
      case "turn.started":
      case "context.compacted":
      case "session.ready":
        return;
      default:
        event satisfies never;
    }
  });
  try {
    if (!finished) {
      registry.set(session.id, turn);
      // A driver may hold startTurn open and ignore an interrupt, so only `done` settles the turn.
      // A startTurn that rejects first still fails it at once.
      const started = session.startTurn({ turnId, text: promptText });
      await Promise.race([done, started.then(() => done)]);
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
    if (!signal.aborted && resumeFailed) {
      throw new ResumeFailedError(errorText(error) ?? "The harness turn failed.", { cause: error });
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
  sharedOsUser?: string | undefined;
  memberOsUsers?: Readonly<Record<string, string>> | undefined;
  fallback?: HarnessFallbackConfig | undefined;
  fallbackCooldownMs?: number | undefined;
  clock?: (() => number) | undefined;
  extraEnvForBot: (botId: string) => Record<string, string>;
  hostEnv?: NodeJS.ProcessEnv | undefined;
}

export function createLaunchPolicy({
  store,
  drivers,
  authRoot,
  sharedOsUser,
  memberOsUsers,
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

  /** The account the configuration gives a member, so no assistant record has to name it. */
  const accounts = loginAccounts({
    ...(sharedOsUser !== undefined ? { sharedOsUser } : {}),
    ...(memberOsUsers !== undefined ? { memberOsUsers } : {}),
  });

  function memberOsUser(userId: string): string | undefined {
    const member = userId ? store.accounts.getUser(userId) : undefined;
    return member ? memberOsUsers?.[member.email.toLowerCase()] : undefined;
  }

  function effectiveOsUserFor(
    bot: Pick<ManagedBotRecord, "ownerOsUser" | "shared" | "ownerId">,
  ): string | undefined {
    const account = assistantAccount(
      {
        shared: bot.shared,
        savedAccount: bot.ownerOsUser,
        ownerEmail: bot.ownerId ? store.accounts.getUser(bot.ownerId)?.email : undefined,
      },
      { sharedOsUser, memberOsUsers },
    );
    if (!account && !bot.shared && sharedOsUser) {
      throw new Conflict(
        "Personal assistants require a dedicated owner Unix account while Unix user isolation is enabled.",
      );
    }
    return account;
  }

  function credentialFor(bot: ManagedBotRecord): CredentialRecord {
    const credential = bot.credentialId && store.managedBots.getCredential(bot.credentialId);
    if (!credential) throw new InvalidInput("Choose a credential for this native harness.");
    assertCredentialPolicy(bot, credential);
    // A legacy subscription names a Unix account's own CLI login. Provider accounts record their
    // source and run as the server user, against an isolated auth home or the host login.
    const effectiveUser = effectiveOsUserFor(bot);
    if (credential.kind === "subscription" && credential.source === undefined && !effectiveUser)
      throw new InvalidInput("Set the Unix account that owns this subscription login.");
    if (effectiveUser) otherHarnessUser(effectiveUser);
    const refusal = signInRefusal(credential, effectiveUser);
    if (refusal) throw new Conflict(refusal, "not_configured");
    return credential;
  }

  /**
   * Why a CLI sign-in cannot serve an assistant running as `account`: one kept in another account,
   * or by the server, which no assistant account can reach.
   */
  function signInRefusal(
    credential: CredentialRecord,
    account: string | undefined,
  ): string | undefined {
    if (!accounts || credentialSourceOf(credential) !== "cli_login") return undefined;
    const holds = loginAccountOf(credential, store.managedBots.loginAccount(credential.id));
    if (holds === undefined)
      return "This sign-in was made before assistants had their own accounts. Sign in again in Settings.";
    if (holds === account) return undefined;
    return holds === accounts.shared
      ? "This sign-in belongs to shared assistants. Connect one for your own assistants in Settings."
      : "This sign-in belongs to one person's assistants. Connect one for these assistants in Settings.";
  }

  function resolveCredentialEnv(
    credential: CredentialRecord,
    harness: NativeHarnessKind | undefined = credential.allowedHarnesses[0],
  ): CredentialEnv {
    if (!harness) throw new InvalidInput(`Credential ${credential.id} has no allowed harness.`);
    return resolveSharedCredentialEnv(credential, harness, {
      authRoot,
      secrets: store.secrets,
      ...(accounts ? { loginAccount: (id) => store.managedBots.loginAccount(id) } : {}),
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
        );
        const account = target.shared ? sharedOsUser : memberOsUser(target.ownerId);
        return !signInRefusal(credential, account);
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
        (credential.ownerId === undefined ||
          credential.source === undefined ||
          // A sign-in made in the shared account is there for shared assistants to use.
          (accounts?.shared !== undefined &&
            store.managedBots.loginAccount(credential.id) === accounts.shared)),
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
      credentialId: credential?.id,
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
      if (signInRefusal(credential, requiredOsUser)) return undefined;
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
      credentialId: credential?.id,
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
        ...(modelOverride !== undefined ? { model: modelOverride } : {}),
        ...(providerOverride !== undefined ? { provider: providerOverride } : {}),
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
    noTools,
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
      mcpServers: caps.supportsMcp && !noTools ? mcpServers : undefined,
      fullPermissions: fullPermissions && !noTools,
      ...(noTools && { noTools }),
    };
    return sessionKey !== undefined ? { ...base, sessionKey } : base;
  }

  return {
    driverFor,
    requireDriver,
    effectiveOsUserFor,
    memberOsUser,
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
