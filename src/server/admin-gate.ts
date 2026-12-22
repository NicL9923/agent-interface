import type { FastifyRequest } from "fastify";
import type { User } from "../shared/types.js";
import { hash } from "./auth.js";
import type { Config } from "./config.js";
import { httpError } from "./http-error.js";
import type { Store } from "./store.js";

/** How long proving who you are unlocks the terminal and the other actions that need it. */
export const confirmationWindow = 2 * 3600000;

export const isTerminalAdmin = (config: Config, user: Pick<User, "email">) =>
  (config.computerTerminalAdmins ?? []).includes(user.email.toLowerCase());

/** True when this browser or app session proved who is using it within the window. */
export function confirmedRecently(store: Store, req: FastifyRequest) {
  const at = req.nativeSessionHash
    ? store.accounts.nativeSessionConfirmedAt(req.nativeSessionHash)
    : req.cookies.session
      ? store.accounts.sessionConfirmedAt(hash(req.cookies.session))
      : undefined;
  return at !== undefined && Date.now() - at <= confirmationWindow;
}

/** Clients answer this code by asking the person to confirm, without signing them out. */
export function requireRecentConfirmation(store: Store, req: FastifyRequest, message: string) {
  if (!confirmedRecently(store, req))
    throw httpError(401, message, { code: "reauthentication_required" });
}

/**
 * A routine script is a command run on the server, so saving or turning on one needs the same
 * right and the same recent confirmation as the system terminal.
 */
export function assertScriptRoutineAllowed(
  config: Config,
  store: Store,
  req: FastifyRequest & { user: User | null },
) {
  const refused = !config.computerTerminalAdmins?.length
    ? "Routine scripts are turned off for this household."
    : !req.user || !isTerminalAdmin(config, req.user)
      ? "Only a household administrator can save or turn on a routine that runs a script."
      : undefined;
  if (refused) throw httpError(403, refused, { code: "script_admin_required" });
  requireRecentConfirmation(store, req, "Confirm it's you to change a routine that runs a script.");
}
