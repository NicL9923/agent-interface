import { capabilitiesFixture } from "./helpers/runtime-fixtures.js";
import { afterEach, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app.js";
import { loadConfig } from "../src/server/config.js";
import { defaultPreferences } from "../src/shared/types.js";
import { fakeRuntime, signIn } from "./helpers/server.js";

const origin = "https://app.example.invalid";
const apps: Awaited<ReturnType<typeof createApp>>["app"][] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
});
async function setup() {
  const config = loadConfig({
    NODE_ENV: "production",
    APP_ORIGIN: origin,
    APP_DATABASE: ":memory:",
    GOOGLE_CLIENT_ID: "fixture-client",
    HOUSEHOLD_EMAILS: "one@example.invalid,two@example.invalid",
  });
  const modelOptions = vi.fn(async () => ({
    providers: [],
    provider: "saved-provider",
    model: "saved-model",
  }));
  const inferenceSettings = vi.fn(async () => ({
    reasoning: "high" as const,
    speed: "normal" as const,
  }));
  const runtime = fakeRuntime({
    inferenceSettings,
    // The access gate admits only an assistant the roster lists.
    listBots: async () => [
      { id: "house", name: "House", model: "test", shared: true, activity: "idle" as const },
    ],
    capabilities: async () => capabilitiesFixture({ botConfiguration: { supported: true } }),
    modelOptions,
    close: async () => {},
  });
  const result = await createApp(config, runtime, { background: false });
  apps.push(result.app);
  return {
    ...result,
    runtime,
    modelOptions,
    inferenceSettings,
    one: signIn(result.store, origin, "one"),
    two: signIn(result.store, origin, "two"),
  };
}

it("requires sign-in for the scoped model catalog and explains unsupported Hermes installations", async () => {
  const s = await setup();
  expect((await s.app.inject("/api/models?botId=house")).statusCode).toBe(401);
  expect(s.modelOptions).not.toHaveBeenCalled();
  expect((await s.app.inject({ url: "/api/models?botId=house", headers: s.one })).json()).toEqual({
    providers: [],
    provider: "saved-provider",
    model: "saved-model",
  });
  expect(s.modelOptions).toHaveBeenCalledExactlyOnceWith("house", { userId: "one" });
  delete s.runtime.modelOptions;
  expect((await s.app.inject({ url: "/api/models", headers: s.one })).statusCode).toBe(409);
});

it("passes the all-harness scope, a pending harness, an account and a refresh with the signed-in person", async () => {
  const s = await setup();
  await s.app.inject({ url: "/api/models?scope=all&refresh=1", headers: s.two });
  expect(s.modelOptions).toHaveBeenLastCalledWith(undefined, {
    scope: "all",
    harness: undefined,
    credentialId: undefined,
    refresh: true,
    userId: "two",
  });
  await s.app.inject({
    url: "/api/models?botId=house&harness=codex&credentialId=acct_1&shared=1",
    headers: s.one,
  });
  expect(s.modelOptions).toHaveBeenLastCalledWith("house", {
    scope: undefined,
    harness: "codex",
    credentialId: "acct_1",
    shared: true,
    refresh: false,
    userId: "one",
  });
  for (const query of [
    "scope=everything",
    "refresh=yes",
    "shared=yes",
    `harness=${"x".repeat(65)}`,
  ])
    expect((await s.app.inject({ url: `/api/models?${query}`, headers: s.one })).statusCode).toBe(
      400,
    );
});

it("keeps model favorites per user and preserves unrelated preferences including older-client updates", async () => {
  const s = await setup();
  s.store.personalState.savePreferences("one", {
    ...defaultPreferences,
    theme: "dark",
    favorites: ["assistant"],
  });
  const modelFavorites = [{ provider: "subscription", model: "actual-model" }];
  expect(
    (
      await s.app.inject({
        method: "PUT",
        url: "/api/preferences/models",
        headers: s.one,
        payload: { modelFavorites },
      })
    ).json(),
  ).toEqual({ modelFavorites });
  expect(s.store.personalState.preferences("one")).toMatchObject({
    theme: "dark",
    favorites: ["assistant"],
    modelFavorites,
  });
  expect(s.store.personalState.preferences("two").modelFavorites).toBeUndefined();
  expect(
    (
      await s.app.inject({
        method: "PATCH",
        url: "/api/preferences",
        headers: s.one,
        payload: { ...defaultPreferences, theme: "light" },
      })
    ).statusCode,
  ).toBe(200);
  expect(s.store.personalState.preferences("one")).toMatchObject({
    theme: "light",
    modelFavorites,
  });
});

it("rejects favorite writes without Origin/CSRF and validates bounded provider/model pairs", async () => {
  const s = await setup(),
    request = {
      method: "PUT" as const,
      url: "/api/preferences/models",
      payload: { modelFavorites: [] },
    };
  expect((await s.app.inject(request)).statusCode).toBe(401);
  for (const headers of [
    { cookie: s.one.cookie, origin },
    { ...s.one, origin: "https://other.invalid" },
  ])
    expect((await s.app.inject({ ...request, headers })).statusCode).toBe(403);
  expect(
    (
      await s.app.inject({
        ...request,
        headers: s.one,
        payload: { modelFavorites: [{ provider: "", model: "model" }] },
      })
    ).statusCode,
  ).toBe(400);
  expect(
    (
      await s.app.inject({
        ...request,
        headers: s.one,
        payload: { modelFavorites: [], userId: "two" },
      })
    ).statusCode,
  ).toBe(400);
  expect(s.store.personalState.preferences("one").modelFavorites).toBeUndefined();
});

it("protects inference settings with sign-in and CSRF and only accepts native reasoning and tier values", async () => {
  const s = await setup();
  const url = "/api/bots/house/inference";
  expect((await s.app.inject(url)).statusCode).toBe(401);
  expect((await s.app.inject({ url, headers: s.one })).json()).toEqual({
    reasoning: "high",
    speed: "normal",
  });
  expect(s.inferenceSettings).toHaveBeenCalledWith("house");
  const request = { method: "PATCH" as const, url, payload: { reasoning: "ultra" } };
  expect(
    (await s.app.inject({ ...request, headers: { origin, cookie: s.one.cookie } })).statusCode,
  ).toBe(403);
  for (const payload of [
    { reasoning: "unknown" },
    { speed: "turbo" },
    { speed: "cold" },
    { speed: "AUTO" },
    {},
    { scope: "global", reasoning: "low" },
  ])
    expect((await s.app.inject({ ...request, headers: s.one, payload })).statusCode).toBe(400);
  expect(s.inferenceSettings).toHaveBeenCalledTimes(1);
  expect((await s.app.inject({ ...request, headers: s.one })).statusCode).toBe(200);
  expect(s.inferenceSettings).toHaveBeenLastCalledWith("house", { reasoning: "ultra" });
  expect(
    (await s.app.inject({ ...request, headers: s.one, payload: { speed: "auto" } })).statusCode,
  ).toBe(200);
  expect(s.inferenceSettings).toHaveBeenLastCalledWith("house", { speed: "auto" });
  delete s.runtime.inferenceSettings;
  expect((await s.app.inject({ url, headers: s.one })).statusCode).toBe(409);
});

it("reports an unavailable capability before judging the request body", async () => {
  const s = await setup();
  s.runtime.capabilities = async () =>
    ({ botConfiguration: { supported: false, reason: "Bot settings are off." } }) as never;
  const refused = await s.app.inject({
    method: "PATCH",
    url: "/api/bots/house/inference",
    headers: s.one,
    payload: {},
  });
  expect([refused.statusCode, refused.json().error]).toEqual([409, "Bot settings are off."]);
  expect(s.inferenceSettings).not.toHaveBeenCalled();
});

it("saves the chat style per person, rejects unknown values by field and keeps them through an older client's save", async () => {
  const s = await setup();
  const save = (payload: object) =>
    s.app.inject({ method: "PATCH", url: "/api/preferences", headers: s.one, payload });
  const saved = await save({ ...defaultPreferences, chatStyle: "classic", ownBubble: "solid" });
  expect(saved.json()).toMatchObject({ chatStyle: "classic", ownBubble: "solid" });
  expect(s.store.personalState.preferences("two").chatStyle).toBeUndefined();
  for (const [field, value] of [
    ["chatStyle", "compact"],
    ["chatStyle", null],
    ["ownBubble", "bold"],
    ["ownBubble", 1],
  ] as const) {
    const refused = await save({ ...defaultPreferences, [field]: value });
    expect(refused.statusCode).toBe(400);
    expect(refused.json().details.map((detail: { path: string[] }) => detail.path)).toEqual([
      [field],
    ]);
  }
  // A client that predates both fields omits them, which keeps the saved choice.
  expect((await save({ ...defaultPreferences, theme: "dark" })).json()).toMatchObject({
    theme: "dark",
    chatStyle: "classic",
    ownBubble: "solid",
  });
  // Sending the default explicitly is how a person goes back to it.
  expect(
    (await save({ ...defaultPreferences, chatStyle: "bubbles", ownBubble: "tint" })).json(),
  ).toMatchObject({ chatStyle: "bubbles", ownBubble: "tint" });
});
