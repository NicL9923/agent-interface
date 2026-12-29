// @vitest-environment jsdom
import { act, createElement, type ReactNode } from "react";
import type { Root } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vitest";
import { api, ApiError, write } from "../src/client-api";
import { ListsPanel } from "../src/components/ListsPanel";
import { SaveToList } from "../src/components/SaveToList";
import type { HouseholdList, ListItem } from "../src/shared/lists";
import { advance, click, deferredReply, mountRoot, typeInto } from "./ui-harness";

vi.mock("../src/client-api", async (original) =>
  (await import("./helpers/request-mock")).strictClientApi(
    await original<typeof import("../src/client-api")>(),
  ),
);

const item = (id: string, text: string, extra: Partial<ListItem> = {}): ListItem => ({
  id,
  text,
  addedBy: { person: "One" },
  addedAt: "2026-11-07T17:00:00Z",
  ...extra,
});
const groceries = (items: ListItem[]): HouseholdList => ({ id: "g", name: "Groceries", items });
let lists: HouseholdList[];
let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  lists = [
    groceries([
      item("milk", "Milk", { addedBy: { person: "Two", assistant: "Skipper" } }),
      item("eggs", "Eggs", {
        checked: { by: { person: "Two" }, at: "2026-11-07T17:30:00Z" },
      }),
    ]),
    { id: "h", name: "Hardware", items: [] },
  ];
  vi.mocked(api)
    .mockReset()
    .mockImplementation(async () => ({ lists }) as never);
  vi.mocked(write).mockReset();
  ({ container, root } = mountRoot());
});

async function render(node: ReactNode = createElement(ListsPanel)) {
  await act(async () => root.render(node));
  await advance(10);
}
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const row = (id: string) => container.querySelector<HTMLElement>(`[data-item="${id}"]`);
const alert = () => container.querySelector('[role="alert"]')?.textContent;
const writes = () => vi.mocked(write).mock.calls.map(([path, body]) => [path, body]);
const offline = () => new ApiError("Offline.", 0, "CONNECTION_UNAVAILABLE");
async function press(element: HTMLElement) {
  await act(async () => element.click());
  await advance(10);
}
async function add(words: string) {
  const field = container.querySelector<HTMLInputElement>('input[aria-label^="Add an item"]')!;
  await typeInto(field, words);
  await act(async () => field.form!.requestSubmit());
  await advance(10);
  return field;
}
const answer = (items: ListItem[]) => ({ list: groceries(items), added: items.length });

it("shows who added and checked each item, and that the household shares it", async () => {
  await render();
  expect(container.textContent).toContain("Everyone in your household can see and change");
  expect(row("milk")!.textContent).toContain("Added by Skipper for Two");
  expect(row("eggs")!.textContent).toContain("Checked by Two");
});

it("picks up what someone else changed", async () => {
  await render();
  lists = [groceries([item("bread", "Bread")])];
  await advance(5_000);
  expect(row("bread")).not.toBeNull();
  expect(row("milk")).toBeNull();
});

it("keeps the words after a failed add and retries them under the same ID", async () => {
  await render();
  vi.mocked(write).mockRejectedValueOnce(offline());
  const field = await add("Bread");
  expect(alert()).toBe("Couldn't add Bread. Check your connection and try again.");
  expect(field.value).toBe("Bread");

  vi.mocked(write).mockResolvedValueOnce(answer([item("new", "Bread")]) as never);
  await add("Bread");
  const [first, second] = writes().map(
    ([, body]) => (body as { items: { id: string; text: string }[] }).items[0],
  );
  expect(first!.id).toMatch(uuidPattern);
  expect(second!.id).toBe(first!.id);
  expect(second!.text).toBe("Bread");
  expect(field.value).toBe("");
  expect(row("new")).not.toBeNull();
  expect(alert()).toBeUndefined();
});

it("says when a check did not save and leaves the item unchecked", async () => {
  await render();
  vi.mocked(write).mockRejectedValueOnce(offline());
  const box = row("milk")!.querySelector("input")!;
  await press(box);
  expect(alert()).toBe("Couldn't check off Milk. Check your connection and try again.");
  expect(box.checked).toBe(false);
});

it.each(["saved", "failed"] as const)(
  "sends the last choice made while the first check was still saving, when that one %s",
  async (outcome) => {
    await render();
    const first = deferredReply<never>();
    vi.mocked(write)
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce(answer([item("milk", "Milk")]) as never);
    const box = () => row("milk")!.querySelector("input")!;
    await press(box());
    await press(box());
    expect(box().checked).toBe(false);
    await act(async () => {
      if (outcome === "failed") first.reject(offline());
      else
        first.resolve(
          answer([
            item("milk", "Milk", {
              checked: { by: { person: "One" }, at: "2026-11-07T18:00:00Z" },
            }),
          ]) as never,
        );
    });
    await advance(10);
    expect(writes().map(([, body]) => body)).toEqual([{ checked: true }, { checked: false }]);
    expect(box().checked).toBe(false);
    expect(row("milk")!.textContent).not.toContain("Saving");
    expect(alert()).toBeUndefined();
  },
);

it("offers Undo after clearing checked items and after deleting a list", async () => {
  await render();
  const milk = lists[0]!.items[0]!;
  vi.mocked(write).mockResolvedValueOnce({ list: groceries([milk]), cleared: ["eggs"] } as never);
  await click("Clear checked", container);
  await advance(10);
  expect(row("eggs")).toBeNull();
  vi.mocked(write).mockResolvedValueOnce({ list: lists[0]! } as never);
  await click("Undo", container);
  await advance(10);
  expect(writes().at(-1)).toEqual(["/lists/g/items/restore", { ids: ["eggs"] }]);
  expect(row("eggs")).not.toBeNull();

  vi.mocked(write).mockResolvedValueOnce({ ok: true } as never);
  await click("Delete list", container);
  await advance(10);
  expect(container.querySelector("h2")!.textContent).toBe("Hardware");
  vi.mocked(write).mockResolvedValueOnce({ list: lists[0]! } as never);
  await click("Undo", container);
  await advance(10);
  expect(writes().at(-1)).toEqual(["/lists/g/restore", {}]);
  expect(container.querySelector("h2")!.textContent).toBe("Groceries");
});

it("saves a card's items to a chosen list and retries without new IDs", async () => {
  await render(
    createElement(SaveToList, {
      items: [
        { key: "milk", text: "Milk" },
        { key: "bread", text: "Bread" },
      ],
    }),
  );
  await click("Save to a list", container);
  await advance(10);
  expect(container.textContent).toContain("everyone in your household sees");
  vi.mocked(write).mockRejectedValueOnce(offline());
  await click("Add 2 items", container);
  await advance(10);
  expect(alert()).toBe("Couldn't save to Groceries. Check your connection and try again.");

  vi.mocked(write).mockResolvedValueOnce({ list: lists[0]!, added: 1 } as never);
  await click("Add 2 items", container);
  await advance(10);
  const [first, second] = writes();
  const firstItems = (first![1] as { items: { id: string; text: string }[] }).items;
  expect(first![0]).toBe("/lists/g/items");
  expect(firstItems.map((entry) => entry.text)).toEqual(["Milk", "Bread"]);
  expect(firstItems[0]!.id).toMatch(uuidPattern);
  expect(firstItems[1]!.id).toMatch(uuidPattern);
  expect(firstItems[1]!.id).not.toBe(firstItems[0]!.id);
  expect(second).toEqual(first);
  expect(container.textContent).toContain("Added 1 item to Groceries. 1 already there.");
});

it("starts new item IDs when a card is saved to a different list after a failure", async () => {
  await render(createElement(SaveToList, { items: [{ key: "milk", text: "Milk" }] }));
  await click("Save to a list", container);
  await advance(10);
  vi.mocked(write).mockRejectedValueOnce(offline());
  await click("Add 1 item", container);
  await advance(10);

  const select = container.querySelector("select")!;
  await act(async () => {
    select.value = "h";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  vi.mocked(write).mockResolvedValueOnce({ list: lists[1]!, added: 1 } as never);
  await click("Add 1 item", container);
  await advance(10);

  const [groceriesSave, hardwareSave] = writes().map(
    ([path, body]) => [path, (body as { items: { id: string }[] }).items[0]!.id] as const,
  );
  expect(groceriesSave![1]).toMatch(uuidPattern);
  expect(hardwareSave![0]).toBe("/lists/h/items");
  expect(hardwareSave![1]).toMatch(uuidPattern);
  expect(hardwareSave![1]).not.toBe(groceriesSave![1]);
});

it("moves focus to the next item, previous item, or add field after removing list items", async () => {
  const a = item("a", "Apples");
  const b = item("b", "Bananas");
  const c = item("c", "Carrots");
  lists = [groceries([a, b, c])];
  await render();

  // Remove first item -> focuses next item (Bananas).
  vi.mocked(write).mockResolvedValueOnce({ list: groceries([b, c]) } as never);
  await press(container.querySelector<HTMLButtonElement>('button[aria-label="Remove Apples"]')!);
  expect(row("b")!.contains(document.activeElement)).toBe(true);

  // Remove last item (Carrots) -> focuses previous item (Bananas).
  vi.mocked(write).mockResolvedValueOnce({ list: groceries([b]) } as never);
  await press(container.querySelector<HTMLButtonElement>('button[aria-label="Remove Carrots"]')!);
  expect(row("b")!.contains(document.activeElement)).toBe(true);

  // Remove the only remaining item (Bananas) -> focuses the add field.
  vi.mocked(write).mockResolvedValueOnce({ list: groceries([]) } as never);
  await press(container.querySelector<HTMLButtonElement>('button[aria-label="Remove Bananas"]')!);
  expect(document.activeElement).toBe(
    container.querySelector<HTMLInputElement>('input[aria-label^="Add an item"]'),
  );
});

it("keeps both items checked when two check PATCHes resolve in reverse order", async () => {
  const a = item("a", "Milk");
  const b = item("b", "Bread");
  lists = [groceries([a, b])];
  await render();

  const patchA = deferredReply<never>();
  const patchB = deferredReply<never>();
  vi.mocked(write).mockReturnValueOnce(patchA.promise).mockReturnValueOnce(patchB.promise);

  await press(row("a")!.querySelector("input")!);
  await press(row("b")!.querySelector("input")!);
  expect(vi.mocked(write).mock.calls).toEqual([
    ["/lists/g/items/a", { checked: true }, "PATCH"],
    ["/lists/g/items/b", { checked: true }, "PATCH"],
  ]);

  const checkedA = item("a", "Milk", {
    checked: { by: { person: "One" }, at: "2026-11-07T18:00:01Z" },
  });
  const checkedB = item("b", "Bread", {
    checked: { by: { person: "One" }, at: "2026-11-07T18:00:02Z" },
  });

  // Answer B first (with A still unchecked), then A (built before B, with B still unchecked).
  await act(async () => {
    patchB.resolve({ list: groceries([a, checkedB]) } as never);
  });
  await advance(10);
  await act(async () => {
    patchA.resolve({ list: groceries([checkedA, b]) } as never);
  });
  await advance(10);

  expect(row("a")!.querySelector<HTMLInputElement>("input")!.checked).toBe(true);
  expect(row("b")!.querySelector<HTMLInputElement>("input")!.checked).toBe(true);
});

it("disables confirmation when items become empty while open and re-enables when an item returns", async () => {
  await render(createElement(SaveToList, { items: [{ key: "milk", text: "Milk" }] }));
  await click("Save to a list", container);
  await advance(10);

  await render(createElement(SaveToList, { items: [] }));
  const addButton = [...container.querySelectorAll("button")].find((button) =>
    button.textContent?.includes("Add 0 items"),
  )!;
  const cancelButton = [...container.querySelectorAll("button")].find(
    (button) => button.textContent === "Cancel",
  )!;
  expect(addButton.disabled).toBe(true);
  expect(cancelButton.disabled).toBe(false);
  await act(async () => addButton.click());
  expect(write).not.toHaveBeenCalled();

  await render(createElement(SaveToList, { items: [{ key: "milk", text: "Milk" }] }));
  const enabledAdd = [...container.querySelectorAll("button")].find((button) =>
    button.textContent?.includes("Add 1 item"),
  )!;
  expect(enabledAdd.disabled).toBe(false);
});

it("undo still restores the list if removing an item finishes late", async () => {
  await render();
  const pending = deferredReply<never>();
  vi.mocked(write)
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce({ ok: true } as never);
  await press(container.querySelector<HTMLButtonElement>('button[aria-label="Remove Milk"]')!);
  await click("Delete list", container);
  await advance(10);
  await act(async () => pending.resolve(answer([]) as never));
  vi.mocked(write).mockResolvedValueOnce({ list: lists[0]! } as never);
  await click("Undo", container);
  expect(writes().at(-1)).toEqual(["/lists/g/restore", {}]);
});

it("does not resurrect a deleted list when an earlier add resolves after delete (both orders)", async () => {
  // Order 1: Add resolves after Delete completes.
  await render();
  const addReply = deferredReply<never>();
  vi.mocked(write)
    .mockReturnValueOnce(addReply.promise)
    .mockResolvedValueOnce({ ok: true } as never);

  const field = container.querySelector<HTMLInputElement>('input[aria-label^="Add an item"]')!;
  await typeInto(field, "Bread");
  await act(async () => field.form!.requestSubmit());
  await click("Delete list", container);
  await advance(10);
  expect(container.querySelector("h2")!.textContent).toBe("Hardware");
  expect(container.querySelector('[role="group"][aria-label="Lists"]')?.textContent).not.toContain(
    "Groceries",
  );

  await act(async () => {
    addReply.resolve(answer([item("bread", "Bread")]) as never);
  });
  await advance(10);
  expect(container.querySelector("h2")!.textContent).toBe("Hardware");
  expect(container.querySelector('[role="group"][aria-label="Lists"]')?.textContent).not.toContain(
    "Groceries",
  );

  // Order 2: Add resolves before a held Delete completes.
  lists = [groceries([item("milk", "Milk")]), { id: "h", name: "Hardware", items: [] }];
  vi.mocked(write).mockReset();
  await render(createElement(ListsPanel, { key: "order-2" }));
  const deleteReply = deferredReply<never>();
  vi.mocked(write)
    .mockResolvedValueOnce(answer([item("milk", "Milk"), item("bread", "Bread")]) as never)
    .mockReturnValueOnce(deleteReply.promise);
  await add("Bread");
  expect(row("bread")).not.toBeNull();
  await click("Delete list", container);
  await act(async () => {
    deleteReply.resolve({ ok: true } as never);
  });
  await advance(10);
  expect(container.querySelector("h2")!.textContent).toBe("Hardware");
  expect(container.querySelector('[role="group"][aria-label="Lists"]')?.textContent).not.toContain(
    "Groceries",
  );
});

it("preserves a newer Undo notice and keeps the newer removal removed when an older Undo resolves", async () => {
  const eggs = item("eggs", "Eggs");
  const milk = item("milk", "Milk");
  lists = [groceries([eggs, milk])];
  await render();

  const undoEggs = deferredReply<never>();
  vi.mocked(write)
    .mockResolvedValueOnce({ list: groceries([milk]) } as never) // DELETE eggs
    .mockReturnValueOnce(undoEggs.promise) // POST restore [eggs]
    .mockResolvedValueOnce({ list: groceries([]) } as never) // DELETE milk
    .mockResolvedValueOnce({ list: groceries([eggs, milk]) } as never); // POST restore [milk]

  await press(container.querySelector<HTMLButtonElement>('button[aria-label="Remove Eggs"]')!);
  expect(container.textContent).toContain("Removed Eggs.");
  await click("Undo", container);
  await advance(10);

  await press(container.querySelector<HTMLButtonElement>('button[aria-label="Remove Milk"]')!);
  expect(container.textContent).toContain("Removed Milk.");
  expect(row("milk")).toBeNull();

  // Older Undo resolves with a stale snapshot containing Milk too.
  await act(async () => {
    undoEggs.resolve({ list: groceries([eggs, milk]) } as never);
  });
  await advance(10);
  expect(row("eggs")).not.toBeNull();
  expect(row("milk")).toBeNull();
  expect(container.textContent).toContain("Removed Milk.");

  // Newer Undo still restores Milk.
  await click("Undo", container);
  await advance(10);
  expect(writes().at(-1)).toEqual(["/lists/g/items/restore", { ids: ["milk"] }]);
  expect(row("eggs")).not.toBeNull();
  expect(row("milk")).not.toBeNull();
});
