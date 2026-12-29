import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { CONFIRMATION_LIMITS } from "../shared/confirmations.js";
import { NotFound } from "../shared/errors.js";
import type { Bot, Runtime, WidgetActivity } from "../shared/types.js";
import { apiRoute } from "./api-route.js";
import { signedIn } from "./auth.js";
import {
  assistantNotFoundError,
  redactAgents,
  visibleBots,
  visibleTo,
  type Roster,
} from "./bot-access.js";
import { id } from "./schemas.js";
import type { Store } from "./store.js";

/** Only action identifiers and titles go to the widget. An older runtime leaves the
 * field out so clients can still read the individual conversations. */
export function widgetActivity(
  runtime: Runtime,
  store: Store,
  bots: Bot[],
  redact: Awaited<ReturnType<typeof redactAgents>>,
): WidgetActivity | undefined {
  if (!runtime.activeTurn) return;
  const activeRuns = new Map<string, string>(),
    pendingApprovals = new Map<string, string>(),
    approvalTitles = new Map<string, string>();
  for (const bot of bots) {
    if (bot.activity !== "thinking" && bot.activity !== "working") continue;
    const turn = runtime.activeTurn(bot.id);
    if (turn && !redact.mayNotRead(turn.origin)) activeRuns.set(bot.id, turn.runId);
  }
  for (const item of redact.confirmations(
    store.confirmations.listPendingForBots(
      bots.map((bot) => bot.id),
      200,
    ),
  )) {
    if (pendingApprovals.has(item.botId)) continue;
    pendingApprovals.set(item.botId, item.id);
    approvalTitles.set(item.id, item.title);
  }
  return {
    activeRuns: Object.fromEntries(activeRuns),
    pendingApprovals: Object.fromEntries(pendingApprovals),
    approvalTitles: Object.fromEntries(approvalTitles),
  };
}

export function installConfirmationRoutes(
  app: FastifyInstance,
  { runtime, store, roster }: { runtime: Runtime; store: Store; roster: Roster },
) {
  apiRoute(app, "GET /confirmations", {}, async (req) => {
    const userId = signedIn(req).id;
    const bots = await visibleBots(runtime, store, userId);
    const names = new Map(bots.map((bot) => [bot.id, bot.name]));
    // A fresh device verification must be able to recheck a specific request beyond the list limit.
    const { confirmationId } = z.object({ confirmationId: id.optional() }).parse(req.query);
    const redact = await redactAgents(store, roster, userId);
    if (confirmationId) {
      const found = store.confirmations.get(confirmationId);
      const [item] = found ? redact.confirmations([found]) : [];
      if (!item || item.status !== "pending" || !names.has(item.botId))
        return { confirmations: [] };
      return { confirmations: [{ ...item, botName: names.get(item.botId) ?? item.botId }] };
    }
    if ((req.query as { activity?: string }).activity === "1") {
      const activity = widgetActivity(runtime, store, bots, redact);
      if (activity) return { confirmations: [], widgetActivity: activity };
    }
    const confirmations = redact
      .confirmations(store.confirmations.listPendingForBots(bots.map((bot) => bot.id)))
      .map((item) => ({ ...item, botName: names.get(item.botId) ?? item.botId }));
    return { confirmations };
  });

  apiRoute(
    app,
    "POST /bots/:id/confirmations/:confirmationId",
    {
      body: z
        .object({
          decision: z.enum(["approved", "declined"]),
          note: z.string().trim().max(CONFIRMATION_LIMITS.decisionNoteMax).optional(),
        })
        .strict(),
    },
    async (req, body) => {
      const userId = signedIn(req).id;
      const { id: botId, confirmationId } = z.object({ id, confirmationId: id }).parse(req.params);
      if (!visibleTo(store, botId, userId)) throw assistantNotFoundError();
      // Nobody decides what they may not read.
      const redact = await redactAgents(store, roster, userId);
      const pending = store.confirmations.get(confirmationId);
      if (pending && !redact.confirmations([pending]).length)
        throw new NotFound("Confirmation not found.");
      const { origin: _, ...confirmation } = store.confirmations.decide(
        botId,
        confirmationId,
        body.decision,
        userId,
        body.note,
      );
      return { confirmation };
    },
  );
}
