import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  CREDENTIAL_SOURCES,
  CREDENTIAL_VENDORS,
  MAX_ACCOUNT_LABEL,
  NATIVE_HARNESS_KINDS,
} from "../shared/harness.js";
import { apiRoute } from "./api-route.js";
import { signedIn } from "./auth.js";
import { httpError } from "./http-error.js";
import type { ProviderAccountActor, ProviderAccountsService } from "./provider-accounts.js";
import { requireUpdateAdmin } from "./provider-update-batch.js";
import {
  API_KEY_MAX_LENGTH,
  API_KEY_MIN_LENGTH,
  ENV_VAR_NAME_PATTERN,
} from "./provider-methods.js";
import { IMAGE_ROUTES } from "../shared/provider-accounts.js";
import { botInput, stripUndefined } from "./schemas.js";

const accountId = z.object({ id: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/) });
const flowId = z.object({
  flowId: z.string().regex(/^[A-Za-z0-9_-]{20,128}$/),
});
// Keys are write-only: they arrive here, go to the vault, and never return or reach a log line.
const apiKey = z
  .string()
  .trim()
  .min(API_KEY_MIN_LENGTH)
  .max(API_KEY_MAX_LENGTH)
  .refine((value) => !/\s/.test(value), "API key must not contain whitespace.");
const label = z.string().trim().min(1).max(MAX_ACCOUNT_LABEL);
const createBody = z
  .object({
    harness: z.enum(NATIVE_HARNESS_KINDS),
    source: z.enum(CREDENTIAL_SOURCES),
    scope: z.enum(["personal", "household"]),
    label: label.optional(),
    vendor: z.enum(CREDENTIAL_VENDORS).optional(),
    apiKey: apiKey.optional(),
    envVar: z.string().trim().min(1).max(128).regex(ENV_VAR_NAME_PATTERN).optional(),
    useHostHome: z.boolean().optional(),
    forShared: z.boolean().optional(),
  })
  .strict();
// Write-only, like a key: the code goes to the waiting CLI and nowhere else.
const codeBody = z.object({ code: z.string().max(4096) }).strict();
const updateBody = z.object({ label: label.optional(), apiKey: apiKey.optional() }).strict();

/**
 * `/api/provider-accounts*`: model provider sign-ins and API keys. Every route needs a signed-in
 * person, and the auth hook checks origin and CSRF on every write. Household accounts and host
 * keys need an integration admin.
 */
export function installProviderAccountRoutes(
  app: FastifyInstance,
  options: {
    service?: ProviderAccountsService;
    canManageHousehold: (req: FastifyRequest) => boolean;
  },
) {
  const actor = (req: FastifyRequest): ProviderAccountActor => ({
    userId: signedIn(req).id,
    canManageHousehold: options.canManageHousehold(req),
  });
  const service = () => {
    if (!options.service)
      throw httpError(409, "Provider accounts need the native harness runtime.");
    return options.service;
  };

  apiRoute(app, "GET /provider-accounts/updates", {}, async (req) => {
    const viewer = actor(req);
    if (options.service) return options.service.providerUpdates(viewer);
    // Home checks every runtime, including those with no installed harnesses to manage.
    requireUpdateAdmin(viewer);
    return { methods: [] };
  });
  apiRoute(app, "POST /provider-accounts/updates", {}, async (req) =>
    service().updateAllProviders(actor(req)),
  );
  apiRoute(app, "GET /provider-accounts", {}, async (req) => {
    const { refresh } = z
      .object({ refresh: z.literal("1").optional() })
      .strict()
      .parse(req.query);
    return service().listOverview(actor(req), { refresh: refresh === "1" });
  });
  apiRoute(app, "POST /provider-accounts", { body: createBody }, async (req, body) =>
    service().createAccount(actor(req), stripUndefined(body)),
  );
  apiRoute(
    app,
    "PATCH /provider-accounts/routing",
    {
      body: z
        .strictObject({
          fallbacks: botInput.shape.fallbacks,
          images: z.enum(IMAGE_ROUTES).optional(),
        })
        .refine((item) => item.images !== undefined || item.fallbacks !== undefined),
    },
    async (req, body) => service().updateRouting(actor(req), stripUndefined(body)),
  );
  apiRoute(app, "PATCH /provider-accounts/:id", { body: updateBody }, async (req, body) =>
    service().updateAccount(actor(req), accountId.parse(req.params).id, stripUndefined(body)),
  );
  apiRoute(app, "DELETE /provider-accounts/:id", {}, async (req) => {
    await service().deleteAccount(actor(req), accountId.parse(req.params).id);
    return { ok: true as const };
  });
  apiRoute(app, "POST /provider-accounts/:id/check", {}, async (req) =>
    service().checkAccount(actor(req), accountId.parse(req.params).id),
  );
  apiRoute(app, "POST /provider-accounts/:id/sign-in", {}, async (req) =>
    service().startSignIn(actor(req), accountId.parse(req.params).id),
  );
  apiRoute(app, "POST /provider-accounts/:id/sign-out", {}, async (req) =>
    service().signOut(actor(req), accountId.parse(req.params).id),
  );
  apiRoute(app, "POST /provider-accounts/providers/:harness/update", {}, async (req) => {
    const { harness } = z.object({ harness: z.enum(NATIVE_HARNESS_KINDS) }).parse(req.params);
    return service().updateProvider(actor(req), harness);
  });
  apiRoute(app, "GET /provider-accounts/flows/:flowId", {}, async (req) =>
    service().getFlow(actor(req), flowId.parse(req.params).flowId),
  );
  apiRoute(
    app,
    "POST /provider-accounts/flows/:flowId/code",
    { body: codeBody },
    async (req, body) =>
      service().submitCode(actor(req), flowId.parse(req.params).flowId, body.code),
  );
  apiRoute(app, "DELETE /provider-accounts/flows/:flowId", {}, async (req) =>
    service().cancelFlow(actor(req), flowId.parse(req.params).flowId),
  );
}
