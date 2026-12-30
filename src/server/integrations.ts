import { createHash, randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { Runtime } from "../shared/types.js";
import type {
  IntegrationCatalog,
  IntegrationConnection,
  IntegrationFlow,
  IntegrationRequest,
  IntegrationSignInReturn,
} from "../shared/integrations.js";
import { apiRoute } from "./api-route.js";
import { signedIn } from "./auth.js";
import { httpError } from "./http-error.js";
import { INTEGRATION_FLOW_COOKIE } from "./sign-in.js";
import { stripUndefined } from "./schemas.js";
const profile = z.string().regex(/^[A-Za-z0-9_-]{1,200}$/);
const scope = z.enum(["bot", "owner", "household"]);
const fields = z.record(z.string().max(100), z.string().max(20000));
/** The app opens sign-in where the answer can come back to it. */
const appReturn = z.boolean().optional();
const body = z.object({ profile, fields: fields.optional(), scope: scope.optional() }).strict();
const connectBody = body.extend({ appReturn });
const page = (title: string, detail: string) =>
  `<!doctype html><title>MCP connection</title><h1>${title}</h1><p>${detail}</p>`;
export async function installIntegrationsRoutes(
  app: FastifyInstance,
  runtime: Runtime,
  options: {
    origin: string;
    /** Whether cookies are sent over HTTPS only. */
    secureCookies: boolean;
    canManage: (req: FastifyRequest) => boolean;
    visible?: (botId: string, userId: string) => boolean;
    /** Returns true when the signed-in user owns this personal assistant, allowing non-household writes. */
    isPersonalOwned?: (botId: string, userId: string) => boolean;
  },
) {
  const request = async (input: IntegrationRequest) => {
    if (!runtime.integrationRequest)
      throw httpError(409, "Integrations are unavailable on this runtime.");
    return runtime.integrationRequest(input);
  };
  /** Starts what may be a browser sign-in, tied to the browser or app that asked. */
  const starting = async <T extends { status?: string; url?: string }>(
    req: FastifyRequest,
    reply: FastifyReply,
    returnsToApp: boolean | undefined,
    start: (signInReturn: IntegrationSignInReturn) => Promise<T>,
  ): Promise<T> => {
    if (req.nativeSessionHash) return start({ to: returnsToApp ? "app" : "person" });
    const key = randomBytes(32).toString("base64url");
    const result = await start({
      to: "browser",
      keyHash: createHash("sha256").update(key).digest("base64url"),
    });
    // Lax, so it comes back with the provider's redirect. It only ever reaches the callback.
    if (result.status === "pending" && result.url)
      reply.setCookie(INTEGRATION_FLOW_COOKIE.name, key, {
        httpOnly: true,
        secure: options.secureCookies,
        sameSite: "lax",
        path: INTEGRATION_FLOW_COOKIE.path,
        maxAge: 10 * 60,
      });
    return result;
  };
  const canManageProfile = (
    req: FastifyRequest,
    botId: string,
    requestedScope?: "bot" | "owner" | "household",
  ) => {
    if (options.canManage(req)) return true;
    if (requestedScope === "household") return false;
    const userId = req.user ? signedIn(req).id : undefined;
    return Boolean(userId && options.isPersonalOwned?.(botId, userId));
  };
  const manage = (
    req: FastifyRequest,
    botId?: string,
    requestedScope?: "bot" | "owner" | "household",
  ) => {
    if (botId && canManageProfile(req, botId, requestedScope)) return;
    if (!options.canManage(req))
      throw httpError(
        403,
        "Only a household integration administrator can change shared connections.",
      );
  };
  const filterVisibility = <T>(result: T, req: FastifyRequest): T => {
    const userId = req.user ? signedIn(req).id : undefined;
    if (!options.visible || !userId || !result || typeof result !== "object") return result;
    const filterIds = (ids: string[]) => ids.filter((id) => options.visible!(id, userId));
    if (
      "connections" in result &&
      Array.isArray((result as { connections?: unknown }).connections)
    ) {
      const catalog = result as unknown as IntegrationCatalog;
      return {
        ...catalog,
        connections: catalog.connections.map((item) => ({
          ...item,
          botIds: filterIds(item.botIds),
        })),
      } as unknown as T;
    }
    if ("botIds" in result && Array.isArray((result as { botIds?: unknown }).botIds)) {
      const conn = result as unknown as IntegrationConnection;
      return { ...conn, botIds: filterIds(conn.botIds) } as unknown as T;
    }
    return result;
  };
  apiRoute(app, "GET /integrations", {}, async (req) => {
    const { profile: selectedProfile, refresh } = z
      .object({ profile, refresh: z.literal("1").optional() })
      .strict()
      .parse(req.query);
    const catalog = filterVisibility(
      (await request({
        operation: "list",
        profile: selectedProfile,
        canManageHousehold: options.canManage(req),
        ...(refresh === "1" ? { refresh: true } : {}),
      })) as IntegrationCatalog,
      req,
    );
    const householdAdmin = options.canManage(req);
    const personalAllowed = canManageProfile(req, selectedProfile, "bot");
    return {
      ...catalog,
      canManage: householdAdmin || personalAllowed,
      ...(personalAllowed && !householdAdmin ? { canManageHousehold: false } : {}),
    };
  });
  const idParam = z.object({ id: z.string().regex(/^[A-Za-z0-9_:.-]{1,200}$/) });
  const integrationAction = async (
    operation: "check" | "connect" | "disconnect",
    req: FastifyRequest,
    input: z.output<typeof body>,
    signInReturn?: IntegrationSignInReturn,
  ) => {
    if (operation !== "check") manage(req, input.profile, input.scope);
    const id = idParam.parse(req.params).id;
    const redirectUri = `${options.origin}/integrations/mcp/callback`;
    return filterVisibility(
      await request({
        operation,
        id,
        ...stripUndefined(input),
        canManageHousehold: options.canManage(req),
        redirectUri,
        ...(signInReturn ? { signInReturn } : {}),
      }),
      req,
    );
  };
  apiRoute(
    app,
    "POST /integrations/:id/check",
    { body },
    async (req, input) =>
      integrationAction("check", req, input) as Promise<
        IntegrationConnection | IntegrationFlow | IntegrationCatalog | { ok: true }
      >,
  );
  apiRoute(
    app,
    "POST /integrations/:id/connect",
    { body: connectBody },
    async (req, { appReturn: returnsToApp, ...input }, reply) =>
      starting(
        req,
        reply,
        returnsToApp,
        (signInReturn) =>
          integrationAction("connect", req, input, signInReturn) as Promise<
            IntegrationFlow | IntegrationConnection
          >,
      ),
  );
  apiRoute(
    app,
    "POST /integrations/:id/disconnect",
    { body },
    async (req, input) =>
      integrationAction("disconnect", req, input) as Promise<
        IntegrationConnection | IntegrationFlow | { ok: true }
      >,
  );
  apiRoute(
    app,
    "POST /integrations/mcp",
    {
      body: z
        .object({
          profile,
          name: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/),
          url: z.url().max(2048),
          auth: z.enum(["none", "bearer", "oauth"]),
          token: z.string().min(1).max(20000).optional(),
          scope: scope.optional(),
          oauthScopes: z.string().max(1000).optional(),
          clientId: z.string().max(500).optional(),
          clientSecret: z.string().max(2000).optional(),
          appReturn,
        })
        .strict(),
    },
    async (req, { profile: selected, appReturn: returnsToApp, ...mcp }, reply) => {
      manage(req, selected, mcp.scope);
      const result = await starting(
        req,
        reply,
        returnsToApp,
        (signInReturn) =>
          request({
            operation: "add_mcp",
            profile: selected,
            mcp: stripUndefined(mcp),
            ...(mcp.scope ? { scope: mcp.scope } : {}),
            canManageHousehold: options.canManage(req),
            redirectUri: `${options.origin}/integrations/mcp/callback`,
            signInReturn,
          }) as Promise<IntegrationConnection | IntegrationFlow>,
      );
      return filterVisibility(result, req) as
        | IntegrationConnection
        | IntegrationFlow
        | IntegrationCatalog
        | { ok: true };
    },
  );
  apiRoute(app, "GET /integrations/flows/:flowId", {}, async (req) => {
    const selectedProfile = z.object({ profile }).strict().parse(req.query).profile;
    manage(req, selectedProfile, "bot");
    return request({
      operation: "flow",
      profile: selectedProfile,
      canManageHousehold: options.canManage(req),
      flowId: z.object({ flowId: z.string().regex(/^[A-Za-z0-9_-]{20,128}$/) }).parse(req.params)
        .flowId,
    }) as Promise<IntegrationFlow>;
  });
  apiRoute(app, "DELETE /integrations/flows/:flowId", {}, async (req) => {
    const selectedProfile = z.object({ profile }).strict().parse(req.query).profile;
    manage(req, selectedProfile, "bot");
    return request({
      operation: "cancel",
      profile: selectedProfile,
      canManageHousehold: options.canManage(req),
      flowId: z.object({ flowId: z.string().regex(/^[A-Za-z0-9_-]{20,128}$/) }).parse(req.params)
        .flowId,
    }) as Promise<IntegrationFlow>;
  });
  apiRoute(
    app,
    "POST /integrations/flows/:flowId/callback",
    {
      body: z.object({ profile, callbackUrl: z.url().max(20000) }).strict(),
    },
    async (req, input) => {
      manage(req, input.profile, "bot");
      return request({
        operation: "callback",
        ...input,
        canManageHousehold: options.canManage(req),
        flowId: z.object({ flowId: z.string().regex(/^[A-Za-z0-9_-]{20,128}$/) }).parse(req.params)
          .flowId,
      }) as Promise<IntegrationFlow>;
    },
  );
  // Custom MCP OAuth providers return here without app authentication. State is single-use and
  // bound to the pending PKCE flow, and no token is echoed. Only the browser that started finishes
  // here; the runtime says where any other answer goes.
  app.get(INTEGRATION_FLOW_COOKIE.path, async (req, reply) => {
    const query = z
      .object({
        state: z.string().min(20).max(200),
        code: z.string().max(10000).optional(),
        iss: z.string().max(2048).optional(),
        error: z.string().max(200).optional(),
        error_description: z.string().max(1000).optional(),
      })
      .parse(req.query);
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) params.set(key, value);
    }
    const browserKey = req.cookies[INTEGRATION_FLOW_COOKIE.name];
    const result = (await request({
      operation: "return",
      profile: "default",
      // Nobody is signed in here.
      canManageHousehold: false,
      callbackUrl: `${options.origin}/integrations/mcp/callback?${params}`,
      ...(browserKey !== undefined ? { browserKey } : {}),
    })) as IntegrationFlow;
    reply.header("Cache-Control", "no-store").header("Referrer-Policy", "no-referrer");
    if (result?.status === "pending" && result.url) return reply.redirect(result.url);
    if (result?.status === "approved" || result?.status === "error")
      reply.clearCookie(INTEGRATION_FLOW_COOKIE.name, { path: INTEGRATION_FLOW_COOKIE.path });
    return reply
      .header("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'")
      .type("text/html")
      .send(
        result?.status === "approved"
          ? page("Authorization received", "You can close this tab and return to WildBots.")
          : result?.status === "pending"
            ? page(
                "One more step",
                "If you started this sign-in, copy this page's address and paste it into Integrations in WildBots to finish. If you did not, close this tab.",
              )
            : page(
                "Authorization could not be completed",
                "Return to WildBots to review the connection status and try again.",
              ),
      );
  });
}
