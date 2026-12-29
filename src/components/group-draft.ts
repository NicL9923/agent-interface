import type { PendingMessage } from "./group-chat-helpers";

/**
 * Stored draft for one group room, keeping its text, edit revision, and optional reply target
 * together so stale send completions and room switches never erase newer work or forget a thread.
 */
export type GroupDraftRecord = {
  text: string;
  rev: string;
  threadId?: string;
  replyToId?: string;
};

export const groupDraftKey = (storageKey: string) => `${storageKey}:draft`;

export function readGroupDraft(storageKey: string): GroupDraftRecord | null {
  let raw: unknown = null;
  try {
    raw = JSON.parse(localStorage.getItem(groupDraftKey(storageKey)) || "null");
  } catch {
    return null;
  }
  if (typeof raw === "string") {
    return raw ? { text: raw, rev: "legacy" } : null;
  }
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as Record<string, unknown>;
  if (typeof candidate.text !== "string") return null;
  const threadId =
    typeof candidate.threadId === "string" && candidate.threadId ? candidate.threadId : undefined;
  const replyToId =
    typeof candidate.replyToId === "string" && candidate.replyToId
      ? candidate.replyToId
      : undefined;
  if (!candidate.text && !threadId && !replyToId) return null;
  const rev = typeof candidate.rev === "string" && candidate.rev ? candidate.rev : "legacy";
  return {
    text: candidate.text,
    rev,
    ...(threadId ? { threadId } : {}),
    ...(replyToId ? { replyToId } : {}),
  };
}

export function writeGroupDraft(storageKey: string, draft: GroupDraftRecord): boolean {
  const key = groupDraftKey(storageKey);
  try {
    if (!draft.text && !draft.threadId && !draft.replyToId) {
      localStorage.removeItem(key);
      return true;
    }
    localStorage.setItem(key, JSON.stringify(draft));
    return true;
  } catch {
    return false;
  }
}

/**
 * Removes the stored room draft only when it still matches the submitted revision.
 * A newer edit (or a legacy string that does not match) is left intact.
 */
export function clearMatchingGroupDraft(
  storageKey: string,
  submittedRev: string | undefined,
  submittedText?: string,
): void {
  const key = groupDraftKey(storageKey);
  try {
    const current = readGroupDraft(storageKey);
    if (!current) return;
    if (submittedRev !== undefined) {
      if (current.rev !== submittedRev) return;
      localStorage.removeItem(key);
      return;
    }
    // Legacy pending send with no draftRev: never delete a revisioned draft.
    if (current.rev === "legacy" && submittedText !== undefined && current.text === submittedText) {
      localStorage.removeItem(key);
    }
  } catch {
    /* Ignore storage errors after delivery succeeded. */
  }
}

export function readPendingGroupSend(storageKey: string): PendingMessage | null {
  try {
    const raw = JSON.parse(localStorage.getItem(storageKey) || "null") as unknown;
    if (!raw || typeof raw !== "object") return null;
    const candidate = raw as Record<string, unknown>;
    if (
      typeof candidate.requestId !== "string" ||
      typeof candidate.threadId !== "string" ||
      typeof candidate.text !== "string"
    )
      return null;
    return {
      requestId: candidate.requestId,
      threadId: candidate.threadId,
      text: candidate.text,
      ...(typeof candidate.draftRev === "string" && candidate.draftRev
        ? { draftRev: candidate.draftRev }
        : {}),
      ...(typeof candidate.replyToId === "string" && candidate.replyToId
        ? { replyToId: candidate.replyToId }
        : {}),
    };
  } catch {
    return null;
  }
}

export function writePendingGroupSend(storageKey: string, pending: PendingMessage): boolean {
  try {
    localStorage.setItem(storageKey, JSON.stringify(pending));
    return true;
  } catch {
    return false;
  }
}

export function clearMatchingPendingGroupSend(storageKey: string, requestId: string): void {
  try {
    const current = readPendingGroupSend(storageKey);
    if (current?.requestId !== requestId) return;
    localStorage.removeItem(storageKey);
  } catch {
    /* Ignore storage errors after delivery succeeded or discard. */
  }
}
