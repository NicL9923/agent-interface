import type { Accessory, Avatar, AvatarEyewear, AvatarHeadwear, AvatarVibe } from "../shared/types";

// Pure, DOM-free style and color derivation engine for both geometric and wisp avatars.
// Designed for 1-to-1 parity with Swift; src/app/bot-tint.ts fills bubbles with this OKLCH math.

export type GeometricAvatar = Extract<Avatar, { mode: "geometric" }>;
export type WispAvatar = Extract<Avatar, { mode: "wisp" }>;

const HEX_PATTERN = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;
const WISP_DARK_INK = "#141413";
const WISP_LIGHT_INK = "#FAF9F5";

/** Whether a color is `#RGB` or `#RRGGBB`. */
export const isHexColor = (color: string) => HEX_PATTERN.test(color);

function parseHex(color: string): [number, number, number] | null {
  if (!isHexColor(color)) return null;
  let digits = color.slice(1);
  if (digits.length === 3) digits = digits.replace(/./g, "$&$&");
  const value = Number.parseInt(digits, 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

const linear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const encoded = (c: number) => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);
const clamp01 = (v: number) => Math.min(Math.max(v, 0), 1);

/** Björn Ottosson's OKLab from sRGB channels in 0...1. */
function oklabFromSrgb(red: number, green: number, blue: number) {
  const r = linear(red);
  const g = linear(green);
  const b = linear(blue);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return {
    l: 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    a: 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    b: 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  };
}

/** Linear sRGB channels from OKLab; values outside 0...1 fall outside sRGB gamut. */
function linearRgbFromOklab(lightness: number, a: number, b: number): [number, number, number] {
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
}

const inGamut = (lightness: number, a: number, b: number) =>
  linearRgbFromOklab(lightness, a, b).every((c) => c >= -1e-6 && c <= 1 + 1e-6);

/** The largest chroma at most `chroma` that fits inside sRGB at this lightness and hue. */
function largestChromaInGamut(lightness: number, hue: number, chroma: number): number {
  if (chroma <= 0) return 0;
  if (inGamut(lightness, chroma * Math.cos(hue), chroma * Math.sin(hue))) return chroma;
  let low = 0;
  let high = chroma;
  for (let step = 0; step < 40; step++) {
    const middle = (low + high) / 2;
    if (inGamut(lightness, middle * Math.cos(hue), middle * Math.sin(hue))) low = middle;
    else high = middle;
  }
  return low;
}

export interface OklchColor {
  l: number;
  c: number;
  h: number;
}

/** Converts a `#RRGGBB` (or `#RGB`) hex string to OKLCH (hue in radians). */
export function oklchFromHex(hex: string): OklchColor | null {
  const rgb = parseHex(hex);
  if (!rgb) return null;
  const lab = oklabFromSrgb(rgb[0] / 255, rgb[1] / 255, rgb[2] / 255);
  return {
    l: lab.l,
    c: Math.sqrt(lab.a * lab.a + lab.b * lab.b),
    h: Math.atan2(lab.b, lab.a),
  };
}

/** Converts OKLCH (hue in radians) to uppercase `#RRGGBB`, fitting chroma cleanly into sRGB. */
export function hexFromOklch(l: number, c: number, h: number): string {
  const lightness = clamp01(l);
  const fitted = largestChromaInGamut(lightness, h, Math.max(0, c));
  const bytes = linearRgbFromOklab(lightness, fitted * Math.cos(h), fitted * Math.sin(h)).map(
    (channel) => Math.round(encoded(clamp01(channel)) * 255),
  );
  return `#${bytes.map((byte) => byte.toString(16).padStart(2, "0").toUpperCase()).join("")}`;
}

/** WCAG 2.x relative luminance in [0, 1], or null for an invalid hex color. */
export function relativeLuminance(hex: string): number | null {
  const rgb = parseHex(hex);
  if (!rgb) return null;
  return (
    0.2126 * linear(rgb[0] / 255) + 0.7152 * linear(rgb[1] / 255) + 0.0722 * linear(rgb[2] / 255)
  );
}

/** WCAG contrast ratio between two hex colors, or null if either is invalid. */
export function contrastRatio(aHex: string, bHex: string): number | null {
  const a = relativeLuminance(aHex);
  const b = relativeLuminance(bHex);
  if (a === null || b === null) return null;
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

const DEG_TO_RAD = Math.PI / 180;

/**
 * Harmonious secondary color shifted in OKLCH hue and lightness for duotone gradients
 * and clipped body patterns. Returns invalid inputs unchanged.
 */
export function deriveAccentColor(hex: string): string {
  const oklch = oklchFromHex(hex);
  if (!oklch) return hex;
  const shiftL = oklch.l < 0.55 ? 0.12 : -0.12;
  const nextL = Math.min(0.88, Math.max(0.22, oklch.l + shiftL));
  if (oklch.c < 0.03) {
    return hexFromOklch(nextL, Math.max(oklch.c, 0.015), 0.6);
  }
  const nextH = oklch.h + 34 * DEG_TO_RAD;
  const nextC = Math.min(Math.max(oklch.c * 1.05, 0.06), 0.24);
  return hexFromOklch(nextL, nextC, nextH);
}

/** Brighter OKLCH tint for soft-3d specular highlight. Returns invalid inputs unchanged. */
export function deriveHighlightColor(hex: string): string {
  const oklch = oklchFromHex(hex);
  if (!oklch) return hex;
  const nextL = Math.min(0.97, oklch.l + Math.max(0.12, (1 - oklch.l) * 0.36));
  const nextC = oklch.c * 0.72;
  return hexFromOklch(nextL, nextC, oklch.h);
}

/** Deeper OKLCH shade for soft-3d rim shadows and ink outlines. Returns invalid inputs unchanged. */
export function deriveShadowColor(hex: string): string {
  const oklch = oklchFromHex(hex);
  if (!oklch) return hex;
  const nextL = Math.max(0.14, oklch.l - Math.max(0.14, oklch.l * 0.32));
  const nextC = oklch.c * 0.88;
  const nextH = oklch.c < 0.02 ? oklch.h : oklch.h - 8 * DEG_TO_RAD;
  return hexFromOklch(nextL, nextC, nextH);
}

/**
 * High-contrast crisp ink for wisp strokes: Anthropic charcoal `#141413` vs warm ivory `#FAF9F5`.
 * On light surfaces, chooses the higher WCAG contrast against the pebble color.
 * On dark surfaces, prefers warm ivory `#FAF9F5` so overhanging tails stay crisp unless the pebble
 * itself is very pale (`luminance > 0.58`), in which case charcoal `#141413` is kept.
 */
export function defaultWispInk(hex: string, darkSurface = false): string {
  const lum = relativeLuminance(hex);
  if (lum === null) return darkSurface ? WISP_LIGHT_INK : WISP_DARK_INK;
  if (darkSurface) {
    return lum > 0.58 ? WISP_DARK_INK : WISP_LIGHT_INK;
  }
  const darkLum = relativeLuminance(WISP_DARK_INK)!;
  const lightLum = relativeLuminance(WISP_LIGHT_INK)!;
  const darkScore = (Math.max(lum, darkLum) + 0.05) / (Math.min(lum, darkLum) + 0.05);
  const lightScore = (Math.max(lum, lightLum) + 0.05) / (Math.min(lum, lightLum) + 0.05);
  return darkScore >= lightScore ? WISP_DARK_INK : WISP_LIGHT_INK;
}

/** Effective headwear, honoring legacy `accessory: "hat"` when `headwear` is absent. */
export function effectiveHeadwear(
  avatar: Pick<GeometricAvatar, "accessory" | "headwear">,
): AvatarHeadwear {
  return avatar.headwear ?? (avatar.accessory === "hat" ? "hat" : "none");
}

/** Effective eyewear, honoring legacy `accessory: "glasses"` when `eyewear` is absent. */
export function effectiveEyewear(
  avatar: Pick<GeometricAvatar, "accessory" | "eyewear">,
): AvatarEyewear {
  return avatar.eyewear ?? (avatar.accessory === "glasses" ? "glasses" : "none");
}

/** Maps layered headwear/eyewear back to the legacy `accessory` field for older clients. */
export function legacyAccessoryFor(headwear?: AvatarHeadwear, eyewear?: AvatarEyewear): Accessory {
  if (headwear === "hat") return "hat";
  if (eyewear === "glasses") return "glasses";
  return "none";
}

export interface VibeConfig {
  tempoScale: number;
  amplitude: number;
  still: boolean;
}

/** Motion personality parameters for both geometric rigs and wisp animations. */
export function vibeConfig(vibe?: AvatarVibe): VibeConfig {
  switch (vibe) {
    case "calm":
      return { tempoScale: 0.72, amplitude: 0.65, still: false };
    case "energetic":
      return { tempoScale: 1.28, amplitude: 1.28, still: false };
    case "still":
      return { tempoScale: 0, amplitude: 0, still: true };
    case "lively":
    case undefined:
      return { tempoScale: 1, amplitude: 1, still: false };
  }
}
