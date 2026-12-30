import { isActivityMessage } from "../shared/message-origin";
import { compareVersions, versionBoot, withTurn } from "../shared/inflight";
import type { Inflight, Message, TurnEvent } from "../shared/types";
import type { SavedConversation } from "./storage";

export type LiveReply = Inflight & { version?: string };

export type ReconcileState = {
  /** Which server process's state the view currently shows. */
  boot?: string | undefined;
  /** The live reply growth applies to, and from a turn event the read version it pairs with. */
  latestInflight?: LiveReply | undefined;
  /** Latest turn event from this process until a read as new as it arrives. */
  heldTurn?: TurnEvent | undefined;
  /** Turn event from another process waiting for a read asked after it. */
  pending?: { turn: TurnEvent; ask: number } | undefined;
};

/** A progress line arrives mid-task and is not something to catch up on, so it never counts as new. */
export const countsAsNew = (message: Message) =>
  !isActivityMessage(message) &&
  message.interim !== true &&
  (message.role === "user" ||
    (message.role === "assistant" && (!!message.text.trim() || !!message.files?.length)));

export const inflightOf = (turn: TurnEvent): LiveReply => ({
  botId: turn.botId,
  message: turn.message,
  activity: turn.activity,
  toolCalls: turn.toolCalls,
  version: turn.version,
});

/**
 * Growth continues the turn whose live reply it extends, wherever that turn is kept, held or waiting, so a turn
 * settling or restored later brings back the grown reply, not the one its event first carried. The live reply held
 * is that turn's own message object (`inflightOf`), so identity names the turn growth extends.
 */
export const grownTurn = (
  turn: TurnEvent | undefined,
  before: Message,
  after: Inflight,
): TurnEvent | undefined =>
  turn?.message === before
    ? { ...turn, message: after.message, activity: after.activity, toolCalls: after.toolCalls }
    : turn;

/** Applies an in-flight reply snapshot onto a saved conversation page when run ID and version match. */
export function patchConversation(value: SavedConversation, live?: LiveReply): SavedConversation {
  if (
    !live ||
    live.botId !== value.botId ||
    !["thinking", "working", "waiting", "blocked"].includes(value.activity.state) ||
    value.activity.runId !== live.activity.runId ||
    // A live reply leaves out exactly what its own read saved, so it shows only beside that read's messages.
    (live.version !== undefined && compareVersions(live.version, value.version) !== 0)
  ) {
    return value;
  }
  const messages = value.messages.filter((message) => !message.id.endsWith("-inflight"));
  if (live.message.text || live.message.reasoning) messages.push(live.message);
  return { ...value, messages, activity: live.activity, toolCalls: live.toolCalls };
}

/**
 * Reconciles a completed conversation read against server process boot state and any pending/held
 * turn events, returning the next reconciliation state, composed conversation, and whether one
 * follow-up read is needed to place a newer turn event.
 */
export function reconcileRead(
  state: ReconcileState,
  result: SavedConversation,
  asked: number,
): { state: ReconcileState; conversation: SavedConversation; needsReload: boolean } {
  const from = versionBoot(result.version);
  let boot = from ?? state.boot;
  let heldTurn = state.heldTurn;
  let latestInflight = state.latestInflight;
  let pending = state.pending;
  let needsReload = false;

  if (pending && asked >= pending.ask) {
    const waiting = pending.turn;
    pending = undefined;
    // From another process than this read's, the waiting turn is dropped. From this read's, it is held unless a turn
    // already held from this process is as new; composition then puts the held turn on top only when it is newer.
    const order = compareVersions(heldTurn?.version, waiting.version);
    if (versionBoot(waiting.version) === from && (order === undefined || order < 0)) {
      heldTurn = waiting;
      // Newer than this read, which holds neither its first message nor `after`: one more read, asked after it, is as new.
      if (
        (compareVersions(waiting.version, result.version) ?? 0) > 0 &&
        !withTurn(result, waiting)
      ) {
        needsReload = true;
      }
    }
    // The live reply is the last turn heard, which can be from the other process. Growth continues the held turn's.
    if (
      heldTurn &&
      versionBoot(heldTurn.version) === from &&
      versionBoot(latestInflight?.version) !== from
    ) {
      latestInflight = inflightOf(heldTurn);
    }
  }

  let shown = result;
  if (
    heldTurn?.botId === valueBotId(result) &&
    (compareVersions(heldTurn.version, result.version) ?? 0) > 0
  ) {
    shown = withTurn(result, heldTurn) ?? result;
  } else {
    heldTurn = undefined;
  }

  return {
    state: { boot, latestInflight, heldTurn, pending },
    conversation: patchConversation(shown, latestInflight),
    needsReload,
  };
}

const valueBotId = (value: SavedConversation) => value.botId;
