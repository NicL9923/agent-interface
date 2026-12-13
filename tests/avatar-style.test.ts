import { describe, expect, it } from "vitest";
import {
  applyVibePose,
  avatarPose,
  boopScale,
  restingPose,
  vibeTempo,
} from "../src/components/avatar-motion";
import { avatarPresets, randomAvatar } from "../src/components/avatar-presets";
import {
  contrastRatio,
  defaultWispInk,
  deriveAccentColor,
  deriveHighlightColor,
  deriveShadowColor,
  effectiveEyewear,
  effectiveHeadwear,
  hexFromOklch,
  legacyAccessoryFor,
  oklchFromHex,
  relativeLuminance,
  vibeConfig,
} from "../src/components/avatar-style";
import { avatar as avatarSchema } from "../src/server/schemas";
import {
  avatarVibes,
  type Avatar,
  type AvatarEyewear,
  type AvatarHeadwear,
} from "../src/shared/types";

const HEX6 = /^#[0-9A-F]{6}$/;

function seededRng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

describe("avatar-style color derivations", () => {
  const palette = [
    "#D97757",
    "#1084FE",
    "#00BCA6",
    "#FF6700",
    "#FF263C",
    "#FF309B",
    "#9159FE",
    "#FF9800",
    "#97683D",
    "#292929",
    "#FAF8F2",
    "#FFE45C",
  ];

  it("round-trips OKLCH conversions closely and rejects malformed hex inputs", () => {
    expect(oklchFromHex("not-hex")).toBeNull();
    expect(oklchFromHex("#12345")).toBeNull();
    expect(relativeLuminance("bad")).toBeNull();
    expect(contrastRatio("#FFFFFF", "bad")).toBeNull();

    for (const hex of palette) {
      const oklch = oklchFromHex(hex);
      expect(oklch).not.toBeNull();
      const roundTripped = hexFromOklch(oklch!.l, oklch!.c, oklch!.h);
      expect(roundTripped).toMatch(HEX6);
      const back = oklchFromHex(roundTripped)!;
      expect(Math.abs(back.l - oklch!.l)).toBeLessThan(0.01);
    }
  });

  it("derives valid, perceptually distinct accent, highlight, and shadow colors", () => {
    for (const hex of palette) {
      const base = oklchFromHex(hex)!;
      const accent = deriveAccentColor(hex);
      const highlight = deriveHighlightColor(hex);
      const shadow = deriveShadowColor(hex);

      expect(accent).toMatch(HEX6);
      expect(highlight).toMatch(HEX6);
      expect(shadow).toMatch(HEX6);
      expect(accent).not.toBe(hex.toUpperCase());

      const hi = oklchFromHex(highlight)!;
      const sh = oklchFromHex(shadow)!;
      expect(hi.l).toBeGreaterThanOrEqual(base.l - 0.01);
      expect(sh.l).toBeLessThanOrEqual(base.l + 0.01);
      expect(hi.l).toBeGreaterThan(sh.l + 0.15);
    }

    // Invalid hex values pass through untouched instead of producing NaN or throwing.
    expect(deriveAccentColor("invalid")).toBe("invalid");
    expect(deriveHighlightColor("#1234")).toBe("#1234");
    expect(deriveShadowColor("")).toBe("");
  });

  it("picks high-contrast wisp ink across dark, mid, and light colors on light and dark surfaces", () => {
    // Light surface: warm ivory on dark bodies, Anthropic charcoal on light/mid bodies.
    expect(defaultWispInk("#292929")).toBe("#FAF9F5");
    expect(defaultWispInk("#000000")).toBe("#FAF9F5");
    expect(defaultWispInk("#4C1D95")).toBe("#FAF9F5");
    expect(defaultWispInk("#9159FE")).toBe("#141413");
    expect(defaultWispInk("#D97757")).toBe("#141413");
    expect(defaultWispInk("#FFE45C")).toBe("#141413");
    expect(defaultWispInk("#FFFFFF")).toBe("#141413");
    expect(defaultWispInk("not-a-color")).toBe("#141413");

    for (const hex of [...palette, "#000000", "#FFFFFF", "#4C1D95", "#7F7F7F"]) {
      const ink = defaultWispInk(hex);
      expect(ink === "#141413" || ink === "#FAF9F5").toBe(true);
      expect(contrastRatio(hex, ink)!).toBeGreaterThanOrEqual(4.2);
    }

    // Dark surface: prefers warm ivory for overhanging tails unless the pebble is very pale (lum > 0.58).
    expect(defaultWispInk("#D97757", true)).toBe("#FAF9F5");
    expect(defaultWispInk("#1084FE", true)).toBe("#FAF9F5");
    expect(defaultWispInk("#292929", true)).toBe("#FAF9F5");
    expect(defaultWispInk("#FFE45C", true)).toBe("#141413");
    expect(defaultWispInk("#FAF8F2", true)).toBe("#141413");
    expect(defaultWispInk("#FFFFFF", true)).toBe("#141413");
    expect(defaultWispInk("not-a-color", true)).toBe("#FAF9F5");
  });
});

describe("layered accessory compatibility", () => {
  it("falls back to legacy accessory when headwear/eyewear are unset, and respects explicit none", () => {
    expect(effectiveHeadwear({ accessory: "hat" })).toBe("hat");
    expect(effectiveHeadwear({ accessory: "glasses" })).toBe("none");
    expect(effectiveHeadwear({ accessory: "hat", headwear: "crown" })).toBe("crown");
    expect(effectiveHeadwear({ accessory: "hat", headwear: "none" })).toBe("none");

    expect(effectiveEyewear({ accessory: "glasses" })).toBe("glasses");
    expect(effectiveEyewear({ accessory: "hat" })).toBe("none");
    expect(effectiveEyewear({ accessory: "glasses", eyewear: "shades" })).toBe("shades");
    expect(effectiveEyewear({ accessory: "glasses", eyewear: "none" })).toBe("none");
  });

  it.each<[AvatarHeadwear | undefined, AvatarEyewear | undefined, string]>([
    ["hat", "glasses", "hat"],
    ["hat", "none", "hat"],
    ["crown", "glasses", "glasses"],
    ["none", "glasses", "glasses"],
    ["beanie", "shades", "none"],
    [undefined, undefined, "none"],
  ])("maps headwear=%s eyewear=%s to legacy accessory=%s", (headwear, eyewear, expected) => {
    expect(legacyAccessoryFor(headwear, eyewear)).toBe(expected);
  });
});

describe("vibe configuration and motion helpers", () => {
  it("returns expected tempo, amplitude, and still flags for every vibe", () => {
    expect(vibeConfig("calm")).toEqual({ tempoScale: 0.72, amplitude: 0.65, still: false });
    expect(vibeConfig("lively")).toEqual({ tempoScale: 1, amplitude: 1, still: false });
    expect(vibeConfig(undefined)).toEqual({ tempoScale: 1, amplitude: 1, still: false });
    expect(vibeConfig("energetic")).toEqual({ tempoScale: 1.28, amplitude: 1.28, still: false });
    expect(vibeConfig("still")).toEqual({ tempoScale: 0, amplitude: 0, still: true });
    expect(avatarVibes.every((v) => typeof vibeConfig(v).tempoScale === "number")).toBe(true);
  });

  it("modulates poses and tempos with vibe without altering tumble pitch", () => {
    expect(vibeTempo(1.1, "calm")).toBeCloseTo(0.792, 6);
    expect(vibeTempo(1.1, "lively")).toBeCloseTo(1.1, 6);
    expect(vibeTempo(1.1, "energetic")).toBeCloseTo(1.408, 6);
    expect(vibeTempo(1.1, "still")).toBe(0);

    const activePose = { ...avatarPose("working", 1.2, false), pitch: Math.PI };
    expect(applyVibePose(activePose, "still")).toEqual(restingPose);
    expect(applyVibePose(activePose, "lively")).toBe(activePose);
    expect(applyVibePose(activePose, undefined)).toBe(activePose);

    const calm = applyVibePose(activePose, "calm");
    const energetic = applyVibePose(activePose, "energetic");
    expect(Math.abs(calm.yaw)).toBeLessThan(Math.abs(activePose.yaw));
    expect(Math.abs(energetic.yaw)).toBeGreaterThan(Math.abs(activePose.yaw));
    expect(calm.pitch).toBe(Math.PI);
    expect(energetic.pitch).toBe(Math.PI);
  });

  it("computes bounded spring pop for boopScale and stays neutral outside [0, 0.65)", () => {
    expect(boopScale(undefined)).toEqual({ scaleX: 1, scaleY: 1, lift: 0 });
    expect(boopScale(-0.1)).toEqual({ scaleX: 1, scaleY: 1, lift: 0 });
    expect(boopScale(0.65)).toEqual({ scaleX: 1, scaleY: 1, lift: 0 });
    expect(boopScale(Number.NaN)).toEqual({ scaleX: 1, scaleY: 1, lift: 0 });

    const peak = boopScale(0.08);
    expect(peak.scaleX).toBeGreaterThan(1.02);
    expect(peak.scaleY).toBeLessThan(0.98);
    expect(peak.lift).toBeLessThan(-1);
  });
});

describe("presets, randomAvatar, and Zod schema validation", () => {
  it("keeps all curated starter presets valid against the server Zod schema", () => {
    const ids = new Set(avatarPresets.map((preset) => preset.id));
    expect(ids.size).toBe(avatarPresets.length);
    expect(avatarPresets.filter((p) => p.avatar.mode === "wisp")).toHaveLength(4);
    expect(avatarPresets.filter((p) => p.avatar.mode === "geometric")).toHaveLength(4);

    for (const preset of avatarPresets) {
      const parsed = avatarSchema.safeParse(preset.avatar);
      expect(parsed.success, `preset ${preset.id}`).toBe(true);
    }
  });

  it("generates schema-valid avatars deterministically for both modes including boundary rng values", () => {
    for (const mode of ["wisp", "geometric"] as const) {
      const first = randomAvatar(mode, seededRng(1337));
      const second = randomAvatar(mode, seededRng(1337));
      expect(first).toEqual(second);

      for (const rand of [seededRng(1), seededRng(99), () => 0, () => 0.999999, () => 1]) {
        const generated = randomAvatar(mode, rand);
        const parsed = avatarSchema.safeParse(generated);
        expect(parsed.success, `${mode} generated invalid avatar`).toBe(true);
        if (generated.mode === "geometric") {
          expect(generated.accessory).toBe(
            legacyAccessoryFor(generated.headwear, generated.eyewear),
          );
        }
      }
    }
  });

  it("accepts valid wisp and enriched geometric avatars through the server schema", () => {
    const validAvatars: Avatar[] = [
      { mode: "wisp", variant: "loop", color: "#D97757" },
      {
        mode: "wisp",
        variant: "spirit",
        color: "#34A87C",
        inkColor: "#FAF8F2",
        strokeStyle: "tapered",
        coreStyle: "soft",
        seed: 0,
        eyes: "spark",
        vibe: "energetic",
      },
      { mode: "wisp", variant: "thread", color: "#5B6CFF", seed: 999, eyes: "none", vibe: "still" },
      {
        mode: "geometric",
        shape: "pebble",
        color: "#00BCA6",
        eyes: "cyclops",
        accessory: "glasses",
        finish: "duotone",
        accentColor: "#38D6C4",
        pattern: "blush",
        mouth: "mustache",
        eyeColor: "#FFF9EE",
        headwear: "headphones",
        eyewear: "star-glasses",
        flair: "halo-ring",
        vibe: "calm",
      },
    ];
    for (const sample of validAvatars) {
      expect(avatarSchema.parse(sample)).toEqual(sample);
    }
  });

  it.each<[string, unknown, string]>([
    ["negative wisp seed", { mode: "wisp", variant: "loop", color: "#D97757", seed: -1 }, "seed"],
    ["wisp seed over 999", { mode: "wisp", variant: "loop", color: "#D97757", seed: 1000 }, "seed"],
    [
      "non-integer wisp seed",
      { mode: "wisp", variant: "loop", color: "#D97757", seed: 12.5 },
      "seed",
    ],
    ["bad wisp hex color", { mode: "wisp", variant: "loop", color: "#FFF" }, "color"],
    [
      "bad wisp inkColor",
      { mode: "wisp", variant: "loop", color: "#D97757", inkColor: "charcoal" },
      "inkColor",
    ],
    ["unknown wisp variant", { mode: "wisp", variant: "spiral", color: "#D97757" }, "variant"],
    [
      "unknown wisp strokeStyle",
      { mode: "wisp", variant: "loop", color: "#D97757", strokeStyle: "neon" },
      "strokeStyle",
    ],
    [
      "unknown wisp coreStyle",
      { mode: "wisp", variant: "loop", color: "#D97757", coreStyle: "hollow" },
      "coreStyle",
    ],
    [
      "unknown wisp eyes",
      { mode: "wisp", variant: "loop", color: "#D97757", eyes: "visor" },
      "eyes",
    ],
    [
      "unknown geometric finish",
      {
        mode: "geometric",
        shape: "blob",
        color: "#1084FE",
        eyes: "oval",
        accessory: "none",
        finish: "chrome",
      },
      "finish",
    ],
    [
      "unknown geometric pattern",
      {
        mode: "geometric",
        shape: "blob",
        color: "#1084FE",
        eyes: "oval",
        accessory: "none",
        pattern: "plaid",
      },
      "pattern",
    ],
    [
      "unknown geometric headwear",
      {
        mode: "geometric",
        shape: "blob",
        color: "#1084FE",
        eyes: "oval",
        accessory: "none",
        headwear: "helmet",
      },
      "headwear",
    ],
    [
      "unknown geometric eyewear",
      {
        mode: "geometric",
        shape: "blob",
        color: "#1084FE",
        eyes: "oval",
        accessory: "none",
        eyewear: "goggles",
      },
      "eyewear",
    ],
    [
      "bad geometric accentColor",
      {
        mode: "geometric",
        shape: "blob",
        color: "#1084FE",
        eyes: "oval",
        accessory: "none",
        accentColor: "#12345",
      },
      "accentColor",
    ],
    [
      "bad geometric eyeColor",
      {
        mode: "geometric",
        shape: "blob",
        color: "#1084FE",
        eyes: "oval",
        accessory: "none",
        eyeColor: "rgb(0,0,0)",
      },
      "eyeColor",
    ],
    ["unknown vibe", { mode: "wisp", variant: "orbit", color: "#1084FE", vibe: "chaotic" }, "vibe"],
    ["null payload", null, ""],
  ])("rejects invalid avatar payload: %s", (_label, payload, expectedField) => {
    const result = avatarSchema.safeParse(payload);
    expect(result.success).toBe(false);
    if (!result.success && expectedField) {
      expect(result.error.issues.some((issue) => issue.path.includes(expectedField))).toBe(true);
    }
  });
});
