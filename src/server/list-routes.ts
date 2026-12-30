import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { LIST_LIMITS } from "../shared/lists.js";
import { apiRoute } from "./api-route.js";
import { signedIn } from "./auth.js";
import { createListActorCache, wireList } from "./lists.js";
import { id, stripUndefined } from "./schemas.js";
import type { ListRecord } from "./store-lists.js";
import type { Store } from "./store.js";

/** Every signed-in household member sees and changes every list. */
export function installListRoutes(app: FastifyInstance, { store }: { store: Store }) {
  const answer = (record: ListRecord, viewer: string) => ({
    list: wireList(store, record, viewer),
  });
  const listId = (req: { params: unknown }) => z.object({ id }).parse(req.params).id;
  const itemParams = (req: { params: unknown }) => z.object({ id, itemId: id }).parse(req.params);

  apiRoute(app, "GET /lists", {}, async (req) => {
    const you = signedIn(req).id;
    const cache = createListActorCache();
    return { lists: store.lists.all().map((record) => wireList(store, record, you, cache)) };
  });
  apiRoute(
    app,
    "POST /lists",
    { body: z.object({ name: z.string() }).strict() },
    async (req, { name }) => {
      const you = signedIn(req).id;
      return answer(store.lists.create(name, you), you);
    },
  );
  apiRoute(app, "DELETE /lists/:id", {}, async (req) => {
    store.lists.deleteList(listId(req));
    return { ok: true as const };
  });
  apiRoute(app, "POST /lists/:id/restore", {}, async (req) =>
    answer(store.lists.restoreList(listId(req)), signedIn(req).id),
  );
  apiRoute(
    app,
    "POST /lists/:id/items",
    {
      body: z
        .object({
          items: z
            .array(z.object({ id: z.uuid().optional(), text: z.string() }).strict())
            .min(1)
            .max(LIST_LIMITS.itemsPerAdd),
        })
        .strict(),
    },
    async (req, { items }) => {
      const you = signedIn(req).id;
      const { list, added } = store.lists.add(
        listId(req),
        items.map((item) => stripUndefined(item)),
        { userId: you },
      );
      return { ...answer(list, you), added: added.length };
    },
  );
  apiRoute(
    app,
    "PATCH /lists/:id/items/:itemId",
    { body: z.object({ checked: z.boolean() }).strict() },
    async (req, { checked }) => {
      const you = signedIn(req).id;
      const { id: list, itemId } = itemParams(req);
      return answer(store.lists.setChecked(list, itemId, checked, { userId: you }), you);
    },
  );
  apiRoute(app, "DELETE /lists/:id/items/:itemId", {}, async (req) => {
    const { id: list, itemId } = itemParams(req);
    return answer(store.lists.remove(list, itemId), signedIn(req).id);
  });
  apiRoute(app, "POST /lists/:id/clear", {}, async (req) => {
    const { list, cleared } = store.lists.clearChecked(listId(req));
    return { ...answer(list, signedIn(req).id), cleared };
  });
  apiRoute(
    app,
    "POST /lists/:id/items/restore",
    { body: z.object({ ids: z.array(id).max(LIST_LIMITS.itemsPerList) }).strict() },
    async (req, { ids }) => answer(store.lists.restoreItems(listId(req), ids), signedIn(req).id),
  );
}
