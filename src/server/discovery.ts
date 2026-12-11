import { apiRoute } from "./api-route.js";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { assertNotManaged, managedRoutineKind } from "./main-assistant.js";
import { assertRoutineEditable } from "./experience.js";
import { signedIn } from "./auth.js";
import type { Routine, Runtime } from "../shared/types.js";
import { mapLimit } from "./concurrency.js";
import type { AutomationOverview, SearchHit, UsageSummary } from "../shared/discovery.js";
import type { Store } from "./store.js";
import { notFound, redactAgents, Roster, routineById, visibleBots } from "./bot-access.js";
import { httpError } from "./http-error.js";
import { snippetPlain } from "../shared/plain-text.js";
import { id } from "./schemas.js";
import { assertDeliveryPrivate, routinesFor, serialDelivery } from "./collaboration.js";
export async function installDiscoveryRoutes(
  app: FastifyInstance,
  runtime: Runtime,
  store: Store,
  roster = new Roster(runtime),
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
    const { q, botId } = z
      .object({ q: z.string().trim().min(1).max(200), botId: id.optional() })
      .strict()
      .parse(req.query);
    // With botId, as find in chat asks, only that assistant is searched.
    const bots = (await visible(signedIn(req).id)).filter(
      (bot) => botId === undefined || bot.id === botId,
    );
    if (botId !== undefined && !bots.length)
      throw httpError(404, notFound.error, { code: notFound.code });
    const unavailable = new Set<string>();
    // Native session FTS covers conversation text. Cron documents are owned by
    // the scoped routine reader and contribute separately, including script previews.
    // Both run at once, each reading at most four assistants or routines at a time.
    const native = mapLimit(bots, 4, async (bot) => {
      // When the runtime's search fails, the assistant reads as unavailable rather than failing the route.
      try {
        return (await experience()({ operation: "search", profile: bot.id, query: q })).map(
          (hit) => ({ ...hit, botName: bot.name }),
        );
      } catch {
        unavailable.add(bot.id);
        return [];
      }
    });
    const routineHits = (async (): Promise<SearchHit[][]> => {
      const readResults = runtime.routineResults?.bind(runtime);
      if (!readResults) return [];
      let routines: Routine[];
      try {
        routines = (await runtime.routines()).filter((row) =>
          bots.some((bot) => bot.id === row.botId),
        );
      } catch {
        return []; /* Return successful native search hits during a scheduler outage. */
      }
      const needle = q.toLowerCase();
      return mapLimit(routines, 4, async (routine) => {
        try {
          const results = await readResults(routine.botId, routine.id);
          return results
            .filter((result) =>
              `${routine.name} ${result.title} ${result.preview || ""}`
                .toLowerCase()
                .includes(needle),
            )
            .slice(0, 20)
            .map((result) => ({
              botId: routine.botId,
              botName: bots.find((bot) => bot.id === routine.botId)!.name,
              sessionId: `routine:${routine.id}:${result.id}`,
              title: result.title,
              snippet: result.preview || routine.name,
              routineId: routine.id,
              resultId: result.id,
            }));
        } catch {
          unavailable.add(routine.botId);
          return [];
        }
      });
    })();
    const [nativeHits, routineMatches] = await Promise.all([native, routineHits]);
    const hits: SearchHit[] = [...nativeHits.flat(), ...routineMatches.flat()];
    const unavailableBots = bots.map((bot) => bot.id).filter((botId) => unavailable.has(botId));
    const redact = await redactAgents(store, roster, signedIn(req).id);
    // Redaction reads the original snippet: flattening drops link addresses and code that can name a hidden assistant.
    return {
      hits: hits.map((hit) => ({
        ...hit,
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
    return { routines, usage, unavailableBots } satisfies AutomationOverview;
  });
}
