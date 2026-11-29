import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { chatStream, LIVE_POLL_MS, streamUp } from "./stream-health";
import type { RefObject } from "react";
import type { FileRef, SavedDraft } from "../shared/types";
import { routeUrl, type ApiResponse } from "../shared/api";
import { ApiError, pollWhileVisible, request, uploadFile, write } from "../client-api";
import { contentHash, mergeDraft, nextSeq, savedDraft } from "./draft-merge";
import { rememberImageSize } from "./image-sizes";
import { needsPreparation, optimizeImage } from "../image-upload";
import { draftKey, isSentCopy, localRead, localSave, sameDraft } from "./storage";
import type { Draft, LocalUpload, Pending } from "./storage";
type Epoch = RefObject<number>;
/** Dispatched on window by the open chat's event stream when the person's draft gets a new revision. */
export const DRAFT_EVENT = "agent-interface:draft";
/** A new revision, from the stream's `event: draft`, or the draft a conversation read carried with it. */
export type DraftNotice = { botId: string; revision: number; draft?: SavedDraft | null };
/** How often the draft is read while the chat's stream is down. While it is live, every LIVE_POLL_MS. */
export const DRAFT_POLL_MS = 30_000;
type SetDraft = (update: (current: Draft) => Draft) => void;
// Keepalive requests in flight share a 64 KiB budget, and the browser rejects one over it. A
// save that does not fit is sent as an ordinary request instead.
const KEEPALIVE_BYTES = 60_000;
let keepaliveBytes = 0;
// Saves in flight per draft. A copy is not marked saved while an older save may still land.
const inFlight = new Map<string, number>();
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
    keepalive?: boolean;
  },
  retries = 3,
): Promise<void> {
  const { userId, botId, draft, setDraft, live, shown, keepalive } = options;
  if (!live()) return;
  const key = draftKey(userId, botId);
  const seq = draft.seq ?? 0;
  const body = {
    text: draft.text,
    attachments: draft.attachments,
    baseRevision: draft.baseRevision ?? 0,
  };
  let server: SavedDraft;
  let conflict = false;
  inFlight.set(key, (inFlight.get(key) ?? 0) + 1);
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
          const cached = localRead<Draft>(key);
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
    const left = (inFlight.get(key) ?? 1) - 1;
    if (left > 0) inFlight.set(key, left);
    else inFlight.delete(key);
  }
  failures.delete(key);
  clearRetry(key);
  if (!live()) return;
  const settled = !inFlight.has(key);
  // Applied to the copy as it is now. A 409 for the latest edit is the server's word, even if older.
  const update = (local: Draft) =>
    mergeDraft(local, server, {
      settled,
      authoritative: conflict && settled && (local.seq ?? 0) === seq,
    }).draft;
  const cached = localRead<Draft>(key);
  const next = cached ? update(cached) : undefined;
  if (next) localSave(key, next);
  setDraft((current) =>
    current.botId === botId && current.userId === userId ? update(current) : current,
  );
  options.settle?.();
  if (next?.dirty && !inFlight.has(key) && retries > 0 && !shown())
    await saveDraft({ ...options, draft: next }, retries - 1);
}
export function useDraft({
  botId,
  userId,
  identityEpoch,
  setError,
}: {
  botId: string;
  userId?: string;
  identityEpoch: Epoch;
  setError: (update: string | ((previous: string) => string)) => void;
}) {
  const [draft, setDraftState] = useState<Draft>({ text: "", attachments: [] });
  // A change that leaves the copy unsaved with new content is a local edit and gets a new sequence.
  const setDraft = useCallback(
    (update: Draft | ((current: Draft) => Draft)) =>
      setDraftState((current) => {
        const next = typeof update === "function" ? update(current) : update;
        return next !== current && next.dirty && !sameDraft(next, current)
          ? { ...next, seq: nextSeq() }
          : next;
      }),
    [],
  );
  const setErrorRef = useRef(setError);
  setErrorRef.current = setError;
  const [draftReady, setDraftReady] = useState(false);
  useEffect(() => {
    if (!botId || !userId) return;
    let live = true;
    setDraftReady(false);
    const cached = localRead<Draft>(draftKey(userId, botId));
    // A cached copy is shown at once, but the server's copy is still read, and read again while
    // the page is shown: it may have been edited or sent from another device since.
    let draftLoaded = false;
    let loadingDraft = false;
    // A notice or poll during a read may announce a newer revision than that read returns.
    let loadAgain = false;
    // Restoring the cached copy is not an edit: it keeps its own sequence, so a copy that was sent
    // is still the sent copy after a reload or a switch back.
    setDraftState({ ...(cached || { text: "", attachments: [] }), botId, userId });
    if (cached) setDraftReady(true);
    let lastRead = 0;
    /** Reconciles the copy with the server's draft, from a draft read or a conversation read. Older ones change nothing. */
    const apply = (saved: SavedDraft) => {
      draftLoaded = true;
      setDraft(
        (current) =>
          mergeDraft(current, saved, { settled: !inFlight.has(draftKey(userId, botId)) }).draft,
      );
      setDraftReady(true);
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
      const shown = latestDraft.current;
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
  const latestDraft = useRef(draft);
  latestDraft.current = draft;
  const ready = useRef(draftReady);
  ready.current = draftReady;
  const [uploads, setUploads] = useState<LocalUpload[]>([]);
  // Object URLs for attachments uploaded from this device, so chips show the image without a download.
  const [previews, setPreviews] = useState<Record<string, { url: string; botId: string }>>({});
  // Why a photo could not be attached, by the assistant whose draft it was meant for. Like a failed upload's chip, a
  // refusal belongs to that draft: it waits there while the person is in another chat, and shows again on return.
  const [refusals, setRefusals] = useState<{ botId: string; userId: string; problem: string }[]>(
    [],
  );
  const controllers = useRef(new Map<string, AbortController>());
  const queue = useRef(Promise.resolve());
  const patch = (id: string, change: Partial<LocalUpload>) =>
    setUploads((current) =>
      current.map((item) => (item.id === id ? { ...item, ...change } : item)),
    );
  // Returns false when the upload was canceled or the account changed meanwhile, so nothing was written.
  const attach = async (
    uploadUser: string,
    uploadBot: string,
    result: FileRef,
    live: () => boolean,
  ) => {
    const shown = () =>
      latestDraft.current.botId === uploadBot && latestDraft.current.userId === uploadUser;
    // A draft still loading from the server would replace a file added to it now.
    const settle = async () => {
      while (live() && shown() && !ready.current)
        await new Promise((resolve) => setTimeout(resolve, 250));
    };
    const visible = () => {
      if (!live() || !shown() || !ready.current) return false;
      setDraft((previous) =>
        previous.botId === uploadBot && previous.userId === uploadUser
          ? { ...previous, attachments: [...previous.attachments, result], dirty: true }
          : previous,
      );
      return true;
    };
    await settle();
    if (!live()) return false;
    if (visible()) return true;
    // The person moved to another assistant; add the file to the draft it was meant for.
    const key = draftKey(uploadUser, uploadBot);
    let saved = localRead<Draft>(key);
    if (!saved) {
      const loaded = savedDraft(
        await request("GET /bots/:id/draft", { params: { id: uploadBot } }),
      );
      // They may have come back while the saved draft loaded.
      await settle();
      if (!live()) return false;
      if (visible()) return true;
      saved = localRead<Draft>(key) ?? {
        text: loaded.text,
        attachments: loaded.attachments,
        baseRevision: loaded.revision,
        baseHash: contentHash(loaded),
      };
    }
    const target = { ...saved, attachments: [...saved.attachments, result], dirty: true };
    if (!live()) return false;
    localSave(key, target);
    void saveDraft({ userId: uploadUser, botId: uploadBot, draft: target, setDraft, live, shown });
    return true;
  };
  const run = async (item: LocalUpload, controller: AbortController, epoch: number) => {
    if (controller.signal.aborted || epoch !== identityEpoch.current) return;
    patch(item.id, { status: "uploading", progress: 0, error: undefined });
    try {
      // Multipart, so the mapped route is posted through uploadFile.
      const result = await uploadFile<ApiResponse<"POST /bots/:id/uploads">>(
        routeUrl("POST /bots/:id/uploads", { id: item.botId }),
        item.file,
        {
          signal: controller.signal,
          onProgress: (sent) =>
            patch(item.id, sent >= 1 ? { progress: 1, status: "processing" } : { progress: sent }),
        },
      );
      if (controller.signal.aborted || epoch !== identityEpoch.current) return;
      const live = () => !controller.signal.aborted && epoch === identityEpoch.current;
      if (
        !(await attach(
          item.userId,
          item.botId,
          { ...result, size: result.size ?? item.file.size },
          live,
        ))
      )
        return;
      // The shrunk size is known without waiting for the chip's picture to load.
      if (item.dimensions)
        rememberImageSize(result.id, {
          naturalWidth: item.dimensions.width,
          naturalHeight: item.dimensions.height,
        });
      if (item.preview)
        setPreviews((current) => ({
          ...current,
          [result.id]: { url: item.preview!, botId: item.botId },
        }));
      setUploads((current) => current.filter((entry) => entry.id !== item.id));
    } catch (e) {
      if (controller.signal.aborted || epoch !== identityEpoch.current) return;
      patch(item.id, { status: "failed", error: (e as Error).message });
    } finally {
      controllers.current.delete(item.id);
    }
  };
  const preparing = useRef(Promise.resolve());
  // Shrinks a photo before it uploads, and returns the item as it should upload. Returns nothing when the upload was
  // canceled, or when the photo can't be used: its chip leaves and a refusal says why.
  const prepare = async (item: LocalUpload, controller: AbortController, epoch: number) => {
    if (controller.signal.aborted || epoch !== identityEpoch.current) return;
    patch(item.id, { status: "preparing" });
    const result = await optimizeImage(item.file);
    if (controller.signal.aborted || epoch !== identityEpoch.current) return;
    if ("error" in result) {
      controllers.current.delete(item.id);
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
      preview: URL.createObjectURL(result.file),
    };
    patch(item.id, {
      file: prepared.file,
      dimensions: prepared.dimensions,
      prepared: true,
      status: "queued",
      preview: prepared.preview,
    });
    return prepared;
  };
  const start = (item: LocalUpload) => {
    const controller = new AbortController();
    controllers.current.set(item.id, controller);
    const epoch = identityEpoch.current;
    // Photos shrink one at a time, so ten of them never sit decoded together, and the next shrinks while the last uploads.
    const shrunk =
      !item.prepared && needsPreparation(item.file)
        ? preparing.current.then(() => prepare(item, controller, epoch))
        : undefined;
    if (shrunk) preparing.current = shrunk.then(() => {});
    // One at a time keeps a batch in the order it was added. A retried file joins after those already uploaded.
    queue.current = queue.current.then(async () => {
      const next = shrunk ? await shrunk : item;
      if (next) await run(next, controller, epoch);
      else controllers.current.delete(item.id);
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
    const item = uploads.find((entry) => entry.id === id);
    if (!item || item.status !== "failed") return;
    patch(id, { status: "queued", progress: 0, error: undefined });
    start(item);
  };
  const cancelUpload = (id: string) => {
    controllers.current.get(id)?.abort();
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
  const clearUploads = () => {
    setRefusals([]);
    controllers.current.forEach((controller) => controller.abort());
    controllers.current.clear();
    setUploads((current) => {
      current.forEach((item) => item.preview && URL.revokeObjectURL(item.preview));
      return [];
    });
    setPreviews((current) => {
      Object.values(current).forEach((item) => URL.revokeObjectURL(item.url));
      return {};
    });
  };
  const latest = useRef({ uploads, previews });
  latest.current = { uploads, previews };
  useEffect(
    () => () => {
      controllers.current.forEach((controller) => controller.abort());
      latest.current.uploads.forEach((item) => item.preview && URL.revokeObjectURL(item.preview));
      Object.values(latest.current.previews).forEach((item) => URL.revokeObjectURL(item.url));
    },
    [],
  );
  // Release previews once their attachment leaves this assistant's draft, by removal or by sending.
  useEffect(() => {
    if (!draft.botId) return;
    const kept = new Set(draft.attachments.map((file) => file.id));
    const stale = Object.entries(previews).filter(
      ([id, item]) => item.botId === draft.botId && !kept.has(id),
    );
    if (!stale.length) return;
    stale.forEach(([, item]) => URL.revokeObjectURL(item.url));
    setPreviews((current) =>
      Object.fromEntries(
        Object.entries(current).filter(([id]) => !stale.some(([staleId]) => staleId === id)),
      ),
    );
  }, [draft, previews]);
  // A failed file still blocks sending, so a message never goes out quietly missing it.
  const uploading = uploads.some((item) => item.botId === botId);
  // One array per change, so the composer is not handed a new list every render.
  const shownUploads = useMemo(
    () => uploads.filter((item) => item.botId === botId),
    [uploads, botId],
  );
  const shownRefusals = useMemo(
    () =>
      refusals
        .filter((entry) => entry.botId === botId && entry.userId === userId)
        .map((entry) => entry.problem),
    [refusals, botId, userId],
  );
  return {
    draft,
    setDraft,
    draftReady,
    uploads: shownUploads,
    refusals: shownRefusals,
    dismissRefusals,
    previews,
    uploading,
    upload,
    retryUpload,
    cancelUpload,
    clearUploads,
  };
}
export function useDraftPersistence({
  draft,
  setDraft,
  draftReady,
  botId,
  userId,
  identityEpoch,
  offline,
  appUnavailable,
  pending,
}: {
  draft: Draft;
  setDraft: SetDraft;
  draftReady: boolean;
  botId: string;
  userId?: string;
  identityEpoch: Epoch;
  offline: boolean;
  appUnavailable: boolean;
  pending: Pending | null;
}) {
  // Assigned during render, so an effect cleanup sees where the person is going.
  const open = useRef({ botId, userId });
  open.current = { botId, userId };
  // Advanced after every save response, so the effect checks again whether the draft needs one.
  const [settled, setSettled] = useState(0);
  useEffect(() => {
    if (!userId || !botId || !draftReady || draft.botId !== botId || draft.userId !== userId)
      return;
    const user = userId;
    localSave(draftKey(user, botId), draft);
    if (
      !draft.dirty ||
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
        shown: () => open.current.botId === botId && open.current.userId === user,
        settle: () => setSettled((count) => count + 1),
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
      if (open.current.botId !== botId || open.current.userId !== user) save(true);
    };
  }, [
    draft,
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
