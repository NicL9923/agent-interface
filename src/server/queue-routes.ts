import type { FastifyInstance, FastifyRequest } from "fastify";
import { Conflict, NotFound } from "../shared/errors.js";
import type { QueueItem, WireQueueItem } from "../shared/queue.js";
import type { RequireCapability, Runtime } from "../shared/types.js";
import { apiRoute } from "./api-route.js";
import { Roster, notFound, redactAgents, visibleTo } from "./bot-access.js";
import { httpError } from "./http-error.js";
import { queuePause } from "./queue-pause.js";
import { queueEditBody, queueListQuery, queueReorderBody, stripUndefined } from "./schemas.js";
import type { Store } from "./store.js";
import { PRIVATE_MESSAGE_TEXT, queuedOrigin } from "./turn-privacy.js";

export function installQueueRoutes(
  app: FastifyInstance,
  {
    store,
    runtime,
    roster = new Roster(runtime, store),
    requireCapability,
  }: {
    store: Store;
    roster?: Roster;
    runtime: Pick<Runtime, "listBots" | "sendQueued">;
    requireCapability: RequireCapability;
  },
) {
  const visibleUser = (req: FastifyRequest<{ Params: { id: string } }>) => {
    const user = req.user;
    if (!user) throw httpError(401, "Sign in required", { code: "session_expired" });
    if (!visibleTo(store, req.params.id, user.id))
      throw new NotFound(notFound.error, notFound.code);
    return user;
  };
  const access = async (req: FastifyRequest<{ Params: { id: string } }>) => {
    visibleUser(req);
    if (!(await roster.exists(req.params.id))) throw new NotFound(notFound.error, notFound.code);
  };

  /** How one person reads queued items: another member's private hand-off shows only its place. */
  const reader = async (userId: string) => {
    const redact = await redactAgents(store, roster, userId);
    return (item: QueueItem): WireQueueItem => {
      const origin = queuedOrigin(item, (id) => store.presentations.privateOwner(id));
      const shown = redact.shows({
        id: item.id,
        role: "user",
        text: item.text,
        ...(origin !== undefined ? { origin } : {}),
      })
        ? item
        : {
            ...item,
            requestId: item.id,
            senderId: "bot:",
            senderName: "Another member's assistant",
            text: PRIVATE_MESSAGE_TEXT,
            files: [],
            restricted: true,
          };
      return {
        ...shown,
        attachments: shown.files,
        createdAt: new Date(item.createdAt).toISOString(),
      };
    };
  };
  /** A member who may not read a queued message may not change it either. */
  const requireChangeable = async (botId: string, itemId: string, userId: string) => {
    const wireItem = await reader(userId);
    if (wireItem(store.queue.get(botId, itemId)).restricted)
      throw new Conflict(
        "This message is private to another member, so only they can change it.",
        "queue_item_private",
      );
    return wireItem;
  };
  const wireSnapshot = (
    botId: string,
    wireItem: (item: QueueItem) => WireQueueItem,
    options: { includeSettled?: boolean } = {},
  ) => {
    const snap = store.queue.snapshot(botId, stripUndefined(options));
    const items = options.includeSettled
      ? snap.items
      : snap.items.filter((entry) => entry.status === "queued");
    const paused = queuePause(store, botId);
    return {
      conversationVersion: snap.conversationVersion,
      items: items.map(wireItem),
      ...(paused && { paused }),
    };
  };
  const withSnapshot = async (botId: string, item: QueueItem, userId: string) => {
    const wireItem = await reader(userId);
    return { ...wireItem(item), ...wireSnapshot(botId, wireItem) };
  };

  apiRoute(app, "GET /bots/:id/queue", { before: access }, async (req) => {
    const query = queueListQuery.parse(req.query);
    const wireItem = await reader(visibleUser(req).id);
    return wireSnapshot(req.params.id, wireItem, stripUndefined(query));
  });

  apiRoute(
    app,
    "PATCH /bots/:id/queue/:itemId",
    { before: access, body: queueEditBody },
    async (req, { text, expectedRevision }, reply) => {
      const user = visibleUser(req);
      const { id, itemId } = req.params;
      const wireItem = await requireChangeable(id, itemId, user.id);
      try {
        return await withSnapshot(
          id,
          store.queue.edit(id, itemId, user.id, text, {
            allowHousehold: store.presentations.presentation(id).shared !== false,
            ...(expectedRevision !== undefined ? { expectedRevision } : {}),
          }),
          user.id,
        );
      } catch (error) {
        if (error instanceof Conflict && error.code === "queue_item_conflict") {
          const current = store.queue.get(id, itemId);
          return reply.code(409).send({
            error: error.message,
            code: "queue_item_conflict",
            item: wireItem(current),
            ...wireSnapshot(id, wireItem),
          });
        }
        throw error;
      }
    },
  );

  apiRoute(
    app,
    "POST /bots/:id/queue/:itemId/reorder",
    { before: access, body: queueReorderBody },
    async (req, body) => {
      const user = visibleUser(req);
      // Only the moved message is checked: others may be moved past one they cannot read.
      await requireChangeable(req.params.id, req.params.itemId, user.id);
      return withSnapshot(
        req.params.id,
        store.queue.reorder(
          req.params.id,
          req.params.itemId,
          "beforeItemId" in body ? body.beforeItemId : null,
        ),
        user.id,
      );
    },
  );

  apiRoute(app, "POST /bots/:id/queue/:itemId/send-now", { before: access }, async (req) => {
    await requireCapability("chat", req.params.id);
    const user = visibleUser(req);
    const { id, itemId } = req.params;
    await requireChangeable(id, itemId, user.id);
    store.queue.promoteToSendNow(id, itemId);
    // While a reply runs this only reorders. An idle assistant sends it at once.
    await runtime.sendQueued(id);
    return withSnapshot(id, store.queue.get(id, itemId), user.id);
  });

  apiRoute(app, "DELETE /bots/:id/queue/:itemId", { before: access }, async (req) => {
    const user = visibleUser(req);
    await requireChangeable(req.params.id, req.params.itemId, user.id);
    return withSnapshot(
      req.params.id,
      store.queue.cancel(req.params.id, req.params.itemId),
      user.id,
    );
  });
}
