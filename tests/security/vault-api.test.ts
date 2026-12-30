import { botFixture } from "../helpers/runtime-fixtures.js";
import Fastify from "fastify";
import cookie from "@fastify/cookie";
import { afterEach, expect, it, vi } from "vitest";
import { installAuth } from "../../src/server/auth.js";
import { Store } from "../../src/server/store.js";
import { loadConfig } from "../../src/server/config.js";
import { installVaultRoutes, nameRequesters } from "../../src/server/vault.js";
import { InvalidInput } from "../../src/shared/errors.js";
import { newOriginNeedsPassword } from "../../src/shared/vault.js";
import { fakeRuntime, signIn } from "../helpers/server.js";
import { errorHandler } from "../../src/server/http-error.js";
const origin = "https://vault.example.invalid";
const apps: ReturnType<typeof Fastify>[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
});
async function setup() {
  const app = Fastify({ logger: false });
  apps.push(app);
  const store = new Store(":memory:");
  await app.register(cookie);
  await installAuth(
    app,
    store,
    loadConfig({
      NODE_ENV: "production",
      APP_ORIGIN: origin,
      APP_DATABASE: ":memory:",
      GOOGLE_CLIENT_ID: "fixture",
      HOUSEHOLD_EMAILS: "one@example.invalid",
    }),
  );
  app.setErrorHandler(errorHandler({ production: true }));
  const vaultRequest = vi.fn(async () => ({ status: "ok" as const }));
  await installVaultRoutes(
    app,
    fakeRuntime({ listBots: async () => [botFixture()], vaultRequest }),
    { canManageHousehold: () => true },
  );
  app.addHook("onClose", async () => store.close());
  return { app, store, vaultRequest, headers: signIn(store, origin, "one") };
}
const canary = "vault-synthetic-password-DoNotLog";
const owner = { epoch: "native-epoch", sessionId: "canonical-session", method: "vault.save_login" };
it("captures secret answers without leaking them and rejects caller origin/result overrides", async () => {
  const s = await setup(),
    url = "/api/bots/shared/secure-requests/srq-example";
  const payload = { ...owner, identifier: "test@example.invalid", password: canary };
  for (const extra of [{ result: { value: canary } }, { cancel: false }, { actor: "two" }])
    expect(
      (
        await s.app.inject({
          method: "POST",
          url,
          headers: s.headers,
          payload: { ...payload, ...extra },
        })
      ).statusCode,
    ).toBe(400);
  expect(s.vaultRequest).not.toHaveBeenCalled();
  const response = await s.app.inject({ method: "POST", url, headers: s.headers, payload });
  expect(response.statusCode).toBe(200);
  expect(response.body).not.toContain(canary);
  expect(s.vaultRequest).toHaveBeenCalledWith({
    operation: "answer",
    profile: "shared",
    requestId: "srq-example",
    answer: payload,
    actor: "one",
  });
  expect(
    (
      await s.app.inject({
        method: "POST",
        url: "/api/bots/missing/secure-requests/srq-example",
        headers: s.headers,
        payload,
      })
    ).statusCode,
  ).toBe(404);
});
it("uses strict native management contracts and keeps unavailable/errors model blind", async () => {
  const s = await setup();
  const login = {
    label: "Login",
    origin: "https://site.example.invalid",
    identifierType: "email",
    identifier: "test@example.invalid",
    password: "  " + canary + "  ",
  };
  expect(
    (
      await s.app.inject({
        method: "POST",
        url: "/api/bots/shared/vault/logins",
        headers: s.headers,
        payload: login,
      })
    ).statusCode,
  ).toBe(200);
  expect(s.vaultRequest).toHaveBeenLastCalledWith({
    operation: "add_login",
    profile: "shared",
    canManageHousehold: true,
    login,
    actor: "one",
  });
  for (const bad of [
    "https://user:password@site.invalid",
    "https://site.invalid/login",
    "https://site.invalid/?token=secret",
  ])
    expect(
      (
        await s.app.inject({
          method: "POST",
          url: "/api/bots/shared/vault/logins",
          headers: s.headers,
          payload: { ...login, origin: bad },
        })
      ).statusCode,
    ).toBe(400);
  s.vaultRequest.mockRejectedValueOnce(Object.assign(new Error(canary), { statusCode: 409 }));
  const response = await s.app.inject({
    method: "POST",
    url: "/api/bots/shared/vault/logins",
    headers: s.headers,
    payload: login,
  });
  expect(response.statusCode).toBe(409);
  expect(response.body).not.toContain(canary);
  expect(s.vaultRequest).toHaveBeenCalledTimes(2);
});
it("tells the caller when a login moved to another website needs its password", async () => {
  const s = await setup();
  s.vaultRequest.mockRejectedValueOnce(new InvalidInput(newOriginNeedsPassword));
  const response = await s.app.inject({
    method: "PATCH",
    url: "/api/bots/shared/vault/logins/vault_1",
    headers: s.headers,
    payload: { origin: "https://moved.example.invalid" },
  });
  expect(response.statusCode).toBe(400);
  expect(response.json().error).toBe(newOriginNeedsPassword);
});
it("does not replay uncertain secret submission and rejects overlapping mutation", async () => {
  const s = await setup();
  let reject!: (error: Error) => void;
  s.vaultRequest.mockImplementationOnce(
    () =>
      new Promise((_resolve, no) => {
        reject = no;
      }),
  );
  const payload = {
    epoch: "native-epoch",
    sessionId: "canonical-session",
    method: "vault.code",
    value: "123456",
  };
  const request = {
    method: "POST" as const,
    url: "/api/bots/shared/secure-requests/srq-example",
    headers: s.headers,
    payload,
  };
  const first = s.app.inject(request);
  await vi.waitFor(() => expect(s.vaultRequest).toHaveBeenCalledOnce());
  expect((await s.app.inject(request)).statusCode).toBe(429);
  reject(new Error(canary));
  const response = await first;
  expect(response.statusCode).toBe(502);
  expect(response.body).not.toContain(canary);
  expect(s.vaultRequest).toHaveBeenCalledOnce();
});
it("forwards an explicit-origin answer with its destination and the signed-in member, never a client-chosen actor", async () => {
  const s = await setup(),
    url = "/api/bots/shared/secure-requests/srq-explicit";
  const payload = {
    ...owner,
    identifier: "kvm-admin",
    password: canary,
    origin: "https://kvm.example.invalid",
  };
  expect(
    (
      await s.app.inject({
        method: "POST",
        url,
        headers: s.headers,
        payload: { ...payload, actor: "two" },
      })
    ).statusCode,
  ).toBe(400);
  expect(
    (
      await s.app.inject({
        method: "POST",
        url,
        headers: s.headers,
        payload: { ...payload, origin: "x".repeat(2049) },
      })
    ).statusCode,
  ).toBe(400);
  expect(s.vaultRequest).not.toHaveBeenCalled();
  const response = await s.app.inject({ method: "POST", url, headers: s.headers, payload });
  expect(response.statusCode).toBe(200);
  expect(response.body).not.toContain(canary);
  expect(s.vaultRequest).toHaveBeenCalledWith({
    operation: "answer",
    profile: "shared",
    requestId: "srq-explicit",
    answer: payload,
    actor: "one",
  });
});
it("names only known requesters of explicit-origin logins", () => {
  const base = {
    epoch: "e",
    sessionId: "s",
    method: "vault.save_login" as const,
    origin: "https://kvm.example.invalid",
    site: "kvm.example.invalid",
  };
  const explicit = (id: string) => ({
    id,
    secure: {
      ...base,
      explicit: { label: "KVM", purpose: "Why", profile: "patch", requestedBy: { id } },
    },
  });
  const named = nameRequesters(
    [explicit("one"), explicit("ghost"), { id: "page", secure: base }, { id: "other" }],
    (id) => (id === "one" ? "One" : undefined),
  )!;
  expect(
    named.map(
      (item) =>
        (item.secure as { explicit?: { requestedBy?: unknown } } | undefined)?.explicit
          ?.requestedBy,
    ),
  ).toEqual([{ id: "one", name: "One" }, { id: "ghost" }, undefined, undefined]);
  expect(nameRequesters(undefined, () => "x")).toBeUndefined();
});
it("validates and forwards named secret add/remove routes without echoing secret values", async () => {
  const s = await setup();
  s.vaultRequest.mockResolvedValueOnce({ name: "API_TOKEN" } as never);
  const created = await s.app.inject({
    method: "POST",
    url: "/api/bots/shared/vault/secrets",
    headers: s.headers,
    payload: { name: "API_TOKEN", value: canary },
  });
  expect(created.statusCode).toBe(200);
  expect(created.body).not.toContain(canary);
  expect(s.vaultRequest).toHaveBeenLastCalledWith({
    operation: "add_secret",
    profile: "shared",
    canManageHousehold: true,
    secret: { name: "API_TOKEN", value: canary },
    actor: "one",
  });

  for (const badName of ["login:abc", "mcp:srv", "../escape", "has space", ""]) {
    expect(
      (
        await s.app.inject({
          method: "POST",
          url: "/api/bots/shared/vault/secrets",
          headers: s.headers,
          payload: { name: badName, value: canary },
        })
      ).statusCode,
    ).toBe(400);
  }

  s.vaultRequest.mockResolvedValueOnce({ removed: true } as never);
  const removed = await s.app.inject({
    method: "DELETE",
    url: "/api/bots/shared/vault/secrets/API_TOKEN",
    headers: s.headers,
  });
  expect(removed.statusCode).toBe(200);
  expect(s.vaultRequest).toHaveBeenLastCalledWith({
    operation: "remove_secret",
    profile: "shared",
    canManageHousehold: true,
    name: "API_TOKEN",
  });

  // Forwards explicit scope and canonical id query params, and rejects malformed id values.
  s.vaultRequest.mockResolvedValueOnce({ removed: true } as never);
  const removedById = await s.app.inject({
    method: "DELETE",
    url: "/api/bots/shared/vault/secrets/API_TOKEN?scope=bot&id=550e8400-e29b-41d4-a716-446655440000",
    headers: s.headers,
  });
  expect(removedById.statusCode).toBe(200);
  expect(s.vaultRequest).toHaveBeenLastCalledWith({
    operation: "remove_secret",
    profile: "shared",
    canManageHousehold: true,
    name: "API_TOKEN",
    scope: "bot",
    id: "550e8400-e29b-41d4-a716-446655440000",
  });

  for (const badId of ["", "../escape", "bad%20id"]) {
    expect(
      (
        await s.app.inject({
          method: "DELETE",
          url: `/api/bots/shared/vault/secrets/API_TOKEN?scope=bot&id=${badId}`,
          headers: s.headers,
        })
      ).statusCode,
    ).toBe(400);
  }
});
