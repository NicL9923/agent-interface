import { useEffect, useInsertionEffect, useMemo, useReducer, useRef } from "react";
import type { RefObject } from "react";
import { useStableCallback } from "./use-stable-callback";
import type { SubmissionReceipt } from "../shared/types";
import { ApiError, request as apiRequest } from "../client-api";
import {
  clearSavedDraft,
  draftKey,
  localRead,
  localRemove,
  localSave,
  sentCopy,
  submissionKey,
} from "./storage";
import type { Draft, Pending } from "./storage";
import { contentHash } from "./draft-merge";
import { restoreSent } from "./sent-echo";

export type BotSubmissionState =
  | { kind: "idle" }
  | { kind: "sending"; pending: Pending }
  | { kind: "unconfirmed"; pending: Pending }
  | { kind: "settled"; receipt: SubmissionReceipt };

export type SubmissionMap = Record<string, BotSubmissionState>;

export type SubmissionAction =
  | { type: "hydrate"; botId: string; pending: Pending | null }
  | { type: "start"; request: Pending }
  | { type: "settle"; botId: string; requestId: string; receipt: SubmissionReceipt }
  | { type: "fail"; botId: string; requestId: string; refused: boolean }
  | { type: "discard"; botId: string }
  | { type: "reset" };

export const IDLE_SUBMISSION: BotSubmissionState = { kind: "idle" };
const EMPTY_SUBMISSIONS: SubmissionMap = {};

/** Pure state-machine transition for per-bot submission tracking. */
export function transitionSubmission(
  state: SubmissionMap,
  action: SubmissionAction,
): SubmissionMap {
  switch (action.type) {
    case "reset":
      return Object.keys(state).length === 0 ? state : EMPTY_SUBMISSIONS;
    case "hydrate": {
      const current = state[action.botId];
      if (current?.kind === "sending") return state;
      if (action.pending) {
        if (
          current?.kind === "unconfirmed" &&
          current.pending.requestId === action.pending.requestId
        ) {
          return state;
        }
        return { ...state, [action.botId]: { kind: "unconfirmed", pending: action.pending } };
      }
      if (current?.kind === "unconfirmed") {
        return { ...state, [action.botId]: IDLE_SUBMISSION };
      }
      return state;
    }
    case "start":
      return {
        ...state,
        [action.request.botId]: { kind: "sending", pending: action.request },
      };
    case "settle": {
      const current = state[action.botId];
      if (
        (current?.kind === "sending" || current?.kind === "unconfirmed") &&
        current.pending.requestId !== action.requestId
      ) {
        return state;
      }
      if (action.receipt.status === "uncertain") {
        if (current?.kind === "sending") {
          return { ...state, [action.botId]: { kind: "unconfirmed", pending: current.pending } };
        }
        return state;
      }
      return { ...state, [action.botId]: { kind: "settled", receipt: action.receipt } };
    }
    case "fail": {
      const current = state[action.botId];
      if (
        (current?.kind !== "sending" && current?.kind !== "unconfirmed") ||
        current.pending.requestId !== action.requestId
      ) {
        return state;
      }
      if (action.refused) {
        return { ...state, [action.botId]: IDLE_SUBMISSION };
      }
      if (current.kind === "unconfirmed") return state;
      return { ...state, [action.botId]: { kind: "unconfirmed", pending: current.pending } };
    }
    case "discard": {
      const current = state[action.botId];
      if (current?.kind === "sending") return state;
      if (current?.kind === "idle") return state;
      return { ...state, [action.botId]: IDLE_SUBMISSION };
    }
  }
}

type ScopedSubmissions = {
  ownerId: string | undefined;
  map: SubmissionMap;
};

type ScopedAction = SubmissionAction & { ownerId?: string };

function scopedReducer(state: ScopedSubmissions, action: ScopedAction): ScopedSubmissions {
  const baseMap = action.ownerId === state.ownerId ? state.map : EMPTY_SUBMISSIONS;
  const nextMap = transitionSubmission(baseMap, action);
  if (action.ownerId === state.ownerId && nextMap === state.map) return state;
  return { ownerId: action.ownerId, map: nextMap };
}

/**
 * Whether the runtime refused the message, or settled it without the assistant ever getting it: a typed stop phrase
 * that ended voice chat is accepted with `turn: "none"`. Either way its words go back into the draft.
 */
const notTaken = (receipt: SubmissionReceipt) =>
  receipt.status === "rejected" ||
  receipt.status === "interrupted" ||
  (receipt.status === "accepted" && receipt.turn === "none");

const sendLockKey = (ownerId: string, targetBotId: string) => `${ownerId}:${targetBotId}`;

// A submission whose outcome is unknown stays pending (and blocks sending) until the server confirms it.
export function useSubmission({
  botId,
  userId,
  identityEpoch,
  readDraft,
  setDraft,
  draftReady,
  reviewed,
  connectionLost,
  setError,
}: {
  botId: string;
  userId?: string;
  identityEpoch: RefObject<number>;
  /** The open draft as it is now. Read when sending, so typing never re-renders the caller. */
  readDraft: () => Draft;
  setDraft: (update: (current: Draft) => Draft) => void;
  draftReady: boolean;
  reviewed: boolean;
  connectionLost: boolean;
  setError: (message: string) => void;
}) {
  const [scoped, dispatch] = useReducer(scopedReducer, {
    ownerId: userId,
    map: EMPTY_SUBMISSIONS,
  });
  const sendingRef = useRef<Set<string>>(new Set());
  const activeBotRef = useRef(botId);
  useInsertionEffect(() => {
    activeBotRef.current = botId;
  });

  const baseSubmissions = scoped.ownerId === userId ? scoped.map : EMPTY_SUBMISSIONS;
  // Hydrate an unconfirmed send left in browser storage for the active bot without a render-then-effect cascade.
  const storedPending = useMemo(() => {
    if (!botId || !userId || botId in baseSubmissions) return null;
    return localRead<Pending>(submissionKey(userId, botId));
  }, [botId, userId, baseSubmissions]);

  const submissions = useMemo<SubmissionMap>(() => {
    if (!botId || !storedPending) return baseSubmissions;
    return { ...baseSubmissions, [botId]: { kind: "unconfirmed", pending: storedPending } };
  }, [baseSubmissions, botId, storedPending]);

  const activeState: BotSubmissionState = botId
    ? (submissions[botId] ?? IDLE_SUBMISSION)
    : IDLE_SUBMISSION;
  const pending =
    activeState.kind === "sending" || activeState.kind === "unconfirmed"
      ? activeState.pending
      : null;
  const sending = activeState.kind === "sending";
  const receipt = activeState.kind === "settled" ? activeState.receipt : null;

  const clearSent = useStableCallback((user: string, request: Pending) =>
    setDraft((current) =>
      current.botId === request.botId && current.userId === user
        ? sentCopy(current, request)
        : current,
    ),
  );
  // Until the server shows the send, a save of the sent text from this copy is not new work.
  const markSent = useStableCallback((user: string, request: Pending, sent: boolean) => {
    // The copy's edit sequence identifies it as the sent copy until someone types in it again.
    const mark = (copy: Draft) =>
      sent
        ? {
            sentHash: contentHash(request),
            sentBase: request.draftBaseRevision ?? 0,
            sentSeq: copy.seq ?? 0,
          }
        : { sentHash: undefined, sentBase: undefined };
    const key = draftKey(user, request.botId);
    const saved = localRead<Draft>(key);
    if (saved) localSave(key, { ...saved, ...mark(saved) });
    setDraft((current) =>
      current.botId === request.botId && current.userId === user
        ? { ...current, ...mark(current) }
        : current,
    );
  });
  // A refused message goes back into its draft, in front of anything that replaced it meanwhile.
  const refused = useStableCallback((user: string, request: Pending) => {
    markSent(user, request, false);
    const key = draftKey(user, request.botId);
    const saved = localRead<Draft>(key);
    if (saved) localSave(key, restoreSent(saved, request));
    setDraft((current) =>
      current.botId === request.botId && current.userId === user
        ? restoreSent(current, request)
        : current,
    );
  });

  const settleResult = useStableCallback(
    (request: Pending, ownerId: string, result: SubmissionReceipt) => {
      if (notTaken(result)) {
        refused(ownerId, request);
        localRemove(submissionKey(ownerId, request.botId));
      } else if (result.status === "accepted") {
        clearSavedDraft(ownerId, request);
        clearSent(ownerId, request);
        localRemove(submissionKey(ownerId, request.botId));
      }
      dispatch({
        type: "settle",
        ownerId,
        botId: request.botId,
        requestId: request.requestId,
        receipt: result,
      });
    },
  );

  const settleError = useStableCallback((request: Pending, ownerId: string, e: unknown) => {
    const isRefused = e instanceof ApiError && e.status < 500;
    if (isRefused) {
      refused(ownerId, request);
      localRemove(submissionKey(ownerId, request.botId));
    }
    dispatch({
      type: "fail",
      ownerId,
      botId: request.botId,
      requestId: request.requestId,
      refused: isRefused,
    });
    if (activeBotRef.current === request.botId)
      setError(e instanceof Error ? e.message : String(e));
  });

  useEffect(() => {
    if (activeState.kind !== "unconfirmed" || activeState.pending.botId !== botId || !userId)
      return;
    const unconfirmedPending = activeState.pending;
    let live = true;
    let loading = false;
    const epoch = identityEpoch.current;
    const reconcile = async () => {
      if (loading || navigator.onLine === false || document.visibilityState === "hidden") return;
      loading = true;
      try {
        const result = await apiRequest("GET /submissions/:id", {
          params: { id: unconfirmedPending.requestId },
        });
        if (!live || epoch !== identityEpoch.current) return;
        settleResult(unconfirmedPending, userId, result);
      } catch {
        /* Unknown submission stays pending until a reliable reconciliation. */
      } finally {
        loading = false;
      }
    };
    void reconcile();
    const timer = setInterval(() => void reconcile(), 2000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [activeState, userId, botId, identityEpoch, settleResult]);

  /** `onStart` hears the request once it is on its way, such as to anchor the view to it. */
  const send = async (onStart?: (request: Pending) => void) => {
    const draft = readDraft();
    if (
      !userId ||
      connectionLost ||
      pending ||
      sending ||
      !draftReady ||
      draft.otherDraft ||
      !botId ||
      draft.botId !== botId ||
      draft.userId !== userId ||
      (!draft.text.trim() && !draft.attachments.length)
    )
      return;
    const lock = sendLockKey(userId, botId);
    if (sendingRef.current.has(lock)) return;
    sendingRef.current.add(lock);
    setError("");
    const epoch = identityEpoch.current;
    const ownerId = userId;
    const request: Pending = {
      requestId: crypto.randomUUID(),
      botId,
      text: draft.text,
      attachments: draft.attachments,
      reviewedInterruption: reviewed,
      draftBaseRevision: draft.baseRevision ?? 0,
    };
    localSave(submissionKey(ownerId, botId), request);
    markSent(ownerId, request, true);
    dispatch({ type: "start", ownerId, request });
    onStart?.(request);
    try {
      const result = await apiRequest("POST /bots/:id/messages", {
        params: { id: botId },
        body: request,
      });
      if (epoch !== identityEpoch.current) return;
      settleResult(request, ownerId, result);
    } catch (e) {
      if (epoch !== identityEpoch.current) return;
      settleError(request, ownerId, e);
    } finally {
      sendingRef.current.delete(lock);
    }
  };

  const retry = () => {
    if (activeState.kind !== "unconfirmed" || !userId || connectionLost) return;
    const request = activeState.pending;
    const lock = sendLockKey(userId, request.botId);
    if (sendingRef.current.has(lock)) return;
    sendingRef.current.add(lock);
    const epoch = identityEpoch.current;
    const ownerId = userId;
    dispatch({ type: "start", ownerId, request });
    void apiRequest("POST /bots/:id/messages", {
      params: { id: request.botId },
      body: { ...request, reviewedUncertain: true },
    })
      .then((result) => {
        if (epoch !== identityEpoch.current) return;
        settleResult(request, ownerId, result);
      })
      .catch((e) => {
        if (epoch !== identityEpoch.current) return;
        settleError(request, ownerId, e);
      })
      .finally(() => {
        sendingRef.current.delete(lock);
      });
  };

  // Gives up on checking an unconfirmed send, as the native client can: its text and files go back
  // into the draft, no longer marked as sent. The message may still arrive.
  const discard = () => {
    if (activeState.kind !== "unconfirmed" || !userId) return;
    const request = activeState.pending;
    const lock = sendLockKey(userId, request.botId);
    if (sendingRef.current.has(lock)) return;
    refused(userId, request);
    localRemove(submissionKey(userId, request.botId));
    dispatch({ type: "discard", ownerId: userId, botId: request.botId });
  };

  return { pending, receipt, sending, submissions, send, retry, discard };
}
