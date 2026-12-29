import type { HouseholdList, ListActor } from "../shared/lists.js";
import { visibleTo } from "./bot-access.js";
import type { ListAuthor, ListRecord } from "./store-lists.js";
import type { Store } from "./store.js";

export interface ListActorCache {
  people: Map<string, string>;
  assistants: Map<string, string>;
}

export const createListActorCache = (): ListActorCache => ({
  people: new Map(),
  assistants: new Map(),
});

/** A list as this viewer may see it: another member's private assistant is never named. */
export function wireList(
  store: Store,
  record: ListRecord,
  viewerId: string | undefined,
  cache: ListActorCache = createListActorCache(),
): HouseholdList {
  const personName = (userId: string) => {
    let name = cache.people.get(userId);
    if (name === undefined) {
      name = store.accounts.getUser(userId)?.name ?? "Someone";
      cache.people.set(userId, name);
    }
    return name;
  };
  const assistantName = (botId: string) => {
    let name = cache.assistants.get(botId);
    if (name === undefined) {
      name =
        (visibleTo(store, botId, viewerId) && store.managedBots.getManagedBot(botId)?.name) ||
        "an assistant";
      cache.assistants.set(botId, name);
    }
    return name;
  };
  const actor = ({ userId, botId }: ListAuthor): ListActor => ({
    ...(userId ? { person: personName(userId) } : {}),
    ...(botId ? { assistant: assistantName(botId) } : {}),
  });
  return {
    id: record.id,
    name: record.name,
    items: record.items.map((item) => ({
      id: item.id,
      text: item.text,
      addedBy: actor(item.addedBy),
      addedAt: new Date(item.addedAt).toISOString(),
      ...(item.checked
        ? { checked: { by: actor(item.checked.by), at: new Date(item.checked.at).toISOString() } }
        : {}),
    })),
  };
}
