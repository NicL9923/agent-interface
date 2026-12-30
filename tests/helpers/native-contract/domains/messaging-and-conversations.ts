import { expect } from "vitest";
import { buildBrainDumpPrompt } from "../../../../src/shared/brain-dump.js";
import type { Message, ToolCall } from "../../../../src/shared/types.js";
import { IDS, multipart, waitUntil } from "../fixtures.js";
import { ATTACHED_FILE, SEARCH_RESULT, type ContractDomain } from "../harness.js";
import {
  completeActiveTurns,
  createPantryBot,
  injectJson,
  runTalkAsk,
  seedBotsAndMessages,
  seedGardenDeliverable,
  seedGardenDrafts,
  seedHouseholdProfile,
  startActiveGardenTurn,
  startActiveHouseholdTurn,
  uploadPantryFile,
} from "../scenarios.js";

export const messagingAndQueueDomain: ContractDomain = {
  name: "messaging, drafts, presence, and queue",
  fixtures: [
    "message-submit",
    "submission",
    "message-steer",
    "bot-draft-save",
    "bot-draft",
    "bot-draft-conflict",
    "bot-read-position",
    "bot-presence",
    "device-activity",
    "queue",
    "queue-edit",
    "queue-reorder",
    "queue-send-now",
    "queue-cancel",
    "queue-paused",
    "brain-dump",
  ],
  async run(ctx) {
    await seedBotsAndMessages(ctx);
    await seedHouseholdProfile(ctx);

    const uploadedFile = await uploadPantryFile(ctx);
    const household = await startActiveHouseholdTurn(ctx, uploadedFile, "message-submit");
    await ctx.record("submission", "GET", `/api/submissions/${IDS.submission}`);

    const garden = await startActiveGardenTurn(ctx);
    await ctx.record("message-steer", "POST", "/api/bots/garden/steer", {
      requestId: IDS.steer,
      text: "Also check the herbs",
    });

    // Drafts, read position, presence, and device activity.
    await ctx.record("bot-draft-save", "PUT", "/api/bots/household/draft", {
      text: "Add basil",
      attachments: [ATTACHED_FILE],
      baseRevision: 1,
    });
    await ctx.record("bot-draft", "GET", "/api/bots/household/draft");
    const conflict = await ctx.app.inject({
      method: "PUT",
      url: "/api/bots/household/draft",
      payload: { text: "Edited on an old copy", attachments: [], baseRevision: 0 },
      headers: { authorization: ctx.authorization },
    });
    expect(conflict.statusCode).toBe(409);
    ctx.fixtures.set("bot-draft-conflict", {
      request: "PUT /api/bots/household/draft",
      response: conflict.json(),
    });
    await ctx.record("bot-read-position", "PUT", "/api/bots/household/read-position", {
      messageId: "message-assistant",
      scrollTop: 240.5,
    });
    await ctx.record("bot-presence", "PUT", "/api/bots/household/presence", {
      client: "8F0C2F6E-1D7A-4D35-9B53-3C1E6E2F9A10",
      state: "active",
    });
    await ctx.record("device-activity", "PUT", "/api/devices/activity", {
      deviceId: "8F0C2F6E-1D7A-4D35-9B53-3C1E6E2F9A10",
      state: "active",
      idleMs: 0,
    });

    // Queue management while `household` is actively running a turn.
    const queuedFirst = ctx.store.queue.enqueue({
      botId: "household",
      requestId: IDS.queueItem,
      senderId: "local-one",
      senderName: "Local member one",
      text: "Also pick up olive oil",
      files: [ATTACHED_FILE],
      priority: "normal",
    });
    await ctx.record("queue", "GET", "/api/bots/household/queue");
    const queuedSecond = ctx.store.queue.enqueue({
      botId: "household",
      requestId: IDS.queueItemSecond,
      senderId: "local-one",
      senderName: "Local member one",
      text: "Grab sparkling water",
      files: [],
      priority: "normal",
    });
    await ctx.record("queue-edit", "PATCH", `/api/bots/household/queue/${queuedFirst.id}`, {
      text: "Also pick up extra-virgin olive oil",
      expectedRevision: queuedFirst.editRevision,
    });
    await ctx.record(
      "queue-reorder",
      "POST",
      `/api/bots/household/queue/${queuedSecond.id}/reorder`,
      { beforeItemId: queuedFirst.id },
    );
    await ctx.record(
      "queue-send-now",
      "POST",
      `/api/bots/household/queue/${queuedSecond.id}/send-now`,
      {},
    );
    await ctx.record("queue-cancel", "DELETE", `/api/bots/household/queue/${queuedSecond.id}`);
    ctx.store.queue.cancel("household", queuedFirst.id);

    // Finish active turns and seed garden history so brain-dump matches its committed version.
    await ctx.harnessRuntime.answerRequest("garden", `${garden.runId}:clarify-beds`, {
      beds: "North",
    });
    await completeActiveTurns(ctx, household, garden);
    seedGardenDrafts(ctx);
    seedGardenDeliverable(ctx);
    const captureId = "8fe3242b-544a-4194-b92c-48faec3e1804";
    await injectJson(ctx, "POST", "/api/bots/garden/messages", {
      requestId: captureId,
      text: buildBrainDumpPrompt("  Plan a trip.\nCall the vet. "),
      attachments: [],
    });
    await ctx.record("brain-dump", "GET", `/api/submissions/${captureId}`);

    // A queue held behind an interrupted reply.
    await createPantryBot(ctx);
    for (const text of ["Restock flour", "Restock rice"]) {
      ctx.store.queue.enqueue({
        botId: "pantry",
        requestId: `contract-paused-${text}`,
        senderId: "local-one",
        senderName: "Local member one",
        text,
      });
    }
    ctx.store.queue.fail(
      "pantry",
      ctx.store.queue.claimNext("pantry", "run-cut-off")!.id,
      "Stopped.",
    );
    await ctx.record("queue-paused", "GET", "/api/bots/pantry/queue");
  },
};

export const conversationAndVoiceDomain: ContractDomain = {
  name: "conversation, files, cards, and voice",
  fixtures: [
    "conversation",
    "vault-secure-answer",
    "conversation-compact",
    "conversation-failed",
    "tool-call",
    "bot-files",
    "card-state-save",
    "card-state",
    "voice-transcript",
    "voice-speak",
    "talk-session",
    "talk-ask",
  ],
  async run(ctx) {
    await seedBotsAndMessages(ctx);
    await seedHouseholdProfile(ctx);
    const uploadedFile = await uploadPantryFile(ctx);
    const household = await startActiveHouseholdTurn(ctx, uploadedFile);

    // Match the saved draft, read position, and settled queue activity seen in conversation fixtures.
    await injectJson(ctx, "PUT", "/api/bots/household/draft", {
      text: "Add basil",
      attachments: [ATTACHED_FILE],
      baseRevision: 1,
    });
    await injectJson(ctx, "PUT", "/api/bots/household/read-position", {
      messageId: "message-assistant",
      scrollTop: 240.5,
    });
    await injectJson(ctx, "PUT", "/api/bots/household/presence", {
      client: "8F0C2F6E-1D7A-4D35-9B53-3C1E6E2F9A10",
      state: "active",
    });
    const queuedFirst = ctx.store.queue.enqueue({
      botId: "household",
      requestId: IDS.queueItem,
      senderId: "local-one",
      senderName: "Local member one",
      text: "Also pick up olive oil",
      files: [ATTACHED_FILE],
      priority: "normal",
    });
    const queuedSecond = ctx.store.queue.enqueue({
      botId: "household",
      requestId: IDS.queueItemSecond,
      senderId: "local-one",
      senderName: "Local member one",
      text: "Grab sparkling water",
      files: [],
      priority: "normal",
    });
    await injectJson(ctx, "PATCH", `/api/bots/household/queue/${queuedFirst.id}`, {
      text: "Also pick up extra-virgin olive oil",
      expectedRevision: queuedFirst.editRevision,
    });
    await injectJson(ctx, "POST", `/api/bots/household/queue/${queuedSecond.id}/reorder`, {
      beforeItemId: queuedFirst.id,
    });
    await injectJson(ctx, "POST", `/api/bots/household/queue/${queuedSecond.id}/send-now`, {});
    await injectJson(ctx, "DELETE", `/api/bots/household/queue/${queuedSecond.id}`);
    ctx.store.queue.cancel("household", queuedFirst.id);

    // Attach real clarify question + real nativeVault pending secure requests to `household`,
    // capture `conversation`, and answer the pending code request through the real HTTP route.
    household.session.emit({
      type: "question.asked",
      turnId: household.runId,
      requestId: "clarify-store",
      title: "Which store?",
      prompt: "Choose where to shop this week.",
      questions: [
        { id: "store", question: "Which store should I use?", options: ["Market", "Co-op"] },
        {
          id: "extras",
          question: "Anything else?",
          options: ["Basil (Recommended)", "Bread"],
          multiple: true,
        },
      ],
    });
    const loginAbort = new AbortController();
    const codeAbort = new AbortController();
    const secretAbort = new AbortController();
    ctx.pendingSecureAborts.push(loginAbort, codeAbort, secretAbort);
    const pendingLogin = ctx.harnessRuntime.requestLogin(
      {
        botId: "household",
        origin: "https://grocer.example.test",
        label: "Grocer",
        purpose: "Save the grocery login",
      },
      loginAbort.signal,
    );
    const pendingCode = ctx.harnessRuntime.requestCode(
      {
        botId: "household",
        origin: "https://grocer.example",
        description: "Grocer",
        hint: "Sent to the family phone",
      },
      codeAbort.signal,
    );
    const pendingSecret = ctx.harnessRuntime.requestSecret(
      {
        botId: "household",
        name: "GROCER_API_KEY",
        prompt: "Grocer API key",
      },
      secretAbort.signal,
    );

    const conversationData = await ctx.record<{
      attention?: {
        id: string;
        kind: string;
        secure?: { epoch: string; sessionId: string; method: string };
      }[];
    }>("conversation", "GET", "/api/bots/household/conversation");
    const codeAttention = conversationData.attention?.find(
      (item) => item.kind === "secure" && item.secure?.method === "vault.code",
    );
    // A secret asked for in the same turn belongs to that member too.
    expect(
      conversationData.attention?.find((item) => item.secure?.method === "secret"),
    ).toMatchObject({
      secure: { requestedBy: { id: "local-one", name: "Local member one" } },
    });
    // The card names the real host and belongs to the member whose turn asked.
    expect(codeAttention).toMatchObject({
      title: "Verification code for grocer.example",
      secure: {
        site: "grocer.example",
        origin: "https://grocer.example",
        description: "Grocer",
        requestedBy: { id: "local-one", name: "Local member one" },
      },
    });
    await ctx.record(
      "vault-secure-answer",
      "POST",
      `/api/bots/household/secure-requests/${codeAttention!.id}`,
      {
        epoch: codeAttention!.secure!.epoch,
        sessionId: codeAttention!.secure!.sessionId,
        method: "vault.code",
        value: "123456",
      },
    );
    expect(await pendingCode).toEqual({ status: "submitted", code: "123456" });
    loginAbort.abort();
    secretAbort.abort();
    await Promise.all([pendingLogin, pendingSecret]);

    // Answer the pending clarify question and finish the turn with real metered token usage.
    await ctx.harnessRuntime.answerRequest("household", `${household.runId}:clarify-store`, {
      store: "Market",
      extras: '["Basil (Recommended)"]',
    });
    household.session.emit({
      type: "usage.reported",
      turnId: household.runId,
      inputTokens: 48000,
      cachedInputTokens: 120000,
      outputTokens: 9100,
      cost: { usd: 0.42 },
    });
    household.session.emit({
      type: "turn.completed",
      turnId: household.runId,
      text: "Updated the five dinners for this week.",
    });
    await waitUntil(async () => {
      const bots = await ctx.harnessRuntime.listBots();
      return bots.every((bot) => bot.activity === "idle");
    }, "household to return to idle");

    await ctx.record("bot-files", "GET", "/api/bots/household/files?before=message-assistant");
    // Previews of settled tool calls, and one call read whole on demand.
    const compact = await ctx.record<{ messages: Message[] }>(
      "conversation-compact",
      "GET",
      "/api/bots/household/conversation?compactTools=1&livePreviews=1",
    );
    const preview = compact.messages.find((message) => message.id === "message-tool")?.toolCall;
    expect(preview?.compacted).toBe(true);
    expect(preview!.result!.length).toBeLessThan(SEARCH_RESULT.length);
    const whole = await ctx.record<ToolCall>(
      "tool-call",
      "GET",
      "/api/bots/household/tool-calls/call-search?messageId=message-tool",
    );
    expect(whole.result).toBe(SEARCH_RESULT);
    expect(whole.compacted).toBeUndefined();

    const card = "/api/bots/household/messages/message-assistant/cards/groceries/state";
    await ctx.record("card-state-save", "PUT", card, {
      checkedIds: ["milk"],
      notes: {},
      base: { checkedIds: [], notes: {} },
    });
    await ctx.record("card-state", "GET", card);

    // Voice transcription, spoken playback, live Talk session, and live Talk ask.
    const audio = multipart("audio", "voice.m4a", "audio/mp4", "fixture audio");
    await ctx.record(
      "voice-transcript",
      "POST",
      "/api/bots/household/voice/transcribe",
      audio.payload,
      audio.headers,
    );
    await ctx.record("voice-speak", "POST", "/api/bots/household/voice/speak", {
      messageId: "message-assistant",
    });
    await ctx.record("talk-session", "POST", "/api/bots/household/talk/session", {});
    await runTalkAsk(ctx, "talk-ask");

    // Cut-off reply that is known to have failed: it carries an ID to quote.
    await createPantryBot(ctx);
    for (const text of ["Restock flour", "Restock rice"]) {
      ctx.store.queue.enqueue({
        botId: "pantry",
        requestId: `contract-paused-${text}`,
        senderId: "local-one",
        senderName: "Local member one",
        text,
      });
    }
    ctx.store.queue.fail(
      "pantry",
      ctx.store.queue.claimNext("pantry", "run-cut-off")!.id,
      "Stopped.",
    );
    ctx.store.events.recordEvents(
      [
        {
          id: "contract-failed",
          botId: "pantry",
          runId: "run-cut-off",
          kind: "failed",
          title: "Reply failed",
          occurredAt: "2026-10-01T12:00:00.000Z",
        },
      ],
      "0",
    );
    await ctx.record("conversation-failed", "GET", "/api/bots/pantry/conversation");
  },
};
