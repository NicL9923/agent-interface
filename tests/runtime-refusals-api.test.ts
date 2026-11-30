import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../src/server/app.js";
import { loadConfig } from "../src/server/config.js";
import { assistantNameMessage, Conflict } from "../src/shared/errors.js";
import type { Runtime } from "../src/shared/types.js";
import { capabilitiesFixture } from "./helpers/runtime-fixtures.js";
import { fakeRuntime, localLogin } from "./helpers/server.js";

const origin = "http://127.0.0.1:3000";
const apps: Awaited<ReturnType<typeof createApp>>["app"][] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

async function installation(members: Partial<Runtime>) {
  const runtime = fakeRuntime({
    listBots: async () => [
      { id: "shared", name: "Shared", shared: true, model: "test", activity: "idle" },
    ],
    capabilities: async () =>
      capabilitiesFixture({
        botConfiguration: { supported: true },
      }),
    status: async () => ({ connected: true, code: "ready" }),
    close: async () => {},
    ...members,
  });
  const { app, store } = await createApp(
    loadConfig({ LOCAL_DEV_AUTH: "true", APP_DATABASE: ":memory:" }),
    runtime,
    { background: false },
  );
  apps.push(app);
  return { app, store };
}

describe("refusals a person can act on", () => {
  it("refuses a new assistant whose name makes no ID, before the runtime is asked", async () => {
    // saveBot is not configured, so reaching the runtime fails the test with a 502.
    const { app } = await installation({});
    const headers = await localLogin(app, origin);
    for (const name of ["🌵🐎", "!!! ???"]) {
      const refused = await app.inject({
        method: "POST",
        url: "/api/bots",
        headers,
        payload: { name, instructions: "", model: "test", shared: true },
      });
      expect([refused.statusCode, refused.json().error, refused.json().code], name).toEqual([
        400,
        assistantNameMessage,
        "assistant_name_invalid",
      ]);
    }
  });

  it("answers a runtime's refusal with its status, message and code", async () => {
    const { app } = await installation({
      saveBot: async () => {
        throw new Conflict("Connect a Codex account to use this harness.", "credential_required");
      },
    });
    const refused = await app.inject({
      method: "POST",
      url: "/api/bots",
      headers: await localLogin(app, origin),
      payload: { name: "Scout", instructions: "", model: "test", shared: true },
    });
    expect([refused.statusCode, refused.json().error, refused.json().code]).toEqual([
      409,
      "Connect a Codex account to use this harness.",
      "credential_required",
    ]);
  });
});
