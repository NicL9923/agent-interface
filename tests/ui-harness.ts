import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { expect, vi } from "vitest";

export type Mount = {
  container: HTMLDivElement;
  /**
   * Stays the same object for the whole test. Rendering after `unmount()` starts a fresh React
   * root in the same container, as a page reload would.
   */
  root: Root;
  render: (node: ReactNode) => Promise<void>;
};

const mounts: { container: HTMLDivElement; root: Root }[] = [];

/** Appends a container and a React root to the document. The shared teardown in setup-ui.ts unmounts them. */
export function mountRoot(): Mount {
  const container = document.createElement("div");
  document.body.append(container);
  let live: Root | undefined;
  const root: Root = {
    render: (node) => {
      (live ??= createRoot(container)).render(node);
    },
    unmount: () => {
      live?.unmount();
      live = undefined;
    },
  };
  mounts.push({ container, root });
  return { container, root, render: (node) => act(async () => root.render(node)) };
}

/** The mount that click, button and typeInto act on by default. */
function current() {
  const mount = mounts.at(-1);
  if (!mount) throw new Error("Call mountRoot() before using the UI helpers.");
  return mount.container;
}

export async function unmountAll() {
  for (const { root } of mounts) await act(async () => root.unmount());
  for (const { container } of mounts) container.remove();
  mounts.length = 0;
}

/** The button whose text, ignoring surrounding space, is exactly `text`. */
export function button(text: string, scope: ParentNode = current()) {
  const found = Array.from(scope.querySelectorAll("button")).find(
    (item) => item.textContent?.trim() === text,
  );
  expect(found, `a "${text}" button`).toBeDefined();
  return found!;
}

export function click(text: string, scope?: ParentNode) {
  const target = button(text, scope);
  return act(async () => target.click());
}

type TextField = HTMLInputElement | HTMLTextAreaElement;
/** Sets a field through the native value setter, which React's change tracking would otherwise swallow. */
export async function typeInto(field: TextField, value: string) {
  const prototype =
    field instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

/** Moves fake timers forward and lets the effects they trigger settle. */
export function advance(milliseconds: number) {
  return act(async () => {
    await vi.advanceTimersByTimeAsync(milliseconds);
  });
}

// Captured before any test installs fake timers, so waiting can always take real time.
const REAL_SET_TIMEOUT_KEY = Symbol.for("agent-interface.test.realSetTimeout");
const REAL_PERF_NOW_KEY = Symbol.for("agent-interface.test.realPerformanceNow");
const realSetTimeout =
  (Reflect.get(globalThis, REAL_SET_TIMEOUT_KEY) as typeof globalThis.setTimeout | undefined) ??
  globalThis.setTimeout;
Reflect.set(globalThis, REAL_SET_TIMEOUT_KEY, realSetTimeout);
const realPerformanceNow =
  (Reflect.get(globalThis, REAL_PERF_NOW_KEY) as (() => number) | undefined) ??
  globalThis.performance.now.bind(globalThis.performance);
Reflect.set(globalThis, REAL_PERF_NOW_KEY, realPerformanceNow);

const MAX_FAKE_ADVANCE_MS = 1000;

/**
 * Like vi.waitFor, for UI that settles through React updates. vi.waitFor polls outside act, so every
 * update that lands between polls is unwrapped. This waits inside act, which also flushes them. Under
 * fake timers it advances virtual time up to 1 s and then keeps polling in real time so lazy imports
 * can settle without firing unrelated later timers.
 */
export async function waitForUi(check: () => unknown, timeout = 10_000, interval = 10) {
  const deadline = realPerformanceNow() + timeout;
  let fakeAdvanced = 0;
  for (;;) {
    try {
      await check();
      return;
    } catch (error) {
      if (realPerformanceNow() >= deadline) throw error;
    }
    await act(async () => {
      if (vi.isFakeTimers()) {
        const step = Math.min(interval, Math.max(0, MAX_FAKE_ADVANCE_MS - fakeAdvanced));
        fakeAdvanced += step;
        await vi.advanceTimersByTimeAsync(step);
      }
      await new Promise((resolve) => realSetTimeout(resolve, interval));
    });
  }
}

/** Only reduced motion matches, which holds every Avatar still, as tests/setup-ui.ts does when a test stubs nothing. */
export const reducedMotionOnly = (query: string) => query === "(prefers-reduced-motion: reduce)";
/**
 * Replaces matchMedia; `matches` may be fixed or decided per query. By default,
 * `(prefers-reduced-motion: reduce)` stays true (matching `tests/setup-ui.ts`) so
 * avatars stay still under fake timers unless a test asks for motion with `{ allowMotion: true }`
 * or passes a query predicate.
 */
export function stubMatchMedia(
  matches: boolean | ((query: string) => boolean) = reducedMotionOnly,
  options?: { allowMotion?: boolean },
) {
  const allowMotion = options?.allowMotion ?? false;
  vi.stubGlobal(
    "matchMedia",
    vi.fn((query: string) => ({
      matches:
        typeof matches === "function"
          ? matches(query)
          : !allowMotion && reducedMotionOnly(query)
            ? true
            : matches,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  );
}
/**
 * Runs every animation frame request at once. A request made from inside a frame is dropped, so the
 * real Avatar's loop, which asks for its next frame each time, runs once and ends instead of recursing.
 */
export function stubImmediateFrames() {
  let inside = false;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    if (inside) return 0;
    inside = true;
    try {
      callback(0);
    } finally {
      inside = false;
    }
    return 0;
  });
}
/**
 * The props React last rendered onto an element. React replaces this object whenever the element's
 * component renders again, and keeps it when a memoized component above it skips rendering.
 */
export const renderedProps = (element: Element) => {
  const key = Object.keys(element).find((name) => name.startsWith("__reactProps$"));
  if (!key)
    throw new Error(
      `React keeps no props on ${element.localName}; this check needs another way to see renders`,
    );
  return (element as unknown as Record<string, unknown>)[key];
};

/** Gate an in-flight API reply until the interaction under test has finished. */
export function deferredReply<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

export function stubNativeDialogs() {
  for (const [name, open] of [
    ["showModal", true],
    ["close", false],
  ] as const) {
    Object.defineProperty(HTMLDialogElement.prototype, name, {
      configurable: true,
      value: function (this: HTMLDialogElement) {
        this.open = open;
      },
    });
  }
}
