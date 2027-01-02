// @vitest-environment jsdom
import { createElement, type ComponentProps } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { Sidebar } from "../../src/app/Sidebar";
import { ProviderAccountsPanel } from "../../src/components/ProviderAccountsPanel";
import { api, write } from "../../src/client-api";
import { capabilitiesFixture } from "../helpers/runtime-fixtures";
import { defaultPreferences } from "../../src/shared/types";
import type {
  ProviderMethodInfo,
  ProviderUpdatesOverview,
} from "../../src/shared/provider-accounts";
import { advance, button, click, mountRoot } from "../ui-harness";
import { unconfiguredClientApi } from "../helpers/request-mock";
vi.mock("../../src/client-api", async (original) =>
  (await import("../helpers/request-mock")).withRequest({
    ...(await original<typeof import("../../src/client-api")>()),
    api: vi.fn(),
    write: vi.fn(),
  }),
);
const installed: ProviderMethodInfo = {
  harness: "codex",
  displayName: "Codex",
  vendor: "openai",
  sources: ["cli_login"],
  cliAvailable: true,
  cliVersion: "1.5.0",
  update: { canUpdate: true, state: "idle", updateAvailable: true, latestVersion: "1.6.0" },
};
const grok: ProviderMethodInfo = {
  ...installed,
  harness: "grok",
  displayName: "Grok",
  vendor: "xai",
};
const manual: ProviderMethodInfo = {
  ...installed,
  harness: "pi",
  displayName: "Pi",
  update: { ...installed.update!, canUpdate: false },
};
const ready: ProviderMethodInfo = {
  ...installed,
  cliVersion: "1.6.0",
  update: { ...installed.update!, updateAvailable: false },
};
const methods = [installed, grok, manual];
let next: ProviderUpdatesOverview;
const path = "/provider-accounts/updates";
const home = (admin: boolean) =>
  createElement(Sidebar, {
    boot: {
      user: { id: "one", name: "One", email: "one@example.test" },
      household: [],
      connection: { connected: true },
      csrfToken: null,
      capabilities: capabilitiesFixture(),
      preferences: defaultPreferences,
      bots: [],
      canManageHousehold: admin,
    },
    botId: "",
    readThrough: {},
    view: "conversation",
    state: "idle",
    connectionLost: false,
    offline: false,
    mobile: false,
    open: true,
    update: null,
    onSelectBot: vi.fn(),
    onView: vi.fn(),
    onNewBot: vi.fn(),
    onSettings: vi.fn(),
    onUsage: vi.fn(),
    onSignOut: vi.fn(),
    onPin: vi.fn(),
    onBotSettings: vi.fn(),
    onMoveToSection: vi.fn(),
    onNewSection: vi.fn(),
  } satisfies ComponentProps<typeof Sidebar>);
beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  next = { methods };
  vi.mocked(api).mockImplementation(async (url) => {
    if (url === path) return next;
    if (url === "/provider-accounts") return { methods, accounts: [], canManageHousehold: true };
    return unconfiguredClientApi("GET", url);
  });
  vi.mocked(write).mockImplementation(async (url) => {
    if (url !== path) return unconfiguredClientApi("POST", url);
    return {
      methods,
      batch: {
        id: "first",
        items: [
          { harness: "codex", state: "running" },
          { harness: "grok", state: "queued" },
        ],
      },
    };
  });
});
it("does not query updates for members or advertise manual-only updates on home", async () => {
  const { render, container } = mountRoot();
  await render(home(false));
  expect(api).not.toHaveBeenCalled();
  next = { methods: [manual, ready, { ...grok, cliAvailable: false }] };
  await render(home(true));
  expect(api).toHaveBeenCalledWith(path, expect.anything());
  expect(container.textContent).not.toMatch(/provider updates?/i);
});
it("lets an admin review versions, track queued updates, retry after partial failure and dismiss a finished batch", async () => {
  const { render, container } = mountRoot();
  await render(home(true));
  await click("2 provider updates available");
  const dialog = container.querySelector("dialog")!;
  expect(dialog.textContent).toContain("v1.5.0");
  expect(dialog.textContent).toContain("v1.6.0");
  expect(dialog.textContent).toContain("Manual update");
  expect(write).not.toHaveBeenCalled();
  await click("Update all", dialog);
  expect(write).toHaveBeenCalledWith(path, {});
  expect(dialog.textContent).toContain("Queued");
  next = {
    methods: [ready, grok, manual],
    batch: {
      id: "first",
      items: [
        { harness: "codex", state: "succeeded" },
        { harness: "grok", state: "failed", message: "Registry unavailable." },
      ],
    },
  };
  await advance(2500);
  expect(dialog.textContent).toContain("Registry unavailable.");
  expect(dialog.textContent).toContain("Updated");
  await click("Update all", dialog);
  expect(write).toHaveBeenCalledTimes(2);
  next = {
    methods: [ready, { ...grok, update: ready.update! }, manual],
    batch: { id: "second", items: [{ harness: "grok", state: "succeeded" }] },
  };
  await advance(2500);
  expect(dialog.textContent).not.toContain("Registry unavailable.");
  await click("Done", dialog);
  expect(container.querySelector("dialog")).toBeNull();
  expect(container.textContent).not.toMatch(/provider updates?/i);
});
it("updates the account CLI versions after the progress dialog is closed", async () => {
  const { render, container } = mountRoot();
  const onChanged = vi.fn();
  await render(createElement(ProviderAccountsPanel, { onChanged }));
  await click("Update all");
  expect(write).toHaveBeenCalledWith(path, {});
  expect(button("Update to v1.6.0").disabled).toBe(true);
  await click("Close", container.querySelector("dialog")!);
  next = {
    methods: [ready, { ...grok, cliVersion: "1.6.0", update: ready.update! }],
    batch: { id: "first", items: [{ harness: "codex", state: "succeeded" }] },
  };
  await advance(2500);
  expect(onChanged).toHaveBeenCalled();
  expect(container.querySelector(".provider-cli-row")?.textContent).not.toContain("v1.5.0");
  expect(container.textContent).toContain("Up to date");
});
it("keeps the failed start visible with a retry in Model accounts", async () => {
  vi.mocked(write).mockRejectedValueOnce(new Error("Could not start updates."));
  const { render, container } = mountRoot();
  await render(createElement(ProviderAccountsPanel, {}));
  await click("Update all");
  const dialog = container.querySelector("dialog")!;
  expect(dialog.textContent).toContain("Could not start updates.");
  await click("Update all", dialog);
  expect(dialog.textContent).toContain("Queued");
});

it("keeps a failed result visible when the CLI no longer answers its probe", async () => {
  const { render, container } = mountRoot();
  await render(home(true));
  await click("2 provider updates available");
  const dialog = container.querySelector("dialog")!;
  await click("Update all", dialog);
  next = {
    methods: [ready, { ...grok, cliAvailable: false }],
    batch: {
      id: "first",
      items: [{ harness: "grok", state: "failed", message: "Grok is unavailable." }],
    },
  };
  await advance(2500);
  expect(dialog.textContent).toContain("Grok is unavailable.");
  expect(dialog.textContent).not.toContain("All automatic updates finished.");
  await click("Done", dialog);
  await click("Provider update failed");
  expect(container.querySelector("dialog")?.textContent).toContain("Grok is unavailable.");
  expect(container.querySelector("dialog")?.textContent).not.toContain("Update all");
  await click("Done");
  next = { methods: [ready] };
  await advance(15 * 60_000);
  expect(container.textContent).not.toContain("Provider update failed");
});

it("allows a slow update probe to finish before polling again", async () => {
  const { render, container } = mountRoot();
  await render(home(true));
  await click("2 provider updates available");
  const dialog = container.querySelector("dialog")!;
  await click("Update all", dialog);
  const delayed = Promise.withResolvers<ProviderUpdatesOverview>();
  vi.mocked(api).mockReturnValueOnce(delayed.promise);
  await advance(4500);
  expect(api).toHaveBeenCalledTimes(2);
  delayed.resolve({
    methods: [ready],
    batch: { id: "first", items: [{ harness: "codex", state: "succeeded" }] },
  });
  await advance(50);
  expect(dialog.textContent).toContain("Updated");
});

it("clears a stale running flag after a failed recheck without an update field", async () => {
  vi.mocked(api).mockResolvedValueOnce({
    methods: [{ ...grok, update: { ...grok.update, state: "running" } }],
    accounts: [],
    canManageHousehold: true,
  });
  next = {
    methods: [
      {
        harness: "grok",
        vendor: "xai",
        sources: ["cli_login"],
        displayName: "Grok",
        cliAvailable: false,
        cliReason: "Cannot reach Grok.",
      },
    ],
    batch: { id: "external", items: [{ harness: "grok", state: "failed" }] },
  };
  const { render, container } = mountRoot();
  await render(createElement(ProviderAccountsPanel, {}));
  expect(container.textContent).toContain("Cannot reach Grok.");
  expect(container.textContent).not.toContain("View progress");
  expect(container.textContent).not.toContain("v1.5.0");
});

it("clears old batch failures when starting again from Model accounts", async () => {
  const { render, container } = mountRoot();
  await render(createElement(ProviderAccountsPanel, {}));
  await click("Update all");
  next = {
    methods: [ready, grok],
    batch: {
      id: "first",
      items: [{ harness: "grok", state: "failed", message: "Previous failure" }],
    },
  };
  await advance(2500);
  const dialog = container.querySelector("dialog")!;
  expect(dialog.textContent).toContain("Previous failure");
  await click("Close", dialog);
  vi.mocked(write).mockRejectedValueOnce(new Error("Could not start."));
  await click("Update all");
  const fresh = container.querySelector("dialog")!;
  expect(fresh.textContent).toContain("Could not start.");
  expect(fresh.textContent).not.toContain("Previous failure");
});
