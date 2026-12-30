// @vitest-environment jsdom
import { act, createElement } from "react";
import { describe, expect, it, vi } from "vitest";
import { InlineUi } from "../../src/components/InlineUi";
import { mountRoot, stubMatchMedia } from "../ui-harness";

const runView = (container: HTMLElement) =>
  act(async () =>
    [...container.querySelectorAll("button")]
      .find((button) => button.textContent === "Run view")!
      .click(),
  );

describe("InlineUi", () => {
  it("runs nothing until the person taps Run view, and asks again for another document", async () => {
    stubMatchMedia();
    const { container, render } = mountRoot();
    const first = { version: 1 as const, title: "First", html: "<p>First</p>" };
    await render(createElement(InlineUi, { document: first }));
    expect(container.querySelector("iframe")).toBeNull();
    expect(container.textContent).not.toContain("Loading interactive view");
    expect(container.querySelector('[aria-label="Expand First"]')).toBeNull();
    // The source can be read before deciding.
    expect(container.querySelector("pre")!.textContent).toBe(first.html);

    await runView(container);
    expect(container.querySelector("iframe")!.title).toBe("First");
    const region = container.querySelector('[role="group"]');
    expect(region!.getAttribute("aria-label")).toBe("First");
    expect(document.activeElement).toBe(region);

    // The Outputs preview shows the next item in the same place.
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[aria-label="Expand First"]')!.click(),
    );
    expect(container.querySelectorAll("iframe")).toHaveLength(2);
    await render(
      createElement(InlineUi, {
        document: { version: 1, title: "Second", html: "<p>Second</p>" },
      }),
    );
    expect(container.querySelector("iframe")).toBeNull();
    // Running it starts it in place, not in the first view's expanded dialog.
    await runView(container);
    expect(container.querySelectorAll("iframe")).toHaveLength(1);
  });

  it("mounts a fresh iframe when the document changes, delivers the new HTML, and reuses the frame on equal re-renders", async () => {
    stubMatchMedia();
    const { container, render } = mountRoot();

    const docA = { version: 1 as const, title: "View A", html: "<p>First</p>" };
    const docB = { version: 1 as const, title: "View B", html: "<p>Second</p>" };

    await render(createElement(InlineUi, { document: docA }));
    await runView(container);
    const frameA = container.querySelector("iframe")!;
    expect(frameA.getAttribute("title")).toBe("View A");

    const postA = vi.fn();
    Object.defineProperty(frameA, "contentWindow", {
      configurable: true,
      value: { postMessage: postA },
    });
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { type: "wildbots-ready" },
          source: frameA.contentWindow,
        }),
      );
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { type: "wildbots-loaded" },
          source: frameA.contentWindow,
        }),
      );
    });
    expect(postA).toHaveBeenCalledWith({ type: "wildbots-init", html: docA.html }, "*");

    // Re-rendering with an equal document keeps the exact same iframe element.
    await render(createElement(InlineUi, { document: { ...docA } }));
    expect(container.querySelector("iframe")).toBe(frameA);

    // Switching to a different document mounts a new iframe so it requests and receives B's HTML.
    await render(createElement(InlineUi, { document: docB }));
    await runView(container);
    const frameB = container.querySelector("iframe")!;
    expect(frameB).not.toBe(frameA);
    expect(frameB.getAttribute("title")).toBe("View B");

    const postB = vi.fn();
    Object.defineProperty(frameB, "contentWindow", {
      configurable: true,
      value: { postMessage: postB },
    });
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { type: "wildbots-ready" },
          source: frameB.contentWindow,
        }),
      );
    });
    expect(postB).toHaveBeenCalledWith({ type: "wildbots-init", html: docB.html }, "*");
  });
});
