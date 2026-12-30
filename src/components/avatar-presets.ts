import {
  avatarEyes,
  avatarEyewear,
  avatarFinishes,
  avatarFlairs,
  avatarHeadwear,
  avatarMouths,
  avatarPatterns,
  avatarShapeGroups,
  wispCoreStyles,
  wispEyes,
  wispStrokeStyles,
  wispVariants,
  type AvatarEyewear,
  type AvatarHeadwear,
  type AvatarVibe,
} from "../shared/types";
import { legacyAccessoryFor, type GeometricAvatar, type WispAvatar } from "./avatar-style";

const clamp01 = (v: number) => Math.min(Math.max(v, 0), 1);

export interface AvatarPreset {
  id: string;
  name: string;
  avatar: GeometricAvatar | WispAvatar;
}

/** Curated starter avatars: 4 whimsical wisps and 4 expressive characters. */
export const avatarPresets: readonly AvatarPreset[] = [
  {
    id: "duet-loop",
    name: "Duet Loop",
    avatar: {
      mode: "wisp",
      variant: "loop",
      color: "#D97757",
      strokeStyle: "smooth",
      coreStyle: "solid",
      seed: 12,
      eyes: "none",
      vibe: "lively",
    },
  },
  {
    id: "starlight-orbit",
    name: "Starlight Orbit",
    avatar: {
      mode: "wisp",
      variant: "orbit",
      color: "#5B6CFF",
      inkColor: "#FAF9F5",
      strokeStyle: "smooth",
      coreStyle: "soft",
      seed: 42,
      eyes: "spark",
      vibe: "calm",
    },
  },
  {
    id: "paper-ribbon",
    name: "Paper Ribbon",
    avatar: {
      mode: "wisp",
      variant: "ribbon",
      color: "#E8A84C",
      strokeStyle: "sketch",
      coreStyle: "ring",
      seed: 73,
      eyes: "dots",
      vibe: "lively",
    },
  },
  {
    id: "forest-spirit",
    name: "Forest Spirit",
    avatar: {
      mode: "wisp",
      variant: "spirit",
      color: "#34A87C",
      strokeStyle: "tapered",
      coreStyle: "soft",
      seed: 88,
      eyes: "oval",
      vibe: "energetic",
    },
  },
  {
    id: "space-ranger",
    name: "Space Ranger",
    avatar: {
      mode: "geometric",
      shape: "rocket",
      color: "#1084FE",
      eyes: "visor",
      accessory: "none",
      finish: "soft-3d",
      pattern: "stripes",
      mouth: "smile",
      headwear: "antenna",
      eyewear: "none",
      flair: "sparkles",
      vibe: "energetic",
    },
  },
  {
    id: "cozy-cat",
    name: "Cozy Cat",
    avatar: {
      mode: "geometric",
      shape: "cat",
      color: "#FF9800",
      eyes: "cat",
      accessory: "none",
      finish: "duotone",
      pattern: "blush",
      mouth: "cat",
      headwear: "beanie",
      eyewear: "none",
      flair: "none",
      vibe: "calm",
    },
  },
  {
    id: "retro-bot",
    name: "Retro Bot",
    avatar: {
      mode: "geometric",
      shape: "squircle",
      color: "#9159FE",
      eyes: "pixel",
      accessory: "glasses",
      finish: "ink",
      pattern: "belly",
      mouth: "o",
      headwear: "headphones",
      eyewear: "glasses",
      flair: "loop",
      vibe: "lively",
    },
  },
  {
    id: "sunny-sprout",
    name: "Sunny Sprout",
    avatar: {
      mode: "geometric",
      shape: "pebble",
      color: "#00BCA6",
      eyes: "spark",
      accessory: "none",
      finish: "grain",
      pattern: "spots",
      mouth: "smile",
      headwear: "sprout",
      eyewear: "none",
      flair: "halo-ring",
      vibe: "lively",
    },
  },
] as const;

const randomPalette = [
  "#D97757",
  "#1084FE",
  "#00BCA6",
  "#FF6700",
  "#9159FE",
  "#FF309B",
  "#34A87C",
  "#E8A84C",
  "#5B6CFF",
  "#FF263C",
  "#4E9F7F",
  "#C86D8E",
] as const;

const activeVibes: readonly AvatarVibe[] = ["calm", "lively", "energetic"];
const nonSeasonalShapes = [
  ...avatarShapeGroups.classic,
  ...avatarShapeGroups.objects,
  ...avatarShapeGroups.creatures,
] as const;
const visibleEyes = avatarEyes.filter((eye) => eye !== "none");
const wearableHeadwear = avatarHeadwear.filter((item) => item !== "none");
const wearableEyewear = avatarEyewear.filter((item) => item !== "none");
const visibleFlairs = avatarFlairs.filter((item) => item !== "none");

function pick<T>(items: readonly T[], rand: () => number): T {
  const index = Math.min(items.length - 1, Math.floor(clamp01(rand()) * items.length));
  const item = items[index];
  if (item === undefined) throw new RangeError("Cannot pick from an empty list");
  return item;
}

/** Deterministic-when-seeded generator for the "Surprise me" picker button. */
export function randomAvatar(mode: "wisp", rand?: () => number): WispAvatar;
export function randomAvatar(mode: "geometric", rand?: () => number): GeometricAvatar;
export function randomAvatar(
  mode: "geometric" | "wisp",
  rand?: () => number,
): GeometricAvatar | WispAvatar;
export function randomAvatar(
  mode: "geometric" | "wisp",
  rand: () => number = Math.random,
): GeometricAvatar | WispAvatar {
  if (mode === "wisp") {
    const seed = Math.min(999, Math.floor(clamp01(rand()) * 1000));
    return {
      mode: "wisp",
      variant: pick(wispVariants, rand),
      color: pick(randomPalette, rand),
      strokeStyle: pick(wispStrokeStyles, rand),
      coreStyle: pick(wispCoreStyles, rand),
      seed,
      eyes: pick(wispEyes, rand),
      vibe: pick(activeVibes, rand),
    };
  }
  const headwear: AvatarHeadwear = rand() < 0.45 ? "none" : pick(wearableHeadwear, rand);
  const eyewear: AvatarEyewear = rand() < 0.6 ? "none" : pick(wearableEyewear, rand);
  const flair = rand() < 0.55 ? "none" : pick(visibleFlairs, rand);
  return {
    mode: "geometric",
    shape: pick(nonSeasonalShapes, rand),
    color: pick(randomPalette, rand),
    eyes: pick(visibleEyes, rand),
    accessory: legacyAccessoryFor(headwear, eyewear),
    finish: pick(avatarFinishes, rand),
    pattern: pick(avatarPatterns, rand),
    mouth: pick(avatarMouths, rand),
    headwear,
    eyewear,
    flair,
    vibe: pick(activeVibes, rand),
  };
}
