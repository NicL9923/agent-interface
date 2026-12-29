import type { FileRef } from "./types.js";

/**
 * One message waiting for the next turn. Once the runtime claims it for a turn it leaves the queue,
 * and an edit, move, send now or cancel aimed at it is refused with 409.
 */
export interface QueuedMessage {
  id: string;
  text: string;
  attachments?: FileRef[];
  /** Who sent it. */
  senderId?: string;
  priority?: QueueItemPriority;
  /** Content edit revision, incremented when text changes. Older servers omit it. */
  editRevision?: number;
  createdAt?: string | number;
  /** Another member's private message: its words are withheld and this person may not change it. */
  restricted?: boolean;
}
/** A bot's queued messages, in the order they will run. */
export interface BotQueue {
  items: QueuedMessage[];
  /** Set while the next message waits for a person rather than sending on its own. */
  paused?: QueuePauseReason;
}

/** `failures` after two failed replies in a row, `interrupted` after a reply that was cut off. */
export type QueuePauseReason = "failures" | "interrupted";

export type QueueItemStatus = "queued" | "running" | "completed" | "interrupted" | "cancelled";
export type QueueItemPriority = "normal" | "send_now";

export interface QueueItem {
  id: string;
  botId: string;
  requestId: string;
  senderId: string;
  senderName: string;
  text: string;
  files: FileRef[];
  position: number;
  status: QueueItemStatus;
  priority: QueueItemPriority;
  /** The conversation version at admission. */
  conversationVersion: number;
  /** Incremented on each text edit so concurrent editors cannot silently overwrite each other. */
  editRevision: number;
  createdAt: number;
  updatedAt: number;
  claimedAt?: number;
  settledAt?: number;
  error?: string;
}

export interface WireQueueItem extends Omit<QueueItem, "createdAt"> {
  attachments: FileRef[];
  createdAt: string;
  restricted?: boolean;
}

export interface QueueListRequest {
  includeSettled?: boolean;
}
export interface QueueListResponse {
  items: WireQueueItem[];
  conversationVersion: number;
  paused?: QueuePauseReason;
}

export interface QueueEditRequest {
  text: string;
  /** Revision the editor started from. Omitted only by older clients. */
  expectedRevision?: number;
}

export type QueueReorderRequest = { beforeItemId: string | null } | { toEnd: true };
export type QueueMutationResponse = WireQueueItem & QueueListResponse;
export type QueueEditResponse = QueueMutationResponse;
export type QueueReorderResponse = QueueMutationResponse;
export type QueueSendNowResponse = QueueMutationResponse;
export type QueueCancelResponse = QueueMutationResponse;
