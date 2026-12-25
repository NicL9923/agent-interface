import { afterEach, expect, it } from "vitest";
import { createApp } from "../src/server/app.js";
import { loadConfig } from "../src/server/config.js";
import { createConfirmationMcpTools } from "../src/server/mcp/confirmation-tools.js";
import { Store } from "../src/server/store.js";
import { CONFIRMATION_LIMITS } from "../src/shared/confirmations.js";
import { botFixture } from "./helpers/runtime-fixtures.js";
import { fakeRuntime, signIn } from "./helpers/server.js";

const stores: Store[] = [];
afterEach(() => stores.splice(0).forEach((store) => store.close()));

const request = { kind: "send_email", title: "Send", summary: "Send the update to the team" };

it.each([
  ["another tool's name", "action_delete", request, "Unknown confirmation tool."],
  [
    "an unsupported kind",
    "action_confirm",
    { ...request, kind: "fly" },
    "supported external action",
  ],
  ["a blank title", "action_confirm", { ...request, title: " " }, "confirmation title"],
  ["a blank summary", "action_confirm", { ...request, summary: " " }, "confirmation summary"],
  [
    "a numeric field value",
    "action_confirm",
    {
      ...request,
      fields: [
        { label: "To", value: "ACME" },
        { label: "Amount", value: 4000 },
      ],
    },
    "fields",
  ],
  [
    "a 21st field",
    "action_confirm",
    {
      ...request,
      fields: Array.from({ length: 21 }, (_, i) => ({ label: `Detail ${i + 1}`, value: "ok" })),
    },
    "fields",
  ],
  [
    "a 4,001-character field value",
    "action_confirm",
    {
      ...request,
      fields: [{ label: "Body", value: "x".repeat(4_001) }],
    },
    "fields",
  ],
  ["a 501-character target", "action_confirm", { ...request, target: "t".repeat(501) }, "target"],
  [
    "a 121-character field label",
    "action_confirm",
    { ...request, fields: [{ label: "l".repeat(121), value: "ok" }] },
    "fields",
  ],
  [
    "a blank field value",
    "action_confirm",
    { ...request, fields: [{ label: "Amount", value: "   " }] },
    "fields",
  ],
])("asks a person nothing for %s", async (_case, name, args, reason) => {
  const store = new Store(":memory:");
  stores.push(store);
  const tools = createConfirmationMcpTools(store.confirmations, {
    turnOrigin: () => undefined,
    timeoutMs: 1,
  });
  const call = async () =>
    tools.callTool(
      { botId: "ranch", ownerId: "alice", shared: false, scheduled: false },
      name,
      args,
      new AbortController().signal,
    );
  const answer = await call().then(
    (result) => JSON.stringify(result),
    (error: Error) => error.message,
  );
  expect(answer).toContain(reason);
  expect(store.confirmations.listPendingForBots(["ranch"])).toEqual([]);
});

it("refuses a confirmation when redaction expands a field past its character limit", async () => {
  const store = new Store(":memory:");
  stores.push(store);
  const tools = createConfirmationMcpTools(store.confirmations, {
    turnOrigin: () => undefined,
    timeoutMs: 1,
    redactForBot: (_botId, text) => text.replace("SECRET", "[REDACTED]"),
  });
  await expect(
    tools.callTool(
      { botId: "ranch", ownerId: "alice", shared: false, scheduled: false },
      "action_confirm",
      {
        ...request,
        fields: [{ label: "Body", value: `${"a".repeat(3_994)}SECRET` }],
      },
      new AbortController().signal,
    ),
  ).rejects.toThrow(/fields/);
  expect(store.confirmations.listPendingForBots(["ranch"])).toEqual([]);
});

it("trims decision notes before enforcing CONFIRMATION_LIMITS.decisionNoteMax on POST /api/bots/:id/confirmations/:id", async () => {
  const origin = "https://household.example.test";
  const { app, store } = await createApp(
    loadConfig({
      NODE_ENV: "production",
      APP_ORIGIN: origin,
      APP_DATABASE: ":memory:",
      GOOGLE_CLIENT_ID: "fixture-client",
      HOUSEHOLD_EMAILS: "ada@example.invalid",
    }),
    fakeRuntime({
      close: async () => {},
      listBots: async () => [
        botFixture({ id: "sage", name: "Sage", shared: false, ownerId: "ada" }),
      ],
    }),
    { background: false },
  );
  try {
    const ada = signIn(store, origin, "ada");
    store.presentations.savePresentation("sage", { shared: false, ownerId: "ada" });
    const conf = store.confirmations.createPending({
      botId: "sage",
      kind: "publish",
      title: "Publish post",
      summary: "Publish to blog",
    });
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/bots/sage/confirmations/${conf.id}`,
          headers: ada,
          payload: {
            decision: "approved",
            note: "n".repeat(CONFIRMATION_LIMITS.decisionNoteMax + 1),
          },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/bots/sage/confirmations/${conf.id}`,
          headers: ada,
          payload: {
            decision: "approved",
            note: `  ${"n".repeat(CONFIRMATION_LIMITS.decisionNoteMax)}  `,
          },
        })
      ).statusCode,
    ).toBe(200);
  } finally {
    await app.close();
  }
});
