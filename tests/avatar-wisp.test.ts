import { describe, expect, it } from "vitest";
import {
  flairStrokes,
  pointsToSvgPath,
  sketchEchoPoints,
  taperedRibbonPolygon,
  wispFrame,
  wispHash,
  type WispFrame,
  type WispPoint,
} from "../src/components/avatar-wisp";
import {
  activityStates,
  avatarFlairs,
  wispStrokeStyles,
  wispVariants,
  type WispVariant,
} from "../src/shared/types";

function assertFiniteBoundedFrame(frame: WispFrame, label: string) {
  expect(Number.isFinite(frame.core.cx), label).toBe(true);
  expect(Number.isFinite(frame.core.cy), label).toBe(true);
  expect(frame.core.rx, label).toBeGreaterThan(0);
  expect(frame.core.ry, label).toBeGreaterThan(0);
  expect(frame.core.opacity, label).toBeGreaterThanOrEqual(0);
  expect(frame.core.opacity, label).toBeLessThanOrEqual(1);
  expect(Number.isFinite(frame.shakeX), label).toBe(true);

  const allStrokes = [...frame.backStrokes, ...frame.frontStrokes];
  expect(allStrokes.length, `${label} strokes`).toBeGreaterThan(0);
  for (const stroke of allStrokes) {
    expect(stroke.points.length, `${label} points`).toBeGreaterThanOrEqual(2);
    expect(stroke.width, `${label} width`).toBeGreaterThan(0);
    expect(stroke.opacity, `${label} opacity`).toBeGreaterThanOrEqual(0);
    expect(stroke.opacity, `${label} opacity`).toBeLessThanOrEqual(1);
    for (const [x, y] of stroke.points) {
      expect(Number.isFinite(x) && Number.isFinite(y), `${label} finite point`).toBe(true);
      expect(x, `${label} x`).toBeGreaterThanOrEqual(-8);
      expect(x, `${label} x`).toBeLessThanOrEqual(108);
      expect(y, `${label} y`).toBeGreaterThanOrEqual(-8);
      expect(y, `${label} y`).toBeLessThanOrEqual(108);
    }
  }
  for (const spark of frame.sparks) {
    expect(Number.isFinite(spark.x) && Number.isFinite(spark.y), `${label} spark`).toBe(true);
    expect(spark.r, `${label} spark r`).toBeGreaterThan(0);
    expect(spark.opacity, `${label} spark opacity`).toBeGreaterThanOrEqual(0);
    expect(spark.opacity, `${label} spark opacity`).toBeLessThanOrEqual(1);
  }
}

describe("avatar-wisp vector engine", () => {
  it("produces deterministic, bounded, finite frames for every variant and activity state", () => {
    for (const variant of wispVariants) {
      for (const state of activityStates) {
        const frame = wispFrame({ variant, seed: 42, state, t: 1.35, still: false });
        assertFiniteBoundedFrame(frame, `${variant}:${state}`);
      }
    }
  });

  it("is deterministic for a given seed and varies geometry across different seeds", () => {
    expect(wispHash(12, 3)).toBe(wispHash(12, 3));
    expect(wispHash(12, 3)).toBeGreaterThanOrEqual(0);
    expect(wispHash(12, 3)).toBeLessThan(1);

    for (const variant of wispVariants) {
      const a = wispFrame({ variant, seed: 12, state: "idle", t: 0, still: true });
      const b = wispFrame({ variant, seed: 12, state: "idle", t: 0, still: true });
      const c = wispFrame({ variant, seed: 77, state: "idle", t: 0, still: true });
      expect(a).toEqual(b);
      expect(a).not.toEqual(c);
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
    expect(smooth.frontStrokes.every((s) => !s.taper)).toBe(true);
    expect(tapered.frontStrokes.every((s) => s.taper === true)).toBe(true);
    expect(sketch.frontStrokes.length).toBe(smooth.frontStrokes.length * 2);
    expect(sketch.backStrokes.length).toBe(smooth.backStrokes.length * 2);
    expect(dotted.frontStrokes.every((s) => s.dashed === true && s.dash !== undefined)).toBe(true);
  });

  it("handles state behaviors: failed shake, done bloom, thinking retrace, blocked pulse, frozen states", () => {
    // Disconnected and interrupted never animate across time.
    for (const frozen of ["disconnected", "interrupted"] as const) {
      const f0 = wispFrame({ variant: "orbit", seed: 5, state: frozen, t: 0, still: false });
      const f5 = wispFrame({ variant: "orbit", seed: 5, state: frozen, t: 5.2, still: false });
      expect(f0).toEqual(f5);
      expect(f0.shakeX).toBe(0);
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

    // Failed shakes briefly (< 0.5s) then settles to 0.
    const shakeFrames = [0.05, 0.12, 0.25, 0.35].map(
      (t) => wispFrame({ variant: "loop", seed: 12, state: "failed", t, still: false }).shakeX,
    );
    expect(Math.max(...shakeFrames.map(Math.abs))).toBeGreaterThan(1);
    expect(
      wispFrame({ variant: "loop", seed: 12, state: "failed", t: 0.55, still: false }).shakeX,
    ).toBe(0);

    // Done blooms larger than idle, smiles, and emits celebratory star sparks.
    const idle = wispFrame({ variant: "loop", seed: 12, state: "idle", t: 0.2, still: false });
    const done = wispFrame({ variant: "loop", seed: 12, state: "done", t: 0.2, still: false });
    expect(done.core.rx).toBeGreaterThan(idle.core.rx);
    expect(done.eyeOffset.happy).toBe(1);
    expect(done.sparks.length).toBeGreaterThan(idle.sparks.length);

    // Thinking retraces curves over time so the point window shifts.
    const thinkA = wispFrame({
      variant: "scribble",
      seed: 9,
      state: "thinking",
      t: 0.1,
      still: false,
    });
    const thinkB = wispFrame({
      variant: "scribble",
      seed: 9,
      state: "thinking",
      t: 1.4,
      still: false,
    });
    expect(thinkA.frontStrokes).not.toEqual(thinkB.frontStrokes);
  });

  it("adds an elastic pop and radial spark burst during tap-to-boop", () => {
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
    expect(booped.sparks.length).toBe(plain.sparks.length + 4);

    // Reduced motion / still ignores boop motion.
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

  it("gives loop, orbit, ribbon, scribble, spirit, and thread distinct compositions", () => {
    const signatures = new Set<string>();
    for (const variant of wispVariants as readonly WispVariant[]) {
      const f = wispFrame({ variant, seed: 42, state: "idle", t: 0, still: true });
      expect(f.backStrokes.length + f.frontStrokes.length).toBeGreaterThanOrEqual(2);
      signatures.add(
        `${f.core.rx.toFixed(1)}:${f.backStrokes.length}:${f.frontStrokes.length}:${f.sparks.length}`,
      );
    }
    expect(signatures.size).toBeGreaterThanOrEqual(5);
  });

  it("generates a closed tapered ribbon polygon that pinches to tips and peaks at center", () => {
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
    // Midpoint (index 2 on left, index 7 on right) reaches full width 8.
    const midWidth = Math.hypot(poly[2][0] - poly[7][0], poly[2][1] - poly[7][1]);
    expect(midWidth).toBeCloseTo(8, 5);

    expect(taperedRibbonPolygon([[10, 10]], 6)).toEqual([]);
    expect(taperedRibbonPolygon(spine, 0)).toEqual([]);
  });

  it("formats SVG paths and builds endpoint-anchored sketch echo lines", () => {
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

    const line: WispPoint[] = [
      [10, 50],
      [30, 50],
      [50, 50],
      [70, 50],
      [90, 50],
    ];
    const echo = sketchEchoPoints(line, 42);
    expect(echo).toHaveLength(line.length);
    // Endpoints stay anchored so hand-drawn passes meet cleanly.
    expect(echo[0][0]).toBeCloseTo(10, 6);
    expect(echo[0][1]).toBeCloseTo(50, 6);
    expect(echo[4][0]).toBeCloseTo(90, 6);
    expect(echo[4][1]).toBeCloseTo(50, 6);
    // Interior vertices wobble away from the spine.
    expect(Math.abs(echo[2][1] - 50)).toBeGreaterThan(0.05);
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
