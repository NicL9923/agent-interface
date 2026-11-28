import type { CredentialRecord } from "../shared/harness.js";
import type { SecretScope } from "./store-secrets.js";

/**
 * Where a provider account's write-only API key lives in the encrypted vault. The `provider_key:`
 * prefix is reserved, so assistant vault tools can never read or list it.
 */
export const providerKeySecretName = (credentialId: string) => `provider_key:${credentialId}`;

/** A personal key lives in its owner's scope; a household key in the household scope. */
export function providerKeyScope(credential: Pick<CredentialRecord, "ownerId">): SecretScope {
  return credential.ownerId
    ? { kind: "owner", id: credential.ownerId }
    : { kind: "household", id: "" };
}

/** The last four characters, for display only. Short keys show nothing. */
export const keyHintOf = (key: string) => (key.length >= 12 ? key.slice(-4) : undefined);
