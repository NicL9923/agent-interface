import {
  useCallback,
  useEffect,
  useInsertionEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  forgetTransfer,
  holdTransfer,
  interruptedTransfers,
  keepTransfer,
  subscribeTransferUpdates,
} from "./pending-uploads";
import { chatStream, LIVE_POLL_MS, streamUp } from "./stream-health";
import type { RefObject } from "react";
import type { FileRef, SavedDraft } from "../shared/types";
import { routeUrl, type ApiResponse } from "../shared/api";
import { MAX_ATTACHMENTS } from "../shared/uploads";
import {
  ApiError,
  connectionLost,
  pollWhileVisible,
  request,
  uploadFile,
  write,
} from "../client-api";
import { contentHash, mergeDraft, nextSeq, savedDraft } from "./draft-merge";
import { needsPreparation, optimizeImage } from "../image-upload";
import { useStableCallback } from "./use-stable-callback";
import {
  DRAFT_STORAGE_WARNING,
  draftKey,
  hasUnsyncedMemoryDraft,
  isSentCopy,
  readSavedDraft,
  sameDraft,
  saveDraftLocal,
} from "./storage";
import type { Draft, LocalUpload, Pending, UploadPhase } from "./storage";

type Epoch = RefObject<number>;
/** Dispatched on window by the open chat's event stream when the person's draft gets a new revision. */
export const DRAFT_EVENT = "agent-interface:draft";
/** A new revision, from the stream's `event: draft`, or the draft a conversation read carried with it. */
export type DraftNotice = { botId: string; revision: number; draft?: SavedDraft | null };
/** How often the draft is read while the chat's stream is down. While it is live, every LIVE_POLL_MS. */
export const DRAFT_POLL_MS = 30_000;
/** Maximum time an uploaded file waits for the open bot's draft to finish loading before entering `attach_failed`. */
export const DRAFT_READY_TIMEOUT_MS = 10_000;
const DRAFT_READY_POLL_MS = 100;

export type UploadPhaseEvent =
  | { type: "prepare" }
  | { type: "prepared" }
  | { type: "start_upload" }
  | { type: "progress"; progress: number }
  | { type: "uploaded"; fileRef: FileRef }
  | { type: "attaching" }
  | { type: "attach_failed"; error: string }
  | { type: "attached" }
  | { type: "upload_failed"; error: string }
  | { type: "retry" };

/** Pure state-machine transition for a single upload item's lifecycle. */
export function transitionUploadPhase(phase: UploadPhase, event: UploadPhaseEvent): UploadPhase {
  switch (event.type) {
    case "prepare":
      return phase.kind === "queued" ? { kind: "preparing" } : phase;
    case "prepared":
      return phase.kind === "preparing" ? { kind: "queued" } : phase;
    case "start_upload":
      return phase.kind === "queued" || phase.kind === "preparing"
        ? { kind: "uploading", progress: 0 }
        : phase;
    case "progress":
      if (phase.kind !== "uploading") return phase;
      return event.progress >= 1
        ? { kind: "processing" }
        : { kind: "uploading", progress: Math.max(0, event.progress) };
    case "uploaded":
      return phase.kind === "uploading" || phase.kind === "processing"
        ? { kind: "uploaded", fileRef: event.fileRef, attachState: "waiting_draft" }
        : phase;
    case "attaching":
      return phase.kind === "uploaded"
        ? { kind: "uploaded", fileRef: phase.fileRef, attachState: "attaching" }
        : phase;
    case "attach_failed":
      return phase.kind === "uploaded"
        ? {
            kind: "uploaded",
            fileRef: phase.fileRef,
            attachState: "attach_failed",
            error: event.error,
          }
        : phase;
    case "attached":
      return phase.kind === "uploaded" ? { kind: "done" } : phase;
    case "upload_failed":
      return phase.kind === "uploading" || phase.kind === "processing" || phase.kind === "queued"
        ? { kind: "failed", error: event.error }
        : phase;
    case "retry":
      if (phase.kind === "failed") return { kind: "queued" };
      if (phase.kind === "uploaded" && phase.attachState === "attach_failed") {
        return { kind: "uploaded", fileRef: phase.fileRef, attachState: "waiting_draft" };
      }
      return phase;
  }
}

function applyPhase(item: LocalUpload, phase: UploadPhase): LocalUpload {
  switch (phase.kind) {
    case "queued":
      return {
        ...item,
        phase,
        status: "queued",
        progress: 0,
        error: undefined,
        attachState: undefined,
      };
    case "preparing":
      return { ...item, phase, status: "preparing", error: undefined };
    case "uploading":
      return { ...item, phase, status: "uploading", progress: phase.progress, error: undefined };
    case "processing":
      return { ...item, phase, status: "processing", progress: 1, error: undefined };
    case "uploaded":
      return {
        ...item,
        phase,
        status: "uploaded",
        progress: 1,
        fileRef: phase.fileRef,
        attachState: phase.attachState,
        error: phase.error,
      };
    case "failed":
      return { ...item, phase, status: "failed", error: phase.error, attachState: undefined };
    case "done":
      return { ...item, phase, status: "uploaded", progress: 1, error: undefined };
  }
}

function waitForDraftReady({
  signal,
  live,
  shown,
  isReady,
  timeoutMs,
}: {
  signal: AbortSignal;
  live: () => boolean;
  shown: () => boolean;
  isReady: () => boolean;
  timeoutMs: number;
}): Promise<"ready" | "unshown" | "aborted" | "timed_out"> {
  if (!live()) return Promise.resolve("aborted");
  if (!shown()) return Promise.resolve("unshown");
  if (isReady()) return Promise.resolve("ready");

  return new Promise((resolve) => {
    let finished = false;
    const done = (outcome: "ready" | "unshown" | "aborted" | "timed_out") => {
      if (finished) return;
      finished = true;
      clearInterval(poll);
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolve(outcome);
    };
    const onAbort = () => done("aborted");
    signal.addEventListener("abort", onAbort, { once: true });
    const poll = setInterval(() => {
      if (!live()) done("aborted");
      else if (!shown()) done("unshown");
      else if (isReady()) done("ready");
    }, DRAFT_READY_POLL_MS);
    const timer = setTimeout(() => {
      if (!live()) done("aborted");
      else if (!shown()) done("unshown");
      else if (isReady()) done("ready");
      else done("timed_out");
    }, timeoutMs);
  });
}

type SetDraft = (update: (current: Draft) => Draft) => void;
// Keepalive requests in flight share a 64 KiB budget, and the browser rejects one over it. A
// save that does not fit is sent as an ordinary request instead.
const KEEPALIVE_BYTES = 60_000;
let keepaliveBytes = 0;
// A stream notice or a parallel save's 409 can echo our own write before its acknowledgment.
const inFlight = new Map<
  string,
  Set<Pick<Draft, "text" | "attachments"> & { baseRevision: number }>
>();
const echoesSave = (key: string, saved: SavedDraft) =>
  [...(inFlight.get(key) ?? [])].some(
    (save) => save.baseRevision + 1 === saved.revision && sameDraft(save, saved),
  );
// Consecutive failed saves per draft, for the retry backoff: 1 s, 2 s, 4 s, up to 30 s.
const failures = new Map<string, number>();
// One background retry per draft: its timer, and the earliest moment any save of that draft may start
// after a failure. A newer failure replaces the timer, so none is left running untracked, and an edit
// typed during the backoff waits it out instead of retrying at once.
const retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
const retryAfter = new Map<string, number>();
function clearRetry(key: string) {
  clearTimeout(retryTimers.get(key));
  retryTimers.delete(key);
  retryAfter.delete(key);
}
/** How long a save of this draft waits: the usual pause for edits to settle, or the rest of its backoff. */
const saveDelay = (key: string, pause: number) =>
  Math.max(pause, (retryAfter.get(key) ?? 0) - Date.now());
/**
 * Saves a draft on its base revision, then merges the response into the open copy and the cached
 * copy. Afterwards one rule holds: a copy left unsaved with no save in flight saves again, from
 * the persistence effect for the open draft (`settle`), or here for a draft no longer shown.
 */
async function saveDraft(
  options: {
    userId: string;
    botId: string;
    draft: Draft;
    setDraft: SetDraft;
    /** False once the identity changed, so nothing is written for the wrong person. */
    live: () => boolean;
    shown: () => boolean;
    /** Lets the open draft's persistence effect check the rule again. */
    settle?(): void;
    onStorageRecovered?(): void;
    keepalive?: boolean;
  },
  retries = 3,
): Promise<void> {
  const { userId, botId, draft, setDraft, live, shown, keepalive } = options;
  if (!live() || draft.otherDraft || draft.awaitingRemote) return;
  const key = draftKey(userId, botId);
  const seq = draft.seq ?? 0;
  const body = {
    text: draft.text,
    attachments: draft.attachments,
    baseRevision: draft.baseRevision ?? 0,
  };
  let server: SavedDraft;
  let conflict = false;
  const writes = inFlight.get(key) ?? new Set<typeof body>();
  inFlight.set(key, writes.add(body));
  const bytes = keepalive ? new Blob([JSON.stringify(body)]).size : 0;
  const budgeted = keepalive && keepaliveBytes + bytes <= KEEPALIVE_BYTES;
  if (budgeted) keepaliveBytes += bytes;
  try {
    server = savedDraft(
      await (budgeted
        ? // This save uses write() to preserve its explicit keepalive budget.
          write<ApiResponse<"PUT /bots/:id/draft">>(
            routeUrl("PUT /bots/:id/draft", { id: botId }),
            body,
            "PUT",
            { keepalive: true },
          )
        : request("PUT /bots/:id/draft", { params: { id: botId }, body })),
    );
  } catch (e) {
    if (e instanceof ApiError && e.status === 400) return;
    if (e instanceof ApiError && e.code === "assistant_not_found") {
      failures.delete(key);
      clearRetry(key);
      return;
    }
    if (!(e instanceof ApiError && e.code === "draft_conflict")) {
      // A failed or timed-out save leaves the copy unsaved: check the rule again after a backoff.
      const count = (failures.get(key) ?? 0) + 1;
      failures.set(key, count);
      const wait = Math.min(30_000, 1000 * 2 ** (count - 1));
      clearTimeout(retryTimers.get(key));
      retryAfter.set(key, Date.now() + wait);
      retryTimers.set(
        key,
        setTimeout(() => {
          retryTimers.delete(key);
          retryAfter.delete(key);
          if (!live()) return;
          options.settle?.();
          const cached = readSavedDraft(userId, botId);
          if (cached?.dirty && !inFlight.has(key) && !shown())
            void saveDraft({ ...options, draft: cached }, retries);
        }, wait),
      );
      return;
    }
    server = savedDraft(e.data?.draft);
    conflict = true;
  } finally {
    if (budgeted) keepaliveBytes -= bytes;
    writes.delete(body);
    if (!writes.size) inFlight.delete(key);
  }
  failures.delete(key);
  clearRetry(key);
  if (!live()) return;
  const settled = !inFlight.has(key);
  // Applied to the copy as it is now. A 409 for the latest edit is the server's word, even if older.
  const update = (local: Draft) =>
    mergeDraft(local, server, {
      settled,
      authoritative:
        conflict &&
        settled &&
        (local.seq ?? 0) === seq &&
        (local.baseRevision ?? 0) === body.baseRevision,
      ownSave: !conflict || echoesSave(key, server),
    }).draft;
  const cached = readSavedDraft(userId, botId);
  const next = cached ? update(cached) : undefined;
  if (next) saveDraftLocal(key, next, { allowOverwriteDirty: true });
  if (!hasUnsyncedMemoryDraft(userId)) {
    options.onStorageRecovered?.();
  }
  setDraft((current) =>
    current.botId === botId && current.userId === userId ? update(current) : current,
  );
  options.settle?.();
  if (next?.dirty && !inFlight.has(key) && retries > 0 && !shown())
    await saveDraft({ ...options, draft: next }, retries - 1);
}

/**
 * The open chat's draft, read and watched without re-rendering whoever holds it. Typing changes it on
 * every keystroke, so only the message box reads its text; everyone else reads a coarse fact about it
 * with useDraftSelector, or reads it when acting, such as on Send.
 */
export type DraftSource = {
  /** The open assistant's draft now. The same object until it changes. */
  get: () => Draft;
  /** Hears every change. Returns the unsubscribe. */
  subscribe: (listener: () => void) => () => void;
};

const NO_DRAFT: Draft = { text: "", attachments: [] };
const ignore = () => () => {};

/** A draft that never changes, for a caller that passes one in by value and renders again to change it. */
export function fixedDraft(draft: Draft): DraftSource {
  return { get: () => draft, subscribe: ignore };
}

export const isDraftSource = (value: Draft | DraftSource): value is DraftSource =>
  typeof (value as DraftSource).subscribe === "function";

/**
 * A fact about the draft, such as whether it is empty. The caller renders again only when the fact
 * changes, by `isEqual`, not on every keystroke.
 */
export function useDraftSelector<T>(
  source: DraftSource,
  select: (draft: Draft) => T,
  isEqual: (left: T, right: T) => boolean = Object.is,
): T {
  const memo = useRef<{ draft: Draft; select: (draft: Draft) => T; value: T } | null>(null);
  const read = () => {
    const draft = source.get();
    const last = memo.current;
    if (last && last.draft === draft && last.select === select) return last.value;
    const value = select(draft);
    if (last && isEqual(last.value, value)) {
      memo.current = { draft, select, value: last.value };
      return last.value;
    }
    memo.current = { draft, select, value };
    return value;
  };
  return useSyncExternalStore(source.subscribe, read, read);
}

/** Shallow equality for a selector that returns a small object of facts. */
export function sameFacts<T extends Record<string, unknown>>(left: T, right: T) {
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every((key) => Object.is(left[key], right[key]))
  );
}

/** Holds the draft outside React state, so an edit notifies its readers instead of re-rendering App. */
function draftCell(initial: Draft) {
  let value = initial;
  const listeners = new Set<() => void>();
  return {
    read: () => value,
    write: (next: Draft) => {
      if (next === value) return;
      value = next;
      for (const listener of [...listeners]) listener();
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

type DraftCell = ReturnType<typeof draftCell>;

/** The cell's draft as the open chat sees it, with the same object back until the cell changes. */
function scopedSource(
  cell: DraftCell,
  scope: { botId: string; userId: string; cached: Draft | null } | null,
): DraftSource {
  let raw: Draft | undefined;
  let view = NO_DRAFT;
  return {
    subscribe: cell.subscribe,
    get: () => {
      const current = cell.read();
      if (current === raw) return view;
      raw = current;
      view = !scope
        ? NO_DRAFT
        : current.botId === scope.botId && current.userId === scope.userId
          ? current
          : // Restoring the cached copy is not an edit: it keeps its own sequence, so a copy that
            // was sent is still the sent copy after a reload or a switch back.
            { ...(scope.cached || NO_DRAFT), botId: scope.botId, userId: scope.userId };
      return view;
    },
  };
}

const seedDraft = (userId: string | undefined, botId: string): Draft => {
  if (!userId || !botId) return { text: "", attachments: [] };
  const cached = readSavedDraft(userId, botId);
  return { ...(cached || { text: "", attachments: [] }), botId, userId };
};

const attachmentFacts = (draft: Draft) => ({
  botId: draft.botId,
  attachments: draft.attachments,
});

export function useDraft({
  botId,
  userId,
  identityEpoch,
  setError,
  attachReadyTimeoutMs = DRAFT_READY_TIMEOUT_MS,
}: {
  botId: string;
  userId?: string | undefined;
  identityEpoch: Epoch;
  setError: (update: string | ((previous: string) => string)) => void;
  attachReadyTimeoutMs?: number | undefined;
}) {
  const scopeKey = botId && userId ? `${userId}:${botId}` : "";
  const cachedDraft = useMemo(
    () => (scopeKey ? readSavedDraft(userId!, botId) : null),
    [scopeKey, userId, botId],
  );
  // The draft lives outside React state: a keystroke notifies the message box, not App.
  const [cell] = useState(() => draftCell(seedDraft(userId, botId)));
  const [readyFor, setReadyFor] = useState<string>("");

  // Derive the active bot's draft immediately on bot/user switches without a render-then-effect reset.
  const draftSource = useMemo(
    () => scopedSource(cell, scopeKey ? { botId, userId: userId!, cached: cachedDraft } : null),
    [cell, scopeKey, cachedDraft, botId, userId],
  );

  const draftReady = Boolean(scopeKey && (readyFor === scopeKey || cachedDraft));

  const scopeRef = useRef({ botId, userId });
  const setErrorRef = useRef(setError);
  const sourceRef = useRef(draftSource);
  const readyRef = useRef(draftReady);
  const attachTimeoutRef = useRef(attachReadyTimeoutMs);
  useInsertionEffect(() => {
    scopeRef.current = { botId, userId };
    setErrorRef.current = setError;
    sourceRef.current = draftSource;
    readyRef.current = draftReady;
    attachTimeoutRef.current = attachReadyTimeoutMs;
  });
  const shownDraft = () => sourceRef.current.get();

  // A change that leaves the copy unsaved with new content is a local edit and gets a new sequence.
  const setDraft = useCallback(
    (update: Draft | ((current: Draft) => Draft)) => {
      const current = cell.read();
      const { botId: activeBot, userId: activeUser } = scopeRef.current;
      const base =
        activeBot && activeUser && (current.botId !== activeBot || current.userId !== activeUser)
          ? seedDraft(activeUser, activeBot)
          : current;
      const next = typeof update === "function" ? update(base) : update;
      cell.write(
        next !== base && next.dirty && !sameDraft(next, base) ? { ...next, seq: nextSeq() } : next,
      );
    },
    [cell],
  );

  useEffect(() => {
    if (!botId || !userId) return;
    let live = true;
    const currentScope = `${userId}:${botId}`;
    const cached = readSavedDraft(userId, botId);
    // A cached copy is shown at once, but the server's copy is still read, and read again while
    // the page is shown: it may have been edited or sent from another device since.
    let draftLoaded = false;
    let loadingDraft = false;
    // A notice or poll during a read may announce a newer revision than that read returns.
    let loadAgain = false;
    let lastRead = 0;
    /** Reconciles the copy with the server's draft, from a draft read or a conversation read. Older ones change nothing. */
    const apply = (saved: SavedDraft) => {
      draftLoaded = true;
      const key = draftKey(userId, botId);
      setDraft(
        (current) =>
          mergeDraft(current, saved, {
            settled: !inFlight.has(key),
            ownSave: echoesSave(key, saved),
          }).draft,
      );
      setReadyFor(currentScope);
      setErrorRef.current((previous) =>
        previous.startsWith("Your saved draft could not be loaded.") ? "" : previous,
      );
    };
    // Personal drafts remain available even when the separate executor is down.
    const loadDraft = async () => {
      if (loadingDraft) {
        loadAgain = true;
        return;
      }
      loadingDraft = true;
      try {
        const saved = savedDraft(await request("GET /bots/:id/draft", { params: { id: botId } }));
        if (!live) return;
        lastRead = Date.now();
        apply(saved);
      } catch (e) {
        // Unsaved text on screen is already the person's draft, and a loaded draft stays usable;
        // keep retrying quietly.
        if (live && !draftLoaded && !cached && connectionLost(e)) {
          setDraft((current) => ({ ...current, awaitingRemote: true }));
          setReadyFor(currentScope);
        }
        if (live && !draftLoaded && !cached?.dirty)
          setErrorRef.current(
            `Your saved draft could not be loaded. Retrying. ${(e as Error).message}`,
          );
      } finally {
        loadingDraft = false;
        if (loadAgain && live) {
          loadAgain = false;
          void loadDraft();
        }
      }
    };
    void loadDraft();
    const wake = () => {
      if (navigator.onLine !== false && document.visibilityState !== "hidden") void loadDraft();
    };
    // The chat's event stream announces each new revision; a copy that already has it skips the read.
    // A conversation read brings the draft itself, which is applied without a read of its own.
    const announced = (event: Event) => {
      const {
        botId: changed,
        revision,
        draft: carried,
      } = (event as CustomEvent<DraftNotice>).detail;
      const shown = shownDraft();
      if (changed !== botId || shown.botId !== botId || shown.userId !== userId) return;
      if (carried !== undefined) {
        apply(savedDraft(carried));
        return;
      }
      if (!Number.isSafeInteger(revision) || (draftLoaded && revision <= (shown.baseRevision ?? 0)))
        return;
      wake();
    };
    // The chat's stream announces each revision, and every conversation read carries the draft. This poll
    // is their safety net: every 30 seconds while the stream is down, or no chat follows this assistant,
    // and every LIVE_POLL_MS while it is live. Showing the page reads too: a hidden page closed the
    // stream, so it is not up then.
    const stopPolling = pollWhileVisible(() => {
      if (!streamUp(chatStream(botId)) || Date.now() - lastRead >= LIVE_POLL_MS) wake();
    }, DRAFT_POLL_MS);
    window.addEventListener(DRAFT_EVENT, announced);
    window.addEventListener("online", wake);
    window.addEventListener("agent-interface:reconnect", wake);
    return () => {
      live = false;
      stopPolling();
      window.removeEventListener(DRAFT_EVENT, announced);
      window.removeEventListener("online", wake);
      window.removeEventListener("agent-interface:reconnect", wake);
    };
  }, [botId, userId, setDraft]);

  const [uploads, setUploads] = useState<LocalUpload[]>([]);
  // A cached draft may render before IndexedDB tells us which chats have interrupted files.
  const [recoveredFor, setRecoveredFor] = useState<string>();
  const recovering = !!userId && recoveredFor !== userId;
  useEffect(() => {
    if (!userId) return;
    const epoch = identityEpoch.current;
    let stopped = false;
    let cleared = false;
    const removedIds = new Set<string>();
    const unsubscribe = subscribeTransferUpdates(userId, (notice) => {
      if (stopped || epoch !== identityEpoch.current) return;
      if (notice.type === "cleared") {
        cleared = true;
        removedIds.clear();
        setUploads((current) => {
          const next = current.filter(
            (item) => item.userId !== userId || controllers.current.has(item.id),
          );
          if (next.length === current.length) return current;
          for (const item of current) {
            if (item.userId === userId && !controllers.current.has(item.id) && item.preview) {
              URL.revokeObjectURL(item.preview);
            }
          }
          return next;
        });
        return;
      }
      removedIds.add(notice.id);
      setUploads((current) => {
        const match = current.find(
          (item) =>
            item.id === notice.id && item.userId === userId && !controllers.current.has(item.id),
        );
        if (!match) return current;
        if (match.preview) URL.revokeObjectURL(match.preview);
        return current.filter((item) => item.id !== notice.id);
      });
    });
    void interruptedTransfers(userId)
      .then((files) => {
        if (stopped || cleared || epoch !== identityEpoch.current || !files.length) return;
        const fresh = files.filter((item) => !removedIds.has(item.id));
        if (!fresh.length) return;
        setUploads((current) => [
          ...fresh.filter((item) => !current.some((other) => other.id === item.id)),
          ...current,
        ]);
      })
      .catch(() => {
        if (!stopped && epoch === identityEpoch.current)
          setErrorRef.current("Couldn't read pending uploads on this device.");
      })
      .finally(() => {
        if (!stopped && epoch === identityEpoch.current) setRecoveredFor(userId);
      });
    return () => {
      stopped = true;
      unsubscribe();
    };
  }, [userId, identityEpoch]);
  // Object URLs for attachments uploaded from this device, so chips show the image without a download.
  const [previews, setPreviews] = useState<Record<string, { url: string; botId: string }>>({});
  const revokedUrlsRef = useRef(new Set<string>());
  // Why a photo could not be attached, by the assistant whose draft it was meant for. Like a failed upload's chip, a
  // refusal belongs to that draft: it waits there while the person is in another chat, and shows again on return.
  const [refusals, setRefusals] = useState<{ botId: string; userId: string; problem: string }[]>(
    [],
  );
  const controllers = useRef(new Map<string, AbortController>());
  const transferLocks = useRef(
    new Map<string, { controller: AbortController; release: () => void }>(),
  );
  const acquireTransferLock = (item: LocalUpload, controller: AbortController) => {
    const previous = transferLocks.current.get(item.id);
    if (previous) {
      transferLocks.current.delete(item.id);
      previous.release();
    }
    transferLocks.current.set(item.id, {
      controller,
      release: holdTransfer(item.userId, item.id),
    });
  };
  const releaseTransferLock = (id: string, controller?: AbortController) => {
    const entry = transferLocks.current.get(id);
    if (!entry) return;
    if (controller && entry.controller !== controller) return;
    transferLocks.current.delete(id);
    entry.release();
  };
  // Per-bot upload queues so an unready draft or slow upload for Bot A never blocks Bot B.
  const queues = useRef(new Map<string, Promise<void>>());
  const preparing = useRef(Promise.resolve());
  const latestRef = useRef({ uploads, previews });
  useInsertionEffect(() => {
    latestRef.current = { uploads, previews };
  });

  const enqueueForBot = (targetBotId: string, work: () => Promise<void>) => {
    const previous = queues.current.get(targetBotId) ?? Promise.resolve();
    const next = previous.then(work, work);
    queues.current.set(targetBotId, next);
    void next.finally(() => {
      if (queues.current.get(targetBotId) === next) queues.current.delete(targetBotId);
    });
  };

  const patch = (id: string, change: Partial<LocalUpload>) =>
    setUploads((current) =>
      current.map((item) => (item.id === id ? { ...item, ...change } : item)),
    );

  const stepPhase = (id: string, event: UploadPhaseEvent) =>
    setUploads((current) =>
      current.map((item) => {
        if (item.id !== id) return item;
        const currentPhase: UploadPhase = item.phase ?? { kind: "queued" };
        const nextPhase = transitionUploadPhase(currentPhase, event);
        return applyPhase(item, nextPhase);
      }),
    );

  // Attaches an already-uploaded FileRef to its bot's draft. Bounded wait for `readyRef.current`
  // transitions to `attach_failed` instead of spinning forever or starving other bots.
  const attachUploaded = async (
    item: LocalUpload,
    fileRef: FileRef,
    controller: AbortController,
    epoch: number,
  ) => {
    const live = () => !controller.signal.aborted && epoch === identityEpoch.current;
    const shown = () => {
      const open = shownDraft();
      return open.botId === item.botId && open.userId === item.userId;
    };

    // Another device can use the last slot while a file is interrupted or in flight.
    // A completed transfer may already be attached if the browser closed during cleanup.
    const withAttachment = (draft: Draft): Draft => {
      if (draft.attachments.some((existing) => existing.id === fileRef.id)) return draft;
      if (draft.attachments.length >= MAX_ATTACHMENTS)
        throw new Error("This draft is full. Remove an attachment before retrying.");
      return { ...draft, attachments: [...draft.attachments, fileRef], dirty: true };
    };

    const attachVisible = () => {
      if (!live() || !shown() || !readyRef.current) return false;
      setDraft((previous) =>
        previous.botId === item.botId && previous.userId === item.userId
          ? withAttachment(previous)
          : previous,
      );
      return true;
    };

    try {
      const waitOutcome = await waitForDraftReady({
        signal: controller.signal,
        live,
        shown,
        isReady: () => readyRef.current,
        timeoutMs: attachTimeoutRef.current,
      });
      if (!live() || waitOutcome === "aborted") return;
      if (waitOutcome === "timed_out") {
        stepPhase(item.id, {
          type: "attach_failed",
          error: "Draft is still loading. Retry to attach this file.",
        });
        return;
      }

      stepPhase(item.id, { type: "attaching" });
      if (!attachVisible()) {
        // The person moved to another assistant; add the file to the draft it was meant for.
        const key = draftKey(item.userId, item.botId);
        let saved = readSavedDraft(item.userId, item.botId);
        if (!saved) {
          const loaded = savedDraft(
            await request("GET /bots/:id/draft", {
              params: { id: item.botId },
              signal: controller.signal,
            }),
          );
          // They may have come back while the saved draft loaded.
          const postLoadWait = await waitForDraftReady({
            signal: controller.signal,
            live,
            shown,
            isReady: () => readyRef.current,
            timeoutMs: attachTimeoutRef.current,
          });
          if (!live() || postLoadWait === "aborted") return;
          if (postLoadWait === "timed_out") {
            stepPhase(item.id, {
              type: "attach_failed",
              error: "Draft is still loading. Retry to attach this file.",
            });
            return;
          }
          if (attachVisible()) {
            finishAttached(item, fileRef);
            return;
          }
          saved = readSavedDraft(item.userId, item.botId) ?? {
            text: loaded.text,
            attachments: loaded.attachments,
            baseRevision: loaded.revision,
            baseHash: contentHash(loaded),
          };
        }
        const target = withAttachment(saved);
        if (!live()) return;
        if (!saveDraftLocal(key, target)) setErrorRef.current(DRAFT_STORAGE_WARNING);
        void saveDraft({
          userId: item.userId,
          botId: item.botId,
          draft: target,
          setDraft,
          live,
          shown,
          onStorageRecovered: () =>
            setErrorRef.current((prev) => (prev === DRAFT_STORAGE_WARNING ? "" : prev)),
        });
      }
      finishAttached(item, fileRef);
    } catch (e) {
      if (!live()) return;
      stepPhase(item.id, { type: "attach_failed", error: (e as Error).message });
    }
  };

  const finishAttached = (item: LocalUpload, fileRef: FileRef) => {
    forgetTransfer(item);
    if (item.preview)
      setPreviews((current) => ({
        ...current,
        [fileRef.id]: { url: item.preview!, botId: item.botId },
      }));
    setUploads((current) => current.filter((entry) => entry.id !== item.id));
  };

  const runUpload = async (item: LocalUpload, controller: AbortController, epoch: number) => {
    if (controller.signal.aborted || epoch !== identityEpoch.current) return;
    stepPhase(item.id, { type: "start_upload" });
    try {
      // Multipart, so the mapped route is posted through uploadFile.
      const result = await uploadFile(
        routeUrl("POST /bots/:id/uploads", { id: item.botId }),
        item.file,
        {
          uploadId: item.id,
          signal: controller.signal,
          onProgress: (sent) => stepPhase(item.id, { type: "progress", progress: sent }),
        },
      );
      if (controller.signal.aborted || epoch !== identityEpoch.current) return;
      const fileRef: FileRef = { ...result, size: result.size ?? item.file.size };
      stepPhase(item.id, { type: "uploaded", fileRef });
      await attachUploaded(item, fileRef, controller, epoch);
    } catch (e) {
      if (controller.signal.aborted || epoch !== identityEpoch.current) return;
      stepPhase(item.id, { type: "upload_failed", error: (e as Error).message });
    } finally {
      if (controllers.current.get(item.id) === controller) controllers.current.delete(item.id);
    }
  };

  const runAttachOnly = async (
    item: LocalUpload,
    fileRef: FileRef,
    controller: AbortController,
    epoch: number,
  ) => {
    try {
      await attachUploaded(item, fileRef, controller, epoch);
    } finally {
      if (controllers.current.get(item.id) === controller) controllers.current.delete(item.id);
      releaseTransferLock(item.id, controller);
    }
  };

  // Shrinks a photo before it uploads, and returns the item as it should upload. Returns nothing when the upload was
  // canceled, or when the photo can't be used: its chip leaves and a refusal says why.
  const prepare = async (item: LocalUpload, controller: AbortController, epoch: number) => {
    if (controller.signal.aborted || epoch !== identityEpoch.current) return;
    stepPhase(item.id, { type: "prepare" });
    const result = await optimizeImage(item.file);
    if (controller.signal.aborted || epoch !== identityEpoch.current) return;
    if ("error" in result) {
      forgetTransfer(item);
      if (controllers.current.get(item.id) === controller) controllers.current.delete(item.id);
      releaseTransferLock(item.id, controller);
      setUploads((current) => current.filter((entry) => entry.id !== item.id));
      setRefusals((current) =>
        current.some(
          (entry) =>
            entry.botId === item.botId &&
            entry.userId === item.userId &&
            entry.problem === result.error,
        )
          ? current
          : [...current, { botId: item.botId, userId: item.userId, problem: result.error }],
      );
      return;
    }
    const prepared: LocalUpload = {
      ...item,
      file: result.file,
      dimensions: result.size,
      prepared: true,
      status: "queued",
      phase: { kind: "queued" },
      preview: URL.createObjectURL(result.file),
    };
    patch(item.id, {
      file: prepared.file,
      dimensions: prepared.dimensions,
      prepared: true,
      status: "queued",
      phase: { kind: "queued" },
      preview: prepared.preview,
    });
    return prepared;
  };

  const start = (item: LocalUpload) => {
    const controller = new AbortController();
    controllers.current.set(item.id, controller);
    acquireTransferLock(item, controller);
    const epoch = identityEpoch.current;
    const order = nextSeq();
    const keep = (file: LocalUpload) =>
      keepTransfer(file, order).catch(() => {
        if (!controller.signal.aborted && epoch === identityEpoch.current)
          setErrorRef.current(
            "Keep this tab open until uploads finish. This browser couldn't save a recovery copy.",
          );
      });
    const storing = typeof indexedDB === "undefined" ? undefined : keep(item);
    // Photos shrink one at a time, so ten of them never sit decoded together, and the next shrinks while the last uploads.
    const shrunk =
      !item.prepared && needsPreparation(item.file)
        ? preparing.current.then(() => prepare(item, controller, epoch))
        : undefined;
    if (shrunk) preparing.current = shrunk.then(() => {});
    // Per-bot queue keeps a bot's batch ordered without blocking uploads for other bots.
    enqueueForBot(item.botId, async () => {
      try {
        const next = shrunk ? await shrunk : item;
        if (storing) await storing;
        if (
          next &&
          next !== item &&
          storing &&
          !controller.signal.aborted &&
          epoch === identityEpoch.current
        )
          await keep(next);
        if (next) await runUpload(next, controller, epoch);
      } finally {
        if (controllers.current.get(item.id) === controller) controllers.current.delete(item.id);
        releaseTransferLock(item.id, controller);
      }
    });
  };

  const upload = (files: File[], target: string) => {
    if (!userId || !files.length) return;
    const added = files.map((file): LocalUpload => ({
      id: crypto.randomUUID(),
      botId: target,
      userId,
      file,
      status: "queued",
      phase: { kind: "queued" },
      progress: 0,
      // A photo to shrink shows its preview once it is shrunk, which also spares a HEIC the browser can't draw.
      preview:
        file.type.startsWith("image/") && !needsPreparation(file)
          ? URL.createObjectURL(file)
          : undefined,
    }));
    setUploads((current) => [...current, ...added]);
    added.forEach(start);
  };

  const retryUpload = (id: string) => {
    // Synchronous guard prevents rapid double-click Retry from issuing two concurrent uploads/attaches.
    if (controllers.current.has(id)) return;
    const item = latestRef.current.uploads.find((entry) => entry.id === id);
    if (!item) return;
    if (item.phase?.kind === "uploaded" && item.phase.attachState === "attach_failed") {
      const fileRef = item.phase.fileRef;
      const controller = new AbortController();
      controllers.current.set(item.id, controller);
      acquireTransferLock(item, controller);
      const epoch = identityEpoch.current;
      stepPhase(id, { type: "retry" });
      enqueueForBot(item.botId, () => runAttachOnly(item, fileRef, controller, epoch));
      return;
    }
    if (item.status !== "failed") return;
    stepPhase(id, { type: "retry" });
    start(item);
  };

  const cancelUpload = (id: string) => {
    const removed = latestRef.current.uploads.find((entry) => entry.id === id);
    if (removed) forgetTransfer(removed);
    controllers.current.get(id)?.abort();
    controllers.current.delete(id);
    releaseTransferLock(id);
    setUploads((current) => {
      const item = current.find((entry) => entry.id === id);
      if (item?.preview) URL.revokeObjectURL(item.preview);
      return current.filter((entry) => entry.id !== id);
    });
  };

  const dismissRefusals = () =>
    setRefusals((current) =>
      current.filter((entry) => entry.botId !== botId || entry.userId !== userId),
    );

  useEffect(
    () => () => {
      controllers.current.forEach((controller) => controller.abort());
      controllers.current.clear();
      transferLocks.current.forEach((entry) => entry.release());
      transferLocks.current.clear();
      latestRef.current.uploads.forEach(
        (item) => item.preview && URL.revokeObjectURL(item.preview),
      );
      Object.values(latestRef.current.previews).forEach((item) => {
        if (!revokedUrlsRef.current.has(item.url)) {
          revokedUrlsRef.current.add(item.url);
          URL.revokeObjectURL(item.url);
        }
      });
    },
    [],
  );

  // Which files the open draft holds: changes when attachments do, never for a keystroke.
  const held = useDraftSelector(draftSource, attachmentFacts, sameFacts);
  // Release previews once their attachment leaves this assistant's draft, by removal or by sending.
  const shownPreviews = useMemo(() => {
    if (!held.botId) return previews;
    const kept = new Set(held.attachments.map((file) => file.id));
    const entries = Object.entries(previews).filter(
      ([id, item]) => item.botId !== held.botId || kept.has(id),
    );
    return entries.length === Object.keys(previews).length ? previews : Object.fromEntries(entries);
  }, [held, previews]);

  useEffect(() => {
    if (!held.botId) return;
    const kept = new Set(held.attachments.map((file) => file.id));
    for (const [id, item] of Object.entries(previews)) {
      if (item.botId === held.botId && !kept.has(id) && !revokedUrlsRef.current.has(item.url)) {
        revokedUrlsRef.current.add(item.url);
        URL.revokeObjectURL(item.url);
      }
    }
  }, [held, previews]);

  /**
   * Edits one assistant's draft whether or not its chat is open, such as a dictation that finishes
   * after the person moved on. The open draft changes in place; another is changed in its cached copy
   * and saved. False when that draft has no copy on this device to change.
   */
  const editDraft = useStableCallback(
    (targetBotId: string, update: (current: Draft) => Draft): boolean => {
      const user = scopeRef.current.userId;
      if (!user || !targetBotId) return false;
      if (scopeRef.current.botId === targetBotId) {
        setDraft((current) =>
          current.botId === targetBotId && current.userId === user ? update(current) : current,
        );
        return true;
      }
      const key = draftKey(user, targetBotId);
      const saved = readSavedDraft(user, targetBotId);
      if (!saved) return false;
      const edited = update(saved);
      if (edited === saved) return true;
      const target = sameDraft(edited, saved) ? edited : { ...edited, dirty: true, seq: nextSeq() };
      if (!saveDraftLocal(key, target)) setErrorRef.current(DRAFT_STORAGE_WARNING);
      const epoch = identityEpoch.current;
      void saveDraft({
        userId: user,
        botId: targetBotId,
        draft: target,
        setDraft,
        live: () => epoch === identityEpoch.current,
        shown: () => scopeRef.current.botId === targetBotId && scopeRef.current.userId === user,
        onStorageRecovered: () =>
          setErrorRef.current((prev) => (prev === DRAFT_STORAGE_WARNING ? "" : prev)),
      });
      return true;
    },
  );

  // A failed file still blocks sending, so a message never goes out quietly missing it.
  const hasPendingUploads = recovering || uploads.some((item) => item.userId === userId);
  // One array per change, so the composer is not handed a new list every render.
  const shownUploads = useMemo(
    () => uploads.filter((item) => item.botId === botId && item.userId === userId),
    [uploads, botId, userId],
  );
  const shownRefusals = useMemo(
    () =>
      refusals
        .filter((entry) => entry.botId === botId && entry.userId === userId)
        .map((entry) => entry.problem),
    [refusals, botId, userId],
  );
  return {
    draftSource,
    setDraft,
    editDraft,
    draftReady,
    uploads: shownUploads,
    refusals: shownRefusals,
    dismissRefusals,
    previews: shownPreviews,
    uploading: recovering || shownUploads.length > 0,
    hasPendingUploads,
    upload,
    retryUpload,
    cancelUpload,
  };
}

export type { UploadPhase };

/**
 * Saves the open draft: on this device at once, and to the server once edits settle. It watches the
 * draft source instead of taking the draft as a prop, so a keystroke never re-renders its caller.
 */
export function useDraftPersistence({
  draftSource,
  setDraft,
  draftReady,
  botId,
  userId,
  identityEpoch,
  offline,
  appUnavailable,
  pending,
  setError,
}: {
  draftSource: DraftSource;
  setDraft: SetDraft;
  draftReady: boolean;
  botId: string;
  userId?: string | undefined;
  identityEpoch: Epoch;
  offline: boolean;
  appUnavailable: boolean;
  pending: Pending | null;
  setError?: ((update: string | ((previous: string) => string)) => void) | undefined;
}) {
  // Updated in insertion effect so useEffect cleanups always see where the person is going.
  const open = useRef({ botId, userId });
  const setErrorRef = useRef(setError);
  // Tracks the last draft written per scope so passive connectivity/effect re-runs never overwrite another tab's newer backup.
  const lastWritten = useRef<{ key: string; draft: Draft } | null>(null);
  useInsertionEffect(() => {
    open.current = { botId, userId };
    setErrorRef.current = setError;
  });
  // Advanced after every save response, so the effect checks again whether the draft needs one.
  const [settled, setSettled] = useState(0);
  useEffect(() => {
    if (!userId || !botId || !draftReady) return;
    const user = userId;
    const key = draftKey(user, botId);
    const still = () => open.current.botId === botId && open.current.userId === user;
    const clearStorageWarning = () => {
      if (!hasUnsyncedMemoryDraft(user))
        setErrorRef.current?.((prev) => (prev === DRAFT_STORAGE_WARNING ? "" : prev));
    };
    // Runs for each version of the draft, as an effect keyed on the draft would, and returns its cleanup.
    const persist = (draft: Draft): (() => void) | undefined => {
      if (draft.botId !== botId || draft.userId !== user) return;
      const previous = lastWritten.current?.key === key ? lastWritten.current.draft : undefined;
      if (!previous || previous !== draft) {
        lastWritten.current = { key, draft };
        // Only overwrite a dirty record when it still matches the draft this transition just cleaned,
        // never another tab's dirty write.
        const resolvedLocal = Boolean(
          previous && (previous.otherDraft || previous.dirty) && !draft.dirty && !draft.otherDraft,
        );
        const savedLocally = saveDraftLocal(
          key,
          draft,
          resolvedLocal && previous ? { ifMatches: previous } : {},
        );
        if (!savedLocally && (draft.dirty || draft.otherDraft)) {
          setErrorRef.current?.(DRAFT_STORAGE_WARNING);
        } else if (savedLocally) {
          clearStorageWarning();
        }
      }
      if (
        !draft.dirty ||
        draft.awaitingRemote ||
        draft.otherDraft ||
        offline ||
        appUnavailable ||
        (pending && pending.botId === botId && isSentCopy(draft) && sameDraft(pending, draft))
      )
        return;
      const epoch = identityEpoch.current;
      let saved = false;
      const save = (keepalive = false) => {
        if (saved) return;
        saved = true;
        stop();
        void saveDraft({
          userId: user,
          botId,
          draft,
          setDraft,
          keepalive,
          live: () => epoch === identityEpoch.current,
          shown: still,
          settle: () => setSettled((count) => count + 1),
          onStorageRecovered: clearStorageWarning,
        });
      };
      // A closing or hidden page may never run the timer.
      const leave = () => save(true);
      const hide = () => {
        if (document.visibilityState === "hidden") save(true);
      };
      // One save at a time: a save in flight checks again when its response is merged.
      const timer = inFlight.has(draftKey(user, botId))
        ? undefined
        : setTimeout(save, saveDelay(draftKey(user, botId), 350));
      window.addEventListener("pagehide", leave);
      document.addEventListener("visibilitychange", hide);
      function stop() {
        clearTimeout(timer);
        window.removeEventListener("pagehide", leave);
        document.removeEventListener("visibilitychange", hide);
      }
      return () => {
        stop();
        // Leaving this assistant sends the pending edit now. A newer edit here replaces it instead.
        if (!still()) save(true);
      };
    };
    let watched: Draft | undefined;
    let release: (() => void) | undefined;
    const check = () => {
      const draft = draftSource.get();
      // Once the person has left, this effect's cleanup sends what they left; a later change is not theirs here.
      if (draft === watched || (watched && !still())) return;
      watched = draft;
      release?.();
      release = persist(draft);
    };
    check();
    const unsubscribe = draftSource.subscribe(check);
    return () => {
      unsubscribe();
      release?.();
    };
  }, [
    draftSource,
    botId,
    draftReady,
    userId,
    offline,
    appUnavailable,
    pending,
    settled,
    identityEpoch,
    setDraft,
  ]);
}
