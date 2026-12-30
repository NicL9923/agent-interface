import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../src/server/app.js";
import { loadConfig } from "../../src/server/config.js";
import { createListMcpTools } from "../../src/server/mcp/list-tools.js";
import type { McpBotContext } from "../../src/server/mcp/wildbots-mcp.js";
import type { Store } from "../../src/server/store.js";
import type { HouseholdList } from "../../src/shared/lists.js";
import { fakeRuntime, signIn } from "../helpers/server.js";
import { cleanupTurnFixtures, turnFixture } from "../turn-engine-fixture.js";

// The real app and store. The runtime answers nothing about lists, so none may reach a model.
const origin = "https://app.example.invalid";
const T = Date.parse("2026-11-07T18:00:00Z");
const day = 86_400_000;
const config = loadConfig({
  NODE_ENV: "production",
  APP_ORIGIN: origin,
  APP_DATABASE: ":memory:",
  GOOGLE_CLIENT_ID: "fixture-client",
  HOUSEHOLD_EMAILS: "one@example.invalid,two@example.invalid",
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T);
});
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  await cleanupTurnFixtures();
  vi.useRealTimers();
});

async function server() {
  const { app, store } = await createApp(
    config,
    fakeRuntime({ close: async () => {}, listBots: async () => [] }),
    { background: false },
  );
  cleanups.push(() => app.close());
  const headers = {
    one: signIn(store, origin, "one", { now: T + 30 * day }),
    two: signIn(store, origin, "two", { now: T + 30 * day }),
  };
  const call = (
    who: keyof typeof headers,
    method: "GET" | "POST" | "PATCH" | "DELETE",
    url: string,
    body?: object,
  ) =>
    app.inject({
      method,
      url: `/api${url}`,
      headers: headers[who],
      ...(body !== undefined ? { payload: body } : {}),
    });
  const lists = async (who: keyof typeof headers = "one") =>
    (await call(who, "GET", "/lists")).json().lists as HouseholdList[];
  const groceries = (await lists())[0]!;
  const add = async (
    who: keyof typeof headers,
    ...items: (string | { id: string; text: string })[]
  ) =>
    call(who, "POST", `/lists/${groceries.id}/items`, {
      items: items.map((item) => (typeof item === "string" ? { text: item } : item)),
    });
  const items = async (who: keyof typeof headers = "one") => (await lists(who))[0]!.items;
  return { app, store, call, lists, groceries, add, items };
}

describe("shared household lists", () => {
  it("shows every member the same list, with who added and checked each item", async () => {
    const { call, groceries, add, items, lists } = await server();
    expect(groceries).toMatchObject({ name: "Groceries", items: [] });
    await add("one", "Milk");
    const [milk] = await items("two");
    expect(milk).toMatchObject({
      text: "Milk",
      addedBy: { person: "one" },
      addedAt: new Date(T).toISOString(),
    });
    expect(milk!.checked).toBeUndefined();

    vi.setSystemTime(T + 60_000);
    const url = `/lists/${groceries.id}/items/${milk!.id}`;
    await call("two", "PATCH", url, { checked: true });
    // A second check, such as both people tapping it, keeps who got there first.
    vi.setSystemTime(T + 120_000);
    await call("one", "PATCH", url, { checked: true });
    expect((await items())[0]!.checked).toEqual({
      by: { person: "two" },
      at: new Date(T + 60_000).toISOString(),
    });
    await call("one", "PATCH", url, { checked: false });
    expect((await items("two"))[0]!.checked).toBeUndefined();
    expect(await lists("two")).toHaveLength(1);
  });

  it("keeps both people's changes and never adds a repeated request twice", async () => {
    const { call, groceries, add, items } = await server();
    await add("one", "Milk");
    const [milk] = await items();
    // Each change names one item, so one made from a stale screen cannot undo another.
    await add("two", "Eggs");
    await call("one", "PATCH", `/lists/${groceries.id}/items/${milk!.id}`, { checked: true });
    expect((await items()).map((i) => [i.text, !!i.checked])).toEqual([
      ["Milk", true],
      ["Eggs", false],
    ]);

    const bread = { id: "0198d5a4-0000-4000-8000-000000000001", text: "Bread" };
    expect((await add("one", bread)).json().added).toBe(1);
    expect((await add("one", bread)).json().added).toBe(0);
    // Still once, even after someone checked it off before the retry arrived.
    await call("two", "PATCH", `/lists/${groceries.id}/items/${bread.id}`, { checked: true });
    expect((await add("one", bread)).json().added).toBe(0);
    // The same words already waiting are not doubled, however they are typed.
    expect((await add("two", "  eggs ", "EGGS", "Oat\n milk")).json().added).toBe(1);
    expect((await items()).map((i) => i.text)).toEqual(["Milk", "Eggs", "Bread", "Oat milk"]);
    // Bought already, so asking again wants more.
    expect((await add("two", "Milk")).json().added).toBe(1);
  });

  it("refuses an item ID already used on another list, and adds nothing from that request", async () => {
    const { call, groceries, add, items } = await server();
    const costco = (await call("one", "POST", "/lists", { name: "Costco" })).json().list;
    const bread = { id: "0198d5a4-0000-4000-8000-000000000002", text: "Bread" };
    expect((await add("one", bread)).json().added).toBe(1);

    // A phone whose first answer was lost, sending the same item to the list picked since.
    const moved = await call("one", "POST", `/lists/${costco.id}/items`, {
      items: [{ text: "Salt" }, bread],
    });
    expect(moved.statusCode).toBe(409);
    expect(moved.json().error).toContain("another list");
    const all = (await call("one", "GET", "/lists")).json().lists;
    expect(all.find((list: { id: string }) => list.id === costco.id).items).toEqual([]);
    expect((await items()).map((item) => item.text)).toEqual(["Bread"]);
    expect(groceries.id).not.toBe(costco.id);
  });

  it("refuses conflicting reuse of an item ID even on the same list or when text is already waiting", async () => {
    const { call, groceries, add } = await server();
    const costco = (await call("one", "POST", "/lists", { name: "Costco" })).json().list;
    const milkId = "0198d5a4-0000-4000-8000-000000000010";
    expect((await add("one", { id: milkId, text: "Milk" })).json().added).toBe(1);
    await add("one", "Eggs");
    await call("one", "POST", `/lists/${costco.id}/items`, { items: [{ text: "Milk" }] });

    // Same list, same ID, different text already waiting -> 409 instead of silently skipping.
    const sameListConflict = await add("one", { id: milkId, text: "Eggs" });
    expect(sameListConflict.statusCode).toBe(409);
    // Same batch, same ID, different text -> 409.
    const batchConflict = await add(
      "one",
      { id: "0198d5a4-0000-4000-8000-000000000011", text: "Bread" },
      { id: "0198d5a4-0000-4000-8000-000000000011", text: "Butter" },
    );
    expect(batchConflict.statusCode).toBe(409);
    // Other list, same ID, even though "Milk" is already waiting there -> 409.
    const otherListConflict = await call("one", "POST", `/lists/${costco.id}/items`, {
      items: [{ id: milkId, text: "Milk" }],
    });
    expect(otherListConflict.statusCode).toBe(409);
    // Original `(list, id, text)` replay remains idempotent.
    expect((await add("one", { id: milkId, text: "Milk" })).json().added).toBe(0);
    expect(groceries.id).not.toBe(costco.id);
  });

  it("resolves distinct list actors once per GET /lists request while preserving assistant privacy", async () => {
    const { store, call, groceries } = await server();
    assistant(store, "shared-bot", "Helper", true);
    assistant(store, "private-bot", "Secret", false, "one");
    store.lists.add(
      groceries.id,
      Array.from({ length: 100 }, (_, i) => ({ text: `Shared ${i}` })),
      { userId: "one", botId: "shared-bot" },
    );
    store.lists.add(
      groceries.id,
      Array.from({ length: 100 }, (_, i) => ({ text: `Private ${i}` })),
      { userId: "one", botId: "private-bot" },
    );
    const list = store.lists.get(groceries.id);
    for (const entry of list.items)
      store.lists.setChecked(groceries.id, entry.id, true, { userId: "two" });

    const getUserSpy = vi.spyOn(store.accounts, "getUser");
    const getBotSpy = vi.spyOn(store.managedBots, "getManagedBot");
    const res = await call("two", "GET", "/lists");
    expect(res.statusCode).toBe(200);
    const items = res.json().lists[0].items as { addedBy: { assistant?: string } }[];
    expect(items).toHaveLength(200);
    expect(items[0]!.addedBy.assistant).toBe("Helper");
    expect(items[100]!.addedBy.assistant).toBe("an assistant");
    // Only distinct users (one, two; two is also read once by auth) and distinct bots (shared-bot, private-bot) are resolved.
    expect(getUserSpy.mock.calls.filter(([id]) => id === "one").length).toBeLessThanOrEqual(1);
    expect(getUserSpy.mock.calls.filter(([id]) => id === "two").length).toBeLessThanOrEqual(2);
    expect(getBotSpy.mock.calls.length).toBeLessThanOrEqual(2);
  });

  it("undoes removing an item, clearing checked items and deleting a list", async () => {
    const { call, groceries, add, items, lists } = await server();
    await add("one", "Milk", "Eggs", "Feed");
    const [milk, eggs, feed] = await items();
    const path = (id: string) => `/lists/${groceries.id}/items/${id}`;

    await call("one", "DELETE", path(milk!.id));
    expect((await items("two")).map((i) => i.text)).toEqual(["Eggs", "Feed"]);
    const gone = await call("two", "PATCH", path(milk!.id), { checked: true });
    expect([gone.statusCode, gone.json().error]).toEqual([404, "Someone removed that item."]);
    await call("one", "POST", `/lists/${groceries.id}/items/restore`, { ids: [milk!.id] });
    expect((await items()).map((i) => i.text)).toEqual(["Milk", "Eggs", "Feed"]);

    await call("one", "PATCH", path(eggs!.id), { checked: true });
    await call("two", "PATCH", path(feed!.id), { checked: true });
    const cleared = (await call("one", "POST", `/lists/${groceries.id}/clear`)).json();
    expect(cleared.cleared).toEqual([eggs!.id, feed!.id]);
    expect((await items()).map((i) => i.text)).toEqual(["Milk"]);
    await call("one", "POST", `/lists/${groceries.id}/items/restore`, { ids: cleared.cleared });
    expect((await items()).filter((i) => i.checked).map((i) => i.text)).toEqual(["Eggs", "Feed"]);

    const costco = (await call("one", "POST", "/lists", { name: "Costco" })).json().list;
    expect((await call("two", "POST", "/lists", { name: " costco " })).json().list.id).toBe(
      costco.id,
    );
    await call("one", "DELETE", `/lists/${costco.id}`);
    expect((await lists()).map((list) => list.name)).toEqual(["Groceries"]);
    const deleted = await call("two", "POST", `/lists/${costco.id}/items`, {
      items: [{ text: "Lost?" }],
    });
    expect([deleted.statusCode, deleted.json().error]).toEqual([
      404,
      "That list no longer exists.",
    ]);
    await call("one", "POST", `/lists/${costco.id}/restore`);
    expect((await lists()).map((list) => list.name)).toEqual(["Groceries", "Costco"]);
  });

  it("refuses blank, oversized and overflowing input, and a name taken since a delete", async () => {
    const { call, add, store, groceries } = await server();
    const refused = async (response: ReturnType<typeof call>, status: number, message: string) => {
      const result = await response;
      expect([result.statusCode, result.body]).toEqual([status, expect.stringContaining(message)]);
    };
    await refused(add("one", "   "), 400, "needs some words");
    await refused(add("one", "x".repeat(501)), 400, "at most 500");
    await refused(call("one", "POST", "/lists", { name: " " }), 400, "Name the list");
    await refused(call("one", "POST", "/lists", { name: "x".repeat(61) }), 400, "at most 60");
    store.lists.add(
      groceries.id,
      Array.from({ length: 200 }, (_, index) => ({ text: `item ${index}` })),
      { userId: "one" },
    );
    await refused(add("one", "One more"), 409, "full at 200");
    for (let index = 1; index < 20; index += 1) store.lists.create(`List ${index}`);
    await refused(call("one", "POST", "/lists", { name: "Extra" }), 409, "already 20");
    const old = store.lists.named("List 1")!;
    store.lists.deleteList(old.id);
    store.lists.create("List 1");
    await refused(call("one", "POST", `/lists/${old.id}/restore`), 409, "already another list");
  });

  it("brings nothing back past the list and item limits", async () => {
    const { call, store, groceries, items, lists } = await server();
    const many = (count: number, word: string) =>
      Array.from({ length: count }, (_, index) => ({ text: `${word} ${index}` }));
    const by = { userId: "one" };
    store.lists.add(groceries.id, many(200, "item"), by);
    const [first, second] = await items();
    const path = (id: string) => `/lists/${groceries.id}/items/${id}`;
    await call("one", "DELETE", path(first!.id));
    await call("one", "DELETE", path(second!.id));
    store.lists.add(groceries.id, many(1, "newer"), by);
    const restore = (ids: string[]) =>
      call("one", "POST", `/lists/${groceries.id}/items/restore`, { ids });
    // Room for one of the two, so neither comes back.
    const full = await restore([first!.id, second!.id]);
    expect([full.statusCode, full.json().error]).toEqual([
      409,
      "This list is full at 200 items, so nothing was brought back.",
    ]);
    expect(await items()).toHaveLength(199);
    // One still fits, and asking again for what is already back changes nothing.
    expect((await restore([first!.id])).statusCode).toBe(200);
    expect((await restore([first!.id, first!.id])).statusCode).toBe(200);
    expect(await items()).toHaveLength(200);

    const gone = store.lists.create("Gone");
    await call("one", "DELETE", `/lists/${gone.id}`);
    for (let index = 1; index < 20; index += 1) store.lists.create(`List ${index}`);
    const refused = await call("one", "POST", `/lists/${gone.id}/restore`);
    expect([refused.statusCode, refused.json().error]).toEqual([
      409,
      "There are already 20 lists, so this one can't be brought back.",
    ]);
    expect(await lists()).toHaveLength(20);
    // A list that was never deleted answers as before.
    expect((await call("one", "POST", `/lists/${groceries.id}/restore`)).statusCode).toBe(200);
  });

  it("ages out what was checked or removed long ago and keeps what is still wanted", async () => {
    const { call, add, items, store, groceries } = await server();
    await add("one", "Old but wanted", "Long bought", "Long removed");
    const [, bought, removed] = await items();
    await call("one", "PATCH", `/lists/${groceries.id}/items/${bought!.id}`, { checked: true });
    await call("one", "DELETE", `/lists/${groceries.id}/items/${removed!.id}`);
    const doomed = store.lists.create("Doomed");
    store.lists.deleteList(doomed.id);

    // Read from the store: a sweep this far ahead also ends the sessions.
    store.retention.pruneRetention(T + 400 * day);
    expect(store.lists.all().map((list) => [list.name, list.items.map((i) => i.text)])).toEqual([
      ["Groceries", ["Old but wanted"]],
    ]);
    expect(() => store.lists.restoreList(doomed.id)).toThrow("can no longer be brought back");
  });
});

function assistant(store: Store, id: string, name: string, shared: boolean, ownerId?: string) {
  store.managedBots.upsertCredential({
    id: "test-key",
    label: "Test API key",
    vendor: "openai",
    kind: "api_key",
    allowedHarnesses: ["codex"],
    envVar: "OPENAI_API_KEY",
  });
  store.managedBots.upsertManagedBot({
    credentialId: "test-key",
    id,
    name,
    description: "",
    instructions: "",
    harness: "codex",
    model: "test",
    provider: "openai",
    reasoning: "",
    speed: "",
    ownerId: ownerId ?? "",
    ownerOsUser: "wildbots",
    shared,
    enabledTools: [],
    enabledSkills: [],
    enabledMcpServers: ["wildbots"],
  });
  store.presentations.savePresentation(id, {
    shared,
    ...(ownerId !== undefined ? { ownerId } : {}),
  });
}

/** The assistant tools, with who is asking supplied as the runtime would. */
function tools(store: Store) {
  let asking: string | undefined;
  const provider = createListMcpTools({ store, requester: () => asking });
  const call = (
    ctx: Partial<Omit<McpBotContext, "mayAct">> & { mayAct?: boolean | undefined },
    name: string,
    args: Record<string, unknown> = {},
  ) => {
    const { mayAct, ...rest } = ctx;
    const resolvedMayAct = "mayAct" in ctx ? mayAct : true;
    return provider.callTool(
      {
        botId: "scout",
        ownerId: "one",
        shared: false,
        sessionKey: "s",
        ...rest,
        ...(resolvedMayAct !== undefined ? { mayAct: resolvedMayAct } : {}),
      },
      name,
      args,
      new AbortController().signal,
    ) as unknown as {
      structuredContent: {
        list: { name: string; items: { text: string; addedBy: string }[] };
        lists: { name: string; unchecked: number; checked: number }[];
        added: number;
        alreadyThere: number;
      };
    };
  };
  return { call, ask: (who: string | undefined) => (asking = who) };
}
const ranch = { botId: "ranch", ownerId: undefined, shared: true };

describe("assistant list tools", () => {
  it("acts for the person who asked and is shown as such", async () => {
    const { store, items } = await server();
    assistant(store, "scout", "Scout", false, "one");
    assistant(store, "ranch", "Ranch Hand", true);
    const { call, ask } = tools(store);

    // A personal assistant with nobody else asking works for its owner.
    call({}, "list_add", { list: "groceries", items: ["Milk"] });
    ask("two");
    call(ranch, "list_add", { list: "Groceries", items: ["Feed"] });
    // A shared assistant nobody is asking stands on its own.
    ask(undefined);
    call(ranch, "list_add", { list: "Groceries", items: ["Salt lick"] });

    expect((await items("one")).map((i) => i.addedBy)).toEqual([
      { person: "one", assistant: "Scout" },
      { person: "two", assistant: "Ranch Hand" },
      { assistant: "Ranch Hand" },
    ]);
    // Another member never learns the name of a private assistant, on the screen or in a tool.
    expect((await items("two"))[0]!.addedBy).toEqual({ person: "one", assistant: "an assistant" });
    const read = call(ranch, "list_read", { list: "Groceries" }).structuredContent.list;
    expect(read.items[0]).toMatchObject({ text: "Milk", addedBy: "an assistant for one" });
    expect(JSON.stringify(read)).not.toContain("Scout");
  });

  it("lets an unattended run read, but write nothing without permission", async () => {
    const { store, items, lists } = await server();
    assistant(store, "scout", "Scout", false, "one");
    assistant(store, "ranch", "Ranch Hand", true);
    const { call } = tools(store);
    // A person asking in chat adds straight away, with nothing to confirm.
    expect(call({}, "list_add", { list: "Groceries", items: ["Milk"] })).toMatchObject({
      structuredContent: { added: 1, alreadyThere: 0 },
    });
    // A retried call adds nothing.
    expect(
      call({}, "list_add", { list: "Groceries", items: ["milk"] }).structuredContent,
    ).toMatchObject({ added: 0, alreadyThere: 1 });

    const unattended = { scheduled: true, mayAct: false };
    const [milk] = await items();
    for (const who of [{}, ranch])
      for (const access of [unattended, { mayAct: undefined }]) {
        const ctx = { ...who, ...access };
        for (const list of ["Groceries", "Camping"])
          expect(() => call(ctx, "list_add", { list, items: ["Eggs"] })).toThrow(
            "may only read lists",
          );
        for (const action of ["check", "uncheck", "remove", "restore"])
          expect(() => call(ctx, "list_change", { action, itemIds: [milk!.id] })).toThrow(
            "may only read lists",
          );
        expect(call(ctx, "list_read").structuredContent.lists).toEqual([
          { name: "Groceries", unchecked: 1, checked: 0 },
        ]);
      }
    // Neither an item nor a new list came of it.
    expect((await lists()).map((list) => [list.name, list.items.map((i) => i.text)])).toEqual([
      ["Groceries", ["Milk"]],
    ]);
    expect((await items())[0]!.checked).toBeUndefined();

    // A routine its owner allowed may.
    const allowed = { scheduled: true, mayAct: true };
    call(allowed, "list_add", { list: "Camping", items: ["Tent"] });
    call(allowed, "list_change", { action: "check", itemIds: [milk!.id] });
    expect((await items())[0]!.checked!.by).toEqual({ person: "one", assistant: "Scout" });
    call(allowed, "list_change", { action: "uncheck", itemIds: [milk!.id] });
    call(allowed, "list_change", { action: "remove", itemIds: [milk!.id] });
    expect(await items()).toEqual([]);
    call(allowed, "list_change", { action: "restore", itemIds: [milk!.id] });
    expect((await items()).map((i) => i.text)).toEqual(["Milk"]);
  });

  it("makes a missing list, names the real ones, and changes all or nothing", async () => {
    const { store, items, lists } = await server();
    assistant(store, "scout", "Scout", false, "one");
    const { call } = tools(store);
    call({}, "list_add", { list: "Camping", items: ["Tent"] });
    expect((await lists()).map((list) => list.name)).toEqual(["Groceries", "Camping"]);
    expect(() => call({}, "list_read", { list: "Grocery" })).toThrow("Lists: Groceries, Camping");
    call({}, "list_add", { list: "Groceries", items: ["Milk"] });
    const [milk] = await items();
    expect(() => call({}, "list_change", { action: "check", itemIds: [milk!.id, "nope"] })).toThrow(
      "no longer exists",
    );
    expect((await items())[0]!.checked).toBeUndefined();
    expect(() => call({}, "list_add", { list: "Groceries", items: [] })).toThrow("1 to 60");
    expect(() => call({}, "list_change", { action: "drop", itemIds: [milk!.id] })).toThrow(
      "Choose an action",
    );
  });

  it("keeps a saved secret off the list and keeps items when the assistant is deleted", async () => {
    const { store, items, lists } = await server();
    assistant(store, "scout", "Scout", false, "one");
    const redact = vi
      .spyOn(store.secrets, "redactForBot")
      .mockImplementation((_, text) => text.replace("hunter2", "[secret]"));
    const { call } = tools(store);
    call({}, "list_add", { list: "Groceries", items: ["Wifi hunter2"] });
    const [first] = await items();
    expect(first!.text).toBe("Wifi [secret]");
    // Everyone reads list names too.
    const named = call({}, "list_add", { list: "Keys hunter2", items: ["Gate"] });
    expect(named.structuredContent.list.name).toBe("Keys [secret]");
    expect((await lists("two")).map((list) => list.name)).toEqual(["Groceries", "Keys [secret]"]);
    redact.mockRestore();
    call({}, "list_change", { action: "check", itemIds: [first!.id] });
    store.forgetBot("scout");
    // A later assistant reusing the ID is not credited with them.
    assistant(store, "scout", "Impostor", true);
    expect((await items())[0]).toMatchObject({
      addedBy: { person: "one" },
      checked: { by: { person: "one" } },
    });
    expect(JSON.stringify(await items())).not.toContain("Impostor");
  });
});

it("knows who a group round speaks for, and that a routine speaks for nobody", async () => {
  const { runtime, driver, bot, room, routine } = await turnFixture();
  const rounds = await room();
  await rounds.send("@Alpha add milk");
  const group = await driver.session(0);
  expect(runtime.turnRequester(bot.id, group.id)).toBe("sam");
  group.complete("Done.");

  const daily = await routine();
  await daily.run("run-1");
  const background = await driver.session(driver.opened.length, 1);
  expect(runtime.turnRequester(bot.id, background.id)).toBeUndefined();
  background.complete("Brief.");
});
