import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { solidFill } from "../../src/app/bot-tint";
import { avatarColors } from "../../src/components/Avatar";
import {
  all,
  at,
  conditionsMeet,
  conditionsOf,
  css,
  inKeyframes,
  motionsOf,
  selectorsOf,
  splitTopLevel,
  type Declaration,
} from "../helpers/css-declarations";

describe("CSS font sizes", () => {
  // Font sizes are rem so the browser's text-size setting reaches the whole UI. A glyph sized to a
  // fixed px box may stay px with a `/* px: reason */` comment on the same line.
  const cssFiles = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory()
        ? cssFiles(join(dir, entry.name))
        : entry.name.endsWith(".css")
          ? [join(dir, entry.name)]
          : [],
    );

  it("sizes text in rem, not px, so it follows the browser text-size setting", () => {
    const offenders = cssFiles("src").flatMap((file) =>
      readFileSync(file, "utf8")
        .split("\n")
        .flatMap((line, index) => {
          if (line.includes("/* px:")) return [];
          const sizes = [...line.matchAll(/\bfont(?:-size)?:[^;}]*/g)].map((match) => match[0]);
          // Inputs keep a 16px floor so iOS Safari does not zoom into them.
          return sizes.some((size) => /\d(?:\.\d+)?px/.test(size.replace("max(16px, 1rem)", "")))
            ? [`${file}:${index + 1}: ${line.trim()}`]
            : [];
        }),
    );
    expect(offenders).toEqual([]);
  });
});

describe("CSS keyframes", () => {
  // Keyframes share one global namespace, so a second definition of a name silently replaces the first wherever it
  // loads later, and an animation naming a missing one does nothing.
  const defined = css.flatMap(({ path, text }) =>
    [...text.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/@keyframes\s+([\w-]+)/g)].map((match) => ({
      name: match[1],
      path,
    })),
  );
  const animating = all.filter(
    (declaration) =>
      (declaration.property === "animation" || declaration.property === "animation-name") &&
      !inKeyframes(declaration),
  );
  const removesAnimation = ({ value }: Declaration) => /^none(\s*!important)?$/i.test(value);

  it("defines each keyframe name once across the app's stylesheets", () => {
    const seen = new Map<string, string[]>();
    for (const { name, path } of defined) seen.set(name!, [...(seen.get(name!) ?? []), path]);
    expect([...seen].filter(([, paths]) => paths.length > 1)).toEqual([]);
  });

  it("names only keyframes that exist", () => {
    const names = new Set(defined.map(({ name }) => name));
    // Each animation layer must name a defined keyframe. Whatever else the layer holds (durations, easings,
    // keywords this test has never heard of) does not matter; a layer naming no keyframe at all is a typo or
    // a deleted keyframe. `none`, CSS-wide keywords and a layer that is only a custom property are left alone.
    const unnamed = animating.flatMap((declaration) =>
      splitTopLevel(declaration.value.replace(/!important$/i, ""))
        .filter(
          (layer) =>
            !/^(none|inherit|initial|unset|revert|revert-layer)$/i.test(layer) &&
            !/^var\(.*\)$/.test(layer) &&
            !layer.split(/\s+/).some((token) => names.has(token)),
        )
        .map((layer) => `${at(declaration)} ${layer}`),
    );
    expect(unnamed).toEqual([]);
  });

  it("gives no selector an animation from more than one rule under the same motion setting", () => {
    // A second rule silently loses to whichever loads later, and the built app's stylesheet order is not the source's:
    // component stylesheets such as avatar.css and message-markdown.css link after motion.css there, so a competing
    // animation on the same selector would beat the motion layer's springs in the build while the dev server ran the
    // springs. `animation: none` under reduced motion removes an animation rather than giving one. Media, container and supports conditions other than the motion setting are part of the context: a
    // rule with none meets every other, as the unconditional palette rule met the desktop spring, and two different
    // conditions meet too unless the helper lists them as complementary, as a desktop-only 1000px rule against the
    // motion layer's `(width > 620px)` one. A conditioned rule later in the same file as an unconditioned one is
    // an override, such as a phone variant, and both stay live. A rule is its file and the line its selector starts on.
    type Owner = { path: string; line: number; conditions: string };
    const rules = new Map<string, Owner[]>();
    for (const declaration of animating.filter((declaration) => !removesAnimation(declaration))) {
      const owner = {
        path: declaration.path,
        line: declaration.ruleLine,
        conditions: conditionsOf(declaration),
      };
      for (const motion of motionsOf(declaration)) {
        for (const selector of selectorsOf(declaration)) {
          const key = `${motion} | ${selector}`;
          const owners = rules.get(key) ?? [];
          if (!owners.some(({ path, line }) => path === owner.path && line === owner.line))
            owners.push(owner);
          rules.set(key, owners);
        }
      }
    }
    const override = (base: Owner, variant: Owner) =>
      base.path === variant.path &&
      !base.conditions &&
      !!variant.conditions &&
      variant.line > base.line;
    const clash = (first: Owner, second: Owner) =>
      (first.path !== second.path || first.line !== second.line) &&
      conditionsMeet(first.conditions, second.conditions) &&
      !override(first, second) &&
      !override(second, first);
    const named = ({ path, line, conditions }: Owner) => `${path}:${line} [${conditions}]`;
    const repeated = [...rules].flatMap(([key, owners]) =>
      owners.flatMap((first, index) =>
        owners
          .slice(index + 1)
          .filter((second) => clash(first, second))
          .map((second) => `${key}: ${named(first)} and ${named(second)}`),
      ),
    );
    expect(repeated).toEqual([]);
  });

  it("animates the sent message from one rule, only when motion is allowed", () => {
    const outgoing = animating.filter((declaration) =>
      selectorsOf(declaration).includes(".message-outgoing"),
    );
    expect(
      outgoing.map((declaration) => ({
        motions: motionsOf(declaration),
        value: declaration.value,
      })),
    ).toEqual([{ motions: ["no-preference"], value: expect.stringMatching(/^message-send\b/) }]);
  });

  it("runs every animation in the motion layer only when motion is allowed, bar the one listed", () => {
    // The layer is the only animation rule for its selectors, so nothing else turns a time-based animation off under
    // reduced motion: this gate is the whole protection. Moving `.toast`'s spring out of the no-preference block
    // would otherwise run `toast-in` for someone who asked for none.
    const exceptions: [RegExp, string][] = [
      // Driven by the transcript's scroll offset, not by time, and it only fades a border, a color and a shadow in;
      // nothing translates or scales, and it is already inside an @supports for scroll timelines.
      [/^\.chat-header-identity$/, "scroll-driven header lift"],
    ];
    const layer = animating.filter((declaration) => declaration.path === "src/motion.css");
    const allowed = (declaration: Declaration) =>
      selectorsOf(declaration).every((selector) =>
        exceptions.some(([pattern]) => pattern.test(selector)),
      );
    const ungated = layer.filter(
      (declaration) => motionsOf(declaration).join() !== "no-preference" && !allowed(declaration),
    );
    expect(
      ungated.map(
        (declaration) => `${at(declaration)} ${declaration.property}: ${declaration.value}`,
      ),
    ).toEqual([]);
    // An exception nothing uses any more is a hole waiting to be refilled.
    for (const [pattern] of exceptions) {
      expect(
        layer.some((declaration) =>
          selectorsOf(declaration).some((selector) => pattern.test(selector)),
        ),
        String(pattern),
      ).toBe(true);
    }
  });
});

// A cascade layer's rank is set where its name first appears. Component stylesheets open `@layer components`, and the
// build links several of them ahead of the stylesheet that holds src/ui.css, so no import order can put ui.css's
// statement first. index.html ranks the layers itself, ahead of everything that loads a stylesheet.
describe("the cascade layer order", () => {
  const statement = /@layer\s+([\w\s,]+);/;
  const page = readFileSync("index.html", "utf8");
  const head = page.slice(0, page.indexOf("</head>"));

  it("is declared in the page before anything that loads a stylesheet", () => {
    const declared = head.search(/<style>\s*@layer\s/);
    expect(declared).toBeGreaterThan(-1);
    const loaders = [page.indexOf("<script"), page.search(/<link[^>]+stylesheet/)].filter(
      (at) => at > -1,
    );
    expect(loaders.length).toBeGreaterThan(0);
    expect(loaders.every((at) => declared < at)).toBe(true);
  });

  it("is the order ui.css names", () => {
    const names = (text: string) =>
      statement
        .exec(text)?.[1]!
        .split(",")
        .map((name) => name.trim());
    expect(names(head)).toEqual(["theme", "base", "components", "motion", "utilities"]);
    expect(names(readFileSync("src/ui.css", "utf8"))).toEqual(names(head));
  });
});

describe("the motion layer's stylesheet order", () => {
  // src/motion.css overrides other stylesheets at equal specificity by loading after them, and that order holds only
  // for the sheets src/main.tsx imports before it in the same chunk. Against any other stylesheet the order is the
  // bundler's: on the dev server component stylesheets such as avatar.css and message-markdown.css can run before
  // motion.css, while the build links them after it, where they win. So a property the motion layer sets on a selector
  // must not be set on that selector by any other stylesheet, or dev and the built app show different things.
  const before = [
    ...readFileSync("src/main.tsx", "utf8")
      .split(/import\s+["']\.\/motion\.css["']/)[0]!
      .matchAll(/import\s+["']\.\/([\w./-]+\.css)["']/g),
  ].map((match) => `src/${match[1]}`);

  /** Shorthands and their longhands set the same thing, so `background` on one rule meets `background-image` on another. */
  const family = (property: string) => {
    if (/^(top|right|bottom|left|inset(-.*)?)$/.test(property)) return "inset";
    if (/^border(-\w+)?-radius$/.test(property)) return "border-radius";
    const shorthand =
      /^(animation|transition|background|border|margin|padding|font|grid|flex|outline|overflow|list-style|text-decoration|mask)(-|$)/.exec(
        property,
      );
    return shorthand?.[1] ?? property;
  };

  /**
   * The `background` shorthand sets every background longhand, but two longhands are independent: a sheet's
   * `background-color` and the grain `background-image` here do not meet. Any other family stays whole, which can only
   * over-report.
   */
  const sameBackground = (first: string, second: string) =>
    family(first) !== "background" ||
    first === "background" ||
    second === "background" ||
    first === second ||
    first.startsWith(`${second}-`) ||
    second.startsWith(`${first}-`);

  const overlap = (motion: Declaration, other: Declaration) =>
    family(motion.property) === family(other.property) &&
    sameBackground(motion.property, other.property) &&
    motionsOf(motion).some((setting) => motionsOf(other).includes(setting)) &&
    conditionsMeet(conditionsOf(motion), conditionsOf(other));

  it("is guaranteed only for the sheets main.tsx imports before it", () => {
    // If this list grew to a sheet the build could split out, the check below would stop looking at it.
    expect(before).toEqual(["src/ui.css", "src/styles.css"]);
  });

  it("leaves each property it sets on a selector to it alone", () => {
    const layer = all.filter(
      (declaration) => declaration.path === "src/motion.css" && !inKeyframes(declaration),
    );
    const others = all.filter(
      (declaration) =>
        declaration.path !== "src/motion.css" &&
        !before.includes(declaration.path) &&
        !inKeyframes(declaration),
    );
    // Each entry counts the other stylesheet's declarations that meet the layer's on that selector and property family,
    // so a second box-shadow added to a listed selector in a listed file shows up as a new count.
    const shared = new Map<string, Set<Declaration>>();
    for (const motion of layer) {
      for (const selector of selectorsOf(motion)) {
        for (const other of others.filter(
          (other) => selectorsOf(other).includes(selector) && overlap(motion, other),
        )) {
          const key = `${selector} ${family(motion.property)}: ${other.path}`;
          shared.set(key, (shared.get(key) ?? new Set()).add(other));
        }
      }
    }
    expect([...shared].map(([key, found]) => `${key} x${found.size}`).sort()).toEqual([]);
  });

  // The lit edge is one shared rule for selectors with no shadow of their own. A selector that has one gets its own
  // rule with both, because the shared one replaces whatever a sheet before it set, in the build and on the dev server.
  it("lists in the lit-edge rule only selectors no other sheet gives a shadow", () => {
    const edge = all.filter(
      (declaration) =>
        declaration.path === "src/motion.css" &&
        declaration.property === "box-shadow" &&
        declaration.value === "inset 0 1px 0 var(--depth-edge)",
    );
    expect(edge.length).toBeGreaterThan(0);
    const replaced = edge.flatMap((motion) =>
      selectorsOf(motion).flatMap((selector) =>
        all
          .filter(
            (other) =>
              other.path !== "src/motion.css" &&
              other.property === "box-shadow" &&
              selectorsOf(other).includes(selector),
          )
          .map((other) => `${selector}: ${other.path}:${other.line}`),
      ),
    );
    expect(replaced).toEqual([]);
  });

  // The phone layout ends at `max-width: 620px`, so its counterpart is `width > 620px`. `min-width: 621px` leaves the
  // widths between 620 and 621 px, which a fractional viewport can have, in neither.
  it("pairs the phone layout's width with a range that has no gap", () => {
    expect([
      ...new Set(
        all
          .filter(({ blocks }) => blocks.some((block) => /min-width:\s*621px/.test(block)))
          .map(({ path }) => path),
      ),
    ]).toEqual([]);
  });
});

describe("solidFill", () => {
  // The iOS SolidBubble.fill test reads the same vectors, so both clients fill a person's bubble with one color.
  const file = fileURLToPath(
    new URL("../../ios/AgentInterfaceTests/Vectors/solid-bubble.json", import.meta.url),
  );
  const vectors = JSON.parse(readFileSync(file, "utf8")) as {
    cases: { name: string; color: string; fill: string | null }[];
  };

  const linear = (byte: number) => {
    const c = byte / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  function whiteContrast(color: string): number {
    const value = Number.parseInt(color.slice(1), 16);
    const y =
      0.2126 * linear((value >> 16) & 255) +
      0.7152 * linear((value >> 8) & 255) +
      0.0722 * linear(value & 255);
    return 1.05 / (y + 0.05);
  }

  it.each(vectors.cases)("$name", ({ color, fill }) => {
    const result = solidFill(color);
    expect(result ?? null).toBe(fill);
    if (result) expect(whiteContrast(result)).toBeGreaterThanOrEqual(4.5);
  });

  it("has a vector for every avatar color", () => {
    const covered = new Set(vectors.cases.map((vector) => vector.color));
    expect(avatarColors.filter((color) => !covered.has(color))).toEqual([]);
  });
});

describe("CSS custom highlights", () => {
  // A bare ::highlight rule makes every element compute a highlight style each time it restyles,
  // such as each reply under the pointer while a long chat scrolls. Each rule sits under the marker
  // its feature sets only while it paints: the transcript's data-find-highlights while Find is open.
  const highlightSelectors = [
    ...new Set(
      all
        .flatMap((declaration) => selectorsOf(declaration).map((selector) => selector.trim()))
        .filter((selector) => selector.includes("::highlight(")),
    ),
  ];

  it("styles find matches only under the open find bar's marker", () => {
    expect(highlightSelectors.some((selector) => selector.includes("find-match"))).toBe(true);
    expect(highlightSelectors.some((selector) => selector.includes("find-current"))).toBe(true);
    expect(
      highlightSelectors.filter((selector) => !/^\[data-[a-z-]+-highlights\]/.test(selector)),
    ).toEqual([]);
  });
});
