import type { Bot, FileRef } from "../shared/types";
import type { GroupEvent, GroupMember } from "../shared/collaboration";
import { scheduledPost } from "../shared/group-activity";
import { Avatar } from "./Avatar";

export type PendingMessage = {
  requestId: string;
  threadId: string;
  text: string;
  draftRev?: string;
  replyToId?: string;
};
export type TranscriptEntry = { event: GroupEvent; previous?: GroupEvent };
export type GroupComposerHandle = {
  focus: () => void;
  quote: (text: string) => void;
  clearDraft: (submittedRev?: string, submittedText?: string) => boolean;
  syncTarget: (target: { threadId?: string; replyToId?: string }) => void;
  currentDraft: () => { text: string; rev: string };
};

export function saved<T>(key: string): T | null {
  try {
    return JSON.parse(localStorage.getItem(key) || "null");
  } catch {
    return null;
  }
}

export function memberById(members: GroupMember[], id: unknown) {
  return members.find((member) => member.member_id === id);
}

export function eventAuthor(event: GroupEvent, members: GroupMember[], userId: string) {
  const routine = scheduledPost(event);
  if (routine) return routine.name;
  if (event.kind === "message.user")
    return (event.sender?.id || event.actor.id) === userId
      ? "You"
      : event.sender?.name || "Household member";
  const member =
    memberById(members, event.actor.id) || memberById(members, event.payload.member_id);
  return member?.display_name || member?.profile || event.actor.id || "Assistant";
}

export function eventSnippet(event: GroupEvent) {
  const text =
    typeof event.payload.text === "string"
      ? event.payload.text.replace(/\s+/g, " ").trim().slice(0, 100)
      : "";
  if (text) return text;
  const files = groupEventFiles(event.payload);
  if (files.length === 1) return files[0].name;
  if (files.length > 1) return `${files[0].name} (+${files.length - 1} more)`;
  return "Message";
}

export function describeEvent(event: GroupEvent, members: GroupMember[], userId: string) {
  return `${eventAuthor(event, members, userId)}: ${eventSnippet(event)}`;
}

export function renderBotAvatar(bots: Bot[], id: unknown) {
  const bot = bots.find((candidate) => candidate.id === id);
  return (
    bot && (
      <span aria-hidden="true">
        <Avatar avatar={bot.avatar} name={bot.name} botId={bot.id} size={24} reducedMotion />
      </span>
    )
  );
}

/** Extracts valid `FileRef` entries from a group event payload, ignoring malformed shapes. */
export function groupEventFiles(payload: Record<string, unknown>): FileRef[] {
  const raw = payload.files;
  if (!Array.isArray(raw)) return [];
  const files: FileRef[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const candidate = item as Record<string, unknown>;
    if (
      typeof candidate.id !== "string" ||
      !candidate.id ||
      typeof candidate.name !== "string" ||
      !candidate.name ||
      typeof candidate.mime !== "string"
    )
      continue;
    files.push({
      id: candidate.id,
      name: candidate.name,
      mime: candidate.mime,
      ...(typeof candidate.size === "number" && Number.isFinite(candidate.size)
        ? { size: candidate.size }
        : {}),
      ...(typeof candidate.url === "string" ? { url: candidate.url } : {}),
    });
  }
  return files;
}
