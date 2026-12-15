import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { BotSettings } from "../../src/BotSettings";
import { api, write } from "../../src/client-api";
import { defaultPreferences } from "../../src/shared/types";
import type { Bootstrap, Bot } from "../../src/shared/types";
import { click, mountRoot, typeInto } from "../ui-harness";

export const bot: Bot = {
  instructions: "",
  id: "shared",
  name: "Shared",
  shared: true,
  model: "test",
  activity: "idle",
  enabledMcpServers: [],
};

export const bootstrap: Bootstrap = {
  user: { id: "one", name: "One", email: "one@example.test" },
  household: [],
  preferences: defaultPreferences,
  bots: [bot],
  capabilities: {
    botConfiguration: { supported: true },
    skills: { supported: true },
    routines: { supported: true },
  } as Bootstrap["capabilities"],
  connection: { connected: true },
  csrfToken: "test",
};

// What an installation with nothing configured answers for baseline GET reads.
const unsupported = { supported: false };
const emptyGets: [RegExp, unknown][] = [
  [/^\/models$/, { providers: [], provider: "", model: "" }],
  [/^\/provider-accounts$/, { accounts: [], methods: [], canManageHousehold: false }],
  [/^\/bots\/[^/]+\/(tools|skills)$/, []],
  [
    /^\/bots\/[^/]+\/automation$/,
    {
      owner: "WildBots",
      goals: { ...unsupported, goal: null },
      tasks: { ...unsupported, items: [] },
      triggers: { ...unsupported, items: [], platformEnabled: false },
      skills: { ...unsupported, installed: [], pending: [], approvalRequired: false },
    },
  ],
  [
    /^\/bots\/[^/]+\/vault$/,
    { scope: "profile", owner: "WildBots", notice: "", items: [], sources: [] },
  ],
  [
    /^\/bots\/[^/]+\/learning$/,
    {
      settings: {
        autoApply: false,
        memoryCharBudget: 4000,
        skillCountBudget: 20,
        lastPrunedAt: null,
      },
      entries: [],
      skills: [],
      pending: [],
    },
  ],
  [/^\/bots\/[^/]+\/learning\/revisions$/, { revisions: [] }],
  [/^\/integrations$/, { canManage: false, connections: [] }],
  [/^\/routines$/, []],
  [/^\/groups$/, { supported: false, canSend: false, rooms: [] }],
];

type RouteLookup = { found: true; value: unknown } | { found: false };

function lookupRoute(map: Map<string, unknown>, method: string, path: string): RouteLookup {
  const key = path.split("?")[0];
  for (const candidate of [`${method} ${path}`, `${method} ${key}`, path, key]) {
    if (map.has(candidate)) return { found: true, value: map.get(candidate) };
  }
  return { found: false };
}

/**
 * Shared test harness for BotSettings suites. Installs strict `api()` and `write()` dispatchers
 * that fail loudly on unconfigured routes instead of returning `{}`.
 */
export function createBotSettingsHarness() {
  let container!: HTMLDivElement;
  let root!: Root;
  let routes = new Map<string, unknown>();
  let writes = new Map<string, unknown>();
  let unexpected: string[] = [];
  const onClose = vi.fn();
  const onSaved = vi.fn();
  const onCreated = vi.fn();

  /**
   * Configures a read (or explicit `METHOD /path`) response for `api()`. A function value is
   * called on every matching request.
   */
  const serve = (route: string, value: unknown) => {
    routes.set(route, value);
  };

  /**
   * Configures a write (`METHOD /path` or `/path`) response for `write()`. A function value is
   * called on every matching request; omitted value resolves to `{}`.
   */
  const serveWrite = (route: string, value: unknown = {}) => {
    writes.set(route, value);
  };

  function answerApi(path: string, options?: RequestInit) {
    const method = (options?.method ?? "GET").toUpperCase();
    const hit = lookupRoute(routes, method, path);
    if (hit.found) {
      return typeof hit.value === "function"
        ? (hit.value as (path: string, options?: RequestInit) => unknown)(path, options)
        : hit.value;
    }
    if (method === "GET") {
      const key = path.split("?")[0];
      const baseline = emptyGets.find(([pattern]) => pattern.test(key));
      if (baseline) return baseline[1];
    }
    const call = `api ${method} ${path}`;
    unexpected.push(call);
    throw new Error(`Unconfigured api() route: ${method} ${path}`);
  }

  function answerWrite(path: string, body?: unknown, method?: string) {
    const verb = (method ?? "POST").toUpperCase();
    const hit = lookupRoute(writes, verb, path);
    if (hit.found) {
      return typeof hit.value === "function"
        ? (hit.value as (path: string, body?: unknown, method?: string) => unknown)(
            path,
            body,
            method,
          )
        : hit.value;
    }
    const call = `write ${verb} ${path}`;
    unexpected.push(call);
    throw new Error(`Unconfigured write() route: ${verb} ${path}`);
  }

  const paths = () => vi.mocked(api).mock.calls.map(([path]) => String(path).split("?")[0]);
  const saveButton = () => container.querySelector<HTMLButtonElement>("[data-settings-save]")!;
  const checkbox = (label: string) =>
    Array.from(container.querySelectorAll("label"))
      .find((item) => item.textContent?.trim().startsWith(label))!
      .querySelector<HTMLInputElement>("input")!;
  const submit = () =>
    act(async () =>
      container
        .querySelector("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
    );
  const editInstructions = async (value = "Rewritten from scratch") => {
    if (!container.querySelector("#assistant-instructions")) await click("Behavior");
    await typeInto(container.querySelector<HTMLTextAreaElement>("#assistant-instructions")!, value);
  };
  const render = (props: Partial<Parameters<typeof BotSettings>[0]> = {}) =>
    act(async () =>
      root.render(createElement(BotSettings, { bot, bootstrap, onClose, onSaved, ...props })),
    );
  const open = async (props: Partial<Parameters<typeof BotSettings>[0]> = {}) => {
    await render(props);
    vi.mocked(api).mockClear();
  };
  const remountRoot = async () => {
    await act(async () => root.unmount());
    ({ container, root } = mountRoot());
  };

  beforeEach(() => {
    vi.clearAllMocks();
    routes = new Map<string, unknown>();
    writes = new Map<string, unknown>();
    unexpected = [];
    vi.mocked(api)
      .mockReset()
      .mockImplementation(
        async (path: string, options?: RequestInit) => answerApi(path, options) as never,
      );
    vi.mocked(write)
      .mockReset()
      .mockImplementation(
        async (path: string, body?: unknown, method?: string) =>
          answerWrite(path, body, method) as never,
      );
    // Like a browser, closing queues a close event that arrives after the current work.
    Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
      configurable: true,
      value: vi.fn(function (this: HTMLDialogElement) {
        this.open = true;
      }),
    });
    Object.defineProperty(HTMLDialogElement.prototype, "close", {
      configurable: true,
      value: vi.fn(function (this: HTMLDialogElement) {
        if (!this.open) return;
        this.open = false;
        queueMicrotask(() => this.dispatchEvent(new Event("close")));
      }),
    });
    ({ container, root } = mountRoot());
  });

  afterEach(() => {
    expect(unexpected, "unconfigured client-api calls").toEqual([]);
  });

  return {
    get container() {
      return container;
    },
    get root() {
      return root;
    },
    onClose,
    onSaved,
    onCreated,
    serve,
    serveWrite,
    paths,
    saveButton,
    checkbox,
    submit,
    editInstructions,
    render,
    open,
    remountRoot,
  };
}
