import {
  memo,
  useCallback,
  useEffect,
  useId,
  useInsertionEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import type { ActivityState, Bootstrap, Bot, Message, SubmissionReceipt } from "../shared/types";
import type { QueuedMessage } from "../shared/queue";
import type { VoiceState } from "../shared/voice";
import { Icon } from "../components/Icon";
import { Button } from "../components/ui/button";
import { Dialog } from "../components/ui/dialog";
import { resolveDraft } from "./draft-merge";
import { VoiceControls } from "../components/VoiceControls";
import { useDictationSession, useVoiceSlot, type Dictation } from "../components/dictation";
import { QueuePanel } from "../components/QueuePanel";
import { TalkPanel } from "../components/TalkPanel";
import { useTalk } from "./use-talk";
import { useSavedMessages } from "./use-saved-messages";
import { useStableCallback } from "./use-stable-callback";
import { request } from "../client-api";
import { MAX_MESSAGE_TEXT } from "../shared/api";
import { botCapability } from "./harness";
import { MAX_ATTACHMENTS, namePastedFile, pastedFiles, UPLOAD_ACCEPT } from "../shared/uploads";
import { HEIC_ACCEPT, prepareAttachment } from "../image-upload";
import { AttachmentTray, DropOverlay } from "./AttachmentTray";
import {
  localRead,
  localRemove,
  localSave,
  pendingDraftAdditionKey,
  type Draft,
  type LocalUpload,
  type Pending,
} from "./storage";
import { sendingDraft } from "./sent-echo";
import {
  fixedDraft,
  isDraftSource,
  sameFacts,
  useDraftSelector,
  type DraftSource,
} from "./use-draft";
import { StatusDock, type DockItem } from "./StatusDock";
import { ownPrompts, recallStep, type Recall } from "./prompt-recall";
import { largePasteFile } from "./large-paste";
import { formatBytes } from "../shared/uploads";
import { imeKey } from "./ime";
import { sendsOnKey, useEnterSends } from "./enter-key";
import {
  CHECKING_CONNECTION,
  NOT_SENT_CHECKING,
  WAITING_FOR_CONNECTION,
  WAITING_WITH_DRAFT,
} from "./use-conversation";

const REVIEWED = "I've reviewed the task's last actions.";
const NOT_SENT_REVIEW = `Not sent. Check "${REVIEWED}" above, then send.`;

/**
 * Stops the open assistant's current response. The composer's Stop button and Cmd+. share it. Each names the run the
 * person was shown, so the server stops that run and refuses when it is no longer the one running.
 */
export function useStopResponse(botId: string, report: (message: string) => void) {
  const pending = useRef(new Set<string>());
  const [stoppingBots, setStoppingBots] = useState<ReadonlySet<string>>(() => new Set());
  const stopping = stoppingBots.has(botId);
  // A late answer belongs to the assistant it stopped, so it is dropped once another one is open.
  const shown = useRef<string | null>(botId);
  useEffect(() => {
    shown.current = botId;
    return () => {
      shown.current = null;
    };
  }, [botId]);
  const stop = useCallback(
    (runId?: string) => {
      const target = botId;
      if (pending.current.has(target)) return;
      pending.current.add(target);
      setStoppingBots(new Set(pending.current));
      void request("POST /bots/:id/stop", { params: { id: target }, body: runId ? { runId } : {} })
        .catch((error) => {
          if (shown.current === target)
            report(error instanceof Error ? error.message : "Could not stop the assistant.");
        })
        .finally(() => {
          pending.current.delete(target);
          setStoppingBots(new Set(pending.current));
        });
    },
    [botId, report],
  );
  return { stopping, stop };
}

/**
 * This person's earlier messages for recall, newest first. The same array comes back while the
 * messages are unchanged, so a streaming reply does not hand the composer a new list on every update.
 */
export function useOwnPrompts(
  messages: readonly Message[] | undefined,
  userId: string | undefined,
  options?: { ownRows?: ReadonlySet<string>; privateAssistant?: boolean },
) {
  const ownRows = options?.ownRows;
  const privateAssistant = options?.privateAssistant;
  const saved = useSavedMessages(messages as Message[] | undefined);
  return useMemo(
    () =>
      ownPrompts(saved, userId ?? "", {
        ...(ownRows !== undefined ? { ownRows } : {}),
        ...(privateAssistant !== undefined ? { privateAssistant } : {}),
      }),
    [saved, userId, ownRows, privateAssistant],
  );
}

const cssSizesField = () =>
  typeof CSS !== "undefined" &&
  typeof CSS.supports === "function" &&
  CSS.supports("field-sizing", "content");

let measureCtx: OffscreenCanvasRenderingContext2D | null | undefined;
function oneLineWidth(text: string, input: HTMLTextAreaElement): number | null {
  measureCtx ??=
    typeof OffscreenCanvas === "undefined" ? null : new OffscreenCanvas(1, 1).getContext("2d");
  if (!measureCtx) return null;
  const style = getComputedStyle(input);
  measureCtx.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  measureCtx.letterSpacing = style.letterSpacing === "normal" ? "0px" : style.letterSpacing;
  return measureCtx.measureText(text).width;
}

export function inlineSlotWidth(form: HTMLFormElement): number {
  const lead = form.querySelector<HTMLElement>(".composer-tools");
  const voice = form.querySelector<HTMLElement>(".voice-actions");
  const actions = form.querySelector<HTMLElement>(".composer-send-actions");
  const sendWidth =
    actions?.offsetWidth ||
    (actions
      ? actions.children.length * 44 + Math.max(0, actions.children.length - 1) * 4
      : (form.querySelector<HTMLElement>(".send-button")?.offsetWidth ?? 44));
  return (
    form.clientWidth - 8 - (lead?.offsetWidth ?? 0) - (voice?.offsetWidth ?? 0) - sendWidth - 12
  );
}

// Fits on mount too, so a restored multi-line draft is sized when returning from another view.
function useComposerInput(
  text: string,
  botId: string,
  voiceState: VoiceState,
  showSecondaryStop: boolean,
) {
  const composerInput = useRef<HTMLTextAreaElement>(null);
  // Where CSS grows the field with its text, leave height to CSS so grid sizing and max-height stay exact.
  const [cssSized] = useState(cssSizesField);
  const fitComposer = useCallback(() => {
    const input = composerInput.current;
    if (!input) return;
    const form = input.closest<HTMLFormElement>("form");
    if (form) {
      const value = input.value;
      const available = inlineSlotWidth(form);
      let stacked = false;
      if (form.clientWidth > 0 && available < 120) {
        stacked = true;
      } else if (value) {
        if (value.includes("\n") || value.length > 200) {
          stacked = true;
        } else {
          const width = form.clientWidth > 0 ? oneLineWidth(value, input) : null;
          stacked = width !== null ? width > available - 8 : input.scrollHeight > 44;
        }
      }
      const layout = stacked ? "stacked" : "inline";
      if (form.dataset.layout !== layout) form.dataset.layout = layout;
    }
    if (cssSized) {
      if (input.style.height) input.style.height = "";
      return;
    }
    input.style.height = input.value ? "auto" : "";
    if (input.value) input.style.height = `${input.scrollHeight}px`;
  }, [cssSized]);
  useLayoutEffect(fitComposer, [text, botId, voiceState, showSecondaryStop, fitComposer]);
  const ref = useCallback(
    (input: HTMLTextAreaElement | null) => {
      composerInput.current = input;
      if (!input || typeof ResizeObserver === "undefined") return;
      const form = input.closest("form");
      if (!form) return;
      const observer = new ResizeObserver(fitComposer);
      observer.observe(form);
      for (const controls of form.querySelectorAll(
        ".composer-tools, .voice-actions, .composer-send-actions",
      ))
        observer.observe(controls);
      return () => {
        observer.disconnect();
        composerInput.current = null;
      };
    },
    [fitComposer],
  );
  return ref;
}
// On a phone the transcript runs under the message box, which floats over it (see "floats over the
// transcript" in styles.css). The panel carries the area's height, so the transcript can end just above it.
function useComposerOverlap(footer: React.RefObject<HTMLElement | null>) {
  useLayoutEffect(() => {
    const area = footer.current,
      panel = area?.closest<HTMLElement>(".conversation-panel");
    if (!area || !panel) return;
    const measure = () =>
      panel.style.setProperty("--composer-overlap", `${area.getBoundingClientRect().height}px`);
    measure();
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(measure);
      observer.observe(area);
    }
    return () => {
      observer?.disconnect();
      panel.style.removeProperty("--composer-overlap");
    };
  }, [footer]);
}
// The whole conversation accepts dropped files. Drops elsewhere are refused so the browser never navigates away to the file.
function useFileDrop(footer: React.RefObject<HTMLElement | null>, onDrop: (files: File[]) => void) {
  const [panel, setPanel] = useState<HTMLElement | null>(null);
  const [over, setOver] = useState(false);
  const dropped = useRef(onDrop);
  useInsertionEffect(() => {
    dropped.current = onDrop;
  });
  useEffect(() => {
    const target = footer.current?.closest<HTMLElement>(".conversation-panel") ?? null;
    if (!target) return;
    let depth = 0;
    const carriesFiles = (event: DragEvent) => !!event.dataTransfer?.types.includes("Files");
    const enter = (event: DragEvent) => {
      if (!carriesFiles(event)) return;
      depth++;
      setPanel(target);
      setOver(true);
    };
    const leave = (event: DragEvent) => {
      if (carriesFiles(event) && --depth <= 0) {
        depth = 0;
        setOver(false);
      }
    };
    const overPanel = (event: DragEvent) => {
      if (!carriesFiles(event)) return;
      event.preventDefault();
      event.dataTransfer!.dropEffect = "copy";
    };
    const drop = (event: DragEvent) => {
      if (!carriesFiles(event)) return;
      event.preventDefault();
      depth = 0;
      setOver(false);
      dropped.current(Array.from(event.dataTransfer!.files));
    };
    const refuse = (event: DragEvent) => {
      if (!carriesFiles(event) || target.contains(event.target as Node)) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "none";
    };
    const reset = () => {
      depth = 0;
      setOver(false);
    };
    target.addEventListener("dragenter", enter);
    target.addEventListener("dragleave", leave);
    target.addEventListener("dragover", overPanel);
    target.addEventListener("drop", drop);
    window.addEventListener("dragover", refuse);
    window.addEventListener("drop", refuse);
    window.addEventListener("dragend", reset);
    return () => {
      target.removeEventListener("dragenter", enter);
      target.removeEventListener("dragleave", leave);
      target.removeEventListener("dragover", overPanel);
      target.removeEventListener("drop", drop);
      window.removeEventListener("dragover", refuse);
      window.removeEventListener("drop", refuse);
      window.removeEventListener("dragend", reset);
    };
  }, [footer]);
  return { panel, over };
}
// Memoized with stable callbacks from App, so a streaming reply, which changes the conversation up to ten times a second, does not re-render it.
const EMPTY_DOCK: DockItem[] = [];

export const Composer = memo(function Composer({
  boot,
  selected,
  botId,
  prompts,
  state,
  active,
  connectionLost,
  connectionShown,
  draft: draftInput,
  setDraft,
  draftReady,
  uploads,
  refusals,
  dismissRefusals,
  previews,
  uploading,
  upload,
  retryUpload,
  cancelUpload,
  pending,
  receipt,
  sending,
  send,
  retry,
  discard,
  reviewed,
  setReviewed,
  dock = EMPTY_DOCK,
  stopping,
  onStop,
  waiting,
  dictation,
  talkHost,
}: {
  boot: Bootstrap;
  selected: Bot;
  botId: string;
  /** This person's earlier messages in the chat, newest first, for Up and Down recall. */
  prompts: readonly string[];
  state: ActivityState;
  active: boolean;
  /** The placeholder while the assistant waits on a request this person could answer by message. */
  waiting?: string;
  /** A read just failed, or the connection is down: Send, Stop and Talk are refused. */
  connectionLost: boolean;
  /** The chat shows it is disconnected, and the dock's connection notice explains it. */
  connectionShown: boolean;
  /**
   * The open draft. App passes its source, so a keystroke renders only the message box; a caller that
   * renders again for each change may pass the draft itself.
   */
  draft: DraftSource | Draft;
  setDraft: (update: (current: Draft) => Draft) => void;
  draftReady: boolean;
  uploads: LocalUpload[];
  previews: Record<string, { url: string }>;
  uploading: boolean;
  /** Why photos that looked attachable could not be shrunk or converted, once their chips are gone. They belong to this assistant's draft, so they show again when the person returns to it. */
  refusals: string[];
  dismissRefusals: () => void;
  upload: (files: File[], botId: string) => void;
  retryUpload: (id: string) => void;
  cancelUpload: (id: string) => void;
  pending: Pending | null;
  receipt: SubmissionReceipt | null;
  sending: boolean;
  send: () => Promise<void>;
  retry: () => void;
  /** Gives up on an unconfirmed send and puts its text back in the draft. */
  discard: () => void;
  reviewed: boolean;
  setReviewed: (value: boolean) => void;
  /** Notices from the rest of the app for the dock above the composer: connection, decisions, update. */
  dock?: DockItem[];
  stopping: boolean;
  onStop: () => void;
  /** The app's dictation, which keeps recording for this chat after the person opens another. */
  dictation?: Dictation;
  talkHost?: HTMLElement | null;
}) {
  const [voiceState, setVoiceState] = useState<VoiceState>("idle");
  const talk = useTalk(botId, selected.name);
  const talking = talk.status !== "idle";
  // An older server reports no liveVoice; its absence hides Talk entirely.
  const liveVoice = botCapability(boot, selected, "liveVoice") as
    | Bootstrap["capabilities"]["liveVoice"]
    | undefined;
  const chatCap = botCapability(boot, selected, "chat");
  const uploadsCap = botCapability(boot, selected, "uploads");
  const generatedFilesCap = botCapability(boot, selected, "generatedFiles");
  const steeringCap = botCapability(boot, selected, "steering");
  const queueCap = botCapability(boot, selected, "queueManagement");
  const stopCap = botCapability(boot, selected, "stop");
  const idempotencyCap = botCapability(boot, selected, "idempotency");
  const canSendWhileActive = steeringCap.supported || queueCap.supported;
  const queueOnlyActive = active && !steeringCap.supported && queueCap.supported;
  const draftSource = useMemo(
    () => (isDraftSource(draftInput) ? draftInput : fixedDraft(draftInput)),
    [draftInput],
  );
  const readDraft = draftSource.get;
  // Facts the footer needs, which change at discrete moments such as empty to non-empty, never per keystroke.
  const facts = useDraftSelector(
    draftSource,
    (draft) => ({
      botId: draft.botId,
      userId: draft.userId,
      hasContent: Boolean(draft.text.trim() || draft.attachments.length),
      textTooLong: draft.text.length > MAX_MESSAGE_TEXT,
      conflict: draft.otherDraft,
      awaitingRemote: draft.awaitingRemote,
      attachments: draft.attachments,
      // The transcript shows a message on its way, so the composer reads empty until the server answers.
      // The draft itself keeps the message until then, and is read-only so it stays the sent copy.
      handedOff: sendingDraft(draft, pending, sending),
    }),
    sameFacts,
  );
  const { textTooLong, hasContent, handedOff } = facts;
  const draftShown = facts.botId === botId;
  // Keep Stop available whenever a turn is active (even with a non-empty draft), alongside Send when content is present.
  const stopOnly = active && !sending && !hasContent;
  const showStopAlongsideSend = active && !sending && hasContent;
  const shownAttachments = draftShown && !handedOff ? facts.attachments : NO_FILES;
  const fileInput = useRef<HTMLInputElement>(null);
  const slots = MAX_ATTACHMENTS - facts.attachments.length - uploads.length;
  const attachUnavailable = !uploadsCap.supported
    ? uploadsCap.reason || "Uploads are unavailable right now."
    : !draftReady || !draftShown
      ? "Your draft is still loading."
      : sending
        ? "Wait a moment for your message to send."
        : slots <= 0
          ? `A message can carry up to ${MAX_ATTACHMENTS} attachments.`
          : undefined;
  const submitting = sending || pending !== null;
  // A press on Send or Stop leaves focus in the message box, so a phone keeps its keyboard up
  // between messages. Focus moves as the default of mousedown, which a touch also fires; a click,
  // a key, a screen reader and voice control still activate the button.
  const keepFocus = (event: React.MouseEvent) => event.preventDefault();
  // On a touch screen with no mouse or trackpad, Return starts a new line. Ctrl+Enter and Cmd+Enter
  // send everywhere. See enter-key.ts.
  const enterSends = useEnterSends();
  const [attachNotice, setAttachNotice] = useState<string[]>([]);
  const addFiles = (files: File[]): number => {
    if (!files.length) return 0;
    if (attachUnavailable) {
      setAttachNotice([attachUnavailable]);
      return 0;
    }
    const problems: string[] = [];
    const accepted: File[] = [];
    for (const file of files) {
      const prepared = prepareAttachment(file);
      if ("error" in prepared) problems.push(prepared.error);
      else accepted.push(prepared.file);
    }
    if (accepted.length > slots)
      problems.push(
        `A message can carry up to ${MAX_ATTACHMENTS} attachments, so ${accepted.length - slots} of these ${accepted.length - slots === 1 ? "wasn't" : "weren't"} added.`,
      );
    setAttachNotice(problems);
    dismissRefusals();
    const toUpload = accepted.slice(0, slots);
    if (toUpload.length) upload(toUpload, botId);
    return toUpload.length;
  };
  const attachProblems = [
    ...attachNotice,
    ...refusals.filter((problem) => !attachNotice.includes(problem)),
  ];
  const footer = useRef<HTMLElement>(null);
  const drop = useFileDrop(footer, addFiles);
  useComposerOverlap(footer);
  // The status line under the message box: a long paste that became a file, or a send refused while
  // the connection is checked. It is a polite live region that is always present, so a screen reader
  // hears each new line once.
  const [status, setStatus] = useState("");
  const statusRef = useRef(status);
  useInsertionEffect(() => {
    statusRef.current = status;
  });
  const shownStatus = connectionShown && status === NOT_SENT_CHECKING ? "" : status;
  useEffect(() => {
    if (!shownStatus) return;
    const timer = setTimeout(() => setStatus(""), 8000);
    return () => clearTimeout(timer);
  }, [shownStatus]);
  // Why Send and Stop are refused for the connection: their tooltip and, beside their label, their
  // accessible description. During the grace period nothing else says it.
  const connectionReason = connectionLost
    ? connectionShown
      ? WAITING_FOR_CONNECTION
      : CHECKING_CONNECTION
    : undefined;
  // Send has something to reassure about only when the message box holds words or files.
  const sendReason = facts.conflict
    ? "Choose a draft before sending."
    : connectionShown && connectionLost && hasContent
      ? WAITING_WITH_DRAFT
      : connectionReason;
  // A send refused during the grace period says so where the person is looking. Once the chat shows it
  // is disconnected, the dock's connection notice explains, so the line steps aside for it.
  const refusedForConnection = () => {
    if (connectionLost && !connectionShown) setStatus(NOT_SENT_CHECKING);
  };
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const showingConfirmDiscard = confirmDiscard && Boolean(pending) && !sending;
  const notices: DockItem[] = [...dock];
  // A normal send only spins the send button. This appears once the request ended without a receipt.
  if (pending && !sending)
    notices.push({
      id: "send-uncertain",
      kind: "send",
      node: (
        <div className="notice" role="status">
          {showingConfirmDiscard ? (
            <span>
              The message may still arrive. Its text goes back into the draft, so sending it again
              could deliver it twice.
            </span>
          ) : (
            <span>Checking whether your last message arrived…</span>
          )}
          <span className="notice-actions flex flex-wrap justify-end gap-1.5">
            {showingConfirmDiscard ? (
              <>
                <button
                  type="button"
                  className="danger"
                  onClick={() => {
                    setConfirmDiscard(false);
                    discard();
                  }}
                >
                  Discard and keep my text in the draft
                </button>
                <button type="button" onClick={() => setConfirmDiscard(false)}>
                  Cancel
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  disabled={sending || connectionLost || !idempotencyCap.supported}
                  title={connectionReason || idempotencyCap.reason}
                  onClick={retry}
                >
                  Retry this saved message
                </button>
                <button type="button" onClick={() => setConfirmDiscard(true)}>
                  Discard
                </button>
              </>
            )}
          </span>
        </div>
      ),
    });
  if (receipt?.status === "rejected")
    notices.push({
      id: "send-rejected",
      kind: "send",
      node: (
        <div className="notice attention" role="alert">
          {receipt.message || "WildBots did not accept this message. Your draft is saved."}
        </div>
      ),
    });
  // A typed stop phrase ended voice chat. Nothing was saved, so the sent message leaves the chat and this says why.
  if (receipt?.status === "accepted" && receipt.turn === "none")
    notices.push({
      id: "send-not-admitted",
      kind: "send",
      node: (
        <div className="notice" role="status">
          {receipt.message || "Voice chat ended. Nothing was sent to the assistant."}
        </div>
      ),
    });
  if (receipt?.status === "interrupted")
    notices.push({
      id: "send-interrupted",
      kind: "send",
      node: (
        <div className="notice attention">
          This submission was interrupted. Review its last actions before trying again.
        </div>
      ),
    });
  if (state === "interrupted")
    notices.push({
      id: "interrupted",
      kind: "interrupted",
      node: (
        <label className="interruption-review flex flex-row items-start text-xs leading-[1.4] text-muted-text">
          <input
            type="checkbox"
            checked={reviewed}
            onChange={(event) => setReviewed(event.target.checked)}
          />{" "}
          {REVIEWED}
        </label>
      ),
    });
  const ownerId = boot.user?.id ?? facts.userId ?? "";
  // Per-bot durable handoff slot for cancelled queue items ("Move to draft"), backed by both an
  // in-memory ref and localStorage so a cancel that resolves after switching bots, starting a send,
  // or unmounting never drops the user's message.
  const pendingRestoresRef = useRef(new Map<string, QueuedMessage[]>());
  const stagePendingRestore = useCallback(
    (targetBotId: string, item: QueuedMessage) => {
      const existing = pendingRestoresRef.current.get(targetBotId) ?? [];
      const next = existing.some((entry) => entry.id === item.id) ? existing : [...existing, item];
      pendingRestoresRef.current.set(targetBotId, next);
      if (ownerId) {
        const key = pendingDraftAdditionKey(ownerId, targetBotId);
        const persisted = localRead<QueuedMessage[]>(key) ?? [];
        const merged = [...persisted];
        for (const entry of next) {
          if (!merged.some((kept) => kept.id === entry.id)) merged.push(entry);
        }
        localSave(key, merged);
      }
    },
    [ownerId],
  );
  const composerMounted = useRef(false);
  useLayoutEffect(() => {
    composerMounted.current = true;
    return () => {
      composerMounted.current = false;
    };
  }, []);
  const [heldMove, setHeldMove] = useState<{ botId: string; reason: string } | null>(null);
  const moveProblem = (item: QueuedMessage, existing = readDraft().attachments) => {
    const ids = new Set([...existing, ...(item.attachments ?? [])].map((file) => file.id));
    const needed = ids.size + uploads.length - MAX_ATTACHMENTS;
    return needed > 0
      ? `Free ${needed} attachment slot${needed === 1 ? "" : "s"} to move this message.`
      : "";
  };
  const applyRestoredItems = useStableCallback((focusField: boolean) => {
    if (!draftReady || readDraft().botId !== botId || sending || handedOff) return;
    const key = ownerId && pendingDraftAdditionKey(ownerId, botId);
    const waiting = key ? (localRead<QueuedMessage[]>(key) ?? []) : [];
    for (const item of pendingRestoresRef.current.get(botId) ?? []) {
      if (!waiting.some((entry) => entry.id === item.id)) waiting.push(item);
    }
    // A new upload can reserve a slot while DELETE is in flight. Keep the entire
    // message durable until it fits, preserving the order of subsequent moves.
    const attachments = [...readDraft().attachments];
    const seen = new Set(attachments.map((file) => file.id));
    let count = 0;
    for (const item of waiting) {
      if (moveProblem(item, attachments)) break;
      for (const file of item.attachments ?? []) {
        if (!seen.has(file.id)) {
          seen.add(file.id);
          attachments.push(file);
        }
      }
      count++;
    }
    const remaining = waiting.slice(count);
    const firstRemaining = remaining[0];
    setHeldMove(
      firstRemaining ? { botId, reason: moveProblem(firstRemaining, attachments) } : null,
    );
    if (!count) return;
    const ready = waiting.slice(0, count);
    setDraft((previous) => {
      let text = previous.text;
      for (const item of ready) {
        if (item.text.trim()) text = text.trim() ? `${text.trimEnd()}\n\n${item.text}` : item.text;
      }
      return { ...previous, dirty: true, text, attachments };
    });
    if (remaining.length) {
      pendingRestoresRef.current.set(botId, remaining);
      if (key) localSave(key, remaining);
    } else {
      pendingRestoresRef.current.delete(botId);
      if (key) localRemove(key);
    }
    if (focusField) requestAnimationFrame(() => document.getElementById("message")?.focus());
  });
  const restoreToDraft = useStableCallback((item: QueuedMessage, targetBotId: string = botId) => {
    stagePendingRestore(targetBotId, item);
    if (composerMounted.current && targetBotId === botId) applyRestoredItems(true);
  });
  useEffect(() => {
    applyRestoredItems(false);
  }, [
    botId,
    ownerId,
    draftReady,
    draftShown,
    sending,
    handedOff,
    facts.attachments,
    uploads.length,
    applyRestoredItems,
  ]);
  // A send ends the notice that dictation added to the draft, as an edit does.
  useEffect(() => {
    if (sending) dictation?.clearNotice(botId);
  }, [sending, dictation, botId]);
  const dictating = useDictationSession(dictation);
  const voice = useVoiceSlot(dictation, botId);
  const voicePending = dictation
    ? voice.state !== "idle" || !!voice.recording
    : voiceState !== "idle";
  const livePanel = <TalkPanel talk={talk} name={selected.name} />;
  const canSendState =
    draftReady &&
    !facts.awaitingRemote &&
    !voicePending &&
    pending === null &&
    !sending &&
    !uploading &&
    !connectionLost &&
    chatCap.supported &&
    !(active && !canSendWhileActive) &&
    !(state === "interrupted" && !reviewed);
  const canSendNow = () => {
    const draft = readDraft();
    return (
      canSendState &&
      draft.text.length <= MAX_MESSAGE_TEXT &&
      !draft.otherDraft &&
      Boolean(draft.text.trim() || draft.attachments.length)
    );
  };
  const submitDraft = () => {
    if (canSendNow()) {
      void send();
      return;
    }
    const draft = readDraft();
    if (!draft.text.trim() && !draft.attachments.length) return;
    if (state === "interrupted" && !reviewed) setStatus(NOT_SENT_REVIEW);
    else refusedForConnection();
  };
  const sendDisabled = !canSendState || textTooLong || !!facts.conflict || !hasContent;
  // What the message box asks of the footer. Stable, so typing never renders the footer through them.
  const fieldSend = useStableCallback(submitDraft);
  const fieldEdited = useStableCallback(() => {
    if (statusRef.current) setStatus("");
    dictation?.clearNotice(botId);
  });
  const fieldPaste = useStableCallback((event: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const files = event.clipboardData ? pastedFiles(event.clipboardData) : [];
    if (files.length) {
      event.preventDefault();
      const at = new Date();
      addFiles(files.map((file, index) => namePastedFile(file, at, index)));
      return;
    }
    // A very long paste travels as a text file; when files cannot attach now, it inserts as before.
    const existingNames = [
      ...shownAttachments.map((file) => file.name),
      ...uploads.map((item) => item.file.name),
    ];
    const pasted = largePasteFile(event.clipboardData?.getData("text/plain") ?? "", existingNames);
    if (!pasted || attachUnavailable) return;
    event.preventDefault();
    if (addFiles([pasted]) > 0) {
      setStatus(
        `Your paste was long, so it is attached as ${pasted.name} (${formatBytes(pasted.size)}).`,
      );
    }
  });
  return (
    <footer className="composer-area" ref={footer} data-focus-next="#message">
      {drop.over &&
        drop.panel &&
        createPortal(
          <DropOverlay
            botName={selected.name}
            {...(attachUnavailable !== undefined ? { unavailable: attachUnavailable } : {})}
          />,
          drop.panel,
        )}
      <StatusDock items={notices} />
      {talkHost && talking
        ? createPortal(
            <div>
              <strong>Live Talk with {selected.name}</strong>
              {livePanel}
            </div>,
            talkHost,
          )
        : livePanel}
      {heldMove?.botId === botId && (
        <p role="status" className="mx-3 text-sm text-attention">
          Message kept for this draft. {heldMove.reason}
        </p>
      )}
      <QueuePanel
        boot={boot}
        bot={selected}
        active={active}
        disabled={connectionLost}
        onMoveToDraft={restoreToDraft}
        moveProblem={moveProblem}
        canMoveToDraft={!handedOff && !sending && draftReady && draftShown}
      />
      <form
        className="composer"
        onSubmit={(event) => {
          event.preventDefault();
          submitDraft();
        }}
      >
        <div className="composer-extras min-h-0 min-w-0 self-stretch overflow-y-auto overscroll-contain [grid-area:extras] has-[>:not(:empty)]:px-2 has-[>:not(:empty)]:py-1">
          {draftShown && facts.awaitingRemote && (
            <div className="notice" role="status">
              Draft on this device. We'll check for another copy before you can send.
            </div>
          )}
          {draftShown && facts.conflict && !handedOff && (
            <DraftChoice
              key={JSON.stringify([facts.userId, botId, facts.conflict.revision])}
              source={draftSource}
              setDraft={setDraft}
              disabled={submitting || uploading}
            />
          )}
          {!!attachProblems.length && (
            <div
              className="attachment-notice m-0 mb-3 flex items-start gap-2 rounded-[10px] bg-[color-mix(in_srgb,var(--danger)_9%,var(--raised))] py-[9px] pr-1.5 pl-3 text-xs leading-[1.45] text-danger [&>.icon]:mt-0.5 [&>.icon]:shrink-0 [&>div]:min-w-0 [&>div]:flex-1 [&>div]:[overflow-wrap:anywhere] [&_p]:m-0 [&_p+p]:mt-1 [&_.icon-button]:h-7 [&_.icon-button]:w-7 [&_.icon-button]:shrink-0 [&_.icon-button]:border-0 [&_.icon-button]:p-1 [&_.icon-button]:text-inherit [&_.icon-button:hover:enabled]:text-ink"
              role="alert"
            >
              <Icon name="alert" size={15} />
              <div>
                {attachProblems.map((problem) => (
                  <p key={problem}>{problem}</p>
                ))}
              </div>
              <button
                type="button"
                className="icon-button"
                aria-label="Dismiss"
                onClick={() => {
                  setAttachNotice([]);
                  dismissRefusals();
                }}
              >
                <Icon name="close" size={14} />
              </button>
            </div>
          )}
          <ComposerStatus draftSource={draftSource} status={shownStatus} />
          <AttachmentTray
            attachments={shownAttachments}
            uploads={uploads}
            previews={previews}
            canOpen={generatedFilesCap.supported}
            onRemove={(id) =>
              setDraft((previous) => ({
                ...previous,
                dirty: true,
                attachments: previous.attachments.filter((file) => file.id !== id),
              }))
            }
            onCancel={cancelUpload}
            onRetry={retryUpload}
          />
        </div>
        <div className="composer-tools flex items-center gap-1 justify-self-start [grid-area:lead] [&_.tool-label]:hidden">
          {/* A real button opens a hidden picker. An invisible file input overlay
              won iOS touch adjustment for taps meant for the model button beside it. */}
          <button
            type="button"
            className="composer-tool flex min-h-[44px] min-w-[44px] items-center gap-1.5 border-0 p-2 text-xs text-muted-text hover:enabled:bg-accent-soft hover:enabled:text-ink aria-expanded:bg-accent-soft aria-expanded:text-ink phone:justify-center"
            aria-label="Attach images, PDFs, or text"
            title={
              attachUnavailable ||
              "Attach images, PDFs, or text. You can also paste or drop them here."
            }
            disabled={!!attachUnavailable}
            onClick={() => fileInput.current?.click()}
          >
            <Icon name="attach" size={18} />
          </button>
          <input
            ref={fileInput}
            hidden
            type="file"
            accept={`${UPLOAD_ACCEPT},${HEIC_ACCEPT}`}
            multiple
            disabled={!!attachUnavailable}
            onChange={(event) => {
              addFiles(Array.from(event.target.files ?? []));
              event.target.value = "";
            }}
          />
        </div>
        <label className="sr-only" htmlFor="message">
          Message {selected.name}
        </label>
        <ComposerField
          draftSource={draftSource}
          setDraft={setDraft}
          botId={botId}
          prompts={prompts}
          placeholder={
            handedOff
              ? "Sending…"
              : (waiting ??
                (queueOnlyActive ? "Queue for next turn…" : active ? "Guide…" : "Message…"))
          }
          {...(shownStatus || textTooLong ? { describedBy: "composer-paste-status" } : {})}
          handedOff={handedOff}
          submitting={submitting}
          disabled={!draftReady || !draftShown}
          enterSends={enterSends}
          voiceState={voiceState}
          showSecondaryStop={showStopAlongsideSend}
          onEdited={fieldEdited}
          onPaste={fieldPaste}
          onSendKey={fieldSend}
        />

        <VoiceControls
          {...(selected.avatar !== undefined ? { avatar: selected.avatar } : {})}
          name={selected.name}
          key={`${boot.user.id}:${botId}`}
          botId={botId}
          disabled={!draftReady || !draftShown || pending !== null || sending || talking}
          connectionLost={connectionLost}
          {...(dictation !== undefined ? { dictation } : {})}
          {...(liveVoice
            ? {
                extra: (
                  <button
                    type="button"
                    className="talk-start aria-pressed:!text-brand"
                    aria-label={`Talk live with ${selected.name}`}
                    aria-pressed={talking}
                    disabled={(connectionLost && !talking) || voiceState !== "idle" || !!dictating}
                    title={
                      talking
                        ? "End the live conversation"
                        : liveVoice.supported
                          ? `Talk with ${selected.name} out loud. It hears you and answers as you go.`
                          : liveVoice.reason
                    }
                    onClick={() =>
                      talking
                        ? talk.end()
                        : liveVoice.supported
                          ? talk.start()
                          : talk.explain(
                              liveVoice.reason ?? "Live talk is unavailable on this server.",
                            )
                    }
                  >
                    <Icon name="talk" size={18} />
                    <span className="tool-label">Talk</span>
                  </button>
                ),
              }
            : {})}
          onStateChange={setVoiceState}
          onTranscript={(text) => setDraft((previous) => withTranscript(previous, text))}
        />
        <div className="composer-send-actions flex shrink-0 items-center gap-1 justify-self-end [grid-area:send]">
          {showStopAlongsideSend && (
            <button
              type="button"
              className="secondary-stop grid h-[44px] w-[44px] shrink-0 place-items-center rounded-full border border-[color-mix(in_srgb,var(--danger)_38%,var(--line))] bg-[color-mix(in_srgb,var(--danger)_12%,var(--raised))] p-0 text-danger hover:enabled:bg-[color-mix(in_srgb,var(--danger)_20%,var(--raised))] disabled:border-line disabled:bg-line disabled:text-muted-text disabled:opacity-100"
              aria-label="Stop response"
              onMouseDown={keepFocus}
              disabled={stopping || connectionLost || !stopCap.supported}
              title={stopCap.reason || connectionReason || "Stop response"}
              onClick={onStop}
            >
              <Icon
                name={stopping ? "spinner" : "stop"}
                className={stopping ? "spin" : undefined}
                size={19}
              />
            </button>
          )}
          {/* Keyed apart, or a focused Send becomes Stop and a second Enter ends the reply. */}
          {stopOnly ? (
            <button
              key="stop"
              type="button"
              className="send-button grid h-[44px] w-[44px] shrink-0 place-items-center rounded-full border-0 bg-brand p-0 text-surface hover:enabled:bg-brand hover:enabled:brightness-110 disabled:bg-line disabled:text-muted-text disabled:opacity-100"
              aria-label="Stop response"
              onMouseDown={keepFocus}
              disabled={stopping || connectionLost || !stopCap.supported}
              title={stopCap.reason || connectionReason || "Stop response"}
              onClick={onStop}
            >
              <Icon
                name={stopping ? "spinner" : "stop"}
                className={stopping ? "spin" : undefined}
                size={19}
              />
            </button>
          ) : (
            <button
              key="send"
              data-focus-next="#message"
              className="send-button grid h-[44px] w-[44px] shrink-0 place-items-center rounded-full border-0 bg-brand p-0 text-surface hover:enabled:bg-brand hover:enabled:brightness-110 disabled:bg-line disabled:text-muted-text disabled:opacity-100"
              aria-label={
                queueOnlyActive ? "Queue message" : active ? "Send guidance" : "Send message"
              }
              onMouseDown={keepFocus}
              aria-busy={submitting}
              title={
                voicePending
                  ? "Finish or discard dictation before sending."
                  : textTooLong
                    ? `Message exceeds ${MAX_MESSAGE_TEXT.toLocaleString("en-US")} characters.`
                    : sendReason
              }
              disabled={sendDisabled}
            >
              <Icon
                name={submitting ? "spinner" : "send"}
                className={submitting ? "spin" : undefined}
                size={19}
              />
            </button>
          )}
        </div>
      </form>
    </footer>
  );
});

const NO_FILES: Draft["attachments"] = [];

function DraftChoice({
  source,
  setDraft,
  disabled,
}: {
  source: DraftSource;
  setDraft: (update: (current: Draft) => Draft) => void;
  disabled: boolean;
}) {
  const [review, setReview] = useState(false);
  const title = useId();
  const local = useDraftSelector(source, (draft) => draft);
  const other = local.otherDraft;
  if (!other) return null;
  const close = () => setReview(false);
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-raised px-3 py-1 text-sm">
      <span role="status">Draft changed on another device. Sync paused.</span>
      <Button className="min-h-11" onClick={() => setReview(true)}>
        Compare drafts
      </Button>
      {review && (
        <Dialog
          className="settings-sheet"
          aria-labelledby={title}
          initialFocus=".sheet-close"
          fallbackFocus=".composer textarea"
          onClose={close}
          onCancel={close}
        >
          <header className="sheet-header">
            <h2 id={title}>Choose a draft</h2>
            <Button className="sheet-close" aria-label="Close" onClick={close}>
              <Icon name="close" size={18} />
            </Button>
          </header>
          <div className="sheet-body grid gap-4">
            <p className="m-0 text-sm text-muted-text">
              Your choice replaces the other copy. Nothing will be sent.
            </p>
            {[local, other].map((draft) => (
              <section
                key={draft === other ? "other" : "local"}
                className="grid min-w-0 gap-2 rounded-2xl bg-raised p-3"
              >
                <h3 className="m-0 text-sm">{draft === other ? "Other device" : "This device"}</h3>
                <div
                  role="region"
                  aria-label={draft === other ? "Other device draft" : "This device draft"}
                  // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Keeps the scrollable draft preview keyboard-scrollable (WCAG 2.1.1).
                  tabIndex={0}
                  className="max-h-[24dvh] overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere]"
                >
                  {draft.text || (!draft.attachments.length && "Empty draft")}
                  {draft.attachments.map((file) => (
                    <div key={file.id} className="text-sm text-muted-text">
                      {file.name}
                    </div>
                  ))}
                </div>
                <Button
                  disabled={disabled}
                  className="min-h-11"
                  onClick={() => {
                    setDraft((current) => resolveDraft(current, local, draft === other));
                    close();
                  }}
                >
                  {draft === other ? "Use other draft" : "Keep this draft"}
                </Button>
              </section>
            ))}
          </div>
        </Dialog>
      )}
    </div>
  );
}

/** A dictated transcript joins the draft on a line of its own. */
export function withTranscript(draft: Draft, text: string): Draft {
  return { ...draft, dirty: true, text: draft.text.trim() ? `${draft.text}\n${text}` : text };
}

const LIMIT_WARNING = MAX_MESSAGE_TEXT - 5_000;

/**
 * The status line under the message box. It reads the draft's length only near the limit, so ordinary
 * typing does not render it.
 */
const ComposerStatus = memo(function ComposerStatus({
  draftSource,
  status,
}: {
  draftSource: DraftSource;
  status: string;
}) {
  const length = useDraftSelector(draftSource, (draft) =>
    draft.text.length >= LIMIT_WARNING ? draft.text.length : -1,
  );
  return (
    <p
      id="composer-paste-status"
      className="composer-status m-0 text-xs text-muted-text not-empty:mb-2"
      role="status"
    >
      {length > MAX_MESSAGE_TEXT
        ? `Message is ${(length - MAX_MESSAGE_TEXT).toLocaleString("en-US")} characters over the ${MAX_MESSAGE_TEXT.toLocaleString("en-US")}-character limit.`
        : length >= 0
          ? `${(MAX_MESSAGE_TEXT - length).toLocaleString("en-US")} characters remaining.`
          : status}
    </p>
  );
});

/**
 * The message box itself: the only part of the composer that reads the draft's text, so a keystroke
 * renders it alone. Up and Down recall this person's earlier messages here.
 */
const ComposerField = memo(function ComposerField({
  draftSource,
  setDraft,
  botId,
  prompts,
  placeholder,
  describedBy,
  handedOff,
  submitting,
  disabled,
  enterSends,
  voiceState,
  showSecondaryStop,
  onEdited,
  onPaste,
  onSendKey,
}: {
  draftSource: DraftSource;
  setDraft: (update: (current: Draft) => Draft) => void;
  botId: string;
  prompts: readonly string[];
  placeholder: string;
  describedBy?: string;
  handedOff: boolean;
  submitting: boolean;
  disabled: boolean;
  enterSends: boolean;
  voiceState: VoiceState;
  showSecondaryStop: boolean;
  onEdited: () => void;
  onPaste: (event: React.ClipboardEvent<HTMLTextAreaElement>) => void;
  onSendKey: () => void;
}) {
  const text = useDraftSelector(draftSource, (draft) =>
    draft.botId === botId && !handedOff ? draft.text : "",
  );
  const inputRef = useComposerInput(text, botId, voiceState, showSecondaryStop);
  // Up and Down in an empty composer browse this person's earlier messages here, newest first.
  const [recall, setRecall] = useState<Recall>(null);
  // An edit from elsewhere, such as another device or a send, ends browsing.
  const activeRecall = recall && text === prompts[recall.index] ? recall : null;
  const caret = useRef<"start" | "end" | null>(null);
  useLayoutEffect(() => {
    const field = document.getElementById("message") as HTMLTextAreaElement | null;
    if (!caret.current || !field) return;
    const at = caret.current === "start" ? 0 : field.value.length;
    field.setSelectionRange(at, at);
    caret.current = null;
  }, [text]);
  const recallTo = (next: string, nextRecall: Recall, at: "start" | "end") => {
    caret.current = at;
    setRecall(nextRecall);
    setDraft((previous) => ({ ...previous, dirty: true, text: next }));
  };
  return (
    <textarea
      ref={inputRef}
      id="message"
      value={text}
      placeholder={placeholder}
      aria-describedby={describedBy}
      // Read-only rather than disabled, so focus stays here for the next message.
      readOnly={handedOff}
      onChange={(event) => {
        setRecall(null);
        onEdited();
        setDraft((previous) => ({
          ...previous,
          dirty: true,
          text: event.target.value,
        }));
      }}
      onPaste={onPaste}
      onKeyDown={(event) => {
        // Keys an input method is using, including the Enter that confirms a word, are its own.
        if (imeKey(event.nativeEvent)) return;
        if (
          (event.key === "ArrowUp" || event.key === "ArrowDown") &&
          !event.shiftKey &&
          !event.altKey &&
          !event.metaKey &&
          !event.ctrlKey &&
          !submitting &&
          !handedOff
        ) {
          const field = event.currentTarget;
          const collapsed = field.selectionStart === field.selectionEnd;
          const move = recallStep(
            activeRecall,
            event.key,
            prompts,
            field.value,
            collapsed && field.selectionStart === 0,
            collapsed && field.selectionEnd === field.value.length,
          );
          if (move) {
            event.preventDefault();
            recallTo(move.text, move.recall, event.key === "ArrowUp" ? "start" : "end");
            return;
          }
        }
        if (event.key === "Escape" && activeRecall) {
          event.preventDefault();
          recallTo(activeRecall.draft, null, "end");
          return;
        }
        if (sendsOnKey(event.nativeEvent, enterSends)) {
          event.preventDefault();
          onSendKey();
        }
      }}
      rows={1}
      // Labels the on-screen keyboard's Return key with what it does here.
      enterKeyHint={enterSends ? "send" : "enter"}
      disabled={disabled}
    />
  );
});
