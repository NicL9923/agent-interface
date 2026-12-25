// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api, write } from "../src/client-api";
import { LearningPanel, SkillReader } from "../src/components/automation/SkillsLearning";
import type { MemoryOverview } from "../src/shared/memory";

vi.mock("../src/client-api", async (original) =>
  (await import("./helpers/request-mock")).withRequest(
    await (async (original) => ({
      ...(await original<typeof import("../src/client-api")>()),
      api: vi.fn(),
      write: vi.fn(),
    }))(original),
  ),
);

let root: Root;
let container: HTMLDivElement;

const initialOverview = (): MemoryOverview => ({
  settings: {
    autoApply: false,
    sharePersonalMemory: false,
    memoryCharBudget: 4000,
    skillCountBudget: 20,
    lastPrunedAt: null,
  },
  entries: [
    {
      id: "mem-1",
      kind: "memory",
      key: "gate-latch",
      content: "North gate sticks after rain.",
      sourceTaskId: null,
      status: "active",
      version: 1,
      createdAt: "2026-11-10T12:00:00Z",
      updatedAt: "2026-11-10T12:00:00Z",
    },
  ],
  skills: [
    {
      id: "sk-1",
      slug: "ranch-plan",
      title: "Ranch Plan",
      description: "Seasonal planning",
      bodyMarkdown: "# Ranch Plan\n\nCheck fences weekly.",
      status: "active",
      version: 1,
      createdAt: "2026-11-10T12:00:00Z",
      updatedAt: "2026-11-10T12:00:00Z",
    },
  ],
  pending: [
    {
      id: "rev-1",
      target: "skill",
      itemId: "sk-1",
      name: "ranch-plan",
      version: 2,
      action: "update",
      status: "pending",
      previous: { status: "active", text: "Check fences weekly." },
      next: { status: "active", text: "Check water before feed." },
      reason: "Improve feed check",
      sourceTaskId: null,
      actor: "learning",
      createdAt: "2026-11-10T12:00:00Z",
      decidedAt: null,
      decidedBy: null,
      undoes: null,
      undoneBy: null,
    },
  ],
});

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.mocked(api).mockReset();
  vi.mocked(write).mockReset();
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
  vi.unstubAllGlobals();
});

const button = (name: string) =>
  Array.from(container.querySelectorAll("button")).find(
    (item) => item.textContent?.trim() === name,
  )!;

async function click(name: string) {
  expect(button(name)).toBeDefined();
  await act(async () => button(name).click());
}

it("loads learning overview, reviews a pending proposal diff, and approves it", async () => {
  vi.mocked(api).mockResolvedValue(initialOverview());
  vi.mocked(write).mockResolvedValue({ ok: true });

  await act(async () => root.render(createElement(LearningPanel, { botId: "ranch" })));

  expect(api).toHaveBeenCalledWith("/bots/ranch/learning", expect.anything());
  expect(container.textContent).toContain("Improve feed check");
  expect(button("Preview change").getAttribute("aria-expanded")).toBe("false");

  await click("Preview change");
  expect(button("Hide change").getAttribute("aria-expanded")).toBe("true");
  expect(container.textContent).toContain("+ Check water before feed.");

  await click("Approve");
  expect(write).toHaveBeenCalledWith("/bots/ranch/learning/proposals/rev-1/approve", {});
});

it("updates auto-apply learning settings via PUT /bots/:id/learning/settings", async () => {
  vi.mocked(api).mockResolvedValue(initialOverview());
  vi.mocked(write).mockResolvedValue({ autoApply: true, sharePersonalMemory: false });

  await act(async () => root.render(createElement(LearningPanel, { botId: "ranch" })));

  const checkbox = container.querySelector<HTMLInputElement>(".automation-check input")!;
  expect(checkbox.checked).toBe(false);
  await act(async () => checkbox.click());

  expect(write).toHaveBeenCalledWith(
    "/bots/ranch/learning/settings",
    { autoApply: true, sharePersonalMemory: false },
    "PUT",
  );
  expect(checkbox.checked).toBe(true);
});

it("lets SkillReader open and close a learned skill's markdown body", async () => {
  vi.mocked(api).mockResolvedValue(initialOverview());

  await act(async () =>
    root.render(
      createElement(SkillReader, {
        botId: "ranch",
        children: (extras, messages) =>
          createElement(
            "div",
            null,
            messages,
            createElement(
              "article",
              null,
              createElement("strong", null, "ranch-plan"),
              extras({ id: "ranch-plan" }),
            ),
          ),
      }),
    ),
  );

  await click("Read skill");
  expect(container.textContent).toContain("# Ranch Plan");
  expect(container.textContent).toContain("Check fences weekly.");
});

it("shows revision history error once without getting stuck loading and retries via Try again", async () => {
  let historyCalls = 0;
  vi.mocked(api).mockImplementation(async (path: string) => {
    if (path === "/bots/ranch/learning") return initialOverview() as never;
    if (path === "/bots/ranch/learning/revisions") {
      historyCalls++;
      if (historyCalls === 1) throw new Error("History service unavailable");
      return {
        revisions: [
          {
            id: "rev-old",
            target: "memory",
            name: "Water check",
            action: "add",
            status: "applied",
            reason: "Noted in chat",
            createdAt: "2026-06-01T12:00:00Z",
          },
        ],
      } as never;
    }
    throw new Error(`Unexpected GET ${path}`);
  });

  await act(async () => root.render(createElement(LearningPanel, { botId: "ranch" })));

  const details = container.querySelector<HTMLDetailsElement>(".automation-history")!;
  await act(async () => {
    details.open = true;
    details.dispatchEvent(new Event("toggle"));
  });

  expect(historyCalls).toBe(1);
  expect(container.textContent).toContain("History service unavailable");
  expect(container.textContent).not.toContain("Loading revision history");

  await click("Try again");
  expect(historyCalls).toBe(2);
  expect(container.textContent).toContain("Water check");
  expect(container.textContent).not.toContain("History service unavailable");
});
