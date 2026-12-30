import type { CredentialRecord } from "../shared/harness.js";
import { credentialSourceOf } from "../shared/harness.js";
import { allowedIdentity, type HouseholdConfig } from "./config.js";
import type { HarnessDriver, HarnessDriverId } from "./harness/driver.js";
import { quietLog, type Log } from "./logging.js";
import { holdsSharedSignIn } from "./shared-sign-in.js";
import type { Store } from "./store.js";

/** What the person does about each way an account signs in. */
const problems = {
  cli_login: (label: string) =>
    `${label} is signed out. Open Settings, then Model accounts, to sign in again.`,
  stored_key: (label: string) =>
    `The API key for ${label} no longer works. Open Settings, then Model accounts, to replace it.`,
  host_env: (label: string) =>
    `The server's API key for ${label} no longer works. It has to be replaced on the server.`,
};

/**
 * Queues the reconnect notification for a confirmed sign-out: to the account's owner, or for a
 * household account or the shared assistants' sign-in to the administrators, who can reconnect it.
 */
export function signOutAlert({
  store,
  config,
  drivers,
  log = quietLog,
}: {
  store: Store;
  config: HouseholdConfig & {
    integrationAdmins?: string[];
    nativeHarness?: { sharedOsUser?: string };
  };
  drivers: Partial<Record<HarnessDriverId, HarnessDriver>>;
  log?: Log;
}) {
  return (credential: CredentialRecord, since: number) => {
    const toAdmins =
      credential.ownerId === undefined ||
      holdsSharedSignIn(store, config.nativeHarness?.sharedOsUser, credential);
    const recipients = store.accounts
      .users()
      .filter(
        (user) =>
          allowedIdentity(config, user) &&
          (toAdmins
            ? config.integrationAdmins?.includes(user.email.toLowerCase())
            : user.id === credential.ownerId),
      );
    if (!recipients.length)
      log.warn({ credentialId: credential.id }, "Nobody can receive this sign-in alert");
    const firstHarness = credential.allowedHarnesses[0];
    const provider =
      (firstHarness ? drivers[firstHarness]?.displayName : undefined) ?? "a model account";
    for (const user of recipients)
      store.notifications.queueNotification(`reconnect:${credential.id}:${since}`, user.id, {
        title: `Reconnect ${provider}`,
        body: problems[credentialSourceOf(credential)](credential.label).slice(0, 300),
        url: "/?view=accounts",
        tag: `reconnect:${credential.id}`,
        // Skips digest batching.
        kind: "failed",
        queuedAt: since,
      });
  };
}
