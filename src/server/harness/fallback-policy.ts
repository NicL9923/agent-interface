import { assertFallbackProvider, describeFallback } from "../household-routing.js";
import { InvalidInput } from "../../shared/errors.js";
import {
  MAX_FALLBACKS,
  sameFallbackModel,
  type CredentialRecord,
  type ManagedBotRecord,
} from "../../shared/harness.js";
import type { HarnessFallbackConfig } from "../config.js";
import type { CredentialEnv } from "../credential-env.js";
import { PROVIDER_METHODS, VENDOR_KEY_ENVIRONMENT } from "../provider-methods.js";
import { holdsSharedSignIn } from "../shared-sign-in.js";
import type { LaunchPolicyOptions, LaunchTarget } from "./launch-policy.js";

type FallbackOptions = Pick<
  LaunchPolicyOptions,
  "store" | "drivers" | "fallback" | "sharedOsUser"
> & {
  hostEnv: NodeJS.ProcessEnv;
  effectiveOsUserFor: (bot: ManagedBotRecord) => string | undefined;
  credentialFor: (bot: ManagedBotRecord) => CredentialRecord;
  resolveCredentialEnv: (
    credential: CredentialRecord,
    harness: ManagedBotRecord["harness"],
  ) => CredentialEnv;
  credentialRevisionFor: (credential: CredentialRecord | undefined) => string | undefined;
};

export function createFallbackPolicy({
  store,
  drivers,
  fallback,
  sharedOsUser,
  hostEnv,
  effectiveOsUserFor,
  credentialFor,
  resolveCredentialEnv,
  credentialRevisionFor,
}: FallbackOptions) {
  function defaults() {
    return store.managedBots.routing().fallbacks ?? (fallback ? [fallback] : []);
  }

  const fallbackOrder = (bot: ManagedBotRecord) => bot.fallbacks ?? defaults();

  function fallbackSummary() {
    const targets = defaults();
    return { fallbackDefault: describeFallback(targets[0]), fallbackCount: targets.length };
  }

  function checkAccount(bot: ManagedBotRecord, target: HarnessFallbackConfig, id: string) {
    const credential = credentialFor({
      ...bot,
      harness: target.harness,
      credentialId: id,
      ownerOsUser: effectiveOsUserFor(bot) ?? "",
    });
    if (credential.ownerId !== undefined) {
      if (credential.kind === "api_key" && !bot.fallbacks)
        throw new InvalidInput("A default fallback requires a household API key.");
      // A legacy server pin can reuse the primary sign-in for a second model on that account.
      const sameAccount = !bot.fallbacks && credential.id === bot.credentialId;
      if (bot.shared && !sameAccount && !holdsSharedSignIn(store, sharedOsUser, credential))
        throw new InvalidInput("Choose a household account for shared assistants.");
    }
    assertFallbackProvider(target, credential);
    return credential;
  }

  function validateFallbacks(bot: ManagedBotRecord) {
    if (!bot.fallbacks) return;
    if (bot.fallbacks.length > MAX_FALLBACKS)
      throw new InvalidInput(`Choose up to ${MAX_FALLBACKS} fallback models.`);
    const seen = [{ harness: bot.harness, model: bot.model }];
    for (const target of bot.fallbacks) {
      if (!drivers[target.harness]) throw new InvalidInput("Choose a registered fallback harness.");
      if (seen.some((other) => sameFallbackModel(target, other)))
        throw new InvalidInput("Choose each model only once, including the primary model.");
      seen.push(target);
      checkAccount(bot, target, target.credentialId);
    }
  }

  /** Resolve only the next attempt. A failed pin never authorizes a different billing account. */
  function resolveFallback(
    bot: ManagedBotRecord,
    targets: readonly HarnessFallbackConfig[] = fallbackOrder(bot),
    primaryModel = bot.model,
  ): LaunchTarget | undefined {
    if (!targets.length) return undefined;
    let osUser: string | undefined;
    try {
      osUser = effectiveOsUserFor(bot);
    } catch {
      return undefined;
    }
    const accounts = store.managedBots.listCredentials();
    for (const [index, target] of targets.entries()) {
      if (sameFallbackModel(target, { harness: bot.harness, model: primaryModel })) continue;
      const { harness, model, provider, credentialId } = target;
      if (harness === "opencode" && provider !== "openrouter") continue;
      const driver = drivers[harness];
      if (!driver) continue;
      const vendor = harness === "pi" ? provider : PROVIDER_METHODS[harness].vendor;
      if (harness !== "pi" && provider && provider !== vendor && provider !== harness) continue;
      const candidates = credentialId
        ? accounts.filter((c) => c.id === credentialId)
        : accounts.filter(
            (c) =>
              c.kind === "api_key" &&
              !c.ownerId &&
              c.vendor === vendor &&
              c.allowedHarnesses.includes(harness),
          );
      const base = {
        driver,
        model,
        provider,
        osUser,
        isFallback: true,
        remainingFallbacks: targets.slice(index + 1),
      };
      for (const candidate of candidates) {
        if (candidate.lastState === "signed_out" || candidate.lastState === "invalid") continue;
        try {
          const account = checkAccount(bot, target, candidate.id);
          const { env, unset } = resolveCredentialEnv(account, harness);
          return {
            ...base,
            env,
            unset,
            credentialRevision: credentialRevisionFor(account),
            credentialId: account.id,
          };
        } catch {
          // This account may have lost access or its key since configuration.
        }
      }
      if (credentialId || candidates.length) continue;
      const name = VENDOR_KEY_ENVIRONMENT[vendor as CredentialRecord["vendor"]];
      if (name && Object.hasOwn(hostEnv, name) && hostEnv[name]?.trim())
        return { ...base, env: { [name]: hostEnv[name] }, unset: [] };
    }
    return undefined;
  }

  return { fallbackSummary, fallbackOrder, validateFallbacks, resolveFallback };
}
