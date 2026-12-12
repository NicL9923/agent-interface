import { apiRoute } from "./api-route.js";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { signedIn } from "./auth.js";
import {
  ACTIVE_ACTIVITY_STATES,
  type Activity,
  type ActivityState,
  type AttentionRequest,
  type FileRef,
  type Message,
  type Runtime,
} from "../shared/types.js";
import type {
  ExperienceRequest,
  ExperienceResult,
  TodayItem,
  TodayLearningProposal,
  TodayMorningBrief,
  TodayOverview,
  TodayReadyDraft,
} from "../shared/experience.js";
import {
  replyCardsFromText,
  validReplyCardState,
  type EmailCard,
  type EventCard,
} from "../shared/reply-cards.js";
import { MORNING_BRIEF_ROUTINE_NAME } from "../shared/main-assistant.js";
import { wireRevision } from "./memory-routes.js";
import { routinePresets } from "../shared/routine-presets.js";
import { parseCronDeliveryPrefix, stripCronDeliveryPrefix } from "../shared/routine-runs.js";
import type { Store } from "./store.js";
import { MEMORY_LIMITS } from "./store-memory.js";
import { isConversationReply } from "../shared/message-origin.js";
import { HISTORY_PAGE_TURNS } from "../shared/history.js";
import { markdownPlain } from "../shared/plain-text.js";
import {
  assistantNotFoundError,
  redactAgents,
  Roster,
  routineById,
  visibleBots,
} from "./bot-access.js";
import { nameRequesters } from "./vault.js";
import { contentEtag } from "./etag.js";
import { readMessage } from "./conversation-view.js";
import { httpError } from "./http-error.js";
import { id, messageIdSchema, ianaTimezone } from "./schemas.js";
import { assertDeliveryPrivate, serialDelivery } from "./collaboration.js";
import { limiter } from "./concurrency.js";
const target = z.enum(["memory", "user"]);
const revision = z.string().regex(/^[a-f0-9]{64}$/);
const iso = z.string().datetime({ offset: true });
export async function assertRoutineEditable(
  runtime: Runtime,
  store: Store,
  routineId: string,
  botId: unknown,
) {
  if (!runtime.experienceRequest) return;
  // Trials belong to one assistant's routine: another assistant's job with the same ID is a different routine.
  for (const trial of store.routines
    .routineTrials(routineId)
    .filter((trial) => trial.botId === botId)) {
    try {
      const response = await runtime.experienceRequest({
        operation: "run_receipt",
        profile: trial.botId,
        routineId,
        requestId: trial.requestId,
        senderId: trial.userId,
      });
      if ("status" in response)
        store.routines.recordRoutineTrialStatus(
          trial.requestId,
          response.status === "uncertain" && response.ownerStatus === "unknown"
            ? "settled"
            : response.status,
        );
      if ("status" in response && response.status === "accepted")
        throw httpError(
          409,
          "This routine has a trial running. Wait for its result before changing or deleting it.",
        );
      if (
        "status" in response &&
        response.status === "uncertain" &&
        "executionId" in response &&
        (!("ownerStatus" in response) || response.ownerStatus !== "unknown")
      )
        throw httpError(
          409,
          "The native trial owner is still unconfirmed. Check the trial result before changing this routine.",
        );
    } catch (error) {
      if ((error as { statusCode?: number }).statusCode === 404) {
        store.routines.recordRoutineTrialStatus(trial.requestId, "settled");
        continue;
      }
      throw error;
    }
  }
}
/** The runtime may change history without a roster preview change, as another client can. A recap is read again after this long. */
const RECAP_MS = 5 * 60_000;
/**
 * How long Today waits for an assistant's read before answering without it. One long chat's cold read took 8.4 s on
 * production and held every other assistant's answer. Its read goes on, and the next Today, which the web asks for
 * soon after, takes its answer.
 */
export const TODAY_WAIT_MS = 2_000;
/** How long a read that finished after Today answered still answers the next Today, as new as a fresh read would be. */
export const TODAY_LATE_MS = 5_000;
const settled = (activity: { state: ActivityState; runId?: string }) =>
  !activity.runId && !ACTIVE_ACTIVITY_STATES.has(activity.state);
type Recap = {
  latest?: Pick<Message, "id" | "text" | "createdAt" | "files">;
  files: FileRef[];
  eventFiles: [string, FileRef[]][];
};
/** One assistant's check for Today: its current state and recap. */
type Check = {
  activity: Activity;
  attention?: AttentionRequest[];
  recap: Recap;
};
const uniqueFiles = (files: FileRef[]) => [
  ...new Map(files.map((file) => [file.id, file])).values(),
];
/** What Today shows from an assistant's redacted history: its latest reply and the files of unread work. */
function summarize(
  messages: Message[],
  events: { id: string; runId?: string }[],
  unreadRuns: Set<string>,
  since: string,
): Recap {
  const latest = messages.findLast(isConversationReply);
  const eventFiles: Recap["eventFiles"] = [];
  for (const event of events) {
    const files = messages
      .filter((message) => message.runId === event.runId && message.role !== "user")
      .flatMap((message) => message.files ?? []);
    if (files.length) eventFiles.push([event.id, uniqueFiles(files)]);
  }
  const files = messages
    .filter(
      (message) =>
        (message.createdAt && Date.parse(message.createdAt) > Date.parse(since)) ||
        (message.runId && unreadRuns.has(message.runId) && message.role !== "user"),
    )
    .flatMap((message) => message.files ?? []);
  return {
    latest: latest && {
      id: latest.id,
      text: latest.text,
      createdAt: latest.createdAt,
      files: latest.files,
    },
    files: uniqueFiles(files),
    eventFiles,
  };
}
export async function installExperienceRoutes(
  app: FastifyInstance,
  runtime: Runtime,
  store: Store,
  roster = new Roster(runtime),
) {
  // Each person's latest Today recap per assistant, from its last full history read.
  const recaps = new Map<string, { key: string; at: number; recap: Recap }>();
  // Each person's check per assistant that a Today started, until a Today takes its answer. One that outlasted
  // TODAY_WAIT_MS stays for the next Today with the same recap key; `done` is when it finished.
  const checks = new Map<string, { key: string; value: Promise<Check>; done?: number }>();
  // At most four assistants are read at once across every Today; the next starts as soon as one finishes.
  const reading = limiter(4);
  const bot = async (botId: string) => {
    if (!(await runtime.listBots()).some((row) => row.id === botId)) throw assistantNotFoundError();
  };
  const request = async <R extends ExperienceRequest>(
    input: R,
  ): Promise<ExperienceResult<R["operation"]>> => {
    await bot(input.profile);
    if (!runtime.experienceRequest)
      throw httpError(409, "Memory and routine preview support are unavailable on this runtime.");
    return runtime.experienceRequest(input);
  };
  apiRoute(app, "GET /today", {}, async (req, _, reply) => {
    const userId = signedIn(req).id;
    const now = new Date();
    // `pending=1`: answer after TODAY_WAIT_MS with slow assistants marked pending. A client that does not ask, such as
    // an installed iOS build, would show a pending assistant as one it could not check, so it gets every answer.
    const query = z
      .object({ since: iso.optional(), pending: z.literal("1").optional() })
      .strict()
      .parse(req.query);
    // Before a first catch-up the recap covers a day, starting on a whole minute so polls within it can revalidate.
    const since = new Date(
      query.since ??
        store.events.todaySeen(userId) ??
        Math.floor((now.getTime() - 86400000) / 60_000) * 60_000,
    ).toISOString();
    if (Date.parse(since) > now.getTime() + 60_000)
      throw httpError(400, "The recap start cannot be in the future");
    // Capture the ingestion page before any awaited native read. A completion
    // discovered during those reads belongs to the next page, even when its
    // native occurredAt precedes the person's last visit.
    const upperFrontier = store.events.latestEventFrontier();
    // Upcoming routines are read alongside the recaps. A scheduler outage leaves the rest of Today useful.
    const routines = (async () => runtime.routines())().catch(() => undefined);
    const bots = await visibleBots(runtime, store, userId);
    // The redactor reads which assistants are private in this same tick, so this version names
    // exactly the privacy it applies. A recap is reused, or saved, only under that version.
    const privacyVersion = store.privacyVersion;
    const redact = await redactAgents(store, roster, userId);
    const page = store.events.eventPage(
      userId,
      query.since ? 0 : store.events.todayFrontier(userId),
      upperFrontier,
      bots.map((bot) => bot.id),
      query.since || !store.events.todaySeen(userId) ? since : undefined,
    );
    const eventFiles = new Map<string, (typeof page.events)[number]["files"]>();
    // Redaction also matches every name a hidden assistant has had.
    const hidden = store.presentations
      .privateBots()
      .filter((row) => row.ownerId !== userId)
      .map((row) => row.botId)
      .sort((a, b) => a.localeCompare(b));
    const names = hidden.length ? await roster.names() : undefined;
    const privacy = JSON.stringify([
      privacyVersion,
      hidden.map((botId) => [
        botId,
        [...(names?.get(botId) ?? [])].sort((a, b) => a.localeCompare(b)),
      ]),
    ]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<undefined>((resolve) => {
      if (query.pending) timer = setTimeout(() => resolve(undefined), TODAY_WAIT_MS);
    });
    const check = async (
      bot: { id: string },
      events: typeof page.events,
      unreadRuns: string[],
      key: string,
      cacheKey: string,
    ): Promise<Check> => {
      // An unchanged roster preview means no new message, so a settled assistant's recap is
      // reused and only its current state is read. History is read again after it changes.
      const cached = recaps.get(cacheKey);
      const reusable =
        cached?.key === key && Date.now() - cached.at < RECAP_MS ? cached.recap : undefined;
      const state = reusable && (await runtime.conversation(bot.id, { history: false }));
      if (reusable && state && settled(state.activity)) return { ...state, recap: reusable };
      // A recent window is enough: its context holds every earlier message with files. Only a window without a reply
      // reads the whole history. The latest page is the window a chat opens with, so a Today beside an open chat shares
      // its read; a smaller window would not be smaller, since a window without a start is always a whole page.
      let read = await runtime.conversation(bot.id, { window: { turns: HISTORY_PAGE_TURNS } });
      if (read.window?.earlier && !read.messages.some(isConversationReply))
        read = await runtime.conversation(bot.id);
      const messages = [...(read.window?.context ?? []), ...read.messages];
      const recap = summarize(messages.map(redact.message), events, new Set(unreadRuns), since);
      if (settled(read.activity) && store.privacyVersion === privacyVersion)
        recaps.set(cacheKey, { key, at: Date.now(), recap });
      else recaps.delete(cacheKey);
      return { ...read, recap };
    };
    const items: TodayItem[] = await Promise.all(
      bots.map(async (bot): Promise<TodayItem> => {
        const events = page.events.filter(
          (event) => event.botId === bot.id && event.kind === "completed" && event.runId,
        );
        const unreadRuns = [...new Set(events.map((event) => event.runId!))].sort();
        const key = JSON.stringify([
          bot.sessionId,
          bot.lastMessage,
          since,
          unreadRuns,
          events.map((event) => event.id),
          privacy,
        ]);
        const cacheKey = `${userId}\0${bot.id}`;
        // A check another Today started for the same recap is taken while on its way or just finished; otherwise a new one.
        let entry = checks.get(cacheKey);
        if (
          !entry ||
          entry.key !== key ||
          (entry.done !== undefined && Date.now() - entry.done >= TODAY_LATE_MS)
        ) {
          const started = {
            key,
            value: reading(() => check(bot, events, unreadRuns, key, cacheKey)),
          } as NonNullable<typeof entry>;
          started.value.then(
            () => {
              started.done = Date.now();
            },
            () => {
              if (checks.get(cacheKey) === started) checks.delete(cacheKey);
            },
          );
          checks.set(cacheKey, (entry = started));
        }
        const taken = entry;
        const answer = await Promise.race([
          taken.value.then(
            (value) => ({ value }),
            () => ({ value: undefined }),
          ),
          deadline,
        ]);
        if (!answer) {
          // Not yet read: the roster's activity, and the files and reply of this same recap when one was saved. It is
          // listed as unchecked too, so a client that does not know `pending` says its state is unknown.
          const cached = recaps.get(cacheKey);
          const recap = cached?.key === key ? cached.recap : undefined;
          return {
            botId: bot.id,
            botName: bot.name,
            activity: { state: bot.activity },
            attention: [],
            pending: true,
            ...(recap?.latest
              ? { latestMessage: { ...recap.latest, text: redact.text(recap.latest.text) } }
              : {}),
            files: recap?.files ?? [],
          };
        }
        if (checks.get(cacheKey) === taken) checks.delete(cacheKey);
        if (!answer.value)
          return {
            botId: bot.id,
            botName: bot.name,
            activity: { state: "disconnected" as const },
            attention: [],
            files: [],
            error: "Could not read this conversation. Open it to reconnect.",
          };
        const { activity, attention, recap } = answer.value;
        for (const [eventId, files] of recap.eventFiles) eventFiles.set(eventId, files);
        return {
          botId: bot.id,
          botName: bot.name,
          activity,
          attention:
            nameRequesters(attention, (userId) => store.accounts.getUser(userId)?.name) ?? [],
          ...(recap.latest
            ? { latestMessage: { ...recap.latest, text: redact.text(recap.latest.text) } }
            : {}),
          files: recap.files,
        };
      }),
    );
    clearTimeout(timer);
    for (const key of checks.keys())
      if (key.startsWith(`${userId}\0`) && !bots.some((bot) => key === `${userId}\0${bot.id}`))
        checks.delete(key);
    for (const key of recaps.keys())
      if (key.startsWith(`${userId}\0`) && !bots.some((bot) => key === `${userId}\0${bot.id}`))
        recaps.delete(key);
    const ids = new Set(bots.map((bot) => bot.id));
    const namesById = new Map(bots.map((bot) => [bot.id, bot.name]));
    const botIds = bots.map((bot) => bot.id);
    // Check-ins run every few hours and usually say nothing, so they are not scheduled work to show.
    const upcoming = ((await routines) ?? [])
      .filter(
        (row) =>
          ids.has(row.botId) &&
          row.enabled &&
          row.nextRunAt &&
          !store.checkIns.isCheckIn(row.botId, row.id),
      )
      .sort((a, b) => Date.parse(a.nextRunAt!) - Date.parse(b.nextRunAt!))
      .slice(0, 10)
      // Today never shows where a routine posts, so it never reads the room catalog to hide rooms someone cannot open.
      .map(({ roomIds: _, ...row }) => row);
    const confirmations = store.confirmations
      .listPendingForBots(botIds, 50)
      .map((item) => ({ ...item, botName: namesById.get(item.botId) ?? item.botId }));
    const tasks = store.tasks
      .listForBots(botIds, { status: "open", limit: 50 })
      .map((task) => ({ ...task, botName: namesById.get(task.botId) ?? task.botId }));
    const learningProposals: TodayLearningProposal[] = bots.flatMap((bot) =>
      store.memory.listPending(bot.id).map((rev) => ({
        botId: bot.id,
        botName: bot.name,
        revision: wireRevision(rev),
      })),
    );
    const readyDrafts: TodayReadyDraft[] = items.flatMap((item) => {
      const recentStored = store.transcripts
        .listPage(item.botId, { limit: 16 })
        .messages.filter((msg) => msg.role === "assistant" && msg.text)
        .slice(-6)
        .reverse();
      const candidates = recentStored.length
        ? recentStored
        : item.latestMessage?.text
          ? [item.latestMessage]
          : [];
      const seenCardIds = new Set<string>();
      const drafts: TodayReadyDraft[] = [];
      for (const msg of candidates) {
        const cards = replyCardsFromText(msg.text).filter(
          (card): card is EmailCard | EventCard => card.type === "email" || card.type === "event",
        );
        for (const card of cards) {
          if (seenCardIds.has(card.id)) continue;
          seenCardIds.add(card.id);
          drafts.push({
            botId: item.botId,
            botName: item.botName,
            messageId: msg.id,
            ...(msg.createdAt ? { createdAt: msg.createdAt } : {}),
            card,
          });
        }
      }
      return drafts;
    });
    let morningBrief: TodayMorningBrief | undefined;
    const mainBotId = store.personalState.preferences(userId).mainBotId;
    if (mainBotId && ids.has(mainBotId)) {
      const recentMain = store.transcripts.listPage(mainBotId, { limit: 30 }).messages;
      const assistantMessages = [...recentMain]
        .reverse()
        .filter((msg) => msg.role === "assistant" && msg.text.trim());
      const briefJobIds = new Set(
        store.checkIns
          .currentBriefs()
          .filter((job) => job.botId === mainBotId && job.userId === userId)
          .map((job) => job.jobId),
      );
      const briefNeedle = MORNING_BRIEF_ROUTINE_NAME.toLowerCase();
      const normalizedLabel = (raw: string) =>
        raw
          .replace(/^\[bot:[^\]]+\]\s*/u, "")
          .trim()
          .toLowerCase();
      const canonicalBrief =
        briefJobIds.size > 0
          ? assistantMessages.find(
              (msg) => !!msg.origin?.routineId && briefJobIds.has(msg.origin.routineId),
            )
          : undefined;
      const briefMessage =
        canonicalBrief ??
        assistantMessages.find((msg) => {
          if (msg.origin?.routineId) return false;
          const origin = msg.origin;
          if (origin?.kind === "scheduled") {
            const label = normalizedLabel(origin.title ?? origin.name ?? "");
            if (label === briefNeedle) return true;
          }
          const deliveredName = parseCronDeliveryPrefix(msg.text.trimStart());
          return !!deliveredName && normalizedLabel(deliveredName) === briefNeedle;
        });
      if (briefMessage) {
        const cleanText = redact.text(stripCronDeliveryPrefix(briefMessage.text));
        morningBrief = {
          botId: mainBotId,
          botName: namesById.get(mainBotId) ?? mainBotId,
          messageId: briefMessage.id,
          text: cleanText,
          createdAt: briefMessage.createdAt ?? now.toISOString(),
          cards: replyCardsFromText(cleanText),
        };
      }
    }
    const content = {
      since,
      frontier: page.frontier,
      hasMore: page.hasMore,
      items,
      // Today shows each result as one plain line on web and iOS, so a reply's Markdown becomes its words.
      events: page.events
        .filter((event) => ids.has(event.botId))
        .map((event) => ({
          ...event,
          ...(event.body ? { body: markdownPlain(event.body) } : {}),
          ...(eventFiles.has(event.id) ? { files: eventFiles.get(event.id) } : {}),
        }))
        .sort((a, b) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt)),
      unavailableBots: items.filter((item) => item.error || item.pending).map((item) => item.botId),
      ...(confirmations.length ? { confirmations } : {}),
      ...(tasks.length ? { tasks } : {}),
      ...(learningProposals.length ? { learningProposals } : {}),
      ...(morningBrief ? { morningBrief } : {}),
      ...(readyDrafts.length ? { readyDrafts } : {}),
    };
    // The check time alone never makes Today new, so an unchanged recap revalidates as 304 and the
    // client keeps the body it holds, with the time that content was generated.
    reply.header("ETag", contentEtag([upcoming, content]));
    return { upcoming, generatedAt: now.toISOString(), ...content } satisfies TodayOverview;
  });
  apiRoute(
    app,
    "PUT /today/seen",
    { body: z.object({ seenAt: iso, frontier: z.string().regex(/^\d{1,16}$/) }).strict() },
    async (req, { seenAt, frontier }) => {
      if (Date.parse(seenAt) > Date.now() + 60_000)
        throw httpError(400, "Read time cannot be in the future");
      if (
        !Number.isSafeInteger(Number(frontier)) ||
        Number(frontier) > store.events.latestEventFrontier()
      )
        throw httpError(400, "The recap frontier is not a known ingestion position");
      store.events.markTodaySeen(
        signedIn(req).id,
        new Date(seenAt).toISOString(),
        Number(frontier),
      );
      return { ok: true };
    },
  );
  apiRoute(app, "GET /bots/:id/memory", {}, async (req) =>
    request({ operation: "memory", profile: z.object({ id }).parse(req.params).id }),
  );
  const memorySave = z
    .object({
      revision,
      entries: z
        .array(
          z
            .object({
              id: z
                .string()
                .regex(/^[a-f0-9]{64}$/)
                .optional(),
              text: z.string().trim().min(1).max(MEMORY_LIMITS.entryChars),
            })
            .strict(),
        )
        .max(100),
    })
    .strict();
  for (const route of ["PUT /bots/:id/memory/:target", "PATCH /bots/:id/memory/:target"] as const)
    apiRoute(app, route, { body: memorySave }, async (req, body) => {
      const params = z.object({ id, target }).parse(req.params);
      return request({
        operation: "save_memory",
        profile: params.id,
        target: params.target,
        ...body,
      });
    });
  apiRoute(
    app,
    "DELETE /bots/:id/memory/:target",
    { body: z.object({ revision, entryId: z.string().regex(/^[a-f0-9]{64}$/) }).strict() },
    async (req, body) => {
      const params = z.object({ id, target }).parse(req.params);
      return request({
        operation: "delete_memory",
        profile: params.id,
        target: params.target,
        ...body,
      });
    },
  );
  apiRoute(app, "GET /routines/templates", {}, async () => routinePresets);
  apiRoute(
    app,
    "POST /routines/preview",
    {
      body: z
        .object({
          botId: id,
          schedule: z.string().trim().min(1).max(500),
          timezone: ianaTimezone.optional(),
        })
        .strict(),
    },
    async (req, body) => {
      return request({
        operation: "preview",
        profile: body.botId,
        schedule: body.schedule,
        timezone: body.timezone,
      });
    },
  );
  const routine = async (routineId: string, userId: string) => {
    const row = routineById(await runtime.routines(), routineId, store, userId);
    if (!row) throw httpError(404, "Routine not found");
    return row;
  };
  apiRoute(
    app,
    "POST /routines/:id/run",
    { body: z.object({ requestId: z.string().uuid() }).strict() },
    async (req, { requestId }) => {
      const params = z.object({ id }).parse(req.params);
      const userId = signedIn(req).id;
      const previous = store.routines.routineTrial(requestId);
      if (previous && (previous.userId !== userId || previous.routineId !== params.id))
        throw httpError(409, "This trial request ID belongs to a different routine or person");
      const row = previous
        ? { botId: previous.botId, id: previous.routineId }
        : await routine(params.id, userId);
      // A trial delivers like a scheduled run, so its rooms are checked as the runtime has them now, in turn with
      // sharing changes and routine saves.
      const receipt = await serialDelivery(store, async () => {
        // The same assistant's routine the runtime runs, read again in this turn.
        const current = (await runtime.routines(row.botId)).find(
          (other) => other.id === row.id && other.botId === row.botId,
        );
        // A retried trial whose routine the runtime no longer has, such as a one-shot routine that removed itself,
        // cannot run again and only reads its receipt. Any other routine the app cannot find is refused.
        if (current || !previous)
          await assertDeliveryPrivate(
            runtime,
            store,
            row.botId,
            current ? (current.roomIds ?? []) : undefined,
          );
        store.routines.rememberRoutineTrial(requestId, userId, row.id, row.botId);
        // A competing request may have reserved this ID while we were checking rooms.
        const owner = store.routines.routineTrial(requestId)!;
        if (owner.userId !== userId || owner.botId !== row.botId || owner.routineId !== row.id)
          throw httpError(409, "This trial request ID belongs to a different routine or person");
        return request({
          operation: "run",
          profile: row.botId,
          routineId: row.id,
          requestId,
          senderId: userId,
        });
      });
      if ("status" in receipt) store.routines.recordRoutineTrialStatus(requestId, receipt.status);
      return receipt;
    },
  );
  apiRoute(app, "GET /routines/:id/runs/:requestId", {}, async (req) => {
    const params = z.object({ id, requestId: z.string().uuid() }).parse(req.params);
    const userId = signedIn(req).id;
    const row = store.routines.routineTrial(params.requestId);
    if (!row || row.userId !== userId || row.routineId !== params.id)
      throw httpError(404, "Trial receipt not found");
    const receipt = await request({
      operation: "run_receipt",
      profile: row.botId,
      routineId: row.routineId,
      requestId: params.requestId,
      senderId: userId,
    });
    if ("status" in receipt)
      store.routines.recordRoutineTrialStatus(
        params.requestId,
        receipt.status === "uncertain" && receipt.ownerStatus === "unknown"
          ? "settled"
          : receipt.status,
      );
    return receipt;
  });
  const cardState = async (
    req: import("fastify").FastifyRequest,
    state?: import("../shared/reply-cards.js").ReplyCardState,
  ) => {
    const params = z.object({ id, messageId: messageIdSchema, cardId: id }).parse(req.params);
    await bot(params.id);
    const redact = await redactAgents(store, roster, signedIn(req).id);
    const found = await readMessage(runtime, params.id, params.messageId);
    const message = found && [redact.message(found)].find(isConversationReply);
    const card =
      message && replyCardsFromText(message.text).find((card) => card.id === params.cardId);
    if (!card) throw httpError(404, "This interactive reply is no longer in the conversation");
    const userId = signedIn(req).id;
    if (state) {
      if (!validReplyCardState(card, state))
        throw httpError(400, "The saved choices do not belong to this reply");
      store.personalState.saveCardState(userId, params.id, params.messageId, params.cardId, state);
      return state;
    }
    const saved = store.personalState.cardState(userId, params.id, params.messageId, params.cardId);
    return validReplyCardState(card, saved) ? saved : { checkedIds: [], notes: {} };
  };
  apiRoute(app, "GET /bots/:id/messages/:messageId/cards/:cardId/state", {}, async (req) =>
    cardState(req),
  );
  apiRoute(
    app,
    "PUT /bots/:id/messages/:messageId/cards/:cardId/state",
    {
      body: z
        .object({ checkedIds: z.array(id).max(60), notes: z.record(id, z.string().max(2000)) })
        .strict(),
    },
    async (req, state) => cardState(req, state),
  );
}
