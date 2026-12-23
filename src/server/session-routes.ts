import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { SESSION_MAX_AGE_MS } from "../shared/session.js";
import type { SignedInDevice } from "../shared/sessions.js";
import { requireRecentConfirmation } from "./admin-gate.js";
import { apiRoute } from "./api-route.js";
import { hash, sessionHash, signedIn } from "./auth.js";
import { httpError } from "./http-error.js";
import type { SessionRecord } from "./store-accounts.js";
import type { Store } from "./store.js";

/** What a client names to sign one sign-in out. Derived, so no stored credential hash is sent. */
const publicId = (session: string) => hash(`session-id:${session}`).slice(0, 32);
const iso = (at: number) => new Date(at).toISOString();

function listed(session: SessionRecord, current: string): SignedInDevice {
  // A web sign-in lasts a fixed time from the moment it was made.
  const signedInAt =
    session.kind === "web" ? session.expires - SESSION_MAX_AGE_MS : session.signedInAt;
  return {
    id: publicId(session.hash),
    name: session.name ?? (session.kind === "web" ? "Web browser" : "WildBots app"),
    kind: session.kind,
    ...(signedInAt === null ? {} : { signedInAt: iso(signedInAt) }),
    ...(session.usedAt === null ? {} : { lastUsedAt: iso(session.usedAt) }),
    current: session.hash === current,
  };
}

/**
 * The signed-in browsers and apps of the person asking, and signing them out. Nobody sees or ends
 * another person's. Signing another device out needs a recent confirmation, so a borrowed or
 * left-open device cannot lock its owner out of the rest.
 */
export function installSessionRoutes(app: FastifyInstance, { store }: { store: Store }) {
  apiRoute(app, "GET /sessions", {}, async (req) => {
    const current = sessionHash(req);
    const sessions = store.accounts
      .sessions(signedIn(req).id)
      .map((session) => listed(session, current))
      .sort(
        (a, b) =>
          Number(b.current) - Number(a.current) ||
          (b.lastUsedAt ?? "").localeCompare(a.lastUsedAt ?? "") ||
          a.id.localeCompare(b.id),
      );
    return { sessions };
  });
  apiRoute(app, "DELETE /sessions/:id", {}, async (req) => {
    requireRecentConfirmation(store, req, "Confirm it's you to sign out another device.");
    const userId = signedIn(req).id;
    const { id } = z.object({ id: z.string().regex(/^[a-f0-9]{32}$/) }).parse(req.params);
    const session = store.accounts.sessions(userId).find((item) => publicId(item.hash) === id);
    if (!session) throw httpError(404, "That device is already signed out.");
    if (session.hash === sessionHash(req))
      throw httpError(409, "Use Sign out to sign out this device.");
    if (session.kind === "ios") store.accounts.deleteNativeSession(session.hash);
    else store.accounts.deleteSession(session.hash);
    store.accounts.removeUnclaimedSubscriptions(userId);
    return { ok: true };
  });
  apiRoute(app, "POST /sessions/sign-out-others", {}, async (req) => {
    requireRecentConfirmation(store, req, "Confirm it's you to sign out your other devices.");
    return { signedOut: store.accounts.endOtherSessions(signedIn(req).id, sessionHash(req)) };
  });
}
