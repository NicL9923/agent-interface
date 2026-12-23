/** Named lists the whole household shares, such as Groceries. */
export const LIST_LIMITS = {
  nameMax: 60,
  textMax: 500,
  listsMax: 20,
  itemsPerList: 200,
  itemsPerAdd: 60,
} as const;
/** The list that exists from the start, and the one recipes add groceries to. */
export const DEFAULT_LIST_NAME = "Groceries";

/** Who did something: a person, an assistant acting for them, or an assistant on its own. */
export interface ListActor {
  person?: string;
  /** "an assistant" when it is private to someone else or was deleted. */
  assistant?: string;
}
export interface ListItem {
  id: string;
  text: string;
  addedBy: ListActor;
  addedAt: string;
  /** Missing while the item is still wanted. */
  checked?: { by: ListActor; at: string };
}
export interface HouseholdList {
  id: string;
  name: string;
  /** In the order they were added, checked ones included. */
  items: ListItem[];
}
export interface ListsResponse {
  lists: HouseholdList[];
}
export interface ListResponse {
  list: HouseholdList;
}
export interface AddListItemsInput {
  /** `id` is the client's own UUID, so sending the same request again adds nothing. */
  items: { id?: string; text: string }[];
}
export interface AddedListItems extends ListResponse {
  /** How many were new. The rest were already on the list and unchecked. */
  added: number;
}
export interface ClearedList extends ListResponse {
  /** What was cleared, for Undo. */
  cleared: string[];
}

export function actorName({ person, assistant }: ListActor): string {
  if (assistant && person) return `${assistant} for ${person}`;
  return assistant ?? person ?? "an assistant";
}

/** What saving a checklist card to a list did. */
export function savedToListMessage(list: string, added: number, sent: number): string {
  const things = (count: number) => `${count} ${count === 1 ? "item" : "items"}`;
  if (!added) return `Already on ${list}.`;
  const already = sent - added;
  return `Added ${things(added)} to ${list}.${already ? ` ${already} already there.` : ""}`;
}
