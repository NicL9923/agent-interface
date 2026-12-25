export const TASK_STATUSES = ["working", "needs_input", "ready_for_review", "done"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];
export const BOT_TASK_STATUSES = ["working", "needs_input", "ready_for_review"] as const;
export type BotTaskStatus = (typeof BOT_TASK_STATUSES)[number];
export const TASK_LIMITS = {
  titleMax: 200,
  notesMax: 10_000,
  summaryMax: 4_000,
  feedbackMax: 4_000,
} as const;

export type TaskDelivery = "pending" | "uncertain" | "failed" | "accepted";

export interface NativeTask {
  revision: number;
  delivery?: TaskDelivery;
  deliverySender?: string;
  id: string;
  botId: string;
  botName?: string;
  title: string;
  notes: string;
  status: TaskStatus;
  summary: string | null;
  followUpAt?: string | null;
  sourceMessageId: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  completedBy: string | null;
}

export interface CreateTaskInput {
  requestId?: string;
  botId: string;
  title: string;
  notes?: string;
  status?: BotTaskStatus;
  followUpAt?: string | null;
  notify?: boolean;
}

export interface UpdateTaskInput {
  revision: number;
  retryDelivery?: true;
  reopen?: true;
  resume?: true;
  title?: string;
  notes?: string;
  status?: TaskStatus;
  summary?: string | null;
  followUpAt?: string | null;
  feedback?: string;
  notify?: boolean;
}

export interface TaskListResponse {
  tasks: NativeTask[];
  nextOffset?: number;
}

export type TaskCounts = {
  open: number;
  completed: number;
  due: number;
  /** Open decisions excluding due follow-ups, which have their own jump. */
  decisions: number;
};

export const TASK_STATUS_LABELS: Record<TaskStatus, string> = {
  working: "Open",
  needs_input: "Needs input",
  ready_for_review: "Ready for review",
  done: "Done",
};
