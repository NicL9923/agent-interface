import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../src/server/app.js";
import { loadConfig } from "../../src/server/config.js";
import { fileSigner } from "../../src/server/file-signer.js";
import { createHarnessRuntime } from "../../src/server/harness/runtime.js";
import { createConfirmationMcpTools } from "../../src/server/mcp/confirmation-tools.js";
import { createTaskMcpTools } from "../../src/server/mcp/task-tools.js";
import { createWildbotsMcpServer } from "../../src/server/mcp/wildbots-mcp.js";
import { checkInPrompt } from "../../src/server/main-assistant.js";
import { memoryToolProvider } from "../../src/server/native-harness.js";
import { buildBrainDumpPrompt } from "../../src/shared/brain-dump.js";
import { InvalidInput } from "../../src/shared/errors.js";
import type { Bot, Routine, Runtime } from "../../src/shared/types.js";
import { fakeRuntime, localLogin } from "../helpers/server.js";

const origin = "http://127.0.0.1:3000";
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function setupApp(submit?: Runtime["submit"]) {
  const bots = new Map<string, Bot>([
    [
      "sage",
      {
        id: "sage",
        name: "Sage",
        description: "Personal assistant",
        model: "claude-opus-5-5",
        provider: "anthropic",
        harness: "claude",
        enabledMcpServers: ["gmail", "calendar"],
        enabledTools: ["chat_search"],
        enabledSkills: ["triage"],
        shared: false,
        activity: "idle",
      },
    ],
    [
      "ranch",
      {
        id: "ranch",
        name: "Ranch",
        description: "Household helper",
        model: "claude-sonnet-4-6",
        provider: "anthropic",
        harness: "claude",
        enabledMcpServers: [],
        shared: true,
        activity: "idle",
      },
    ],
    [
      "kim-private",
      {
        id: "kim-private",
        name: "Kim Notes",
        model: "claude-sonnet-4-6",
        provider: "anthropic",
        harness: "claude",
        shared: false,
        activity: "idle",
      },
    ],
  ]);
  const routines = new Map<string, Routine>();
  let routineSeq = 0;

  const runtime = fakeRuntime({
    ...(submit ? { submit } : {}),
    status: async () => ({ connected: true }),
    capabilities: async () => new Proxy({}, { get: () => ({ supported: true }) }) as never,
    listBots: async () => [...bots.values()],
    botDetail: async (id) => {
      const bot = bots.get(id);
      if (!bot) throw new Error(`Missing bot ${id}`);
      return bot;
    },
    saveBot: async (input, id) => {
      // The native runtime refuses a personal assistant without an owner.
      if (!input.shared && !(input as { ownerId?: string }).ownerId)
        throw new InvalidInput("Choose an owner for this personal assistant.");
      const botId =
        id ??
        input.name
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-|-$/g, "");
      const bot: Bot = {
        id: botId,
        name: input.name,
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.instructions !== undefined ? { instructions: input.instructions } : {}),
        model: input.model,
        ...(input.provider !== undefined ? { provider: input.provider } : {}),
        ...(input.harness !== undefined ? { harness: input.harness } : {}),
        ...(input.enabledMcpServers !== undefined
          ? { enabledMcpServers: input.enabledMcpServers }
          : {}),
        ...(input.enabledTools !== undefined ? { enabledTools: input.enabledTools } : {}),
        ...(input.enabledSkills !== undefined ? { enabledSkills: input.enabledSkills } : {}),
        shared: input.shared,
        activity: "idle",
      };
      bots.set(botId, bot);
      return bot;
    },
    conversation: async (botId) => ({
      botId,
      messages: [],
      activity: { state: "idle" },
      attention: [],
      files: [],
    }),
    routines: async (botId) =>
      [...routines.values()].filter((row) => !botId || row.botId === botId),
    saveRoutine: async (input, id) => {
      const routineId = id ?? `routine-${++routineSeq}`;
      const saved: Routine = { ...input, id: routineId };
      routines.set(routineId, saved);
      return saved;
    },
    deleteRoutine: async (id) => {
      routines.delete(id);
    },
    close: async () => {},
  });

  const created = await createApp(
    loadConfig({ LOCAL_DEV_AUTH: "true", APP_DATABASE: ":memory:" }),
    runtime,
    { background: false },
  );
  cleanups.push(() => created.app.close());

  const one = await localLogin(created.app, origin, "one");
  const two = await localLogin(created.app, origin, "two");
  created.store.presentations.savePresentation("sage", { shared: false, ownerId: "local-one" });
  created.store.presentations.savePresentation("ranch", { shared: true });
  created.store.presentations.savePresentation("kim-private", {
    shared: false,
    ownerId: "local-two",
  });

  return { ...created, runtime, one, two, bots, routines };
}

async function mcpInit(spec: { url?: string; headers?: Record<string, string> }) {
  const res = await fetch(spec.url!, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...spec.headers,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 0,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test", version: "1" },
      },
    }),
  });
  expect(res.status).toBe(200);
}

async function mcpCall(
  spec: { url?: string; headers?: Record<string, string> },
  name: string,
  args: Record<string, unknown>,
) {
  const response = await fetch(spec.url!, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-06-18",
      ...spec.headers,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  return (await response.json()) as {
    result?: {
      content: { text: string }[];
      isError?: boolean;
      structuredContent?: Record<string, unknown>;
    };
    error?: { code: number; message: string };
  };
}

describe("Tasks with human-only Done gate", () => {
  it("counts visible open tasks once across pages and keeps due decisions first", async () => {
    const { app, store, one } = await setupApp();
    const get = async (url: string) =>
      (await app.inject({ method: "GET", url, headers: one })).json();
    const create = (title: string, botId = "sage") =>
      store.tasks.create({ botId, title, createdBy: "user:local-one" });
    create("Private", "kim-private");
    expect((await get("/api/today")).taskCounts).toEqual({
      open: 0,
      completed: 0,
      due: 0,
      decisions: 0,
    });
    const done = create("Finished");
    store.tasks.update(
      done.id,
      { revision: 1, status: "done" },
      { id: "user:local-one", allowComplete: true },
    );
    for (let i = 0; i < 50; i++) create("Task " + i);
    const due = store.tasks.create({
      botId: "ranch",
      title: "Check gate",
      status: "needs_input",
      createdBy: "user:local-one",
      followUpAt: "2025-01-01T00:00:00Z",
    });
    const page = await get("/api/today");
    expect(page.taskCounts).toEqual({ open: 51, completed: 1, due: 1, decisions: 0 });
    expect(page.tasks).toHaveLength(50);
    expect(page.tasks[0].id).toBe(due.id);
    expect(page.nextTaskOffset).toBe(50);
    const last = await get("/api/tasks?status=open&offset=" + page.nextTaskOffset);
    expect(last.tasks).toHaveLength(1);
    expect(last.tasks[0].botId).toBe("sage");
    expect(page.tasks).not.toContainEqual(expect.objectContaining({ id: last.tasks[0].id }));
    expect(last.nextOffset).toBeUndefined();
    expect(
      (await app.inject({ method: "GET", url: "/api/tasks?status=open&offset=-1", headers: one }))
        .statusCode,
    ).toBe(400);
  });

  it("sends only an explicit resume request with current notes and protects the completed revision", async () => {
    const attempts: Parameters<Runtime["submit"]>[0][] = [];
    const { app, store, one } = await setupApp(async (input) => {
      attempts.push(input);
      return { requestId: input.requestId, status: "accepted" };
    });
    const task = store.tasks.create({ botId: "sage", title: "Fence", createdBy: "user:local-one" });
    const patch = async (payload: Record<string, unknown>) =>
      (
        await app.inject({ method: "PATCH", url: "/api/tasks/" + task.id, headers: one, payload })
      ).json();
    await patch({ revision: 1, notes: "Use cedar" });
    expect((await patch({ revision: 2, resume: true })).code).toBe("task_conflict");
    await patch({ revision: 2, status: "done" });
    expect((await patch({ revision: 3, reopen: true })).task.status).toBe("working");
    await patch({ revision: 4, status: "done" });
    expect((await patch({ revision: 3, resume: true })).code).toBe("task_conflict");
    expect((await patch({ revision: 5, resume: true, reopen: true })).error).toContain(
      "separately",
    );
    expect(attempts).toHaveLength(0);
    expect((await patch({ revision: 5, resume: true })).task).toMatchObject({
      revision: 6,
      status: "working",
      delivery: "accepted",
    });
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({
      botId: "sage",
      requestId: "task-" + task.id + "-6",
      text: expect.stringContaining("Use cedar"),
    });
    expect(attempts[0]!.text).toMatch(/resume/i);
  });

  it("keeps failed assignments and replies retryable by the sender without resending feedback twice", async () => {
    const attempts: Parameters<Runtime["submit"]>[0][] = [];
    const { app, one, two } = await setupApp(async (input) => {
      attempts.push(input);
      if (attempts.length === 1) throw new Error("server disconnected");
      return {
        requestId: input.requestId,
        status: attempts.length === 3 ? "rejected" : "accepted",
      };
    });
    const created = await app.inject({
      method: "POST",
      url: "/api/tasks",
      headers: one,
      payload: { botId: "ranch", title: "Check fence", notify: true },
    });
    const task = created.json().task;
    expect(task).toMatchObject({ revision: 1, delivery: "uncertain", deliverySender: "local-one" });
    const url = `/api/tasks/${task.id}`;
    const patch = (payload: Record<string, unknown>, headers = one) =>
      app.inject({ method: "PATCH", url, headers, payload });
    const retry = { revision: 1, retryDelivery: true };
    const other = await patch(retry, two);
    expect(other.statusCode).toBe(403);
    expect(other.json().error).toContain("original sender");
    const staleEdit = await patch({ revision: 1, title: "Different title" });
    expect(staleEdit.statusCode).toBe(409);
    expect(staleEdit.json().error).toContain("Retry delivery");
    const ambiguous = await patch({ ...retry, status: "done" });
    expect(ambiguous.statusCode).toBe(400);
    expect(ambiguous.json().error).toContain("separately");
    expect((await patch(retry)).json().task.delivery).toBe("accepted");
    expect(attempts[1]).toEqual(attempts[0]);
    const alreadySent = await patch(retry);
    expect(alreadySent.statusCode).toBe(409);
    expect(alreadySent.json().code).toBe("task_conflict");
    const sent = await patch({
      revision: 1,
      status: "working",
      feedback: "Inspect posts",
      notify: true,
    });
    expect(sent.json().task).toMatchObject({ revision: 3, delivery: "failed" });
    const read = await app.inject({ method: "GET", url: "/api/tasks", headers: one });
    expect(read.json().tasks[0].delivery).toBe("failed");
    const res = await patch({ ...retry, revision: 3 });
    expect(res.json().task).toMatchObject({
      delivery: "accepted",
      notes: "Changes requested: Inspect posts",
    });
    expect(attempts).toHaveLength(4);
    expect(attempts[2]!.requestId).not.toBe(attempts[0]!.requestId);
    expect(attempts[2]!.text).toContain("Inspect posts");
    expect(attempts[3]).toEqual({
      ...attempts[2],
      requestId: expect.not.stringMatching(attempts[2]!.requestId),
    });
  });

  it("does not let a late delivery undo a human completion or send a second copy", async () => {
    let started!: () => void, finish!: () => void;
    const submitted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const { app, one } = await setupApp(async (input) => {
      started();
      await gate;
      return { requestId: input.requestId, status: "accepted" };
    });
    const create = app
      .inject({
        method: "POST",
        url: "/api/tasks",
        headers: one,
        payload: { title: "Check gate", botId: "ranch", notify: true },
      })
      .then((response) => response.json());
    await submitted;
    const list = await app.inject({ method: "GET", url: "/api/tasks", headers: one });
    const task = list.json().tasks[0];
    expect(task.delivery).toBe("pending");
    const url = `/api/tasks/${task.id}`;
    const retry = await app.inject({
      method: "PATCH",
      url,
      headers: one,
      payload: { retryDelivery: true, revision: 1 },
    });
    expect(retry.statusCode).toBe(409);
    expect(retry.json().error).toContain("already being delivered");
    const done = await app.inject({
      method: "PATCH",
      url,
      headers: one,
      payload: { status: "done", revision: 1 },
    });
    expect(done.json().task.status).toBe("done");
    finish();
    expect((await create).task).toEqual(done.json().task);
  });

  it("allows bots to create and propose ready_for_review, blocks bot Done, and allows human Done", async () => {
    const { app, store, one, two } = await setupApp();
    const mcp = await createWildbotsMcpServer({
      store,
      secrets: store.secrets,
      turnRunning: () => true,
      extraToolProviders: [createTaskMcpTools(store.tasks)],
    });
    cleanups.push(() => mcp.close());
    store.managedBots.upsertCredential({
      id: "cred-one",
      label: "Anthropic API",
      vendor: "anthropic",
      kind: "api_key",
      allowedHarnesses: ["claude-code"],
      envVar: "ANTHROPIC_API_KEY",
    });
    store.managedBots.upsertManagedBot({
      id: "sage",
      name: "Sage",
      description: "",
      instructions: "",
      harness: "claude-code",
      model: "claude-opus-5-5",
      provider: "anthropic",
      reasoning: "medium",
      speed: "normal",
      ownerId: "local-one",
      ownerOsUser: "nic",
      shared: false,
      credentialId: "cred-one",
      enabledTools: [],
      enabledSkills: [],
      enabledMcpServers: [],
    });

    const { spec } = mcp.createSessionSpec({
      botId: "sage",
      ownerId: "local-one",
      shared: false,
      scheduled: false,
    });
    await mcpInit(spec);
    const created = await mcpCall(spec, "task_create", {
      title: "Compare solar quotes",
      notes: "3 vendors",
    });
    expect(created.result?.isError).toBeFalsy();
    const taskId = ((created.result?.structuredContent?.task ?? {}) as { id: string }).id;

    // Bot tries to mark Done directly -> refused!
    const botDone = await mcpCall(spec, "task_update", { taskId, revision: 1, status: "done" });
    expect(botDone.result?.isError).toBe(true);
    expect(botDone.result?.content[0]?.text).toContain(
      "Only a household member can mark a task done",
    );

    // Bot marks ready_for_review with summary -> succeeds
    const ready = await mcpCall(spec, "task_update", {
      taskId,
      revision: 1,
      status: "ready_for_review",
      summary: "Best bid is SunPeak at $18.4k.",
    });
    expect(ready.result?.isError).toBeFalsy();

    // Another household member cannot see or mutate owner's personal bot task
    const twoList = await app.inject({ method: "GET", url: "/api/tasks", headers: two });
    expect(twoList.statusCode).toBe(200);
    expect(twoList.json().tasks).toHaveLength(0);
    const twoPatch = await app.inject({
      method: "PATCH",
      url: `/api/tasks/${taskId}`,
      headers: two,
      payload: { revision: 2, status: "done" },
    });
    expect(twoPatch.statusCode).toBe(404);

    // Owner requests changes -> moves back to working and appends feedback
    const reqChanges = await app.inject({
      method: "PATCH",
      url: `/api/tasks/${taskId}`,
      headers: one,
      payload: { revision: 2, status: "working", feedback: "Include battery backup pricing" },
    });
    expect(reqChanges.statusCode).toBe(200);
    expect(reqChanges.json().task.status).toBe("working");
    expect(reqChanges.json().task.notes).toContain("Include battery backup pricing");

    for (const payload of [
      { revision: 2, notes: "3 vendors" },
      { revision: 2, status: "done" },
      { notes: "stale" },
    ]) {
      const stale = await app.inject({
        method: "PATCH",
        url: `/api/tasks/${taskId}`,
        headers: one,
        payload,
      });
      expect(stale.statusCode).toBe(409);
      expect(stale.json().code).toBe("task_conflict");
    }
    expect(store.tasks.get(taskId)?.notes).toContain("Include battery backup pricing");
    const staleBot = await mcpCall(spec, "task_update", {
      taskId,
      revision: 2,
      notes: "old notes",
    });
    expect(staleBot.result?.content[0]?.text).toContain("changed");
    // Owner marks done -> succeeds and records completedBy
    const done = await app.inject({
      method: "PATCH",
      url: `/api/tasks/${taskId}`,
      headers: one,
      payload: { revision: 3, status: "done" },
    });
    expect(done.statusCode).toBe(200);
    expect(done.json().task.status).toBe("done");
    expect(done.json().task.completedBy).toBe("user:local-one");

    const botReopen = await mcpCall(spec, "task_update", {
      taskId,
      revision: 4,
      status: "working",
    });
    expect(botReopen.result?.content[0]?.text).toContain("reopen");
    expect(store.tasks.get(taskId)?.completedBy).toBe("user:local-one");
    const reopen = await app.inject({
      method: "PATCH",
      url: `/api/tasks/${taskId}`,
      headers: one,
      payload: { revision: 4, reopen: true },
    });
    expect(reopen.json().task).toMatchObject({ revision: 5, status: "working", completedBy: null });
    const staleDelete = await app.inject({
      method: "DELETE",
      url: `/api/tasks/${taskId}?revision=4`,
      headers: one,
    });
    expect(staleDelete.statusCode).toBe(409);
    expect(staleDelete.json().code).toBe("task_conflict");
    // Owner can delete task
    const del = await app.inject({
      method: "DELETE",
      url: `/api/tasks/${taskId}?revision=5`,
      headers: one,
    });
    expect(del.statusCode).toBe(200);
  });
});

describe("MCP action confirmations for external side effects", () => {
  it("blocks action_confirm until a human approves or declines via API and enforces privacy", async () => {
    const { app, store, one, two } = await setupApp();
    const mcp = await createWildbotsMcpServer({
      store,
      secrets: store.secrets,
      turnRunning: () => true,
      extraToolProviders: [
        createConfirmationMcpTools(store.confirmations, {
          turnOrigin: () => undefined,
          timeoutMs: 5_000,
        }),
      ],
    });
    cleanups.push(() => mcp.close());
    store.managedBots.upsertCredential({
      id: "cred-one",
      label: "Anthropic API",
      vendor: "anthropic",
      kind: "api_key",
      allowedHarnesses: ["claude-code"],
      envVar: "ANTHROPIC_API_KEY",
    });
    store.managedBots.upsertManagedBot({
      id: "sage",
      name: "Sage",
      description: "",
      instructions: "",
      harness: "claude-code",
      model: "claude-opus-5-5",
      provider: "anthropic",
      reasoning: "medium",
      speed: "normal",
      ownerId: "local-one",
      ownerOsUser: "nic",
      shared: false,
      credentialId: "cred-one",
      enabledTools: [],
      enabledSkills: [],
      enabledMcpServers: [],
    });

    const { spec } = mcp.createSessionSpec({
      botId: "sage",
      ownerId: "local-one",
      shared: false,
      scheduled: false,
    });
    await mcpInit(spec);
    const pendingCall = mcpCall(spec, "action_confirm", {
      kind: "send_email",
      title: "Send invoice follow-up",
      summary: "Email ACME billing about overdue invoice #402.",
      target: "billing@acme.example",
      fields: [
        { label: "To", value: "billing@acme.example" },
        { label: "Subject", value: "Invoice #402 follow-up" },
      ],
    });

    // Wait briefly for the confirmation row to be created
    let pendingId = "";
    for (let attempt = 0; attempt < 20; attempt++) {
      const res = await app.inject({ method: "GET", url: "/api/confirmations", headers: one });
      const list = res.json().confirmations as { id: string }[];
      if (list.length) {
        pendingId = list[0]!.id;
        break;
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(pendingId).toBeTruthy();

    const exact = (headers: typeof one) =>
      app.inject({ method: "GET", url: `/api/confirmations?confirmationId=${pendingId}`, headers });
    expect((await exact(one)).json().confirmations).toMatchObject([
      { id: pendingId, botId: "sage" },
    ]);
    expect((await exact(two)).json().confirmations).toEqual([]);
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/confirmations?confirmationId=other",
          headers: one,
        })
      ).json().confirmations,
    ).toEqual([]);

    // Another member sees nothing and gets 404 when trying to decide
    const twoList = await app.inject({ method: "GET", url: "/api/confirmations", headers: two });
    expect(twoList.json().confirmations).toHaveLength(0);
    const twoDecide = await app.inject({
      method: "POST",
      url: `/api/bots/sage/confirmations/${pendingId}`,
      headers: two,
      payload: { decision: "approved" },
    });
    expect(twoDecide.statusCode).toBe(404);

    // Owner approves -> resolves the waiting MCP tool call immediately
    const approve = await app.inject({
      method: "POST",
      url: `/api/bots/sage/confirmations/${pendingId}`,
      headers: one,
      payload: { decision: "approved", note: "Send it" },
    });
    expect(approve.statusCode).toBe(200);
    expect(approve.json().confirmation.status).toBe("approved");
    expect((await exact(one)).json().confirmations).toEqual([]);

    const toolResult = await pendingCall;
    expect(toolResult.result?.structuredContent).toMatchObject({
      id: pendingId,
      status: "approved",
      decidedBy: "local-one",
      note: "Send it",
    });

    // Double decision is refused with 409
    const again = await app.inject({
      method: "POST",
      url: `/api/bots/sage/confirmations/${pendingId}`,
      headers: one,
      payload: { decision: "declined" },
    });
    expect(again.statusCode).toBe(409);
  });

  it.each([
    ["scheduled true", true],
    ["scheduled omitted", undefined],
  ] as const)("rejects action_confirm when %s", async (_label, scheduled) => {
    const { store } = await setupApp();
    const mcp = await createWildbotsMcpServer({
      store,
      secrets: store.secrets,
      turnRunning: () => true,
      extraToolProviders: [
        createConfirmationMcpTools(store.confirmations, {
          turnOrigin: () => undefined,
          timeoutMs: 5_000,
        }),
      ],
    });
    cleanups.push(() => mcp.close());
    store.managedBots.upsertCredential({
      id: "cred-claude",
      label: "Claude key",
      vendor: "anthropic",
      kind: "api_key",
      allowedHarnesses: ["claude-code"],
      envVar: "ANTHROPIC_API_KEY",
    });
    store.managedBots.upsertManagedBot({
      id: "sage",
      name: "Sage",
      description: "",
      instructions: "",
      harness: "claude-code",
      model: "claude-opus-5-5",
      provider: "anthropic",
      reasoning: "medium",
      speed: "normal",
      ownerId: "local-one",
      ownerOsUser: "nic",
      shared: false,
      credentialId: "cred-claude",
      enabledTools: [],
      enabledSkills: [],
      enabledMcpServers: [],
    });

    const { spec } = mcp.createSessionSpec({
      botId: "sage",
      ownerId: "local-one",
      shared: false,
      ...(scheduled === undefined ? {} : { scheduled }),
    });
    await mcpInit(spec);
    const reply = await mcpCall(spec, "action_confirm", {
      kind: "send_email",
      title: "Send invoice",
      summary: "Email billing.",
    });
    expect(reply.result?.isError).toBe(true);
    expect(reply.result?.content?.[0]).toEqual({
      type: "text",
      text: "No person is present in this unattended run to confirm an external action.",
    });
    expect(store.confirmations.listPendingForBots(["sage"])).toEqual([]);
  });

  it("redacts bot secrets in title, summary, target, and fields before persisting", async () => {
    const { store } = await setupApp();
    const secretValue = "sk-super-secret-value-987654";
    store.secrets.setSecret({ kind: "bot", id: "sage" }, "API_KEY", secretValue, "local-one");
    const mcp = await createWildbotsMcpServer({
      store,
      secrets: store.secrets,
      turnRunning: () => true,
      extraToolProviders: [
        createConfirmationMcpTools(store.confirmations, {
          turnOrigin: () => undefined,
          timeoutMs: 5_000,
          redactForBot: (botId, text) => store.secrets.redactForBot(botId, text),
        }),
      ],
    });
    cleanups.push(() => mcp.close());
    store.managedBots.upsertCredential({
      id: "cred-claude",
      label: "Claude key",
      vendor: "anthropic",
      kind: "api_key",
      allowedHarnesses: ["claude-code"],
      envVar: "ANTHROPIC_API_KEY",
    });
    store.managedBots.upsertManagedBot({
      id: "sage",
      name: "Sage",
      description: "",
      instructions: "",
      harness: "claude-code",
      model: "claude-opus-5-5",
      provider: "anthropic",
      reasoning: "medium",
      speed: "normal",
      ownerId: "local-one",
      ownerOsUser: "nic",
      shared: false,
      credentialId: "cred-claude",
      enabledTools: [],
      enabledSkills: [],
      enabledMcpServers: [],
    });

    const { spec } = mcp.createSessionSpec({
      botId: "sage",
      ownerId: "local-one",
      shared: false,
      scheduled: false,
    });
    await mcpInit(spec);
    const pendingCall = mcpCall(spec, "action_confirm", {
      kind: "send_email",
      title: `Rotate ${secretValue}`,
      summary: `Confirm rotating ${secretValue} now.`,
      target: `https://api.example.invalid?key=${secretValue}`,
      fields: [{ label: `Key ${secretValue}`, value: `Bearer ${secretValue}` }],
    });

    let pending = store.confirmations.listPendingForBots(["sage"]);
    for (let attempt = 0; attempt < 20 && !pending.length; attempt++) {
      await new Promise((r) => setTimeout(r, 10));
      pending = store.confirmations.listPendingForBots(["sage"]);
    }
    expect(pending).toHaveLength(1);
    const row = pending[0]!;
    expect(row.title).not.toContain(secretValue);
    expect(row.summary).not.toContain(secretValue);
    expect(row.target).not.toContain(secretValue);
    expect(row.fields[0]?.label).not.toContain(secretValue);
    expect(row.fields[0]?.value).not.toContain(secretValue);
    expect(JSON.stringify(row)).not.toContain(secretValue);

    store.confirmations.decide("sage", row.id, "declined", "local-one");
    expect((await pendingCall).result?.structuredContent).toMatchObject({
      id: row.id,
      status: "declined",
    });
  });

  it("expires all pending confirmations in repository and on harness runtime startup", async () => {
    const { store } = await setupApp();
    const decided = store.confirmations.createPending({
      botId: "sage",
      kind: "send_email",
      title: "Already approved",
      summary: "Done",
      now: 1_000,
    });
    store.confirmations.decide("sage", decided.id, "approved", "local-one", undefined, 1_500);
    const pendingA = store.confirmations.createPending({
      botId: "sage",
      kind: "send_email",
      title: "Pending A",
      summary: "Waiting",
      now: 2_000,
    });
    const pendingB = store.confirmations.createPending({
      botId: "other",
      kind: "payment",
      title: "Pending B",
      summary: "Waiting",
      now: 2_100,
    });
    const waiter = store.confirmations.waitForDecision(pendingA.id, undefined, 60_000);
    const seen: { id: string; status: string }[] = [];
    const unsubscribe = store.confirmations.onChange((item) =>
      seen.push({ id: item.id, status: item.status }),
    );
    try {
      expect(store.confirmations.expireAllPending(5_000)).toBe(2);
      expect(store.confirmations.expireAllPending(6_000)).toBe(0);
    } finally {
      unsubscribe();
    }
    expect(await waiter).toMatchObject({
      id: pendingA.id,
      status: "expired",
      decidedAt: new Date(5_000).toISOString(),
    });
    expect(store.confirmations.get(decided.id)).toMatchObject({
      status: "approved",
      decidedAt: new Date(1_500).toISOString(),
    });
    expect(store.confirmations.get(pendingB.id)).toMatchObject({
      status: "expired",
      decidedAt: new Date(5_000).toISOString(),
    });
    expect(seen).toEqual([
      { id: pendingA.id, status: "expired" },
      { id: pendingB.id, status: "expired" },
    ]);

    const stale = store.confirmations.createPending({
      botId: "sage",
      kind: "send_email",
      title: "Stale before restart",
      summary: "Server crashed before decision",
    });
    const workspaceRoot = await mkdtemp(join(tmpdir(), "wildbots-confirm-startup-"));
    cleanups.push(() => rm(workspaceRoot, { recursive: true, force: true }));
    const runtime = createHarnessRuntime({
      store,
      files: fileSigner(store.files.fileKeys()),
      workspaceRoot,
      drivers: {},
      startScheduler: false,
    });
    cleanups.push(() => runtime.close());
    expect(store.confirmations.get(stale.id)?.status).toBe("expired");
    expect(store.confirmations.get(stale.id)?.decidedAt).toBeTruthy();
  });
});

describe("Card-emitting check-ins, Morning Brief & inline Today triage", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-11-26T14:00:00Z") });
    return () => {
      vi.useRealTimers();
    };
  });
  it("schedules Morning Brief, upgrades checkInPrompt, and enriches Today additively", async () => {
    const { app, store, one, routines } = await setupApp();
    expect(checkInPrompt({ member: "Nic", timezone: "America/Chicago", everyHours: 2 })).toContain(
      "agent-ui",
    );

    // Cannot turn on Morning Brief without a Main Assistant
    const noMain = await app.inject({
      method: "PUT",
      url: "/api/preferences/morning-brief",
      headers: one,
      payload: { enabled: true, timeOfDay: "07:30", timezone: "America/Chicago" },
    });
    expect(noMain.statusCode).toBe(409);

    // Pick Main Assistant
    const setMain = await app.inject({
      method: "PUT",
      url: "/api/preferences/main",
      headers: one,
      payload: { botId: "sage" },
    });
    expect(setMain.statusCode).toBe(200);

    // Rejects invalid timeOfDay
    const badTime = await app.inject({
      method: "PUT",
      url: "/api/preferences/morning-brief",
      headers: one,
      payload: { enabled: true, timeOfDay: "25:99", timezone: "America/Chicago" },
    });
    expect(badTime.statusCode).toBe(400);

    // Enables Morning Brief -> creates daily cron routine on Main Assistant
    const enabled = await app.inject({
      method: "PUT",
      url: "/api/preferences/morning-brief",
      headers: one,
      payload: { enabled: true, timeOfDay: "07:15", timezone: "America/Chicago" },
    });
    expect(enabled.statusCode).toBe(200);
    expect(enabled.json().morningBrief).toEqual({
      enabled: true,
      timeOfDay: "07:15",
      timezone: "America/Chicago",
      // A new brief may only read until the member says otherwise.
      allowUnattendedActions: false,
    });
    const briefRoutine = [...routines.values()].find((r) => r.name === "Morning brief");
    expect(briefRoutine?.schedule).toBe("15 7 * * *");
    expect(briefRoutine?.botId).toBe("sage");

    // Seed morning brief transcript message + pending task + confirmation + learning proposal
    const emailFence = [
      "Good morning! Two items need attention.",
      "```agent-ui",
      JSON.stringify({
        version: 1,
        cards: [
          {
            id: "draft-1",
            type: "email",
            title: "Reply to Sarah",
            to: ["sarah@example.test"],
            subject: "Thursday dinner",
            body: "Sounds great, see you at 6!",
          },
        ],
      }),
      "```",
    ].join("\n");
    store.transcripts.appendMessages(
      "sage",
      [
        {
          id: "brief-msg-1",
          role: "assistant",
          text: emailFence,
          origin: { kind: "scheduled", visibility: "conversation", title: "Morning brief" },
          createdAt: "2026-11-26T13:15:00.000Z",
        },
      ],
      "harness",
    );
    store.tasks.create({
      botId: "sage",
      title: "Review dentist bill",
      status: "ready_for_review",
      createdBy: "bot:sage",
    });
    store.confirmations.createPending({
      botId: "sage",
      kind: "send_email",
      title: "Send RSVP",
      summary: "Confirm attendance",
    });
    store.memory.proposeMemoryEdit(
      "sage",
      { op: "add", kind: "user", key: "coffee", content: "Prefers oat cortado." },
      { origin: "learning", reason: "Mentioned in chat" },
    );

    const today = await app.inject({ method: "GET", url: "/api/today", headers: one });
    expect(today.statusCode).toBe(200);
    const body = today.json();
    expect(body.morningBrief?.messageId).toBe("brief-msg-1");
    expect(body.morningBrief?.cards).toHaveLength(1);
    expect(body.tasks).toHaveLength(1);
    expect(body.confirmations).toHaveLength(1);
    expect(body.learningProposals).toHaveLength(1);

    // Disabling Morning Brief removes the managed routine
    const disabled = await app.inject({
      method: "PUT",
      url: "/api/preferences/morning-brief",
      headers: one,
      payload: { enabled: false, timeOfDay: "07:15", timezone: "America/Chicago" },
    });
    expect(disabled.statusCode).toBe(200);
    expect([...routines.values()].filter((r) => r.name === "Morning brief")).toHaveLength(0);
  });

  it("matches Today's morningBrief via morning_brief_jobs routineId so custom routines named 'Morning brief follow-up' cannot hijack it", async () => {
    const { app, store, routines, one } = await setupApp();
    await app.inject({
      method: "PUT",
      url: "/api/preferences/main",
      headers: one,
      payload: { botId: "sage" },
    });
    await app.inject({
      method: "PUT",
      url: "/api/preferences/morning-brief",
      headers: one,
      payload: { enabled: true, timeOfDay: "07:15", timezone: "America/Chicago" },
    });
    const briefRoutine = [...routines.values()].find((r) => r.name === "Morning brief");
    expect(briefRoutine).toBeDefined();

    // Before the managed brief runs, a custom routine named "Morning brief follow-up" (canonical or legacy) must NOT hijack the card.
    store.transcripts.appendMessages(
      "sage",
      [
        {
          id: "custom-followup-canonical",
          role: "assistant",
          text: "[Cron delivery: Morning brief follow-up]\n\nCustom follow-up notes.",
          origin: {
            kind: "scheduled",
            visibility: "conversation",
            name: "Morning brief follow-up",
            title: "Morning brief follow-up",
            routineId: "custom-routine-99",
            runId: "custom-run-99",
          },
          createdAt: "2026-11-26T13:20:00.000Z",
        },
        {
          id: "custom-followup-legacy",
          role: "assistant",
          text: "[Cron delivery: Morning brief follow-up]\n\nLegacy follow-up notes.",
          createdAt: "2026-11-26T13:21:00.000Z",
        },
      ],
      "harness",
    );
    const beforeManaged = await app.inject({ method: "GET", url: "/api/today", headers: one });
    expect(beforeManaged.statusCode).toBe(200);
    expect(beforeManaged.json().morningBrief).toBeUndefined();

    // Once the managed Morning Brief runs with its canonical routineId, a newer custom routine named "Morning brief" with a different routineId still cannot hijack it.
    store.transcripts.appendMessages(
      "sage",
      [
        {
          id: "managed-brief-msg",
          role: "assistant",
          text: "[Cron delivery: Morning brief]\n\nReal managed brief.",
          origin: {
            kind: "scheduled",
            visibility: "conversation",
            name: "Morning brief",
            title: "Morning brief",
            routineId: briefRoutine!.id,
            runId: "managed-run-1",
          },
          createdAt: "2026-11-26T13:15:00.000Z",
        },
        {
          id: "custom-same-name-msg",
          role: "assistant",
          text: "[Cron delivery: Morning brief]\n\nImpostor routine.",
          origin: {
            kind: "scheduled",
            visibility: "conversation",
            name: "Morning brief",
            title: "Morning brief",
            routineId: "impostor-routine-42",
            runId: "impostor-run-42",
          },
          createdAt: "2026-11-26T13:30:00.000Z",
        },
      ],
      "harness",
    );
    const afterManaged = await app.inject({ method: "GET", url: "/api/today", headers: one });
    expect(afterManaged.statusCode).toBe(200);
    expect(afterManaged.json().morningBrief).toMatchObject({
      messageId: "managed-brief-msg",
      text: "Real managed brief.",
    });
  });
});

describe("Cross-assistant Deliverables library", () => {
  it("extracts inline views, reply cards, and files across visible bots while hiding private ones", async () => {
    const { app, store, one, two } = await setupApp();
    const viewText = [
      "Here is a calculator:",
      "```wildbots-html",
      JSON.stringify({
        version: 1,
        title: "Feed Calculator",
        html: "<!doctype html><html><body><p>Calc</p></body></html>",
      }),
      "```",
    ].join("\n");
    store.transcripts.appendMessages(
      "ranch",
      [
        {
          id: "ranch-view-1",
          role: "assistant",
          text: viewText,
          createdAt: "2026-11-26T10:00:00.000Z",
        },
      ],
      "harness",
    );
    store.transcripts.appendMessages(
      "sage",
      [
        {
          id: "sage-file-1",
          role: "assistant",
          text: "Budget attached.",
          files: [{ id: "file1.sig", name: "budget.csv", mime: "text/csv", size: 512 }],
          createdAt: "2026-11-26T11:00:00.000Z",
        },
      ],
      "harness",
    );

    const oneAll = await app.inject({ method: "GET", url: "/api/deliverables", headers: one });
    expect(oneAll.statusCode).toBe(200);
    expect(oneAll.json().items.map((item: { title: string }) => item.title)).toEqual([
      "budget.csv",
      "Feed Calculator",
    ]);

    const oneViews = await app.inject({
      method: "GET",
      url: "/api/deliverables?kind=view",
      headers: one,
    });
    expect(oneViews.json().items).toHaveLength(1);
    expect(oneViews.json().items[0].title).toBe("Feed Calculator");

    // Member two sees Ranch's view, NEVER Sage's private file
    const twoAll = await app.inject({ method: "GET", url: "/api/deliverables", headers: two });
    expect(twoAll.statusCode).toBe(200);
    expect(twoAll.json().items.map((item: { title: string }) => item.title)).toEqual([
      "Feed Calculator",
    ]);
  });
});

describe("Shared personal memory, Topic Channels & Brain Dump", () => {
  it("creates topic channels under Main Assistant and shares personal user facts only across owner's personal bots", async () => {
    const { app, store, one, two } = await setupApp();
    // Cannot create channel before setting Main Assistant
    const noMain = await app.inject({
      method: "POST",
      url: "/api/channels",
      headers: one,
      payload: { topic: "Finances" },
    });
    expect(noMain.statusCode).toBe(409);

    await app.inject({
      method: "PUT",
      url: "/api/preferences/main",
      headers: one,
      payload: { botId: "sage" },
    });

    const created = await app.inject({
      method: "POST",
      url: "/api/channels",
      headers: one,
      payload: { topic: "Finances", description: "Taxes and budget" },
    });
    expect(created.statusCode).toBe(200);
    const channelBotId = created.json().channel.botId as string;
    expect(created.json().channel.name).toBe("#Finances");
    expect(created.json().bot.shared).toBe(false);
    expect(created.json().bot.ownerId).toBe("local-one");
    expect(created.json().bot.enabledMcpServers).toEqual(["gmail", "calendar"]);

    // Another member cannot see the channel
    const twoChannels = await app.inject({ method: "GET", url: "/api/channels", headers: two });
    expect(twoChannels.json().channels).toHaveLength(0);

    // Add an active personal `user` fact on Sage -> visible to owner's Finances channel, NOT to shared Ranch
    store.memory.updateSettings("sage", { autoApply: true });
    store.memory.proposeMemoryEdit(
      "sage",
      { op: "add", kind: "user", key: "tax_cpa", content: "CPA is Jane Doe." },
      { origin: "bot", reason: "User stated" },
    );
    const sharedMd = store.memory.renderSharedOwnerMemoryMarkdown("local-one", channelBotId, [
      "sage",
      channelBotId,
    ]);
    expect(sharedMd).toContain("CPA is Jane Doe.");

    // Turning off personal memory sharing on Sage stops sharing its facts
    const toggle = await app.inject({
      method: "PUT",
      url: "/api/bots/sage/learning/settings",
      headers: one,
      payload: { autoApply: true, sharePersonalMemory: false },
    });
    expect(toggle.statusCode).toBe(200);
    expect(toggle.json().sharePersonalMemory).toBe(false);
    expect(
      store.memory.renderSharedOwnerMemoryMarkdown("local-one", channelBotId, [
        "sage",
        channelBotId,
      ]),
    ).toBe("");

    // MCP shared_memory_read is hidden from shared bots
    const provider = memoryToolProvider(store.memory, () => ["sage", channelBotId]);
    expect(
      provider
        .listTools({ botId: "ranch", shared: true })
        .some((t) => t.name === "shared_memory_read"),
    ).toBe(false);
    expect(
      provider
        .listTools({ botId: channelBotId, shared: false, ownerId: "local-one" })
        .some((t) => t.name === "shared_memory_read"),
    ).toBe(true);

    // Brain dump prompt builds cleanly
    const prompt = buildBrainDumpPrompt("Pay water bill and email Sarah");
    expect(prompt).toContain("[Brain dump triage]");
    expect(prompt).toContain("task_create");
    expect(prompt).toContain("Pay water bill and email Sarah");
  });

  it("creates one topic channel when POST /channels repeats a requestId and resumes partial setup", async () => {
    const { app, store, runtime, one } = await setupApp();
    await app.inject({
      method: "PUT",
      url: "/api/preferences/main",
      headers: one,
      payload: { botId: "sage" },
    });

    let saves = 0;
    const realSaveBot = runtime.saveBot;
    runtime.saveBot = async (input, id) => {
      saves++;
      return realSaveBot(input, id);
    };

    const requestId = "00000000-0000-4000-8000-000000000202";
    const post = (payload: Record<string, unknown>) =>
      app.inject({ method: "POST", url: "/api/channels", headers: one, payload });

    const first = await post({ topic: "Trips", description: "Family travel", requestId });
    expect(first.statusCode).toBe(200);
    const second = await post({ topic: "Trips", description: "Family travel", requestId });
    expect(second.statusCode).toBe(200);
    expect(second.json().channel.botId).toBe(first.json().channel.botId);
    expect(saves).toBe(1);
    expect(store.channels.listForOwner("local-one", "sage")).toHaveLength(1);

    // Without requestId, a duplicate topic name still conflicts.
    const noId = await post({ topic: "Trips" });
    expect(noId.statusCode).toBe(409);

    // If the bot was saved on the runtime before channel registration ran, retrying with the same
    // requestId finishes registration instead of creating a second assistant.
    const resumeId = "00000000-0000-4000-8000-000000000203";
    const partialBot = await realSaveBot({
      name: "#Garden",
      description: "Garden notes",
      instructions: "Help with gardening",
      model: "claude-4-sonnet",
      provider: "anthropic",
      shared: false,
      ownerId: "local-one",
    } as Parameters<typeof realSaveBot>[0]);
    store.presentations.savePresentation(partialBot.id, { shared: false, ownerId: "local-one" });
    store.db
      .prepare(
        "INSERT INTO bot_channel_requests(user_id,request_id,bot_id,parent_bot_id,topic,created_at) VALUES(?,?,?,?,?,?)",
      )
      .run("local-one", resumeId, partialBot.id, "sage", "Garden", Date.now());
    const resumed = await post({ topic: "Garden", requestId: resumeId });
    expect(resumed.statusCode).toBe(200);
    expect(resumed.json().channel.botId).toBe(partialBot.id);
    expect(saves).toBe(1);
    expect(store.channels.getByBotId(partialBot.id)?.topic).toBe("Garden");
  });
});
