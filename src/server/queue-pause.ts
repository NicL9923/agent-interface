import type { QueuePauseReason } from "../shared/queue.js";
import type { QueueSettlement } from "./store-queue.js";
import type { Store } from "./store.js";

/**
 * Why the next queued message is not sent on its own, or nothing when it may be. A person can
 * always send it. An interrupted reply waits for a person to look first. A failed reply lets the
 * queue go on, but two in a row pause it so a broken assistant does not burn through every
 * waiting message. A message that arrives after the second failure was not waiting behind it.
 *
 * Derived from saved rows, so a restart keeps the pause.
 */
export function queuePause(
  store: Pick<Store, "queue" | "events">,
  botId: string,
): QueuePauseReason | undefined {
  const next = store.queue.nextToClaim(botId);
  if (!next) return undefined;
  const [latest, previous] = store.queue.recentSettlements(botId, 2);
  const failed = (row: QueueSettlement) =>
    row.runId !== null && store.events.runOutcome(botId, row.runId) === "failed";
  if (latest?.status !== "interrupted") return undefined;
  if (!failed(latest)) return "interrupted";
  if (previous?.status === "interrupted" && failed(previous) && next.createdAt <= latest.at)
    return "failures";
  return undefined;
}
