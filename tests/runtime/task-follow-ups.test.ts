import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createApp } from "../../src/server/app.js";
import { loadConfig } from "../../src/server/config.js";
import { fileSigner } from "../../src/server/file-signer.js";
import type { HarnessEvent } from "../../src/server/harness/driver.js";
import { createHarnessRuntime } from "../../src/server/harness/runtime.js";
import { checkInPrompt, morningBriefPrompt } from "../../src/server/main-assistant.js";
import { createTaskMcpTools } from "../../src/server/mcp/task-tools.js";
import { Store } from "../../src/server/store.js";
import { TASK_LIMITS, type NativeTask } from "../../src/shared/tasks.js";
import { botFixture } from "../helpers/runtime-fixtures.js";
import { fakeRuntime, localLogin, signIn } from "../helpers/server.js";

const when = "2028-02-29T22:15:00-06:00";
const utc = "2028-03-01T04:15:00.000Z";
const task = { botId: "shared", title: "Check the quote", createdBy: "user:one" };
const actor = { id: "user:one", allowComplete: true };
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

it("opens old tasks without a schedule and preserves a new follow-up across restarts", () => {
  const dir = mkdtempSync(join(tmpdir(), "task-follow-ups-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "store.sqlite");
  let store = new Store(path);
  cleanups.push(() => store.close());
  const { id } = store.tasks.create(task);
  store.db.exec("ALTER TABLE native_tasks DROP COLUMN follow_up_at");
  store.close();
  store = new Store(path);
  expect(store.tasks.get(id)).toMatchObject({ title: task.title, followUpAt: null });
  store.tasks.update(id, { revision: 1, followUpAt: when }, actor);
  store.close();
  store = new Store(path);
  expect(store.tasks.get(id)).toMatchObject({ revision: 2, followUpAt: utc });
});

it("prioritizes due open tasks before limiting, respecting delivery, visibility and sign-off", async () => {
  const store = new Store(":memory:");
  cleanups.push(() => store.close());
  const now = Date.parse(utc);
  vi.setSystemTime(now);
  const create = (offset: number) =>
    store.tasks.create({ ...task, followUpAt: new Date(now + offset).toISOString() });
  const done = create(-4);
  store.tasks.update(done.id, { revision: 1, status: "done" }, actor);
  store.tasks.create({ ...task, botId: "other", followUpAt: "1970-01-01T00:00:00Z" });
  const pending = create(-3);
  store.tasks.queueDelivery(pending, "one", "Check it");
  const overdue = create(-1);
  const due = create(0);
  const future = create(1);
  const review = store.tasks.create({ ...task, status: "ready_for_review" });
  const list = store.tasks.listForBots(["shared"], { limit: 2 });
  expect(list.map((item) => item.id)).toEqual([pending.id, overdue.id]);
  const tools = createTaskMcpTools(store.tasks);
  const result = await tools.callTool(
    { botId: "shared", shared: true },
    "task_list",
    {},
    new AbortController().signal,
  );
  expect(result.structuredContent).toMatchObject({
    now: utc,
    tasks: [overdue, due, review, future],
  });
});

it("validates zoned timestamps and preserves, reschedules or clears via MCP", async () => {
  const store = new Store(":memory:");
  cleanups.push(() => store.close());
  const tools = createTaskMcpTools(store.tasks);
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await tools.callTool(
      { botId: "shared", shared: true },
      name,
      args,
      new AbortController().signal,
    );
    return result.structuredContent!.task as NativeTask;
  };
  for (const followUpAt of [
    "",
    "2028-03-01",
    "2028-03-01T04:15:00",
    "2027-02-29T04:15:00Z",
    "2028-03-01T04:15:00+25:00",
    0,
  ]) {
    await expect(call("task_create", { title: task.title, followUpAt })).rejects.toThrow(
      /followUpAt/,
    );
  }
  const created = await call("task_create", {
    title: task.title,
    followUpAt: when,
    sourceMessageId: "invented",
  });
  expect(created).toMatchObject({ followUpAt: utc, sourceMessageId: null });
  const edit = (revision: number, args: Record<string, unknown>) =>
    call("task_update", { taskId: created.id, revision, ...args });
  await expect(edit(1, { followUpAt: false })).rejects.toThrow(/followUpAt/);
  await expect(edit(1, { followUpAt: "2028-03-01T04:15:00" })).rejects.toThrow(/followUpAt/);
  expect((await edit(1, { notes: "Awaiting a callback" })).followUpAt).toBe(utc);
  expect((await edit(2, { followUpAt: "1970-01-01T00:00:00Z" })).followUpAt).toBe(
    "1970-01-01T00:00:00.000Z",
  );
  expect((await edit(3, { followUpAt: null })).followUpAt).toBeNull();
});

it("delivers UTC schedules, links the original receipt and guards API edits by revision", async () => {
  const messages: string[] = [];
  const { app, store } = await createApp(
    loadConfig({ LOCAL_DEV_AUTH: "true", APP_DATABASE: ":memory:" }),
    fakeRuntime({
      listBots: async () => [botFixture()],
      submit: async ({ text, requestId }) => {
        messages.push(text);
        return { status: "accepted", requestId, messageId: "msg-" + messages.length };
      },
      close: async () => {},
    }),
    { background: false },
  );
  cleanups.push(() => app.close());
  const headers = await localLogin(app, "http://127.0.0.1:3000");
  store.presentations.savePresentation("shared", { shared: true });
  const create = (followUpAt: string) =>
    app.inject({
      method: "POST",
      url: "/api/tasks",
      headers,
      payload: { botId: task.botId, title: task.title, followUpAt, notify: true },
    });
  const invalid = await create("2028-03-01T04:15:00");
  expect(invalid.statusCode).toBe(400);
  expect(invalid.json().details[0].path).toEqual(["followUpAt"]);
  const created = await create(when);
  expect(created.statusCode).toBe(200);
  expect(created.json().task).toMatchObject({ followUpAt: utc, sourceMessageId: "msg-1" });
  expect(messages[0]).toContain(utc);
  const url = "/api/tasks/" + created.json().task.id;
  const edit = (revision: number, args: Record<string, unknown>) =>
    app.inject({ method: "PATCH", url, headers, payload: { revision, ...args } });
  const updated = await edit(1, { feedback: "Check taxes", status: "working", notify: true });
  expect(updated.json().task).toMatchObject({ followUpAt: utc, sourceMessageId: "msg-1" });
  expect(messages[1]).toContain(utc);
  expect((await edit(1, { followUpAt: null })).json().code).toBe("task_conflict");
  expect((await edit(2, { followUpAt: "tomorrow" })).json().details[0].path).toEqual([
    "followUpAt",
  ]);
  expect((await edit(2, { followUpAt: "2028-03-01T06:00:00+02:00" })).json().task.followUpAt).toBe(
    "2028-03-01T04:00:00.000Z",
  );
  expect((await edit(3, { followUpAt: null })).json().task.followUpAt).toBeNull();
});

it("creates one task and delivers once when POST /tasks repeats a requestId", async () => {
  const submissions: string[] = [];
  const { app, store } = await createApp(
    loadConfig({ LOCAL_DEV_AUTH: "true", APP_DATABASE: ":memory:" }),
    fakeRuntime({
      listBots: async () => [botFixture()],
      submit: async ({ requestId }) => {
        submissions.push(requestId);
        return { status: "accepted", requestId, messageId: "msg-" + submissions.length };
      },
      close: async () => {},
    }),
    { background: false },
  );
  cleanups.push(() => app.close());
  const one = await localLogin(app, "http://127.0.0.1:3000", "one");
  const two = await localLogin(app, "http://127.0.0.1:3000", "two");
  store.presentations.savePresentation("shared", { shared: true });

  const requestId = "00000000-0000-4000-8000-000000000101";
  const post = (headers: Record<string, string>, extra: Record<string, unknown> = {}) =>
    app.inject({
      method: "POST",
      url: "/api/tasks",
      headers,
      payload: { botId: "shared", title: "Fix fence", notify: true, ...extra },
    });

  const first = await post(one, { requestId });
  expect(first.statusCode).toBe(200);
  const second = await post(one, { requestId });
  expect(second.statusCode).toBe(200);
  expect(second.json().task.id).toBe(first.json().task.id);
  expect(store.tasks.listForBots(["shared"])).toHaveLength(1);
  expect(submissions).toHaveLength(1);

  // Another household member has their own requestId namespace.
  const otherMember = await post(two, { requestId });
  expect(otherMember.statusCode).toBe(200);
  expect(otherMember.json().task.id).not.toBe(first.json().task.id);
  expect(store.tasks.listForBots(["shared"])).toHaveLength(2);
  expect(submissions).toHaveLength(2);

  // Omitting requestId preserves the previous behavior of creating a new task each time.
  const legacyA = await post(one);
  const legacyB = await post(one);
  expect([legacyA.statusCode, legacyB.statusCode]).toEqual([200, 200]);
  expect(legacyA.json().task.id).not.toBe(legacyB.json().task.id);
  expect(store.tasks.listForBots(["shared"])).toHaveLength(4);
  expect(submissions).toHaveLength(4);
});

it("hides a task if its assistant turns private while delivery is in flight", async () => {
  let entered!: () => void;
  const atSubmit = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { app, store } = await createApp(
    loadConfig({ LOCAL_DEV_AUTH: "true", APP_DATABASE: ":memory:" }),
    fakeRuntime({
      listBots: async () => [botFixture()],
      submit: async ({ requestId }) => {
        entered();
        await held;
        return { status: "accepted", requestId, messageId: "msg-private" };
      },
      close: async () => {},
    }),
    { background: false },
  );
  cleanups.push(() => app.close());
  const one = await localLogin(app, "http://127.0.0.1:3000", "one");
  store.presentations.savePresentation("shared", { shared: true });

  const secretTitle = "Private payroll review";
  const secretNotes = "Confidential figures for Q4";
  const pending = app.inject({
    method: "POST",
    url: "/api/tasks",
    headers: one,
    payload: { botId: "shared", title: secretTitle, notes: secretNotes, notify: true },
  });
  await atSubmit;
  store.presentations.savePresentation("shared", { shared: false, ownerId: "local-two" });
  release();

  const response = await pending;
  expect(response.statusCode).toBe(404);
  expect(response.json().code).toBe("assistant_not_found");
  expect(response.body).not.toContain(secretTitle);
  expect(response.body).not.toContain(secretNotes);
});

it("grounds managed reminders in task_list timestamps and keeps external actions gated", () => {
  const member = { member: "Sam", timezone: "America/Chicago" };
  for (const prompt of [
    checkInPrompt({ ...member, everyHours: 2 }),
    morningBriefPrompt({ ...member, timeOfDay: "07:00" }),
  ]) {
    expect(prompt).toContain("task_list");
    expect(prompt).toContain("followUpAt");
    expect(prompt).toContain("now");
    expect(prompt).toContain("explicit authorization");
  }
});

it("links only the active chat and refreshes an existing managed routine at execution", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-10T18:00:00Z"));
  const workspaceRoot = mkdtempSync(join(tmpdir(), "task-harness-"));
  const store = new Store(":memory:");
  const turns: { key: string; system?: string; text: string; finish: () => void }[] = [];
  const runtime = createHarnessRuntime({
    store,
    workspaceRoot,
    files: fileSigner(store.files.fileKeys()),
    backgroundMaintenance: false,
    defaultMcpServers: () => [
      { name: "wildbots", transport: "http", url: "http://localhost.invalid" },
    ],
    drivers: {
      codex: {
        id: "codex",
        displayName: "Test",
        capabilities: {
          supportsMcp: true,
          nativeSteering: false,
          resumable: false,
          supportsImages: false,
          supportsReasoning: false,
          supportsSpeed: false,
        },
        probe: async () => ({ available: true }),
        listModels: async () => [],
        async openSession(spec) {
          let emit: (event: HarnessEvent) => void;
          return {
            id: spec.sessionKey,
            providerSessionId: spec.sessionKey,
            events(listener) {
              emit = listener;
              return () => {};
            },
            async startTurn({ turnId, text }) {
              emit({ type: "turn.started", turnId });
              turns.push({
                text,
                key: spec.sessionKey,
                ...(spec.systemPrompt !== undefined ? { system: spec.systemPrompt } : {}),
                finish: () => emit({ type: "turn.completed", turnId, text: "Done" }),
              });
            },
            async close() {},
            async interrupt() {},
            async answerQuestion() {
              throw new Error("Unexpected question");
            },
          };
        },
      },
    },
  });
  cleanups.push(async () => {
    await runtime.close();
    store.close();
    rmSync(workspaceRoot, { recursive: true, force: true });
  });
  store.accounts.user({ id: "one", name: "Sam", email: "sam@example.invalid" });
  store.managedBots.upsertCredential({
    id: "cred",
    label: "Test",
    vendor: "openai",
    kind: "subscription",
    source: "cli_login",
    ownerId: "one",
    allowedHarnesses: ["codex"],
  });
  const { id: botId } = await runtime.saveBot({
    name: "Scout",
    harness: "codex",
    model: "test",
    instructions: "Help Sam.",
    credentialId: "cred",
    ownerId: "one",
    shared: false,
  });
  store.personalState.savePreferences("one", {
    ...store.personalState.preferences("one"),
    mainBotId: botId,
    checkIns: { enabled: true, everyHours: 2, timezone: "America/Chicago" },
  });
  store.tasks.create({ ...task, botId, followUpAt: when });
  const receipt = await runtime.submit({
    botId,
    requestId: "check",
    text: "Track the roof repair too.",
    senderId: "one",
    attachments: [],
  });
  await vi.waitFor(() => expect(turns[0]?.system).toContain(utc));
  expect(turns[0]!.system).toContain("task_update");
  expect(turns[0]!.system).toContain("use `reminder_create`");
  expect(turns[0]!.system).toContain("Sam: America/Chicago");
  expect(turns[0]!.system).not.toContain("never promise an exact-time alert");
  const tools = createTaskMcpTools(store.tasks, runtime.taskSourceMessageId);
  const track = (sessionKey: string) =>
    tools.callTool(
      { botId, sessionKey, ownerId: "one", shared: false },
      "task_create",
      { title: "Repair roof" },
      new AbortController().signal,
    );
  expect((await track("unrelated")).structuredContent?.task).toMatchObject({
    sourceMessageId: null,
  });
  expect(receipt.messageId).toEqual(expect.any(String));
  expect((await track(turns[0]!.key)).structuredContent?.task).toMatchObject({
    sourceMessageId: receipt.messageId,
  });
  // Only the turn answering this member's message speaks for them.
  expect(runtime.turnRequester(botId, turns[0]!.key)).toBe("one");
  expect(runtime.turnRequester(botId, "unrelated")).toBeUndefined();
  turns[0]!.finish();
  const saved = await runtime.saveRoutine({
    botId,
    name: "Check-ins",
    prompt: "Old prompt",
    timezone: "America/Chicago",
    schedule: "every 2h",
    enabled: true,
  });
  store.checkIns.track({ botId, userId: "one", jobId: saved.id });
  await runtime.experienceRequest({
    operation: "run",
    profile: botId,
    routineId: saved.id,
    requestId: "check-in",
    senderId: "one",
  });
  await vi.waitFor(() => {
    expect(store.nativeRoutines.listRuns(saved.id)[0]?.error).toBeNull();
    expect(turns[1]?.text).toContain("followUpAt");
  });
  expect(turns[1]!.text).toContain("America/Chicago");
  expect(turns[1]!.text).toContain("[SILENT]");
  turns[1]!.finish();
});

it("trims task titles before enforcing TASK_LIMITS on POST /api/tasks", async () => {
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
  cleanups.push(() => app.close());
  const ada = signIn(store, origin, "ada");
  store.presentations.savePresentation("sage", { shared: false, ownerId: "ada" });

  expect(
    (
      await app.inject({
        method: "POST",
        url: "/api/tasks",
        headers: ada,
        payload: { botId: "sage", title: "   " },
      })
    ).statusCode,
  ).toBe(400);
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/api/tasks",
        headers: ada,
        payload: { botId: "sage", title: `  ${"t".repeat(TASK_LIMITS.titleMax)}  ` },
      })
    ).statusCode,
  ).toBe(200);
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/api/tasks",
        headers: ada,
        payload: { botId: "sage", title: "t".repeat(TASK_LIMITS.titleMax + 1) },
      })
    ).statusCode,
  ).toBe(400);
});

it("wakes assigned bots on POST /api/tasks with notify", async () => {
  const origin = "https://app.example.invalid";
  const config = loadConfig({
    NODE_ENV: "production",
    APP_ORIGIN: origin,
    APP_DATABASE: ":memory:",
    GOOGLE_CLIENT_ID: "fixture-client",
    HOUSEHOLD_EMAILS: "admin@example.invalid",
  });
  const submit = vi.fn(async () => ({
    accepted: true,
    sessionId: "s1",
    requestId: "req-1",
    status: "accepted" as const,
  }));
  const runtime = fakeRuntime({
    close: async () => {},
    submit,
    listBots: async () => [
      { id: "ranch", name: "Ranch", shared: true, model: "test", activity: "idle" },
      { id: "kitchen", name: "Kitchen", shared: true, model: "test", activity: "idle" },
    ],
  });
  const { app, store } = await createApp(config, runtime, { background: false });
  try {
    const admin = signIn(store, origin, "admin");
    const taskRes = await app.inject({
      method: "POST",
      url: "/api/tasks",
      headers: admin,
      payload: { botId: "ranch", title: "Check fence", notify: true },
    });
    expect(taskRes.statusCode).toBe(200);
    expect(submit).toHaveBeenCalledTimes(1);
  } finally {
    await app.close();
  }
});
