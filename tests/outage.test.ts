// @vitest-environment jsdom
import { act, createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OUTAGE_GRACE_MS, OUTAGE_LASTING_MS, useOutage, type Outage } from "../src/app/outage";
import { mountRoot, type Mount } from "./ui-harness";

let seen: Outage[];
function Probe({ down, definite, scope }: { down: boolean; definite?: boolean; scope?: string }) {
  seen.push(useOutage(down, definite, scope));
  return null;
}
let mount: Mount;
beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse("2026-11-19T12:00:00Z") });
  seen = [];
  mount = mountRoot();
});
afterEach(() => {
  vi.useRealTimers();
});
const advance = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
const set = (down: boolean, definite = false, scope?: string) =>
  mount.render(createElement(Probe, { down, definite, scope }));
const now = () => seen.at(-1)!;
const everShown = () => seen.some((outage) => outage.shown);

describe("an outage", () => {
  it("shows after the grace period, not a millisecond sooner, and clears when it ends", async () => {
    await set(false);
    await set(true);
    await advance(OUTAGE_GRACE_MS - 1);
    expect(everShown()).toBe(false);
    await advance(1);
    expect(now()).toMatchObject({ shown: true, lasting: false });
    await set(false);
    expect(now()).toMatchObject({ shown: false, lasting: false });
  });

  it("never shows a loss that ends inside the grace period, and times the next one from its own start", async () => {
    await set(true);
    await advance(OUTAGE_GRACE_MS - 1);
    await set(false);
    await advance(OUTAGE_GRACE_MS * 2);
    expect(everShown()).toBe(false);
    await set(true);
    await advance(OUTAGE_GRACE_MS - 1);
    expect(everShown()).toBe(false);
    await advance(1);
    expect(now().shown).toBe(true);
  });

  it("counts as lasting 10 seconds after it began, not a millisecond sooner", async () => {
    await set(true);
    await advance(OUTAGE_LASTING_MS - 1);
    expect(now()).toMatchObject({ shown: true, lasting: false });
    await advance(1);
    expect(now()).toMatchObject({ shown: true, lasting: true });
  });

  it("shows a definite loss at once and as lasting, whether it starts or becomes definite", async () => {
    await set(true, true);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((outage) => outage.shown && outage.lasting)).toBe(true);
    await set(false);
    seen = [];
    await set(true);
    await advance(OUTAGE_GRACE_MS - 1);
    expect(everShown()).toBe(false);
    await set(true, true);
    expect(now()).toMatchObject({ shown: true, lasting: true });
  });

  it("starts over for another scope: its own loss waits its own grace period", async () => {
    await set(true, false, "a");
    await advance(OUTAGE_GRACE_MS);
    expect(now().shown).toBe(true);
    seen = [];
    await set(false, false, "b");
    await set(true, false, "b");
    await advance(OUTAGE_GRACE_MS - 1);
    expect(everShown()).toBe(false);
    await advance(1);
    expect(now().shown).toBe(true);
  });

  describe("counting recoveries", () => {
    it("counts a loss that was on screen and came back", async () => {
      await set(true);
      await advance(OUTAGE_GRACE_MS);
      expect(now().recoveries).toBe(0);
      await set(false);
      expect(now()).toMatchObject({ recoveries: 1, shown: false });
    });

    it("does not count a loss that ended before it showed", async () => {
      await set(true);
      await advance(OUTAGE_GRACE_MS - 1);
      await set(false);
      await advance(OUTAGE_GRACE_MS);
      expect(now().recoveries).toBe(0);
    });

    it("does not count a loss left behind with its scope", async () => {
      await set(true, false, "a");
      await advance(OUTAGE_GRACE_MS);
      await set(false, false, "b");
      expect(now().recoveries).toBe(0);
    });
  });
});
