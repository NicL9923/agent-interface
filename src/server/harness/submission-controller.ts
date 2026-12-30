import { randomUUID } from "node:crypto";
import { handoffProvenance, joinable } from "../turn-privacy.js";
import {
  Conflict,
  InvalidInput,
  NotFound,
  assistantNotFoundMessage,
  interruptionPendingMessage,
  nothingToStopMessage,
  runChangedMessage,
  submissionConflictMessage,
} from "../../shared/errors.js";
import type { ManagedBotRecord } from "../../shared/harness.js";
import type { Message, Submission, SubmissionReceipt } from "../../shared/types.js";
import type { QueueAdmission } from "../store-queue.js";
import type { Store } from "../store.js";
import type { createLaunchPolicy } from "./launch-policy.js";
import type { NativeComputerService } from "./native-computer.js";
import type { NativeRoutinesService } from "./native-routines.js";
import type { NativeVaultService } from "./native-vault.js";
import type { PromptBuilder } from "./prompt-builder.js";
import type { HarnessSessionCoordinator } from "./session-coordinator.js";
import {
  handoffRequestId,
  userMessageId,
  type ActiveTurn,
  type TurnEngine,
} from "./turn-engine.js";
import type { createWorkspaceFileStore } from "./workspace-files.js";

type LaunchPolicy = ReturnType<typeof createLaunchPolicy>;
type WorkspaceFileStore = ReturnType<typeof createWorkspaceFileStore>;

export type HarnessSubmission = Submission & { conversationVersion?: string | number };

const MAX_BOT_HANDOFF_HOPS = 3;
const missingBot = () => new NotFound(assistantNotFoundMessage, "assistant_not_found");
const requestNotPending = () =>
  new Conflict("This question is no longer pending.", "request_not_pending");
const submissionConflict = () => new Conflict(submissionConflictMessage, "submission_conflict");
const nowIso = () => new Date().toISOString();

export interface SubmissionControllerOptions {
  store: Store;
  coordinator: HarnessSessionCoordinator<ActiveTurn>;
  launchPolicy: LaunchPolicy;
  workspaceFiles: WorkspaceFileStore;
  promptBuilder: PromptBuilder;
  turnEngine: TurnEngine;
  nativeVault: NativeVaultService;
  nativeRoutines: NativeRoutinesService;
  resolvedComputer?: NativeComputerService | undefined;
  startScheduler: boolean;
  assertOpen: () => void;
  getBot: (botId: string) => ManagedBotRecord | undefined;
  requireBot: (botId: string) => ManagedBotRecord;
  version: (botId: string) => string;
  changed: (botId: string, kind?: "inflight" | "urgent", turnVersion?: string) => void;
  structural: (botId: string, turn?: ActiveTurn, urgent?: boolean) => void;
  rosterChanged: () => void;
}

async function waitForShutdown(operation: Promise<unknown>, timeoutMs: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      operation.catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function createSubmissionController({
  store,
  coordinator,
  launchPolicy,
  workspaceFiles,
  promptBuilder,
  turnEngine,
  nativeVault,
  nativeRoutines,
  resolvedComputer,
  startScheduler,
  assertOpen,
  getBot,
  requireBot,
  version,
  changed,
  structural,
  rosterChanged,
}: SubmissionControllerOptions) {
  let started = false;
  let sweptQueueItemsCount = 0;

  const queueAdmission = (id: string) => store.queue.byRequestId(id);

  function queuedReceipt(requestId: string, row: QueueAdmission): SubmissionReceipt {
    return {
      requestId,
      status:
        row.status === "interrupted"
          ? "interrupted"
          : row.status === "cancelled"
            ? "rejected"
            : "accepted",
      ...(row.runId && { runId: row.runId }),
      ...(row.status !== "cancelled" && (row.runId || row.status === "queued")
        ? { messageId: userMessageId(row) }
        : {}),
      ...(row.status === "queued"
        ? { turn: "queued" }
        : row.status === "running" || row.status === "completed"
          ? { turn: "started" }
          : {}),
      ...(row.status === "cancelled" ? { message: "The queued message was cancelled." } : {}),
    };
  }

  function senderName(senderId: string): string {
    const sender = store.accounts.getUser(senderId);
    if (!sender) throw new InvalidInput("This sender is not registered.");
    return sender.name;
  }

  function recordedInput(input: Submission): Submission {
    return (
      store.submissions.submission(input.requestId)?.input ?? {
        requestId: input.requestId,
        botId: input.botId,
        senderId: input.senderId,
        text: input.text,
        attachments: input.attachments,
        ...(input.draftBaseRevision !== undefined && {
          draftBaseRevision: input.draftBaseRevision,
        }),
        ...(input.retryOf !== undefined && { retryOf: input.retryOf }),
      }
    );
  }

  function known(input: Submission): SubmissionReceipt | undefined {
    const found = store.submissions.submission(input.requestId);
    const queue = queueAdmission(input.requestId);
    const previous = found?.input ?? queue;
    if (
      previous &&
      (previous.botId !== input.botId ||
        previous.senderId !== input.senderId ||
        previous.text !== input.text ||
        (found &&
          JSON.stringify(found.input.attachments.map(({ id }) => id)) !==
            JSON.stringify(input.attachments.map(({ id }) => id))))
    )
      throw submissionConflict();
    if (queue) {
      const receipt = queuedReceipt(input.requestId, queue);
      return receipt.status === "accepted" && found?.receipt.status === "accepted"
        ? { ...receipt, ...found.receipt, ...(receipt.runId && { runId: receipt.runId }) }
        : receipt;
    }
    if (found?.receipt.status === "accepted" || found?.receipt.status === "interrupted")
      return found.receipt;
    return undefined;
  }

  function checkedVersion(botId: string, expected?: string | number): number | undefined {
    if (expected === undefined) return;
    const current = store.queue.version(botId);
    if (expected !== current && expected !== version(botId))
      throw new Conflict(
        "The conversation changed before your action was sent.",
        "conversation_changed",
      );
    return current;
  }

  function assertDelegationAllowed(sourceBotId: string, targetBotId: string) {
    const source = getBot(sourceBotId);
    if (!source) throw new NotFound("Assistant not found.", "assistant_not_found");
    const policy = promptBuilder.delegationScopeFor(source);
    const reachable = [...policy.personal, ...policy.shared].some(
      (item) => item.id === targetBotId,
    );
    if (!reachable) throw new Conflict("This assistant is not allowed to message that assistant.");
  }

  async function deliverBotMessage(input: {
    sourceBotId: string;
    sourceSessionKey?: string;
    targetBotId: string;
    message: string;
    /** Whether the sending work was allowed to act. Left out, the handoff may not. */
    mayAct?: boolean;
  }) {
    assertOpen();
    if (input.sourceBotId === input.targetBotId)
      throw new Conflict("An assistant cannot message itself.");
    assertDelegationAllowed(input.sourceBotId, input.targetBotId);
    const target = requireBot(input.targetBotId);
    if (turnEngine.activity(target).state === "interrupted") {
      throw new Conflict(
        `${target.name} is paused on an interrupted turn and cannot accept handoff messages right now.`,
      );
    }
    const sourceTurn = turnEngine.toolTurn(input.sourceBotId, input.sourceSessionKey);
    if (input.sourceSessionKey !== undefined && !sourceTurn)
      throw new Conflict("The sending assistant's turn is no longer active.");
    const nextDepth = sourceTurn && "handoffDepth" in sourceTurn ? sourceTurn.handoffDepth + 1 : 1;
    if (nextDepth > MAX_BOT_HANDOFF_HOPS) {
      throw new Conflict(
        "Bot-to-bot handoff limit reached. Let a household member step in before continuing.",
      );
    }
    const source = getBot(input.sourceBotId);
    const sourceName = source?.name ?? input.sourceBotId;
    const text = `Message from ${sourceName} (@${input.sourceBotId}): ${input.message}`;
    store.queue.enqueue({
      botId: target.id,
      requestId: handoffRequestId(
        nextDepth,
        input.mayAct === true,
        handoffProvenance(
          input.sourceBotId,
          sourceTurn && "handoffOrigin" in sourceTurn ? sourceTurn.handoffOrigin : undefined,
          (id) => store.presentations.privateOwner(id),
        ),
      ),
      senderId: `bot:${input.sourceBotId}`,
      senderName: sourceName,
      text,
      files: [],
    });
    // Admission is durable even if the driver never reports the tool result.
    if (sourceTurn) sourceTurn.toolDispatched = true;
    turnEngine.drain(target.id);
    changed(target.id);
    rosterChanged();
  }

  function start(): number {
    assertOpen();
    if (started) return sweptQueueItemsCount;
    started = true;
    // A server exit may have left a claimed item behind. Recover its existing outcome or
    // report an interruption. Only unclaimed work can ever be dispatched from the queue.
    for (const bot of store.managedBots.listManagedBots().filter(({ id }) => getBot(id))) {
      turnEngine.settleLeftovers(bot);
      queueMicrotask(() => turnEngine.drain(bot.id));
    }
    // Whatever is still running belongs to no live dispatcher: an archived assistant or a row from
    // before a crash. Each would hold its assistant's queue shut forever, because a claim waits for
    // no running row.
    sweptQueueItemsCount = store.queue.markRunningInterrupted();
    store.confirmations.expireAllPending();
    if (startScheduler) nativeRoutines.start();
    return sweptQueueItemsCount;
  }

  async function submit(input: HarnessSubmission): Promise<SubmissionReceipt> {
    assertOpen();
    const bot = requireBot(input.botId);
    if (!bot.shared && bot.ownerId !== input.senderId) throw missingBot();
    const previous = known(input);
    if (previous) return previous;
    const hasFallback = launchPolicy.resolveFallback(bot) !== undefined;
    try {
      launchPolicy.requireDriver(bot);
      launchPolicy.resolveCredentialEnv(launchPolicy.credentialFor(bot), bot.harness);
    } catch (error) {
      if (!hasFallback) throw error;
    }
    if (!input.reviewedInterruption && turnEngine.activity(bot).state === "interrupted")
      throw new Conflict(interruptionPendingMessage, "interruption_pending");
    if (!input.text.trim() && !input.attachments.length)
      throw new InvalidInput("Message cannot be empty.");
    const attachments = workspaceFiles.normalizedFiles(bot, input.attachments);
    const expectedVersion = checkedVersion(bot.id, input.conversationVersion);
    const botId = bot.id;
    nativeVault.cancelPending(botId, { actor: input.senderId });
    resolvedComputer?.cancelHandoffs(botId, "user_replied_in_chat");
    store.queue.enqueue({
      botId,
      requestId: input.requestId,
      senderId: input.senderId,
      senderName: senderName(input.senderId),
      text: input.text,
      files: attachments,
      ...(expectedVersion !== undefined ? { expectedVersion } : {}),
    });
    if (!store.submissions.submission(input.requestId))
      store.submissions.intent(recordedInput(input));
    // An interrupted reply was refused above unless this person reviewed it.
    turnEngine.drain(botId, true);
    const receipt = {
      ...queuedReceipt(input.requestId, queueAdmission(input.requestId)!),
      admittedVersion: version(botId),
    };
    store.submissions.receipt(receipt, undefined, input.reviewedInterruption);
    if (receipt.turn === "queued") changed(botId);
    return receipt;
  }

  async function sendQueued(botId: string): Promise<void> {
    assertOpen();
    requireBot(botId);
    if (turnEngine.drain(botId, true)) changed(botId);
  }

  async function lookupSubmission(
    requestId: string,
    botId?: string,
  ): Promise<SubmissionReceipt | null> {
    const queue = queueAdmission(requestId);
    if (queue && getBot(queue.botId) && (botId === undefined || queue.botId === botId))
      return queuedReceipt(requestId, queue);
    const found = store.submissions.submission(requestId);
    if (
      found?.receipt.steered &&
      getBot(found.input.botId) &&
      (botId === undefined || botId === found.input.botId)
    )
      return found.receipt;
    return null;
  }

  async function steer(input: HarnessSubmission): Promise<SubmissionReceipt> {
    assertOpen();
    const bot = requireBot(input.botId);
    if (!bot.shared && bot.ownerId !== input.senderId) throw missingBot();
    const previous = known(input);
    if (previous) return previous;
    const current = turnEngine.active(bot.id);
    const session = coordinator.session(bot.id);
    if (!launchPolicy.requireDriver(bot).capabilities.nativeSteering)
      throw new Conflict("This harness does not support steering.");
    if (
      !current?.driver.capabilities.nativeSteering ||
      !current.sessionId ||
      !session?.steer ||
      current.stopping ||
      current.terminal
    )
      throw new Conflict(nothingToStopMessage, "nothing_to_stop");
    // Steering joins the turn, with its permission and what it may read.
    if (
      !joinable(
        current.handoffOrigin,
        bot.id,
        (id) => store.presentations.privateOwner(id),
        input.senderId,
      )
    )
      throw new Conflict(
        "The assistant is answering something private. Your message can run after it.",
        "turn_private",
      );
    if (current.steering) {
      if (current.steering.requestId === input.requestId) {
        known(input);
        return current.steering.promise;
      }
      throw new Conflict("Another message is being steered into this reply.");
    }
    if (!input.text.trim() && !input.attachments.length)
      throw new InvalidInput("Message cannot be empty.");
    const files = workspaceFiles.normalizedFiles(bot, input.attachments);
    checkedVersion(bot.id, input.conversationVersion);
    nativeVault.cancelPending(bot.id, { actor: input.senderId });
    resolvedComputer?.cancelHandoffs(bot.id, "user_replied_in_chat");
    const name = senderName(input.senderId);
    if (!store.submissions.submission(input.requestId))
      store.submissions.intent(recordedInput(input));
    const send = session.steer.bind(session);
    const promise = (async (): Promise<SubmissionReceipt> => {
      const payload = await workspaceFiles.driverInput(
        current.bot,
        { text: input.text, files, senderName: name },
        current.runId,
      );
      if (turnEngine.active(bot.id) !== current || current.stopping)
        throw new Conflict(runChangedMessage, "run_changed");
      await send(payload);
      if (turnEngine.active(bot.id) !== current || current.stopping)
        throw new Conflict(runChangedMessage, "run_changed");
      const message: Message = {
        id: `harness-steer-${randomUUID()}`,
        role: "user",
        runId: current.runId,
        text: input.text,
        files,
        steered: true,
        sender: { id: input.senderId, name },
        createdAt: nowIso(),
      };
      turnEngine.appendForTurn(current, [message]);
      current.messages.push(message);
      store.submissions.participate(current.runId, input.senderId);
      structural(bot.id, current);
      rosterChanged();
      const receipt: SubmissionReceipt = {
        requestId: input.requestId,
        status: "accepted",
        runId: current.runId,
        messageId: message.id,
        steered: true,
        admittedVersion: version(bot.id),
      };
      store.submissions.receipt(receipt);
      return receipt;
    })().finally(() => {
      current.steering = undefined;
      if (turnEngine.active(bot.id) === current && current.terminal)
        turnEngine.terminal(current, current.terminal);
    });
    current.steering = { requestId: input.requestId, promise };
    return promise;
  }

  async function answerRequest(
    botId: string,
    requestId: string,
    answers: Record<string, string>,
  ): Promise<void> {
    requireBot(botId);
    const current = turnEngine.active(botId);
    const pending = current?.questions.get(requestId);
    const session = coordinator.session(botId);
    if (!current || current.stopping || !pending || pending.answering || !session)
      throw requestNotPending();
    pending.answering = true;
    let refused = false;
    try {
      await session.answerQuestion(pending.providerId, answers);
    } catch {
      // Every driver forgets a question as it answers it, so this one cannot be tried again.
      refused = true;
    }
    pending.answering = false;
    if (turnEngine.active(botId) !== current || current.stopping) throw requestNotPending();
    if (refused) turnEngine.dropQuestion(current, requestId);
    else {
      current.answeredQuestion = true;
      current.questions.delete(requestId);
    }
    turnEngine.showWhoItWaitsFor(current);
    structural(botId, undefined, true);
    rosterChanged();
    if (current.terminal) turnEngine.terminal(current, current.terminal);
    if (refused)
      throw new Conflict(
        "The assistant is no longer waiting for this answer. Send it as a message instead.",
        "request_not_pending",
      );
  }

  async function stop(botId: string, runId?: string): Promise<void> {
    requireBot(botId);
    const current = turnEngine.active(botId);
    if (!current || current.stopping) throw new Conflict(nothingToStopMessage, "nothing_to_stop");
    if (runId !== undefined && current.runId !== runId)
      throw new Conflict(runChangedMessage, "run_changed");
    current.stopping = true;
    nativeVault.cancelPending(botId);
    const session = current.sessionId ? coordinator.session(botId) : undefined;
    try {
      if (session) {
        await waitForShutdown(
          Promise.resolve().then(() => session.interrupt(current.runId)),
          5_000,
        );
      }
    } finally {
      // A session.closed event may have settled this run while interrupt was in flight.
      // Bound the caller’s wait. The closing slot still gates follow-ups until disposal settles.
      if (turnEngine.active(botId) === current) {
        await waitForShutdown(coordinator.retireSession(botId), 10_000);
        if (turnEngine.active(botId) === current) {
          turnEngine.finish(current, "interrupted", "The reply was stopped.");
        }
      }
    }
  }

  return {
    get sweptQueueItems() {
      return sweptQueueItemsCount;
    },
    start,
    deliverBotMessage,
    submit,
    lookupSubmission,
    sendQueued,
    steer,
    answerRequest,
    stop,
  };
}
