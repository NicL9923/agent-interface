import { Conflict, InvalidInput } from "../../shared/errors.js";
import type {
  CredentialRecord,
  ManagedBotRecord,
  NativeHarnessKind,
} from "../../shared/harness.js";
import {
  type HarnessOption,
  type InferenceOptions,
  type InferenceSettings,
  type InferenceSettingsUpdate,
  type ModelInfo,
  type ModelOptionsRequest,
  type ModelProvider,
  type ModelProviderConnection,
  type ReasoningLevel,
  type ServiceTier,
  reasoningLevels,
  serviceTiers,
} from "../../shared/types.js";
import type { CredentialEnv } from "../credential-env.js";
import { formatModelSlugName } from "../../shared/model-name.js";
import { PROVIDER_METHODS } from "../provider-methods.js";
import { assertCredentialSelectableBy } from "../credential-policy.js";
import type { SharedSignInAdmin } from "../shared-sign-in.js";
import type { Store } from "../store.js";
import {
  normalizeHarnessId,
  type HarnessAuthContext,
  type HarnessDriver,
  type HarnessDriverId,
  type HarnessProbeResult,
} from "./driver.js";

export const DEFAULT_PROBE_TTL_MS = 30_000;
/** How long one harness may take to list models in the all-harness picker before it shows as loading. */
const MODEL_LIST_DEADLINE_MS = 4_000;
/** A manual refresh drops one account's cached catalog at most this often. */
const MODEL_REFRESH_THROTTLE_MS = 15_000;

const unsupported = () => new Conflict("This harness does not support that action.");

function errorText(error: unknown): string | undefined {
  if (error instanceof Error) return error.message;
  return typeof error === "string" ? error : undefined;
}

function withDeadline<T>(work: Promise<T>, ms: number, timeout: () => T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    work,
    new Promise<T>((resolve) => {
      timer = setTimeout(() => resolve(timeout()), ms);
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
}

function unavailableSection(driver: HarnessDriver, reason: string): ModelProvider {
  return {
    id: driver.id,
    name: driver.displayName,
    harness: driver.id,
    authenticated: false,
    connection: { state: "unavailable", reason },
    models: [],
  };
}

function isOtherMemberPersonal(
  credential: CredentialRecord | undefined,
  viewerId: string | undefined,
  administers: SharedSignInAdmin | undefined,
): boolean {
  return Boolean(
    credential?.ownerId && credential.ownerId !== viewerId && !administers?.(credential, viewerId),
  );
}

function connectionFor(
  harness: NativeHarnessKind,
  credential: CredentialRecord | undefined,
  authenticated: boolean,
  viewerId?: string,
  administersSharedSignIn?: SharedSignInAdmin,
): ModelProviderConnection {
  if (!credential)
    return {
      state: "needs_account",
      sources: [...PROVIDER_METHODS[harness].sources],
    };
  const redactOwner = isOtherMemberPersonal(credential, viewerId, administersSharedSignIn);
  return {
    state: authenticated ? "connected" : "signed_out",
    ...(redactOwner
      ? {}
      : {
          accountId: credential.id,
          accountLabel: credential.accountLabel ?? credential.label,
        }),
  };
}

export interface ModelCatalogOptions {
  store: Store;
  drivers: Partial<Record<HarnessDriverId, HarnessDriver>>;
  registered: readonly HarnessDriver[];
  probeTtlMs?: number | undefined;
  now: () => number;
  isClosed: () => boolean;
  assertOpen: () => void;
  requireBot: (id: string) => ManagedBotRecord;
  requireDriver: (bot: ManagedBotRecord) => HarnessDriver;
  pickCredential: (
    target: { harness: NativeHarnessKind; ownerId: string; shared: boolean },
    preferredId?: string | null,
  ) => CredentialRecord | undefined;
  resolveCredentialEnv: (
    credential: CredentialRecord,
    harness?: NativeHarnessKind,
  ) => CredentialEnv;
  rosterChanged: () => void;
  /** Opens the shared assistants' sign-in to household administrators. */
  administersSharedSignIn?: SharedSignInAdmin | undefined;
}

export function createModelCatalog({
  store,
  drivers,
  registered,
  probeTtlMs = DEFAULT_PROBE_TTL_MS,
  now: clock,
  isClosed,
  assertOpen,
  requireBot,
  requireDriver,
  pickCredential,
  resolveCredentialEnv,
  rosterChanged,
  administersSharedSignIn,
}: ModelCatalogOptions) {
  /** The last round's answers. A round restored from the store has `at: -Infinity`, so it is stale. */
  let cachedProbes: { at: number; options: HarnessOption[] } | undefined = restoredProbes();
  let pendingProbes: Promise<HarnessOption[]> | undefined;
  /** Raised when a round in flight is abandoned, so its answer cannot replace a newer one. */
  let probeGeneration = 0;

  /** What each listing taught about a model, so names and inference options answer without a spawn. */
  const knownModels = new Map<string, ModelInfo>();
  const modelKey = (harness: string, model: string) => `${harness}\0${model}`;
  const lastRefresh = new Map<string, number>();

  async function probe(driver: HarnessDriver): Promise<HarnessProbeResult> {
    try {
      return await driver.probe();
    } catch {
      return { available: false, reason: "The harness probe failed." };
    }
  }

  /**
   * The answers saved by an earlier run, so opening the app after a restart does not wait on every
   * CLI's version check. A harness with no saved answer makes the first read wait for a true one.
   */
  function restoredProbes() {
    if (probeTtlMs <= 0) return undefined;
    try {
      const saved = JSON.parse(store.managedBots.harnessProbes() ?? "[]") as HarnessOption[];
      const byId = new Map(saved.map((option) => [option.id, option]));
      const options = registered.flatMap((driver) => byId.get(driver.id) ?? []);
      return options.length === registered.length ? { at: -Infinity, options } : undefined;
    } catch {
      return undefined;
    }
  }

  function clearProbeCache() {
    probeGeneration += 1;
    cachedProbes = undefined;
    pendingProbes = undefined;
  }

  /** Asks every harness, or joins the round already asking. */
  function refreshProbes(): Promise<HarnessOption[]> {
    if (pendingProbes) return pendingProbes;
    const generation = probeGeneration;
    const current = () => generation === probeGeneration && !isClosed();
    pendingProbes = Promise.all(
      registered.map(async (driver): Promise<HarnessOption> => {
        const { available, reason } = await probe(driver);
        return { id: driver.id, available, ...(reason !== undefined ? { reason } : {}) };
      }),
    ).then((options) => {
      if (!current()) return options;
      pendingProbes = undefined;
      if (probeTtlMs > 0) {
        cachedProbes = { at: clock(), options };
        try {
          store.managedBots.saveHarnessProbes(JSON.stringify(options));
        } catch {
          // Only the next start's first read is affected.
        }
      }
      return options;
    });
    return pendingProbes;
  }

  /**
   * The last known answers at once, asking again behind the reply when they are stale. Waits only
   * when nothing is known yet, or when the caller needs an answer no older than the cache window.
   */
  function probeAll({ current = false } = {}): Promise<HarnessOption[]> {
    if (!cachedProbes) return refreshProbes();
    if (clock() - cachedProbes.at < probeTtlMs) return Promise.resolve(cachedProbes.options);
    const refreshing = refreshProbes();
    return current ? refreshing : Promise.resolve(cachedProbes.options);
  }

  /** Asks again now, for an explicit reconnect. Other readers keep the last answers meanwhile. */
  function reprobe(): Promise<HarnessOption[]> {
    probeGeneration += 1;
    pendingProbes = undefined;
    return refreshProbes();
  }

  function authContext(
    credential: CredentialRecord | undefined,
    harness: NativeHarnessKind,
  ): HarnessAuthContext | undefined {
    if (!credential) return undefined;
    const { env, unset, osUser } = resolveCredentialEnv(credential, harness);
    return { cacheKey: credential.id, env, unsetEnv: unset, ...(osUser ? { osUser } : {}) };
  }

  /** One harness's catalog for one account, tagged with the harness and connection state. */
  async function catalogFor(
    driver: HarnessDriver,
    credential: CredentialRecord | undefined,
    refresh = false,
    viewerId?: string,
  ): Promise<ModelProvider[]> {
    const harness: NativeHarnessKind = driver.id;
    let ctx: HarnessAuthContext | undefined;
    try {
      ctx = authContext(credential, harness);
    } catch (error) {
      const redactOwner = isOtherMemberPersonal(credential, viewerId, administersSharedSignIn);
      return [
        {
          id: driver.id,
          name: driver.displayName,
          harness,
          authenticated: false,
          connection: {
            state: "unavailable",
            ...(redactOwner || !credential
              ? {}
              : {
                  accountId: credential.id,
                  accountLabel: credential.accountLabel ?? credential.label,
                }),
            reason: errorText(error) ?? "This account is unavailable.",
          },
          models: [],
        },
      ];
    }
    const key = ctx?.cacheKey ?? "";
    if (refresh && driver.invalidateModels) {
      const at = lastRefresh.get(`${harness}\0${key}`);
      if (at === undefined || clock() - at >= MODEL_REFRESH_THROTTLE_MS) {
        lastRefresh.set(`${harness}\0${key}`, clock());
        driver.invalidateModels(ctx?.cacheKey);
      }
    }
    const providers = await driver.listModels(ctx);
    return providers.map((provider) => {
      for (const model of provider.models) knownModels.set(modelKey(harness, model.id), model);
      // Without an account the host default login answered, so its models are a preview only.
      const preview = !credential;
      return {
        ...provider,
        harness,
        authenticated: preview ? false : provider.authenticated,
        connection: connectionFor(
          harness,
          credential,
          provider.authenticated,
          viewerId,
          administersSharedSignIn,
        ),
        models: preview
          ? provider.models.map((model) => ({ ...model, available: false }))
          : provider.models,
      };
    });
  }

  /** Every registered harness for one person or assistant, each bounded so one slow CLI cannot stall the menu. */
  async function allCatalogs(
    target: { ownerId: string; shared: boolean },
    refresh: boolean,
    current?: Pick<ManagedBotRecord, "harness" | "credentialId">,
    viewerId?: string,
  ): Promise<ModelProvider[]> {
    // A picker the person just opened is worth a true answer, unlike app open.
    const probes = new Map(
      (await probeAll({ current: true })).map((option) => [option.id, option]),
    );
    const sections = await Promise.allSettled(
      registered.map(async (driver) => {
        const probed = probes.get(driver.id);
        if (probed && !probed.available)
          return [
            unavailableSection(driver, probed.reason ?? `${driver.displayName} is unavailable.`),
          ];
        // The assistant's own harness shows the account it runs on, not whichever would be picked.
        const credential = pickCredential(
          { harness: driver.id, ...target },
          current?.harness === driver.id ? current.credentialId : undefined,
        );
        return withDeadline(
          catalogFor(driver, credential, refresh, viewerId).catch((error: unknown) => [
            unavailableSection(
              driver,
              errorText(error) ?? `${driver.displayName} did not list its models.`,
            ),
          ]),
          MODEL_LIST_DEADLINE_MS,
          () => [
            {
              ...unavailableSection(
                driver,
                `${driver.displayName} is still loading its models. Try again in a moment.`,
              ),
              connection: {
                ...connectionFor(driver.id, credential, false, viewerId, administersSharedSignIn),
                state: "unavailable" as const,
                reason: `${driver.displayName} is still loading its models. Try again in a moment.`,
              },
            },
          ],
        );
      }),
    );
    return sections.flatMap((section) => (section.status === "fulfilled" ? section.value : []));
  }

  /** Options for one harness and model: the catalog's metadata, else the driver's capabilities. */
  function inferenceOptionsFor(bot: Pick<ManagedBotRecord, "harness" | "model">): InferenceOptions {
    const driver = drivers[bot.harness];
    const info = knownModels.get(modelKey(bot.harness, bot.model));
    const reasoning: ReasoningLevel[] =
      info?.reasoning?.levels ??
      (driver?.capabilities.supportsReasoning ? [...reasoningLevels] : []);
    const speed: ServiceTier[] =
      info?.speeds?.tiers ?? (driver?.capabilities.supportsSpeed ? ["normal", "fast"] : ["normal"]);
    return {
      reasoning,
      speed,
      ...(info?.reasoning?.default ? { defaultReasoning: info.reasoning.default } : {}),
      ...(info?.speeds?.default ? { defaultSpeed: info.speeds.default } : {}),
    };
  }

  /**
   * Keeps stored reasoning and speed inside what a newly chosen model supports, when its catalog
   * is known. An unknown model keeps the stored values; the driver drops what it cannot serve.
   */
  function clampInference(
    target: Pick<ManagedBotRecord, "harness" | "model">,
    current: { reasoning: string; speed: string },
    changed: boolean,
  ): { reasoning: string; speed: string } {
    const info = knownModels.get(modelKey(target.harness, target.model));
    if (!changed || !info) return current;
    const levels = info.reasoning?.levels;
    const reasoning =
      !levels || levels.includes(current.reasoning as ReasoningLevel)
        ? current.reasoning
        : (info.reasoning?.default ??
          (levels.includes("medium") ? "medium" : levels[0]) ??
          current.reasoning);
    const tiers = info.speeds?.tiers ?? ["normal"];
    const speed = tiers.includes(current.speed as ServiceTier)
      ? current.speed
      : (info.speeds?.default ?? "normal");
    return { reasoning, speed };
  }

  function modelNameFor(bot: Pick<ManagedBotRecord, "harness" | "model">) {
    return (
      knownModels.get(modelKey(bot.harness, bot.model))?.name ?? formatModelSlugName(bot.model)
    );
  }

  async function modelOptions(botId?: string, options: ModelOptionsRequest = {}) {
    const bot = botId === undefined ? undefined : requireBot(botId);
    const refresh = options.refresh === true;
    const viewerId = options.userId ?? (bot && !bot.shared ? bot.ownerId : undefined);
    const target = {
      ownerId: bot
        ? bot.shared
          ? (options.userId ?? bot.ownerId)
          : bot.ownerId
        : (options.userId ?? ""),
      shared: options.shared ?? (bot ? bot.shared : false),
    };
    if (options.scope === "all") {
      const botCredential = bot?.credentialId
        ? store.managedBots.getCredential(bot.credentialId)
        : undefined;
      const redactBotCredential = isOtherMemberPersonal(
        botCredential,
        viewerId,
        administersSharedSignIn,
      );
      return {
        providers: await allCatalogs(target, refresh, bot, viewerId),
        provider: bot?.provider ?? "",
        model: bot?.model ?? "",
        ...(bot ? { harness: bot.harness } : {}),
        ...(bot?.credentialId && !redactBotCredential ? { credentialId: bot.credentialId } : {}),
      };
    }
    if (options.harness !== undefined || options.credentialId !== undefined) {
      // A harness the assistant may switch to, as BotSettings or Create Assistant shows it.
      const driverId = normalizeHarnessId(options.harness ?? bot?.harness);
      const driver = driverId && drivers[driverId];
      if (!driverId || !driver) throw new InvalidInput("Choose a registered native harness.");
      let credential: CredentialRecord | undefined;
      if (options.credentialId !== undefined) {
        assertCredentialSelectableBy(
          store,
          options.credentialId,
          viewerId,
          administersSharedSignIn,
        );
        credential = pickCredential({ harness: driverId, ...target }, options.credentialId);
        if (credential?.id !== options.credentialId)
          throw new InvalidInput("Choose a provider account that supports this harness.");
      } else credential = pickCredential({ harness: driverId, ...target }, bot?.credentialId);
      const same = bot?.harness === driverId;
      const redactOwner = isOtherMemberPersonal(credential, viewerId, administersSharedSignIn);
      return {
        providers: await catalogFor(driver, credential, refresh, viewerId),
        provider: same ? bot.provider : "",
        model: same ? bot.model : "",
        harness: driverId,
        ...(credential && !redactOwner ? { credentialId: credential.id } : {}),
      };
    }
    if (bot) {
      const credential = bot.credentialId
        ? store.managedBots.getCredential(bot.credentialId)
        : undefined;
      const redactOwner = isOtherMemberPersonal(credential, viewerId, administersSharedSignIn);
      return {
        providers: await catalogFor(requireDriver(bot), credential, refresh, viewerId),
        provider: bot.provider,
        model: bot.model,
        harness: bot.harness,
        ...(credential && !redactOwner ? { credentialId: credential.id } : {}),
      };
    }
    const catalogues = await Promise.allSettled(registered.map((driver) => driver.listModels()));
    const providers = catalogues.flatMap((catalogue) =>
      catalogue.status === "fulfilled" ? catalogue.value : [],
    );
    return { providers, provider: "", model: "" };
  }

  async function inferenceSettings(
    botId: string,
    update?: InferenceSettingsUpdate,
  ): Promise<InferenceSettings> {
    const bot = requireBot(botId);
    const { capabilities } = requireDriver(bot);
    if (!knownModels.has(modelKey(bot.harness, bot.model))) {
      // One bounded catalog read teaches this model's options; a slow CLI falls back to capabilities.
      const credential = bot.credentialId
        ? store.managedBots.getCredential(bot.credentialId)
        : undefined;
      await withDeadline(
        catalogFor(requireDriver(bot), credential).catch(() => []),
        MODEL_LIST_DEADLINE_MS,
        () => [],
      );
    }
    const options = inferenceOptionsFor(bot);
    const settings: InferenceSettings = {
      reasoning: reasoningLevels.find((level) => level === bot.reasoning) ?? "none",
      speed: serviceTiers.find((tier) => tier === bot.speed) ?? "normal",
      options,
    };
    if (!update) return settings;
    assertOpen();
    if (
      (update.reasoning !== undefined && !capabilities.supportsReasoning) ||
      (update.speed !== undefined && !capabilities.supportsSpeed)
    )
      throw unsupported();
    const name = modelNameFor(bot);
    if (update.reasoning !== undefined && !options.reasoning.includes(update.reasoning))
      throw new Conflict(`${name} does not support ${update.reasoning} reasoning.`);
    if (update.speed !== undefined && !options.speed.includes(update.speed))
      throw new Conflict(`${name} does not support ${update.speed} speed.`);
    const next = {
      reasoning: update.reasoning ?? settings.reasoning,
      speed: update.speed ?? settings.speed,
    };
    store.managedBots.upsertManagedBot({ ...bot, ...next, updatedAt: Date.now() });
    rosterChanged();
    return { ...next, options };
  }

  return {
    probeAll,
    reprobe,
    clearProbeCache,
    modelNameFor,
    inferenceOptionsFor,
    clampInference,
    modelOptions,
    inferenceSettings,
  };
}
