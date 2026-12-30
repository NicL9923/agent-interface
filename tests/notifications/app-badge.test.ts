// @vitest-environment jsdom
import { act, createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppBadge } from "../../src/app/badge";
import { quietConsoleErrors } from "../act-guard";
import { mountRoot } from "../ui-harness";

type Badging = { setAppBadge: ReturnType<typeof vi.fn>; clearAppBadge: ReturnType<typeof vi.fn> };

let badging: Badging;

function Probe({ count }: { count: number }) {
  useAppBadge(count);
  return null;
}

beforeEach(() => {
  badging = { setAppBadge: vi.fn(async () => {}), clearAppBadge: vi.fn(async () => {}) };
  Object.defineProperties(navigator, {
    setAppBadge: { configurable: true, value: badging.setAppBadge },
    clearAppBadge: { configurable: true, value: badging.clearAppBadge },
  });
});

afterEach(() => {
  Reflect.deleteProperty(navigator, "setAppBadge");
  Reflect.deleteProperty(navigator, "clearAppBadge");
});

describe("useAppBadge", () => {
  it("sets the app badge for positive counts and clears it at zero", async () => {
    const mount = mountRoot();
    await mount.render(createElement(Probe, { count: 3 }));
    expect(badging.setAppBadge).toHaveBeenCalledWith(3);
    expect(badging.clearAppBadge).not.toHaveBeenCalled();

    await mount.render(createElement(Probe, { count: 0 }));
    expect(badging.clearAppBadge).toHaveBeenCalledTimes(1);
  });

  it("clears the badge on unmount when a count was shown", async () => {
    const mount = mountRoot();
    await mount.render(createElement(Probe, { count: 2 }));
    expect(badging.setAppBadge).toHaveBeenCalledWith(2);

    await act(async () => mount.root.unmount());
    expect(badging.clearAppBadge).toHaveBeenCalledTimes(1);
  });

  it("stays quiet when the browser lacks the Badging API", async () => {
    Reflect.deleteProperty(navigator, "setAppBadge");
    Reflect.deleteProperty(navigator, "clearAppBadge");
    const errorSpy = quietConsoleErrors();
    try {
      const mount = mountRoot();
      await mount.render(createElement(Probe, { count: 4 }));
      expect(document.title).toBe("(4) WildBots");
      await act(async () => mount.root.unmount());
      expect(document.title).toBe("WildBots");
      expect("setAppBadge" in navigator).toBe(false);
      expect("clearAppBadge" in navigator).toBe(false);
      expect(badging.setAppBadge).not.toHaveBeenCalled();
      expect(badging.clearAppBadge).not.toHaveBeenCalled();
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });
});
