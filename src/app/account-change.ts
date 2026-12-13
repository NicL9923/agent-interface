import { ApiError, request, write } from "../client-api";
import {
  adoptAccount,
  closeShownNotifications,
  forgetSignIn,
  rememberSignIn,
  settleAccount,
} from "./account-epoch";
import { clearModelCache } from "./model-cache";
import { forgetAccountContent } from "./storage";

/** Signs in through `path`, resetting client caches and notifying other tabs. */
export async function signInWith(path: string, body: unknown) {
  adoptAccount();
  const answer = await write<{ user?: { id?: unknown } }>(path, body);
  clearModelCache();
  rememberSignIn();
  settleAccount({
    user: typeof answer?.user?.id === "string" ? answer.user.id : undefined,
  });
}

export class SignOutUnconfirmed extends Error {}

const expired = (error: unknown) =>
  error instanceof ApiError && error.status === 401 && error.code === "session_expired";

/** Signs `user` out of this browser, clearing saved content, caches, and notifications. */
export async function signOutOf(user: string) {
  try {
    await write("/auth/logout", {});
  } catch (error) {
    if (!expired(error)) {
      // A lost response may follow a committed logout. Check the existing cookie without replaying the write.
      if (
        error instanceof ApiError &&
        error.code !== "CONNECTION_UNAVAILABLE" &&
        error.code !== "INVALID_RESPONSE" &&
        error.status !== 502 &&
        error.status !== 504
      )
        throw error;
      const outcome = await request("GET /bootstrap", { query: { roster: "lean" } }).then(
        (session) => (session?.user?.id === user ? "active" : "unknown"),
        (probe: unknown) => (expired(probe) ? "ended" : "unknown"),
      );
      if (outcome === "unknown") throw new SignOutUnconfirmed();
      if (outcome === "active") throw error;
    }
  }
  forgetAccountContent(user);
  forgetSignIn();
  clearModelCache();
  closeShownNotifications();
  settleAccount({ signedOut: true, user });
}
