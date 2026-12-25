// @vitest-environment jsdom
import { act, createElement, useRef } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  IDLE_SUBMISSION,
  transitionSubmission,
  useSubmission,
  type SubmissionMap,
} from "../src/app/use-submission";
import { Composer } from "../src/app/Composer";
import { SENDING_ROW_MS, ownSentRows, useSentEchoes } from "../src/app/sent-echo";
import type { Draft, Pending, SavedConversation } from "../src/app/storage";
import { request } from "../src/client-api";
import { advance, mountRoot } from "./ui-harness";
import {
  defaultPreferences,
  type Bootstrap,
  type Bot,
  type SubmissionReceipt,
} from "../src/shared/types";

vi.mock("../src/client-api", async (original) => ({
  ...(await original<object>()),
  request: vi.fn(),
}));

beforeEach(() => {
  vi.clearAllMocks();
});

describe("transitionSubmission", () => {
  const pendingFor = (botId: string, requestId: string): Pending => ({
    requestId,
    botId,
    text: `Hello ${botId}`,
    attachments: [],
    reviewedInterruption: false,
  });

  it("tracks independent bot states across switches, settlement, failure, and hydration", () => {
    const reqA = pendingFor("a", "req-a");
    const reqB = pendingFor("b", "req-b");
    let state: SubmissionMap = {};

    // Start Bot A send
    state = transitionSubmission(state, { type: "start", request: reqA });
    expect(state.a).toEqual({ kind: "sending", pending: reqA });

    // Hydrating Bot B with nothing does not disturb Bot A
    state = transitionSubmission(state, { type: "hydrate", botId: "b", pending: null });
    expect(state.a).toEqual({ kind: "sending", pending: reqA });

    // Hydrating Bot A while sending does not downgrade it to unconfirmed
    state = transitionSubmission(state, { type: "hydrate", botId: "a", pending: reqA });
    expect(state.a).toEqual({ kind: "sending", pending: reqA });

    // Start Bot B while Bot A is still in flight
    state = transitionSubmission(state, { type: "start", request: reqB });
    expect(state.a).toEqual({ kind: "sending", pending: reqA });
    expect(state.b).toEqual({ kind: "sending", pending: reqB });

    // Stale requestId settlement is ignored
    const beforeStale = state;
    state = transitionSubmission(state, {
      type: "settle",
      botId: "a",
      requestId: "stale-id",
      receipt: { requestId: "stale-id", status: "accepted" },
    });
    expect(state).toBe(beforeStale);

    // Bot A settles while Bot B is still sending
    const receiptA: SubmissionReceipt = {
      requestId: "req-a",
      status: "accepted",
      messageId: "msg-a",
    };
    state = transitionSubmission(state, {
      type: "settle",
      botId: "a",
      requestId: "req-a",
      receipt: receiptA,
    });
    expect(state.a).toEqual({ kind: "settled", receipt: receiptA });
    expect(state.b).toEqual({ kind: "sending", pending: reqB });

    // Bot B fails transiently -> becomes unconfirmed, then can be discarded
    state = transitionSubmission(state, {
      type: "fail",
      botId: "b",
      requestId: "req-b",
      refused: false,
    });
    expect(state.b).toEqual({ kind: "unconfirmed", pending: reqB });
    state = transitionSubmission(state, { type: "discard", botId: "b" });
    expect(state.b).toEqual(IDLE_SUBMISSION);

    // Refused (4xx) returns immediately to idle
    const reqC = pendingFor("c", "req-c");
    state = transitionSubmission(state, { type: "start", request: reqC });
    state = transitionSubmission(state, {
      type: "fail",
      botId: "c",
      requestId: "req-c",
      refused: true,
    });
    expect(state.c).toEqual(IDLE_SUBMISSION);

    // Uncertain receipt transitions sending -> unconfirmed
    const reqD = pendingFor("d", "req-d");
    state = transitionSubmission(state, { type: "start", request: reqD });
    state = transitionSubmission(state, {
      type: "settle",
      botId: "d",
      requestId: "req-d",
      receipt: { requestId: "req-d", status: "uncertain" },
    });
    expect(state.d).toEqual({ kind: "unconfirmed", pending: reqD });

    // Reset clears all bots
    state = transitionSubmission(state, { type: "reset" });
    expect(state).toEqual({});
  });
});

it("tracks two assistants independently and ignores an earlier send finishing during a later one", async () => {
  const completions = new Map<string, (receipt: SubmissionReceipt) => void>();
  vi.mocked(request).mockImplementation((route, options) => {
    if (route === "POST /bots/:id/messages")
      return new Promise((resolve) => {
        const body = options!.body as unknown as { requestId: string; botId: string };
        completions.set(body.botId, (receipt) =>
          resolve({ ...receipt, requestId: body.requestId } as never),
        );
      }) as never;
    return Promise.resolve({ status: "uncertain" }) as never;
  });
  let submission!: ReturnType<typeof useSubmission>;
  const errors = vi.fn();
  function Harness({ botId }: { botId: string }) {
    const identityEpoch = useRef(0);
    submission = useSubmission({
      botId,
      userId: "one",
      identityEpoch,
      readDraft: () => ({ botId, userId: "one", text: "Hello", attachments: [] }),
      setDraft: vi.fn(),
      draftReady: true,
      reviewed: false,
      connectionLost: false,
      setError: errors,
    });
    return null;
  }
  const ui = mountRoot();
  await ui.render(createElement(Harness, { botId: "a" }));
  let a!: Promise<void>, b!: Promise<void>;
  await act(async () => {
    a = submission.send();
  });
  expect(submission.sending).toBe(true);
  await ui.render(createElement(Harness, { botId: "b" }));
  expect(submission.sending).toBe(false);
  expect(submission.pending).toBeNull();
  await act(async () => {
    b = submission.send();
  });
  expect(submission.sending).toBe(true);
  await act(async () => {
    completions.get("a")!({ requestId: "", status: "accepted" });
    await a;
  });
  expect(submission.sending).toBe(true);
  expect(submission.pending?.botId).toBe("b");
  await act(async () => {
    completions.get("b")!({ requestId: "", status: "accepted" });
    await b;
  });
  expect(submission.sending).toBe(false);
  expect(submission.pending).toBeNull();
  expect(errors.mock.calls.filter(([message]) => message)).toEqual([]);
});

it("rapid double-click send() in a single tick issues only one POST", async () => {
  let resolvePost!: (receipt: SubmissionReceipt) => void;
  vi.mocked(request).mockImplementation((route, options) => {
    if (route === "POST /bots/:id/messages") {
      const body = options!.body as unknown as { requestId: string };
      return new Promise((resolve) => {
        resolvePost = (receipt) => resolve({ ...receipt, requestId: body.requestId } as never);
      }) as never;
    }
    throw new Error(`Unexpected request: ${String(route)}`);
  });
  let submission!: ReturnType<typeof useSubmission>;
  function Harness() {
    const identityEpoch = useRef(0);
    submission = useSubmission({
      botId: "a",
      userId: "one",
      identityEpoch,
      readDraft: () => ({ botId: "a", userId: "one", text: "Double click", attachments: [] }),
      setDraft: vi.fn(),
      draftReady: true,
      reviewed: false,
      connectionLost: false,
      setError: vi.fn(),
    });
    return null;
  }
  const ui = mountRoot();
  await ui.render(createElement(Harness));
  let first!: Promise<void>, second!: Promise<void>;
  await act(async () => {
    // Two synchronous send() calls before React commits the state update.
    first = submission.send();
    second = submission.send();
  });
  const posts = vi
    .mocked(request)
    .mock.calls.filter(([route]) => route === "POST /bots/:id/messages");
  expect(posts).toHaveLength(1);
  await act(async () => {
    resolvePost({ requestId: "", status: "accepted" });
    await Promise.all([first, second]);
  });
  expect(submission.sending).toBe(false);
  expect(submission.receipt?.status).toBe("accepted");
});

it("switching bots mid-send preserves Bot A's echo, receipt, and OwnSend attribution", async () => {
  let resolveBotA!: (receipt: SubmissionReceipt) => void;
  let botARequestId = "";
  vi.mocked(request).mockImplementation((route, options) => {
    if (route === "POST /bots/:id/messages") {
      const body = options!.body as unknown as { requestId: string; botId: string };
      botARequestId = body.requestId;
      return new Promise((resolve) => {
        resolveBotA = (receipt) => resolve({ ...receipt, requestId: body.requestId } as never);
      }) as never;
    }
    throw new Error(`Unexpected request: ${String(route)}`);
  });

  const conv = (botId: string, messages: SavedConversation["messages"]): SavedConversation => ({
    botId,
    messages,
    files: [],
    activity: { state: "idle" },
    draft: null,
    readPosition: null,
  });
  const sender = { id: "one", name: "One" };

  let submission!: ReturnType<typeof useSubmission>;
  let echoState!: ReturnType<typeof useSentEchoes>;
  function Harness({
    botId,
    conversation,
  }: {
    botId: string;
    conversation: SavedConversation | null;
  }) {
    const identityEpoch = useRef(0);
    submission = useSubmission({
      botId,
      userId: "one",
      identityEpoch,
      readDraft: () => ({ botId, userId: "one", text: "Check the barn", attachments: [] }),
      setDraft: vi.fn(),
      draftReady: true,
      reviewed: false,
      connectionLost: false,
      setError: vi.fn(),
    });
    echoState = useSentEchoes({
      submissions: submission.submissions,
      conversation,
      sender,
    });
    return null;
  }

  const ui = mountRoot();
  const initialA = conv("a", [{ id: "m0", role: "assistant", text: "Ready" }]);
  await ui.render(createElement(Harness, { botId: "a", conversation: initialA }));

  // Start sending on Bot A
  let sendPromise!: Promise<void>;
  await act(async () => {
    sendPromise = submission.send();
  });
  expect(echoState.echoes).toHaveLength(1);
  expect(echoState.echoes[0]).toMatchObject({
    status: "sending",
    after: "m0",
    request: { botId: "a", text: "Check the barn" },
  });

  // Switch to Bot B mid-send: Bot A's echo stays intact (not dropped!)
  const convB = conv("b", [{ id: "b0", role: "assistant", text: "Hi from B" }]);
  await ui.render(createElement(Harness, { botId: "b", conversation: convB }));
  expect(echoState.echoes).toHaveLength(1);
  expect(echoState.echoes[0]).toMatchObject({
    status: "sending",
    request: { botId: "a", requestId: botARequestId },
  });

  // Bot A settles while user is still viewing Bot B
  await act(async () => {
    resolveBotA({ requestId: botARequestId, status: "accepted", messageId: "row-a-1" });
    await sendPromise;
  });
  expect(submission.submissions.a).toEqual({
    kind: "settled",
    receipt: { requestId: botARequestId, status: "accepted", messageId: "row-a-1" },
  });
  expect(echoState.echoes).toHaveLength(1);
  expect(echoState.echoes[0]).toMatchObject({
    status: "accepted",
    messageId: "row-a-1",
    request: { botId: "a", requestId: botARequestId },
  });
  expect(echoState.sends).toEqual([
    expect.objectContaining({
      requestId: botARequestId,
      messageId: "row-a-1",
      botId: "a",
      senderId: "one",
      text: "Check the barn",
      after: "m0",
    }),
  ]);

  // Switch back to Bot A when server has saved the row without sender metadata: OwnSend claims it
  const updatedA = conv("a", [
    { id: "m0", role: "assistant", text: "Ready" },
    { id: "row-a-1", role: "user", text: "Check the barn" },
  ]);
  await ui.render(createElement(Harness, { botId: "a", conversation: updatedA }));
  expect(ownSentRows(echoState.sends, updatedA).has("row-a-1")).toBe(true);
});

it("useSubmission.send ignores empty and whitespace-only drafts without posting", async () => {
  let submission!: ReturnType<typeof useSubmission>;
  function Harness({ draft }: { draft: Draft }) {
    const identityEpoch = useRef(0);
    submission = useSubmission({
      botId: "a",
      userId: "one",
      identityEpoch,
      readDraft: () => draft,
      setDraft: vi.fn(),
      draftReady: true,
      reviewed: false,
      connectionLost: false,
      setError: vi.fn(),
    });
    return null;
  }
  const ui = mountRoot();
  await ui.render(
    createElement(Harness, {
      draft: { botId: "a", userId: "one", text: "   \n\t  ", attachments: [] },
    }),
  );
  await act(async () => {
    await submission.send();
  });
  expect(request).not.toHaveBeenCalled();
});

it("Composer form submit enforces uploading, empty draft, and unreviewed interruption guards", async () => {
  const send = vi.fn(async () => {});
  const bot: Bot = { id: "a", name: "Alpha", shared: true, model: "test", activity: "idle" };
  const boot: Bootstrap = {
    user: { id: "one", name: "One", email: "one@example.test" },
    household: [],
    preferences: defaultPreferences,
    bots: [bot],
    capabilities: {
      chat: { supported: true },
      steering: { supported: true },
      queueManagement: { supported: false },
      uploads: { supported: true },
      generatedFiles: { supported: true },
      stop: { supported: true },
      idempotency: { supported: true },
    } as Bootstrap["capabilities"],
    connection: { connected: true },
    csrfToken: "csrf",
  };
  const ui = mountRoot();
  const renderComposer = (
    overrides: Partial<Parameters<typeof Composer>[0]> = {},
    draftText = "Hello",
  ) =>
    ui.render(
      createElement(Composer, {
        boot,
        selected: bot,
        botId: "a",
        prompts: [],
        state: "idle",
        active: false,
        connectionLost: false,
        connectionShown: false,
        draft: { botId: "a", userId: "one", text: draftText, attachments: [] },
        setDraft: vi.fn(),
        draftReady: true,
        uploads: [],
        previews: {},
        uploading: false,
        refusals: [],
        dismissRefusals: vi.fn(),
        upload: vi.fn(),
        retryUpload: vi.fn(),
        cancelUpload: vi.fn(),
        pending: null,
        receipt: null,
        sending: false,
        send,
        retry: vi.fn(),
        discard: vi.fn(),
        reviewed: false,
        setReviewed: vi.fn(),
        stopping: false,
        onStop: vi.fn(),
        ...overrides,
      }),
    );
  const submitForm = () =>
    act(async () => {
      ui.container
        .querySelector("form.composer")!
        .dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    });

  await renderComposer({ uploading: true }, "Hello");
  await submitForm();
  await renderComposer({}, "   ");
  await submitForm();
  await renderComposer({ state: "interrupted", reviewed: false }, "Hello");
  await submitForm();
  expect(send).not.toHaveBeenCalled();

  await renderComposer({ state: "interrupted", reviewed: true }, "Hello");
  await submitForm();
  expect(send).toHaveBeenCalledTimes(1);
});

it("useSentEchoes bails out on Date.now() changes once echoes settle or turn slow, while updating active sends", async () => {
  vi.useFakeTimers({ now: 1_000 });
  try {
    let renders = 0;
    let echoState!: ReturnType<typeof useSentEchoes>;
    function Harness({
      submissions,
      conversation,
    }: {
      submissions: SubmissionMap;
      conversation: SavedConversation | null;
    }) {
      renders++;
      echoState = useSentEchoes({
        submissions,
        conversation,
        sender: { id: "one", name: "One" },
      });
      return null;
    }
    const baseConv = (messages: SavedConversation["messages"]): SavedConversation => ({
      botId: "a",
      messages,
      files: [],
      activity: { state: "working" },
      draft: null,
      readPosition: null,
    });
    const req: Pending = {
      requestId: "r1",
      botId: "a",
      text: "Check",
      attachments: [],
      reviewedInterruption: false,
    };
    const ui = mountRoot();
    // Active sending echo stays awaiting without unnecessary now churn before SENDING_ROW_MS,
    // then updates once SENDING_ROW_MS is crossed.
    const sendingSubs: SubmissionMap = { a: { kind: "sending", pending: req } };
    const conv0 = baseConv([]);
    await ui.render(createElement(Harness, { submissions: sendingSubs, conversation: conv0 }));
    const initialNow = echoState.echoNow;
    const beforeMid = renders;
    vi.setSystemTime(1_000 + 500);
    await ui.render(
      createElement(Harness, { submissions: sendingSubs, conversation: baseConv([]) }),
    );
    expect(echoState.echoNow).toBe(initialNow);
    expect(renders - beforeMid).toBe(1);

    // Once past SENDING_ROW_MS, now advances on the deadline crossing and the echo turns slow.
    vi.setSystemTime(1_000 + SENDING_ROW_MS + 100);
    await ui.render(
      createElement(Harness, { submissions: sendingSubs, conversation: baseConv([]) }),
    );
    expect(echoState.echoNow).toBe(1_000 + SENDING_ROW_MS + 100);
    const slowNow = echoState.echoNow;
    const beforeSlow = renders;
    vi.setSystemTime(1_000 + SENDING_ROW_MS + 500);
    await ui.render(
      createElement(Harness, { submissions: sendingSubs, conversation: baseConv([]) }),
    );
    expect(echoState.echoNow).toBe(slowNow);
    expect(renders - beforeSlow).toBe(1);

    // Settled submission with echoed copy removed and non-empty sends: 0 extra renders on Date.now() changes.
    const settledSubs: SubmissionMap = {
      a: { kind: "settled", receipt: { requestId: "r1", status: "accepted", messageId: "m1" } },
    };
    await ui.render(
      createElement(Harness, {
        submissions: settledSubs,
        conversation: baseConv([{ id: "m1", role: "user", text: "Check" }]),
      }),
    );
    expect(echoState.echoes).toHaveLength(0);
    expect(echoState.sends).toHaveLength(1);
    const settledNow = echoState.echoNow;
    const beforeSettled = renders;
    vi.setSystemTime(1_000 + SENDING_ROW_MS + 1_500);
    await ui.render(
      createElement(Harness, {
        submissions: settledSubs,
        conversation: baseConv([{ id: "m1", role: "user", text: "Check" }]),
      }),
    );
    expect(echoState.echoNow).toBe(settledNow);
    expect(renders - beforeSettled).toBe(1);
  } finally {
    vi.useRealTimers();
  }
});

it("backs off unconfirmed submission checks at 0, 2, 6, 14, 30, 60s and checks immediately on online", async () => {
  vi.useFakeTimers({ now: 0 });
  const checkTimes: number[] = [];
  vi.mocked(request).mockImplementation(async (route) => {
    if (route === "POST /bots/:id/messages") {
      throw new Error("Network lost");
    }
    if (route === "GET /submissions/:id") {
      checkTimes.push(Date.now());
      return { requestId: "req-1", status: "uncertain" } as never;
    }
    return {} as never;
  });

  let submission!: ReturnType<typeof useSubmission>;
  function Harness() {
    const identityEpoch = useRef(0);
    submission = useSubmission({
      botId: "a",
      userId: "one",
      identityEpoch,
      readDraft: () => ({ botId: "a", userId: "one", text: "Hello", attachments: [] }),
      setDraft: vi.fn(),
      draftReady: true,
      reviewed: false,
      connectionLost: false,
      setError: vi.fn(),
    });
    return null;
  }

  const ui = mountRoot();
  await ui.render(createElement(Harness));
  await act(async () => {
    await submission.send();
  });
  await advance(0);
  expect(checkTimes).toEqual([0]);

  await advance(60_000);
  expect(checkTimes).toEqual([0, 2_000, 6_000, 14_000, 30_000, 60_000]);

  await advance(30_000);
  expect(checkTimes).toEqual([0, 2_000, 6_000, 14_000, 30_000, 60_000, 90_000]);

  // Waking via online checks immediately and resets the backoff delay to 2s.
  await advance(5_000);
  await act(async () => {
    window.dispatchEvent(new Event("online"));
  });
  await advance(0);
  expect(checkTimes.at(-1)).toBe(95_000);
  await advance(2_000);
  expect(checkTimes.at(-1)).toBe(97_000);
});
