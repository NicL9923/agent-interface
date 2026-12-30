import { afterEach, expect, it } from "vitest";
import { createApp } from "../../src/server/app.js";
import { loadConfig } from "../../src/server/config.js";
import { defaultPreferences } from "../../src/shared/types.js";
import { fakeRuntime, signIn } from "../helpers/server.js";

const origin = "https://app.example.invalid";
const apps: Awaited<ReturnType<typeof createApp>>["app"][] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
});

it("returns registered topic channels in GET /api/bootstrap", async () => {
  const config = loadConfig({
    NODE_ENV: "production",
    APP_ORIGIN: origin,
    APP_DATABASE: ":memory:",
    GOOGLE_CLIENT_ID: "fixture-client",
    HOUSEHOLD_EMAILS: "admin@example.invalid",
  });
  const runtime = fakeRuntime({
    close: async () => {},
    status: async () => ({ connected: true }),
    capabilities: async () =>
      ({
        avatarMetadata: { supported: false },
        chat: { supported: true },
      }) as never,
    listBots: async () => [
      {
        id: "main-bot",
        name: "Main",
        shared: false,
        ownerId: "admin",
        model: "test",
        activity: "idle",
      },
      {
        id: "main-bot-taxes",
        name: "Taxes",
        shared: false,
        ownerId: "admin",
        model: "test",
        activity: "idle",
      },
    ],
  });
  const { app, store } = await createApp(config, runtime, { background: false });
  apps.push(app);
  const admin = signIn(store, origin, "admin");
  store.presentations.savePresentation("main-bot", { shared: false, ownerId: "admin" });
  store.presentations.savePresentation("main-bot-taxes", { shared: false, ownerId: "admin" });
  store.personalState.savePreferences("admin", { ...defaultPreferences, mainBotId: "main-bot" });
  store.channels.register({
    botId: "main-bot-taxes",
    parentBotId: "main-bot",
    ownerId: "admin",
    topic: "Taxes",
  });

  const boot = await app.inject({
    method: "GET",
    url: "/api/bootstrap",
    headers: admin,
  });
  expect(boot.statusCode).toBe(200);
  expect(boot.json().channels).toHaveLength(1);
  expect(boot.json().channels[0].topic).toBe("Taxes");
});
