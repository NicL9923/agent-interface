import { InvalidInput } from "../shared/errors.js";
import {
  sameFallbackModel,
  type CredentialRecord,
  type NativeHarnessKind,
} from "../shared/harness.js";
import type { HouseholdRouting, RoutingSettings } from "../shared/provider-accounts.js";
import type { HarnessFallbackConfig } from "./config.js";
import type { HarnessDriver } from "./harness/driver.js";
import { httpError } from "./http-error.js";
import type { ProviderAccountActor, ProviderAccountsOptions } from "./provider-accounts.js";
import { holdsSharedSignIn } from "./shared-sign-in.js";

const tools: Partial<Record<NativeHarnessKind, string>> = {
  codex: "image_generation",
  antigravity: "generate_image",
  grok: "image_gen",
};

export function methodCapabilities({ id, capabilities: c }: HarnessDriver) {
  const nativeImages = tools[id];
  return {
    mcp: c.supportsMcp,
    imageInput: c.supportsImages,
    reasoning: c.supportsReasoning,
    speed: c.supportsSpeed,
    steering: c.nativeSteering,
    resume: c.resumable,
    ...(nativeImages ? { nativeImages } : {}),
    ...(id === "grok" ? { nativeVideo: "image_to_video / reference_to_video" } : {}),
  };
}

/** Select one advertised image route. Never silently spend an API key after a native tool fails. */
export function imageTool(
  harness: NativeHarnessKind,
  mode: RoutingSettings["images"],
  openai: boolean,
) {
  if (mode === "openai" && openai) return "image_generate";
  return tools[harness] ?? (mode !== "native_only" && openai ? "image_generate" : undefined);
}

export function describeFallback(target?: HarnessFallbackConfig) {
  return target
    ? { harness: target.harness, provider: target.provider, model: target.model }
    : null;
}

export function assertFallbackProvider(
  { harness, provider }: HarnessFallbackConfig,
  credential: CredentialRecord,
) {
  if (harness === "opencode" && (provider !== "openrouter" || credential.vendor !== "openrouter"))
    throw new InvalidInput("Choose OpenRouter for OpenCode.");
  if (
    provider &&
    provider !== credential.vendor &&
    !(harness !== "pi" && provider === harness) &&
    credential.vendor !== "custom"
  )
    throw new InvalidInput("Choose a fallback account for this provider.");
}

export function createHouseholdRouting({
  store,
  drivers,
  accounts,
  fallback,
  media,
}: Pick<ProviderAccountsOptions, "store" | "drivers" | "accounts" | "fallback" | "media">) {
  function read(): HouseholdRouting {
    return {
      ...store.managedBots.routing(),
      serverDefault: describeFallback(fallback),
      openaiConfigured: media?.openaiConfigured ?? false,
      xaiConfigured: media?.xaiConfigured ?? false,
    };
  }
  function updateRouting(actor: ProviderAccountActor, input: Partial<RoutingSettings>) {
    if (!actor.canManageHousehold)
      throw httpError(403, "Only a household admin can change household defaults.");
    const targets = input.fallbacks ?? [];
    for (const [i, target] of targets.entries()) {
      const key = store.managedBots.getCredential(target.credentialId);
      if (
        !key ||
        !drivers[target.harness] ||
        !key.allowedHarnesses.includes(target.harness) ||
        (key.ownerId !== undefined && !holdsSharedSignIn(store, accounts?.shared, key))
      )
        throw new InvalidInput("Choose a household account for this harness.");
      assertFallbackProvider(target, key);
      if (targets.slice(0, i).some((other) => sameFallbackModel(target, other)))
        throw new InvalidInput("Choose each fallback model only once.");
    }
    store.managedBots.setRouting({ ...store.managedBots.routing(), ...input });
    return read();
  }
  return { read, updateRouting };
}
