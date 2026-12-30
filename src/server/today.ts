import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type {
  TodayItem,
  TodayLearningProposal,
  TodayMorningBrief,
  TodayOverview,
} from "../shared/experience.js";
import { HISTORY_PAGE_TURNS } from "../shared/history.js";
import { isConversationReply } from "../shared/message-origin.js";
import { markdownPlain } from "../shared/plain-text.js";
import {
  ACTIVE_ACTIVITY_STATES,
  type Activity,
  type ActivityState,
  type AttentionRequest,
  type FileRef,
  type Message,
  type Runtime,
} from "../shared/types.js";
import { apiRoute } from "./api-route.js";
import { signedIn } from "./auth.js";
import { assistantNotFoundError, redactAgents, Roster, seenOn, visibleBots } from "./bot-access.js";
import { limiter } from "./concurrency.js";
import { contentEtag } from "./etag.js";
import { httpError } from "./http-error.js";
import { wireRevision } from "./memory-routes.js";
import { id, messageIdSchema } from "./schemas.js";
import type { Store } from "./store.js";
import { nameRequesters } from "./vault.js";

const iso = z.iso.datetime({ offset: true });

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
  latest?: Pick<Message, "id" | "text" | "createdAt" | "files"> | undefined;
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
      ...(latest.createdAt !== undefined ? { createdAt: latest.createdAt } : {}),
      ...(latest.files !== undefined ? { files: latest.files } : {}),
    },
    files: uniqueFiles(files),
    eventFiles,
  };
}

export function installTodayRoutes(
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
        const { activity, recap } = answer.value;
        const attention = redact.attention(answer.value.attention);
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
    const confirmations = redact
      .confirmations(store.confirmations.listPendingForBots(botIds, 50))
      .map((item) => ({ ...item, botName: namesById.get(item.botId) ?? item.botId }));
    const taskCounts = store.tasks.countsForBots(botIds, now.getTime());
    const tasks = store.tasks
      .listForBots(botIds, { status: "open", limit: 50, now: now.getTime() })
      .map((task) => ({ ...task, botName: namesById.get(task.botId) ?? task.botId }));
    const learningProposals: TodayLearningProposal[] = bots.flatMap((bot) =>
      store.memory.listPending(bot.id).map((rev) => ({
        botId: bot.id,
        botName: bot.name,
        revision: wireRevision(rev),
      })),
    );
    const readyDrafts = store.reviews.ready(userId, namesById, redact);
    let morningBrief: TodayMorningBrief | undefined;
    const preferences = store.personalState.preferences(userId);
    const { mainBotId } = preferences;
    if (mainBotId && ids.has(mainBotId)) {
      const briefJobIds = new Set(
        store.checkIns
          .currentBriefs()
          .filter((job) => job.botId === mainBotId && job.userId === userId)
          .map((job) => job.jobId),
      );
      morningBrief = store.reviews.brief(
        mainBotId,
        namesById.get(mainBotId) ?? mainBotId,
        briefJobIds,
        preferences.morningBrief?.timezone ?? preferences.notifications?.timezone ?? "UTC",
        now,
        redact,
      );
    }
    const content = {
      since,
      frontier: page.frontier,
      hasMore: page.hasMore,
      items,
      // Today shows each result as one plain line on web and iOS, so a reply's Markdown becomes its words.
      events: page.events
        .filter((event) => ids.has(event.botId))
        .map(redact.event)
        .map((event) => ({
          ...event,
          ...(event.body ? { body: markdownPlain(event.body) } : {}),
          ...(eventFiles.get(event.id) !== undefined ? { files: eventFiles.get(event.id)! } : {}),
        }))
        .sort((a, b) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt)),
      unavailableBots: items.filter((item) => item.error || item.pending).map((item) => item.botId),
      ...(confirmations.length ? { confirmations } : {}),
      taskCounts,
      ...(taskCounts.open > tasks.length ? { nextTaskOffset: tasks.length } : {}),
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
    "PUT /today/reviewed",
    {
      body: z
        .object({
          botId: id,
          messageId: messageIdSchema,
          cardId: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/),
        })
        .strict(),
    },
    async (req, { botId, messageId, cardId }) => {
      const userId = signedIn(req).id;
      const bots = await runtime.listBots();
      const redact = await redactAgents(store, roster, userId);
      if (!seenOn(bots, store, userId)(botId)) throw assistantNotFoundError();
      if (!store.reviews.review(userId, botId, messageId, cardId, redact))
        throw httpError(404, "This review card is no longer available");
      return { ok: true };
    },
  );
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
}
