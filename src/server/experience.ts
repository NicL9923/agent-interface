import { apiRoute } from "./api-route.js";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { signedIn } from "./auth.js";
import type { Runtime } from "../shared/types.js";
import type { ExperienceRequest, ExperienceResult } from "../shared/experience.js";
import { REPLY_CARD_LIMITS } from "../shared/limits.js";
import {
  mergeReplyCardState,
  replyCardsFromText,
  validReplyCardState,
  type ReplyCardStateSave,
} from "../shared/reply-cards.js";
import type { Store } from "./store.js";
import { MEMORY_LIMITS } from "./store-memory.js";
import { isConversationReply } from "../shared/message-origin.js";
import { assistantNotFoundError, redactAgents, Roster } from "./bot-access.js";
import { readMessage } from "./conversation-view.js";
import { httpError } from "./http-error.js";
import { id, messageIdSchema, stripUndefined } from "./schemas.js";

const target = z.enum(["memory", "user"]);
const revision = z.string().regex(/^[a-f0-9]{64}$/);

export async function installExperienceRoutes(
  app: FastifyInstance,
  runtime: Runtime,
  store: Store,
  roster = new Roster(runtime),
) {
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
        ...stripUndefined(body),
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
  const cardStateShape = z
    .object({
      checkedIds: z.array(id).max(REPLY_CARD_LIMITS.items),
      notes: z.record(id, z.string().max(REPLY_CARD_LIMITS.note)),
    })
    .strict();
  const cardState = async (req: import("fastify").FastifyRequest, save?: ReplyCardStateSave) => {
    const params = z.object({ id, messageId: messageIdSchema, cardId: id }).parse(req.params);
    await bot(params.id);
    const redact = await redactAgents(store, roster, signedIn(req).id);
    const found = await readMessage(runtime, params.id, params.messageId);
    const message = found && [redact.message(found)].find(isConversationReply);
    const card =
      message && replyCardsFromText(message.text).find((card) => card.id === params.cardId);
    if (!card) throw httpError(404, "This interactive reply is no longer in the conversation");
    const userId = signedIn(req).id;
    if (save) {
      const { base, ...next } = save;
      if (!validReplyCardState(card, next) || (base && !validReplyCardState(card, base)))
        throw httpError(400, "The saved choices do not belong to this reply");
      return store.personalState.updateCardState(
        userId,
        params.id,
        params.messageId,
        params.cardId,
        (stored) => {
          if (!base) return next;
          const current = validReplyCardState(card, stored)
            ? stored
            : { checkedIds: [], notes: {} };
          return mergeReplyCardState(current, base, next);
        },
      );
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
      body: cardStateShape.extend({ base: cardStateShape.optional() }).strict(),
    },
    async (req, state) => cardState(req, stripUndefined(state)),
  );
}
