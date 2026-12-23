import type { CSSProperties } from "react";
import { contrastRatio, hexFromOklch, isHexColor, oklchFromHex } from "../components/avatar-style";
import type { Bot } from "../shared/types";

/** The color an assistant's chat is tinted with: its drawn avatar's color. Photos keep the app's green. */
export function botTint(bot?: Bot): string | undefined {
  const avatar = bot?.avatar;
  return avatar && avatar.mode !== "portrait" && isHexColor(avatar.color)
    ? avatar.color
    : undefined;
}

/** Props that tint a chat's surfaces; the CSS derives readable washes from the one color. */
export function tintProps(bot?: Bot): { "data-tint"?: string; style?: CSSProperties } {
  const tint = botTint(bot);
  if (!tint) return {};
  return {
    "data-tint": "",
    style: { ["--bot-tint" as string]: tint, ["--solid-fill" as string]: solidFill(tint) },
  };
}

/** The highest OKLCH lightness a solid fill may have, so white text on it keeps 4.5:1. */
const lightnessCap = 0.52;

/**
 * A person's solid bubble fill for an assistant color, as "#RRGGBB": the color with its OKLCH lightness capped,
 * its hue kept, and its chroma reduced only as far as sRGB needs. Should rounding land white text a hair under
 * 4.5:1, the lightness steps down until it reaches it. This mirrors `SolidBubble.fill` on iOS step for step, and
 * both clients' tests read the same vectors, so the two show one color.
 */
export function solidFill(color: string): string | undefined {
  const source = oklchFromHex(color);
  if (!source) return undefined;
  let lightness = Math.min(source.l, lightnessCap);
  for (;;) {
    const fill = hexFromOklch(lightness, source.c, source.h);
    if (contrastRatio(fill, "#FFFFFF")! >= 4.5 || lightness <= 0) return fill;
    lightness = Math.max(0, lightness - 0.005);
  }
}

/**
 * A group has no one assistant whose color a person's solid bubble could take, and any member's color would read as
 * that member speaking. The bubble takes the app's own green instead, the accent of the light theme, through the
 * same steps, so white text keeps 4.5:1. iOS matches it with `SolidBubble.fill("#246F59")`.
 */
export const GROUP_SOLID_FILL = solidFill("#246F59")!;
