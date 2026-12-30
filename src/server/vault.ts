import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { apiRoute } from "./api-route.js";
import { signedIn } from "./auth.js";
import { assistantNotFoundError } from "./bot-access.js";
import type { Runtime } from "../shared/types.js";
import type {
  ProfileVault,
  SecureRequest,
  SecureRequestAnswer,
  VaultRequest,
} from "../shared/vault.js";
import { newOriginNeedsPassword, secureRequester } from "../shared/vault.js";
import { httpError } from "./http-error.js";
import { stripUndefined } from "./schemas.js";
const itemScope = z.enum(["bot", "owner", "household"]);
const method = z.enum(["vault.save_login", "vault.code", "secret"]);
const id = z.string().regex(/^[A-Za-z0-9_-]{1,200}$/);
const secretId = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9][A-Za-z0-9.:_-]{0,199}$/);
const secretName = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);
const text = z.string().min(1).max(20000);
const owner = { epoch: id, sessionId: id };
const answer = z.union([
  z.object({ ...owner, method, cancel: z.literal(true) }).strict(),
  z
    .object({
      ...owner,
      method: z.literal("vault.save_login"),
      identifier: z.string().trim().min(1).max(1000),
      password: text,
      origin: z.string().min(1).max(2048).optional(),
    })
    .strict(),
  z
    .object({
      ...owner,
      method: z.enum(["vault.code", "secret"]),
      value: text,
    })
    .strict(),
]);
const login = z
  .object({
    label: z.string().trim().min(1).max(200),
    origin: z
      .string()
      .trim()
      .pipe(z.url().max(2048))
      .refine((value) => {
        const url = new URL(value);
        return (
          ["https:", "http:"].includes(url.protocol) &&
          !url.username &&
          !url.password &&
          !url.search &&
          !url.hash &&
          (url.pathname === "/" || !url.pathname)
        );
      }),
    identifierType: z.enum(["email", "phone", "username"]),
    identifier: z.string().trim().min(1).max(1000),
    password: text,
    otpSecret: z.string().trim().max(4000).optional(),
    scope: itemScope.optional(),
  })
  .strict();
const loginUpdate = z
  .object({
    label: z.string().trim().min(1).max(200).optional(),
    origin: login.shape.origin.optional(),
    identifierType: z.enum(["email", "phone", "username"]).optional(),
    identifier: z.string().trim().min(1).max(1000).optional(),
    password: text.optional(),
    otpSecret: z.string().trim().max(4000).optional(),
    clearOtp: z.boolean().optional(),
    scope: itemScope.optional(),
  })
  .strict();
const secretInput = z
  .object({
    name: secretName,
    value: text,
    scope: itemScope.optional(),
  })
  .strict();
export async function installVaultRoutes(
  app: FastifyInstance,
  runtime: Runtime,
  { canManageHousehold }: { canManageHousehold: (req: FastifyRequest) => boolean },
) {
  const assertHouseholdWrite = (req: FastifyRequest, requested?: "bot" | "owner" | "household") => {
    if (requested === "household" && !canManageHousehold(req)) {
      throw httpError(
        403,
        "Only a household integration administrator can change household vault entries.",
      );
    }
  };
  const busy = new Set<string>();
  async function request(userId: string, input: VaultRequest) {
    if (!(await runtime.listBots()).some((bot) => bot.id === input.profile))
      throw assistantNotFoundError();
    if (!runtime.vaultRequest)
      throw httpError(409, "This runtime does not support secure credentials.");
    const key = userId + ":" + input.profile;
    if (input.operation !== "overview" && busy.has(key))
      throw httpError(429, "A credential operation is already running. Wait for it to finish.");
    if (input.operation !== "overview") busy.add(key);
    try {
      return await runtime.vaultRequest(input);
    } catch (error) {
      // Secret-bearing operations never forward exception text, even in development.
      const { statusCode: status, message } = error as { statusCode?: number; message?: string };
      if (message === newOriginNeedsPassword) throw httpError(400, newOriginNeedsPassword);
      if (status === 403)
        throw httpError(
          403,
          "Only a household integration administrator can change household vault entries.",
        );
      throw httpError(
        status && [400, 404, 409, 429].includes(status) ? status : 502,
        status === 409
          ? "This credential request changed or is unavailable. Refresh and review it before continuing."
          : "WildBots could not confirm this credential operation. Refresh its status before trying again.",
      );
    } finally {
      if (input.operation !== "overview") busy.delete(key);
    }
  }
  const botId = (req: { params: unknown }) => z.object({ id }).loose().parse(req.params).id;
  apiRoute(
    app,
    "GET /bots/:id/vault",
    {},
    (req) =>
      request(signedIn(req).id, {
        operation: "overview",
        profile: botId(req),
        canManageHousehold: canManageHousehold(req),
      }) as Promise<ProfileVault>,
  );
  apiRoute(app, "POST /bots/:id/vault/logins", { body: login }, (req, body) => {
    assertHouseholdWrite(req, body.scope);
    return request(signedIn(req).id, {
      operation: "add_login",
      profile: botId(req),
      login: stripUndefined(body),
      actor: signedIn(req).id,
      canManageHousehold: canManageHousehold(req),
    });
  });
  apiRoute(app, "PATCH /bots/:id/vault/logins/:itemId", { body: loginUpdate }, (req, body) => {
    assertHouseholdWrite(req, body.scope);
    return request(signedIn(req).id, {
      operation: "update_login",
      profile: botId(req),
      itemId: z.object({ itemId: id }).loose().parse(req.params).itemId,
      login: stripUndefined(body),
      actor: signedIn(req).id,
      canManageHousehold: canManageHousehold(req),
    });
  });
  apiRoute(app, "DELETE /bots/:id/vault/logins/:itemId", {}, (req) => {
    const params = z.object({ id, itemId: id }).strict().parse(req.params);
    const query = z
      .object({ scope: itemScope.optional() })
      .strict()
      .parse(req.query ?? {});
    assertHouseholdWrite(req, query.scope);
    return request(signedIn(req).id, {
      operation: "remove_login",
      profile: params.id,
      itemId: params.itemId,
      ...(query.scope ? { scope: query.scope } : {}),
      canManageHousehold: canManageHousehold(req),
    });
  });
  apiRoute(app, "POST /bots/:id/vault/secrets", { body: secretInput }, (req, body) => {
    assertHouseholdWrite(req, body.scope);
    return request(signedIn(req).id, {
      operation: "add_secret",
      profile: botId(req),
      secret: stripUndefined(body),
      actor: signedIn(req).id,
      canManageHousehold: canManageHousehold(req),
    });
  });
  apiRoute(app, "DELETE /bots/:id/vault/secrets/:name", {}, (req) => {
    const params = z.object({ id, name: secretName }).strict().parse(req.params);
    const query = z
      .object({ scope: itemScope.optional(), id: secretId.optional() })
      .strict()
      .parse(req.query ?? {});
    assertHouseholdWrite(req, query.scope);
    return request(signedIn(req).id, {
      operation: "remove_secret",
      profile: params.id,
      name: params.name,
      ...(query.id ? { id: query.id } : {}),
      ...(query.scope ? { scope: query.scope } : {}),
      canManageHousehold: canManageHousehold(req),
    });
  });
  apiRoute(app, "POST /bots/:id/secure-requests/:requestId", { body: answer }, (req, body) => {
    const params = z.object({ id, requestId: id }).strict().parse(req.params);
    const payload: SecureRequestAnswer = stripUndefined(body);
    // The runtime binds a login the assistant asked for by address to the member whose task asked.
    return request(signedIn(req).id, {
      operation: "answer",
      profile: params.id,
      requestId: params.requestId,
      answer: payload,
      actor: signedIn(req).id,
    }) as Promise<{ status: "ok" | "expired" }>;
  });
}
/** Names the member who owns each request, for its card. An unknown member stays unnamed. */
export function nameRequesters<T extends { secure?: SecureRequest }>(
  attention: T[] | undefined,
  name: (id: string) => string | undefined,
) {
  return attention?.map((item) => {
    const secure = item.secure;
    const requester = secureRequester(secure);
    if (!secure || !requester) return item;
    const known = name(requester.id);
    const requestedBy = { id: requester.id, ...(known ? { name: known } : {}) };
    return {
      ...item,
      secure:
        secure.method !== "vault.save_login"
          ? { ...secure, requestedBy }
          : secure.explicit
            ? { ...secure, explicit: { ...secure.explicit, requestedBy } }
            : secure,
    };
  });
}
