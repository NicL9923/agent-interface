import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { avatarColors } from "../../src/components/Avatar";
import { FACE_RADIUS } from "../../src/components/avatar-motion";
import {
  seasonalColors,
  shapeGroups,
  shapeLabel,
  shapes,
} from "../../src/components/avatar-shapes";
import { legacyMascots } from "../../src/shared/avatar-legacy";
import {
  avatarAccessories,
  avatarEyes,
  avatarEyewear,
  avatarFinishes,
  avatarFlairs,
  avatarHeadwear,
  avatarMouths,
  avatarPatterns,
  avatarShapeGroups,
  avatarShapes,
  avatarVibes,
  wispCoreStyles,
  wispEyes,
  wispStrokeStyles,
  wispVariants,
  type Accessory,
  type Avatar,
  type AvatarEyewear,
  type AvatarFinish,
  type AvatarFlair,
  type AvatarHeadwear,
  type AvatarMouth,
  type AvatarPattern,
  type AvatarVibe,
  type Eyes,
  type WispCoreStyle,
  type WispEyes,
  type WispStrokeStyle,
  type WispVariant,
} from "../../src/shared/types.js";

// The iOS app draws the same catalog. This test writes two files for it from the web's: the
// Swift catalog the app compiles, and the answer key ios/AgentInterfaceTests/AvatarArtParityTests.swift
// checks the app against, which also covers the fixed paths AvatarPathData.swift repeats by hand.
const file = fileURLToPath(
  new URL("../../ios/AgentInterfaceTests/Avatar/avatar-art.json", import.meta.url),
);
const swiftFile = fileURLToPath(
  new URL("../../ios/AgentInterface/AvatarCatalog.swift", import.meta.url),
);
const instruction =
  "If the avatar change is intended, run `UPDATE_AVATAR_ART=1 pnpm exec vitest run tests/avatars/avatar-art-parity.test.ts`, commit both files it writes, and match AvatarPathData.swift until AvatarArtParityTests passes on the Mac mini.";

// Listing every key of a Record makes the compiler reject a list that misses a new member.
const modes = Object.keys({
  geometric: 0,
  wisp: 0,
  portrait: 0,
} satisfies Record<Avatar["mode"], 0>);
const eyes: Eyes[] = ["oval", ...avatarEyes.filter((e) => e !== "oval")];
const accessories: Accessory[] = [...avatarAccessories];
const finishes: AvatarFinish[] = [...avatarFinishes];
const patterns: AvatarPattern[] = [...avatarPatterns];
const mouths: AvatarMouth[] = [...avatarMouths];
const headwear: AvatarHeadwear[] = [...avatarHeadwear];
const eyewear: AvatarEyewear[] = [...avatarEyewear];
const flairs: AvatarFlair[] = [...avatarFlairs];
const vibes: AvatarVibe[] = [...avatarVibes];
const variants: WispVariant[] = [...wispVariants];
const strokeStyles: WispStrokeStyle[] = [...wispStrokeStyles];
const coreStyles: WispCoreStyle[] = [...wispCoreStyles];
const wispEyeList: WispEyes[] = [...wispEyes];
const complete = <T extends string>(list: T[], all: Record<T, 0>) =>
  expect([...list].sort()).toEqual(Object.keys(all).sort());
complete(eyes, {
  round: 0,
  oval: 0,
  visor: 0,
  spark: 0,
  dots: 0,
  sleepy: 0,
  cat: 0,
  pixel: 0,
  cyclops: 0,
  none: 0,
});
complete(accessories, { none: 0, hat: 0, glasses: 0 });
complete(finishes, { flat: 0, duotone: 0, "soft-3d": 0, ink: 0, grain: 0 });
complete(patterns, { none: 0, belly: 0, stripes: 0, spots: 0, split: 0, blush: 0 });
complete(mouths, { none: 0, smile: 0, cat: 0, o: 0, mustache: 0 });
complete(headwear, {
  none: 0,
  hat: 0,
  beanie: 0,
  crown: 0,
  headphones: 0,
  sprout: 0,
  halo: 0,
  antenna: 0,
  bow: 0,
});
complete(eyewear, { none: 0, glasses: 0, shades: 0, monocle: 0, "star-glasses": 0 });
complete(flairs, { none: 0, loop: 0, sparkles: 0, "halo-ring": 0 });
complete(vibes, { calm: 0, lively: 0, energetic: 0, still: 0 });
complete(variants, { loop: 0, orbit: 0, ribbon: 0, scribble: 0, spirit: 0, thread: 0 });
complete(strokeStyles, { smooth: 0, tapered: 0, sketch: 0, dotted: 0 });
complete(coreStyles, { solid: 0, soft: 0, ring: 0, none: 0 });
complete(wispEyeList, { none: 0, dots: 0, oval: 0, spark: 0 });

/** Fixed path strings in a web component. Template strings that vary with motion are left out. */
function literalPaths(component: string) {
  const source = readFileSync(
    fileURLToPath(new URL(`../../src/components/${component}`, import.meta.url)),
    "utf8",
  );
  return [...source.matchAll(/"(M[MLHVQCZl\d.\s,-]*Z?)"/g)].map((match) => match[1]!.trim());
}

function catalog() {
  return {
    modes,
    groups: shapeGroups.map(({ id, label }) => ({
      id,
      label,
      shapes: avatarShapeGroups[id].map((shape) => ({ id: shape, label: shapeLabel(shape) })),
    })),
    seasonalColors,
    legacyMascots,
    colors: [...avatarColors],
    eyes,
    accessories,
    finishes,
    patterns,
    mouths,
    headwear,
    eyewear,
    flairs,
    vibes,
    wispVariants: variants,
    wispStrokeStyles: strokeStyles,
    wispCoreStyles: coreStyles,
    wispEyes: wispEyeList,
    // One line per shape: its outline, then where its face sits.
    shapes: Object.fromEntries(avatarShapes.map((shape) => [shape, shapes[shape]])),
    // Every fixed path the web draws apart from the outlines above, which are keyed by name.
    paths: [...new Set(literalPaths("Avatar.tsx"))].sort(),
  };
}

/** `watering-can` as the Swift name `wateringCan`. */
const swiftName = (id: string) => id.replace(/-(\w)/g, (_, letter: string) => letter.toUpperCase());
const swiftText = (value: string | undefined) =>
  value === undefined ? "nil" : JSON.stringify(value);

/**
 * The catalog as Swift. Every face is written out in full, with the defaults the web applies when
 * a field is absent, so the native rig reads plain numbers.
 */
function swiftCatalog() {
  const face = (shape: (typeof avatarShapes)[number]) => {
    const {
      cx = 50,
      cy,
      scale,
      spacing = 30 * scale,
      radius = FACE_RADIUS,
      top,
      hat,
    } = shapes[shape].face;
    return `Face(cx: ${cx}, cy: ${cy}, scale: ${scale}, spacing: ${spacing}, radius: ${radius}, top: ${top}, hat: ${hat})`;
  };
  return [
    "// Written by tests/avatars/avatar-art-parity.test.ts from the web's avatar catalog. Do not edit: run",
    "// `UPDATE_AVATAR_ART=1 pnpm exec vitest run tests/avatars/avatar-art-parity.test.ts`. docs/AvatarShapes.md",
    "// says where each shape comes from.",
    "import Foundation",
    "",
    "extension AvatarShape {",
    ...avatarShapes.map(
      (shape) => `  static let ${swiftName(shape)} = Self(rawValue: ${JSON.stringify(shape)})`,
    ),
    "}",
    "",
    "/// Every avatar shape's outline and face, the picker's groups, and the shapes retired mascots became.",
    "enum AvatarCatalog {",
    "  /// Where a silhouette's face sits, like `Face` in src/components/avatar-shapes.ts.",
    "  struct Face: Equatable {",
    "    /// The middle of the eye pair.",
    "    var cx: Double",
    "    var cy: Double",
    "    /// Eye size, against the full-size eyes of the blob.",
    "    var scale: Double",
    "    /// Distance between the eye centers.",
    "    var spacing: Double",
    "    /// The radius of the sphere the face turns on: the half-width of the part the face sits on.",
    "    var radius: Double",
    "    /// The top of the head and the size of a hat on it.",
    "    var top: Double",
    "    var hat: Double",
    "  }",
    "  struct Art {",
    "    /// The outline in a 0-100 box, as absolute M L H V Q C Z. The first contour is the outside;",
    "    /// any later one is a hole.",
    "    let path: String",
    "    let face: Face",
    "  }",
    "  struct Group {",
    "    let id: String",
    "    let label: String",
    "    let shapes: [AvatarShape]",
    "  }",
    "  /// The shape picker's sections, in order.",
    "  static let groups: [Group] = [",
    ...shapeGroups.map(
      ({ id, label }) =>
        `    Group(id: ${JSON.stringify(id)}, label: ${JSON.stringify(label)}, shapes: [${avatarShapeGroups[id].map((shape) => "." + swiftName(shape)).join(", ")}]),`,
    ),
    "  ]",
    "  /// The name under a shape's tile, and what VoiceOver calls it.",
    "  static let labels: [AvatarShape: String] = [",
    ...avatarShapes.map(
      (shape) => `    .${swiftName(shape)}: ${JSON.stringify(shapeLabel(shape))},`,
    ),
    "  ]",
    "  /// The color a seasonal shape arrives in when picked.",
    "  static let seasonalColors: [AvatarShape: String] = [",
    ...Object.entries(seasonalColors).map(
      ([shape, color]) => `    .${swiftName(shape)}: ${JSON.stringify(color)},`,
    ),
    "  ]",
    "  /// The shape that took each retired mascot's place. A seasonal mascot kept a fixed face color:",
    "  /// `was` is that color and `now` what its shape wears instead. See src/shared/avatar-legacy.ts.",
    "  static let legacyMascots: [String: (shape: AvatarShape, was: String?, now: String?)] = [",
    ...Object.entries(legacyMascots).map(
      ([family, { shape, was, now }]) =>
        `    ${JSON.stringify(family)}: (.${swiftName(shape)}, ${swiftText(was)}, ${swiftText(now)}),`,
    ),
    "  ]",
    "  static let art: [AvatarShape: Art] = [",
    ...avatarShapes.flatMap((shape) => [
      `    .${swiftName(shape)}: Art(`,
      `      path: ${JSON.stringify(shapes[shape].path)},`,
      `      face: ${face(shape)}),`,
    ]),
    "  ]",
    "}",
    "",
  ].join("\n");
}

describe("native avatar art", () => {
  it("matches the web catalog and path data", () => {
    // One short entry per line keeps an art change readable in review.
    const current =
      "{\n" +
      Object.entries(catalog())
        .map(([key, value]) =>
          Array.isArray(value) && value.length > 4
            ? `${JSON.stringify(key)}: [\n${value.map((item) => " " + JSON.stringify(item)).join(",\n")}\n]`
            : value &&
                typeof value === "object" &&
                !Array.isArray(value) &&
                Object.keys(value).length > 4
              ? `${JSON.stringify(key)}: {\n${Object.entries(value)
                  .map(([name, item]) => " " + JSON.stringify(name) + ": " + JSON.stringify(item))
                  .join(",\n")}\n}`
              : `${JSON.stringify(key)}: ${JSON.stringify(value)}`,
        )
        .join(",\n") +
      "\n}\n";
    if (process.env.UPDATE_AVATAR_ART) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, current);
      writeFileSync(swiftFile, swiftCatalog());
    }
    expect(existsSync(file), instruction).toBe(true);
    expect(readFileSync(file, "utf8") === current, instruction).toBe(true);
    expect(existsSync(swiftFile), instruction).toBe(true);
    expect(readFileSync(swiftFile, "utf8") === swiftCatalog(), instruction).toBe(true);
  });
});
