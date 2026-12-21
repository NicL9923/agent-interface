import { randomUUID } from "node:crypto";
import { excerpt, outcomeTitle } from "../../shared/event-copy.js";
import type { ManagedBotRecord } from "../../shared/harness.js";
import type { QueueItem } from "../../shared/queue.js";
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
import { LiveTools } from "../live-tools.js";
import type { Store } from "../store.js";
import {
  materializeMcpServers,
  type HarnessDriver,
  type HarnessEvent,
  type HarnessMcpServerSpec,
} from "./driver.js";
import {
  applyUsageEvent,
  collectSessionTurn,
  createLaunchPolicy,
  createTurnUsage,
  errorText,
  type CollectedTurn,
  type LaunchTarget,
  type TurnUsageAccumulator,
} from "./launch-policy.js";
import type { NativeVaultService } from "./native-vault.js";
import type { PromptBuilder } from "./prompt-builder.js";
import type { StageLogger } from "./runtime-log.js";
import {
  buildTurnDeltaPrefix,
  listMissedMessages,
  type DynamicContextSnapshot,
} from "./session-context.js";
import type { HarnessSessionCoordinator } from "./session-coordinator.js";
import type { createWorkspaceFileStore } from "./workspace-files.js";

type LaunchPolicy = ReturnType<typeof createLaunchPolicy>;
type WorkspaceFileStore = ReturnType<typeof createWorkspaceFileStore>;

export interface HarnessTurnUsage {
  botId: string;
  runId?: string | null;
  model?: string | null;
  inputTokens: number;
  outputTokens: number;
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
  redactStream?: (rawText: string) => string;
  progressSeq: number;
  emittedProgressPrefix: string;
  lastProgress?: { id: string; rawText: string };
  usage: TurnUsageAccumulator;
  usageFlushed: boolean;
  tools: LiveTools;
  artifacts: Map<string, FileRef>;
  unattachedArtifacts: Set<string>;
  questions: Map<string, PendingQuestion>;
  activity: Activity;
  terminal?: Terminal;
  stopping?: boolean;
  steering?: { requestId: string; promise: Promise<SubmissionReceipt> };
  driver: HarnessDriver;
  model: string;
  sessionId?: string;
  fallbackAttempted?: boolean;
  resumedSession?: boolean;
  resumeFallbackAttempted?: boolean;
  syncedSnapshot?: DynamicContextSnapshot;
  idleTimer?: ReturnType<typeof setTimeout>;
  idlePaused?: boolean;
};

export type GroupTurn = {
  runId: string;
  promptSeq: number;
  onEvent?: (event: HarnessEvent) => void;
};

/** Default inactivity watchdog timeout (ms) before a wedged interactive turn is interrupted and retired. */
export const DEFAULT_TURN_IDLE_TIMEOUT_MS = 12 * 60_000;

const HANDOFF_DEPTH_RE = /^handoff:d(\d+):/;

export const userMessageId = (item: { id: string }) => `harness-user-${item.id}`;

export function parseHandoffDepth(requestId: string): number {
  const match = HANDOFF_DEPTH_RE.exec(requestId);
  if (!match) return 1;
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
    enabledNames?: readonly string[],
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
  onTurnUsage?: (entry: HarnessTurnUsage) => void;
  logStage: StageLogger;
  /** Inactivity watchdog timeout (ms) for interactive turns. Default 12 minutes. */
  idleTimeoutMs?: number;
}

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
  idleTimeoutMs = DEFAULT_TURN_IDLE_TIMEOUT_MS,
}: TurnEngineOptions) {
  const collectedTurns = new Map<string, CollectedTurn>();
  const eventId = (runId: string) =>
    runId.startsWith(eventPrefix) ? runId : `${eventPrefix}${runId}`;
  const active = (botId: string) => coordinator.active(botId);

  function activity(bot: Pick<ManagedBotRecord, "id" | "harness">): Activity {
    const current = active(bot.id);
    if (current) return { ...current.activity };
    if (isClosed() || !launchPolicy.driverFor(bot)) return { state: "disconnected" };
    const last = store.queue.latestSettlement(bot.id);
    if (last?.status === "interrupted") {
      const runId = last.runId ?? undefined;
      const outcome = runId && store.events.runOutcome(bot.id, runId);
      return {
        state: outcome === "failed" ? "failed" : "interrupted",
        runId,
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
      sessionId,
      kind,
      title,
      body: body !== undefined ? redactText(bot.id, body) : undefined,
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

  function emitTurnUsage(
    botId: string,
    runId: string | null,
    model: string | null,
    usage: TurnUsageAccumulator,
  ) {
    if (!usage.reported) return;
    const entry: HarnessTurnUsage = {
      botId,
      runId,
      model,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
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
    return {
      id: `harness-tool-${turn.runId}-${toolCall.id}`,
      role: "tool",
      runId: turn.runId,
      text: toolCall.result ?? toolCall.error ?? "",
      toolName: toolCall.name,
      toolCall,
      ...(matchedFiles?.length ? { files: matchedFiles } : {}),
      ...(turn.handoffOrigin && { origin: turn.handoffOrigin }),
      createdAt: toolCall.startedAt ?? toolCall.completedAt,
    };
  }

  const isAwaitingHuman = (turn: ActiveTurn) =>
    turn.questions.size > 0 ||
    nativeVault.hasPending(turn.bot.id) ||
    store.confirmations.listPendingForBots([turn.bot.id], 1).length > 0;

  function clearIdleTimer(turn: ActiveTurn) {
    if (turn.idleTimer !== undefined) {
      clearTimeout(turn.idleTimer);
      turn.idleTimer = undefined;
    }
  }

  function onIdleTimeout(turn: ActiveTurn) {
    const botId = turn.bot.id;
    if (isClosed() || turn.stopping || active(botId) !== turn) return;
    turn.stopping = true;
    clearIdleTimer(turn);
    logStage(
      "warn",
      {
        botId,
        stage: "turn.idle_timeout",
        error: new Error(`Turn ${turn.runId} idle for ${idleTimeoutMs}ms`),
      },
      "Turn timed out waiting for harness activity",
    );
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

  function scheduleIdleTimer(turn: ActiveTurn) {
    clearIdleTimer(turn);
    if (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs <= 0) return;
    if (isClosed() || turn.stopping || active(turn.bot.id) !== turn) return;
    const timer = setTimeout(() => {
      turn.idleTimer = undefined;
      if (isClosed() || turn.stopping || active(turn.bot.id) !== turn) return;
      if (isAwaitingHuman(turn)) {
        // Keep the turn alive while waiting on a person and grant a full fresh window once answered.
        turn.idlePaused = true;
        scheduleIdleTimer(turn);
        return;
      }
      if (turn.idlePaused) {
        turn.idlePaused = false;
        scheduleIdleTimer(turn);
        return;
      }
      onIdleTimeout(turn);
    }, idleTimeoutMs);
    timer.unref?.();
    turn.idleTimer = timer;
  }

  function resetIdleTimer(turn: ActiveTurn) {
    turn.idlePaused = false;
    scheduleIdleTimer(turn);
  }

  function finish(turn: ActiveTurn, kind: Outcome, reason?: string, crashed = false) {
    const botId = turn.bot.id;
    if (active(botId) !== turn) return;
    clearIdleTimer(turn);
    turn.redactStream = undefined;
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
    const unfinishedTools = [...turn.tools.values()]
      .filter(({ status }) => status === "running")
      .map((tool) =>
        toolMessage(turn, {
          ...tool,
          status: "failed",
          completedAt: nowIso(),
          error: "Tool execution ended before it reported a result.",
        }),
      );
    appendForTurn(turn, [
      ...unfinishedTools,
      ...(reply.text || reply.reasoning || reply.files?.length ? [reply] : []),
    ]);
    if (kind === "completed") {
      // Only a completed turn proves the live session took in this turn's memory, task, and
      // missed-message deltas. A failed or interrupted one leaves them to be sent again.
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
        memoryHash: turn.syncedSnapshot?.memoryHash,
        tasksHash: turn.syncedSnapshot?.tasksHash,
        seenRunIds,
        persist: !turn.fallbackAttempted,
      });
    }
    // Write the outcome before settling the queue. Startup can finish a queue row whose
    // outcome was already recorded, even after a process exit between these writes.
    recordOutcome(
      turn.bot,
      turn.runId,
      kind,
      turn.sessionId,
      kind === "completed" && reply.text ? excerpt(reply.text, 240) : undefined,
    );
    if (crashed) store.queue.markRunningInterrupted(botId);
    else if (kind === "completed") store.queue.complete(botId, turn.item.id);
    else store.queue.fail(botId, turn.item.id, reason ?? "The harness turn ended.");
    nativeVault.cancelPending(botId);
    coordinator.release(botId, turn);
    if (!turn.usageFlushed) {
      turn.usageFlushed = true;
      emitTurnUsage(botId, turn.runId, turn.model, turn.usage);
    }
    changed(botId);
    rosterChanged();
    if (kind === "completed") {
      if (backgroundMaintenance && !turn.fallbackAttempted) scheduleMaintenance(botId);
      queueMicrotask(() => drain(botId));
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
      !turn.steering &&
      // A replacement session would receive only the original, uncorrected request.
      !turn.messages.some((message) => message.steered)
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
    emitTurnUsage(turn.bot.id, turn.runId, turn.model, turn.usage);
    turn.rawText = "";
    turn.rawReasoning = "";
    turn.lastProgress = undefined;
    turn.usage = createTurnUsage();
    turn.reply.reasoning = undefined;
    turn.activity.state = "thinking";
    resetIdleTimer(turn);
    void trackPreparation(
      turn.bot.id,
      coordinator
        .retireSession(turn.bot.id)
        .catch((error: unknown) => {
          logStage(
            "warn",
            { botId: turn.bot.id, stage: "session.retire", error },
            "Failed to retire session during resume fallback",
          );
        })
        .then(() => {
          if (!isClosed() && active(turn.bot.id) === turn && !turn.stopping)
            return prepareTurn(turn);
        }),
    );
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
    emitTurnUsage(turn.bot.id, turn.runId, turn.model, turn.usage);
    turn.rawText = "";
    turn.rawReasoning = "";
    turn.lastProgress = undefined;
    turn.usage = createTurnUsage();
    turn.reply.reasoning = undefined;
    turn.activity.state = "thinking";
    resetIdleTimer(turn);
    void trackPreparation(
      turn.bot.id,
      coordinator
        .retireSession(turn.bot.id)
        .catch((error: unknown) => {
          logStage(
            "warn",
            { botId: turn.bot.id, stage: "session.retire", error },
            "Failed to retire session during fallback",
          );
        })
        .then(() => {
          if (!isClosed() && active(turn.bot.id) === turn && !turn.stopping)
            return prepareTurn(turn, target);
        }),
    );
    return true;
  }

  function terminal(turn: ActiveTurn, event: Terminal) {
    if (turn.stopping) return;
    if (
      event.type === "turn.completed" &&
      (turn.steering ||
        (turn.questions.size && event.stopReason !== "interrupted" && event.stopReason !== "error"))
    ) {
      turn.terminal = event;
      return;
    }
    if (event.type === "turn.failed" || event.stopReason === "error") {
      if (tryResumeFallback(turn, event.type === "turn.failed" && event.resumeFailed === true))
        return;
      const failureMessage = event.type === "turn.failed" ? event.message : undefined;
      if (tryFallback(turn, failureMessage)) return;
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
        store.transcripts.deleteMessage(turn.bot.id, promoted.id);
        const idx = turn.messages.findIndex((message) => message.id === promoted.id);
        if (idx >= 0) turn.messages.splice(idx, 1);
      }
      turn.reply.text = redactText(turn.bot.id, turn.rawText);
      finish(turn, "completed");
    }
  }

  function onEvent(botId: string, turn: ActiveTurn | undefined, event: HarnessEvent) {
    if (event.type === "session.closed") {
      if (turn && event.unexpected && tryResumeFallback(turn)) return;
      if (turn && event.unexpected && canRetry(turn) && tryFallback(turn, event.reason)) return;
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
    switch (event.type) {
      case "turn.started":
        // startTurn can emit this synchronously. The runtime has already published its start.
        return;
      case "text.delta":
      case "reasoning.delta": {
        resetIdleTimer(turn);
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
        if (!turn.questions.size && !nativeVault.hasPending(botId)) turn.activity.state = "working";
        changed(botId, "inflight", undefined, firstText);
        return;
      }
      case "tool.started": {
        resetIdleTimer(turn);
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
          arguments: event.arguments !== undefined ? redactText(botId, event.arguments) : undefined,
          status: "running",
          startedAt: nowIso(),
        });
        if (!turn.questions.size && !nativeVault.hasPending(botId)) turn.activity.state = "working";
        structural(botId, turn);
        return;
      }
      case "tool.completed": {
        resetIdleTimer(turn);
        const tool: ToolCall = {
          ...turn.tools.get(event.callId),
          id: event.callId,
          name: event.name,
          status: event.error ? "failed" : "completed",
          result: event.output !== undefined ? redactText(botId, event.output) : undefined,
          error: event.error !== undefined ? redactText(botId, event.error) : undefined,
          completedAt: nowIso(),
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
        appendForTurn(turn, [message]);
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
            questions: event.questions.map(({ id, question, options, multiple }) => ({
              id,
              prompt: redactText(botId, question),
              options: options?.map((option) => redactText(botId, option)),
              multiple,
            })),
          },
        });
        turn.activity.state = "waiting";
        turn.idlePaused = true;
        scheduleIdleTimer(turn);
        // Question cards require an immediate conversation refetch even if the stream supports live turn rows.
        structural(botId, undefined, true);
        rosterChanged();
        return;
      }
      case "turn.completed":
      case "turn.failed":
        terminal(turn, event);
        return;
      case "usage.reported":
        applyUsageEvent(turn.usage, event);
        return;
      case "session.ready":
        return;
    }
  }

  async function failStart(turn: ActiveTurn, error?: unknown) {
    if (active(turn.bot.id) !== turn || turn.stopping) return;
    if (tryResumeFallback(turn)) return;
    const target = launchPolicy.fallbackAfterFailure(
      turn.bot,
      errorText(error),
      Boolean(turn.fallbackAttempted),
    );
    if (target && !isClosed() && canRetry(turn)) {
      turn.fallbackAttempted = true;
      await coordinator.retireSession(turn.bot.id).catch((retireError: unknown) => {
        logStage(
          "warn",
          { botId: turn.bot.id, stage: "session.retire", error: retireError },
          "Failed to retire session before fallback start",
        );
      });
      if (isClosed() || active(turn.bot.id) !== turn || turn.stopping) return;
      await prepareTurn(turn, target);
      return;
    }
    turn.stopping = true;
    const retired = coordinator.retireSession(turn.bot.id).catch((retireError: unknown) => {
      logStage(
        "warn",
        { botId: turn.bot.id, stage: "session.retire", error: retireError },
        "Failed to retire session after start failure",
      );
    });
    finish(turn, "failed", "The harness could not start the reply.");
    await retired;
  }

  async function prepareTurn(turn: ActiveTurn, override?: LaunchTarget) {
    const { bot, runId } = turn;
    try {
      const target = launchPolicy.resolveInteractiveTarget(bot, override);
      if (target.isFallback) turn.fallbackAttempted = true;
      turn.driver = target.driver;
      turn.model = target.model;
      const cwd = await workspaceFiles.cwdFor(bot);
      const isBotHandoff = turn.item.senderId.startsWith("bot:");
      const input = await workspaceFiles.driverInput(bot, turn.item, runId);
      if (isBotHandoff) input.senderName = undefined;
      const preparedMcpServers = target.driver.capabilities.supportsMcp
        ? await prepareMcpServersFor(bot)
        : undefined;
      if (isClosed() || active(bot.id) !== turn || turn.stopping) return;
      const promptParts = promptBuilder.promptPartsFor(bot, {
        topic: isBotHandoff ? "" : turn.item.text,
      });
      const session = await coordinator.open(
        bot.id,
        turn,
        target.driver,
        launchPolicy.buildSessionSpec({
          bot,
          target,
          cwd,
          systemPrompt: promptParts.fullPrompt,
          mcpServers: preparedMcpServers,
        }),
        (current, event) => onEvent(bot.id, current, event),
        {
          fingerprintPrompt: promptParts.basePrompt,
          dynamicHashes: {
            memoryHash: promptParts.dynamic.memoryHash,
            tasksHash: promptParts.dynamic.tasksHash,
          },
          scheduled: isBotHandoff,
          credentialRevision: target.credentialRevision,
        },
      );
      if (!session || isClosed() || active(bot.id) !== turn || turn.stopping) return;
      const liveInfo = coordinator.liveInfo(bot.id);
      turn.resumedSession = liveInfo?.mode === "resumed";
      turn.syncedSnapshot = promptParts.dynamic;
      if (liveInfo && (liveInfo.mode === "reused" || liveInfo.mode === "resumed")) {
        const missedTranscripts = liveInfo.seenRunIds.size
          ? {
              listPage: (id: string, opts: { limit: number; beforeSeq?: number }) => {
                const page = store.transcripts.listPage(id, opts);
                return {
                  ...page,
                  messages: page.messages.filter(
                    (message) => !message.runId || !liveInfo.seenRunIds.has(message.runId),
                  ),
                };
              },
            }
          : store.transcripts;
        const missedMessages =
          liveInfo.mode === "resumed" || turn.promptSeq > liveInfo.lastSeq + 1
            ? listMissedMessages(missedTranscripts, bot.id, liveInfo.lastSeq, turn.promptSeq)
            : [];
        const deltaPrefix = buildTurnDeltaPrefix({
          previousMemoryHash: liveInfo.syncedMemoryHash,
          previousTasksHash: liveInfo.syncedTasksHash,
          current: promptParts.dynamic,
          missedMessages,
        });
        if (deltaPrefix) input.text = `${deltaPrefix}${input.text}`;
      }
      turn.sessionId = session.id;
      // Some drivers resolve startTurn on admission and others hold it for the turn.
      void Promise.resolve(session.startTurn(input)).catch((error: unknown) => {
        // A terminal event may already have retired this attempt and launched its replacement.
        if (coordinator.session(bot.id) === session) return failStart(turn, error);
      });
    } catch (error: unknown) {
      await failStart(turn, error);
    }
  }

  function drain(botId: string, reviewed = false): ActiveTurn | undefined {
    if (isClosed() || active(botId)) return;
    const bot = getBot(botId);
    const driver =
      bot && (launchPolicy.driverFor(bot) ?? launchPolicy.resolveFallback(bot)?.driver);
    if (!bot || !driver || (!reviewed && activity(bot).state === "interrupted")) return;
    const runId = randomUUID();
    const item = store.queue.claimNext(botId, runId);
    if (!item) return;
    const isBotHandoff = item.senderId.startsWith("bot:");
    const sourceBotId = isBotHandoff ? item.senderId.slice(4) : undefined;
    const handoffOrigin: MessageOrigin | undefined = sourceBotId
      ? {
          kind: "agent",
          visibility: "activity",
          name: getBot(sourceBotId)?.name ?? item.senderName,
          handle: sourceBotId,
        }
      : undefined;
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
    };
    coordinator.reserve(botId, turn);
    resetIdleTimer(turn);
    void trackPreparation(botId, prepareTurn(turn));
    changed(botId, undefined, version(botId));
    notifyTurnFollowers(botId);
    rosterChanged();
    return turn;
  }

  async function executeOneShotOn(
    bot: ManagedBotRecord,
    sessionKeyPrefix: string,
    promptText: string,
    signal: AbortSignal,
    target: LaunchTarget,
    onArtifacts?: (files: FileRef[]) => void,
  ): Promise<string> {
    const cwd = await workspaceFiles.cwdFor(bot);
    const turnId = `${sessionKeyPrefix}-${randomUUID()}`;
    const sessionKey = `${sessionKeyPrefix}-${randomUUID()}`;
    const rawMcpServers = target.driver.capabilities.supportsMcp
      ? await prepareMcpServersFor(bot)
      : undefined;
    // A cancel (such as deleting the assistant) that lands before the session opens must not open one.
    signal.throwIfAborted();
    const { mcpServers, revoke: revokeMcp } = materializeMcpServers(rawMcpServers, sessionKey, {
      scheduled: true,
    });
    let session;
    try {
      session = await target.driver.openSession(
        launchPolicy.buildSessionSpec({
          bot,
          target,
          cwd,
          sessionKey,
          systemPrompt: promptBuilder.systemPromptFor(bot),
          mcpServers,
        }),
      );
    } catch (error) {
      revokeMcp();
      throw error;
    }
    try {
      const result = await collectSessionTurn({
        session,
        turnId,
        promptText,
        signal,
        subscribe: (listener) => session.events(listener),
        onUsage: (usage) => emitTurnUsage(bot.id, turnId, target.model, usage),
        redactText: (value) => redactText(bot.id, value),
        registry: collectedTurns,
        botId: bot.id,
      });
      if (result.files.length) onArtifacts?.([...result.files]);
      return result.text;
    } finally {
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
    sessionKeyPrefix: string,
    promptText: string,
    signal: AbortSignal,
    modelOverride?: string | null,
    providerOverride?: string | null,
    onArtifacts?: (files: FileRef[]) => void,
  ): Promise<string> {
    return launchPolicy.runWithFallback({
      bot,
      signal,
      modelOverride,
      providerOverride,
      run: (target) =>
        executeOneShotOn(bot, sessionKeyPrefix, promptText, signal, target, onArtifacts),
    });
  }

  async function executePooledGroupOn(
    bot: ManagedBotRecord,
    slotKey: string,
    cwd: string,
    promptText: string,
    signal: AbortSignal,
    target: LaunchTarget,
  ): Promise<{ text: string; files?: FileRef[] }> {
    signal.throwIfAborted();
    const turnId = `group-${bot.id}-${randomUUID()}`;
    const turn: GroupTurn = { runId: turnId, promptSeq: 0 };
    groupCoordinator.reserve(slotKey, turn);
    let retireOnExit = false;
    try {
      const preparedMcpServers = target.driver.capabilities.supportsMcp
        ? await prepareMcpServersFor(bot)
        : undefined;
      const session = await groupCoordinator.open(
        slotKey,
        turn,
        target.driver,
        launchPolicy.buildSessionSpec({
          bot,
          target,
          cwd,
          systemPrompt: promptBuilder.systemPromptFor(bot),
          mcpServers: preparedMcpServers,
        }),
        (current, event) => {
          current?.onEvent?.(event);
        },
        { scheduled: true, credentialRevision: target.credentialRevision },
      );
      if (!session) throw new Error("Group harness session closed before starting the turn.");
      if (signal.aborted) {
        retireOnExit = true;
        signal.throwIfAborted();
      }
      const result = await collectSessionTurn({
        session,
        turnId,
        promptText,
        signal,
        subscribe: (listener) => {
          turn.onEvent = listener;
          return () => {
            turn.onEvent = undefined;
          };
        },
        onUsage: (usage) => emitTurnUsage(bot.id, turnId, target.model, usage),
        onFailure: () => {
          retireOnExit = true;
        },
        onAbort: () => {
          retireOnExit = true;
        },
        redactText: (value) => redactText(bot.id, value),
        registry: collectedTurns,
        botId: bot.id,
      });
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
  ): Promise<{ text: string; files?: FileRef[] }> {
    const runGroupOneShot = async (target?: LaunchTarget) => {
      let collected: FileRef[] = [];
      const onArtifacts = (files: FileRef[]) => {
        collected = files;
      };
      const text = target
        ? await executeOneShotOn(bot, `group-${bot.id}`, promptText, signal, target, onArtifacts)
        : await runOneShotPrompt(
            bot,
            `group-${bot.id}`,
            promptText,
            signal,
            undefined,
            undefined,
            onArtifacts,
          );
      return {
        text,
        ...(collected.length ? { files: collected } : {}),
      };
    };
    const slotKey = `group:${roomId}:${bot.id}`;
    if (groupCoordinator.active(slotKey)) {
      return runGroupOneShot();
    }
    signal.throwIfAborted();
    const cwd = await workspaceFiles.cwdFor(bot);
    signal.throwIfAborted();
    if (groupCoordinator.active(slotKey)) {
      return runGroupOneShot();
    }
    return launchPolicy.runWithFallback({
      bot,
      signal,
      run: (target) => executePooledGroupOn(bot, slotKey, cwd, promptText, signal, target),
      runOnFailureFallback: (target) => runGroupOneShot(target),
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
          const preparedMcpServers = target.driver.capabilities.supportsMcp
            ? await prepareMcpServersFor(bot)
            : undefined;
          if (isClosed() || isDeleting(botId) || active(botId)) return;
          const promptParts = promptBuilder.promptPartsFor(bot);
          await coordinator.warm(
            botId,
            target.driver,
            launchPolicy.buildSessionSpec({
              bot,
              target,
              cwd,
              systemPrompt: promptParts.fullPrompt,
              mcpServers: preparedMcpServers,
            }),
            (current, event) => onEvent(bot.id, current, event),
            {
              fingerprintPrompt: promptParts.basePrompt,
              dynamicHashes: {
                memoryHash: promptParts.dynamic.memoryHash,
                tasksHash: promptParts.dynamic.tasksHash,
              },
              scheduled: false,
              credentialRevision: target.credentialRevision,
            },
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
    drain,
    runOneShotPrompt,
    runGroupPrompt,
    warmSession,
    inflight,
    turn,
  };
}

export type TurnEngine = ReturnType<typeof createTurnEngine>;
