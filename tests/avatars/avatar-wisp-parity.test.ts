import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  applyVibePose,
  avatarPose,
  boopScale,
  vibeTempo,
  type MotionPlan,
} from "../../src/components/avatar-motion";
import {
  defaultWispInk,
  deriveAccentColor,
  deriveHighlightColor,
  deriveShadowColor,
  vibeConfig,
} from "../../src/components/avatar-style";
import {
  cubicPathToSvgPath,
  flairStrokes,
  pointsToSvgPath,
  sketchEchoPoints,
  taperedRibbonPolygon,
  wispFrame,
  wispHash,
  type WispPoint,
} from "../../src/components/avatar-wisp";
import {
  activityStates,
  avatarFlairs,
  avatarVibes,
  wispStrokeStyles,
  wispVariants,
  type ActivityState,
  type AvatarVibe,
  type WispStrokeStyle,
  type WispVariant,
} from "../../src/shared/types.js";

// SwiftUI Canvas repeats avatar-wisp.ts and avatar-style.ts. These samples are its answer key,
// checked by ios/AgentInterfaceTests/AvatarWispParityTests.swift.
const file = fileURLToPath(
  new URL("../../ios/AgentInterfaceTests/Motion/avatar-wisp.json", import.meta.url),
);
const instruction =
  "If the wisp or style engine change is intended, run `UPDATE_WISP=1 pnpm exec vitest run tests/avatars/avatar-wisp-parity.test.ts`, commit the samples, and match the Swift wisp/style engines until AvatarWispParityTests passes.";

const round = (value: number) => {
  const r = Math.round(value * 1e5) / 1e5;
  return Object.is(r, -0) ? 0 : r;
};
const rounded = (value: unknown): unknown => {
  if (typeof value === "number") return round(value);
  if (Array.isArray(value)) return value.map(rounded);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => [k, rounded(v)]),
    );
  }
  return value;
};

function samples() {
  const hashes = [0, 12, 42, 999].flatMap((seed) =>
    [1, 2, 3, 6, 19].map((index) => ({ seed, index, value: round(wispHash(seed, index)) })),
  );

  const colors = [
    "#D97757",
    "#1084FE",
    "#00BCA6",
    "#FF9800",
    "#9159FE",
    "#292929",
    "#FAF8F2",
    "#FFE45C",
  ].map((hex) => ({
    hex,
    accent: deriveAccentColor(hex),
    highlight: deriveHighlightColor(hex),
    shadow: deriveShadowColor(hex),
    wispInk: defaultWispInk(hex, false),
    wispInkDark: defaultWispInk(hex, true),
  }));

  // Partway through a spin, whose full turn no vibe may scale.
  const spinning: MotionPlan = {
    phase: 0,
    tempo: 1,
    gesture: { kind: "spin", side: 1, start: 1 },
  };
  const vibes = avatarVibes.map((vibe: AvatarVibe) => ({
    vibe,
    config: vibeConfig(vibe),
    tempo: round(vibeTempo(1.08, vibe)),
    pose: rounded(applyVibePose(avatarPose("working", 1.25, false), vibe)),
    spin: rounded(applyVibePose(avatarPose("working", 1.7, false, undefined, spinning), vibe)),
  }));

  const boops = [-0.1, 0, 0.08, 0.2, 0.45, 0.65].map((age) => ({
    age,
    scale: rounded(boopScale(age)),
  }));

  const frames: object[] = [];
  const addFrame = (input: {
    variant: WispVariant;
    seed: number;
    state: ActivityState;
    t: number;
    still: boolean;
    strokeStyle?: WispStrokeStyle;
    vibe?: AvatarVibe;
    boopAge?: number;
    hasEyes?: boolean;
  }) => {
    frames.push({
      input,
      frame: rounded(wispFrame(input)),
    });
  };

  // Every variant across key states, seeds, and still vs animated.
  for (const variant of wispVariants) {
    addFrame({ variant, seed: 12, state: "idle", t: 0, still: true });
    addFrame({ variant, seed: 42, state: "idle", t: 1.3, still: false });
    addFrame({ variant, seed: 73, state: "thinking", t: 1.1, still: false });
    addFrame({ variant, seed: 73, state: "working", t: 2.4, still: false });
  }
  // Remaining states, stroke styles, vibes, and boop covered on flagship variants.
  for (const state of activityStates) {
    addFrame({ variant: "loop", seed: 12, state, t: 0.25, still: false });
  }
  for (const strokeStyle of wispStrokeStyles) {
    addFrame({ variant: "orbit", seed: 42, state: "working", t: 0.85, still: false, strokeStyle });
  }
  for (const vibe of avatarVibes) {
    addFrame({ variant: "spirit", seed: 88, state: "idle", t: 1.7, still: false, vibe });
  }
  addFrame({
    variant: "loop",
    seed: 12,
    state: "idle",
    t: 1.0,
    still: false,
    strokeStyle: "tapered",
    boopAge: 0.15,
  });
  addFrame({
    variant: "spirit",
    seed: 88,
    state: "idle",
    t: 0,
    still: true,
    hasEyes: true,
  });
  addFrame({
    variant: "loop",
    seed: 12,
    state: "working",
    t: 0.65,
    still: false,
    strokeStyle: "smooth",
    hasEyes: true,
  });

  const sampleSpine: WispPoint[] = [
    [12, 54],
    [32, 34],
    [52, 62],
    [72, 38],
    [88, 50],
  ];
  const tapered = {
    spine: sampleSpine,
    maxWidth: 5.5,
    polygon: rounded(taperedRibbonPolygon(sampleSpine, 5.5)),
    svgPath: pointsToSvgPath(taperedRibbonPolygon(sampleSpine, 5.5), true),
  };
  const tightBendSpine: WispPoint[] = [
    [40, 60],
    [40, 52],
    [42, 50],
    [44, 52],
    [44, 60],
  ];
  const taperedTight = {
    spine: tightBendSpine,
    maxWidth: 8.0,
    polygon: rounded(taperedRibbonPolygon(tightBendSpine, 8.0)),
  };
  const sampleLoop = wispFrame({ variant: "loop", seed: 12, state: "idle", t: 0, still: true });
  const cubicSvg = {
    coreContour: cubicPathToSvgPath(sampleLoop.core.contour),
    frontStroke: cubicPathToSvgPath(sampleLoop.frontStrokes[0]!.cubic!),
  };
  const sketchEcho = {
    spine: sampleSpine,
    seed: 42,
    points: rounded(sketchEchoPoints(sampleSpine, 42)),
  };

  const flairs = avatarFlairs.flatMap((flair) => [
    { flair, t: 0, still: true, result: rounded(flairStrokes(flair, 0, true)) },
    { flair, t: 1.6, still: false, result: rounded(flairStrokes(flair, 1.6, false)) },
  ]);

  return {
    hashes,
    colors,
    vibes,
    boops,
    tapered,
    taperedTight,
    cubicSvg,
    sketchEcho,
    flairs,
    frames,
  };
}

function formatParityJson(record: Record<string, unknown>) {
  return (
    "{\n" +
    Object.entries(record)
      .map(([key, value]) =>
        Array.isArray(value)
          ? `  ${JSON.stringify(key)}: [\n${value.map((item) => "    " + JSON.stringify(item)).join(",\n")}\n  ]`
          : `  ${JSON.stringify(key)}: ${JSON.stringify(value)}`,
      )
      .join(",\n") +
    "\n}\n"
  );
}

describe("native avatar wisp & style parity samples", () => {
  it("match the web wisp and style engines", () => {
    const current = samples();
    if (process.env.UPDATE_WISP) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, formatParityJson(current));
    }
    expect(existsSync(file), instruction).toBe(true);
    const saved = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    for (const [key, value] of Object.entries(current)) {
      expect(saved[key], `${key}: ${instruction}`).toEqual(JSON.parse(JSON.stringify(value)));
    }
  });
});
