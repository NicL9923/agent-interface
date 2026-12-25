// @vitest-environment jsdom
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { api, write } from "../src/client-api";
import { resetStrictClientApi, unconfiguredClientApi } from "./helpers/request-mock";
import { defaultPreferences } from "../src/shared/types";
import type { Bootstrap } from "../src/shared/types";
import { mountRoot, stubMatchMedia } from "./ui-harness";
import { quietConsoleErrors } from "./act-guard";

vi.mock("../src/client-api", async (original) =>
  (await import("./helpers/request-mock")).strictClientApi(
    await original<typeof import("../src/client-api")>(),
    { heartbeats: false },
  ),
);
// Find and the model picker cannot load, as when a release retired their files. The test runs from disk, where no file goes missing, so the
// import itself fails here. Groups is the real module.
vi.mock("../src/components/DiscoveryPanel", () => ({
  get DiscoveryPanel() {
    throw new TypeError(
      "Failed to fetch dynamically imported module: /assets/DiscoveryPanel-OLD12345.js",
    );
  },
}));
vi.mock("../src/components/ChatModelPicker", () => ({
  get ChatModelPicker() {
    throw new TypeError(
      "Failed to fetch dynamically imported module: /assets/ChatModelPicker-OLD12345.js",
    );
  },
}));

const bootstrap: Bootstrap = {
  user: { id: "one", name: "One", email: "one@example.test" },
  household: [],
  preferences: { ...defaultPreferences, startPage: "assistant" },
  bots: [{ id: "shared", name: "Shared", shared: true, model: "test", activity: "idle" }],
  capabilities: Object.fromEntries(
    [
      "chat",
      "steering",
      "approvals",
      "uploads",
      "generatedFiles",
      "botConfiguration",
      "tools",
      "skills",
      "routines",
      "durableEvents",
      "idempotency",
      "imageGeneration",
      "stop",
      "portraitGeneration",
      "avatarMetadata",
    ].map((key) => [key, { supported: true }]),
  ) as Bootstrap["capabilities"],
  connection: { connected: true },
  csrfToken: "test",
};
let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  stubMatchMedia();
  quietConsoleErrors();
  resetStrictClientApi({ api, write });
  history.replaceState(null, "", "/");
  vi.mocked(api).mockImplementation((path: string, init?: RequestInit) => {
    if (path === "/bootstrap?roster=lean") return Promise.resolve(bootstrap) as never;
    if (path === "/bots/shared/draft") return Promise.resolve(null) as never;
    if (path.startsWith("/bots/shared/conversation?"))
      return Promise.resolve({
        botId: "shared",
        messages: [],
        files: [],
        activity: { state: "idle" },
      }) as never;
    if (path === "/groups")
      return Promise.resolve({
        supported: true,
        canSend: true,
        rooms: [{ room_id: "room", name: "Supper planning", members: [] }],
      }) as never;
    if (path.startsWith("/groups/room/log?"))
      return Promise.resolve({
        state: {
          room: { room_id: "room", name: "Supper planning", members: [], latest_seq: 0 },
          driver_status: { working: false, blocked: false, pending_actions: [] },
        },
        events: [],
        cursor: 0,
        latest_seq: 0,
        has_more: false,
      }) as never;
    return unconfiguredClientApi(init?.method ?? "GET", path);
  });
  ({ container, root } = mountRoot());
});
const loaded = () =>
  act(async () => {
    await vi.dynamicImportSettled();
  });

describe("screens that fail to load", () => {
  it("keeps the chat and composer usable if the advanced model picker cannot load", async () => {
    const serve = vi.mocked(api).getMockImplementation()!;
    vi.mocked(api).mockImplementation((path: string, init?: RequestInit) => {
      if (path === "/bootstrap?roster=lean")
        return Promise.resolve({
          ...bootstrap,
          preferences: { ...bootstrap.preferences, presentation: "advanced" },
        }) as never;
      return serve(path, init);
    });
    await act(async () => root.render(createElement(App)));
    await loaded();
    const unavailable = container.querySelector<HTMLButtonElement>(
      '[aria-label="Model controls unavailable. Reload to try again."]',
    );
    expect(unavailable?.disabled).toBe(true);
    expect(unavailable?.closest(".chat-model-slot")).not.toBeNull();
    const input = container.querySelector<HTMLTextAreaElement>(".composer textarea");
    expect(input).not.toBeNull();
    expect(input?.disabled).toBe(false);
  });

  it("do not stop the next screen from opening", async () => {
    await act(async () => root.render(createElement(App)));
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[aria-label="Search & saved"]')!.click(),
    );
    await loaded();
    expect(container.querySelector("[role=alert]")?.textContent).toContain("could not load");
    const groups = [...container.querySelectorAll<HTMLButtonElement>(".room-row")].find((button) =>
      button.textContent?.includes("Supper planning"),
    )!;
    await act(async () => groups.click());
    await loaded();
    expect(container.querySelector(".group-panel")).not.toBeNull();
    // Search keeps its state while hidden. Its error must leave the visible screen too.
    const visibleAlerts = () =>
      [...container.querySelectorAll("[role=alert]")].filter(
        (element) => getComputedStyle(element).display !== "none",
      );
    expect(visibleAlerts()).toHaveLength(0);
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[aria-label="Search & saved"]')!.click(),
    );
    await loaded();
    expect(visibleAlerts()[0]?.textContent).toContain("could not load");
  });
});
