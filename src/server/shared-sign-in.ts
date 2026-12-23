/**
 * The shared assistants' CLI sign-in is the household's, not the person's who connected it: every
 * household administrator sees, chooses and manages it. Everyone's own sign-in stays theirs alone.
 */
import { credentialSourceOf, type CredentialRecord } from "../shared/harness.js";
import type { Config } from "./config.js";
import type { Store } from "./store.js";

/** True when this credential is the sign-in kept in the account shared assistants run as. */
export function holdsSharedSignIn(
  store: Store,
  sharedAccount: string | undefined,
  credential: CredentialRecord,
): boolean {
  if (!sharedAccount || credentialSourceOf(credential) !== "cli_login") return false;
  // A sign-in from before provider accounts names its account on the record.
  const account =
    store.managedBots.loginAccount(credential.id) ??
    (credential.source === undefined ? credential.osUser : undefined);
  return account === sharedAccount;
}

/** Local development sign-in has no administrator list, so everyone manages the household there. */
export const isHouseholdAdmin = (
  config: Pick<Config, "integrationAdmins" | "localDevAuth" | "production">,
  email: string,
) =>
  (config.localDevAuth && !config.production) ||
  Boolean(config.integrationAdmins?.includes(email.toLowerCase()));

/** Whether this person may use this credential because they administer the shared assistants. */
export type SharedSignInAdmin = (
  credential: CredentialRecord,
  userId: string | undefined,
) => boolean;

export function sharedSignInAdmin({
  store,
  config,
}: {
  store: Store;
  config: Pick<Config, "nativeHarness" | "integrationAdmins" | "localDevAuth" | "production">;
}): SharedSignInAdmin {
  return (credential, userId) => {
    const user = userId ? store.accounts.getUser(userId) : undefined;
    return Boolean(
      user &&
      isHouseholdAdmin(config, user.email) &&
      holdsSharedSignIn(store, config.nativeHarness?.sharedOsUser, credential),
    );
  };
}
