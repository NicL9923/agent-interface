import type { HouseholdList, ListActor } from "../shared/lists.js";
import { visibleTo } from "./bot-access.js";
import type { ListAuthor, ListRecord } from "./store-lists.js";
import type { Store } from "./store.js";

/** A list as this viewer may see it: another member's private assistant is never named. */
export function wireList(
  store: Store,
  record: ListRecord,
  viewerId: string | undefined,
): HouseholdList {
  const actor = ({ userId, botId }: ListAuthor): ListActor => ({
    ...(userId ? { person: store.accounts.getUser(userId)?.name ?? "Someone" } : {}),
    ...(botId
      ? {
          assistant:
            (visibleTo(store, botId, viewerId) && store.managedBots.getManagedBot(botId)?.name) ||
            "an assistant",
        }
      : {}),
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
