import { safeCut } from "./cut-text.js";
import type { RuntimeEvent } from "./types.js";

/** How a chat turn ended, as the turn engine records it. */
export type Outcome = Extract<RuntimeEvent["kind"], "completed" | "failed" | "interrupted">;

const replied = " replied";
const outcomeTitles: Partial<Record<RuntimeEvent["kind"], string>> = {
  failed: "Reply failed",
  interrupted: "Reply interrupted",
};
// Events stored before the native runtime keep these titles until the 30-day event retention drops
// them. Safe to remove after 2026-12-26.
const legacyTitles = new Set(["Hermes completed", "Hermes failed", "Hermes interrupted"]);

/** The title the turn engine gives a turn's outcome. Notifications and Today read it as generic. */
export function outcomeTitle(kind: Outcome, botName: string) {
  return kind === "completed" ? `${botName}${replied}` : outcomeTitles[kind]!;
}

/**
 * Whether a title only says how a chat turn ended, so the assistant's name and its own words say
 * more. A reply title carries the name the assistant had then, so any name matches: stored events
 * outlive renames.
 */
function generic({ kind, title, routineId }: Pick<RuntimeEvent, "kind" | "title" | "routineId">) {
  if (routineId) return false;
  if (legacyTitles.has(title)) return true;
  if (kind === "completed") return title.length > replied.length && title.endsWith(replied);
  return outcomeTitles[kind] === title;
}

/**
 * Plain text on one line, cut at a word near `limit`. Callers pass words, not Markdown: the server
 * flattens replies with `markdownPlain` before they reach notifications, Today and previews.
 */
export function excerpt(text: string | undefined, limit = 180) {
  const plain = (text ?? "").replace(/\s+/g, " ").trim();
  if (plain.length <= limit) return plain;
  const cut = plain.slice(0, limit);
  const space = cut.lastIndexOf(" ");
  return `${cut.slice(0, space >= limit * 0.6 ? space : safeCut(cut, limit * 0.6)).replace(/[\s,;:.–·-]+$/, "")}…`;
}

/** A routine's name as people know it, without the "[bot:<id>] " owner tag that routines the retired migrator imported (c33d1640, `bot-migrator.ts`) still carry. */
export const withoutBotTag = (title: string) => title.replace(/^\[bot:[^\]\s]+\]\s*/, "");

/** What happened, in one line: the reply, the decision needed, or why it stopped. */
export function eventHeadline(
  event: Pick<RuntimeEvent, "kind" | "title" | "body" | "routineId" | "missed">,
) {
  // Approval details can include commands and credentials, even in a custom title; they stay in the signed-in chat.
  if (event.kind === "approval") return "Needs your approval to continue.";
  const body = excerpt(event.body);
  if (!generic(event)) {
    const title = excerpt(withoutBotTag(event.title), 80);
    // A routine's name alone reads as success, so a failed, stopped or missed run says so.
    if (event.routineId && event.missed)
      return body ? `${title} didn't run: ${body}` : `${title} didn't run.`;
    if (event.routineId && event.kind === "failed")
      return body
        ? `${title} couldn't finish: ${body}`
        : `${title} couldn't finish. Open it to see what happened.`;
    if (event.routineId && event.kind === "interrupted")
      return body ? `${title} stopped: ${body}` : `${title} stopped before finishing.`;
    return body ? `${title}: ${body}` : title;
  }
  switch (event.kind) {
    case "failed":
      return body
        ? `Couldn't finish: ${body}`
        : "Couldn't finish. Open the chat to see what happened.";
    case "interrupted":
      return body || "Stopped before finishing. Review it before retrying.";
    default:
      return body || "Finished. Open the chat for the reply.";
  }
}

/** Notification copy: a short title naming the assistant, and a specific body. */
export function notificationCopy(
  event: Pick<RuntimeEvent, "kind" | "title" | "body" | "routineId" | "missed">,
  botName?: string,
) {
  return { title: botName || fallbackName(event), body: eventHeadline(event) };
}

/** Who to name when the roster has no name for the assistant. */
function fallbackName(event: Pick<RuntimeEvent, "kind" | "title" | "routineId">) {
  // An approval's own title could quote its command, so it never stands in for the assistant's name.
  if (event.kind === "approval") return "Assistant";
  if (!generic(event)) return excerpt(withoutBotTag(event.title), 60);
  // A reply's title names the assistant as it was called then.
  return event.kind === "completed" && !legacyTitles.has(event.title)
    ? excerpt(event.title.slice(0, -replied.length), 60)
    : "Assistant";
}

/**
 * One notification for several held updates, each already titled with its assistant. One
 * assistant's updates name it once; several assistants' name each beside what it said.
 */
export function digestCopy(updates: { title: string; body: string }[]) {
  const names = [...new Set(updates.map((update) => update.title))];
  const count = `${updates.length} update${updates.length === 1 ? "" : "s"}`;
  const one = names.length === 1;
  return {
    title: one ? `${count} from ${names[0]}` : `${count} from ${names.length} assistants`,
    body: excerpt(
      updates.map((update) => (one ? update.body : `${update.title}: ${update.body}`)).join(" · "),
      240,
    ),
  };
}
