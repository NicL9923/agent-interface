import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createApp } from "../../src/server/app.js";
import { loadConfig } from "../../src/server/config.js";
import type { TodayOverview } from "../../src/shared/experience.js";
import { MORNING_BRIEF_ROUTINE_NAME } from "../../src/shared/main-assistant.js";
import { formatCronDeliveryPrefix } from "../../src/shared/routine-runs.js";
import { defaultPreferences, type Message } from "../../src/shared/types.js";
import { botFixture, conversationFixture } from "../helpers/runtime-fixtures.js";
import { fakeRuntime, signIn } from "../helpers/server.js";

const origin = "https://today.example.invalid";
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.useRealTimers();
});

function databasePath() {
  const directory = mkdtempSync(join(tmpdir(), "today-reviews-"));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  return join(directory, "app.sqlite");
}

async function setup(path = ":memory:") {
  const { app, store } = await createApp(
    loadConfig({
      APP_DATABASE: path,
      APP_ORIGIN: origin,
      HOUSEHOLD_EMAILS: "one@example.invalid,two@example.invalid",
      GOOGLE_CLIENT_ID: "fixture",
    }),
    fakeRuntime({
      listBots: async () => [botFixture(), botFixture({ id: "private", name: "Tulip" })],
      conversation: async (botId) => conversationFixture({ botId }),
      routines: async () => [],
      close: async () => {},
    }),
    { background: false },
  );
  cleanup.push(() => app.close());
  const one = signIn(store, origin, "one");
  const two = signIn(store, origin, "two");
  store.presentations.savePresentation("private", { shared: false, ownerId: "two" });
  const today = async (headers = one) => {
    const res = await app.inject({ url: "/api/today", headers });
    expect(res.statusCode, res.body).toBe(200);
    return res.json<TodayOverview>();
  };
  const review = (payload: Record<string, unknown>, headers = one) =>
    app.inject({ method: "PUT", url: "/api/today/reviewed", headers, payload });
  return {
    app,
    store,
    one,
    two,
    today,
    review,
    append: (...messages: Message[]) =>
      store.transcripts.appendMessages("shared", messages, "native"),
  };
}
const original = { id: "pickup", type: "email", title: "Pickup", body: "Friday?" };
const revision = { ...original, id: "new__revises__pickup", body: "Saturday?" };
const event = { id: "visit", type: "event", title: "Visit", start: "2026-12-15T12:00:00Z" };
const cardMessage = (id: string, ...cards: unknown[]): Message => ({
  id,
  role: "assistant",
  text: "~~~agent-ui\n" + JSON.stringify({ version: 1, cards }) + "\n~~~",
});
const chatter = (n: number): Message[] =>
  Array.from({ length: n }, (_, i) => ({
    id: "chat" + i,
    role: "assistant",
    text: "An ordinary reply.",
  }));
const source = { botId: "shared", messageId: "new", cardId: revision.id };

it("keeps proposals through chat churn and restart, with a retryable review per person and card", async () => {
  const path = databasePath();
  const s = await setup(path);
  s.append(cardMessage("old", original), cardMessage("new", revision, event), ...chatter(250));
  const expected = [
    { botId: "shared", botName: "Shared", messageId: "new", card: revision, previous: original },
    { botId: "shared", botName: "Shared", messageId: "new", card: event },
  ];
  expect((await s.today()).readyDrafts).toEqual(expected);
  for (const res of await Promise.all([s.review(source), s.review(source)])) {
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
  }
  await s.app.close();
  const next = await setup(path);
  expect((await next.today()).readyDrafts).toEqual([expected[1]]);
  expect((await next.today(next.two)).readyDrafts).toEqual(expected);
  expect((await next.review({ ...source, cardId: event.id })).json()).toEqual({ ok: true });
  expect((await next.today()).readyDrafts).toBeUndefined();
});

it("uses only visible, final replies for review, revision comparisons and the brief", async () => {
  const s = await setup();
  s.store.personalState.savePreferences("one", {
    ...s.store.personalState.preferences("one"),
    mainBotId: "shared",
  });
  const hidden: Message[] = [
    { ...cardMessage("activity", original), origin: { kind: "agent", visibility: "activity" } },
    { ...cardMessage("progress", original), interim: true },
    { ...cardMessage("user", original), role: "user" },
    {
      ...cardMessage("origin", original),
      origin: {
        kind: "scheduled",
        visibility: "conversation",
        handle: "private",
        title: "Morning brief",
      },
      createdAt: new Date().toISOString(),
    },
    {
      ...cardMessage("escaped", original),
      text: cardMessage("escaped", { ...original, body: "Please ask Tulip." }).text.replace(
        "Tulip",
        "T\\u0075lip",
      ),
    },
    cardMessage("text", { ...original, body: "Please ask Tulip." }),
    cardMessage("other", {
      id: "pickup",
      type: "checklist",
      title: "List",
      items: [{ id: "milk", text: "Milk" }],
    }),
  ];
  s.append(...hidden, cardMessage("new", revision));
  s.store.transcripts.appendMessages("private", [cardMessage("new", revision)], "native");
  const overview = await s.today();
  expect(overview.readyDrafts).toEqual([
    { botId: "shared", botName: "Shared", messageId: "new", card: revision },
  ]);
  expect(overview.morningBrief).toBeUndefined();
  for (const messageId of [...hidden.map((m) => m.id), "missing", "new"]) {
    const denied = await s.review({ ...source, messageId, cardId: original.id });
    expect(denied.statusCode).toBe(404);
    expect(denied.json().error).toMatch(/review/i);
  }
  for (const botId of ["private", "missing"]) {
    const denied = await s.review({ ...source, botId });
    expect(denied.statusCode).toBe(404);
    expect(denied.json().code).toBe("assistant_not_found");
  }
  expect(
    (await s.today(s.two)).readyDrafts?.find(
      (row) => row.botId === "shared" && row.messageId === "new",
    )?.previous?.body,
  ).toBe("Please ask Tulip.");
});

it("validates review identities before writing", async () => {
  const s = await setup();
  s.append(cardMessage("new", revision));
  for (const body of [
    {},
    { ...source, botId: "" },
    { ...source, messageId: "m".repeat(513) },
    { ...source, cardId: "bad!" },
    { ...source, userId: "two" },
  ]) {
    const result = await s.review(body);
    expect(result.statusCode).toBe(400);
    expect(result.json().error).toBe("Invalid request");
  }
  expect((await s.today()).readyDrafts?.[0]!.card).toEqual(revision);
});

it("uses the brief schedule's local calendar day across midnight and chat churn", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-13T05:59:59Z"));
  const s = await setup();
  s.store.personalState.savePreferences("one", {
    ...s.store.personalState.preferences("one"),
    mainBotId: "shared",
    morningBrief: { enabled: true, timeOfDay: "07:30", timezone: "America/Chicago" },
  });
  s.append(
    {
      id: "brief",
      role: "assistant",
      text: "[Cron delivery: Morning brief]\n\nA sunny day.",
      createdAt: "2026-12-12T13:30:00Z",
    },
    ...chatter(80),
  );
  expect((await s.today()).morningBrief).toMatchObject({
    messageId: "brief",
    text: "A sunny day.",
  });
  vi.setSystemTime(new Date("2026-12-13T06:00:00Z"));
  expect((await s.today()).morningBrief).toBeUndefined();
});

it("resumes bounded legacy indexing after a restart and skips corrupt provenance", async () => {
  const path = databasePath();
  const s = await setup(path);
  s.append(
    cardMessage("old", original),
    ...chatter(180),
    cardMessage("bad", event),
    cardMessage("new", revision),
  );
  // Simulate a pre-index database, including an unreadable attribution on a recent message.
  s.store.db.exec(`DROP TRIGGER today_insert; DROP TRIGGER today_update; DROP TABLE today_pending;
    DROP TABLE today_cards; DROP TABLE today_briefs; DROP TABLE today_backfill;
    UPDATE transcript_messages SET origin_json='{' WHERE message_id='bad';`);
  await s.app.close();
  const first = await setup(path);
  expect((await first.today()).readyDrafts).toEqual([
    { botId: "shared", botName: "Shared", messageId: "new", card: revision },
  ]);
  await first.app.close();
  const second = await setup(path);
  expect((await second.today()).readyDrafts).toEqual([
    { botId: "shared", botName: "Shared", messageId: "new", card: revision, previous: original },
  ]);
});

it("follows explicit links only, keeps unrelated reused IDs and responds to source edits and deletion", async () => {
  const s = await setup();
  const older = cardMessage("older", { ...original, body: "Earlier in this chat" });
  const recent = cardMessage("recent", original, revision);
  const latest = cardMessage("latest", { ...original, id: "final__revises__new", body: "Sunday?" });
  s.append(older, recent, latest);
  expect(
    (await s.today()).readyDrafts?.map(({ messageId, previous }) => [messageId, previous]),
  ).toEqual([
    ["latest", revision],
    ["older", undefined],
  ]);
  expect(
    (await s.review({ ...source, messageId: "latest", cardId: "final__revises__new" })).json(),
  ).toEqual({ ok: true });
  s.store.transcripts.replaceFromSnapshot("shared", [recent, latest, older], "native");
  expect((await s.today()).readyDrafts?.map((row) => row.messageId)).toEqual(["older"]);
  s.append({ ...latest, text: "Proposal withdrawn." });
  expect((await s.today()).readyDrafts?.map((row) => row.card.id)).toEqual([
    original.id,
    revision.id,
  ]);
  s.store.transcripts.deleteMessage("shared", "recent");
  expect((await s.today()).readyDrafts?.map((row) => row.messageId)).toEqual(["older"]);
  s.store.forgetBot("shared");
  s.append(latest);
  expect((await s.today()).readyDrafts?.map((row) => row.messageId)).toEqual(["latest"]);
});

it("fills the next slot from older work when the newest 50 proposals have filled Today", async () => {
  const s = await setup();
  s.append(...Array.from({ length: 51 }, (_, index) => cardMessage("visit-" + index, event)));
  const first = await s.today();
  expect(first.readyDrafts).toHaveLength(50);
  expect(first.readyDrafts?.at(-1)?.messageId).toBe("visit-1");
  const res = await s.review({ botId: "shared", messageId: "visit-50", cardId: event.id });
  expect(res.json()).toEqual({ ok: true });
  const next = await s.today();
  expect(next.readyDrafts?.[0]!.messageId).toBe("visit-49");
  expect(next.readyDrafts?.at(-1)?.messageId).toBe("visit-0");
});

it("shows the latest draft immediately even after a burst of routine replies", async () => {
  const s = await setup();
  s.append(cardMessage("old", original));
  expect((await s.today()).readyDrafts?.[0]!.card).toEqual(original);
  s.append(
    cardMessage("new", revision),
    ...chatter(140).map((message) => ({ ...message, text: "[Cron delivery: Update]\n\nDone." })),
  );
  expect((await s.today()).readyDrafts?.map((entry) => entry.card)).toEqual([revision]);
});

it("withholds an old draft until newer rollback writes have been checked for revisions", async () => {
  const s = await setup();
  s.append(cardMessage("old", original));
  expect((await s.today()).readyDrafts?.[0]!.card).toEqual(original);
  const insert = s.store.db
    .prepare(`INSERT INTO transcript_messages(bot_id,seq,message_id,role,text,updated_at,source_runtime)
    VALUES('shared',?,?,'assistant',?,1,'native')`);
  insert.run(2, "new", cardMessage("new", revision).text);
  for (let seq = 3; seq <= 130; seq++)
    insert.run(seq, "routine" + seq, "[Cron delivery: Update]\n\nDone.");
  expect((await s.today()).readyDrafts).toBeUndefined();
  expect((await s.today()).readyDrafts?.map((entry) => entry.card)).toEqual([revision]);
});

it("discovers replies written by the old server during rollback without reviving reviewed drafts", async () => {
  const path = databasePath();
  const first = await setup(path);
  first.append(cardMessage("acknowledged", original), cardMessage("edited", event));
  await first.today();
  const receipt = await first.review({ ...source, messageId: "acknowledged", cardId: original.id });
  expect(receipt.statusCode).toBe(200);
  // The deployed writer knows only transcript columns. It can append and replace replies.
  first.store.db
    .prepare(`INSERT INTO transcript_messages(bot_id,seq,message_id,role,text,updated_at,source_runtime)
    VALUES('shared',3,'third','assistant',?,1,'native')`)
    .run(cardMessage("third", event).text);
  first.store.db
    .prepare("UPDATE transcript_messages SET text=? WHERE bot_id='shared' AND message_id='edited'")
    .run(cardMessage("edited", original).text);
  await first.app.close();
  const second = await setup(path);
  expect(
    (await second.today()).readyDrafts?.map((entry) => [entry.messageId, entry.card.type]),
  ).toEqual([
    ["third", "event"],
    ["edited", "email"],
  ]);
});

it("strips the scheduled morning brief delivery prefix in GET /api/today", async () => {
  const s = await setup();
  s.store.personalState.savePreferences("one", {
    ...defaultPreferences,
    mainBotId: "shared",
  });
  s.store.transcripts.appendMessages(
    "shared",
    [
      {
        id: "mb-1",
        role: "assistant",
        text: `${formatCronDeliveryPrefix(MORNING_BRIEF_ROUTINE_NAME)}\n\nSunny today.`,
        createdAt: new Date().toISOString(),
      },
    ],
    "native",
  );
  expect((await s.today()).morningBrief?.text).toBe("Sunny today.");
});
