import { useEffect, useId, useRef, useState } from "react";
import { request } from "../client-api";
import { takesLostFocus } from "../app/keep-focus";
import { listFailure } from "../app/list-failure";
import { useResource } from "../app/use-resource";
import { routeUrl } from "../shared/api";
import {
  actorName,
  LIST_LIMITS,
  type HouseholdList,
  type ListItem,
  type ListsResponse,
} from "../shared/lists";
import { Icon } from "./Icon";
import { Button } from "./ui/button";
import { FormMessage } from "./ui/form-message";
import { Input } from "./ui/input";
import { When } from "./When";

const CHOSEN = "wildbots-list";
const remembered = () => {
  try {
    return localStorage.getItem(CHOSEN) ?? "";
  } catch {
    return "";
  }
};
const remember = (id: string) => {
  try {
    localStorage.setItem(CHOSEN, id);
  } catch {
    // The choice then lasts until the page is left.
  }
};
const button = "min-h-[44px] px-4";
const heading = "m-0 text-base font-semibold leading-[1.5]";

type Undo = { id: number; message: string; run: () => Promise<unknown> };

/** The household's shared lists. Each change names one item, so people can edit at the same time. */
export function ListsPanel() {
  const loaded = useResource<ListsResponse>(routeUrl("GET /lists", {}), {
    load: (_, signal) => request("GET /lists", { signal }),
    validate: (value) => {
      if (!Array.isArray(value?.lists)) throw new Error("Couldn't load your lists.");
    },
    errorMessage: () => "Couldn't load your lists.",
    pollMs: 5_000,
    wake: true,
  });
  const [chosen, setChosen] = useState(remembered);
  const [error, setError] = useState("");
  const [undo, setUndo] = useState<Undo>();
  const [naming, setNaming] = useState(false);
  /** The wanted checked state of each item still being saved. */
  const [saving, setSaving] = useState<Readonly<Record<string, boolean>>>({});
  const inFlight = useRef(new Set<string>());
  /** The latest choice for each of those items. The save in flight sends it before it ends. */
  const wanted = useRef(new Map<string, boolean>());
  const listGenerations = useRef(new Map<string, number>());
  const nextUndoId = useRef(0);
  const listSectionRef = useRef<HTMLElement>(null);
  const pendingFocus = useRef<string | null>(null);
  const lists = loaded.data?.lists;
  const list = lists?.find((item) => item.id === chosen) ?? lists?.[0];

  useEffect(() => {
    const targetId = pendingFocus.current;
    if (!targetId) return;
    pendingFocus.current = null;
    const section = listSectionRef.current;
    if (!section) return;
    if (targetId !== "__add__") {
      const nextBox = section.querySelector<HTMLElement>(
        `[data-item="${CSS.escape(targetId)}"] input[type="checkbox"]`,
      );
      if (nextBox) {
        nextBox.focus();
        return;
      }
    }
    section.querySelector<HTMLInputElement>('input[aria-label^="Add an item"]')?.focus();
  }, [list?.items]);

  const choose = (id: string) => {
    setChosen(id);
    remember(id);
  };
  const listGen = (id: string) => listGenerations.current.get(id) ?? 0;
  const bumpListGen = (id: string) => {
    const next = listGen(id) + 1;
    listGenerations.current.set(id, next);
    return next;
  };
  /** Shows the server's copy of one list. Only create or explicit restore may insert an absent list. */
  const show = (changed: HouseholdList, options?: { insert?: boolean; expectedGen?: number }) =>
    loaded.setData((data) => {
      if (options?.expectedGen !== undefined && listGen(changed.id) !== options.expectedGen)
        return data;
      const rest = data?.lists ?? [];
      if (rest.some((item) => item.id === changed.id))
        return { lists: rest.map((item) => (item.id === changed.id ? changed : item)) };
      return options?.insert ? { lists: [...rest, changed] } : data;
    });
  /** Merges only one item from a check response so concurrent checks do not undo each other. */
  const showItem = (changed: HouseholdList, itemId: string, expectedGen?: number) =>
    loaded.setData((data) => {
      if (!data) return data;
      if (expectedGen !== undefined && listGen(changed.id) !== expectedGen) return data;
      const rest = data.lists;
      if (!rest.some((entry) => entry.id === changed.id)) return data;
      const updated = changed.items.find((entry) => entry.id === itemId);
      return {
        lists: rest.map((entry) => {
          if (entry.id !== changed.id) return entry;
          if (!updated) {
            return { ...entry, items: entry.items.filter((row) => row.id !== itemId) };
          }
          return {
            ...entry,
            items: entry.items.some((row) => row.id === itemId)
              ? entry.items.map((row) => (row.id === itemId ? updated : row))
              : [...entry.items, updated],
          };
        }),
      };
    });
  /** Merges only the explicitly restored item IDs so an older undo cannot resurrect a newer removal. */
  const showRestoredItems = (
    changed: HouseholdList,
    restoredIds: readonly string[],
    expectedGen?: number,
  ) =>
    loaded.setData((data) => {
      if (!data) return data;
      if (expectedGen !== undefined && listGen(changed.id) !== expectedGen) return data;
      const idSet = new Set(restoredIds);
      const restored = changed.items.filter((entry) => idSet.has(entry.id));
      if (!restored.length) return data;
      const restoredById = new Map(restored.map((entry) => [entry.id, entry]));
      const order = new Map(changed.items.map((entry, index) => [entry.id, index]));
      return {
        lists: data.lists.map((entry) => {
          if (entry.id !== changed.id) return entry;
          const existingIds = new Set(entry.items.map((row) => row.id));
          const merged = entry.items.map((row) => restoredById.get(row.id) ?? row);
          const added = restored.filter((row) => !existingIds.has(row.id));
          return {
            ...entry,
            items: [...merged, ...added].sort(
              (a, b) =>
                (order.get(a.id) ?? Number.MAX_SAFE_INTEGER) -
                (order.get(b.id) ?? Number.MAX_SAFE_INTEGER),
            ),
          };
        }),
      };
    });
  const offerUndo = (message: string, run: () => Promise<unknown>) =>
    setUndo({ id: ++nextUndoId.current, message, run });
  /** Runs one change per key at a time and says so when it did not save. */
  async function change(
    key: string,
    failure: string | (() => string),
    work: () => Promise<unknown>,
  ) {
    if (inFlight.current.has(key)) return false;
    inFlight.current.add(key);
    setError("");
    try {
      await work();
      return true;
    } catch (cause) {
      setError(listFailure(typeof failure === "string" ? failure : failure(), cause));
      void loaded.reload();
      return false;
    } finally {
      inFlight.current.delete(key);
    }
  }

  async function check(list: HouseholdList, item: ListItem, checked: boolean) {
    setSaving((all) => ({ ...all, [item.id]: checked }));
    const running = wanted.current.has(item.id);
    wanted.current.set(item.id, checked);
    if (running) return;
    const latest = () => wanted.current.get(item.id)!;
    const gen = listGen(list.id);
    await change(
      item.id,
      () => `Couldn't ${latest() ? "check off" : "uncheck"} ${item.text}.`,
      async () => {
        let sent: boolean;
        do {
          sent = latest();
          try {
            const { list: changed } = await request("PATCH /lists/:id/items/:itemId", {
              params: { id: list.id, itemId: item.id },
              body: { checked: sent },
            });
            showItem(changed, item.id, gen);
          } catch (cause) {
            // A newer choice still gets its own try.
            if (latest() === sent) throw cause;
          }
        } while (latest() !== sent);
      },
    );
    wanted.current.delete(item.id);
    setSaving(({ [item.id]: _, ...rest }) => rest);
  }
  const restoreItems = (listId: string, ids: string[]) => async () => {
    const gen = listGen(listId);
    const { list: changed } = await request("POST /lists/:id/items/restore", {
      params: { id: listId },
      body: { ids },
    });
    showRestoredItems(changed, ids, gen);
  };
  const remove = (list: HouseholdList, item: ListItem) => {
    const section = item.checked ? done : waiting;
    const other = item.checked ? waiting : done;
    const index = section.findIndex((entry) => entry.id === item.id);
    const nextItem = section[index + 1] ?? section[index - 1] ?? other[0];
    const gen = listGen(list.id);
    return change(item.id, `Couldn't remove ${item.text}.`, async () => {
      show(
        (
          await request("DELETE /lists/:id/items/:itemId", {
            params: { id: list.id, itemId: item.id },
          })
        ).list,
        { expectedGen: gen },
      );
      if (listGen(list.id) !== gen) return;
      pendingFocus.current = nextItem?.id ?? "__add__";
      offerUndo(`Removed ${item.text}.`, restoreItems(list.id, [item.id]));
    });
  };
  const clear = (list: HouseholdList) => {
    const gen = listGen(list.id);
    return change(list.id, `Couldn't clear ${list.name}.`, async () => {
      const result = await request("POST /lists/:id/clear", { params: { id: list.id } });
      if (listGen(list.id) !== gen) return;
      show(result.list, { expectedGen: gen });
      const count = result.cleared.length;
      if (count)
        offerUndo(
          `Cleared ${count} checked ${count === 1 ? "item" : "items"}.`,
          restoreItems(list.id, result.cleared),
        );
    });
  };
  const removeList = (list: HouseholdList) =>
    change(list.id, `Couldn't delete ${list.name}.`, async () => {
      await request("DELETE /lists/:id", { params: { id: list.id } });
      bumpListGen(list.id);
      loaded.setData((data) => ({
        lists: (data?.lists ?? []).filter((item) => item.id !== list.id),
      }));
      offerUndo(`Deleted ${list.name}.`, async () => {
        const restored = await request("POST /lists/:id/restore", { params: { id: list.id } });
        bumpListGen(restored.list.id);
        show(restored.list, { insert: true });
        choose(restored.list.id);
      });
    });

  const rows = (list: HouseholdList, items: ListItem[]) => (
    <ul className="m-0 list-none p-0">
      {items.map((item) => (
        <Row
          key={item.id}
          item={item}
          saving={saving[item.id]}
          onCheck={(checked) => void check(list, item, checked)}
          onRemove={() => void remove(list, item)}
        />
      ))}
    </ul>
  );
  const waiting = list?.items.filter((item) => !item.checked) ?? [];
  const done = (list?.items.filter((item) => item.checked) ?? []).sort((a, b) =>
    b.checked!.at.localeCompare(a.checked!.at),
  );

  return (
    <div className="today-panel lists-panel min-h-0 flex-1 overflow-y-auto px-8 pt-6 pb-12 phone:px-4 phone:pt-4 phone:pb-9">
      <div className="mx-auto w-full max-w-[720px] [overflow-wrap:anywhere] [&_button]:max-w-full">
        <p className="mt-0 mb-4 text-sm leading-[1.6] text-muted-text">
          Everyone in your household can see and change these lists.
        </p>
        {!lists && !loaded.error && <p role="status">Loading lists…</p>}
        {!lists && loaded.error && (
          <>
            <FormMessage tone="error">{loaded.error}</FormMessage>
            <Button className={button} onClick={() => void loaded.reload()}>
              Try again
            </Button>
          </>
        )}
        {lists && loaded.error && (
          <p role="status" className="text-sm text-attention">
            Couldn't refresh. This may be out of date.
          </p>
        )}
        {lists && (
          <div className="mb-4 flex flex-wrap gap-2" role="group" aria-label="Lists">
            {lists.map((item) => {
              const count = item.items.filter((entry) => !entry.checked).length;
              return (
                <Button
                  key={item.id}
                  aria-pressed={item.id === list?.id}
                  className={`${button} rounded-full aria-pressed:border-brand aria-pressed:bg-accent-soft aria-pressed:font-semibold forced-colors:aria-pressed:border-[3px]`}
                  onClick={() => choose(item.id)}
                >
                  {item.name}
                  {count > 0 && <span className="text-muted-text"> {count}</span>}
                </Button>
              );
            })}
            <Button
              className={`${button} inline-flex items-center gap-1.5 rounded-full`}
              aria-expanded={naming}
              onClick={() => setNaming((value) => !value)}
            >
              <Icon name="plus" size={16} /> New list
            </Button>
          </div>
        )}
        {naming && (
          <NewList
            onCancel={() => setNaming(false)}
            onCreate={(name) =>
              void change("new", `Couldn't make ${name}.`, async () => {
                const made = await request("POST /lists", { body: { name } });
                bumpListGen(made.list.id);
                show(made.list, { insert: true });
                choose(made.list.id);
                setNaming(false);
              })
            }
          />
        )}
        {error && <FormMessage tone="error">{error}</FormMessage>}
        {lists && !list && <p className="text-muted-text">No lists yet.</p>}
        {list && (
          <section ref={listSectionRef} key={list.id} aria-labelledby="list-title">
            <h2 id="list-title" className={`${heading} mb-2`}>
              {list.name}
            </h2>
            <AddItem
              list={list}
              onAdd={(id, text) => {
                const gen = listGen(list.id);
                return change("add", `Couldn't add ${text}.`, async () =>
                  show(
                    (
                      await request("POST /lists/:id/items", {
                        params: { id: list.id },
                        body: { items: [{ id, text }] },
                      })
                    ).list,
                    { expectedGen: gen },
                  ),
                );
              }}
            />
            {waiting.length ? (
              rows(list, waiting)
            ) : (
              <p className="my-3 text-sm text-muted-text">Nothing left on this list.</p>
            )}
            {done.length > 0 && (
              <>
                <div className="mt-6 flex flex-wrap items-center justify-between gap-2">
                  <h3 className={heading}>Checked ({done.length})</h3>
                  <Button className={button} onClick={() => void clear(list)}>
                    Clear checked
                  </Button>
                </div>
                {rows(list, done)}
              </>
            )}
            <Button
              className={`${button} mt-8 border-0 bg-transparent px-0 text-danger`}
              onClick={() => void removeList(list)}
            >
              Delete list
            </Button>
          </section>
        )}
        {undo && (
          <div
            role="status"
            className="sticky bottom-0 mt-4 flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-line bg-raised px-4 py-2 text-sm shadow-md"
          >
            <span>{undo.message}</span>
            <Button
              className={button}
              onClick={() => {
                const target = undo;
                void change(`undo:${target.id}`, "Couldn't undo.", async () => {
                  await target.run();
                  setUndo((current) => (current?.id === target.id ? undefined : current));
                });
              }}
            >
              Undo
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}

function Row({
  item,
  saving,
  onCheck,
  onRemove,
}: {
  item: ListItem;
  saving: boolean | undefined;
  onCheck: (checked: boolean) => void;
  onRemove: () => void;
}) {
  const checked = saving ?? !!item.checked;
  const checkboxId = useId();
  return (
    <li className="m-0 flex items-start gap-2 border-b border-line" data-item={item.id}>
      <label
        htmlFor={checkboxId}
        className="m-0 flex min-h-[44px] min-w-0 flex-1 cursor-pointer flex-row items-start gap-3 py-2.5"
      >
        <Input
          id={checkboxId}
          // Ticking moves the row to the other half of the list. Focus goes with it.
          ref={takesLostFocus}
          type="checkbox"
          className="mt-0.5 h-5 w-5 shrink-0 accent-brand"
          checked={checked}
          aria-busy={saving !== undefined || undefined}
          onChange={(event) => onCheck(event.target.checked)}
        />
        <span className="min-w-0">
          <span className={`block ${checked ? "text-muted-text line-through" : ""}`}>
            {item.text}
          </span>
          <span className="block text-sm font-normal text-muted-text">
            {saving !== undefined ? (
              "Saving…"
            ) : item.checked ? (
              <>
                Checked by {actorName(item.checked.by)} · <When value={item.checked.at} inline />
              </>
            ) : (
              `Added by ${actorName(item.addedBy)}`
            )}
          </span>
        </span>
      </label>
      <Button
        className="grid h-[44px] w-[44px] shrink-0 place-items-center border-0 bg-transparent p-0 text-muted-text"
        aria-label={`Remove ${item.text}`}
        title="Remove"
        onClick={onRemove}
      >
        <Icon name="close" size={16} />
      </Button>
    </li>
  );
}

function AddItem({
  list,
  onAdd,
}: {
  list: HouseholdList;
  onAdd: (id: string, text: string) => Promise<boolean>;
}) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  // Kept while the same words are retried, so a lost response cannot add them twice.
  const sending = useRef<{ id: string; text: string }>(undefined);
  return (
    <form
      className="mb-2 flex flex-wrap gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        const words = text.trim();
        if (!words || busy) return;
        if (sending.current?.text !== words)
          sending.current = { id: crypto.randomUUID(), text: words };
        setBusy(true);
        void onAdd(sending.current.id, words).then((saved) => {
          setBusy(false);
          // The words stay in the field until the server has them.
          if (!saved) return;
          sending.current = undefined;
          setText((now) => (now.trim() === words ? "" : now));
        });
      }}
    >
      <Input
        ref={takesLostFocus}
        className="min-h-[44px] min-w-[min(100%,12rem)] flex-1"
        aria-label={`Add an item to ${list.name}`}
        placeholder="Add an item"
        maxLength={LIST_LIMITS.textMax}
        enterKeyHint="done"
        value={text}
        onChange={(event) => setText(event.target.value)}
      />
      <Button type="submit" className={`primary ${button}`} disabled={busy || !text.trim()}>
        Add
      </Button>
    </form>
  );
}

function NewList({
  onCreate,
  onCancel,
}: {
  onCreate: (name: string) => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState("");
  const nameId = useId();
  const nameInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    nameInput.current?.focus();
  }, []);
  return (
    <form
      className="mb-4 flex flex-wrap items-end gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (name.trim()) onCreate(name.trim());
      }}
    >
      <label htmlFor={nameId} className="m-0 grid min-w-[min(100%,12rem)] flex-1 gap-1 text-sm">
        List name
        <Input
          ref={nameInput}
          id={nameId}
          className="min-h-[44px]"
          maxLength={LIST_LIMITS.nameMax}
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
      </label>
      <Button type="submit" className={`primary ${button}`} disabled={!name.trim()}>
        Create
      </Button>
      <Button className={button} onClick={onCancel}>
        Cancel
      </Button>
    </form>
  );
}
