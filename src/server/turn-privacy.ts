/**
 * What another household member may not see, decided here and nowhere else.
 *
 * A turn that came from someone's private assistant, directly or relayed through other assistants,
 * stays that member's, wherever it ran. Everyone else sees its messages as placeholders without
 * reasoning, tools or files, and gets none of its live tool calls, questions, approvals, queued
 * text, search matches, notification text, recall or learned memory. Sharing or deleting the
 * private assistant later does not reveal what it already said. A group chat with a private
 * assistant in it is private the same way, for every assistant that answers there.
 *
 * What the turn was asked to put somewhere the household keeps, such as a list or a task, stays
 * there: that is a write by the assistant asked, with that place's own rules.
 *
 * The provenance travels as `MessageOrigin`: `handle` sent the hand-off, `via` sent the ones
 * before it, and `privateTo` owned any of them that were private when it was sent. Every read
 * reaches this through `redactAgents`.
 */
import { messageOrigin } from "../shared/message-origin.js";
import type { Message, MessageOrigin } from "../shared/types.js";

export const PRIVATE_MESSAGE_TEXT =
  "Message from another member's assistant: This message is private.";

/** The member an assistant is private to now, or nothing for one the household can see. */
export type PrivateOwner = (botId: string) => string | undefined;

/** Stands in for the member when a saved origin cannot be read and nothing else names one. */
const UNKNOWN_OWNER = "?";

const isNames = (value: unknown) =>
  value === undefined || (Array.isArray(value) && value.every((name) => typeof name === "string"));

function parsed(json: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(json);
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const fields = value as Record<string, unknown>;
    if (isNames(fields.via) && isNames(fields.privateTo)) return fields;
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * A saved origin. One that cannot be read may have been private, so only `owner` reads what
 * carries it, or nobody when there is no owner to name.
 */
export function readOrigin(json: string, owner: string | undefined): MessageOrigin {
  const origin = parsed(json);
  return typeof origin?.kind === "string"
    ? (origin as unknown as MessageOrigin)
    : { kind: "agent", visibility: "activity", privateTo: [owner ?? UNKNOWN_OWNER] };
}

const unique = (values: (string | undefined)[]) => [
  ...new Set(values.filter((value): value is string => !!value)),
];
const sources = (origin: MessageOrigin | undefined) =>
  origin?.kind === "agent" ? unique([origin.handle, ...(origin.via ?? [])]) : [];

/** The members whose private assistant this came from. */
export function privateOwners(origin: MessageOrigin | undefined, ownerOf: PrivateOwner) {
  if (origin?.kind !== "agent") return [];
  return unique([...(origin.privateTo ?? []), ...sources(origin).map(ownerOf)]);
}

export const withheld = (
  origin: MessageOrigin | undefined,
  ownerOf: PrivateOwner,
  userId: string | undefined,
) => privateOwners(origin, ownerOf).some((owner) => owner !== userId);

/**
 * Whether a person's message may join a turn already running. What they add is saved as their own
 * words, for everyone who reads the chat, so nobody joins a private turn in a shared chat, its owner
 * included.
 */
export const joinable = (
  origin: MessageOrigin | undefined,
  botId: string,
  ownerOf: PrivateOwner,
  userId: string,
) => privateOwners(origin, ownerOf).every((owner) => owner === userId && ownerOf(botId) === userId);

/**
 * Whether an assistant may repeat an earlier message in what it is writing now. A reply is read by
 * everyone who reads its turn, so a shared chat's ordinary turn may repeat nothing private.
 */
export function recallable(
  message: Message,
  botId: string,
  turn: MessageOrigin | undefined,
  ownerOf: PrivateOwner,
) {
  const owners = privateOwners(messageOrigin(message), ownerOf);
  if (!owners.length) return true;
  const audience = new Set([...privateOwners(turn, ownerOf), ownerOf(botId)]);
  return owners.every((owner) => audience.has(owner));
}

/**
 * The provenance of a group chat's turns: only a member who sees every assistant in the chat reads
 * it, so what a shared one hears there is that member's too.
 */
export function roomOrigin(
  memberBotIds: readonly string[],
  ownerOf: PrivateOwner,
): MessageOrigin | undefined {
  const privateTo = unique(memberBotIds.map(ownerOf));
  return privateTo.length ? { kind: "agent", visibility: "activity", privateTo } : undefined;
}

/** Where a hand-off's content came from, captured as it is sent. */
export type HandoffProvenance = Pick<MessageOrigin, "via" | "privateTo">;

export function handoffProvenance(
  sourceBotId: string,
  sourceTurn: MessageOrigin | undefined,
  ownerOf: PrivateOwner,
): HandoffProvenance {
  const via = sources(sourceTurn);
  const privateTo = unique([
    ...(sourceTurn?.privateTo ?? []),
    ...[sourceBotId, ...via].map(ownerOf),
  ]);
  return { ...(via.length && { via }), ...(privateTo.length && { privateTo }) };
}

// A queued hand-off keeps its provenance in its request ID, beside its depth and permission.
const TAG = /:from\.([A-Za-z0-9_-]+)(?=:|$)/;

export const provenanceTag = (provenance: HandoffProvenance) =>
  provenance.via || provenance.privateTo
    ? `from.${Buffer.from(JSON.stringify(provenance)).toString("base64url")}:`
    : "";

/** The origin of a queued message another assistant sent, or nothing for a person's. */
export function queuedOrigin(
  item: { senderId: string; senderName: string; requestId: string },
  ownerOf: PrivateOwner,
): MessageOrigin | undefined {
  if (!item.senderId.startsWith("bot:")) return;
  const handle = item.senderId.slice(4);
  const tag = TAG.exec(item.requestId)?.[1];
  const read = tag ? parsed(Buffer.from(tag, "base64url").toString()) : {};
  const sent = (read ?? {}) as HandoffProvenance;
  // A damaged tag may have named a member, so the message stays with whoever is known to own it.
  const privateTo = unique([
    ...(sent.privateTo ?? []),
    ownerOf(handle) ?? (read ? undefined : UNKNOWN_OWNER),
  ]);
  return {
    kind: "agent",
    visibility: "activity",
    name: item.senderName,
    handle,
    ...(sent.via && { via: sent.via }),
    ...(privateTo.length && { privateTo }),
  };
}
