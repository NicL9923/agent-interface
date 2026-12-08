import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { conversationArtifacts } from "../shared/artifacts.js";
import { DELIVERABLE_KINDS, type DeliverableItem } from "../shared/deliverables.js";
import { inlineViewsFromText } from "../shared/inline-ui.js";
import { replyCardsFromText } from "../shared/reply-cards.js";
import type { Message, Runtime } from "../shared/types.js";
import { apiRoute } from "./api-route.js";
import { signedIn } from "./auth.js";
import { notFound, redactAgents, visibleBots, type Roster } from "./bot-access.js";
import { httpError } from "./http-error.js";
import { id } from "./schemas.js";
import type { Store } from "./store.js";

export { inlineViewsFromText } from "../shared/inline-ui.js";

/** Collects interactive views, reply cards, and generated files from a list of messages. */
export function extractDeliverables(
  botId: string,
  botName: string,
  messages: readonly Message[],
): DeliverableItem[] {
  const items: DeliverableItem[] = [];
  const seenFiles = new Set<string>();
  const generatedFiles = new Map(
    conversationArtifacts([...messages])
      .filter((artifact) => artifact.source === "Generated")
      .map((artifact) => [artifact.file.id, artifact]),
  );
  const replyByRun = new Map<string, string>();
  for (const message of messages) {
    if (message.role === "assistant" && message.runId && !message.interim) {
      replyByRun.set(message.runId, message.id);
    }
  }
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role !== "assistant" && message.role !== "tool") continue;
    if (message.role === "assistant" && !message.interim) {
      const views = inlineViewsFromText(message.text);
      views.forEach((doc, viewIndex) => {
        items.push({
          id: `view:${botId}:${message.id}:${viewIndex}`,
          kind: "view",
          botId,
          botName,
          messageId: message.id,
          createdAt: message.createdAt ?? null,
          title: doc.title,
          subtitle: "Interactive view",
          inlineDoc: doc,
        });
      });
      const cards = replyCardsFromText(message.text);
      for (const card of cards) {
        if (card.type === "form") continue;
        items.push({
          id: `card:${botId}:${message.id}:${card.id}`,
          kind: "card",
          botId,
          botName,
          messageId: message.id,
          createdAt: message.createdAt ?? null,
          title: card.title,
          subtitle:
            card.type === "email"
              ? card.subject || "Email draft"
              : card.type === "event"
                ? "Calendar event"
                : card.type === "itinerary"
                  ? `Itinerary · ${card.items.length} items`
                  : `Checklist · ${card.items.length} items`,
          card,
        });
      }
    }
    const targetMessageId =
      message.role === "tool" && message.runId
        ? (replyByRun.get(message.runId) ?? message.id)
        : message.id;
    for (const file of message.files ?? []) {
      const artifact = generatedFiles.get(file.id);
      if (!artifact || seenFiles.has(file.id)) continue;
      seenFiles.add(file.id);
      items.push({
        id: `file:${botId}:${file.id}`,
        kind: "file",
        botId,
        botName,
        messageId: targetMessageId,
        createdAt: message.createdAt ?? null,
        title: artifact.file.name,
        subtitle: artifact.file.mime,
        file: artifact.file,
      });
    }
  }
  return items;
}

export function installDeliverableRoutes(
  app: FastifyInstance,
  { runtime, store, roster }: { runtime: Runtime; store: Store; roster: Roster },
) {
  apiRoute(app, "GET /deliverables", {}, async (req) => {
    const userId = signedIn(req).id;
    const query = z
      .object({
        botId: id.optional(),
        kind: z.enum(["all", ...DELIVERABLE_KINDS]).optional(),
        q: z.string().max(200).optional(),
        limit: z.coerce.number().int().min(1).max(200).optional(),
      })
      .strict()
      .parse(req.query);
    const bots = await visibleBots(runtime, store, userId);
    const selected = query.botId ? bots.filter((bot) => bot.id === query.botId) : bots;
    if (query.botId && !selected.length)
      throw httpError(404, notFound.error, { code: notFound.code });
    const redact = await redactAgents(store, roster, userId);
    const perBot = await Promise.all(
      selected.map(async (bot) => {
        let messages: Message[] = store.transcripts.listPage(bot.id, { limit: 120 }).messages;
        if (!messages.length) {
          try {
            const conv = await runtime.conversation(bot.id, { window: { turns: 40 } });
            messages = [...(conv.window?.context ?? []), ...conv.messages];
          } catch {
            messages = [];
          }
        }
        return extractDeliverables(bot.id, bot.name, messages.map(redact.message));
      }),
    );
    const all: DeliverableItem[] = perBot.flat();
    const needle = query.q?.trim().toLowerCase() ?? "";
    const timeOf = (value: string | null | undefined) => {
      const parsed = value ? Date.parse(value) : NaN;
      return Number.isFinite(parsed) ? parsed : 0;
    };
    const filtered = all
      .filter((item) => {
        if (query.kind && query.kind !== "all" && item.kind !== query.kind) return false;
        if (!needle) return true;
        return (
          item.title.toLowerCase().includes(needle) ||
          (item.subtitle?.toLowerCase().includes(needle) ?? false) ||
          item.botName.toLowerCase().includes(needle)
        );
      })
      .sort((a, b) => timeOf(b.createdAt) - timeOf(a.createdAt))
      .slice(0, query.limit ?? 80);
    return { items: filtered };
  });
}
