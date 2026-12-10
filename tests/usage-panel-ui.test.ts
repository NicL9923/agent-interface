// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "../src/client-api";
import { USAGE_FOLLOW_LIMIT, USAGE_FOLLOW_MS, UsagePanel } from "../src/components/UsagePanel";
import type { AccountUsageOverview, UsageAccount } from "../src/shared/account-usage";
import { botFixture } from "./helpers/runtime-fixtures";

vi.mock("../src/client-api", async (original) =>
  (await import("./helpers/request-mock")).withRequest({
    ...(await original<typeof import("../src/client-api")>()),
    api: vi.fn(),
    write: vi.fn(),
  }),
);

const NOW = Date.parse("2026-11-08T12:00:00Z");
let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ now: NOW });
  vi.mocked(api).mockReset();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
    configurable: true,
    value: function (this: HTMLDialogElement) {
      this.open = true;
    },
  });
  Object.defineProperty(HTMLDialogElement.prototype, "close", {
    configurable: true,
    value: function (this: HTMLDialogElement) {
      this.open = false;
    },
  });
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const account = (usedPercent: number, fetchedAt: string): UsageAccount => ({
  key: "codex",
  provider: "openai-codex",
  plan: "Pro",
  title: "Household ChatGPT",
  fetchedAt,
  windows: [{ label: "Weekly", usedPercent, resetsAt: null, detail: null, scope: "account" }],
  details: [],
  unavailableReason: null,
  bankedResets: 0,
  botIds: ["ranch"],
  fallbackOnly: false,
});
const kept = (usedPercent: number): AccountUsageOverview => ({
  accounts: [account(usedPercent, "2026-11-08T10:00:00Z")],
  unavailableBots: [],
  refreshing: true,
});
const fresh = (usedPercent: number): AccountUsageOverview => ({
  accounts: [account(usedPercent, "2026-11-08T12:00:00Z")],
  unavailableBots: [],
});

/** Answers each Usage read with a new copy of the next overview, the last one again once they run out. */
function answers(...overviews: AccountUsageOverview[]) {
  vi.mocked(api).mockImplementation(async <T>(path: string) => {
    expect(path).toBe("/usage/accounts");
    return structuredClone(overviews.length > 1 ? overviews.shift() : overviews[0]) as T;
  });
}
const reads = () => vi.mocked(api).mock.calls.filter(([path]) => path === "/usage/accounts");
const meter = () => container.ownerDocument.querySelector('[role="meter"]')!;
const status = () => container.ownerDocument.querySelector('[role="status"]')!.textContent;
async function open() {
  await act(async () =>
    root.render(
      createElement(UsagePanel, { bots: [botFixture({ id: "ranch" })], onClose: () => {} }),
    ),
  );
}
const wait = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));

it("shows the server's kept numbers at once and quietly reads the new ones the server is fetching", async () => {
  answers(kept(40), fresh(70));
  await open();
  expect(meter().getAttribute("aria-valuenow")).toBe("40");
  expect(status()).toContain("Checking for newer numbers");
  expect(status()).not.toContain("Reading your accounts");
  // Refresh stays available; nothing about the quiet read blocks it.
  const refresh = [...container.ownerDocument.querySelectorAll("button")].find(
    (button) => button.textContent?.trim() === "Refresh",
  )!;
  expect(refresh.disabled).toBe(false);

  await wait(USAGE_FOLLOW_MS - 1);
  expect(reads()).toHaveLength(1);
  await wait(1);
  expect(reads()).toHaveLength(2);
  // The follow-up is an ordinary read: it never asks the providers to answer now.
  expect(reads()[1][0]).toBe("/usage/accounts");
  expect(meter().getAttribute("aria-valuenow")).toBe("70");
  expect(status()).not.toContain("Checking for newer numbers");

  for (let step = 0; step < 3; step++) await wait(USAGE_FOLLOW_MS);
  expect(reads()).toHaveLength(2);
});

it("settles for what it has after a few follow-up reads of a server that keeps fetching", async () => {
  answers(kept(40));
  await open();
  // React sets each next timer once the answer before it renders, so time passes one read at a time.
  for (let step = 0; step < USAGE_FOLLOW_LIMIT + 3; step++) await wait(USAGE_FOLLOW_MS);
  expect(reads()).toHaveLength(1 + USAGE_FOLLOW_LIMIT);
  expect(meter().getAttribute("aria-valuenow")).toBe("40");
});

it("reads once when the server's answer is current", async () => {
  answers(fresh(55));
  await open();
  expect(meter().getAttribute("aria-valuenow")).toBe("55");
  expect(status()).not.toContain("Checking");
  for (let step = 0; step < 3; step++) await wait(USAGE_FOLLOW_MS);
  expect(reads()).toHaveLength(1);
});

it("keeps the kept numbers on screen when a follow-up read fails", async () => {
  let calls = 0;
  vi.mocked(api).mockImplementation(async <T>() => {
    if (calls++ === 0) return kept(40) as T;
    throw new Error("WildBots is not reachable.");
  });
  await open();
  await wait(USAGE_FOLLOW_MS);
  expect(reads()).toHaveLength(2);
  expect(meter().getAttribute("aria-valuenow")).toBe("40");
  expect(container.ownerDocument.body.textContent).not.toContain("WildBots is not reachable.");
});
