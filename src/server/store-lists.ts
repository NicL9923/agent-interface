import { randomUUID } from "node:crypto";
import { Conflict, InvalidInput, NotFound } from "../shared/errors.js";
import { DEFAULT_LIST_NAME, LIST_LIMITS } from "../shared/lists.js";
import type { StoreDatabase } from "./store-database.js";

/** Who is changing a list. An unattended run of a shared assistant has no person. */
export interface ListAuthor {
  userId?: string;
  botId?: string;
}
export interface ListItemRecord {
  id: string;
  text: string;
  addedBy: ListAuthor;
  addedAt: number;
  checked?: { by: ListAuthor; at: number };
}
export interface ListRecord {
  id: string;
  name: string;
  items: ListItemRecord[];
}
type ListRow = { id: string; name: string; deleted_at: number | null };
type ItemRow = {
  id: string;
  list_id: string;
  text: string;
  added_by: string | null;
  added_bot_id: string | null;
  added_at: number;
  checked_by: string | null;
  checked_bot_id: string | null;
  checked_at: number | null;
  removed_at: number | null;
};
const author = (userId: string | null, botId: string | null): ListAuthor => ({
  ...(userId === null ? {} : { userId }),
  ...(botId === null ? {} : { botId }),
});
const item = (row: ItemRow): ListItemRecord => ({
  id: row.id,
  text: row.text,
  addedBy: author(row.added_by, row.added_bot_id),
  addedAt: row.added_at,
  ...(row.checked_at === null
    ? {}
    : { checked: { by: author(row.checked_by, row.checked_bot_id), at: row.checked_at } }),
});
/** One line with single spaces, so an item can never pose as more than one thing. */
const oneLine = (value: string) => value.replace(/\s+/g, " ").trim();
const sameAs = (value: string) => oneLine(value).toLocaleLowerCase("en-US");

/**
 * Every change names one list or one item, never a whole list's contents, so two people changing a
 * list at once keep both changes. Repeating a change leaves it as it was. Removed items and deleted
 * lists stay until retention takes them, so Undo can bring them back.
 */
export class ListRepository {
  constructor(private readonly database: StoreDatabase) {}
  private get db() {
    return this.database.db;
  }

  private row(listId: string): ListRow {
    const found = this.db
      .prepare("SELECT * FROM household_lists WHERE id=? AND deleted_at IS NULL")
      .get(listId) as ListRow | undefined;
    if (!found) throw new NotFound("That list no longer exists.");
    return found;
  }
  private live(): ListRow[] {
    return this.db
      .prepare("SELECT * FROM household_lists WHERE deleted_at IS NULL ORDER BY created_at,rowid")
      .all() as ListRow[];
  }
  private record({ id, name }: ListRow): ListRecord {
    const rows = this.db
      .prepare(
        "SELECT * FROM household_list_items WHERE list_id=? AND removed_at IS NULL ORDER BY added_at,rowid",
      )
      .all(id) as ItemRow[];
    return { id, name, items: rows.map(item) };
  }

  /** Every list. A household that never had one starts with Groceries. */
  all(now = Date.now()): ListRecord[] {
    this.database.transaction(() => {
      if (!this.db.prepare("SELECT 1 FROM household_lists LIMIT 1").get()) this.insert("", now);
    });
    return this.live().map((row) => this.record(row));
  }
  get(listId: string): ListRecord {
    return this.record(this.row(listId));
  }
  named(name: string): ListRecord | undefined {
    const found = this.live().find((row) => sameAs(row.name) === sameAs(name));
    return found && this.record(found);
  }

  private insert(name: string, now: number, userId?: string) {
    const id = randomUUID();
    this.db
      .prepare("INSERT INTO household_lists(id,name,created_by,created_at) VALUES(?,?,?,?)")
      .run(id, name || DEFAULT_LIST_NAME, userId ?? null, now);
    return id;
  }

  /** The list with this name, made if there is none, so a repeated request makes one list. */
  create(name: string, userId?: string, now = Date.now()): ListRecord {
    const clean = oneLine(name);
    if (!clean) throw new InvalidInput("Name the list.");
    if (clean.length > LIST_LIMITS.nameMax)
      throw new InvalidInput(`A list name can be at most ${LIST_LIMITS.nameMax} characters.`);
    return this.database.transaction(() => {
      const found = this.named(clean);
      if (found) return found;
      if (this.live().length >= LIST_LIMITS.listsMax)
        throw new Conflict(
          `There are already ${LIST_LIMITS.listsMax} lists. Delete one before adding another.`,
        );
      return this.get(this.insert(clean, now, userId));
    });
  }

  deleteList(listId: string, now = Date.now()) {
    this.db
      .prepare("UPDATE household_lists SET deleted_at=coalesce(deleted_at,?) WHERE id=?")
      .run(now, listId);
  }
  restoreList(listId: string): ListRecord {
    return this.database.transaction(() => {
      const found = this.db.prepare("SELECT * FROM household_lists WHERE id=?").get(listId) as
        | ListRow
        | undefined;
      if (!found) throw new NotFound("That list can no longer be brought back.");
      if (found.deleted_at !== null) {
        if (this.named(found.name))
          throw new Conflict(`There is already another list named ${found.name}.`);
        if (this.live().length >= LIST_LIMITS.listsMax)
          throw new Conflict(
            `There are already ${LIST_LIMITS.listsMax} lists, so this one can't be brought back.`,
          );
        this.db.prepare("UPDATE household_lists SET deleted_at=NULL WHERE id=?").run(listId);
      }
      return this.get(listId);
    });
  }

  /**
   * Adds what is not already waiting on the list. An item ID this list knows, or the same words as
   * an unchecked item, adds nothing, so a retried request never doubles an item. An ID another list
   * knows is refused: skipping it would report an item as here when it is not.
   */
  add(
    listId: string,
    entries: readonly { id?: string; text: string }[],
    by: ListAuthor,
    now = Date.now(),
  ) {
    const cleaned = entries.map(({ id, text }) => {
      const clean = oneLine(text);
      if (!clean) throw new InvalidInput("An item needs some words.");
      if (clean.length > LIST_LIMITS.textMax)
        throw new InvalidInput(`An item can be at most ${LIST_LIMITS.textMax} characters.`);
      return { id: id ?? randomUUID(), text: clean };
    });
    return this.database.transaction(() => {
      this.row(listId);
      const items = this.get(listId).items;
      const waiting = new Set(items.filter((i) => !i.checked).map((i) => sameAs(i.text)));
      const added: string[] = [];
      const batchTexts = new Map<string, string>();
      for (const { id, text } of cleaned) {
        const previousText = batchTexts.get(id);
        if (previousText !== undefined && sameAs(previousText) !== sameAs(text))
          throw new Conflict("This item ID was already used for different words.");
        batchTexts.set(id, text);
        const known = this.db
          .prepare("SELECT list_id,text FROM household_list_items WHERE id=?")
          .get(id) as { list_id: string; text: string } | undefined;
        if (known) {
          if (known.list_id !== listId)
            throw new Conflict(
              "This was already saved to another list. Check there, or change the words to add it here too.",
            );
          if (sameAs(known.text) !== sameAs(text))
            throw new Conflict("This item ID was already used for different words on this list.");
          continue;
        }
        if (waiting.has(sameAs(text))) continue;
        if (items.length + added.length >= LIST_LIMITS.itemsPerList)
          throw new Conflict(
            `This list is full at ${LIST_LIMITS.itemsPerList} items. Clear the checked ones first.`,
          );
        this.db
          .prepare(
            "INSERT INTO household_list_items(id,list_id,text,added_by,added_bot_id,added_at) VALUES(?,?,?,?,?,?)",
          )
          .run(id, listId, text, by.userId ?? null, by.botId ?? null, now);
        waiting.add(sameAs(text));
        added.push(id);
      }
      return { list: this.get(listId), added };
    });
  }

  /** The list an item is on, removed items included. */
  listOf(itemId: string): string {
    const found = this.db
      .prepare("SELECT list_id FROM household_list_items WHERE id=?")
      .get(itemId) as { list_id: string } | undefined;
    if (!found) throw new NotFound("That item no longer exists.");
    return found.list_id;
  }

  private itemRow(listId: string, itemId: string): ItemRow {
    this.row(listId);
    const found = this.db
      .prepare("SELECT * FROM household_list_items WHERE id=? AND list_id=?")
      .get(itemId, listId) as ItemRow | undefined;
    if (!found) throw new NotFound("That item no longer exists.");
    return found;
  }

  /** The first person to check an item off stays credited. */
  setChecked(
    listId: string,
    itemId: string,
    checked: boolean,
    by: ListAuthor,
    now = Date.now(),
  ): ListRecord {
    return this.database.transaction(() => {
      const found = this.itemRow(listId, itemId);
      if (found.removed_at !== null) throw new NotFound("Someone removed that item.");
      if (!checked)
        this.db
          .prepare(
            "UPDATE household_list_items SET checked_by=NULL,checked_bot_id=NULL,checked_at=NULL WHERE id=?",
          )
          .run(itemId);
      else if (found.checked_at === null)
        this.db
          .prepare(
            "UPDATE household_list_items SET checked_by=?,checked_bot_id=?,checked_at=? WHERE id=?",
          )
          .run(by.userId ?? null, by.botId ?? null, now, itemId);
      return this.get(listId);
    });
  }

  remove(listId: string, itemId: string, now = Date.now()): ListRecord {
    return this.database.transaction(() => {
      this.itemRow(listId, itemId);
      this.db
        .prepare("UPDATE household_list_items SET removed_at=coalesce(removed_at,?) WHERE id=?")
        .run(now, itemId);
      return this.get(listId);
    });
  }

  clearChecked(listId: string, now = Date.now()) {
    return this.database.transaction(() => {
      this.row(listId);
      const cleared = (
        this.db
          .prepare(
            "UPDATE household_list_items SET removed_at=? WHERE list_id=? AND removed_at IS NULL AND checked_at IS NOT NULL RETURNING id",
          )
          .all(now, listId) as { id: string }[]
      ).map(({ id }) => id);
      return { list: this.get(listId), cleared };
    });
  }

  /** Undoes remove and clear. All of them come back, or none when the list has no room. */
  restoreItems(listId: string, itemIds: readonly string[]): ListRecord {
    return this.database.transaction(() => {
      this.row(listId);
      const restore = this.db.prepare(
        "UPDATE household_list_items SET removed_at=NULL WHERE id=? AND list_id=? AND removed_at IS NOT NULL",
      );
      let restored = 0;
      for (const id of itemIds) restored += Number(restore.run(id, listId).changes);
      const list = this.get(listId);
      // Thrown inside the transaction, which takes the restore back.
      if (restored && list.items.length > LIST_LIMITS.itemsPerList)
        throw new Conflict(
          `This list is full at ${LIST_LIMITS.itemsPerList} items, so nothing was brought back.`,
        );
      return list;
    });
  }
}
