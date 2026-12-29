import { clearTransfers } from "./pending-uploads";
import type { FileRef, Preferences, SavedDraft } from "../shared/types";
import type { ConversationPage } from "../shared/api";
/** A conversation page as the server answers it, with this person's draft and read position. */
export type SavedConversation = ConversationPage;
export type Draft = {
  text: string;
  attachments: FileRef[];
  botId?: string;
  userId?: string;
  /** Unsaved edits, or a cleared copy whose clear the server has not confirmed. */
  dirty?: boolean;
  /** A competing server edit. Keep both copies in this draft's scoped cache until resolved. */
  otherDraft?: SavedDraft;
  /** A fresh note started before the first server read succeeded. */
  awaitingRemote?: boolean;
  /** The server revision this copy was loaded from or last saved as. Missing means 0. */
  baseRevision?: number;
  /** Fingerprint of the content at `baseRevision`, to tell whether this copy changed since. */
  baseHash?: string;
  /** Increases with every local edit; a save records the one it carries. */
  seq?: number;
  /** Fingerprint of the text this device sent from this copy, until the server shows the send. */
  sentHash?: string;
  /** The revision that send was written on; a `sentRevision` past it shows the send completed. */
  sentBase?: number;
  /**
   * The edit sequence of the copy this device last sent. A copy whose `seq` still matches, while
   * `sentHash` marks the send as open, is that copy. Anything typed since, or the server's copy
   * adopted since, is new work even in the same words. Kept after the send completes.
   */
  sentSeq?: number;
};
export type AttachState = "waiting_draft" | "attaching" | "attach_failed";

export type UploadPhase =
  | { kind: "queued" }
  | { kind: "preparing" }
  | { kind: "uploading"; progress: number }
  | { kind: "processing" }
  | { kind: "uploaded"; fileRef: FileRef; attachState: AttachState; error?: string }
  | { kind: "failed"; error: string }
  | { kind: "done" };

// A file still on its way to the assistant. It joins the draft's attachments once uploaded.
export type LocalUpload = {
  id: string;
  botId: string;
  userId: string;
  file: File;
  preview?: string;
  /** The image's size once shrunk for upload, so the sent message can reserve its space before it loads. */
  dimensions?: { width: number; height: number };
  /** True once the file has been through `optimizeImage`, so a retry uploads it as it is instead of shrinking it again. */
  prepared?: boolean;
  progress: number;
  status: "queued" | "preparing" | "uploading" | "processing" | "uploaded" | "failed";
  /** Explicit upload and attach lifecycle state. */
  phase?: UploadPhase;
  /** Uploaded server file reference preserved across attach retries so the file is never uploaded twice. */
  fileRef?: FileRef;
  attachState?: AttachState;
  error?: string;
};
export type Pending = {
  requestId: string;
  botId: string;
  text: string;
  attachments: FileRef[];
  reviewedInterruption: boolean;
  /** The draft revision this message was written on, so the server clears a draft whose final edits were never saved. */
  draftBaseRevision?: number;
};
// Every key this app keeps in browser storage. The names are persisted: renaming one orphans what a
// browser already saved, such as a request whose outcome is uncertain and must be retried, not resent.
export const draftKey = (user: string, bot: string) => `agent-interface:draft:${user}:${bot}`;
export const pendingDraftAdditionKey = (user: string, bot: string) =>
  `agent-interface:pending-draft:${user}:${bot}`;
export const submissionKey = (user: string, bot: string) =>
  `agent-interface:submission:${user}:${bot}`;
/** In sessionStorage: a sign-in flow belongs to this tab. */
export const integrationFlowKey = (user: string, profile: string) =>
  `integration-flow:${user ? `${user}:` : ""}${profile}`;
export const groupCreateKey = (user: string) => `agent-interface:group-create:${user}`;
export const groupSendKey = (user: string, room: string) =>
  `agent-interface:group-send:${user}:${room}`;
export const routineTrialKey = (user: string, routine: string) =>
  `agent-interface:routine-trial:${user}:${routine}`;
/** A form card's answers on their way to the assistant, or sent, so a reload neither loses nor resends them. */
export const formReplyKey = (user: string, bot: string, message: string, card: string) =>
  `agent-interface:form-reply:${user}:${bot}:${message}:${card}`;
/** When this browser's sign-in lapses and which chats it could open. See account-epoch.ts. */
export const signInHintKey = "agent-interface:sign-in-hint";
/** Which account every tab of this browser acts for. See account-epoch.ts. */
export const authEpochKey = "agent-interface:auth-epoch";
/**
 * The theme this device last showed and its account, so public/boot.js can apply it before the bundle
 * loads. boot.js applies it only while the account record names the same account.
 */
export const themeKey = "agent-interface:theme";
export const notificationPromptKey = (user: string) =>
  `agent-interface:notifications-prompt:v2:${user}`;
/**
 * The localStorage records that hold what a member wrote or chose to send: drafts, a message whose
 * outcome is uncertain, a group chat's draft and send, a group being made, and a form's answers.
 * Sign-out removes them. Records that hold only request IDs, choices or a prompt flag stay, so an
 * uncertain request can still be checked instead of repeated after the member signs in again.
 */
const contentPrefixes = (user: string) => [
  `agent-interface:draft:${user}:`,
  `agent-interface:pending-draft:${user}:`,
  `agent-interface:submission:${user}:`,
  `agent-interface:group-send:${user}:`,
  `agent-interface:form-reply:${user}:`,
];
/** Brain dumps survive closing their sheet in this tab, and belong to one member. */
export const brainDumpKey = (user: string, bot: string) =>
  `wildbots:braindump:${encodeURIComponent(user)}:${encodeURIComponent(bot)}`;
function brainDumpKeys(user: string) {
  try {
    const prefix = brainDumpKey(user, "");
    return Object.keys(sessionStorage).filter((key) => key.startsWith(prefix));
  } catch {
    return [];
  }
}

export function clearBrainDumps(user: string) {
  try {
    for (const key of brainDumpKeys(user)) sessionStorage.removeItem(key);
  } catch {
    /* Storage can be disabled between reads. */
  }
}

// Dirty/conflict drafts that could not be persisted to browser storage (for example, QuotaExceededError),
// keyed by `draftKey(user, bot)` alongside the raw localStorage value seen on first failure so we can
// detect a subsequent write from another tab when storage resumes without overwriting or losing either.
type RetainedDraft = { draft: Draft; baseline: string | null };
const memoryDrafts = new Map<string, RetainedDraft>();

export const DRAFT_STORAGE_WARNING =
  "Browser storage is full, so unsaved drafts are kept only in memory. Closing the app before you reconnect can lose them.";

function rawLocalGet(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function parseJson<T>(raw: string): T | null {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function isDirtyDraft(draft: Draft): boolean {
  return Boolean(draft.dirty || draft.otherDraft);
}

function sameDraftState(a: Draft, b: Draft): boolean {
  return (
    sameDraft(a, b) &&
    Boolean(a.dirty) === Boolean(b.dirty) &&
    JSON.stringify(a.otherDraft ?? null) === JSON.stringify(b.otherDraft ?? null)
  );
}

export function readSavedDraft(user: string, bot: string): Draft | null {
  const key = draftKey(user, bot);
  const retained = memoryDrafts.get(key);
  if (retained) return retained.draft;
  return localRead<Draft>(key);
}

export function hasUnsyncedMemoryDraft(user: string): boolean {
  const prefix = draftKey(user, "");
  for (const [key, entry] of memoryDrafts) {
    if (key.startsWith(prefix) && isDirtyDraft(entry.draft)) return true;
  }
  return false;
}

export function memoryDraftKeys(user: string): string[] {
  const prefix = draftKey(user, "");
  const keys: string[] = [];
  for (const [key, entry] of memoryDrafts) {
    if (key.startsWith(prefix) && isDirtyDraft(entry.draft)) keys.push(key);
  }
  return keys;
}

export function clearMemoryDrafts(user?: string) {
  if (user === undefined) {
    memoryDrafts.clear();
    return;
  }
  const prefix = draftKey(user, "");
  for (const key of memoryDrafts.keys()) {
    if (key.startsWith(prefix)) memoryDrafts.delete(key);
  }
}

/**
 * Persists a direct draft to localStorage while refusing to let an idle or stale tab overwrite
 * another tab's dirty/conflict backup. When a quota-retained draft exists in memory and another
 * tab later writes a different dirty draft to localStorage, both copies are preserved until the
 * memory draft is synced, cleared, or resolved. Falls back to in-memory retention on storage
 * failure. Returns `true` when nothing unsaved remains stranded in memory.
 */
export function saveDraftLocal(
  key: string,
  draft: Draft,
  {
    allowOverwriteDirty = false,
    ifMatches,
  }: { allowOverwriteDirty?: boolean; ifMatches?: Draft } = {},
): boolean {
  const retained = memoryDrafts.get(key);
  const rawStored = rawLocalGet(key);
  const stored = rawStored ? parseJson<Draft>(rawStored) : null;
  const storedDirty = Boolean(stored && isDirtyDraft(stored));
  const nextDirty = isDirtyDraft(draft);

  // If this tab previously fell back to memory and another tab later persisted a different dirty
  // draft, never overwrite localStorage and never discard this tab's unsaved memory copy.
  if (retained && stored && storedDirty && rawStored !== retained.baseline) {
    if (sameDraftState(stored, draft)) {
      memoryDrafts.delete(key);
      return true;
    }
    if (nextDirty) {
      memoryDrafts.set(key, { draft, baseline: retained.baseline });
      return false;
    }
    if (allowOverwriteDirty || (ifMatches && sameDraftState(retained.draft, ifMatches))) {
      memoryDrafts.delete(key);
      return true;
    }
    if (isDirtyDraft(retained.draft) && !sameDraftState(retained.draft, stored)) {
      return false;
    }
    memoryDrafts.delete(key);
    return true;
  }

  const allowOverwrite =
    allowOverwriteDirty ||
    Boolean(
      ifMatches &&
      stored &&
      sameDraftState(stored, ifMatches) &&
      (stored.seq ?? 0) === (ifMatches.seq ?? 0),
    );
  if (stored && !allowOverwrite) {
    if (storedDirty && !nextDirty) {
      if (retained && isDirtyDraft(retained.draft) && !sameDraftState(retained.draft, draft)) {
        return false;
      }
      memoryDrafts.delete(key);
      return true;
    }
    if (storedDirty && nextDirty && (stored.seq ?? 0) > (draft.seq ?? 0)) {
      if (retained && isDirtyDraft(retained.draft) && !sameDraftState(retained.draft, stored)) {
        return false;
      }
      memoryDrafts.delete(key);
      return true;
    }
  }
  if (localSave(key, draft)) {
    memoryDrafts.delete(key);
    return true;
  }
  if (nextDirty) {
    memoryDrafts.set(key, { draft, baseline: retained ? retained.baseline : rawStored });
  } else {
    memoryDrafts.delete(key);
  }
  return false;
}

// Unfinished New Reminder drafts kept per account across view switches until saved, cancelled, or signed out.
export type ReminderDraft = { adding: boolean; text: string; when: string; recipient: string };
const reminderDrafts = new Map<string, ReminderDraft>();

export function readReminderDraft(user: string): ReminderDraft | undefined {
  return user ? reminderDrafts.get(user) : undefined;
}

export function setReminderDraft(user: string, draft: ReminderDraft | null) {
  if (!user) return;
  if (!draft || (!draft.adding && !draft.text && !draft.when)) reminderDrafts.delete(user);
  else reminderDrafts.set(user, draft);
}

export function clearReminderDrafts(user?: string) {
  if (user === undefined) reminderDrafts.clear();
  else reminderDrafts.delete(user);
}

/** Only local work without a confirmed server copy needs a sign-out warning. */
export function hasUnsyncedContent(user: string) {
  const reminder = reminderDrafts.get(user);
  if (
    brainDumpKeys(user).length ||
    hasUnsyncedMemoryDraft(user) ||
    (reminder && (reminder.text.trim() !== "" || reminder.when !== ""))
  )
    return true;
  const prefixes = contentPrefixes(user);
  try {
    for (let index = 0; index < localStorage.length; index++) {
      const key = localStorage.key(index);
      if (
        !key ||
        (key !== groupCreateKey(user) && !prefixes.some((prefix) => key.startsWith(prefix)))
      )
        continue;
      const record = localRead<Draft & { state?: string; elsewhere?: boolean }>(key);
      if (!record) continue;
      if (key.startsWith(draftKey(user, ""))) {
        if (record.dirty || record.otherDraft) return true;
      } else if (key.startsWith(`agent-interface:form-reply:${user}:`)) {
        if (!record.elsewhere && (record.state === "editing" || record.state === "checking"))
          return true;
      } else return true;
    }
  } catch {
    // The active draft and uploads are also checked in memory.
  }
  return false;
}
/** Removes the records of `user` that hold their content. Every name includes the account, so no other member's go. */
export function forgetAccountContent(user: string) {
  clearTransfers(user);
  clearBrainDumps(user);
  clearMemoryDrafts(user);
  clearReminderDrafts(user);
  const prefixes = contentPrefixes(user),
    exact = groupCreateKey(user);
  try {
    const names = Array.from({ length: localStorage.length }, (_, index) =>
      localStorage.key(index),
    );
    for (const name of names)
      if (name !== null && (name === exact || prefixes.some((prefix) => name.startsWith(prefix))))
        localStorage.removeItem(name);
  } catch {
    /* Storage that cannot be listed holds nothing this app could read either. */
  }
}
export function localRead<T>(key: string): T | null {
  const raw = rawLocalGet(key);
  return raw ? parseJson<T>(raw) : null;
}
export function localRemove(key: string) {
  try {
    localStorage.removeItem(key);
  } catch {
    /* Storage removal is best effort when browser storage is unavailable. */
  }
}
export function localSave(key: string, value: unknown): boolean {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    /* Callers that can retain work in memory inspect the return value. */
    return false;
  }
}
/** Draft content in a fixed field order: uploads and the server's validation order file fields differently. */
export const draftContent = (draft: Pick<Draft, "text" | "attachments">) =>
  JSON.stringify([
    draft.text,
    draft.attachments.map((file) => [
      file.id,
      file.name,
      file.mime,
      file.size ?? null,
      file.url ?? null,
    ]),
  ]);
export const sameDraft = (
  a: Pick<Draft, "text" | "attachments">,
  b: Pick<Draft, "text" | "attachments">,
) => draftContent(a) === draftContent(b);
/**
 * Whether this copy is the one this device sent, untouched since. Drafts are compared by
 * content on the server, so only the edit sequence can tell the sent copy from the same words
 * typed again.
 */
export const isSentCopy = (draft: Draft) =>
  draft.sentHash !== undefined && draft.sentSeq !== undefined && (draft.seq ?? 0) === draft.sentSeq;
/** This device's copy once its send was accepted: emptied if it is still the sent copy. */
export function sentCopy(draft: Draft, submission: Pick<Pending, "text" | "attachments">): Draft {
  return isSentCopy(draft) && sameDraft(draft, submission)
    ? {
        text: "",
        attachments: [],
        botId: draft.botId,
        userId: draft.userId,
        baseRevision: draft.baseRevision,
        baseHash: draft.baseHash,
        sentHash: draft.sentHash,
        sentBase: draft.sentBase,
        sentSeq: draft.sentSeq,
        seq: draft.seq,
      }
    : draft;
}
export function clearSavedDraft(user: string, submission: Pending) {
  const key = draftKey(user, submission.botId);
  const saved = readSavedDraft(user, submission.botId);
  if (saved) saveDraftLocal(key, sentCopy(saved, submission), { allowOverwriteDirty: true });
}

export function rememberTheme(user: string, theme: Preferences["theme"]) {
  const saved = localRead<{ user?: string; theme?: string }>(themeKey);
  if (saved?.user !== user || saved.theme !== theme) localSave(themeKey, { user, theme });
}
