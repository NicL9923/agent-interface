import { randomBytes, createHash } from "node:crypto";
import { OAuth2Client } from "google-auth-library";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { Config } from "./config.js";
import { allowedIdentity, loopback } from "./config.js";
import type { Store } from "./store.js";
import type { User } from "../shared/types.js";
import { installNativeAuth } from "./native-auth.js";
import { deviceName } from "./device-name.js";
import { authCredentialBody, GOOGLE_FLOW_COOKIE, localDevUser, secureCookie } from "./sign-in.js";
import { isApiRequest, routePattern } from "./route-path.js";
import { timingSafeEqualText } from "./timing-safe.js";
import { SESSION_MAX_AGE_MS } from "../shared/session.js";
// The only 401 that means this person's session is gone. Clients clear a stored
// credential on this code alone, never on a bare 401.
const signInRequired = { error: "Sign in required", code: "session_expired" };
export const hash = (value: string) => createHash("sha256").update(value).digest("hex");
declare module "fastify" {
  interface FastifyRequest {
    user: User | null;
    csrfToken: string | null;
    nativeSessionHash: string | null;
  }
}
// Route patterns reachable without a session. Every other /api/ route requires one.
export const publicApiRoutes = [
  "/api/auth/google",
  "/api/auth/local",
  "/api/auth/config",
  "/api/health",
  "/api/health/ready",
  "/api/auth/native/complete",
  "/api/auth/native/exchange",
  "/api/csp-report",
  // The iOS desktop and terminal pages have no session of their own; their single-use tickets are checked by the route.
  "/api/computer/desktop/ws",
  "/api/computer/terminal/ws",
];
// Routes that check their own credential: a linked Mac's device credential.
// The session hook leaves their Authorization header alone and never signs them in.
export const selfAuthenticatedRoutes = ["/api/mac/link"];
export async function installAuth(
  app: FastifyInstance,
  store: Store,
  config: Config,
  verify?: (credential: string) => Promise<{
    sub?: string;
    email?: string;
    email_verified?: boolean;
    name?: string;
    picture?: string;
    nonce?: string;
    iat?: number;
  }>,
) {
  const google = new OAuth2Client(config.googleClientId);
  const googleIdentity = async (credential: string) =>
    verify
      ? verify(credential)
      : (
          await google.verifyIdToken({ idToken: credential, audience: config.googleClientId })
        ).getPayload();
  app.decorateRequest("user", null);
  app.decorateRequest("csrfToken", null);
  app.decorateRequest("nativeSessionHash", null);
  app.addHook("onRequest", async (req, reply) => {
    if (!isApiRequest(req)) return;
    const route = routePattern(req);
    reply.header("Cache-Control", "no-store");
    if (selfAuthenticatedRoutes.includes(route)) return;
    const authorization = req.headers.authorization;
    if (authorization !== undefined) {
      // Browser-origin requests always use the cookie/CSRF path; never let a bearer bypass it.
      if (req.headers.origin !== undefined)
        return reply
          .code(403)
          .send({ error: "Native authentication does not accept browser-origin requests" });
      const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(authorization)?.[1];
      const sessionHash = token ? hash(token) : "";
      const session = token ? store.accounts.getNativeSession(sessionHash) : undefined;
      const user = session ? store.accounts.getUser(session.userId) : undefined;
      if (!user || !allowedIdentity(config, user)) {
        if (session) store.accounts.deleteNativeSession(sessionHash);
        return reply.code(401).send(signInRequired);
      }
      req.user = user;
      req.nativeSessionHash = sessionHash;
      store.accounts.sessionUsed(sessionHash, deviceName(req, "ios"));
    }
    const cookie = req.cookies.session;
    if (!authorization && cookie) {
      const session = store.accounts.getSession(hash(cookie));
      if (session) {
        const user = store.accounts.getUser(session.userId);
        const allowed = user && allowedIdentity(config, user);
        if (allowed) {
          req.user = user!;
          req.csrfToken = session.csrf;
          store.accounts.sessionUsed(hash(cookie), deviceName(req, "web"));
        } else store.accounts.deleteSession(hash(cookie));
      }
    }
    const publicRoute = publicApiRoutes.includes(route);
    if (!publicRoute && !req.user) return reply.code(401).send(signInRequired);
    if (!["GET", "HEAD", "OPTIONS"].includes(req.method)) {
      if (route === "/api/auth/native/exchange") {
        if (req.headers.origin !== undefined || req.headers.cookie !== undefined)
          return reply.code(403).send({ error: "Native code exchange requires a native client" });
        return;
      }
      // Browsers send violation reports without an Origin or CSRF token.
      if (route === "/api/csp-report") return;
      if (
        req.nativeSessionHash &&
        (!route.startsWith("/api/auth/") ||
          ["/api/auth/logout", "/api/auth/native/renew", "/api/auth/native/confirm"].includes(
            route,
          ))
      )
        return;
      if (req.headers.origin !== config.origin)
        return reply.code(403).send({ error: "Request origin must match this application" });
      if (!publicRoute && !timingSafeEqualText(req.headers["x-csrf-token"], req.csrfToken))
        return reply.code(403).send({ error: "Invalid CSRF token" });
    }
  });
  // confirmedAt is when the person last proved their identity, for terminal step-up.
  const signIn = (user: User, reply: FastifyReply, confirmedAt?: number) => {
    store.accounts.user(user);
    const value = randomBytes(32).toString("hex"),
      csrf = randomBytes(32).toString("hex");
    store.accounts.session(hash(value), user.id, csrf, Date.now() + SESSION_MAX_AGE_MS);
    store.accounts.sessionUsed(hash(value), deviceName(reply.request, "web"));
    if (confirmedAt) store.accounts.confirmSession(hash(value), confirmedAt);
    reply.setCookie("session", value, {
      httpOnly: true,
      secure: secureCookie(config),
      sameSite: "strict",
      path: "/",
      maxAge: SESSION_MAX_AGE_MS / 1000,
    });
    // Another member may be at this browser now.
    reply.clearCookie(GOOGLE_FLOW_COOKIE.name, { path: GOOGLE_FLOW_COOKIE.path });
    return { user, csrfToken: csrf };
  };
  await installNativeAuth(app, store, config, googleIdentity);
  app.get("/api/auth/config", async () => ({
    nativeAuthVersion: 1,
    googleClientId: config.googleClientId,
    localDevAuth: config.localDevAuth,
  }));
  app.post("/api/auth/google", async (req, reply) => {
    if (!config.googleClientId)
      return reply.code(503).send({ error: "Google sign-in is not configured" });
    const parsed = z.object({ credential: authCredentialBody }).safeParse(req.body);
    if (!parsed.success)
      return reply.code(400).send({ error: "Missing or invalid Google credential" });
    const { credential } = parsed.data;
    try {
      const payload = await googleIdentity(credential);
      if (
        !payload?.sub ||
        !payload.email ||
        payload.email_verified !== true ||
        !config.householdEmails.includes(payload.email.toLowerCase())
      )
        return reply.code(403).send({ error: "This account is not in the household allowlist" });
      return signIn(
        {
          id: payload.sub,
          email: payload.email.toLowerCase(),
          name: payload.name ?? "Household member",
          picture: payload.picture,
        },
        reply,
        payload.iat ? Math.min(payload.iat * 1000, Date.now()) : undefined,
      );
    } catch {
      return reply.code(401).send({ error: "Google sign-in could not be verified" });
    }
  });
  app.post("/api/auth/local", async (req, reply) => {
    if (!config.localDevAuth || !loopback(req.ip))
      return reply.code(403).send({ error: "Local development sign-in is disabled" });
    const parsed = z
      .object({ member: z.enum(["one", "two"]).optional() })
      .strict()
      .optional()
      .safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid local development member" });
    const member = parsed.data?.member ?? "one";
    return signIn(localDevUser(member), reply, Date.now());
  });
  app.post("/api/auth/confirm", async (req, reply) => {
    const user = signedIn(req),
      cookie = req.cookies.session;
    if (!cookie || req.nativeSessionHash)
      return reply.code(403).send({ error: "Confirm your identity in the web app" });
    const body = z
      .union([
        z.object({ credential: authCredentialBody }).strict(),
        z.object({ member: z.enum(["one", "two"]) }).strict(),
      ])
      .parse(req.body);
    let confirmedAt = Date.now();
    if ("member" in body) {
      if (!config.localDevAuth || !loopback(req.ip) || user.id !== `local-${body.member}`)
        return reply.code(403).send({ error: "Local development confirmation is disabled" });
    } else {
      if (!config.googleClientId)
        return reply.code(503).send({ error: "Google sign-in is not configured" });
      let payload;
      try {
        payload = await googleIdentity(body.credential);
      } catch {
        return reply.code(401).send({ error: "Google could not confirm it's you. Try again." });
      }
      if (!payload?.sub || payload.sub !== user.id)
        return reply.code(403).send({ error: "Use the same Google account you signed in with." });
      const issued = (payload.iat ?? 0) * 1000;
      if (Date.now() - issued > 10 * 60000)
        return reply.code(401).send({ error: "That Google confirmation is too old. Try again." });
      confirmedAt = Math.min(issued, Date.now());
    }
    store.accounts.confirmSession(hash(cookie), confirmedAt);
    return { confirmedAt: new Date(confirmedAt).toISOString() };
  });
  app.post("/api/auth/logout", async (req, reply) => {
    if (req.nativeSessionHash) {
      store.accounts.deleteNativeSession(req.nativeSessionHash);
      return { ok: true };
    }
    if (req.cookies.session) store.accounts.deleteSession(hash(req.cookies.session));
    reply.clearCookie("session", { path: "/" });
    reply.clearCookie(GOOGLE_FLOW_COOKIE.name, { path: GOOGLE_FLOW_COOKIE.path });
    return { ok: true };
  });
}
/** Whether the session that signed this request in is still valid, for a response that outlives the sign-in check. */
export function stillSignedIn(store: Store, config: Config, req: FastifyRequest): boolean {
  const session = req.nativeSessionHash
    ? store.accounts.getNativeSession(req.nativeSessionHash)
    : req.cookies.session
      ? store.accounts.getSession(hash(req.cookies.session))
      : undefined;
  const user =
    session && session.userId === req.user?.id ? store.accounts.getUser(session.userId) : undefined;
  return !!user && allowedIdentity(config, user);
}
/** The hash of the session that signed this request in: a native bearer token or the web cookie. */
export function sessionHash(req: FastifyRequest): string {
  if (req.nativeSessionHash) return req.nativeSessionHash;
  if (!req.cookies.session) throw new Error("Authentication hook was not installed");
  return hash(req.cookies.session);
}
export function signedIn(req: FastifyRequest): User {
  if (!req.user) throw new Error("Authentication hook was not installed");
  return req.user;
}
