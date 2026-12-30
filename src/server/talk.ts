import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { withoutDraftClause } from "../shared/errors.js";
import { cutText } from "../shared/cut-text.js";
import { isConversationReply, isProgressLine } from "../shared/message-origin.js";
import { markdownPlain } from "../shared/plain-text.js";
import type {
  Bot,
  Conversation,
  Message,
  RealtimeSessionInput,
  RequireCapability,
  Runtime,
  SubmissionReceipt,
} from "../shared/types.js";
import {
  DEFAULT_TALK_VOICE,
  MAX_HEARD_LINES,
  MAX_TALK_ANSWER,
  MAX_TALK_PROGRESS,
  TALK_TOOL,
  type TalkAnswer,
  type TalkProgress,
} from "../shared/voice.js";
import { apiRoute } from "./api-route.js";
import { signedIn } from "./auth.js";
import { assistantNotFoundError, redactAgents, type Roster } from "./bot-access.js";
import type { BotDirectory } from "./bot-routes.js";
import { httpError } from "./http-error.js";
import type { Store } from "./store.js";
import { withAdmission } from "./store-submissions.js";

// Each Talk start mints a paid Realtime session on the household's ChatGPT sign-in.
const MINT_INTERVAL_MS = 5_000;
const MINTS_PER_HOUR = 20;
// How long one ask waits for the reply before answering "working"; the client asks again.
const ASK_WAIT_MS = 20_000;
const RECHECK_MS = 2_000;
// A request the runtime admitted but no read shows for this long is gone from the chat, as after a reset.
const MISSING_MS = 30_000;
// Discovery reads the runtime's run endings every five seconds, but can stall behind another long run.
// A steered run with no reported ending keeps working this long, then is reported as unconfirmed,
// never as finished: its replies may be partial work.
const SETTLE_MS = 180_000;
const running = ["thinking", "working"];

const clean = (text: string | undefined, limit: number) =>
  cutText(
    (text ?? "")
      .replace(/[\p{Cc}\p{Cf}]+/gu, " ")
      .replace(/\s+/g, " ")
      .trim(),
    limit,
  );

/**
 * What the voice model is told. It names only this assistant, from its name and description,
 * so nothing about another member's private assistant reaches the voice session.
 */
export function talkPersona(bot: Pick<Bot, "name" | "description">) {
  const name = clean(bot.name, 80) || "the assistant";
  const description = clean(bot.description, 400);
  return [
    `You are the speaking voice of ${name}, a household assistant${description ? `: ${description}` : "."}`,
    `${name} does the real work. You listen, pass requests on and read answers back.`,
    `For every real request, such as a question, task, lookup, reminder or anything that needs knowledge, memory or tools, call ${TALK_TOOL} once with the person's own words in "request". Do not answer from your own knowledge and do not reword what they asked.`,
    "You may answer greetings, thanks and small talk yourself, in a sentence.",
    'While you wait for a result, say one short filler such as "Let me check." Do not repeat it.',
    `When a result says ${name} is working and quotes what it is doing, tell the person that in one short sentence in your own words, then wait. Do not repeat it and do not read the quote word for word if it is long.`,
    "Read results back conversationally and briefly. Never read Markdown, lists, tables, code or web addresses aloud. Summarize them and say the details are in the chat.",
    "If a result says an approval or a question is waiting, tell the person to check the screen to answer it.",
    "If a result says the work is still going, say the answer will follow, then wait. Do not call the tool again for the same request.",
    "Speak in the language the person uses.",
  ].join("\n");
}

export function talkTools(name: string): RealtimeSessionInput["tools"] {
  return [
    {
      type: "function",
      name: TALK_TOOL,
      description: `Send the person's request to ${clean(name, 80) || "the assistant"} and get the answer. Use the person's own words.`,
      parameters: {
        type: "object",
        properties: {
          request: { type: "string", description: "The person's request, in their own words." },
        },
        required: ["request"],
        additionalProperties: false,
      },
    },
  ];
}

/** The sentence ends in Chinese and Japanese, which no space follows. */
const CJK_ENDS = ["。", "！", "？"];

/** A reply short enough to speak. It ends at a sentence when one ends late enough, and points to the chat for the rest. */
export function spokenText(text: string, limit = MAX_TALK_ANSWER) {
  const trimmed = text.trim();
  if (trimmed.length <= limit) return trimmed;
  const head = cutText(trimmed, limit - 40);
  const sentence = Math.max(
    ...[". ", "! ", "? ", "\n", ...CJK_ENDS].map((mark) => head.lastIndexOf(mark)),
  );
  // Text with no space in it, as in Chinese or Japanese or a run of emoji, or only one early on, is cut where the limit
  // falls, not after its first word or character. A space counts only when it is late enough, as in `excerpt`.
  const space = head.lastIndexOf(" ");
  const cut =
    sentence > head.length * 0.6
      ? head.slice(0, sentence + 1)
      : head.slice(0, space >= head.length * 0.6 ? space : head.length);
  return `${cut.trim()} The rest is in the chat.`;
}

/** Several replies to one request, latest first in importance: earlier ones are left to the chat when they do not fit. */
export function spokenReplies(texts: string[], limit = MAX_TALK_ANSWER) {
  const kept: string[] = [];
  let size = 0;
  for (const text of [...texts].reverse()) {
    if (kept.length && size + text.length + 2 > limit - 40) break;
    kept.unshift(text);
    size += text.length + 2;
  }
  const spoken = spokenText(kept.join("\n\n"), limit);
  return kept.length < texts.length && spoken.length <= limit - 32
    ? `${spoken} Earlier parts are in the chat.`
    : spoken;
}

/**
 * The saved messages of a conversation read anchored at a request, and which of them belong to it: the
 * ones after it in its run, else those before the next person's message. Undefined while the request
 * itself is not readable. Only what came after the request counts: the run's earlier replies answered
 * something else.
 */
function requestMessages(receipt: SubmissionReceipt, conversation: Conversation) {
  const messages = conversation.messages.filter((message) => !message.id.endsWith("-inflight"));
  // A person's message is named by the receipt's row, or by its request ID.
  const sent = messages.findIndex(
    (message) =>
      message.role === "user" &&
      (message.id === receipt.requestId || message.id === receipt.messageId),
  );
  if (sent < 0) return undefined;
  const later = messages.slice(sent + 1);
  const inRun = receipt.runId ? later.filter((message) => message.runId === receipt.runId) : [];
  const next = later.findIndex((message) => message.role === "user");
  const turn = later.slice(0, next < 0 ? undefined : next);
  return {
    messages,
    sent,
    later,
    own: inRun.length ? inRun : turn,
    // A steer joins the run of the message before it. Its lines come after its own prompt, so the earlier
    // request, which this turn ends at, never takes them to say as well.
    progress: receipt.runId ? turn.filter((message) => message.runId === receipt.runId) : turn,
  };
}

/** A progress line as one short spoken sentence or two: plain words, cut at a sentence when long. */
export function spokenProgress(text: string, limit = MAX_TALK_PROGRESS) {
  const plain = markdownPlain(text)
    .replace(/[\p{Cc}\p{Cf}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (plain.length <= limit) return plain;
  const head = cutText(plain, limit);
  const sentence = Math.max(
    ...[". ", "! ", "? ", ...CJK_ENDS].map((mark) => head.lastIndexOf(mark)),
  );
  const space = head.lastIndexOf(" ");
  return (
    sentence > limit * 0.5
      ? head.slice(0, sentence + 1)
      : head.slice(0, space >= head.length * 0.6 ? space : head.length)
  ).trim();
}

/**
 * What a still-working request has newly said it is doing: the progress lines of its own turn (from its
 * message to the next person's) that the
 * client has not reported hearing. Every new line is named so none is said later, but only the newest
 * is returned to say, so a burst after a pause is one sentence, not a backlog. `reply` turns a message
 * into what this person may read. Undefined when nothing new can be said.
 */
export function talkProgress(
  receipt: SubmissionReceipt,
  conversation: Conversation,
  reply: (message: Message) => Message,
  heard: ReadonlySet<string>,
): TalkProgress | undefined {
  const fresh = (requestMessages(receipt, conversation)?.progress ?? [])
    .map(reply)
    .filter(isProgressLine)
    .filter((message) => !heard.has(message.id))
    .map((message) => ({ id: message.id, text: spokenProgress(message.text) }));
  const text = fresh.findLast((line) => line.text)?.text;
  return text ? { ids: fresh.map((line) => line.id), text } : undefined;
}

export type RunOutcome = "completed" | "failed" | "interrupted";
/**
 * Where a submitted request stands in a conversation read anchored at its message, with the turn
 * before it: undefined while it runs or is not yet visible, "missing" when the read shows neither it
 * nor its run, and "settling" when a steered request's run ended but the runtime has not yet said how.
 * `outcome` is how the runtime reported the request's run ending, once discovered. `reply` turns a
 * message into what this person may read.
 */
export function talkAnswer(
  receipt: SubmissionReceipt,
  conversation: Conversation,
  reply: (message: Message) => Message = (message) => message,
  outcome?: RunOutcome,
): TalkAnswer | "missing" | "settling" | undefined {
  if (receipt.status === "rejected") {
    const text = withoutDraftClause(receipt.message ?? "");
    return { state: "refused", ...(text ? { text } : {}) };
  }
  if (receipt.status === "interrupted") return { state: "interrupted" };
  if (receipt.status !== "accepted") return undefined;
  // A typed stop phrase ended voice chat and sent nothing to the assistant, so no turn will ever show.
  if (receipt.turn === "none")
    return {
      state: "refused",
      text: receipt.message || "Voice chat ended. Nothing was sent to the assistant.",
    };
  const { activity } = conversation;
  const active = ["waiting", "blocked", ...running].includes(activity.state);
  // Without a run ID, any work may be this request's.
  const ours = receipt.runId ? activity.runId === receipt.runId : active;
  if (ours && activity.state === "waiting") return { state: "needsApproval" };
  if (ours && activity.state === "blocked") {
    const text = conversation.attention?.[0]?.title;
    return { state: "needsAnswer", ...(text !== undefined ? { text } : {}) };
  }
  if (ours && activity.state === "interrupted") return { state: "interrupted" };
  if (ours && running.includes(activity.state)) return undefined;
  const request = requestMessages(receipt, conversation);
  if (!request) return ours ? undefined : "missing";
  const { messages, sent, later, own } = request;
  if (outcome === "interrupted") return { state: "interrupted" };
  // No other turn followed, so an outcome without a run names this request's turn.
  const latest = !later.some(
    (message) => message.role === "user" && (!receipt.runId || message.runId !== receipt.runId),
  );
  if (latest && !activity.runId && activity.state === "interrupted")
    return { state: "interrupted" };
  // A steer joins a run an earlier message started. Its receipt settles at admission, so only the
  // run's own reported ending tells a finished run from an interrupted one.
  const steered =
    !!receipt.runId &&
    messages
      .slice(0, sent)
      .some((message) => message.role === "user" && message.runId === receipt.runId);
  if (steered && !outcome) return "settling";
  const replies = own.filter(isConversationReply);
  const texts = replies
    .map((message) => reply(message))
    .filter(isConversationReply)
    .map((message) => message.text.trim())
    .filter(Boolean);
  if (!texts.length && (outcome === "failed" || (latest && activity.state === "failed")))
    return { state: "refused", text: "The assistant could not finish this request." };
  return { state: "done", text: spokenReplies(texts) };
}

/** Admits one mint per person every few seconds, and a bounded number an hour. */
export class MintLimit {
  private readonly mints = new Map<string, number[]>();
  constructor(private readonly now: () => number = Date.now) {}
  take(userId: string) {
    const now = this.now();
    const recent = (this.mints.get(userId) ?? []).filter((at) => now - at < 3_600_000);
    const latest = recent.at(-1);
    if (latest !== undefined && now - latest < MINT_INTERVAL_MS)
      throw httpError(429, "Talk is already starting. Wait a moment, then try again.");
    if (recent.length >= MINTS_PER_HOUR)
      throw httpError(
        429,
        "Talk has started many times this hour. Try again later, or type your message.",
      );
    recent.push(now);
    this.mints.set(userId, recent);
  }
}

/** Live Talk: a Realtime credential for the browser, and spoken requests sent as ordinary messages. */
export function installTalkRoutes(
  app: FastifyInstance,
  collaborators: {
    runtime: Runtime;
    store: Store;
    roster: Roster;
    directory: BotDirectory;
    requireCapability: RequireCapability;
    send: (
      botId: string,
      requesterId: string,
      requestId: string,
      text: string,
    ) => Promise<SubmissionReceipt>;
    now?: () => number;
    waitMs?: number;
  },
) {
  const { runtime, store, roster, directory, requireCapability, send } = collaborators;
  const now = collaborators.now ?? (() => Date.now()),
    waitMs = collaborators.waitMs ?? ASK_WAIT_MS;
  const limit = new MintLimit(now);
  apiRoute(
    app,
    "POST /bots/:id/talk/session",
    { before: (req) => requireCapability("liveVoice", req.params.id) },
    async (req, _body, reply) => {
      if (!runtime.realtimeSession)
        throw httpError(409, "Live voice is unavailable on this server.");
      limit.take(signedIn(req).id);
      const bots = await runtime.listBots();
      const row = bots.find((bot) => bot.id === req.params.id);
      if (!row) throw assistantNotFoundError();
      const bot = directory.decorate(row, signedIn(req).id);
      const session = await runtime.realtimeSession({
        voice: bot.voice ?? DEFAULT_TALK_VOICE,
        instructions: talkPersona(bot),
        tools: talkTools(bot.name),
      });
      reply.header("Cache-Control", "no-store");
      return session;
    },
  );
  // `heard` names the progress lines this client already said, so the same one is never said twice.
  const ask = z
    .object({
      requestId: z.uuid(),
      request: z.string().trim().min(1).max(4000),
      heard: z.array(z.string().min(1).max(512)).max(MAX_HEARD_LINES).optional(),
    })
    .strict();
  // When each admitted request was first missing from its anchored read, or first seen with its
  // steered run ended but no reported outcome, to tell a slow write from a lost one.
  const missing = new Map<string, number>(),
    settling = new Map<string, number>();
  const waited = (since: Map<string, number>, requestId: string, limit: number) => {
    const first = since.get(requestId) ?? now();
    since.set(requestId, first);
    return now() - first >= limit;
  };
  apiRoute(
    app,
    "POST /bots/:id/talk/ask",
    { body: ask },
    async (req, { requestId, request, heard }, reply) => {
      const botId = req.params.id,
        userId = signedIn(req).id;
      reply.header("Cache-Control", "no-store");
      // The same ID returns the recorded request instead of sending it twice.
      let receipt = await send(botId, userId, requestId, request);
      const idempotent = (await runtime.capabilities(botId)).idempotency.supported;
      // The runtime settles an admitted request's receipt, as when its work is interrupted; the recorded one stays as admitted.
      // A lookup never carries the admission's turn, so an accepted one keeps the turn this request was admitted with.
      const refresh = async () => {
        if (!idempotent || !["accepted", "uncertain"].includes(receipt.status)) return;
        const known = await runtime.lookupSubmission(requestId, botId).catch(() => null);
        if (known && known.status !== "uncertain") {
          store.submissions.receipt(known);
          receipt = withAdmission(known, receipt);
        }
      };
      await refresh();
      if (receipt.status === "uncertain") return { state: "working" };
      const redact = await redactAgents(store, roster, userId);
      const deadline = now() + waitMs;
      for (const since of [missing, settling])
        for (const [id, at] of since) if (now() - at > 10 * MISSING_MS) since.delete(id);
      let wake: (() => void) | undefined;
      // Streamed tokens change nothing this waits for; a structural change may settle the run.
      const unwatch = runtime.watch?.(botId, (kind) => {
        if (kind !== "inflight") wake?.();
      });
      try {
        for (;;) {
          // Anchored at the request and the turn before it, so later turns never push it out of the
          // read, and a steer shows the run it joined.
          const conversation = await runtime.conversation(botId, {
            window: { start: requestId, turns: 1 },
          });
          const redactedAttention = redact.attention(conversation.attention);
          if (redactedAttention !== undefined) conversation.attention = redactedAttention;
          else delete conversation.attention;
          const answer = talkAnswer(
            receipt,
            conversation,
            redact.message,
            receipt.runId ? store.events.runOutcome(botId, receipt.runId) : undefined,
          );
          // Each wait counts only while its condition holds without a break.
          if (answer !== "missing") missing.delete(requestId);
          if (answer !== "settling") settling.delete(requestId);
          if (answer === "missing" && waited(missing, requestId, MISSING_MS)) {
            missing.delete(requestId);
            return {
              state: "refused",
              text: "This request is no longer in the chat. Check the chat before asking again.",
            };
          }
          if (answer === "settling" && waited(settling, requestId, SETTLE_MS)) {
            settling.delete(requestId);
            return {
              state: "refused",
              text: "I could not confirm this request finished. Check the chat for its answer.",
            };
          }
          if (answer && answer !== "missing" && answer !== "settling") return answer;
          // Still working: a new progress line is worth telling the person now, not after the answer.
          const progress =
            answer === undefined
              ? talkProgress(receipt, conversation, redact.message, new Set(heard))
              : undefined;
          if (progress) return { state: "working", progress };
          const left = deadline - now();
          if (left <= 0) return { state: "working" };
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, Math.min(left, RECHECK_MS));
            wake = () => {
              clearTimeout(timer);
              resolve();
            };
          });
          wake = undefined;
          await refresh();
        }
      } finally {
        unwatch?.();
      }
    },
  );
}
