import { randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { expect } from "vitest";
import { hash } from "../../src/server/auth.js";
import type { Store } from "../../src/server/store.js";
export { fakeRuntime } from "./fake-runtime.js";

/** Request headers for a household member with a session written straight to the store. */
export function signIn(
  store: Store,
  origin: string,
  id: string,
  options: { email?: string; csrf?: string; now?: number; confirmed?: boolean } = {},
) {
  store.accounts.user({ id, name: id, email: options.email ?? `${id}@example.invalid` });
  const token = randomBytes(32).toString("hex"),
    csrf = options.csrf ?? randomBytes(32).toString("hex");
  const now = options.now ?? Date.now();
  store.accounts.session(hash(token), id, csrf, now + 600_000);
  if (options.confirmed) store.accounts.confirmSession(hash(token), now);
  return { origin, cookie: `session=${token}`, "x-csrf-token": csrf };
}

/** Request headers for a member signed in through local development sign-in. */
export async function localLogin(app: FastifyInstance, origin: string, member = "one") {
  const result = await app.inject({
    method: "POST",
    url: "/api/auth/local",
    headers: { origin },
    payload: { member },
  });
  expect(result.statusCode).toBe(200);
  const sessionCookie = result.cookies[0];
  expect(sessionCookie).toBeDefined();
  return {
    origin,
    cookie: `session=${sessionCookie!.value}`,
    "x-csrf-token": result.json().csrfToken as string,
  };
}
