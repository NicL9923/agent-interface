import { afterEach, expect, it } from "vitest";
import { createApp } from "../../src/server/app.js";
import { loadConfig } from "../../src/server/config.js";
import { createConfirmationMcpTools } from "../../src/server/mcp/confirmation-tools.js";
import { Store } from "../../src/server/store.js";
import { CONFIRMATION_LIMITS, type ActionConfirmation } from "../../src/shared/confirmations.js";
import { botFixture } from "../helpers/runtime-fixtures.js";
import { fakeRuntime, signIn } from "../helpers/server.js";

const stores: Store[] = [];
const apps: Awaited<ReturnType<typeof createApp>>["app"][] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  stores.splice(0).forEach((store) => store.close());
});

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

it("shows a person every character of what they approve, in the order it is written", async () => {
  const store = new Store(":memory:");
  stores.push(store);
  const tools = createConfirmationMcpTools(store.confirmations, {
    turnOrigin: () => undefined,
    timeoutMs: 1,
  });
  const seen: ActionConfirmation[] = [];
  store.confirmations.onChange((item) => seen.push(item));
  await tools.callTool(
    { botId: "ranch", ownerId: "alice", shared: false, scheduled: false },
    "action_confirm",
    {
      kind: "send_email",
      title: "Send\u200B\u0000\u009B it",
      summary: "To the vet\u{E0061}\u{E0062}.",
      target: "\u202Emoc.elpmaxe\u202C",
      fields: [
        { label: "Bo\u00ADdy", value: "Hi \u2066there\u2069,\n\tfriend" },
        {
          label: "Signed",
          value: "👩‍👧 ☕️ 🏴\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F} می‌خواهم",
        },
      ],
    },
    new AbortController().signal,
  );
  expect(seen[0]).toMatchObject({
    title: "Send it",
    summary: "To the vet.",
    target: "moc.elpmaxe",
    fields: [
      { label: "Body", value: "Hi there,\n\tfriend" },
      {
        label: "Signed",
        value: "👩‍👧 ☕️ 🏴\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F} می‌خواهم",
      },
    ],
  });
  const nothing = tools.callTool(
    { botId: "ranch", ownerId: "alice", shared: false, scheduled: false },
    "action_confirm",
    { ...request, fields: [{ label: "Amount", value: "\u200B\u{E0061}\u0000" }] },
    new AbortController().signal,
  );
  await expect(nothing).rejects.toThrow(/fields/);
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

it("returns pending confirmations in GET /api/bots/:id/conversation", async () => {
  const origin = "https://app.example.invalid";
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
    ],
    conversation: async () => ({
      botId: "main-bot",
      sessionId: "s1",
      messages: [],
      approvals: [],
      files: [],
      activity: { state: "idle" },
    }),
  });
  const { app, store } = await createApp(config, runtime, { background: false });
  apps.push(app);
  const admin = signIn(store, origin, "admin");
  store.presentations.savePresentation("main-bot", { shared: false, ownerId: "admin" });
  store.confirmations.createPending({
    botId: "main-bot",
    kind: "send_email",
    title: "Send invoice",
    summary: "Email the monthly invoice to vendor",
  });

  const conv = await app.inject({
    method: "GET",
    url: "/api/bots/main-bot/conversation",
    headers: admin,
  });
  expect(conv.statusCode).toBe(200);
  expect(conv.json().confirmations).toHaveLength(1);
  expect(conv.json().confirmations[0].title).toBe("Send invoice");
});
