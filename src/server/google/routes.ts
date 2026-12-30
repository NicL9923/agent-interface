/** The Google card's routes, and the address Google sends a person back to. */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { Conflict } from "../../shared/errors.js";
import { GOOGLE_SERVICES, type GoogleStatus } from "../../shared/google.js";
import { apiRoute } from "../api-route.js";
import { sessionHash, signedIn, stillSignedIn } from "../auth.js";
import type { Config } from "../config.js";
import { httpError } from "../http-error.js";
import { GOOGLE_FLOW_COOKIE, secureCookie } from "../sign-in.js";
import type { Store } from "../store.js";
import { GOOGLE_FLOW_TTL_MS, type GoogleConnections } from "./connections.js";
import { googleRedirectUri, googleSetup, redirectProblem } from "./setup.js";

const serviceParam = z.object({ service: z.enum(GOOGLE_SERVICES) });
const token = z.string().regex(/^[A-Za-z0-9_-]{20,128}$/);

const escapeHtml = (text: string) => text.replace(/[&<>"]/g, (char) => `&#${char.charCodeAt(0)};`);

/** Plain HTML with its own few styles: no script, nothing loaded, nothing echoed from the address. */
const page = (ok: boolean, message: string) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Google connection</title>
<style>:root{color-scheme:light dark}body{font:1rem/1.5 system-ui,sans-serif;max-width:34rem;margin:0 auto;padding:2rem 1.25rem}h1{font-size:1.5rem;line-height:1.25}a{display:inline-block;padding:.65rem 0;min-height:44px;box-sizing:border-box}p{overflow-wrap:anywhere}</style>
</head><body><main><h1>${ok ? "Connected" : "Not connected"}</h1><p>${escapeHtml(message)}</p><p><a href="/">Back to WildBots</a></p></main></body></html>`;

export function installGoogleRoutes(
  app: FastifyInstance,
  {
    config,
    store,
    google,
    canManageHousehold,
  }: {
    config: Config;
    store: Store;
    google: GoogleConnections;
    canManageHousehold: (req: FastifyRequest) => boolean;
  },
) {
  const redirectUri = googleRedirectUri(config.origin);
  const status = async (
    req: FastifyRequest,
    { force = false, message }: { force?: boolean; message?: string } = {},
  ): Promise<GoogleStatus> => {
    const userId = signedIn(req).id;
    const clientId = google.clientId();
    return {
      configured: Boolean(clientId),
      ...(canManageHousehold(req) ? { setup: googleSetup(config.origin, clientId) } : {}),
      hasPersonalAssistant: store.managedBots
        .listManagedBots()
        .some((bot) => !bot.shared && bot.ownerId === userId && !bot.archivedAt),
      services: await google.connections(userId, { force }),
      ...(message ? { message } : {}),
    };
  };
  const administrator = async (req: FastifyRequest) => {
    if (!canManageHousehold(req))
      throw httpError(403, "Only a household administrator can change the Google setup.");
  };

  apiRoute(app, "GET /google", {}, async (req) => {
    const { refresh } = z.object({ refresh: z.literal("1").optional() }).parse(req.query);
    return status(req, { force: refresh === "1" });
  });
  apiRoute(
    app,
    "PUT /google/client",
    {
      before: administrator,
      body: z
        .object({
          clientId: z.string().min(1).max(500),
          clientSecret: z.string().min(1).max(500),
        })
        .strict(),
    },
    async (req, input) => {
      await google.saveClient(input, signedIn(req).id);
      return status(req, { message: "Google is set up. Each person can now connect their own." });
    },
  );
  apiRoute(app, "DELETE /google/client", { before: administrator }, async (req) => {
    await google.removeClient();
    return status(req, { message: "Google setup removed. Everyone is disconnected." });
  });
  apiRoute(app, "POST /google/:service/connect", {}, async (req, _body, reply) => {
    const { service } = serviceParam.parse(req.params);
    const problem = redirectProblem(config.origin);
    if (problem) throw new Conflict(problem);
    const { url, cookie } = google.start(signedIn(req).id, service, {
      redirectUri,
      app: Boolean(req.nativeSessionHash),
      signIn: { session: sessionHash(req), live: () => stillSignedIn(store, config, req) },
    });
    // Lax, so it comes back with Google's redirect. It only ever reaches the callback.
    if (cookie)
      reply.setCookie(GOOGLE_FLOW_COOKIE.name, cookie, {
        httpOnly: true,
        secure: secureCookie(config),
        sameSite: "lax",
        path: GOOGLE_FLOW_COOKIE.path,
        maxAge: GOOGLE_FLOW_TTL_MS / 1000,
      });
    return { url };
  });
  apiRoute(app, "POST /google/:service/disconnect", {}, async (req) => {
    const { service } = serviceParam.parse(req.params);
    return status(req, { message: await google.disconnect(signedIn(req).id, service) });
  });
  apiRoute(
    app,
    "POST /google/finish",
    { body: z.object({ flowId: token, key: token }).strict() },
    async (req, input) =>
      status(req, {
        message: await google.finish(signedIn(req).id, sessionHash(req), input.flowId, input.key),
      }),
  );

  // Outside /api: Google sends the browser here without the app's sign-in. The single-use state,
  // and the cookie or the app's own return, decide what it may finish.
  app.get(GOOGLE_FLOW_COOKIE.path, async (req, reply) => {
    reply
      .header("Cache-Control", "no-store")
      .header("Referrer-Policy", "no-referrer")
      .header(
        "Content-Security-Policy",
        "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
      )
      .type("text/html; charset=utf-8");
    const query = z
      .object({
        state: token,
        code: z.string().max(10_000).optional(),
        error: z.string().max(200).optional(),
      })
      .safeParse(req.query);
    if (!query.success)
      return reply
        .code(400)
        .send(page(false, "That sign-in link is incomplete. Start again in WildBots."));
    const result = await google.handleCallback(
      {
        state: query.data.state,
        ...(query.data.code !== undefined ? { code: query.data.code } : {}),
        ...(query.data.error !== undefined ? { error: query.data.error } : {}),
      },
      req.cookies[GOOGLE_FLOW_COOKIE.name],
    );
    if (result.kind === "redirect") return reply.redirect(result.url);
    reply.clearCookie(GOOGLE_FLOW_COOKIE.name, { path: GOOGLE_FLOW_COOKIE.path });
    return reply.send(page(result.ok, result.message));
  });
}
