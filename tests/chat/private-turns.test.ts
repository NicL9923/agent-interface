import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../../src/server/app.js";
import { loadConfig } from "../../src/server/config.js";
import { fileSigner } from "../../src/server/file-signer.js";
import type {
  HarnessEvent,
  HarnessSession,
  HarnessTurnInput,
} from "../../src/server/harness/driver.js";
import { createHarnessRuntime } from "../../src/server/harness/runtime.js";
import { createConfirmationMcpTools } from "../../src/server/mcp/confirmation-tools.js";
import { createTranscriptMcpTools } from "../../src/server/mcp/transcript-tools.js";
import { managedRunContext } from "../../src/server/main-assistant.js";
import { Store } from "../../src/server/store.js";
import { privateOwners } from "../../src/server/turn-privacy.js";
import type { WireQueueItem } from "../../src/shared/queue.js";
import { defaultPreferences, type TurnEvent } from "../../src/shared/types.js";
import { localLogin } from "../helpers/server.js";

const origin = "http://127.0.0.1:3000";
/** The one word only a private turn says. Nothing another member reads may hold it. */
const MARKER = "zqharvest99318";
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function until(done: () => boolean) {
  for (let i = 0; !done(); i++) {
    if (i > 400) throw new Error("Timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

type Event = HarnessEvent extends infer E ? (E extends unknown ? Omit<E, "turnId"> : never) : never;
type Session = {
  id: string;
  /** What the session opened with. */
  prompt: string;
  turn?: HarnessTurnInput;
  steered: string[];
  emit: (event: Event) => void;
};

/** The real app over the real harness: a shared assistant, and member one's private one. */
async function setup() {
  const directory = mkdtempSync(join(tmpdir(), "wildbots-private-turns-"));
  const store = new Store(":memory:");
  const sessions: Session[] = [];
  const runtime = createHarnessRuntime({
    store,
    drivers: {
      codex: {
        id: "codex",
        displayName: "codex",
        capabilities: {
          nativeSteering: true,
          resumable: true,
          supportsMcp: true,
          supportsImages: true,
          supportsReasoning: true,
          supportsSpeed: true,
        },
        probe: async () => ({ available: true }),
        listModels: async () => [],
        async openSession(spec) {
          let listener!: (event: HarnessEvent) => void;
          const state: Session = {
            id: `session-${sessions.length}`,
            prompt: spec.systemPrompt ?? "",
            steered: [],
            emit: (event) =>
              listener({ ...event, turnId: state.turn!.turnId } as unknown as HarnessEvent),
          };
          sessions.push(state);
          const session: HarnessSession = {
            id: state.id,
            providerSessionId: state.id,
            events(next) {
              listener = next;
              listener({ type: "session.ready", providerSessionId: state.id });
              return () => {};
            },
            async startTurn(input) {
              state.turn = input;
              listener({ type: "turn.started", turnId: input.turnId });
            },
            async answerQuestion() {},
            async steer(input) {
              state.steered.push(input.text);
            },
            async interrupt() {},
            async close() {},
          };
          return session;
        },
      },
    },
    workspaceRoot: directory,
    files: fileSigner(store.files.fileKeys()),
    backgroundMaintenance: false,
  });
  const { app, routes } = await createApp(
    loadConfig({ LOCAL_DEV_AUTH: "true", APP_DATABASE: ":memory:" }),
    runtime,
    { store, background: false },
  );
  cleanups.push(
    () => rmSync(directory, { recursive: true, force: true }),
    async () => {
      app.server.closeAllConnections();
      await app.close();
    },
  );
  const base = await app.listen({ port: 0, host: "127.0.0.1" });
  const owner = await localLogin(app, origin, "one"),
    other = await localLogin(app, origin, "two");
  store.managedBots.upsertCredential({
    id: "cred",
    label: "Codex",
    vendor: "openai",
    kind: "subscription",
    source: "cli_login",
    ownerId: "local-one",
    allowedHarnesses: ["codex"],
  });
  const create = async (name: string, shared: boolean) => {
    const bot = await runtime.saveBot({
      name,
      harness: "codex",
      model: "gpt-5.4",
      instructions: "Help.",
      credentialId: "cred",
      ownerId: "local-one",
      shared,
    });
    if (!shared) store.presentations.savePresentation(bot.id, { shared, ownerId: "local-one" });
    return bot;
  };
  const shared = await create("Scout", true);
  const secret = await create("Orchard", false);
  for (const userId of ["local-one", "local-two"])
    store.personalState.savePreferences(userId, {
      ...defaultPreferences,
      followBots: [shared.id],
    });
  /** The turn the shared assistant is running, once its prompt has been sent. */
  const running = async (botId = shared.id) => {
    let found: Session | undefined;
    await until(() => {
      const runId = runtime.turn(botId)?.message.runId;
      found = sessions.findLast((session) => !!runId && !!session.turn?.turnId.includes(runId));
      return !!found;
    });
    return found!;
  };
  return {
    app,
    routes,
    base,
    store,
    runtime,
    sessions,
    owner,
    other,
    shared,
    secret,
    running,
    create,
  };
}
type Setup = Awaited<ReturnType<typeof setup>>;

async function watch(s: Setup, headers: Setup["owner"]) {
  const controller = new AbortController();
  cleanups.push(() => controller.abort());
  const response = await fetch(
    `${s.base}/api/bots/${s.shared.id}/events?inflight=3&livePreviews=1&state=1&drafts=1&queue=1`,
    { headers: { cookie: headers.cookie }, signal: controller.signal },
  );
  expect(response.status).toBe(200);
  const got = { text: "" };
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  void (async () => {
    for (;;) {
      const chunk = await reader.read().catch(() => ({ done: true, value: "" }));
      if (chunk.done) return;
      got.text += chunk.value;
    }
  })();
  const turns = () =>
    [...got.text.matchAll(/event: turn\ndata: (.+)\n\n/g)].map(
      (match) => JSON.parse(match[1]!) as TurnEvent,
    );
  return { got, turns };
}

const confirmationTools = (s: Setup) =>
  createConfirmationMcpTools(s.store.confirmations, {
    turnOrigin: (botId: string, sessionKey: string) => s.runtime.turnOrigin(botId, sessionKey),
    timeoutMs: 60_000,
  } as Parameters<typeof createConfirmationMcpTools>[1]);

/**
 * A private assistant hands off to the shared one, and the turn says the marker every way a turn can:
 * the prompt, reasoning, a progress line, tool arguments and results, a file, a question, an approval,
 * a second hand-off waiting in the queue and the reply.
 */
async function privateTurn(s: Setup) {
  await s.runtime.deliverBotMessage({
    sourceBotId: s.secret.id,
    targetBotId: s.shared.id,
    message: `orchard ${MARKER} prompt`,
  });
  const session = await s.running();
  session.emit({ type: "reasoning.delta", delta: `thinking of ${MARKER}` });
  session.emit({ type: "text.delta", delta: `Looking up the orchard ${MARKER} now.` });
  session.emit({
    type: "tool.started",
    callId: "lookup",
    name: "terminal",
    arguments: `cat ${MARKER}`,
  });
  s.runtime.recordArtifact({
    botId: s.shared.id,
    sessionKey: session.id,
    file: { id: "file-private", name: `${MARKER}.txt`, mime: "text/plain" },
  });
  session.emit({
    type: "tool.completed",
    callId: "lookup",
    name: "terminal",
    output: `file-private ${MARKER} ${"word ".repeat(300)}`,
  });
  session.emit({ type: "tool.started", callId: "slow", name: "terminal", arguments: MARKER });
  session.emit({
    type: "question.asked",
    requestId: "size",
    prompt: `How big is ${MARKER}?`,
    title: `About ${MARKER}`,
    questions: [{ id: "size", question: `Size of ${MARKER}?` }],
  });
  const stop = new AbortController();
  cleanups.push(() => stop.abort());
  const approval = Promise.resolve(
    confirmationTools(s).callTool(
      {
        botId: s.shared.id,
        sessionKey: session.id,
        scheduled: false,
      } as Parameters<ReturnType<typeof createConfirmationMcpTools>["callTool"]>[0],
      "action_confirm",
      { kind: "external_write", title: `Send ${MARKER}`, summary: `Send ${MARKER} on` },
      stop.signal,
    ),
  );
  void approval.catch(() => {});
  await s.runtime.deliverBotMessage({
    sourceBotId: s.secret.id,
    targetBotId: s.shared.id,
    message: `queued ${MARKER}`,
  });
  return session;
}

/** Ends the private turn with a reply, and drops the hand-off still queued behind it. */
async function finishTurn(s: Setup, session: Session) {
  await until(() => s.store.confirmations.listPendingForBots([s.shared.id]).length === 1);
  const [confirmation] = s.store.confirmations.listPendingForBots([s.shared.id]);
  const runId = s.runtime.turn(s.shared.id)!.message.runId!;
  await s.runtime.answerRequest(s.shared.id, `${runId}:size`, { size: "large" });
  s.store.confirmations.decide(s.shared.id, confirmation!.id, "declined", "local-one");
  for (const item of s.store.queue.list(s.shared.id))
    if (item.status === "queued") s.store.queue.cancel(s.shared.id, item.id);
  session.emit({ type: "turn.completed", text: `The ${MARKER} is large.`, stopReason: "end_turn" });
  await until(() => s.runtime.turn(s.shared.id) === undefined);
  return { runId, replyId: `harness-reply-${runId}` };
}

/** Every GET route, asked about the shared assistant, the finished or running private turn. */
function urls(s: Setup, replyId: string) {
  const values: Record<string, string> = {
    botId: s.shared.id,
    sessionId: s.shared.id,
    messageId: replyId,
    callId: "lookup",
    cardId: "card",
    routineId: "routine",
    resultId: "result",
    roomId: "room",
    flowId: "f".repeat(24),
    audioId: "audio",
    requestId: randomUUID(),
  };
  const queries: Record<string, string[]> = {
    "/api/search": [`q=${MARKER}`, "q=orchard", `q=${MARKER}&botId=${s.shared.id}`],
    "/api/today": ["", "since=2000-01-01T00:00:00.000Z"],
    "/api/bots/:botId/history/:sessionId": ["offset=0", `messageId=${replyId}`],
    "/api/bots/:id/conversation": ["", "compactTools=1&livePreviews=1", "turns=1"],
    "/api/bots/:id/queue": ["", "includeSettled=true"],
  };
  const gets = new Set(
    s.routes
      .filter(
        (route) =>
          route.method === "GET" && route.url.startsWith("/api/") && !route.url.endsWith("/events"),
      )
      .map((route) => route.url),
  );
  return [...gets].flatMap((pattern) => {
    const path = pattern.replace(/:(\w+)/g, (_, name: string) => {
      if (name === "id") return pattern.startsWith("/api/bots/") ? s.shared.id : randomUUID();
      // A new parameter needs a value here, so a new route cannot be walked blind.
      expect(values[name], `${pattern} has a parameter the walk does not fill`).toBeDefined();
      return values[name]!;
    });
    return (queries[pattern] ?? [""]).map((query) => ({
      pattern,
      url: query ? `${path}?${query}` : path,
    }));
  });
}

async function walk(s: Setup, headers: Setup["owner"], replyId: string) {
  const holding = new Set<string>();
  const bodies: string[] = [];
  for (const { pattern, url } of urls(s, replyId)) {
    const body = (await s.app.inject({ url, headers })).body;
    if (body.toLowerCase().includes(MARKER)) {
      holding.add(pattern);
      bodies.push(`${url}: ${body.slice(Math.max(0, body.indexOf(MARKER) - 200)).slice(0, 400)}`);
    }
  }
  return { holding, bodies };
}

const outbox = (s: Setup, userId: string) =>
  (
    s.store.db.prepare("SELECT payload FROM outbox WHERE user_id=?").all(userId) as {
      payload: string;
    }[]
  ).map((row) => row.payload);

describe("a turn that came from another member's private assistant", () => {
  it("shows none of it on any read while it runs, and all of it to its owner", async () => {
    const s = await setup();
    const theirs = await watch(s, s.other);
    const mine = await watch(s, s.owner);
    await privateTurn(s);
    await until(() => mine.turns().some((event) => event.toolCalls.length > 1));
    await until(() => theirs.turns().length > 0);
    await new Promise((resolve) => setTimeout(resolve, 50));

    const replyId = `harness-reply-${s.runtime.turn(s.shared.id)!.message.runId}`;
    expect((await walk(s, s.other, replyId)).bodies).toEqual([]);
    expect(theirs.got.text).not.toContain(MARKER);
    expect([...(await walk(s, s.owner, replyId)).holding]).toEqual(
      expect.arrayContaining([
        "/api/bots/:id/conversation",
        "/api/bots/:id/queue",
        "/api/bots/:botId/history/:sessionId",
        "/api/confirmations",
        "/api/search",
        "/api/today",
      ]),
    );
    expect(mine.got.text).toContain(MARKER);
  });

  it("lets another member change nothing they cannot read in the queue, and all of theirs around it", async () => {
    const s = await setup();
    await privateTurn(s);
    const mine = s.store.queue.enqueue({
      botId: s.shared.id,
      requestId: randomUUID(),
      senderId: "local-two",
      senderName: "Two",
      text: "Feed the goats",
    });
    const base = `/api/bots/${s.shared.id}/queue`;
    const list = async (headers: Setup["owner"]) =>
      (await s.app.inject({ url: base, headers })).json<{ items: WireQueueItem[] }>().items;
    const hidden = (await list(s.other)).find((item) => item.restricted)!;
    expect(hidden.text).not.toContain(MARKER);
    expect((await list(s.owner)).filter((item) => item.restricted)).toEqual([]);
    const before = s.store.queue.get(s.shared.id, hidden.id);

    const attempts = [
      { method: "PATCH", url: `${base}/${hidden.id}`, payload: { text: "Rewritten" } },
      { method: "POST", url: `${base}/${hidden.id}/reorder`, payload: { beforeItemId: null } },
      { method: "POST", url: `${base}/${hidden.id}/send-now`, payload: {} },
      { method: "DELETE", url: `${base}/${hidden.id}` },
    ] as const;
    for (const attempt of attempts) {
      const response = await s.app.inject({ ...attempt, headers: s.other });
      expect([attempt.method, attempt.url, response.statusCode, response.json().code]).toEqual([
        attempt.method,
        attempt.url,
        409,
        "queue_item_private",
      ]);
      expect(response.body).not.toContain(MARKER);
    }
    expect(s.store.queue.get(s.shared.id, hidden.id)).toEqual(before);

    // Their own message still moves past the hidden one, changes and goes.
    const own = `${base}/${mine.id}`;
    for (const attempt of [
      { method: "POST", url: `${own}/reorder`, payload: { beforeItemId: hidden.id } },
      { method: "PATCH", url: own, payload: { text: "Feed the hens" } },
      { method: "POST", url: `${own}/send-now`, payload: {} },
      { method: "DELETE", url: own },
    ] as const) {
      const response = await s.app.inject({ ...attempt, headers: s.other });
      expect([attempt.method, response.statusCode]).toEqual([attempt.method, 200]);
      expect(response.body).not.toContain(MARKER);
    }
    const cancelled = await s.app.inject({
      method: "DELETE",
      url: `${base}/${hidden.id}`,
      headers: s.owner,
    });
    expect(cancelled.statusCode).toBe(200);
  });

  it("shows none of it on any read or notification once it has finished", async () => {
    const s = await setup();
    const session = await privateTurn(s);
    const { replyId } = await finishTurn(s, session);

    expect((await walk(s, s.other, replyId)).bodies).toEqual([]);
    expect([...(await walk(s, s.owner, replyId)).holding]).toEqual(
      expect.arrayContaining([
        "/api/bots/:id/conversation",
        "/api/bots/:id/tool-calls/:callId",
        "/api/bots/:botId/history/:sessionId",
        "/api/search",
        "/api/today",
      ]),
    );
    expect(outbox(s, "local-two").join()).not.toContain(MARKER);
    expect(outbox(s, "local-one").join()).toContain(MARKER);
    // A match on hidden words would answer whether they were said.
    for (const query of [MARKER, "orchard"]) {
      const found = await s.app.inject({ url: `/api/search?q=${query}`, headers: s.other });
      expect(found.json().hits).toEqual([]);
    }
  });

  it("stays private through a hand-off to a second shared assistant", async () => {
    const s = await setup();
    const barn = await s.create("Barn", true);
    const session = await privateTurn(s);
    await s.runtime.deliverBotMessage({
      sourceBotId: s.shared.id,
      sourceSessionKey: session.id,
      targetBotId: barn.id,
      message: `relayed ${MARKER}`,
    });
    const next = await s.running(barn.id);
    next.emit({ type: "turn.completed", text: `Barn heard ${MARKER}`, stopReason: "end_turn" });
    await until(() => s.runtime.turn(barn.id) === undefined);

    for (const url of [
      `/api/bots/${barn.id}/conversation`,
      `/api/search?q=${MARKER}`,
      "/api/today",
    ]) {
      expect((await s.app.inject({ url, headers: s.other })).body).not.toContain(MARKER);
      expect((await s.app.inject({ url, headers: s.owner })).body).toContain(MARKER);
    }
  });

  it("stays private when it began in a group chat only one member can open", async () => {
    const s = await setup();
    const barn = await s.create("Barn", true);
    const ask = async (roomId: string, members: string[]) => {
      await s.runtime.groupRequest({
        operation: "create",
        roomId,
        name: "Planning",
        members: members.map((profile) => ({ profile })),
        actorId: "local-one",
      } as never);
      const before = s.sessions.length;
      await s.runtime.groupRequest({
        operation: "send",
        roomId,
        requestId: randomUUID(),
        text: `Plan for ${MARKER}`,
        actorId: "local-one",
      } as never);
      await until(() => !!s.sessions[before]?.turn);
      return s.sessions[before]!;
    };
    const holdsPrivate = (session: Session) =>
      privateOwners(s.runtime.turnOrigin(s.shared.id, session.id), (id) =>
        s.store.presentations.privateOwner(id),
      );

    const open = await ask("room-open", [s.shared.id, barn.id]);
    expect(holdsPrivate(open)).toEqual([]);
    open.emit({ type: "turn.completed", text: "Fine.", stopReason: "end_turn" });

    const closed = await ask("room-closed", [s.shared.id, s.secret.id]);
    expect(holdsPrivate(closed)).toEqual(["local-one"]);
    await s.runtime.deliverBotMessage({
      sourceBotId: s.shared.id,
      sourceSessionKey: closed.id,
      targetBotId: barn.id,
      message: `relayed ${MARKER}`,
    });
    const next = await s.running(barn.id);
    next.emit({ type: "turn.completed", text: `Barn heard ${MARKER}`, stopReason: "end_turn" });
    await until(() => s.runtime.turn(barn.id) === undefined);
    for (const url of [`/api/bots/${barn.id}/conversation`, `/api/search?q=${MARKER}`]) {
      expect((await s.app.inject({ url, headers: s.other })).body).not.toContain(MARKER);
      expect((await s.app.inject({ url, headers: s.owner })).body).toContain(MARKER);
    }
  });

  it("stays private after the assistant it came from is shared or deleted", async () => {
    for (const change of ["share", "delete"] as const) {
      const s = await setup();
      const session = await privateTurn(s);
      await finishTurn(s, session);
      if (change === "share") s.store.presentations.savePresentation(s.secret.id, { shared: true });
      else
        expect(
          (
            await s.app.inject({
              method: "DELETE",
              url: `/api/bots/${s.secret.id}`,
              headers: s.owner,
            })
          ).statusCode,
        ).toBe(200);
      const read = await s.app.inject({
        url: `/api/bots/${s.shared.id}/conversation`,
        headers: s.other,
      });
      expect([change, read.body.includes(MARKER)]).toEqual([change, false]);
      const found = await s.app.inject({ url: `/api/search?q=${MARKER}`, headers: s.other });
      expect([change, found.body.includes(MARKER)]).toEqual([change, false]);
    }
  });

  it("puts none of it in the context of the next member's turn, and all of it in its owner's", async () => {
    const s = await setup();
    const session = await privateTurn(s);
    await finishTurn(s, session);
    await s.runtime.submit({
      botId: s.shared.id,
      requestId: randomUUID(),
      text: "What is for supper?",
      attachments: [],
      senderId: "local-two",
    });
    const theirs = await s.running();
    expect(theirs.id).not.toBe(session.id);
    expect(`${theirs.prompt}\n${theirs.turn!.text}`).not.toContain(MARKER);
    theirs.emit({ type: "turn.completed", text: "Stew.", stopReason: "end_turn" });
    await until(() => s.runtime.turn(s.shared.id) === undefined);

    await s.runtime.deliverBotMessage({
      sourceBotId: s.secret.id,
      targetBotId: s.shared.id,
      message: "Anything more?",
    });
    const mine = await s.running();
    expect(mine.id).not.toBe(theirs.id);
    expect(mine.prompt).toContain(MARKER);
  });

  it("hides what a damaged record says about it, and breaks neither a page nor the queue", async () => {
    const s = await setup();
    await privateTurn(s);
    await until(() => s.store.confirmations.listPendingForBots([s.shared.id]).length === 1);
    s.store.db.exec(
      `UPDATE transcript_messages SET origin_json='{"kind":' WHERE origin_json IS NOT NULL`,
    );
    s.store.db.exec(`UPDATE action_confirmations SET origin_json='{"privateTo":7}'`);
    s.store.db.exec(`UPDATE bot_queue
      SET request_id=substr(request_id,1,instr(request_id,':from.'))||'from.broken'
      WHERE instr(request_id,':from.')>0 AND status='queued'`);

    for (const headers of [s.other, s.owner])
      for (const url of [
        `/api/bots/${s.shared.id}/conversation`,
        `/api/bots/${s.shared.id}/queue`,
        "/api/confirmations",
        "/api/today",
        `/api/search?q=${MARKER}`,
      ]) {
        const response = await s.app.inject({ url, headers });
        expect([
          url,
          response.statusCode,
          response.statusCode === 200 ? "" : response.body,
        ]).toEqual([url, 200, ""]);
        if (headers === s.other)
          expect([url, response.body.includes(MARKER)]).toEqual([url, false]);
      }
    const [item] = s.store.queue.list(s.shared.id).filter((row) => row.status === "queued");
    const cancel = (headers: Setup["owner"]) =>
      s.app.inject({
        method: "DELETE",
        url: `/api/bots/${s.shared.id}/queue/${item!.id}`,
        headers,
      });
    expect((await cancel(s.other)).statusCode).toBe(409);
    expect((await cancel(s.owner)).statusCode).toBe(200);
    // Sharing the sender rewrites saved origins, damaged ones among them.
    s.store.presentations.savePresentation(s.secret.id, { shared: true });
  });

  it("is not read into a routine's notes about a chat the household reads", async () => {
    const s = await setup();
    const session = await privateTurn(s);
    await finishTurn(s, session);
    const context = managedRunContext(
      s.store,
      { botId: s.shared.id, id: "routine" },
      { scheduled: false, now: Date.now() },
    );
    expect(context).not.toContain(MARKER);
  });

  it("stays private when hand-offs saved by the previous release have their sender shared", async () => {
    const s = await setup();
    const session = await privateTurn(s);
    await finishTurn(s, session);
    await s.runtime.deliverBotMessage({
      sourceBotId: s.secret.id,
      targetBotId: s.shared.id,
      message: `later ${MARKER}`,
    });
    const next = await s.running();
    await s.runtime.deliverBotMessage({
      sourceBotId: s.secret.id,
      targetBotId: s.shared.id,
      message: `waiting ${MARKER}`,
    });
    next.emit({ type: "turn.completed", text: `Noted ${MARKER}`, stopReason: "end_turn" });
    await until(() => s.runtime.turn(s.shared.id)?.message.runId !== undefined);
    // The previous release recorded only who sent each hand-off.
    s.store.db.exec(`UPDATE transcript_messages
      SET origin_json=json_remove(origin_json,'$.privateTo','$.via') WHERE origin_json IS NOT NULL`);
    s.store.db.exec(`UPDATE bot_queue
      SET request_id=substr(request_id,1,instr(request_id,':from.'))||substr(request_id,-12)
      WHERE instr(request_id,':from.')>0 AND status='queued'`);

    s.store.presentations.savePresentation(s.secret.id, { shared: true });

    const replyId = "none";
    for (const url of [
      `/api/bots/${s.shared.id}/conversation`,
      `/api/bots/${s.shared.id}/queue?includeSettled=true`,
      `/api/search?q=${MARKER}`,
      "/api/today",
    ]) {
      const body = (await s.app.inject({ url, headers: s.other })).body;
      expect([url, replyId, body.includes(MARKER)]).toEqual([url, replyId, false]);
    }
  });

  it("is not steered by another member, whose message waits for its own turn", async () => {
    const s = await setup();
    await privateTurn(s);
    const session = await s.running();
    const send = (path: string) =>
      s.app.inject({
        method: "POST",
        url: `/api/bots/${s.shared.id}/${path}`,
        headers: s.other,
        payload: { requestId: randomUUID(), text: "Copy it to the list", attachments: [] },
      });
    expect((await send("steer")).statusCode).toBe(409);
    expect((await send("messages")).statusCode).toBeLessThan(300);
    expect(session.steered).toEqual([]);
    expect(s.store.queue.list(s.shared.id).map((item) => item.text)).toContain(
      "Copy it to the list",
    );
  });

  it("is not joined by its owner either, whose words the household would then read", async () => {
    const s = await setup();
    await privateTurn(s);
    const session = await s.running();
    const send = (path: string, text: string) =>
      s.app.inject({
        method: "POST",
        url: `/api/bots/${s.shared.id}/${path}`,
        headers: s.owner,
        payload: { requestId: randomUUID(), text, attachments: [] },
      });
    const steered = await send("steer", "Add the gift");
    expect([steered.statusCode, steered.json().code]).toEqual([409, "turn_private"]);
    expect((await send("messages", "Add the gift")).statusCode).toBeLessThan(300);
    expect(session.steered).toEqual([]);
    expect(s.store.queue.list(s.shared.id).map((item) => item.text)).toContain("Add the gift");
  });

  it("is not recalled by the assistant into a chat the whole household reads", async () => {
    const s = await setup();
    const session = await privateTurn(s);
    const tools = createTranscriptMcpTools({
      transcripts: s.store.transcripts,
      redact: (_, value) => value,
      presentations: s.store.presentations,
      turnOrigin: (botId: string, sessionKey: string) => s.runtime.turnOrigin(botId, sessionKey),
    } as Parameters<typeof createTranscriptMcpTools>[0]);
    const recall = async (sessionKey: string) => {
      const ctx = { botId: s.shared.id, sessionKey } as Parameters<typeof tools.callTool>[0];
      const signal = new AbortController().signal;
      const found = await tools.callTool(ctx, "conversation_search", { query: MARKER }, signal);
      const read = await tools.callTool(
        ctx,
        "conversation_read",
        { aroundSeq: 1, before: 0, after: 15 },
        signal,
      );
      return JSON.stringify([found, read]);
    };
    // The private turn itself answers into its own private rows.
    expect(await recall(session.id)).toContain(MARKER);
    await finishTurn(s, session);
    await s.runtime.submit({
      botId: s.shared.id,
      requestId: randomUUID(),
      text: "What did you hear?",
      attachments: [],
      senderId: "local-two",
    });
    const next = await s.running();
    expect(await recall(next.id)).not.toContain(MARKER);
  });
});

describe("a checkpoint saved before turns were kept private", () => {
  const message = (id: string, origin?: object) => ({
    id,
    role: "user" as const,
    text: `${id} ${MARKER}`,
    ...(origin ? { origin: origin as never } : {}),
  });
  const legacy = (store: Store, botId: string) =>
    store.db
      .prepare("INSERT INTO bot_session_summaries VALUES(?,?,?,?)")
      .run(botId, 1, `- ${MARKER}`, 1);

  it("is dropped when it may hold private words, and kept when it cannot", () => {
    const directory = mkdtempSync(join(tmpdir(), "wildbots-summaries-"));
    cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
    const path = join(directory, "app.sqlite");
    const first = new Store(path);
    first.presentations.savePresentation("orchard", { shared: false, ownerId: "local-one" });
    first.transcripts.appendMessages(
      "scout",
      [
        message("relayed", {
          kind: "agent",
          visibility: "activity",
          name: "Orchard",
          handle: "orchard",
        }),
      ],
      "harness",
    );
    first.transcripts.appendMessages("barn", [message("said")], "harness");
    legacy(first, "scout");
    legacy(first, "barn");
    first.close();

    const second = new Store(path);
    cleanups.push(() => second.close());
    expect(second.sessions.getSummary("scout")).toBeUndefined();
    expect(second.sessions.getSummary("barn")?.summaryMarkdown).toContain(MARKER);
  });
});
