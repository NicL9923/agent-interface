// @vitest-environment jsdom
import { act, createElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { ApiError, api, write } from "../src/client-api";
import { defaultPreferences, type Bootstrap, type Bot } from "../src/shared/types";
import { FakeEventSource } from "./fake-event-source";
import { resetStrictClientApi, unconfiguredClientApi } from "./helpers/request-mock";
import { advance, click, mountRoot, reducedMotionOnly, stubMatchMedia } from "./ui-harness";

vi.mock("../src/client-api", async (original) =>
  (await import("./helpers/request-mock")).strictClientApi(
    await original<typeof import("../src/client-api")>(),
    { heartbeats: false },
  ),
);

const makeBot = (id: string, name: string): Bot => ({
  id,
  name,
  shared: true,
  model: "m",
  instructions: "Help out.",
  activity: "idle",
});

const makeBootstrap = (bots: Bot[]): Bootstrap =>
  ({
    user: { id: "one", name: "One", email: "one@example.test" },
    household: [],
    preferences: { ...structuredClone(defaultPreferences), startPage: "assistant" },
    bots,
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
    ),
    connection: { connected: true },
    csrfToken: "csrf-one",
  }) as unknown as Bootstrap;

let currentBots: Bot[];

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  resetStrictClientApi({ api, write });
  FakeEventSource.reset();
  vi.stubGlobal("EventSource", FakeEventSource);
  stubMatchMedia(reducedMotionOnly);
  for (const [name, open] of [
    ["showModal", true],
    ["close", false],
  ] as const) {
    Object.defineProperty(HTMLDialogElement.prototype, name, {
      configurable: true,
      value(this: HTMLDialogElement) {
        this.open = open;
      },
    });
  }
  history.replaceState(null, "", "/?bot=shared");
  currentBots = [makeBot("shared", "Shared"), makeBot("other", "Other")];
  vi.mocked(api).mockImplementation((path: string, init?: RequestInit) => {
    if (path === "/bootstrap?roster=lean")
      return Promise.resolve(makeBootstrap(currentBots)) as never;
    if (path === "/groups")
      return Promise.resolve({ supported: false, canSend: false, rooms: [] }) as never;
    if (path === "/saved") return Promise.resolve([]) as never;
    if (path === "/bots/shared") return Promise.resolve(makeBot("shared", "Shared")) as never;
    if (path === "/bots/shared/draft" || path === "/bots/other/draft")
      return Promise.resolve({ text: "", attachments: [] }) as never;
    if (
      path.startsWith("/bots/shared/conversation?") ||
      path.startsWith("/bots/other/conversation?")
    )
      return Promise.resolve({
        botId: path.includes("/shared/") ? "shared" : "other",
        messages: [],
        files: [],
        activity: { state: "idle" },
      }) as never;
    return unconfiguredClientApi(init?.method ?? "GET", path);
  });
});

async function openSettingsAndConfirmDelete(container: HTMLDivElement) {
  await act(async () =>
    container.querySelector<HTMLButtonElement>("button.chat-identity")!.click(),
  );
  await act(async () => {
    await vi.dynamicImportSettled();
  });
  await click("Settings", container);
  await act(async () => {
    await vi.dynamicImportSettled();
  });
  await click("Delete assistant", container);
  await click("Yes, delete", container);
}

describe("assistant removal notice after delete attempt", () => {
  it("explains a later removal when the person's own DELETE failed", async () => {
    vi.mocked(write).mockImplementation((path: string, _body?: unknown, method = "POST") => {
      if (path === "/bots/shared" && method === "DELETE")
        return Promise.reject(new ApiError("Delete failed", 500)) as never;
      return unconfiguredClientApi(method, path);
    });
    const mount = mountRoot();
    await mount.render(createElement(App));
    await advance(20);

    const stream = [...FakeEventSource.streams].find((s) => s.url.startsWith("/api/events"))!;
    await act(async () => stream.connect());

    await openSettingsAndConfirmDelete(mount.container);
    expect(mount.container.textContent).toContain("Delete failed");

    // Later, another member removes the assistant from the roster.
    currentBots = [makeBot("other", "Other")];
    await act(async () => stream.emit("roster", "roster"));
    await advance(20);

    expect(mount.container.textContent).toContain("That assistant is no longer available to you.");
  });

  it("stays quiet when the person's own DELETE succeeded and the roster drops the assistant", async () => {
    vi.mocked(write).mockImplementation((path: string, _body?: unknown, method = "POST") => {
      if (path === "/bots/shared" && method === "DELETE") return Promise.resolve({}) as never;
      return unconfiguredClientApi(method, path);
    });
    const mount = mountRoot();
    await mount.render(createElement(App));
    await advance(20);

    const stream = [...FakeEventSource.streams].find((s) => s.url.startsWith("/api/events"))!;
    await act(async () => stream.connect());

    await openSettingsAndConfirmDelete(mount.container);
    currentBots = [makeBot("other", "Other")];
    await act(async () => stream.emit("roster", "roster"));
    await advance(20);

    expect(mount.container.textContent).not.toContain(
      "That assistant is no longer available to you.",
    );
  });
});
