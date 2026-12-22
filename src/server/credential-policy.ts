import { Conflict, InvalidInput, NotFound } from "../shared/errors.js";
import {
  CREDENTIAL_KINDS,
  CREDENTIAL_SOURCES,
  NATIVE_HARNESS_KINDS,
  credentialSourceOf,
  type CredentialRecord,
  type ManagedBotRecord,
} from "../shared/harness.js";
import type { SharedSignInAdmin } from "./shared-sign-in.js";

type PolicyCredential = Pick<
  CredentialRecord,
  "kind" | "ownerId" | "allowedHarnesses" | "envVar" | "osUser" | "source" | "useHostHome"
>;

export type CredentialUse =
  | { kind: "configure" }
  | { kind: "group-chat"; multiUser: boolean }
  | { kind: "handoff"; sourceOwnerId?: string }
  | { kind: "routine"; destination: "personal" | "group" };

export function assertBotHandoffAllowed(
  target: ManagedBotRecord,
  credential: CredentialRecord | undefined,
  sourceOwnerId?: string,
): void {
  if (!credential || credential.id !== target.credentialId)
    throw new Conflict("This assistant's credential is unavailable.", "not_configured");
  assertCredentialPolicy(target, credential, { kind: "handoff", sourceOwnerId });
}

export function assertCredentialConfiguration(
  credential: Pick<
    CredentialRecord,
    "kind" | "ownerId" | "allowedHarnesses" | "envVar" | "source" | "useHostHome"
  >,
): void {
  if (!CREDENTIAL_KINDS.includes(credential.kind))
    throw new InvalidInput("Choose a subscription or API key credential.");
  if (credential.source !== undefined && !CREDENTIAL_SOURCES.includes(credential.source))
    throw new InvalidInput("Choose a CLI sign-in, a stored API key, or a host environment key.");
  if (
    !Array.isArray(credential.allowedHarnesses) ||
    !credential.allowedHarnesses.every((kind) => NATIVE_HARNESS_KINDS.includes(kind))
  )
    throw new InvalidInput("Choose only supported native harnesses for this credential.");
  const source = credentialSourceOf(credential);
  if ((credential.kind === "subscription") !== (source === "cli_login"))
    throw new InvalidInput("A CLI sign-in is a subscription; stored and host keys are API keys.");
  if (credential.useHostHome !== undefined && source !== "cli_login")
    throw new InvalidInput("Only a CLI sign-in can reuse the host's CLI login.");
  if (credential.kind === "subscription") {
    if (typeof credential.ownerId !== "string" || !credential.ownerId.trim())
      throw new InvalidInput("Set an owner for this subscription credential.");
    if (credential.envVar !== undefined)
      throw new InvalidInput("Sign in through the vendor CLI to set up a subscription credential.");
  } else if (
    credential.envVar !== undefined &&
    (typeof credential.envVar !== "string" || !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(credential.envVar))
  ) {
    throw new InvalidInput("Enter the environment variable name for this API key.");
  } else if (source === "host_env" && credential.envVar === undefined) {
    throw new InvalidInput("Enter the environment variable name for this API key.");
  } else if (source === "stored_key" && credential.envVar !== undefined) {
    throw new InvalidInput("A stored API key does not read a host environment variable.");
  }
}

/**
 * Rejects missing credentials and another member's personal credential with the same error so
 * callers cannot use selection or model-preview routes as a credential existence oracle.
 */
export function assertCredentialSelectableBy(
  store: { managedBots: { getCredential(id: string): CredentialRecord | undefined } },
  credentialId: string,
  actorUserId: string | undefined,
  administers?: SharedSignInAdmin,
): CredentialRecord {
  const credential = store.managedBots.getCredential(credentialId);
  if (
    !credential ||
    (credential.ownerId !== undefined &&
      credential.ownerId !== actorUserId &&
      !administers?.(credential, actorUserId))
  )
    throw new InvalidInput("Choose a provider account that still exists.");
  return credential;
}

/** Checks the proposed bot configuration and its use. Supply context from server-owned chat and bot records. */
export function assertCredentialPolicy(
  bot: Pick<ManagedBotRecord, "harness" | "ownerId" | "ownerOsUser" | "shared">,
  credential: PolicyCredential,
  _use?: CredentialUse,
): void {
  assertCredentialConfiguration(credential);
  if (!credential.allowedHarnesses.some((harness) => harness === bot.harness))
    throw new InvalidInput(`Choose a credential that supports the ${bot.harness} harness.`);
  if (credential.kind === "api_key") {
    // A personal key bills one member, so only that member's personal assistants may spend it.
    if (
      credential.ownerId !== undefined &&
      (bot.shared !== false || bot.ownerId !== credential.ownerId)
    )
      throw new InvalidInput(
        "Choose a household API key, or a personal key owned by this assistant's owner.",
      );
    return;
  }

  if (bot.shared === false && bot.ownerId !== credential.ownerId)
    throw new InvalidInput("Choose a subscription credential owned by this bot's owner.");
  if (credential.osUser !== undefined && bot.ownerOsUser !== credential.osUser)
    throw new InvalidInput("Run this bot under the Unix account that owns the subscription login.");
  const kind = _use?.kind;
  if (kind !== "configure" && kind !== "group-chat" && kind !== "handoff" && kind !== "routine")
    throw new InvalidInput("Choose where this subscription credential will be used.");
}

/**
 * Refuses a bot in a group chat its credential may not serve. A bot without a credential cannot run at all,
 * so it is refused too.
 */
export function assertGroupChatAllowed(
  bot: Pick<ManagedBotRecord, "name" | "harness" | "ownerId" | "ownerOsUser" | "shared">,
  credential: PolicyCredential | undefined,
  multiUser: boolean,
): void {
  if (!credential)
    throw new InvalidInput(`Choose a credential for ${bot.name} before adding it to a group chat.`);
  assertCredentialPolicy(bot, credential, { kind: "group-chat", multiUser });
}

export function assertRoutineGroupDeliveryAllowed(
  bot: ManagedBotRecord | undefined,
  credential: CredentialRecord | undefined,
): void {
  if (!bot || bot.archivedAt !== undefined) throw new NotFound("Routine assistant not found.");
  if (!credential) throw new Conflict("Choose a credential for this routine assistant.");
  assertCredentialPolicy(bot, credential, { kind: "routine", destination: "group" });
}
