import { describe, expect, it } from "vitest";
import {
  cubicPathToSvgPath,
  flairStrokes,
  pointsToSvgPath,
  sampleCubicPath,
  sketchEchoPoints,
  taperedRibbonPolygon,
  wispFrame,
  wispHash,
  type WispCubicPath,
  type WispFrame,
  type WispPoint,
} from "../../src/components/avatar-wisp";
import {
  activityStates,
  avatarFlairs,
  wispStrokeStyles,
  wispVariants,
  type WispVariant,
} from "../../src/shared/types";

function assertFiniteBoundedCubic(path: WispCubicPath, label: string, min = 0, max = 100) {
  expect(path.segments.length, `${label} segments`).toBeGreaterThan(0);
  const sampled = sampleCubicPath(path, 6);
  for (const [x, y] of sampled) {
    expect(Number.isFinite(x) && Number.isFinite(y), `${label} finite cubic sample`).toBe(true);
    expect(x, `${label} x`).toBeGreaterThanOrEqual(min);
    expect(x, `${label} x`).toBeLessThanOrEqual(max);
    expect(y, `${label} y`).toBeGreaterThanOrEqual(min);
    expect(y, `${label} y`).toBeLessThanOrEqual(max);
  }
}

function assertFiniteBoundedFrame(frame: WispFrame, label: string) {
  expect(Number.isFinite(frame.core.cx), label).toBe(true);
  expect(Number.isFinite(frame.core.cy), label).toBe(true);
  expect(frame.core.rx, label).toBeGreaterThan(0);
  expect(frame.core.ry, label).toBeGreaterThan(0);
  expect(frame.core.opacity, label).toBeGreaterThanOrEqual(0);
  expect(frame.core.opacity, label).toBeLessThanOrEqual(1);
  expect(frame.core.contour.closed, `${label} pebble closed`).toBe(true);
  expect(frame.core.contour.segments, `${label} pebble segments`).toHaveLength(5);
  assertFiniteBoundedCubic(frame.core.contour, `${label} pebble`, 0, 100);
  expect(Number.isFinite(frame.shakeX), label).toBe(true);

  // Clean Claude Duet mark: single bold stroke cleanly on top of the pebble, no back strokes or sparks.
  expect(frame.backStrokes, `${label} backStrokes`).toEqual([]);
  expect(frame.sparks, `${label} sparks`).toEqual([]);
  expect(frame.frontStrokes.length, `${label} frontStrokes`).toBeGreaterThan(0);

  for (const stroke of frame.frontStrokes) {
    expect(stroke.points.length, `${label} points`).toBeGreaterThanOrEqual(2);
    expect(stroke.cubic, `${label} cubic`).toBeDefined();
    expect(stroke.width, `${label} width`).toBeGreaterThan(0);
    expect(stroke.opacity, `${label} opacity`).toBeGreaterThanOrEqual(0);
    expect(stroke.opacity, `${label} opacity`).toBeLessThanOrEqual(1);
    for (const [x, y] of stroke.points) {
      expect(Number.isFinite(x) && Number.isFinite(y), `${label} finite point`).toBe(true);
      expect(x, `${label} x`).toBeGreaterThanOrEqual(0);
      expect(x, `${label} x`).toBeLessThanOrEqual(100);
      expect(y, `${label} y`).toBeGreaterThanOrEqual(0);
      expect(y, `${label} y`).toBeLessThanOrEqual(100);
    }
  }
}

describe("avatar-wisp vector engine", () => {
  it("produces deterministic, 0..100 bounded, finite frames for every variant and activity state", () => {
    for (const variant of wispVariants) {
      for (const state of activityStates) {
        const frame = wispFrame({ variant, seed: 42, state, t: 1.35, still: false });
        assertFiniteBoundedFrame(frame, `${variant}:${state}`);
      }
    }
  });

  it("is deterministic for a given seed and varies pebble and spine geometry across seeds", () => {
    expect(wispHash(12, 3)).toBe(wispHash(12, 3));
    expect(wispHash(12, 3)).toBeGreaterThanOrEqual(0);
    expect(wispHash(12, 3)).toBeLessThan(1);

    for (const variant of wispVariants) {
      const a = wispFrame({ variant, seed: 12, state: "idle", t: 0, still: true });
      const b = wispFrame({ variant, seed: 12, state: "idle", t: 0, still: true });
      const c = wispFrame({ variant, seed: 77, state: "idle", t: 0, still: true });
      expect(a).toEqual(b);
      expect(a.core.contour).not.toEqual(c.core.contour);
      expect(a.frontStrokes[0]!.cubic).not.toEqual(c.frontStrokes[0]!.cubic);
    }
  });

  it("respects strokeStyle across smooth, tapered, sketch, and dotted", () => {
    const smooth = wispFrame({
      variant: "loop",
      seed: 12,
      state: "idle",
      t: 0.8,
      still: false,
      strokeStyle: "smooth",
    });
    const tapered = wispFrame({
      variant: "loop",
      seed: 12,
      state: "idle",
      t: 0.8,
      still: false,
      strokeStyle: "tapered",
    });
    const sketch = wispFrame({
      variant: "loop",
      seed: 12,
      state: "idle",
      t: 0.8,
      still: false,
      strokeStyle: "sketch",
    });
    const dotted = wispFrame({
      variant: "loop",
      seed: 12,
      state: "idle",
      t: 0.8,
      still: false,
      strokeStyle: "dotted",
    });

    expect(wispStrokeStyles).toEqual(["smooth", "tapered", "sketch", "dotted"]);
    expect(smooth.frontStrokes).toHaveLength(1);
    expect(smooth.frontStrokes[0]!.width).toBe(5);
    expect(smooth.frontStrokes[0]!.taper).toBe(false);
    expect(smooth.frontStrokes[0]!.cubic).toBeDefined();

    expect(tapered.frontStrokes).toHaveLength(1);
    expect(tapered.frontStrokes[0]!.taper).toBe(true);

    expect(sketch.frontStrokes).toHaveLength(2);
    expect(sketch.frontStrokes[1]!.cubic).toBeDefined();
    expect(sketch.frontStrokes[1]!.width).toBeCloseTo(5 * 0.48, 6);
    expect(sketch.frontStrokes[1]!.opacity).toBeCloseTo(smooth.frontStrokes[0]!.opacity * 0.42, 6);
    // Sketch echo keeps both endpoints anchored to the primary cubic.
    expect(sketch.frontStrokes[1]!.cubic!.start).toEqual(sketch.frontStrokes[0]!.cubic!.start);
    expect(sketch.frontStrokes[1]!.cubic!.segments.at(-1)!.to).toEqual(
      sketch.frontStrokes[0]!.cubic!.segments.at(-1)!.to,
    );

    expect(dotted.frontStrokes).toHaveLength(1);
    expect(dotted.frontStrokes[0]!.dashed).toBe(true);
    expect(dotted.frontStrokes[0]!.dash).toEqual([0.1, 8.8]);
  });

  it("rolls smooth 28-segment Hermite trochoids during working and thinking without edge pin-curls", () => {
    for (const state of ["working", "thinking"] as const) {
      for (const variant of wispVariants) {
        const a = wispFrame({ variant, seed: 12, state, t: 0.15, still: false });
        const b = wispFrame({ variant, seed: 12, state, t: 0.55, still: false });
        const cubicA = a.frontStrokes[0]!.cubic!;
        const cubicB = b.frontStrokes[0]!.cubic!;
        expect(cubicA.segments).toHaveLength(28);
        expect(cubicA).not.toEqual(cubicB);

        // Tail segments near both ends advance monotonically in x (zero pin-curls).
        const pts = a.frontStrokes[0]!.points;
        expect(pts[4]![0]).toBeGreaterThan(pts[0]![0]);
        expect(pts[pts.length - 1]![0]).toBeGreaterThan(pts[pts.length - 5]![0]);
      }
    }
  });

  it("handles all 9 activity states: frozen, failed shake, done bloom, blocked compression, waiting breath", () => {
    // Disconnected and interrupted never animate across time and hold subdued opacity.
    for (const [frozenState, expectedOpacity] of [
      ["disconnected", 0.62],
      ["interrupted", 0.8],
    ] as const) {
      const f0 = wispFrame({ variant: "orbit", seed: 5, state: frozenState, t: 0, still: false });
      const f5 = wispFrame({ variant: "orbit", seed: 5, state: frozenState, t: 5.2, still: false });
      expect(f0).toEqual(f5);
      expect(f0.shakeX).toBe(0);
      expect(f0.core.opacity).toBeCloseTo(expectedOpacity, 6);
    }

    // `still: true` and `vibe: "still"` hold completely still across time.
    const still0 = wispFrame({ variant: "ribbon", seed: 7, state: "working", t: 0, still: true });
    const still4 = wispFrame({ variant: "ribbon", seed: 7, state: "working", t: 4.1, still: true });
    expect(still0).toEqual(still4);

    const vibeStill0 = wispFrame({
      variant: "ribbon",
      seed: 7,
      state: "working",
      t: 0,
      still: false,
      vibe: "still",
    });
    const vibeStill4 = wispFrame({
      variant: "ribbon",
      seed: 7,
      state: "working",
      t: 4.1,
      still: false,
      vibe: "still",
    });
    expect(vibeStill0).toEqual(vibeStill4);

    // Failed shakes briefly (< 0.5s) then settles to 0 with subdued opacity.
    const shakeFrames = [0.05, 0.12, 0.25, 0.35].map(
      (t) => wispFrame({ variant: "loop", seed: 12, state: "failed", t, still: false }).shakeX,
    );
    expect(Math.max(...shakeFrames.map(Math.abs))).toBeGreaterThan(1);
    const failedSettled = wispFrame({
      variant: "loop",
      seed: 12,
      state: "failed",
      t: 0.55,
      still: false,
    });
    expect(failedSettled.shakeX).toBe(0);
    expect(failedSettled.core.opacity).toBeCloseTo(0.86, 6);

    // Done pops +7% larger during the first 650ms, settles cleanly after, and enables happy eyes.
    const idle = wispFrame({ variant: "loop", seed: 12, state: "idle", t: 0.25, still: false });
    const donePop = wispFrame({ variant: "loop", seed: 12, state: "done", t: 0.25, still: false });
    const doneSettled = wispFrame({
      variant: "loop",
      seed: 12,
      state: "done",
      t: 0.7,
      still: false,
    });
    expect(donePop.core.rx).toBeGreaterThan(idle.core.rx * 1.05);
    expect(doneSettled.core.rx).toBeLessThan(donePop.core.rx);
    expect(donePop.eyeOffset.happy).toBe(1);

    // Blocked compresses loop height compared to idle.
    const idleStill = wispFrame({ variant: "loop", seed: 12, state: "idle", t: 0, still: true });
    const blockedStill = wispFrame({
      variant: "loop",
      seed: 12,
      state: "blocked",
      t: 0,
      still: true,
    });
    const idleMinY = Math.min(...idleStill.frontStrokes[0]!.points.map((p) => p[1]));
    const blockedMinY = Math.min(...blockedStill.frontStrokes[0]!.points.map((p) => p[1]));
    expect(blockedMinY).toBeGreaterThan(idleMinY);

    // Waiting rises and falls smoothly over its 3.6s period.
    const waitPeak = wispFrame({
      variant: "loop",
      seed: 12,
      state: "waiting",
      t: 0.9,
      still: false,
    });
    const waitTrough = wispFrame({
      variant: "loop",
      seed: 12,
      state: "waiting",
      t: 2.7,
      still: false,
    });
    expect(waitPeak.core.cy).toBeLessThan(waitTrough.core.cy - 2);
  });

  it("clears forehead space for eyes when hasEyes is enabled in both resting and rolling states", () => {
    for (const state of ["idle", "working"] as const) {
      const noEyes = wispFrame({
        variant: "spirit",
        seed: 12,
        state,
        t: 0.35,
        still: state === "idle",
        hasEyes: false,
      });
      const withEyes = wispFrame({
        variant: "spirit",
        seed: 12,
        state,
        t: 0.35,
        still: state === "idle",
        hasEyes: true,
      });
      const eyeY = withEyes.core.cy + withEyes.eyeOffset.y;
      expect(eyeY).toBeGreaterThanOrEqual(28);
      expect(eyeY).toBeLessThanOrEqual(34);

      const minYNoEyes = Math.min(...noEyes.frontStrokes[0]!.points.map((p) => p[1]));
      const minYWithEyes = Math.min(...withEyes.frontStrokes[0]!.points.map((p) => p[1]));
      expect(minYWithEyes).toBeGreaterThan(minYNoEyes + 5);
      expect(minYWithEyes).toBeGreaterThan(eyeY + 6);
    }
  });

  it("adds elastic hop and squash-stretch during tap-to-boop and ignores boop when still", () => {
    const plain = wispFrame({ variant: "loop", seed: 12, state: "idle", t: 1, still: false });
    const booped = wispFrame({
      variant: "loop",
      seed: 12,
      state: "idle",
      t: 1,
      still: false,
      boopAge: 0.1,
    });
    expect(booped.core.cy).toBeLessThan(plain.core.cy);
    expect(booped.core.contour).not.toEqual(plain.core.contour);
    expect(booped.frontStrokes[0]!.cubic).not.toEqual(plain.frontStrokes[0]!.cubic);

    const stillPlain = wispFrame({ variant: "loop", seed: 12, state: "idle", t: 1, still: true });
    const stillBooped = wispFrame({
      variant: "loop",
      seed: 12,
      state: "idle",
      t: 1,
      still: true,
      boopAge: 0.1,
    });
    expect(stillBooped).toEqual(stillPlain);
  });

  it("gives all 6 variants distinct resting and rolling compositions", () => {
    const restingSigs = new Set<string>();
    const workingSigs = new Set<string>();
    for (const variant of wispVariants as readonly WispVariant[]) {
      const rest = wispFrame({ variant, seed: 42, state: "idle", t: 0, still: true });
      const work = wispFrame({ variant, seed: 42, state: "working", t: 0.4, still: false });
      restingSigs.add(cubicPathToSvgPath(rest.frontStrokes[0]!.cubic!));
      workingSigs.add(cubicPathToSvgPath(work.frontStrokes[0]!.cubic!));
    }
    expect(restingSigs.size).toBe(6);
    expect(workingSigs.size).toBe(6);
  });

  it("generates a tapered ribbon polygon that stays bold through the middle 76%, pinches tips, and clamps tight bends", () => {
    const spine: WispPoint[] = [
      [10, 50],
      [30, 50],
      [50, 50],
      [70, 50],
      [90, 50],
    ];
    const poly = taperedRibbonPolygon(spine, 8);
    expect(poly).toHaveLength(spine.length * 2);
    // Start and end tips collapse to zero width.
    expect(poly[0]).toEqual(poly[poly.length - 1]);
    expect(poly[spine.length - 1]).toEqual(poly[spine.length]);
    // Interior vertices beyond 12% from either tip keep full width 8.
    const quarterWidth = Math.hypot(poly[1]![0] - poly[8]![0], poly[1]![1] - poly[8]![1]);
    const midWidth = Math.hypot(poly[2]![0] - poly[7]![0], poly[2]![1] - poly[7]![1]);
    expect(quarterWidth).toBeCloseTo(8, 5);
    expect(midWidth).toBeCloseTo(8, 5);

    // Tight bend clamps inside offset so ribbon stays bounded and avoids bowties.
    const hairpin: WispPoint[] = [
      [40, 60],
      [40, 52],
      [42, 50],
      [44, 52],
      [44, 60],
    ];
    const bentPoly = taperedRibbonPolygon(hairpin, 10);
    // At the tight apex (index 2), inside offset is clamped below full half-width (5).
    const apexWidth = Math.hypot(
      bentPoly[2]![0] - bentPoly[7]![0],
      bentPoly[2]![1] - bentPoly[7]![1],
    );
    expect(apexWidth).toBeLessThan(10);

    expect(taperedRibbonPolygon([[10, 10]], 6)).toEqual([]);
    expect(taperedRibbonPolygon(spine, 0)).toEqual([]);
  });

  it("formats polyline and cubic SVG paths and builds endpoint-anchored sketch echo lines", () => {
    expect(pointsToSvgPath([])).toBe("");
    expect(pointsToSvgPath([[10, 20]])).toBe("M10.00 20.00");
    expect(
      pointsToSvgPath(
        [
          [10, 20],
          [30.126, 40],
        ],
        true,
      ),
    ).toBe("M10.00 20.00 L30.13 40.00 Z");

    expect(
      cubicPathToSvgPath({
        start: [10, 20],
        segments: [{ c1: [15, 25], c2: [25, 25], to: [30, 20] }],
        closed: true,
      }),
    ).toBe("M10.00 20.00 C15.00 25.00 25.00 25.00 30.00 20.00 Z");

    const line: WispPoint[] = [
      [10, 50],
      [30, 50],
      [50, 50],
      [70, 50],
      [90, 50],
    ];
    const echo = sketchEchoPoints(line, 42);
    expect(echo).toHaveLength(line.length);
    expect(echo[0]![0]).toBeCloseTo(10, 6);
    expect(echo[0]![1]).toBeCloseTo(50, 6);
    expect(echo[4]![0]).toBeCloseTo(90, 6);
    expect(echo[4]![1]).toBeCloseTo(50, 6);
    expect(Math.abs(echo[2]![1] - 50)).toBeGreaterThan(0.05);
    expect(Math.abs(echo[2]![1] - 50)).toBeLessThanOrEqual(0.9);
  });

  it("builds ambient flair strokes for geometric characters and keeps none empty", () => {
    expect(flairStrokes("none", 1.2, false)).toEqual({ back: [], front: [], sparks: [] });

    for (const flair of avatarFlairs.filter((f) => f !== "none")) {
      const active = flairStrokes(flair, 1.5, false);
      const still0 = flairStrokes(flair, 0, true);
      const still3 = flairStrokes(flair, 3.2, true);
      expect(still0).toEqual(still3);
      expect(active.back.length + active.front.length + active.sparks.length).toBeGreaterThan(0);
      for (const stroke of [...active.back, ...active.front]) {
        expect(stroke.points.length).toBeGreaterThanOrEqual(2);
      }
    }
  });
});
