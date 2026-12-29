import { useRef, useState } from "react";
import { request } from "../client-api";
import { listFailure } from "../app/list-failure";
import { useAction } from "../app/use-action";
import { LIST_LIMITS, savedToListMessage, type HouseholdList } from "../shared/lists";
import { Button } from "./ui/button";
import { FormMessage } from "./ui/form-message";
import { NativeSelect } from "./ui/native-select";

// Fixed side padding: scaled padding broke words apart in a narrow card at large text.
const button = "min-h-[44px] max-w-full px-[12px]";

export interface SaveToListItem {
  /** Stable checklist row identity (distinct from the server list item UUID). */
  key: string;
  text: string;
}

/** A checklist card's way onto a shared list. The card itself keeps working as before. */
export function SaveToList({
  items,
  disabled = false,
}: {
  items: readonly SaveToListItem[];
  disabled?: boolean;
}) {
  const action = useAction();
  const [lists, setLists] = useState<HouseholdList[]>();
  const [chosen, setChosen] = useState("");
  // Keyed by (list, checklist row, text) so toggling another row during a retry keeps each
  // already-accepted item on its original UUID while another list gets fresh IDs.
  const sent = useRef<Map<string, string>>(new Map());
  const wanted = items.slice(0, LIST_LIMITS.itemsPerAdd);
  const itemKey = (listId: string, entry: SaveToListItem) =>
    `${listId}\0${entry.key}\0${entry.text}`;
  const open = () => {
    if (disabled || !wanted.length) return;
    return action.run(async () => ({ found: await request("GET /lists") }), {
      onSuccess: ({ found }) => {
        setLists(found.lists);
        setChosen(found.lists[0]?.id ?? "");
      },
      onError: (cause) => listFailure("Couldn't load your lists.", cause),
    });
  };
  const save = (list: HouseholdList) => {
    const submitted = wanted;
    if (disabled || !submitted.length) return;
    return action.run(
      async () => {
        const ids = sent.current;
        const payload = submitted.map((entry) => {
          const mapKey = itemKey(list.id, entry);
          let id = ids.get(mapKey);
          if (!id) {
            id = crypto.randomUUID();
            ids.set(mapKey, id);
          }
          return { id, text: entry.text };
        });
        const result = await request("POST /lists/:id/items", {
          params: { id: list.id },
          body: { items: payload },
        });
        ids.clear();
        action.setNotice(savedToListMessage(list.name, result.added, submitted.length));
        setLists(undefined);
      },
      { onError: (cause) => listFailure(`Couldn't save to ${list.name}.`, cause) },
    );
  };
  const list = lists?.find((item) => item.id === chosen);
  return (
    <div className="save-to-list mb-3 grid justify-items-start gap-2">
      {!lists ? (
        <Button
          className={button}
          disabled={action.busy || disabled || !wanted.length}
          onClick={() => void open()}
        >
          Save to a list
        </Button>
      ) : !list ? (
        <p className="muted m-0">There are no lists yet. Make one in Lists first.</p>
      ) : (
        <div className="flex w-full flex-wrap items-end gap-2">
          <label className="m-0 grid min-w-[min(100%,10rem)] gap-1 text-sm">
            List everyone in your household sees
            <NativeSelect
              className="min-h-[44px]"
              value={chosen}
              onChange={(event) => setChosen(event.target.value)}
            >
              {lists.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
            </NativeSelect>
          </label>
          <Button
            className={`primary ${button}`}
            disabled={action.busy || disabled || !wanted.length}
            onClick={() => void save(list)}
          >
            Add {wanted.length} {wanted.length === 1 ? "item" : "items"}
          </Button>
          <Button className={button} disabled={action.busy} onClick={() => setLists(undefined)}>
            Cancel
          </Button>
        </div>
      )}
      {action.error && <FormMessage tone="error">{action.error}</FormMessage>}
      {action.notice && <FormMessage tone="notice">{action.notice}</FormMessage>}
    </div>
  );
}
