import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../src/server/app.js";
import { loadConfig } from "../src/server/config.js";
import {
  assistantNameMessage,
  Conflict,
  fileNotFoundMessage,
  NotFound,
  nothingToStopMessage,
} from "../src/shared/errors.js";
import type { Runtime } from "../src/shared/types.js";
import { capabilitiesFixture, conversationFixture } from "./helpers/runtime-fixtures.js";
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

  for (const endpoint of [
    { path: "/api/bots/shared/messages", method: "submit" as const },
    { path: "/api/bots/shared/steer", method: "steer" as const },
  ]) {
    it(`surfaces RuntimeRefusal errors and records rejected receipts on POST ${endpoint.path}`, async () => {
      const cases = [
        {
          code: "credential_required" as const,
          status: 409,
          error: new Conflict(
            "Connect a Codex account to use this harness.",
            "credential_required",
          ),
        },
        {
          code: "conversation_changed" as const,
          status: 409,
          error: new Conflict(
            "The conversation changed before your action was sent.",
            "conversation_changed",
          ),
        },
        {
          code: "nothing_to_stop" as const,
          status: 409,
          error: new Conflict(nothingToStopMessage, "nothing_to_stop"),
        },
        {
          code: "file_not_found" as const,
          status: 404,
          error: new NotFound(fileNotFoundMessage, "file_not_found"),
        },
      ];

      let nextError: Error = cases[0]!.error;
      const { app, store } = await installation({
        capabilities: async () =>
          capabilitiesFixture({
            chat: { supported: true },
            steering: { supported: true },
            idempotency: { supported: true },
          }),
        conversation: async () => conversationFixture({ botId: "shared" }),
        [endpoint.method]: async () => {
          throw nextError;
        },
      });
      const headers = await localLogin(app, origin);

      for (const testCase of cases) {
        nextError = testCase.error;
        const requestId = randomUUID();
        const response = await app.inject({
          method: "POST",
          url: endpoint.path,
          headers,
          payload: { requestId, text: "Check the barn" },
        });
        expect(response.statusCode, testCase.code).toBe(testCase.status);
        expect(response.json(), testCase.code).toMatchObject({
          error: testCase.error.message,
          code: testCase.code,
        });
        const stored = store.submissions.submission(requestId);
        expect(stored?.receipt, testCase.code).toEqual({
          requestId,
          status: "rejected",
          message: testCase.error.message,
        });
        expect(stored?.reason, testCase.code).toBe(testCase.code);
      }

      // Unexpected non-refusal failures keep the 200 uncertain receipt because admission is unknown.
      nextError = new Error("upstream transport dropped before reply");
      const uncertainId = randomUUID();
      const uncertain = await app.inject({
        method: "POST",
        url: endpoint.path,
        headers,
        payload: { requestId: uncertainId, text: "Check the barn" },
      });
      expect(uncertain.statusCode).toBe(200);
      expect(uncertain.json()).toMatchObject({
        requestId: uncertainId,
        status: "uncertain",
      });
      expect(store.submissions.submission(uncertainId)?.receipt).toMatchObject({
        requestId: uncertainId,
        status: "uncertain",
      });
    });
  }
});
