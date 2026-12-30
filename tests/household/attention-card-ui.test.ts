// @vitest-environment jsdom
import { act, createElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AttentionCard } from "../../src/app/AttentionCard";
import { request } from "../../src/client-api";
import type { AttentionRequest } from "../../src/shared/types";
import { mountRoot } from "../ui-harness";

vi.mock("../../src/client-api", async (original) => ({
  ...(await original<typeof import("../../src/client-api")>()),
  request: vi.fn(),
}));

beforeEach(() => {
  vi.clearAllMocks();
});

describe("AttentionCard concurrency and unmount guards", () => {
  const clarify: AttentionRequest = {
    id: "att-1",
    kind: "clarify",
    title: "Pick a time",
    detail: "Choose when to run.",
    questions: [{ id: "q1", prompt: "When?" }],
  };

  it("says each question once, keeping detail that adds something", async () => {
    const ui = mountRoot();
    const show = (detail: string) =>
      ui.render(
        createElement(AttentionCard, {
          request: {
            ...clarify,
            detail,
            questions: [
              { id: "q1", prompt: "Which beds?" },
              { id: "q2", prompt: "Order now or later?" },
            ],
          },
          botId: "ranch",
          report: vi.fn(),
        }),
      );
    const times = (text: string) => ui.container.textContent.split(text).length - 1;
    // What the harness drivers send: the questions joined.
    await show("Which beds?\nOrder now or later?");
    expect([times("Which beds?"), times("Order now or later?")]).toEqual([1, 1]);
    await show("The seed catalog closes Friday.\nWhich beds?");
    expect(ui.container.textContent).toContain("The seed catalog closes Friday.");
  });

  it("issues only one POST on double submit in one tick and ignores late resolution after unmount", async () => {
    let resolvePost!: () => void;
    vi.mocked(request).mockImplementation((route) => {
      if (route === "POST /bots/:id/requests/:approvalId") {
        return new Promise((resolve) => {
          resolvePost = () => resolve({});
        }) as never;
      }
      throw new Error(`Unexpected request: ${String(route)}`);
    });

    const onDone = vi.fn();
    const report = vi.fn();
    const ui = mountRoot();
    await ui.render(
      createElement(AttentionCard, {
        request: clarify,
        botId: "ranch",
        report,
        onDone,
      }),
    );

    const textarea = ui.container.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        textarea,
        "Tomorrow morning",
      );
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });

    const form = ui.container.querySelector("form")!;
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    const posts = vi
      .mocked(request)
      .mock.calls.filter(([route]) => route === "POST /bots/:id/requests/:approvalId");
    expect(posts).toHaveLength(1);

    await act(async () => {
      ui.root.unmount();
    });
    await act(async () => {
      resolvePost();
    });
    expect(onDone).not.toHaveBeenCalled();
  });
});
