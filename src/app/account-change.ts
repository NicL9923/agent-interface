import { write } from "../client-api";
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

/** Signs `user` out of this browser, clearing saved content, caches, and notifications. */
export async function signOutOf(user: string) {
  await write("/auth/logout", {});
  forgetAccountContent(user);
  forgetSignIn();
  clearModelCache();
  closeShownNotifications();
  settleAccount({ signedOut: true, user });
}
