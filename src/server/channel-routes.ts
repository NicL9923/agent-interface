import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  CHANNEL_DESCRIPTION_MAX,
  CHANNEL_TOPIC_MAX,
  type TopicChannel,
} from "../shared/channels.js";
import { assistantNameMessage, InvalidInput } from "../shared/errors.js";
import { sameFallbackModel } from "../shared/harness.js";
import { mainEligible } from "../shared/main-assistant.js";
import { botIdFor, type Bot, type BotInput, type Runtime } from "../shared/types.js";
import { apiRoute } from "./api-route.js";
import { signedIn } from "./auth.js";
import { assistantNotFoundError, visibleBots, visibleTo, type Roster } from "./bot-access.js";
import { createBotWithPresentation, type BotDirectory } from "./bot-routes.js";
import { httpError } from "./http-error.js";
import type { BotChannelRecord } from "./store-channels.js";
import type { Store } from "./store.js";

export function topicChannel(
  record: BotChannelRecord,
  bot: Pick<Bot, "name" | "description">,
  fallbackDescription = "",
): TopicChannel {
  return {
    botId: record.botId,
    parentBotId: record.parentBotId,
    ownerId: record.ownerId,
    topic: record.topic,
    name: bot.name,
    description: bot.description ?? fallbackDescription,
    createdAt: new Date(record.createdAt).toISOString(),
  };
}

export function channelsFor(
  store: Store,
  userId: string,
  mainBotId: string | undefined,
  bots: readonly Pick<Bot, "id" | "name" | "description">[],
): TopicChannel[] {
  if (!mainBotId) return [];
  const byId = new Map(bots.map((bot) => [bot.id, bot]));
  return store.channels.listForOwner(userId, mainBotId).flatMap((record) => {
    const bot = byId.get(record.botId);
    return bot ? [topicChannel(record, bot)] : [];
  });
}

export function installChannelRoutes(
  app: FastifyInstance,
  {
    runtime,
    store,
    roster,
    directory,
  }: { runtime: Runtime; store: Store; roster: Roster; directory?: BotDirectory },
) {
  const inFlight = new Map<string, Promise<{ channel: TopicChannel; bot: Bot }>>();

  const findBot = async (botId: string) => {
    try {
      if (runtime.botDetail) return await runtime.botDetail(botId);
    } catch {
      // Fall back to the roster when botDetail throws for an absent assistant.
    }
    return (await runtime.listBots()).find((item) => item.id === botId);
  };

  const channelResult = (record: BotChannelRecord, bot: Bot, fallbackDescription = "") => ({
    channel: topicChannel(record, bot, fallbackDescription),
    bot: { ...bot, ...store.presentations.presentation(bot.id), topicChannel: true },
  });

  apiRoute(app, "GET /channels", {}, async (req) => {
    const userId = signedIn(req).id;
    const mainBotId = store.personalState.preferences(userId).mainBotId;
    if (!mainBotId) return { channels: [] satisfies TopicChannel[] };
    const bots = await visibleBots(runtime, store, userId);
    return { channels: channelsFor(store, userId, mainBotId, bots) };
  });

  apiRoute(
    app,
    "POST /channels",
    {
      body: z
        .object({
          requestId: z.uuid().optional(),
          topic: z.string().trim().min(1).max(CHANNEL_TOPIC_MAX),
          description: z.string().trim().max(CHANNEL_DESCRIPTION_MAX).optional(),
          instructions: z.string().trim().max(10_000).optional(),
        })
        .strict(),
    },
    async (req, body) => {
      const userId = signedIn(req).id;
      const run = async (): Promise<{ channel: TopicChannel; bot: Bot }> => {
        if (body.requestId) {
          const prior = store.channels.getRequest(userId, body.requestId);
          if (prior) {
            const registered = store.channels.getByBotId(prior.botId);
            const existingBot = await findBot(prior.botId);
            if (registered) {
              if (registered.ownerId !== userId || !visibleTo(store, registered.botId, userId))
                throw assistantNotFoundError();
              if (!existingBot) throw httpError(409, "That topic channel is no longer available.");
              return channelResult(registered, existingBot);
            }
            if (existingBot) {
              const presentation = store.presentations.presentation(existingBot.id);
              if (presentation.shared || presentation.ownerId !== userId)
                throw assistantNotFoundError();
              store.memory.setSharedPersonalMemoryEnabled(existingBot.id, true);
              const record = store.channels.register({
                botId: existingBot.id,
                parentBotId: prior.parentBotId,
                ownerId: userId,
                topic: prior.topic,
              });
              return channelResult(record, existingBot);
            }
          }
        }
        const mainBotId = store.personalState.preferences(userId).mainBotId;
        if (!mainBotId)
          throw httpError(409, "Choose a main assistant before creating topic channels.", {
            code: "main_required",
          });
        const mainPresentation = store.presentations.presentation(mainBotId);
        if (!mainEligible(mainPresentation, userId))
          throw httpError(409, "Your main assistant must be your own personal assistant.", {
            code: "main_not_personal",
          });
        const mainDetail = runtime.botDetail
          ? await runtime.botDetail(mainBotId)
          : (await runtime.listBots()).find((item) => item.id === mainBotId);
        if (!mainDetail) throw httpError(404, "Your main assistant could not be found.");
        const topic = body.topic.trim();
        const normalizedTopic = topic.replace(/^#+/, "").trim() || topic;
        const channelName = topic.startsWith("#") ? topic : `#${topic}`;
        const description =
          body.description?.trim() || `Topic channel for ${topic} under ${mainDetail.name}.`;
        const baseInstructions = [
          `You are a focused topic channel for "${topic}", sharing personal context with ${mainDetail.name}.`,
          `Keep conversations centered on ${topic} while drawing on shared personal facts when helpful.`,
          body.instructions?.trim() || "",
        ]
          .filter(Boolean)
          .join("\n\n");
        // The native runtime requires an owner for a personal assistant; `BotInput` does not declare it.
        const input: BotInput & { ownerId: string } = {
          name: channelName,
          description,
          instructions: baseInstructions,
          model: mainDetail.model,
          ...(mainDetail.provider !== undefined ? { provider: mainDetail.provider } : {}),
          ...(mainDetail.harness !== undefined ? { harness: mainDetail.harness } : {}),
          ...(mainDetail.fallbacks
            ? { fallbacks: mainDetail.fallbacks.filter((t) => !sameFallbackModel(t, mainDetail)) }
            : {}),
          ...(mainDetail.credential?.id ? { credentialId: mainDetail.credential.id } : {}),
          ...(mainDetail.enabledMcpServers !== undefined
            ? { enabledMcpServers: mainDetail.enabledMcpServers }
            : {}),
          ...(mainDetail.enabledTools !== undefined
            ? { enabledTools: mainDetail.enabledTools }
            : {}),
          ...(mainDetail.enabledSkills !== undefined
            ? { enabledSkills: mainDetail.enabledSkills }
            : {}),
          shared: false,
          ownerId: userId,
        };
        const id = botIdFor(channelName);
        if (!id) throw new InvalidInput(assistantNameMessage, "assistant_name_invalid");
        const nextPresentation = {
          shared: false as const,
          ownerId: userId,
          ...(mainPresentation.avatar ? { avatar: mainPresentation.avatar } : {}),
        };
        let claimed = false;
        if (body.requestId) {
          claimed = store.channels.claimRequest({
            userId,
            requestId: body.requestId,
            botId: id,
            parentBotId: mainBotId,
            topic: normalizedTopic,
          }).claimed;
        }
        let created: Bot;
        try {
          created = await createBotWithPresentation(
            { runtime, store, roster, ...(directory !== undefined ? { directory } : {}) },
            { id, userId, input, presentation: nextPresentation },
          );
        } catch (error) {
          if (
            body.requestId &&
            claimed &&
            (error as { code?: string })?.code !== "created_incomplete"
          ) {
            store.channels.releaseRequest(userId, body.requestId);
          }
          throw error;
        }
        if (body.requestId && created.id !== id) {
          store.channels.updateRequestBotId(userId, body.requestId, created.id);
        }
        store.memory.setSharedPersonalMemoryEnabled(created.id, true);
        const record = store.channels.register({
          botId: created.id,
          parentBotId: mainBotId,
          ownerId: userId,
          topic: normalizedTopic,
        });
        return channelResult(record, created, description);
      };

      if (!body.requestId) return run();
      const key = `${userId}:${body.requestId}`;
      const active = inFlight.get(key);
      if (active) return active;
      const promise = run().finally(() => {
        if (inFlight.get(key) === promise) inFlight.delete(key);
      });
      inFlight.set(key, promise);
      return promise;
    },
  );
}
