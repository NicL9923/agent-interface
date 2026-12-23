import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { CONFIRMATION_LIMITS } from "../shared/confirmations.js";
import { NotFound } from "../shared/errors.js";
import type { Runtime } from "../shared/types.js";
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
