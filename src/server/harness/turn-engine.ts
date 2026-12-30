import { randomUUID } from "node:crypto";
import { excerpt, outcomeTitle } from "../../shared/event-copy.js";
import type { UsageSource } from "../../shared/discovery.js";
import type { ManagedBotRecord } from "../../shared/harness.js";
import type { QueueItem } from "../../shared/queue.js";
import { recommendedOption } from "../../shared/recommended.js";
import type {
  Activity,
  AttentionRequest,
  ConversationListener,
  FileRef,
  Inflight,
  LiveTurn,
  Message,
  MessageOrigin,
  RuntimeEvent,
  SubmissionReceipt,
  ToolCall,
} from "../../shared/types.js";
import { withRoomNotes, type GroupContinuation } from "../group-coordinator.js";
import { LiveTools } from "../live-tools.js";
import { queuePause } from "../queue-pause.js";
import type { Store } from "../store.js";
import {
  keepAlive,
  materializeMcpServers,
  type HarnessDriver,
  type HarnessEvent,
  type HarnessMcpServerSpec,
  type HarnessSession,
  type SessionAccess,
  type UsageCost,
} from "./driver.js";
import {
  applyUsageEvent,
  runTurn,
  createLaunchPolicy,
  createTurnUsage,
  errorText,
  type CollectedTurn,
  type LaunchTarget,
  type TurnUsageAccumulator,
  retryingLostSession,
} from "./launch-policy.js";
import type { NativeVaultService } from "./native-vault.js";
import type { PromptBuilder } from "./prompt-builder.js";
import type { StageLogger } from "./runtime-log.js";
import {
  turnReference,
  type TurnFailure,
  type TurnFailures,
  type TurnFailureStage,
} from "./turn-failure.js";
import {
  buildTurnDeltaPrefix,
  listMissedMessages,
  type DynamicContextSnapshot,
} from "./session-context.js";
import type { HarnessSessionCoordinator, OpenSessionMetadata } from "./session-coordinator.js";
import {
  createTurnWatchdog,
  DEFAULT_TURN_IDLE_TIMEOUT_MS,
  DEFAULT_TURN_TOOL_IDLE_TIMEOUT_MS,
  DEFAULT_TURN_TOOL_TIMEOUT_MS,
  TurnTimeoutError,
  type TurnWatchdog,
} from "./turn-watchdog.js";
import { provenanceTag, queuedOrigin, type HandoffProvenance } from "../turn-privacy.js";
import type { createWorkspaceFileStore } from "./workspace-files.js";

type LaunchPolicy = ReturnType<typeof createLaunchPolicy>;
type WorkspaceFileStore = ReturnType<typeof createWorkspaceFileStore>;

export interface HarnessTurnUsage {
  botId: string;
  runId?: string | null;
  model?: string | null;
  source: UsageSource;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  cost?: UsageCost;
  contextTokens?: number | null;
  contextWindow?: number | null;
}

export type Terminal = Extract<HarnessEvent, { type: "turn.completed" | "turn.failed" }>;
export type Outcome = Extract<RuntimeEvent["kind"], "completed" | "failed" | "interrupted">;
export type PendingQuestion = {
  providerId: string;
  request: AttentionRequest;
  answering?: boolean;
};

export type ActiveTurn = {
  bot: ManagedBotRecord;
  item: QueueItem;
  runId: string;
  promptSeq: number;
  lastWrittenSeq: number;
  after: string | null;
  messages: Message[];
  reply: Message;
  handoffOrigin?: MessageOrigin;
  handoffDepth: number;
  toolDispatched?: boolean;
  rawText: string;
  rawReasoning: string;
  sentFirstText?: boolean;
  redactStream?: ((rawText: string) => string) | undefined;
  progressSeq: number;
  emittedProgressPrefix: string;
  lastProgress?: { id: string; rawText: string } | undefined;
  /** How the current attempt was launched. */
  target?: LaunchTarget;
  /** An interim row whose text became the reply, removed when the reply is saved. */
  promotedProgressId?: string;
  usage: TurnUsageAccumulator;
  usageFlushed: boolean;
  tools: LiveTools;
  artifacts: Map<string, FileRef>;
  unattachedArtifacts: Set<string>;
  /** Completed tool rows whose immediate persistence failed and must be retried at close. */
  unsavedRows?: Map<string, Message>;
  /** Set once a user answer was accepted by the live session; replay would drop the answer. */
  answeredQuestion?: boolean;
  questions: Map<string, PendingQuestion>;
  /** The approvals this turn is waiting on. */
  approvals: Set<string>;
  /** What was asked by each question that closed without an answer, to tell the person. */
  unanswered: string[];
  activity: Activity;
  terminal?: Terminal;
  stopping?: boolean;
  steering?: { requestId: string; promise: Promise<SubmissionReceipt> } | undefined;
  driver: HarnessDriver;
  model: string;
  sessionId?: string;
  fallbackAttempted?: boolean;
  resumedSession?: boolean;
  resumeFallbackAttempted?: boolean;
  syncedSnapshot?: DynamicContextSnapshot;
  watchdog?: TurnWatchdog;
};

export type GroupTurn = {
  runId: string;
  promptSeq: number;
  onEvent?: ((event: HarnessEvent) => void) | undefined;
};

const HANDOFF_DEPTH_RE = /^handoff:d(\d+):/;

export const userMessageId = (item: { id: string }) => `harness-user-${item.id}`;

/** The parts of `SessionAccess` a caller of unattended work decides. */
export type WorkAccess = Pick<SessionAccess, "mayAct" | "ownerOnly">;

/** A handoff carries, in its request ID, whether the sending work was allowed to act. */
export const handoffRequestId = (depth: number, mayAct: boolean, provenance: HandoffProvenance) =>
  `handoff:d${depth}:${mayAct ? "act:" : ""}${provenanceTag(provenance)}${randomUUID()}`;
const ACTING_HANDOFF_RE = /^handoff:d\d+:act:/;

export function parseHandoffDepth(requestId: string): number {
  const match = HANDOFF_DEPTH_RE.exec(requestId);
  if (!match?.[1]) return 1;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isFinite(parsed) && parsed >= 1 ? parsed : 1;
}

function stripLeadingBlankLines(text: string): string {
  const stripped = text.replace(/^(?:[ \t]*\r?\n)+/, "");
  return stripped.trim() ? stripped : "";
}

function stripEmittedProgressPrefix(text: string, prefix: string): string {
  if (!prefix) return text;
  let result = text;
  if (result.startsWith(prefix)) {
    result = result.slice(prefix.length);
  } else {
    const trimmedPrefix = prefix.trimStart();
    if (trimmedPrefix && result.startsWith(trimmedPrefix)) {
      result = result.slice(trimmedPrefix.length);
    }
  }
  return stripLeadingBlankLines(result);
}

const nowIso = () => new Date().toISOString();
const MAX_SAVE_RETRY_MS = 60_000;

export interface TurnEngineOptions {
  store: Store;
  runtimeId: string;
  eventPrefix: string;
  coordinator: HarnessSessionCoordinator<ActiveTurn>;
  groupCoordinator: HarnessSessionCoordinator<GroupTurn>;
  launchPolicy: LaunchPolicy;
  workspaceFiles: WorkspaceFileStore;
  promptBuilder: PromptBuilder;
  nativeVault: NativeVaultService;
  prepareMcpServersFor: (
    bot: ManagedBotRecord,
    access: { mayAct: boolean },
  ) => Promise<HarnessMcpServerSpec[]>;
  getBot: (botId: string) => ManagedBotRecord | undefined;
  isClosed: () => boolean;
  isDeleting: (botId: string) => boolean;
  backgroundMaintenance: boolean;
  scheduleMaintenance: (botId: string, opts?: { forceFlush?: boolean }) => void;
  trackPreparation: <T>(botId: string, work: Promise<T>) => Promise<T>;
  version: (botId: string) => string;
  changed: (botId: string, ...args: Parameters<ConversationListener>) => void;
  structural: (botId: string, turn?: ActiveTurn, urgent?: boolean) => void;
  notifyTurnFollowers: (botId: string) => void;
  rosterChanged: () => void;
  onTurnUsage?: ((entry: HarnessTurnUsage) => void) | undefined;
  logStage: StageLogger;
  failures: TurnFailures;
  /** Silence allowed in an interactive turn with no tool running. Default 12 minutes; 0 disables. */
  idleTimeoutMs?: number | undefined;
}

const RECORD_KEEPING_PROMPT =
  "You keep records for a household assistant. Do exactly what the message asks and answer only in the form it asks for. You have no tools.";

export function createTurnEngine({
  store,
  runtimeId,
  eventPrefix,
  coordinator,
  groupCoordinator,
  launchPolicy,
  workspaceFiles,
  promptBuilder,
  nativeVault,
  prepareMcpServersFor,
  getBot,
  isClosed,
  isDeleting,
  backgroundMaintenance,
  scheduleMaintenance,
  trackPreparation,
  version,
  changed,
  structural,
  notifyTurnFollowers,
  rosterChanged,
  onTurnUsage,
  logStage,
  failures,
  idleTimeoutMs = DEFAULT_TURN_IDLE_TIMEOUT_MS,
}: TurnEngineOptions) {
  const collectedTurns = new Map<string, CollectedTurn>();
  /** Turns that ended but are not saved yet, by assistant. */
  const unsaved = new Map<
    string,
    { kind: Outcome; runId: string; endedAt: string; save: () => void }
  >();
  const retries = new Map<string, { delay: number; timer?: ReturnType<typeof setTimeout> }>();
  /** Assistants a person asked to send now, kept while a failed write holds that up. */
  const askedFor = new Set<string>();
  const eventId = (runId: string) =>
    runId.startsWith(eventPrefix) ? runId : `${eventPrefix}${runId}`;
  const active = (botId: string) => coordinator.active(botId);

  function activity(bot: Pick<ManagedBotRecord, "id" | "harness">): Activity {
    const current = active(bot.id);
    if (current) return { ...current.activity };
    if (isClosed() || !launchPolicy.driverFor(bot)) return { state: "disconnected" };
    const held = unsaved.get(bot.id);
    if (held) {
      return {
        state: held.kind === "interrupted" ? "interrupted" : "failed",
        runId: held.runId,
        updatedAt: held.endedAt,
        reference: turnReference(held.runId),
      };
    }
    const last = store.queue.latestSettlement(bot.id);
    if (last?.status === "interrupted") {
      const runId = last.runId ?? undefined;
      const outcome = runId && store.events.runOutcome(bot.id, runId);
      return {
        state: outcome === "failed" ? "failed" : "interrupted",
        ...(runId !== undefined ? { runId } : {}),
        ...(runId && { reference: turnReference(runId) }),
        updatedAt: new Date(last.at).toISOString(),
      };
    }
    return { state: "idle" };
  }

  function redactText(botId: string, text: string): string {
    return text ? store.secrets.redactForBot(botId, text) : text;
  }

  function recordOutcome(
    bot: ManagedBotRecord,
    runId: string,
    kind: Outcome,
    sessionId?: string,
    body?: string,
  ) {
    const title = outcomeTitle(kind, bot.name);
    const event: RuntimeEvent = {
      id: eventId(runId),
      botId: bot.id,
      runId,
      ...(sessionId !== undefined ? { sessionId } : {}),
      kind,
      title,
      ...(body !== undefined ? { body: redactText(bot.id, body) } : {}),
      occurredAt: nowIso(),
    };
    store.events.recordEvents([event], store.events.cursor(runtimeId), runtimeId);
  }

  function append(botId: string, rows: Message[]): number | undefined {
    if (!rows.length) return undefined;
    const redacted = rows.map((row) => ({
      ...row,
      text: redactText(botId, row.text),
      ...(row.reasoning !== undefined ? { reasoning: redactText(botId, row.reasoning) } : {}),
      ...(row.toolCall
        ? {
            toolCall: {
              ...row.toolCall,
              ...(row.toolCall.arguments !== undefined
                ? { arguments: redactText(botId, row.toolCall.arguments) }
                : {}),
              ...(row.toolCall.result !== undefined
                ? { result: redactText(botId, row.toolCall.result) }
                : {}),
              ...(row.toolCall.error !== undefined
                ? { error: redactText(botId, row.toolCall.error) }
                : {}),
            },
          }
        : {}),
    }));
    store.transcripts.appendMessages(botId, redacted, runtimeId);
    return store.transcripts.messageSeq(botId, rows.at(-1)!.id);
  }

  function appendForTurn(turn: ActiveTurn, rows: Message[]) {
    const seq = append(turn.bot.id, rows);
    if (seq !== undefined && seq > turn.lastWrittenSeq) turn.lastWrittenSeq = seq;
  }

  function persistTurnRow(turn: ActiveTurn, message: Message) {
    const unsavedRows = (turn.unsavedRows ??= new Map());
    unsavedRows.set(message.id, message);
    appendForTurn(turn, [message]);
    unsavedRows.delete(message.id);
  }

  const sourceOf = (turn: ActiveTurn): UsageSource =>
    turn.item.senderId.startsWith("bot:") ? "handoff" : "chat";

  function emitTurnUsage(
    botId: string,
    source: UsageSource,
    runId: string | null,
    model: string | null,
    usage: TurnUsageAccumulator,
  ) {
    if (!usage.reported) return;
    const entry: HarnessTurnUsage = {
      botId,
      runId,
      model,
      source,
      inputTokens: usage.inputTokens,
      cachedInputTokens: usage.cachedInputTokens,
      outputTokens: usage.outputTokens,
      ...(usage.cost !== undefined ? { cost: usage.cost } : {}),
      contextTokens: usage.contextTokens ?? null,
      contextWindow: usage.contextWindow ?? null,
    };
    if (!isDeleting(botId) && getBot(botId)) {
      try {
        store.usage.recordTurnUsage(entry);
      } catch (error) {
        logStage("warn", { botId, stage: "usage.record", error }, "Failed to record turn usage");
      }
    }
    if (!onTurnUsage) return;
    try {
      onTurnUsage(entry);
    } catch (error) {
      logStage("warn", { botId, stage: "usage.hook", error }, "Turn usage hook failed");
    }
  }

  function toolMessage(turn: ActiveTurn, toolCall: ToolCall, matchedFiles?: FileRef[]): Message {
    const createdAt = toolCall.startedAt ?? toolCall.completedAt;
    return {
      id: `harness-tool-${turn.runId}-${toolCall.id}`,
      role: "tool",
      runId: turn.runId,
      text: toolCall.result ?? toolCall.error ?? "",
      toolName: toolCall.name,
      toolCall,
      ...(matchedFiles?.length ? { files: matchedFiles } : {}),
      ...(turn.handoffOrigin && { origin: turn.handoffOrigin }),
      ...(createdAt !== undefined ? { createdAt } : {}),
    };
  }

  /**
   * What a running turn is doing once it has begun: held by a question or a secure request
   * ("blocked"), held by an approval ("waiting"), or working.
   */
  function showWhoItWaitsFor(turn: ActiveTurn) {
    turn.activity.state =
      turn.questions.size || nativeVault.hasPending(turn.bot.id)
        ? "blocked"
        : turn.approvals.size
          ? "waiting"
          : "working";
  }

  /** An approval belongs to whatever turn is running, as the tool that asks for it holds that turn open. */
  const unwatchApprovals = store.confirmations.onChange(({ id, botId, status }) => {
    const turn = active(botId);
    if (!turn || turn.stopping || isClosed()) return;
    if (status === "pending") turn.approvals.add(id);
    else if (!turn.approvals.delete(id)) return;
    showWhoItWaitsFor(turn);
    structural(botId, undefined, true);
    rosterChanged();
  });

  const isAwaitingHuman = (turn: ActiveTurn) =>
    turn.questions.size > 0 ||
    nativeVault.hasPending(turn.bot.id) ||
    store.confirmations.listPendingForBots([turn.bot.id], 1).length > 0;

  function failureOf(turn: ActiveTurn, stage: TurnFailureStage, reason: string): TurnFailure {
    return {
      botId: turn.bot.id,
      runId: turn.runId,
      driver: turn.driver.id,
      model: turn.model ?? turn.bot.model,
      credentialId: turn.target?.credentialId,
      stage,
      reason,
    };
  }

  function onTurnTimeout(turn: ActiveTurn, expired: TurnTimeoutError) {
    const botId = turn.bot.id;
    if (isClosed() || turn.stopping || active(botId) !== turn) return;
    turn.stopping = true;
    failures.turn(failureOf(turn, "timeout", expired.message));
    const session = turn.sessionId ? coordinator.session(botId) : undefined;
    if (session) {
      try {
        void Promise.resolve(session.interrupt(turn.runId)).catch((error: unknown) => {
          logStage(
            "warn",
            { botId, stage: "turn.idle_timeout.interrupt", error },
            "Failed to interrupt idle harness turn",
          );
        });
      } catch (error: unknown) {
        logStage(
          "warn",
          { botId, stage: "turn.idle_timeout.interrupt", error },
          "Failed to interrupt idle harness turn",
        );
      }
    }
    finish(turn, "interrupted", "The harness stopped responding during the reply.");
    void coordinator.retireSession(botId).catch((error: unknown) => {
      logStage(
        "warn",
        { botId, stage: "turn.idle_timeout.retire", error },
        "Failed to retire idle harness session",
      );
    });
  }

  function watchTurn(turn: ActiveTurn) {
    if (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs <= 0) return;
    turn.watchdog = createTurnWatchdog({
      limits: {
        idleMs: idleTimeoutMs,
        toolIdleMs: DEFAULT_TURN_TOOL_IDLE_TIMEOUT_MS,
        toolMs: DEFAULT_TURN_TOOL_TIMEOUT_MS,
      },
      isWaiting: () => isAwaitingHuman(turn),
      onExpire: (expired) => onTurnTimeout(turn, expired),
    });
  }

  function unansweredNote(turn: ActiveTurn): Message {
    const asked = turn.unanswered.map((question) => `"${excerpt(question, 200)}"`).join(" and ");
    return {
      id: `harness-unanswered-${turn.runId}`,
      runId: turn.runId,
      role: "system",
      text: `The assistant stopped waiting for an answer to ${asked}. If it still matters, send your answer as a message.`,
      ...(turn.handoffOrigin && { origin: turn.handoffOrigin }),
      createdAt: nowIso(),
    };
  }

  /** Closes a question that can no longer be answered. */
  function dropQuestion(turn: ActiveTurn, id: string): boolean {
    const pending = turn.questions.get(id);
    if (!pending) return false;
    turn.questions.delete(id);
    turn.unanswered.push(pending.request.detail ?? pending.request.title);
    if (turn.activity.state === "blocked") showWhoItWaitsFor(turn);
    return true;
  }

  /** The rows that close a turn: the reply, and any tool that never reported a result. */
  function closingRows(turn: ActiveTurn, kind: Outcome) {
    const botId = turn.bot.id;
    // Flush held-back trailing non-secret text only on normal completion; interrupted or failed turns
    // keep withheld trailing prefixes out of the transcript so a cut-off secret prefix is never saved.
    turn.reply.text =
      kind === "completed"
        ? redactText(botId, turn.rawText)
        : store.secrets.redactStreamForBot(botId, turn.rawText);
    if (turn.rawReasoning) {
      turn.reply.reasoning =
        kind === "completed"
          ? redactText(botId, turn.rawReasoning)
          : store.secrets.redactStreamForBot(botId, turn.rawReasoning);
    }
    const remainingArtifacts = [...turn.unattachedArtifacts]
      .map((artifactId) => turn.artifacts.get(artifactId))
      .filter((file): file is FileRef => file !== undefined);
    turn.unattachedArtifacts.clear();
    const fallbackFiles = remainingArtifacts.length
      ? remainingArtifacts
      : !turn.reply.text && !turn.reply.reasoning && turn.artifacts.size
        ? [...turn.artifacts.values()]
        : [];
    const replyFiles = fallbackFiles.length
      ? [
          ...new Map(
            [...(turn.reply.files ?? []), ...fallbackFiles].map((file) => [file.id, file]),
          ).values(),
        ]
      : turn.reply.files;
    const reply: Message = {
      ...turn.reply,
      id: `harness-reply-${turn.runId}`,
      ...(replyFiles?.length ? { files: replyFiles } : {}),
    };
    const unsavedRows = turn.unsavedRows ? [...turn.unsavedRows.values()] : [];
    const unsavedIds = new Set(unsavedRows.map(({ id }) => id));
    const unfinishedTools = [...turn.tools.values()]
      .filter(({ status }) => status === "running")
      .map((tool) =>
        toolMessage(turn, {
          ...tool,
          status: "failed",
          completedAt: nowIso(),
          error: "Tool execution ended before it reported a result.",
        }),
      )
      .filter(({ id }) => !unsavedIds.has(id));
    const rows = [
      ...unsavedRows,
      ...unfinishedTools,
      ...(reply.text || reply.reasoning || reply.files?.length ? [reply] : []),
      // A failed or interrupted reply already says that it stopped.
      ...(kind === "completed" && turn.unanswered.length ? [unansweredNote(turn)] : []),
    ];
    return { rows, excerpt: reply.text ? excerpt(reply.text, 240) : undefined };
  }

  /**
   * Only a completed turn proves the live session took in this turn's memory, task, and
   * missed-message deltas. A failed or interrupted one leaves them to be sent again.
   */
  function markTurnSynced(turn: ActiveTurn) {
    const botId = turn.bot.id;
    // The watermark stops below the first row that landed mid-turn from outside the turn,
    // such as a routine delivery, so the next turn still replays it; this turn's own rows
    // above the watermark are skipped by run ID instead.
    // A fallback session advances in memory only and is never persisted for resume.
    const outOfBandSeq = store.transcripts.firstOutOfBandSeq(
      botId,
      turn.promptSeq,
      turn.lastWrittenSeq,
      turn.runId,
    );
    const hasMidTurnOutOfBand = outOfBandSeq !== null;
    const syncedSeq = hasMidTurnOutOfBand
      ? Math.min(turn.lastWrittenSeq, outOfBandSeq - 1)
      : turn.lastWrittenSeq;
    // Keep only the run IDs that still own rows above the new watermark; the rest can no
    // longer be replayed, so they would only grow the saved session.
    const live = coordinator.liveInfo(botId);
    const watermark = Math.max(live?.lastSeq ?? 0, syncedSeq);
    const candidates = hasMidTurnOutOfBand ? [...(live?.seenRunIds ?? []), turn.runId] : [];
    const seenRunIds = candidates.length
      ? store.transcripts.runIdsAfterSeq(botId, watermark, candidates)
      : [];
    coordinator.markSynced(botId, {
      lastSeq: syncedSeq,
      ...(turn.syncedSnapshot?.memoryHash !== undefined
        ? { memoryHash: turn.syncedSnapshot.memoryHash }
        : {}),
      ...(turn.syncedSnapshot?.tasksHash !== undefined
        ? { tasksHash: turn.syncedSnapshot.tasksHash }
        : {}),
      seenRunIds,
      persist: !turn.fallbackAttempted,
    });
  }

  /** Everything a finished turn writes, saved together so it can be tried again as a whole. */
  function closingWrites(turn: ActiveTurn, kind: Outcome, reason?: string, crashed = false) {
    const botId = turn.bot.id;
    let closing: ReturnType<typeof closingRows> | undefined;
    return () => {
      const { rows, excerpt: body } = (closing ??= closingRows(turn, kind));
      store.transaction(() => {
        if (turn.promotedProgressId) {
          store.transcripts.deleteMessage(botId, turn.promotedProgressId);
        }
        appendForTurn(turn, rows);
        recordOutcome(
          turn.bot,
          turn.runId,
          kind,
          turn.sessionId,
          kind === "completed" ? body : undefined,
        );
        if (crashed) store.queue.markRunningInterrupted(botId);
        else if (kind === "completed") store.queue.complete(botId, turn.item.id);
        else store.queue.fail(botId, turn.item.id, reason ?? "The harness turn ended.");
      });
      turn.unsavedRows?.clear();
      if (kind !== "completed") return;
      try {
        markTurnSynced(turn);
      } catch (error) {
        logStage("warn", { botId, stage: "turn.sync", error }, "Failed to save the session state");
      }
    };
  }

  /** Retries a failed save or claim, a little later each time. */
  function retryLater(botId: string) {
    const previous = retries.get(botId);
    if (previous?.timer || isClosed()) return;
    const delay = Math.min((previous?.delay ?? 500) * 2, MAX_SAVE_RETRY_MS);
    const timer = setTimeout(() => {
      retries.set(botId, { delay });
      drain(botId);
    }, delay);
    timer.unref?.();
    retries.set(botId, { delay, timer });
  }

  /** Saves a finished turn that is still waiting. False while it still cannot be saved. */
  function saveOutcome(botId: string): boolean {
    const held = unsaved.get(botId);
    if (!held) return true;
    try {
      held.save();
    } catch (error) {
      logStage("error", { botId, stage: "turn.save", error }, "Failed to save a finished turn");
      retryLater(botId);
      return false;
    }
    unsaved.delete(botId);
    return true;
  }

  function finish(turn: ActiveTurn, kind: Outcome, reason?: string, crashed = false) {
    const botId = turn.bot.id;
    if (active(botId) !== turn) return;
    turn.watchdog?.stop();
    turn.redactStream = undefined;
    // The turn is always released. A save that fails holds the queue until it succeeds.
    unsaved.set(botId, {
      kind,
      runId: turn.runId,
      endedAt: nowIso(),
      save: closingWrites(turn, kind, reason, crashed),
    });
    saveOutcome(botId);
    try {
      nativeVault.cancelPending(botId);
    } catch (error) {
      logStage("warn", { botId, stage: "turn.cancel_pending", error }, "Failed to close requests");
    }
    coordinator.release(botId, turn);
    if (!turn.usageFlushed) {
      turn.usageFlushed = true;
      emitTurnUsage(botId, sourceOf(turn), turn.runId, turn.model, turn.usage);
    }
    changed(botId);
    rosterChanged();
    if (kind === "completed" && backgroundMaintenance && !turn.fallbackAttempted)
      scheduleMaintenance(botId);
    // `drain` holds the queue after an interrupted reply and after two failures in a row.
    queueMicrotask(() => drain(botId));
  }

  /**
   * Settles claimed messages that no turn is running, left by an exit or a fault: from the outcome
   * if one was saved, and as interrupted if not.
   */
  function settleLeftovers(bot: ManagedBotRecord) {
    for (const item of store.queue.list(bot.id).filter(({ status }) => status === "running")) {
      const runId = store.queue.byRequestId(item.requestId)?.runId;
      const outcome = runId && store.events.runOutcome(bot.id, runId);
      if (outcome === "completed") store.queue.complete(bot.id, item.id);
      else {
        if (runId && !outcome) {
          failures.turn({
            botId: bot.id,
            runId,
            driver: bot.harness,
            model: bot.model,
            stage: "restart",
            reason: "The server stopped during the reply.",
          });
          recordOutcome(bot, runId, "interrupted");
        }
        store.queue.markRunningInterrupted(bot.id);
      }
    }
  }

  function toolTurn(botId: string, sessionKey?: string) {
    const current = active(botId);
    if (sessionKey === undefined) return current;
    const collected = collectedTurns.get(sessionKey);
    if (collected?.botId === botId) return collected;
    if (
      current?.sessionId === sessionKey &&
      !current.stopping &&
      coordinator.session(botId)?.id === sessionKey
    )
      return current;
    return undefined;
  }

  function recordArtifact(input: {
    botId: string;
    sessionKey?: string;
    scheduled?: boolean;
    file: FileRef;
  }) {
    const collected = input.sessionKey && collectedTurns.get(input.sessionKey);
    if (collected && collected.botId === input.botId) {
      const list = collected.files;
      if (!list.some(({ id }) => id === input.file.id)) list.push(input.file);
      return;
    }
    const turn = active(input.botId);
    if (!turn || turn.stopping) return;
    // Bot-to-bot handoff turns run on the active session with `scheduled: true`, so match by
    // `sessionKey` rather than rejecting `scheduled: true`. Require a matching `sessionId`
    // whenever `sessionKey` is present so pooled group sessions never attach to a chat turn.
    if (input.sessionKey) {
      if (!turn.sessionId || turn.sessionId !== input.sessionKey) return;
    } else if (input.scheduled === true) {
      return;
    }
    if (!turn.artifacts.has(input.file.id)) {
      turn.artifacts.set(input.file.id, input.file);
      turn.unattachedArtifacts.add(input.file.id);
    }
  }

  // A driver can reject startTurn even after work has run. Apply the same guard to
  // rejected starts, terminal errors and resume recovery, including out-of-band MCP effects.
  function canRetry(turn: ActiveTurn) {
    return (
      !turn.rawText &&
      !turn.tools.size &&
      !turn.progressSeq &&
      !turn.toolDispatched &&
      !turn.artifacts.size &&
      !turn.questions.size &&
      !turn.answeredQuestion &&
      !turn.approvals.size &&
      !turn.unanswered.length &&
      !turn.steering &&
      // A replacement session would receive only the original, uncorrected request.
      !turn.messages.some((message) => message.steered)
    );
  }

  function restartAttempt(turn: ActiveTurn, reason: string, target?: LaunchTarget) {
    emitTurnUsage(turn.bot.id, sourceOf(turn), turn.runId, turn.model, turn.usage);
    turn.rawText = "";
    turn.rawReasoning = "";
    turn.lastProgress = undefined;
    turn.usage = createTurnUsage();
    delete turn.reply.reasoning;
    turn.activity.state = "thinking";
    turn.watchdog?.restart();
    void trackPreparation(
      turn.bot.id,
      coordinator
        .retireSession(turn.bot.id)
        .catch((error: unknown) => {
          logStage(
            "warn",
            { botId: turn.bot.id, stage: "session.retire", error },
            `Failed to retire session during ${reason}`,
          );
        })
        .then(() => {
          if (!isClosed() && active(turn.bot.id) === turn && !turn.stopping)
            return prepareTurn(turn, target);
          return undefined;
        }),
    );
  }

  /**
   * Retries a turn on a fresh session with history when its resumed session failed before any
   * output. `driverResumeFailed` covers a session the coordinator sees as live whose driver had
   * to resume the provider session itself (such as Antigravity's hidden respawn) and failed.
   */
  function tryResumeFallback(turn: ActiveTurn, driverResumeFailed = false): boolean {
    if (
      isClosed() ||
      turn.stopping ||
      !(turn.resumedSession || driverResumeFailed) ||
      turn.resumeFallbackAttempted ||
      !canRetry(turn)
    ) {
      return false;
    }
    turn.resumeFallbackAttempted = true;
    turn.resumedSession = false;
    restartAttempt(turn, "resume fallback");
    return true;
  }

  function tryFallback(turn: ActiveTurn, failureMessage?: string): boolean {
    if (isClosed() || turn.stopping) return false;
    const target = launchPolicy.fallbackAfterFailure(
      turn.bot,
      failureMessage,
      Boolean(turn.fallbackAttempted),
    );
    if (!target || !canRetry(turn)) return false;
    turn.fallbackAttempted = true;
    restartAttempt(turn, "fallback", target);
    return true;
  }

  function terminal(turn: ActiveTurn, event: Terminal) {
    if (turn.stopping) return;
    if (
      event.type === "turn.completed" &&
      (turn.steering ||
        // An answer on its way to the harness was not late.
        (event.stopReason !== "error" &&
          event.stopReason !== "interrupted" &&
          [...turn.questions.values()].some(({ answering }) => answering)))
    ) {
      turn.terminal = event;
      return;
    }
    if (event.type === "turn.failed" || event.stopReason === "error") {
      const reason = event.type === "turn.failed" ? event.message : undefined;
      const failure = failureOf(turn, "provider", reason || "The harness reported a turn failure.");
      failures.attempt(failure);
      const resumeFailed = event.type === "turn.failed" && event.resumeFailed === true;
      if (tryResumeFallback(turn, resumeFailed)) return;
      // The provider refuses this conversation from now on, so the next turn must not go on with it.
      if (resumeFailed)
        void trackPreparation(
          turn.bot.id,
          coordinator.retireSession(turn.bot.id).catch((error: unknown) => {
            logStage(
              "warn",
              { botId: turn.bot.id, stage: "session.retire", error },
              "Failed to retire a refused session",
            );
          }),
        );
      const failureMessage = event.type === "turn.failed" ? event.message : undefined;
      if (tryFallback(turn, failureMessage)) return;
      failures.turn(failure);
      finish(turn, "failed", "The harness reported a turn failure.");
    } else if (event.stopReason === "interrupted") {
      finish(turn, "interrupted", "The harness interrupted the reply.");
    } else {
      if (!turn.fallbackAttempted) launchPolicy.clearPrimaryCooldown(turn.bot);
      if (event.text !== undefined) {
        turn.rawText = stripEmittedProgressPrefix(event.text, turn.emittedProgressPrefix);
      } else if (turn.emittedProgressPrefix) {
        turn.rawText = stripLeadingBlankLines(turn.rawText);
      }
      // If the assistant wrote its full answer before a final tool call (e.g. file_share or
      // memory_propose) and emitted no text afterward, promote that last interim line into the
      // canonical reply so Talk, session replay, deliverables, and transcripts do not lose it.
      if (!turn.rawText.trim() && turn.lastProgress) {
        const promoted = turn.lastProgress;
        turn.lastProgress = undefined;
        turn.rawText = promoted.rawText.trim();
        turn.promotedProgressId = promoted.id;
        const idx = turn.messages.findIndex((message) => message.id === promoted.id);
        if (idx >= 0) turn.messages.splice(idx, 1);
      }
      // A harness that has ended its reply holds no question, so waiting would never end.
      for (const id of [...turn.questions.keys()]) dropQuestion(turn, id);
      finish(turn, "completed");
    }
  }

  /** A session listener that reports its own failures, so none reaches the driver. */
  function listenFor(botId: string) {
    return (turn: ActiveTurn | undefined, event: HarnessEvent) => {
      try {
        onEvent(botId, turn, event);
      } catch (error) {
        logStage(
          "error",
          { botId, stage: "turn.event", error },
          "Failed to handle a harness event",
        );
        // The driver sends nothing after a closing event, so a fault while handling one must still release the turn.
        if (
          turn &&
          active(botId) === turn &&
          (event.type === "turn.completed" ||
            event.type === "turn.failed" ||
            event.type === "session.closed")
        )
          finish(
            turn,
            event.type === "session.closed" ? "interrupted" : "failed",
            event.type === "session.closed"
              ? "The harness session closed during the reply."
              : "The harness reported a turn failure.",
            event.type === "session.closed" ? event.unexpected : undefined,
          );
      }
    };
  }

  function onEvent(botId: string, turn: ActiveTurn | undefined, event: HarnessEvent) {
    if (event.type === "session.closed") {
      // A CLI can refuse its sign-in by exiting, before any retry or fallback takes the turn over.
      if (turn && event.unexpected && event.reason)
        failures.attempt(failureOf(turn, "session_closed", event.reason));
      if (turn && event.unexpected && tryResumeFallback(turn)) return;
      if (turn && event.unexpected && canRetry(turn) && tryFallback(turn, event.reason)) return;
      if (turn && event.unexpected && active(botId) === turn && !turn.stopping) {
        const reason = event.reason || "The harness session closed during the reply.";
        failures.turn(failureOf(turn, "session_closed", reason));
      }
      if (turn)
        finish(
          turn,
          "interrupted",
          "The harness session closed during the reply.",
          event.unexpected,
        );
      return;
    }
    if (!turn || turn.stopping) return;
    turn.watchdog?.observe(event);
    switch (event.type) {
      case "turn.started":
        // startTurn can emit this synchronously. The runtime has already published its start.
        return;
      case "text.delta":
      case "reasoning.delta": {
        // Keep raw accumulation private and hold back trailing prefixes of known secrets before publishing over SSE.
        turn.redactStream ??= store.secrets.streamRedactor(botId);
        let firstText = false;
        if (event.type === "text.delta") {
          turn.rawText += event.delta;
          turn.reply.text = turn.redactStream(turn.rawText);
          if (!turn.sentFirstText && /\S/.test(turn.reply.text)) {
            turn.sentFirstText = true;
            firstText = true;
          }
        } else {
          turn.rawReasoning += event.delta;
          turn.reply.reasoning = turn.redactStream(turn.rawReasoning);
        }
        showWhoItWaitsFor(turn);
        changed(botId, "inflight", undefined, firstText);
        return;
      }
      case "tool.started": {
        if (turn.rawText.trim()) {
          const progressMessage: Message = {
            id: `harness-progress-${turn.runId}-${turn.progressSeq}`,
            runId: turn.runId,
            role: "assistant",
            interim: true,
            text: redactText(botId, turn.rawText).trim(),
            ...(turn.handoffOrigin && { origin: turn.handoffOrigin }),
            createdAt: nowIso(),
          };
          turn.messages.push(progressMessage);
          appendForTurn(turn, [progressMessage]);
          turn.lastProgress = { id: progressMessage.id, rawText: turn.rawText };
          turn.emittedProgressPrefix += turn.rawText;
          turn.progressSeq += 1;
          turn.rawText = "";
          turn.reply.text = "";
        }
        turn.tools.set({
          id: event.callId,
          name: event.name,
          ...(event.arguments !== undefined
            ? { arguments: redactText(botId, event.arguments) }
            : {}),
          status: "running",
          startedAt: nowIso(),
          ...(turn.handoffOrigin && { origin: turn.handoffOrigin }),
        });
        showWhoItWaitsFor(turn);
        structural(botId, turn);
        return;
      }
      case "tool.completed": {
        const previousTool = turn.tools.get(event.callId);
        const tool: ToolCall = {
          ...(previousTool?.arguments !== undefined ? { arguments: previousTool.arguments } : {}),
          ...(previousTool?.startedAt !== undefined ? { startedAt: previousTool.startedAt } : {}),
          ...(previousTool?.compacted !== undefined ? { compacted: previousTool.compacted } : {}),
          id: event.callId,
          name: event.name,
          status: event.error ? "failed" : "completed",
          ...(event.output !== undefined ? { result: redactText(botId, event.output) } : {}),
          ...(event.error !== undefined ? { error: redactText(botId, event.error) } : {}),
          completedAt: nowIso(),
          ...(turn.handoffOrigin
            ? { origin: turn.handoffOrigin }
            : previousTool?.origin !== undefined
              ? { origin: previousTool.origin }
              : {}),
        };
        turn.tools.set(tool);
        const matchedFiles: FileRef[] = [];
        if (turn.unattachedArtifacts.size) {
          const output = event.output ?? tool.result ?? "";
          for (const artifactId of [...turn.unattachedArtifacts]) {
            if (output.includes(artifactId)) {
              const file = turn.artifacts.get(artifactId);
              if (file) matchedFiles.push(file);
              turn.unattachedArtifacts.delete(artifactId);
            }
          }
        }
        const messageId = `harness-tool-${turn.runId}-${tool.id}`;
        const previous = turn.messages.findIndex(({ id }) => id === messageId);
        const existingFiles = previous >= 0 ? turn.messages[previous]?.files : undefined;
        const attachedFiles = matchedFiles.length
          ? [
              ...new Map(
                [...(existingFiles ?? []), ...matchedFiles].map((file) => [file.id, file]),
              ).values(),
            ]
          : existingFiles;
        const message = toolMessage(turn, tool, attachedFiles);
        if (previous < 0) turn.messages.push(message);
        else turn.messages[previous] = message;
        persistTurnRow(turn, message);
        structural(botId, turn);
        return;
      }
      case "question.asked": {
        const id = `${turn.runId}:${event.requestId}`;
        if (turn.questions.has(id)) return;
        turn.questions.set(id, {
          providerId: event.requestId,
          request: {
            id,
            kind: "clarify",
            title: redactText(botId, event.title ?? "Question"),
            detail: redactText(botId, event.prompt),
            questions: event.questions.map(({ id, question, options, multiple }) => {
              const redactedOptions = options?.map((option) => redactText(botId, option));
              const recommended = recommendedOption(redactedOptions);
              return {
                id,
                prompt: redactText(botId, question),
                ...(redactedOptions !== undefined ? { options: redactedOptions } : {}),
                ...(recommended !== undefined ? { recommended } : {}),
                ...(multiple !== undefined ? { multiple } : {}),
              };
            }),
          },
        });
        showWhoItWaitsFor(turn);
        // Question cards require an immediate conversation refetch even if the stream supports live turn rows.
        structural(botId, undefined, true);
        rosterChanged();
        return;
      }
      case "question.dropped":
        if (!dropQuestion(turn, `${turn.runId}:${event.requestId}`)) return;
        structural(botId, undefined, true);
        rosterChanged();
        if (turn.terminal) terminal(turn, turn.terminal);
        return;
      case "turn.completed":
      case "turn.failed":
        terminal(turn, event);
        return;
      case "usage.reported":
        applyUsageEvent(turn.usage, event);
        return;
      case "turn.waiting":
        yieldToPerson(botId);
        return;
      case "session.ready":
      // The session coordinator forgets what the session was told.
      case "context.compacted":
      // The watchdog has counted it, and there is nothing to show.
      case "activity":
        return;
      default:
        event satisfies never;
    }
  }

  async function failStart(turn: ActiveTurn, error?: unknown) {
    if (active(turn.bot.id) !== turn || turn.stopping) return;
    const failure = failureOf(turn, "start", errorText(error) ?? "The harness could not start.");
    failures.attempt(failure);
    if (tryResumeFallback(turn) || tryFallback(turn, errorText(error))) return;
    turn.stopping = true;
    const retired = coordinator.retireSession(turn.bot.id).catch((retireError: unknown) => {
      logStage(
        "warn",
        { botId: turn.bot.id, stage: "session.retire", error: retireError },
        "Failed to retire session after start failure",
      );
    });
    failures.turn(failure);
    finish(turn, "failed", "The harness could not start the reply.");
    await retired;
  }

  async function prepareSession(
    bot: ManagedBotRecord,
    target: LaunchTarget,
    options: {
      cwd: string;
      mayAct: boolean;
      scheduled: boolean;
      ownerOnly: boolean;
      turnOrigin?: MessageOrigin;
      prompt?: Parameters<PromptBuilder["promptPartsFor"]>[1];
    },
  ) {
    const preparedMcpServers = target.driver.capabilities.supportsMcp
      ? await prepareMcpServersFor(bot, { mayAct: options.mayAct })
      : undefined;
    // The store may already be shut, and building the prompt reads it.
    if (isClosed()) return;
    const promptParts = promptBuilder.promptPartsFor(bot, options.prompt);
    const spec = launchPolicy.buildSessionSpec({
      bot,
      target,
      cwd: options.cwd,
      systemPrompt: promptParts.fullPrompt,
      ...(preparedMcpServers !== undefined ? { mcpServers: preparedMcpServers } : {}),
    });
    const metadata: OpenSessionMetadata = {
      fingerprintPrompt: promptParts.basePrompt,
      dynamicHashes: {
        memoryHash: promptParts.dynamic.memoryHash,
        tasksHash: promptParts.dynamic.tasksHash,
      },
      ...(options.turnOrigin !== undefined ? { turnOrigin: options.turnOrigin } : {}),
      scheduled: options.scheduled,
      mayAct: options.mayAct,
      ownerOnly: options.ownerOnly,
      credentialRevision: target.credentialRevision,
    };
    return { spec, metadata, promptParts };
  }

  async function prepareTurn(turn: ActiveTurn, override?: LaunchTarget) {
    const { bot, runId } = turn;
    try {
      const target = launchPolicy.resolveInteractiveTarget(bot, override);
      if (target.isFallback) turn.fallbackAttempted = true;
      turn.driver = target.driver;
      turn.model = target.model;
      turn.target = target;
      const cwd = await workspaceFiles.cwdFor(bot);
      const isBotHandoff = turn.item.senderId.startsWith("bot:");
      // A handoff's text already says which assistant sent it.
      const input = await workspaceFiles.driverInput(
        bot,
        {
          text: turn.item.text,
          files: turn.item.files,
          ...(!isBotHandoff && turn.item.senderName !== undefined
            ? { senderName: turn.item.senderName }
            : {}),
        },
        runId,
      );
      const mayAct = !isBotHandoff || ACTING_HANDOFF_RE.test(turn.item.requestId);
      const prepared = await prepareSession(bot, target, {
        cwd,
        mayAct,
        scheduled: isBotHandoff,
        ownerOnly: true,
        ...(turn.handoffOrigin !== undefined ? { turnOrigin: turn.handoffOrigin } : {}),
        prompt: { topic: isBotHandoff ? "" : turn.item.text },
      });
      if (!prepared || isClosed() || active(bot.id) !== turn || turn.stopping) return;
      const { spec, metadata, promptParts } = prepared;
      const session = await coordinator.open(
        bot.id,
        turn,
        target.driver,
        spec,
        listenFor(bot.id),
        metadata,
      );
      if (!session || isClosed() || active(bot.id) !== turn || turn.stopping) return;
      const liveInfo = coordinator.liveInfo(bot.id);
      turn.resumedSession = liveInfo?.mode === "resumed";
      turn.syncedSnapshot = promptParts.dynamic;
      if (liveInfo && (liveInfo.mode === "reused" || liveInfo.mode === "resumed")) {
        const history = store.transcripts.forPrompt(bot.id, turn.handoffOrigin);
        const unseen = {
          recent: (options: { limit: number; beforeSeq?: number }) =>
            history
              .recent(options)
              .filter((message) => !message.runId || !liveInfo.seenRunIds.has(message.runId)),
        };
        const missedMessages =
          liveInfo.mode === "resumed" || turn.promptSeq > liveInfo.lastSeq + 1
            ? listMissedMessages(unseen, liveInfo.lastSeq, turn.promptSeq)
            : [];
        const delta = buildTurnDeltaPrefix({
          previousMemoryHash: liveInfo.syncedMemoryHash,
          previousTasksHash: liveInfo.syncedTasksHash,
          current: promptParts.dynamic,
          missedMessages,
        });
        if (delta.prefix) input.text = `${delta.prefix}${input.text}`;
        turn.syncedSnapshot = { ...promptParts.dynamic, memoryHash: delta.memoryState };
      }
      turn.sessionId = session.id;
      // Some drivers resolve startTurn on admission and others hold it for the turn.
      void Promise.resolve(session.startTurn(input)).catch((error: unknown) => {
        // A terminal event may already have retired this attempt and launched its replacement.
        if (coordinator.session(bot.id) === session) return failStart(turn, error);
        return undefined;
      });
    } catch (error: unknown) {
      await failStart(turn, error);
    }
  }

  /**
   * Starts the next queued message. `byPerson` sends past a pause: a person sent a message or asked
   * for the next one. It never throws, because most callers are timers: a fault is tried again later.
   */
  function drain(botId: string, byPerson = false): ActiveTurn | undefined {
    try {
      return startNext(botId, byPerson);
    } catch (error) {
      logStage(
        "error",
        { botId, stage: "turn.next", error },
        "Failed to look for the next message",
      );
      retryLater(botId);
      return undefined;
    }
  }

  /**
   * Ends a reply that only waits for background work once a person has written again. Another
   * assistant's message waits, so what the work reports stays in the conversation that asked for it.
   */
  function yieldToPerson(botId: string) {
    const turn = active(botId);
    if (!turn || turn.stopping) return;
    const written = store.queue
      .list(botId)
      .some(({ status, senderId }) => status === "queued" && !senderId.startsWith("bot:"));
    if (written) coordinator.session(botId)?.yieldTurn?.(turn.runId);
  }

  function startNext(botId: string, byPerson: boolean): ActiveTurn | undefined {
    if (isClosed()) return;
    if (active(botId)) {
      yieldToPerson(botId);
      return;
    }
    if (byPerson) askedFor.add(botId);
    if (unsaved.has(botId)) {
      // An assistant that is gone, or going, has nothing left to save.
      if (!getBot(botId)) {
        unsaved.delete(botId);
        return;
      }
      if (!saveOutcome(botId)) return;
      changed(botId);
      rosterChanged();
    }
    const bot = getBot(botId);
    const driver =
      bot && (launchPolicy.driverFor(bot) ?? launchPolicy.resolveFallback(bot)?.driver);
    if (!bot || !driver) {
      askedFor.delete(botId);
      return;
    }
    try {
      settleLeftovers(bot);
    } catch (error) {
      logStage("error", { botId, stage: "turn.settle", error }, "Failed to settle an old message");
      retryLater(botId);
      return;
    }
    if (!askedFor.has(botId) && queuePause(store, botId)) return;
    const runId = randomUUID();
    // The claim and the prompt are saved together, so a failed write leaves the message queued.
    const claimNext = () => {
      const item = store.queue.claimNext(botId, runId);
      if (!item) return;
      const isBotHandoff = item.senderId.startsWith("bot:");
      const sourceBotId = isBotHandoff ? item.senderId.slice(4) : undefined;
      const handoffOrigin = queuedOrigin(
        { ...item, senderName: (sourceBotId && getBot(sourceBotId)?.name) || item.senderName },
        (id) => store.presentations.privateOwner(id),
      );
      const prompt: Message = {
        id: userMessageId(item),
        runId,
        role: "user",
        text: item.text,
        ...(!isBotHandoff && { sender: { id: item.senderId, name: item.senderName } }),
        ...(handoffOrigin && { origin: handoffOrigin }),
        files: item.files,
        createdAt: new Date(item.createdAt).toISOString(),
      };
      const after = store.transcripts.listPage(botId, { limit: 1 }).messages[0]?.id ?? null;
      const promptSeq = append(botId, [prompt])!;
      store.transcripts.markCanonicalLocal(botId);
      if (!isBotHandoff) store.submissions.participate(runId, item.senderId);
      return { item, prompt, after, promptSeq, isBotHandoff, handoffOrigin };
    };
    let claimed: ReturnType<typeof claimNext>;
    try {
      claimed = store.transaction(claimNext);
    } catch (error) {
      logStage("error", { botId, stage: "turn.claim", error }, "Failed to start the next message");
      retryLater(botId);
      return;
    }
    clearTimeout(retries.get(botId)?.timer);
    retries.delete(botId);
    askedFor.delete(botId);
    if (!claimed) return;
    const { item, prompt, after, promptSeq, isBotHandoff, handoffOrigin } = claimed;
    const startedAt = nowIso();
    const turn: ActiveTurn = {
      bot,
      driver,
      model: bot.model,
      item,
      runId,
      after,
      promptSeq,
      lastWrittenSeq: promptSeq,
      messages: [prompt],
      reply: {
        id: `${runId}-inflight`,
        runId,
        role: "assistant",
        text: "",
        ...(handoffOrigin && { origin: handoffOrigin }),
        createdAt: startedAt,
      },
      ...(handoffOrigin && { handoffOrigin }),
      handoffDepth: isBotHandoff ? parseHandoffDepth(item.requestId) : 0,
      rawText: "",
      rawReasoning: "",
      progressSeq: 0,
      emittedProgressPrefix: "",
      usage: createTurnUsage(),
      usageFlushed: false,
      activity: { state: "thinking", runId, updatedAt: startedAt },
      tools: new LiveTools(),
      artifacts: new Map(),
      unattachedArtifacts: new Set(),
      questions: new Map(),
      approvals: new Set(),
      unanswered: [],
    };
    coordinator.reserve(botId, turn);
    watchTurn(turn);
    void trackPreparation(botId, prepareTurn(turn));
    changed(botId, undefined, version(botId));
    notifyTurnFollowers(botId);
    rosterChanged();
    return turn;
  }

  /** How far the latest attempt of a group, routine, or background turn got. */
  type Attempt = { runId: string; target?: LaunchTarget; opened: boolean };

  function unattendedFailure(
    bot: ManagedBotRecord,
    attempt: Attempt,
    stage: TurnFailureStage,
    reason: string,
  ): TurnFailure {
    return {
      botId: bot.id,
      runId: attempt.runId,
      driver: attempt.target?.driver.id ?? bot.harness,
      model: attempt.target?.model ?? bot.model,
      credentialId: attempt.target?.credentialId,
      stage,
      reason,
    };
  }

  /** Runs a group, routine, or background turn and logs it if it fails for good. */
  async function reported<T>(
    bot: ManagedBotRecord,
    runId: string,
    signal: AbortSignal,
    run: (attempt: Attempt) => Promise<T>,
  ): Promise<T> {
    const attempt: Attempt = { runId, opened: false };
    // Logged as the limit passes: the harness may take a while to let go, or never do.
    const onLimit = () => {
      if (signal.reason instanceof TurnTimeoutError)
        failures.turn(unattendedFailure(bot, attempt, "timeout", signal.reason.message));
    };
    signal.addEventListener("abort", onLimit, { once: true });
    try {
      return await run(attempt);
    } catch (error) {
      if (!signal.aborted) {
        const stage = attempt.opened ? "provider" : "start";
        const reason = errorText(error) ?? "The harness turn failed.";
        failures.turn(unattendedFailure(bot, attempt, stage, reason));
      }
      throw error;
    } finally {
      signal.removeEventListener("abort", onLimit);
    }
  }

  /** Notes what each attempt ran on and why it was refused, including ones a fallback recovers. */
  async function attempted<T>(
    bot: ManagedBotRecord,
    attempt: Attempt,
    signal: AbortSignal,
    target: LaunchTarget,
    run: () => Promise<T>,
  ): Promise<T> {
    attempt.target = target;
    attempt.opened = false;
    try {
      return await run();
    } catch (error) {
      if (!signal.aborted) {
        const stage = attempt.opened ? "provider" : "start";
        const reason = errorText(error) ?? "The harness turn failed.";
        failures.attempt(unattendedFailure(bot, attempt, stage, reason));
      }
      throw error;
    }
  }

  async function executeOneShotOn(
    bot: ManagedBotRecord,
    sessionKeyPrefix: string,
    promptText: string,
    signal: AbortSignal,
    target: LaunchTarget,
    attempt: Attempt,
    { mayAct, ownerOnly }: WorkAccess,
    source: UsageSource,
    onArtifacts?: (files: FileRef[]) => void,
    observe?: (event: HarnessEvent) => void,
    group?: Pick<GroupContinuation, "requester" | "handoffOrigin">,
  ): Promise<string> {
    const cwd = await workspaceFiles.cwdFor(bot);
    const turnId = `${sessionKeyPrefix}-${attempt.runId}`;
    const sessionKey = `${sessionKeyPrefix}-${randomUUID()}`;
    // Background record keeping only reads what it is given.
    const noTools = source === "learning";
    const rawMcpServers =
      target.driver.capabilities.supportsMcp && !noTools
        ? await prepareMcpServersFor(bot, { mayAct })
        : undefined;
    // A cancel (such as deleting the assistant) that lands before the session opens must not open one.
    signal.throwIfAborted();
    const {
      mcpServers,
      touch: touchMcp,
      revoke: revokeMcp,
    } = materializeMcpServers(rawMcpServers, sessionKey, {
      scheduled: true,
      mayAct,
      ownerOnly,
    });
    const stopKeepAlive = keepAlive(touchMcp);
    const abortError = () =>
      signal.reason instanceof Error
        ? signal.reason
        : new DOMException("The operation was aborted.", "AbortError");
    let session;
    try {
      const opened = target.driver.openSession(
        launchPolicy.buildSessionSpec({
          bot,
          target,
          cwd,
          sessionKey,
          systemPrompt: noTools ? RECORD_KEEPING_PROMPT : promptBuilder.systemPromptFor(bot),
          ...(mcpServers !== undefined ? { mcpServers } : {}),
          ...(noTools !== undefined ? { noTools } : {}),
        }),
      );
      let onAbort: (() => void) | undefined;
      const aborted = new Promise<never>((_resolve, reject) => {
        if (signal.aborted) {
          reject(abortError());
          return;
        }
        onAbort = () => reject(abortError());
        signal.addEventListener("abort", onAbort, { once: true });
      });
      try {
        session = await Promise.race([opened, aborted]);
      } catch (error) {
        // Close a session whose open finishes after cancellation so it can never leak or start work.
        void opened.then(
          (lateSession) =>
            lateSession.close().catch((closeError: unknown) => {
              logStage(
                "warn",
                { botId: bot.id, stage: "oneshot.close", error: closeError },
                "Failed to close cancelled one-shot harness session",
              );
            }),
          () => undefined,
        );
        throw error;
      } finally {
        if (onAbort) signal.removeEventListener("abort", onAbort);
      }
    } catch (error) {
      stopKeepAlive();
      revokeMcp();
      throw error;
    }
    if (signal.aborted) {
      stopKeepAlive();
      revokeMcp();
      await session.close().catch(() => undefined);
      signal.throwIfAborted();
    }
    attempt.opened = true;
    try {
      const result = await runTurn(
        session,
        { turnId, text: promptText, signal },
        {
          botId: bot.id,
          registry: collectedTurns,
          requester: group?.requester,
          handoffOrigin: group?.handoffOrigin,
          yieldToBackground: source === "group",
          onUsage: (usage) => emitTurnUsage(bot.id, source, turnId, target.model, usage),
          redactText: (value) => redactText(bot.id, value),
          observe,
        },
      );
      if (result.files.length) onArtifacts?.([...result.files]);
      return result.text;
    } finally {
      stopKeepAlive();
      revokeMcp();
      await session.close().catch((error: unknown) => {
        logStage(
          "warn",
          { botId: bot.id, stage: "oneshot.close", error },
          "Failed to close one-shot harness session",
        );
      });
    }
  }

  async function runOneShotPrompt(
    bot: ManagedBotRecord,
    source: UsageSource,
    sessionKeyPrefix: string,
    promptText: string,
    signal: AbortSignal,
    modelOverride?: string | null,
    providerOverride?: string | null,
    onArtifacts?: (files: FileRef[]) => void,
    access: WorkAccess = { mayAct: false, ownerOnly: false },
    observe?: (event: HarnessEvent) => void,
  ): Promise<string> {
    return reported(bot, randomUUID(), signal, (attempt) =>
      launchPolicy.runWithFallback({
        bot,
        signal,
        ...(modelOverride !== undefined ? { modelOverride } : {}),
        ...(providerOverride !== undefined ? { providerOverride } : {}),
        run: (target) =>
          retryingLostSession(() =>
            attempted(bot, attempt, signal, target, () =>
              executeOneShotOn(
                bot,
                sessionKeyPrefix,
                promptText,
                signal,
                target,
                attempt,
                access,
                source,
                onArtifacts,
                observe,
              ),
            ),
          ),
      }),
    );
  }

  /** What each pooled group session has read. A new session, however it came about, has read nothing. */
  const groupRead = new WeakMap<
    HarnessSession,
    { threadId: string | null; seq: number; notes: string; compactions: number }
  >();

  async function executePooledGroupOn(
    bot: ManagedBotRecord,
    slotKey: string,
    cwd: string,
    promptText: string,
    continuation: GroupContinuation,
    signal: AbortSignal,
    target: LaunchTarget,
    observe: (event: HarnessEvent) => void,
    attempt: Attempt,
    mayAct: boolean,
  ): Promise<{ text: string; files?: FileRef[] }> {
    signal.throwIfAborted();
    const turnId = `group-${bot.id}-${attempt.runId}`;
    const turn: GroupTurn = { runId: turnId, promptSeq: 0 };
    groupCoordinator.reserve(slotKey, turn);
    let retireOnExit = false;
    try {
      const prepared = await prepareSession(bot, target, {
        cwd,
        mayAct,
        scheduled: true,
        ownerOnly: false,
        ...(continuation.handoffOrigin !== undefined
          ? { turnOrigin: continuation.handoffOrigin }
          : {}),
        prompt: { includeProgress: false },
      });
      if (!prepared) throw new Error("Group harness session closed before starting the turn.");
      const { spec, metadata, promptParts } = prepared;
      const session = await groupCoordinator.open(
        slotKey,
        turn,
        target.driver,
        spec,
        (current, event) => {
          current?.onEvent?.(event);
        },
        metadata,
      );
      if (!session) throw new Error("Group harness session closed before starting the turn.");
      if (signal.aborted) {
        retireOnExit = true;
        signal.throwIfAborted();
      }
      attempt.opened = true;
      const live = groupCoordinator.liveInfo(slotKey);
      const compactions = live?.compactions ?? 0;
      const read = groupRead.get(session);
      let text = promptText;
      // A compaction since it read, even one during that turn, means it may no longer have it.
      if (read && read.threadId === continuation.threadId && read.compactions === compactions) {
        text = continuation.promptSince(read.seq);
        if (continuation.notes !== read.notes) text = withRoomNotes(text, continuation.notes);
      }
      let memoryState = promptParts.dynamic.memoryHash;
      if (live && live.mode !== "fresh") {
        const delta = buildTurnDeltaPrefix({
          previousMemoryHash: live.syncedMemoryHash,
          previousTasksHash: live.syncedTasksHash,
          current: promptParts.dynamic,
        });
        memoryState = delta.memoryState;
        if (delta.prefix) text = `${delta.prefix}${text}`;
      }
      const result = await runTurn(
        session,
        { turnId, text, signal },
        {
          botId: bot.id,
          registry: collectedTurns,
          requester: continuation.requester,
          handoffOrigin: continuation.handoffOrigin,
          yieldToBackground: true,
          onUsage: (usage) => emitTurnUsage(bot.id, "group", turnId, target.model, usage),
          redactText: (value) => redactText(bot.id, value),
          observe,
          subscribe: (listener) => {
            turn.onEvent = listener;
            return () => {
              turn.onEvent = undefined;
            };
          },
        },
      );
      groupCoordinator.markSynced(slotKey, {
        memoryHash: memoryState,
        tasksHash: promptParts.dynamic.tasksHash,
      });
      const { threadId, seq, notes } = continuation;
      groupRead.set(session, { threadId, seq, notes, compactions });
      return {
        text: result.text,
        ...(result.files.length ? { files: result.files } : {}),
      };
    } catch (error) {
      retireOnExit = true;
      throw error;
    } finally {
      groupCoordinator.release(slotKey, turn);
      if (retireOnExit) {
        await groupCoordinator.retireSession(slotKey).catch((error: unknown) => {
          logStage(
            "warn",
            { botId: bot.id, stage: "group.retire", error },
            "Failed to retire pooled group harness session",
          );
        });
      }
    }
  }

  async function runGroupPrompt(
    roomId: string,
    bot: ManagedBotRecord,
    promptText: string,
    signal: AbortSignal,
    mayAct: boolean,
    observe: (event: HarnessEvent) => void,
    runId: string,
    continuation: GroupContinuation,
  ): Promise<{ text: string; files?: FileRef[] }> {
    return reported(bot, runId, signal, async (attempt) => {
      const runGroupOneShot = async (target: LaunchTarget) => {
        let collected: FileRef[] = [];
        const text = await retryingLostSession(() =>
          attempted(bot, attempt, signal, target, () =>
            executeOneShotOn(
              bot,
              `group-${bot.id}`,
              promptText,
              signal,
              target,
              attempt,
              { mayAct, ownerOnly: false },
              "group",
              (files) => {
                collected = files;
              },
              observe,
              continuation,
            ),
          ),
        );
        return {
          text,
          ...(collected.length ? { files: collected } : {}),
        };
      };
      /** The pooled session is busy, so this turn gets a session of its own. */
      const beside = () => launchPolicy.runWithFallback({ bot, signal, run: runGroupOneShot });
      const slotKey = `group:${roomId}:${bot.id}`;
      if (groupCoordinator.active(slotKey)) return beside();
      signal.throwIfAborted();
      const cwd = await workspaceFiles.cwdFor(bot);
      signal.throwIfAborted();
      if (groupCoordinator.active(slotKey)) return beside();
      return launchPolicy.runWithFallback({
        bot,
        signal,
        // A failed turn retires the pooled session, so running again opens a fresh one.
        run: (target) =>
          retryingLostSession(() =>
            attempted(bot, attempt, signal, target, () =>
              executePooledGroupOn(
                bot,
                slotKey,
                cwd,
                promptText,
                continuation,
                signal,
                target,
                observe,
                attempt,
                mayAct,
              ),
            ),
          ),
        runOnFailureFallback: runGroupOneShot,
      });
    });
  }

  async function warmSession(botId: string) {
    if (isClosed() || isDeleting(botId) || active(botId)) return;
    const bot = getBot(botId);
    if (!bot || launchPolicy.isPrimaryInCooldown(bot)) return;
    await trackPreparation(
      botId,
      (async () => {
        try {
          const target = launchPolicy.resolvePrimary(bot);
          const cwd = await workspaceFiles.cwdFor(bot);
          const prepared = await prepareSession(bot, target, {
            cwd,
            mayAct: true,
            scheduled: false,
            ownerOnly: true,
          });
          if (!prepared || isClosed() || isDeleting(botId) || active(botId)) return;
          await coordinator.warm(
            botId,
            target.driver,
            prepared.spec,
            listenFor(bot.id),
            prepared.metadata,
          );
        } catch (error) {
          logStage(
            "warn",
            { botId, stage: "session.warm", error },
            "Speculative session warm failed",
          );
        }
      })(),
    );
  }

  function inflight(botId: string): Inflight | undefined {
    const current = active(botId);
    return (
      current && {
        botId,
        message: { ...current.reply },
        activity: { ...current.activity },
        toolCalls: current.tools.snapshot(),
      }
    );
  }

  function turn(botId: string): LiveTurn | undefined {
    const current = active(botId);
    const live = inflight(botId);
    return (
      current &&
      live && {
        ...live,
        version: version(botId),
        turn: { messages: [...current.messages], after: current.after },
      }
    );
  }

  return {
    active,
    activity,
    redactText,
    recordOutcome,
    append,
    appendForTurn,
    finish,
    toolTurn,
    recordArtifact,
    terminal,
    dropQuestion,
    showWhoItWaitsFor,
    unwatchApprovals,
    drain,
    saveOutcome,
    settleLeftovers,
    runOneShotPrompt,
    runGroupPrompt,
    warmSession,
    inflight,
    turn,
  };
}

export type TurnEngine = ReturnType<typeof createTurnEngine>;
