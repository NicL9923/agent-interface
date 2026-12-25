// @vitest-environment jsdom
import { act, createElement, type ReactNode } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { api, clearResponseCache } from "../src/client-api";
import { DiscoveryPanel } from "../src/components/DiscoveryPanel";
import { OutputsPanel } from "../src/components/OutputsPanel";
import type { Bootstrap } from "../src/shared/types";
import { advance, click, mountRoot, typeInto } from "./ui-harness";

const bootstrap = {
  user: { id: "one" },
  household: [],
  bots: [{ id: "sage", name: "Sage" }],
  capabilities: {},
  connection: { connected: true },
} as unknown as Bootstrap;
const lost = "Can't reach the app. We'll reconnect automatically.";
const answers: Record<string, unknown> = {
  "/api/bootstrap": {},
  "/api/deliverables": { items: [] },
  "/api/saved": [],
  "/api/automations": { routines: [], usage: [], unavailableBots: [], days: 30 },
  "/api/search": {
    hits: [{ botId: "sage", botName: "Sage", sessionId: "s", title: "Gates", snippet: "Gate" }],
    unavailableBots: [],
  },
};
let network: "up" | "down" | "proxy only";
let reads: string[];
beforeEach(() => {
  vi.useFakeTimers();
  clearResponseCache();
  network = "down";
  reads = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const path = url.split("?")[0];
      reads.push(path);
      if (network === "down") throw new TypeError("Failed to fetch");
      if (network === "proxy only") return new Response("", { status: 502 });
      if (!(path in answers))
        return Response.json({ error: `No answer for ${path}` }, { status: 404 });
      return Response.json(answers[path]);
    }),
  );
});
const text = () => document.body.textContent ?? "";
async function mount(node: ReactNode) {
  await mountRoot().render(node);
  await advance(0);
}
/** The app answers again, as the page's own connection check finds first. */
async function comeBack() {
  network = "up";
  reads = [];
  await act(async () => {
    await api("/bootstrap");
  });
  await advance(0);
}

it("loads Outputs by itself once the app answers again", async () => {
  await mount(createElement(OutputsPanel, { bootstrap, onOpenMessage: () => {} }));
  expect(text()).toContain(lost);
  await comeBack();
  expect(text()).not.toContain(lost);
  expect(text()).toContain("No saved interactive views");
});

it("loads a page a restarting app's proxy refused", async () => {
  network = "proxy only";
  await mount(createElement(OutputsPanel, { bootstrap, onOpenMessage: () => {} }));
  expect(text()).toContain("Request failed (502)");
  await comeBack();
  expect(text()).not.toContain("Request failed");
});

it.each(["Saved items", "Automations"])(
  "loads Find's %s once the app answers again",
  async (tab) => {
    await mount(createElement(DiscoveryPanel, { bootstrap, onRoutine: () => {} }));
    await click(tab);
    await advance(0);
    expect(text()).toContain(lost);
    await comeBack();
    expect(text()).not.toContain(lost);
    expect(reads).toContain(tab === "Saved items" ? "/api/saved" : "/api/automations");
  },
);

it("repeats a search the connection cut off, and not one that was cleared", async () => {
  await mount(createElement(DiscoveryPanel, { bootstrap, onRoutine: () => {} }));
  const input = document.querySelector("input")!;
  await typeInto(input, "gate");
  await advance(1_000);
  expect(text()).toContain(lost);
  await comeBack();
  expect(text()).toContain("Gates");

  network = "down";
  await typeInto(input, "fence");
  await advance(1_000);
  expect(text()).toContain(lost);
  await typeInto(input, "");
  await advance(1_000);
  await comeBack();
  expect(reads).not.toContain("/api/search");
});

it("does not repeat a read the app itself refused", async () => {
  network = "up";
  const { "/api/deliverables": items } = answers;
  delete answers["/api/deliverables"];
  await mount(createElement(OutputsPanel, { bootstrap, onOpenMessage: () => {} }));
  answers["/api/deliverables"] = items;
  expect(text()).toContain("No answer for /api/deliverables");
  network = "down";
  await expect(api("/bootstrap")).rejects.toThrow(lost);
  await comeBack();
  expect(reads).not.toContain("/api/deliverables");
});
