import { apiRoute } from "./api-route.js";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { assertNotManaged, managedRoutineKind } from "./main-assistant.js";
import { assertRoutineEditable } from "./experience.js";
import { signedIn } from "./auth.js";
import type { Bot, Routine, Runtime } from "../shared/types.js";
import { mapLimit } from "./concurrency.js";
import {
  SEARCH_PAGE_SIZE,
  type AutomationOverview,
  type SearchHit,
  type UsageSummary,
} from "../shared/discovery.js";
import type { Store } from "./store.js";
import { assertScriptRoutineAllowed } from "./admin-gate.js";
import type { Config } from "./config.js";
import { notFound, redactAgents, Roster, routineById, visibleBots } from "./bot-access.js";
import { httpError } from "./http-error.js";
import { snippetPlain } from "../shared/plain-text.js";
import { id } from "./schemas.js";
import { searchTime, wholeQueryRank } from "./transcript-search.js";
import { assertDeliveryPrivate, routinesFor, serialDelivery } from "./collaboration.js";
// A seek cursor, not a list offset: newer replies cannot displace older hits
// between pages. A cursor never grants visibility to a bot or its results.
const position = z.object({
  rank: z.number().min(0).max(10),
  upTo: z.number().int().nonnegative().optional(),
  time: z.union([z.literal(""), z.string().datetime()]),
  bot: id,
  seq: z.number().int().nonnegative(),
  key: z.string().max(2048),
});
type Position = z.infer<typeof position>;
const cursorSchema = z
  .string()
  .max(4096)
  .regex(/^[A-Za-z0-9_-]+$/)
  .transform((value, ctx) => {
    try {
      return position.parse(JSON.parse(Buffer.from(value, "base64url").toString()));
    } catch {
      ctx.addIssue({ code: "custom", message: "Invalid search cursor." });
      return z.NEVER;
    }
  });
/** A hit from a reader that ranks nothing holds the query as written. */
function searchPosition(hit: SearchHit, rank: number, upTo: number | undefined): Position {
  return {
    rank: hit.order?.rank ?? rank,
    ...(upTo === undefined ? {} : { upTo }),
    time: searchTime(hit.updatedAt),
    bot: hit.botId,
    seq: hit.seq ?? (hit.routineId ? 0 : 1),
    key: hit.seq ? "" : JSON.stringify([hit.sessionId, hit.messageId, hit.resultId]),
  };
}
const descending = (a: string, b: string) => (a === b ? 0 : a > b ? -1 : 1);
function compare(a: Position, b: Position) {
  return (
    b.rank - a.rank ||
    descending(a.time, b.time) ||
    descending(a.bot, b.bot) ||
    b.seq - a.seq ||
    descending(a.key, b.key)
  );
}

export async function installDiscoveryRoutes(
  app: FastifyInstance,
  config: Config,
  runtime: Runtime,
  store: Store,
  roster = new Roster(runtime),
  options: { canManageHousehold?: (req: FastifyRequest) => boolean } = {},
) {
  const visible = (userId: string) => visibleBots(runtime, store, userId);
  async function bot(userId: string, botId: string) {
    if (!(await visible(userId)).some((row) => row.id === botId))
      throw httpError(404, notFound.error, { code: notFound.code });
  }
  function experience() {
    if (!runtime.experienceRequest)
      throw httpError(409, "Search and usage are unavailable on this runtime.");
    return runtime.experienceRequest.bind(runtime);
  }
  apiRoute(app, "GET /search", {}, async (req) => {
    const { q, botId, cursor } = z
      .object({
        q: z.string().trim().min(1).max(200),
        botId: id.optional(),
        cursor: cursorSchema.optional(),
      })
      .strict()
      .parse(req.query);
    // With botId, as find in chat asks, only that assistant is searched.
    const bots = (await visible(signedIn(req).id)).filter(
      (bot) => botId === undefined || bot.id === botId,
    );
    if (botId !== undefined && !bots.length)
      throw httpError(404, notFound.error, { code: notFound.code });
    // Read before searching, so what this person may not read never matches.
    const redact = await redactAgents(store, roster, signedIn(req).id);
    const unavailable = new Set<string>();
    let routinesUnavailable = false;
    const names = new Map(bots.map((bot) => [bot.id, bot.name]));
    const searchOne = async (bot: Bot) => {
      try {
        // At the boundary instant, include all rows for later bots in
        // descending order and none for bots we have already passed.
        const before = cursor && {
          rank: cursor.rank,
          upTo: cursor.upTo,
          time: cursor.time,
          seq:
            bot.id === cursor.bot ? cursor.seq : bot.id < cursor.bot ? Number.MAX_SAFE_INTEGER : 0,
        };
        return (
          await experience()({
            operation: "search",
            profile: bot.id,
            query: q,
            readable: redact.readable,
            ...(before ? { before } : {}),
          })
        ).filter((hit) => hit.botId === bot.id);
      } catch {
        unavailable.add(bot.id);
        return [];
      }
    };
    const native = (async () => {
      if (bots.length > 1 && runtime.searchTranscripts) {
        try {
          const hits = await runtime.searchTranscripts(
            [...names.keys()],
            q,
            cursor,
            redact.readable,
          );
          return hits.filter((hit) => names.has(hit.botId));
        } catch {
          // Retry individually so one unavailable assistant cannot hide the rest.
        }
      }
      return (await mapLimit(bots, 4, searchOne)).flat();
    })();
    // Routine documents, including script previews, come from a separate scoped reader.
    const routineHits = (async (): Promise<SearchHit[][]> => {
      const needle = q.toLowerCase();
      if (runtime.searchRoutineRuns) {
        try {
          const runs = await runtime.searchRoutineRuns([...names.keys()], q);
          return [
            runs
              .filter(
                (run) =>
                  names.has(run.botId) &&
                  `${run.routineName} ${run.title} ${run.preview || ""}`
                    .toLowerCase()
                    .includes(needle),
              )
              .map((run) => ({
                botId: run.botId,
                botName: names.get(run.botId)!,
                sessionId: `routine:${run.routineId}:${run.id}`,
                title: run.title,
                snippet: run.preview || run.routineName,
                routineId: run.routineId,
                resultId: run.id,
                updatedAt: run.finishedAt ?? run.startedAt,
              })),
          ];
        } catch {
          // Retry per routine so one unavailable assistant cannot hide the rest.
        }
      }
      const readResults = runtime.routineResults?.bind(runtime);
      if (!readResults) {
        routinesUnavailable = true;
        return [];
      }
      let routines: Routine[];
      try {
        routines = (await runtime.routines()).filter((row) => names.has(row.botId));
      } catch {
        routinesUnavailable = true;
        return [];
      }

      return mapLimit(routines, 4, async (routine) => {
        try {
          const results = await readResults(routine.botId, routine.id);
          return results
            .filter((result) =>
              `${routine.name} ${result.title} ${result.preview || ""}`
                .toLowerCase()
                .includes(needle),
            )
            .map((result) => ({
              botId: routine.botId,
              botName: names.get(routine.botId)!,
              sessionId: `routine:${routine.id}:${result.id}`,
              title: result.title,
              snippet: result.preview || routine.name,
              routineId: routine.id,
              resultId: result.id,
              updatedAt: result.finishedAt ?? result.startedAt,
            }));
        } catch {
          routinesUnavailable = true;
          unavailable.add(routine.botId);
          return [];
        }
      });
    })();
    const [nativeHits, routineMatches] = await Promise.all([native, routineHits]);
    // A routine result holds the query as written, so it ranks with what was said that does.
    const unranked = wholeQueryRank(q);
    const upTo = cursor?.upTo ?? nativeHits.find((hit) => hit.order?.upTo)?.order?.upTo;
    const matches = [...nativeHits, ...routineMatches.flat()]
      .map((hit) => ({ hit, at: searchPosition(hit, unranked, upTo) }))
      .filter(({ at }) => !cursor || compare(at, cursor) > 0)
      .sort((a, b) => compare(a.at, b.at));
    const page = matches.slice(0, SEARCH_PAGE_SIZE);
    const nextCursor =
      matches.length > page.length
        ? Buffer.from(JSON.stringify(page.at(-1)!.at)).toString("base64url")
        : undefined;
    const unavailableBots = bots.map((bot) => bot.id).filter((botId) => unavailable.has(botId));
    // Redaction reads the original snippet: flattening drops link addresses and code that can name a hidden assistant.
    return {
      ...(nextCursor ? { nextCursor } : {}),
      ...(routinesUnavailable ? { routinesUnavailable } : {}),
      hits: page.map(({ hit: { order: _order, ...hit } }) => ({
        ...hit,
        botName: names.get(hit.botId)!,
        title: redact.text(hit.title),
        snippet: snippetPlain(redact.text(hit.snippet)),
      })),
      unavailableBots,
    };
  });
  apiRoute(app, "GET /bots/:botId/history/:sessionId", {}, async (req) => {
    const p = z.object({ botId: id, sessionId: id }).parse(req.params);
    const { offset, messageId } = z
      .object({
        offset: z.coerce.number().int().min(0).max(100000).default(0),
        messageId: id.optional(),
      })
      .strict()
      .parse(req.query);
    await bot(signedIn(req).id, p.botId);
    const page = await experience()({
      operation: "history",
      profile: p.botId,
      sessionId: p.sessionId,
      offset,
      ...(messageId ? { messageId } : {}),
    });
    const redact = await redactAgents(store, roster, signedIn(req).id);
    return {
      ...page,
      messages: page.messages
        .map((message) => {
          const senderId = (message as typeof message & { app_sender_id?: string }).app_sender_id;
          const user = senderId && store.accounts.getUser(senderId);
          return user
            ? { ...message, origin: undefined, sender: { id: user.id, name: user.name } }
            : message;
        })
        .map(redact.message),
    };
  });
  apiRoute(app, "GET /saved", {}, async (req) => {
    const allowed = new Set((await visible(signedIn(req).id)).map((bot) => bot.id));
    return store.personalState
      .savedItems(signedIn(req).id)
      .filter((item) => allowed.has(item.botId));
  });
  apiRoute(
    app,
    "POST /saved",
    {
      body: z.discriminatedUnion("kind", [
        z
          .object({
            kind: z.literal("session"),
            botId: id,
            sessionId: id,
            messageId: id.optional(),
            offset: z.number().int().min(0).max(100000).optional(),
            title: z.string().trim().min(1).max(120),
          })
          .strict(),
        z
          .object({
            kind: z.literal("routine"),
            botId: id,
            routineId: id,
            resultId: id,
            title: z.string().trim().min(1).max(120),
          })
          .strict(),
      ]),
    },
    async (req, body) => {
      const userId = signedIn(req).id;
      await bot(userId, body.botId);
      if (body.kind === "session") {
        const locate = body.messageId && body.offset === undefined;
        const page = await experience()({
          operation: "history",
          profile: body.botId,
          sessionId: body.sessionId,
          offset: body.offset ?? 0,
          ...(locate ? { messageId: body.messageId } : {}),
        });
        if (locate) {
          body.offset = page.offset;
          body.messageId = page.targetMessageId ?? body.messageId;
        }
        const target = body.messageId
          ? page.messages.find((message) => message.id === body.messageId)
          : undefined;
        if (body.messageId && !target)
          throw httpError(404, "The saved reply is no longer in this history page.");
        // A progress line has an ID only this app made up, which the runtime cannot find again to reopen it.
        if (target?.interim)
          throw httpError(400, "A progress line cannot be saved. Save the reply it came before.");
      } else {
        if (!runtime.routineOutput) throw httpError(409, "Routine outputs unavailable");
        await runtime.routineOutput(body.botId, body.routineId, body.resultId);
      }
      return store.personalState.saveItem(userId, body);
    },
  );
  apiRoute(app, "DELETE /saved/:id", {}, async (req) => {
    store.personalState.deleteSavedItem(signedIn(req).id, z.object({ id }).parse(req.params).id);
    return { ok: true };
  });
  apiRoute(
    app,
    "PATCH /routines/:id/state",
    { body: z.object({ enabled: z.boolean() }).strict() },
    async (req, { enabled }) => {
      const routineId = z.object({ id }).parse(req.params).id;
      const row = routineById(await runtime.routines(), routineId, store, signedIn(req).id);
      if (!row) throw httpError(404, "Routine not found");
      // Check-ins run while they are on; their switch, not pausing, turns them off.
      assertNotManaged(store, row);
      await bot(signedIn(req).id, row.botId);
      await assertRoutineEditable(runtime, store, routineId, row.botId);
      if (!runtime.setRoutineEnabled)
        throw httpError(409, "This integration cannot change routine state independently.");
      await serialDelivery(store, async () => {
        if (enabled) {
          const current = (await runtime.routines(row.botId)).find(
            (other) => other.id === routineId && other.botId === row.botId,
          );
          if (!current) throw httpError(404, "Routine not found");
          if (current.script?.trim()) assertScriptRoutineAllowed(config, store, req);
          await assertDeliveryPrivate(runtime, store, current.botId, current.roomIds ?? []);
        }
        await runtime.setRoutineEnabled!(row.botId, routineId, enabled);
      });
      return { ok: true };
    },
  );
  // Stopping a run is like pausing: it never sends anything anywhere, so no delivery check applies.
  // It is allowed during a trial, which is exactly a run someone may want to stop; the trial then ends.
  apiRoute(app, "POST /routines/:id/stop", {}, async (req) => {
    const routineId = z.object({ id }).parse(req.params).id;
    const row = routineById(await runtime.routines(), routineId, store, signedIn(req).id);
    if (!row) throw httpError(404, "Routine not found");
    await bot(signedIn(req).id, row.botId);
    if (!runtime.stopRoutineRun)
      throw httpError(409, "This integration cannot stop a routine run.");
    return { stopped: await runtime.stopRoutineRun(row.botId, routineId) };
  });
  apiRoute(app, "GET /automations", {}, async (req) => {
    const { days } = z
      .object({
        days: z.coerce
          .number()
          .refine((days) => [7, 30, 90].includes(days))
          .default(30),
      })
      .strict()
      .parse(req.query);
    const bots = await visible(signedIn(req).id);
    const allowed = new Set(bots.map((bot) => bot.id));
    const all = await runtime.routines();
    store.routines.adoptLegacyRecipients(all);
    const routines = await routinesFor(
      runtime,
      store,
      roster,
      signedIn(req).id,
      all
        .filter((row) => allowed.has(row.botId))
        .map((row) => {
          const managed = managedRoutineKind(store, row);
          return {
            ...row,
            recipientIds: store.routines.getRoutineRecipients(row.botId, row.id),
            ...(managed ? { managed } : {}),
          };
        }),
    );
    const unavailableBots: string[] = [];
    const usage: UsageSummary[] = (
      await mapLimit(bots, 4, async (bot) => {
        try {
          return [await experience()({ operation: "usage", profile: bot.id, days })];
        } catch {
          unavailableBots.push(bot.id);
          return [];
        }
      })
    ).flat();
    const now = Date.now();
    const paused = store.usage.backgroundPaused(now);
    const backgroundLimit = {
      monthlyTokens: store.usage.backgroundLimit(),
      usedTokens: store.usage.backgroundTokens(now),
      ...(paused ? { paused } : {}),
      canChange: Boolean(options.canManageHousehold?.(req)),
    };
    return {
      days,
      routines,
      usage,
      unavailableBots,
      backgroundLimit,
    } satisfies AutomationOverview;
  });
  apiRoute(
    app,
    "PUT /usage/background-limit",
    {
      body: z
        .object({ monthlyTokens: z.number().int().positive().max(1_000_000_000_000).nullable() })
        .strict(),
    },
    async (req, { monthlyTokens }) => {
      if (!options.canManageHousehold?.(req))
        throw httpError(403, "Only a household admin can change the monthly limit.");
      store.usage.setBackgroundLimit(monthlyTokens);
      return { ok: true };
    },
  );
}
