// @vitest-environment jsdom
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mountRoot, renderedProps, stubMatchMedia } from "../ui-harness";
import { Avatar, motionOwner } from "../../src/components/Avatar";
import { shapes } from "../../src/components/avatar-shapes";
import {
  avatarEyewear,
  avatarFinishes,
  avatarFlairs,
  avatarHeadwear,
  avatarMouths,
  avatarPatterns,
  avatarShapes,
  wispCoreStyles,
  wispEyes,
  wispVariants,
  type ActivityState,
  type Avatar as AvatarConfig,
  type AvatarShape,
  type Eyes,
} from "../../src/shared/types";

const shaped = (shape: AvatarShape, patch: Partial<AvatarConfig> = {}) =>
  ({
    mode: "geometric",
    shape,
    color: "#1084FE",
    eyes: "oval",
    accessory: "none",
    ...patch,
  }) as AvatarConfig;

let container: HTMLDivElement;
let root: Root;
let now = 0;
let frames = new Map<number, FrameRequestCallback>();
let nextFrame = 0;
let reduceMotion = false;
let reportVisibility: (visible: boolean) => void = () => {};
let observerInstances = 0;
let observerDisconnects = 0;
let observedTargets = new Set<Element>();

const render = (
  state: ActivityState,
  avatar?: AvatarConfig,
  extra: Partial<Parameters<typeof Avatar>[0]> = {},
) =>
  act(async () =>
    root.render(createElement(Avatar, { state, avatar, size: 64, name: "Ranch hand", ...extra })),
  );
/** Advances the controlled clock, running every frame callback that was queued. */
const advance = async (seconds: number) => {
  for (let i = 0; i < Math.round(seconds * 60); i++) {
    now += 1000 / 60;
    const queued = [...frames.values()];
    frames = new Map();
    await act(async () => queued.forEach((callback) => callback(now)));
  }
};
const svg = () => container.querySelector("svg")!.innerHTML;
const body = () => container.querySelector(".avatar-body")!.getAttribute("d")!;
/** Each visible eye, left to right: its center, and how far its style reaches either side of it. */
const drawnEyes = (halfWidth = 5.5, halfHeight = 12.5) =>
  [...container.querySelectorAll("svg g[clip-path] g[fill] > g")]
    .map((eye) => {
      const [x = 0, y = 0] = /translate\(([-\d.]+) ([-\d.]+)/
        .exec(eye.getAttribute("transform")!)!
        .slice(1);
      const [sx = 0, sy = 0] = /scale\(([-\d.e]+) ([-\d.e]+)/
        .exec(eye.firstElementChild!.getAttribute("transform")!)!
        .slice(1);
      return { x: +x, y: +y, reach: halfWidth * +sx, rise: halfHeight * +sy };
    })
    .sort((a, b) => a.x - b.x);
const eyeXs = () => drawnEyes().map((eye) => eye.x);
/** Samples the first closed SVG contour (absolute M L H V Q C Z) into a test polygon. */
function flattenOutline(path: string): [number, number][] {
  const tokens = path.match(/[MLHVQCZ]|-?\d*\.?\d+/g) ?? [];
  const points: [number, number][] = [];
  let i = 0,
    x = 0,
    y = 0,
    sx = 0,
    sy = 0,
    cmd = "";
  const num = () => Number(tokens[i++]);
  while (i < tokens.length) {
    if (/^[A-Z]$/.test(tokens[i]!)) cmd = tokens[i++]!;
    if (cmd === "M") {
      if (points.length) break;
      x = sx = num();
      y = sy = num();
      points.push([x, y]);
      cmd = "L";
    } else if (cmd === "L") {
      x = num();
      y = num();
      points.push([x, y]);
    } else if (cmd === "H") {
      x = num();
      points.push([x, y]);
    } else if (cmd === "V") {
      y = num();
      points.push([x, y]);
    } else if (cmd === "Q") {
      const cx = num(),
        cy = num(),
        ex = num(),
        ey = num();
      for (let s = 1; s <= 12; s++) {
        const t = s / 12,
          u = 1 - t;
        points.push([
          u * u * x + 2 * u * t * cx + t * t * ex,
          u * u * y + 2 * u * t * cy + t * t * ey,
        ]);
      }
      x = ex;
      y = ey;
    } else if (cmd === "C") {
      const c1x = num(),
        c1y = num(),
        c2x = num(),
        c2y = num(),
        ex = num(),
        ey = num();
      for (let s = 1; s <= 12; s++) {
        const t = s / 12,
          u = 1 - t;
        points.push([
          u * u * u * x + 3 * u * u * t * c1x + 3 * u * t * t * c2x + t * t * t * ex,
          u * u * u * y + 3 * u * u * t * c1y + 3 * u * t * t * c2y + t * t * t * ey,
        ]);
      }
      x = ex;
      y = ey;
    } else if (cmd === "Z") {
      points.push([sx, sy]);
      break;
    }
  }
  return points;
}

/** Whether a point is on a shape's body: inside its outside contour, by the even-odd crossing count. */
function onBody(shape: AvatarShape, x: number, y: number) {
  const line = flattenOutline(shapes[shape].path);
  let inside = false;
  for (let i = 0, j = line.length - 1; i < line.length; j = i++) {
    const [ax, ay] = line[i]!;
    const [bx, by] = line[j]!;
    if (ay > y !== by > y && x < ((bx - ax) * (y - ay)) / (by - ay) + ax) inside = !inside;
  }
  return inside;
}
/**
 * The eyes that leave the body. Every eye style is rounded, so it is the ends of its two axes that
 * reach farthest: the left and right of its middle, and its top and bottom.
 */
const eyesOffBody = (shape: AvatarShape, halfWidth?: number, halfHeight?: number) =>
  drawnEyes(halfWidth, halfHeight).filter(
    ({ x, y, reach, rise }) =>
      !onBody(shape, x - reach, y) ||
      !onBody(shape, x + reach, y) ||
      !onBody(shape, x, y - rise) ||
      !onBody(shape, x, y + rise),
  );

beforeEach(() => {
  // The page's conductor outlives each test, so its clock only moves forward, past any lease.
  now += 60_000;
  frames = new Map();
  reduceMotion = false;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    frames.set(++nextFrame, callback);
    return nextFrame;
  });
  vi.stubGlobal("cancelAnimationFrame", (handle: number) => frames.delete(handle));
  stubMatchMedia(() => reduceMotion);
  observerInstances = 0;
  observerDisconnects = 0;
  observedTargets = new Set();
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(callback: (entries: { target: Element; isIntersecting: boolean }[]) => void) {
        observerInstances++;
        reportVisibility = (visible) =>
          callback([...observedTargets].map((target) => ({ target, isIntersecting: visible })));
      }
      observe(target: Element) {
        observedTargets.add(target);
      }
      unobserve(target: Element) {
        observedTargets.delete(target);
      }
      disconnect() {
        observerDisconnects++;
        observedTargets.clear();
      }
    },
  );
  ({ container, root } = mountRoot());
});

describe("avatar animation loop", () => {
  it("lets a small avatar sleep between frames but keeps a large one on every display refresh", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const tick = async () => {
      now += 1000 / 60;
      const queued = [...frames.values()];
      frames = new Map();
      await act(async () => queued.forEach((callback) => callback(now)));
    };
    await act(async () =>
      root.render(createElement(Avatar, { state: "working", size: 40, name: "Ranch hand" })),
    );
    // Past the 280 ms silhouette transition, which has its own frames.
    await advance(0.5);
    expect(frames.size).toBe(0);
    const before = svg();
    await act(async () => {
      vi.advanceTimersByTime(24);
    });
    expect(frames.size).toBe(1);
    await tick();
    expect(svg()).not.toBe(before);
    // Leaving the page must not leave a wake-up behind.
    act(() => root.unmount());
    await act(async () => {
      vi.advanceTimersByTime(100);
    });
    expect(frames.size).toBe(0);
    await render("working");
    await advance(0.5);
    expect(frames.size).toBe(1);
  });

  it("draws several working avatars from one frame callback", async () => {
    await act(async () =>
      root.render(
        createElement(
          "div",
          null,
          createElement(Avatar, { state: "working", size: 64, name: "Ranch hand" }),
          createElement(Avatar, { state: "working", size: 64, name: "Foreman" }),
          createElement(Avatar, { state: "working", size: 64, name: "Wrangler" }),
        ),
      ),
    );
    // Past the silhouette transitions, which have their own frames.
    await advance(0.5);
    const poses = [...container.querySelectorAll("svg")].map((node) => node.innerHTML);
    expect(frames.size).toBe(1);
    await advance(0.5);
    expect(frames.size).toBe(1);
    expect([...container.querySelectorAll("svg")].map((node) => node.innerHTML)).not.toEqual(poses);
  });

  it("sizes a portrait up front and loads it lazily, since list avatars are tiny copies of a large file", async () => {
    await render("idle", { mode: "portrait", src: "/api/files/portrait" } as AvatarConfig);
    const image = container.querySelector("img.avatar-portrait")!;
    expect([image.getAttribute("width"), image.getAttribute("height")]).toEqual(["64", "64"]);
    expect([image.getAttribute("loading"), image.getAttribute("decoding")]).toEqual([
      "lazy",
      "async",
    ]);
  });

  it.each<ActivityState>(["thinking", "working"])(
    "keeps the avatar visible and animated while %s, then stops when unmounted",
    async (state) => {
      await render(state);
      const before = svg();
      await advance(1);
      expect(svg()).not.toBe(before);
      expect(container.querySelector(".avatar-body")?.parentElement?.getAttribute("opacity")).toBe(
        "1",
      );
      expect(frames.size).toBeGreaterThan(0);
      act(() => root.unmount());
      expect(frames.size).toBe(0);
    },
  );

  // A lost connection is the app's state: the connection notice says it once, and a badge on every
  // assistant would say it again per face. A state that is the assistant's own still gets its badge.
  it.each([
    ["a drawn avatar", undefined],
    ["a portrait", { mode: "portrait", src: "/api/files/portrait" } as AvatarConfig],
  ])("puts no badge on %s for a lost connection", async (_name, avatar) => {
    await render("disconnected", avatar);
    expect(container.querySelector(".avatar-badge")).toBeNull();
    expect(container.querySelector('[role="img"]')?.getAttribute("aria-label")).toBe(
      "Ranch hand: Reconnecting",
    );
    await render("failed", avatar);
    expect(container.querySelector(".avatar-badge")).not.toBeNull();
  });

  it.each<ActivityState>(["disconnected", "interrupted"])(
    "holds a %s avatar completely still",
    async (state) => {
      await render("working");
      await advance(0.5);
      await render(state);
      await advance(0.5);
      const frozen = svg();
      await advance(2);
      expect(svg()).toBe(frozen);
      expect(frames.size).toBe(0);
    },
  );

  it("stops after a failure settles", async () => {
    await render("failed");
    await advance(1.5);
    expect(frames.size).toBe(0);
  });

  // The widest lean the idle loops reach by themselves is about 4 degrees; a tilt reaches 13.
  const lean = () =>
    Math.abs(
      Number(
        /rotate\((-?[\d.]+)/.exec(
          container.querySelector(".avatar-body")!.parentElement!.getAttribute("transform")!,
        )?.[1] ?? 0,
      ),
    );

  it("plays an idle gesture now and then", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await render("idle");
    let widest = 0;
    for (let step = 0; step < 60 * 40; step++) {
      // An idle avatar sleeps on a timer between frames.
      vi.advanceTimersByTime(1000 / 60);
      await advance(1 / 60);
      widest = Math.max(widest, lean());
    }
    expect(widest).toBeGreaterThan(8);
  });

  it("celebrates a completion once, and not again when it scrolls back into view", async () => {
    const marks = async () => {
      let most = 0;
      for (let step = 0; step < 60 * 3; step++) {
        await advance(1 / 60);
        most = Math.max(most, container.querySelectorAll(".avatar-ticks path").length);
      }
      return most;
    };
    await render("working");
    await advance(1);
    await render("done");
    expect(await marks()).toBeGreaterThan(0);
    await act(async () => reportVisibility(false));
    await advance(1);
    await act(async () => reportVisibility(true));
    expect(await marks()).toBe(0);
  });

  it("pauses offscreen and resumes when visible", async () => {
    await render("working");
    await act(async () => reportVisibility(false));
    await advance(0.5);
    expect(frames.size).toBe(0);
    await act(async () => reportVisibility(true));
    await advance(0.2);
    expect(frames.size).toBeGreaterThan(0);
  });

  it("does not animate under reduced motion", async () => {
    reduceMotion = true;
    await render("working");
    const still = svg();
    await advance(1);
    expect(svg()).toBe(still);
    expect(frames.size).toBe(0);
  });

  it("names the assistant and its state for assistive technology", async () => {
    await render("blocked");
    expect(container.querySelector('[role="img"]')?.getAttribute("aria-label")).toBe(
      "Ranch hand: Needs your help",
    );
  });
});

it("keeps two bots that share a name apart in the motion conductor", () => {
  expect(motionOwner("ranch", "Helper", "a")).not.toBe(motionOwner("kitchen", "Helper", "b"));
  expect(motionOwner("ranch", "Helper", "a")).toBe(motionOwner("ranch", "Renamed", "b"));
  expect(motionOwner(undefined, "Welcome 1", "a")).toBe(motionOwner(undefined, "Welcome 1", "b"));
  expect(motionOwner(undefined, undefined, "a")).not.toBe(motionOwner(undefined, undefined, "b"));
});

describe("avatar shapes", () => {
  // The native copies of these outlines and faces are checked in tests/avatars/avatar-art-parity.test.ts.
  it("writes every outline as closed contours the native reader can parse", () => {
    // ios/AgentInterface/AvatarGeometry.swift reads absolute M L H V Q C Z and nothing else, so an
    // arc or a relative command would draw a different shape there without failing.
    const contours = /^(?:M[\d. -]+(?:[LHVQC][\d. -]+)+Z ?)+$/;
    expect(avatarShapes.filter((shape) => !contours.test(shapes[shape].path))).toEqual([]);
  });

  it("draws every shape's eyes wholly on its body", async () => {
    reduceMotion = true;
    const clipped: string[] = [];
    for (const shape of avatarShapes) {
      await render("idle", shaped(shape));
      if (drawnEyes().length !== 2 || eyesOffBody(shape).length) clipped.push(shape);
    }
    expect(clipped).toEqual([]);
  });

  it("looks out from the part that carries the face, not the middle of the box", async () => {
    reduceMotion = true;
    await render("idle", shaped("mug"));
    const { cx, spacing } = shapes.mug.face;
    expect(cx).toBeLessThan(45);
    const [left, right] = eyeXs();
    expect(left).toBeCloseTo(cx! - spacing! / 2, 6);
    expect(right).toBeCloseTo(cx! + spacing! / 2, 6);
    await render("idle", shaped("blob"));
    expect(eyeXs().map((x) => Math.round(x * 1e6) / 1e6)).toEqual([35, 65]);
  });

  it("sets a hat on the head it belongs to", async () => {
    reduceMotion = true;
    await render("idle", shaped("mug", { accessory: "hat" }));
    const { cx, top, hat } = shapes.mug.face;
    // The crown is the only path filled with this brown.
    const crown = container.querySelector("svg path[fill='#3a2f28']")!.parentElement!;
    expect(crown.getAttribute("transform")).toBe(
      `translate(${cx} ${top + 15 * hat}) scale(${hat})`,
    );
  });

  it("keeps a working rocket's eyes on its hull as its face turns", async () => {
    // The blob's face turns on a 42-unit sphere. A rocket is 45 units wide, so on that sphere its
    // eyes would swing out past the hull and be cut off by it.
    await render("working", shaped("rocket"));
    let farthest = 0;
    const cut: number[] = [];
    for (let frame = 0; frame < 5 * 60; frame++) {
      await advance(1 / 60);
      if (eyesOffBody("rocket").length) cut.push(frame);
      for (const { x } of drawnEyes()) farthest = Math.max(farthest, Math.abs(x - 50));
    }
    expect(cut).toEqual([]);
    // The scan and the spin did carry the eyes out toward the edge, so the check above saw them there.
    expect(farthest).toBeGreaterThan(shapes.rocket.face.radius! * 0.8);
  });

  it("stops tuned eyes growing at the edge of the part the face sits on", async () => {
    const widest = { eyes: "visor", eyeWidth: 1.5, eyeHeight: 1.5, eyeSpacing: 1.5 } as const;
    // A visor at full width and spacing is 47 units across on a paint brush whose bristles are 43.
    await render("working", shaped("paint-brush", widest));
    const cut: number[] = [];
    let facing = 0;
    for (let frame = 0; frame < 5 * 60; frame++) {
      await advance(1 / 60);
      if (drawnEyes().length === 2) facing++;
      if (eyesOffBody("paint-brush", 10, 4.5).length) cut.push(frame);
    }
    expect(cut).toEqual([]);
    // Both eyes were there to be checked for most of it; they are out of sight only mid-spin.
    expect(facing).toBeGreaterThan(200);
    // The blob has room for them (fit = 1, eyeOffset = 22.5, faceRadius = 42), so at rest
    // under reduced motion they render at full width (~12.39 after spherical foreshortening).
    reduceMotion = true;
    await render("idle", shaped("blob", widest));
    const [left, right] = drawnEyes(10, 4.5);
    expect(left).toBeDefined();
    expect(right).toBeDefined();
    expect(right!.x - left!.x).toBeCloseTo(45, 6);
    expect(left!.reach).toBeCloseTo(12.39, 2);
  });

  it("draws an eye style it does not have as oval eyes instead of none", async () => {
    reduceMotion = true;
    await render("idle", shaped("blob"));
    const oval = svg();
    // Stored avatars are not checked on the way in: a style from a newer release, the name of a
    // property every object inherits, and no style at all.
    for (const eyes of ["laser", "constructor", undefined]) {
      await render("idle", shaped("blob", { eyes } as Partial<AvatarConfig>));
      expect(drawnEyes()).toHaveLength(2);
      expect(svg()).toBe(oval);
    }
  });

  it("draws a shape it does not have as the blob instead of failing", async () => {
    // A newer release's shape, and the name of a property every object inherits, which a stored
    // avatar could hold and a plain lookup would find.
    for (const shape of ["tesseract", "constructor", "toString"]) {
      await render("idle", shaped(shape as AvatarShape));
      expect(body()).toBe(shapes.blob.path);
    }
  });

  it("edges a very light body so it holds its shape on the cream surface", async () => {
    const edges = () => [
      ...container.querySelectorAll("svg path[fill='none'][stroke-width='2.2']"),
    ];
    await render("idle", shaped("ghost", { color: "#F4F4F4" }));
    expect(edges().map((edge) => edge.getAttribute("d"))).toEqual([shapes.ghost.path]);
    await render("idle", shaped("ghost", { color: "#FF6700" }));
    expect(edges()).toHaveLength(0);
  });

  it("edges a very light exclamation too, so a white assistant that needs help can be seen", async () => {
    reduceMotion = true;
    // The mark is the only circle the rig draws for a pill-eyed shape.
    const mark = () => container.querySelector("svg circle")!.closest("g[fill]")!;
    await render("blocked", shaped("ghost", { color: "#F4F4F4" }));
    expect(mark().getAttribute("fill")).toBe("#F4F4F4");
    expect([mark().getAttribute("stroke"), mark().getAttribute("stroke-width")]).toEqual([
      "#cdcdcd",
      "2.2",
    ]);
    await render("blocked", shaped("ghost", { color: "#FF6700" }));
    expect(mark().getAttribute("stroke")).toBeNull();
  });
});

describe("wisp avatar mode", () => {
  const wisp = (patch: Partial<Extract<AvatarConfig, { mode: "wisp" }>> = {}): AvatarConfig => ({
    mode: "wisp",
    variant: "loop",
    color: "#D97757",
    seed: 12,
    ...patch,
  });

  it.each(wispVariants)(
    "renders the %s wisp variant in a 0..100 viewBox with organic pebble path, cubic stroke, and zero sparks",
    async (variant) => {
      reduceMotion = true;
      await render("idle", wisp({ variant }));
      const wrap = container.querySelector(".avatar-wrap")!;
      expect(wrap.classList.contains("avatar-wisp")).toBe(true);
      expect(wrap.getAttribute("data-variant")).toBe(variant);
      expect(wrap.getAttribute("data-shape")).toBeNull();
      expect(container.querySelector("svg")!.getAttribute("viewBox")).toBe("0 0 100 100");
      const core = container.querySelector(".avatar-wisp-core")!;
      expect(core.tagName.toLowerCase()).toBe("path");
      expect(core.getAttribute("d")).toMatch(/^M.* C.* Z$/);
      expect(container.querySelectorAll(".avatar-wisp-back path")).toHaveLength(0);
      expect(container.querySelector(".avatar-wisp-sparks")).toBeNull();
      const strokes = container.querySelectorAll(".avatar-wisp-front path");
      expect(strokes).toHaveLength(1);
      expect(strokes[0]!.getAttribute("d")).toMatch(/^M.* C/);
    },
  );

  it("renders smooth, tapered, sketch, and dotted stroke styles distinctly", async () => {
    reduceMotion = true;
    await render("idle", wisp({ strokeStyle: "smooth" }));
    const smoothPaths = [...container.querySelectorAll(".avatar-wisp-front path")];
    expect(smoothPaths).toHaveLength(1);
    expect(smoothPaths[0]!.getAttribute("fill")).toBe("none");
    expect(smoothPaths[0]!.getAttribute("d")).toMatch(/ C/);

    await render("idle", wisp({ strokeStyle: "tapered" }));
    const taperedPaths = [...container.querySelectorAll(".avatar-wisp-front path")];
    expect(taperedPaths).toHaveLength(1);
    expect(taperedPaths[0]!.getAttribute("fill")).not.toBe("none");
    expect(taperedPaths[0]!.getAttribute("d")?.endsWith("Z")).toBe(true);

    await render("idle", wisp({ strokeStyle: "sketch" }));
    const sketchPaths = [...container.querySelectorAll(".avatar-wisp-front path")];
    expect(sketchPaths).toHaveLength(2);
    expect(sketchPaths.every((path) => path.getAttribute("d")?.includes(" C"))).toBe(true);

    await render("idle", wisp({ strokeStyle: "dotted" }));
    const dottedPaths = [...container.querySelectorAll(".avatar-wisp-front path")];
    expect(dottedPaths).toHaveLength(1);
    expect(dottedPaths[0]!.getAttribute("stroke-dasharray")).toBe("0.1 8.8");
  });

  it("supports solid, soft, ring, and none pebble core styles plus custom inkColor", async () => {
    reduceMotion = true;
    expect(wispCoreStyles).toEqual(["solid", "soft", "ring", "none"]);

    await render("idle", wisp({ coreStyle: "solid", color: "#F4F4F4" }));
    const solid = container.querySelector(".avatar-wisp-core")!;
    expect(solid.tagName.toLowerCase()).toBe("path");
    expect(solid.getAttribute("fill")).toBe("#F4F4F4");
    expect(solid.getAttribute("stroke")).toBe("#cdcdcd");

    await render("idle", wisp({ coreStyle: "soft" }));
    expect(container.querySelector("defs radialGradient")).not.toBeNull();
    const soft = container.querySelector(".avatar-wisp-core")!;
    expect(soft.tagName.toLowerCase()).toBe("path");
    expect(soft.getAttribute("fill")).toMatch(/^url\(#wisp-core-/);
    expect(soft.getAttribute("transform")).toContain("scale(1.08)");

    await render("idle", wisp({ coreStyle: "ring" }));
    const ring = container.querySelector(".avatar-wisp-core")!;
    expect(ring.tagName.toLowerCase()).toBe("path");
    expect(ring.getAttribute("fill")).toBe("none");
    expect(ring.getAttribute("stroke")).toBe("#D97757");
    expect(ring.getAttribute("stroke-width")).toBe("3.8");

    await render("idle", wisp({ coreStyle: "none", inkColor: "#112233" }));
    expect(container.querySelector(".avatar-wisp-core")).toBeNull();
    const firstStroke = container.querySelector(".avatar-wisp-front path")!;
    expect(firstStroke.getAttribute("stroke")).toBe("#112233");
  });

  it("applies optical stroke thickening at small sizes and switches auto ink on dark surfaces", async () => {
    reduceMotion = true;
    try {
      document.documentElement.dataset.theme = "light";
      await render("idle", wisp({ color: "#D97757" }), { size: 24 });
      let stroke = container.querySelector(".avatar-wisp-front path")!;
      expect(Number(stroke.getAttribute("stroke-width"))).toBeCloseTo(5.8, 3);
      expect(stroke.getAttribute("stroke")).toBe("#141413");

      await render("idle", wisp({ color: "#D97757" }), { size: 40 });
      stroke = container.querySelector(".avatar-wisp-front path")!;
      expect(Number(stroke.getAttribute("stroke-width"))).toBeCloseTo(5.3, 3);

      await render("idle", wisp({ color: "#D97757" }), { size: 64 });
      stroke = container.querySelector(".avatar-wisp-front path")!;
      expect(Number(stroke.getAttribute("stroke-width"))).toBeCloseTo(5.0, 3);

      // Dark theme reactively switches terracotta auto ink to warm ivory via useDarkSurface(),
      // while pale pebbles stay charcoal.
      await act(async () => {
        document.documentElement.dataset.theme = "dark";
        await Promise.resolve();
      });
      expect(container.querySelector(".avatar-wisp-front path")!.getAttribute("stroke")).toBe(
        "#FAF9F5",
      );

      await render("idle", wisp({ color: "#FFE45C" }), { size: 64 });
      expect(container.querySelector(".avatar-wisp-front path")!.getAttribute("stroke")).toBe(
        "#141413",
      );
    } finally {
      await act(async () => {
        delete document.documentElement.dataset.theme;
      });
    }
  });

  it("draws optional wisp eyes across styles and happy arcs when done", async () => {
    reduceMotion = true;
    expect(wispEyes).toEqual(["none", "dots", "oval", "spark"]);

    await render("idle", wisp({ eyes: "none" }));
    expect(container.querySelector(".avatar-wisp-eyes")).toBeNull();

    await render("idle", wisp({ eyes: "dots" }));
    expect(container.querySelectorAll(".avatar-wisp-eyes circle")).toHaveLength(2);

    await render("idle", wisp({ eyes: "oval" }));
    expect(container.querySelectorAll(".avatar-wisp-eyes rect")).toHaveLength(2);

    await render("idle", wisp({ eyes: "spark" }));
    expect(container.querySelectorAll(".avatar-wisp-eyes path")).toHaveLength(2);

    await render("done", wisp({ eyes: "dots" }));
    expect(container.querySelectorAll(".avatar-wisp-eyes path")).toHaveLength(2);
    expect(container.querySelector(".avatar-wisp-eyes path")!.getAttribute("d")).toBe(
      "M-7 3 Q0 -8 7 3",
    );
  });

  it("falls back to loop for an unknown wisp variant and renders a held prop while working", async () => {
    reduceMotion = true;
    await render("idle", wisp({ variant: "loop" }));
    const loopSvg = svg();
    await render("idle", wisp({ variant: "galaxy" as never }));
    expect(svg()).toBe(loopSvg);

    await render("working", wisp({ variant: "orbit" }), { prop: "search" });
    expect(container.querySelector('.avatar-prop[data-prop="search"]')).not.toBeNull();
  });

  it("animates wisps during active states, stops on still/frozen states, and settles after failure", async () => {
    await render("working", wisp({ variant: "ribbon" }));
    const before = svg();
    await advance(0.5);
    expect(svg()).not.toBe(before);
    expect(frames.size).toBeGreaterThan(0);

    await render("failed", wisp({ variant: "ribbon" }));
    await advance(1.0);
    expect(frames.size).toBe(0);

    await render("working", wisp({ variant: "ribbon", vibe: "still" }));
    const stillSvg = svg();
    await advance(0.5);
    expect(svg()).toBe(stillSvg);
    expect(frames.size).toBe(0);

    await render("disconnected", wisp({ variant: "ribbon" }));
    expect(frames.size).toBe(0);
    expect(container.querySelector(".avatar-badge")).toBeNull();
  });
});

describe("geometric avatar upgrades", () => {
  it("renders flat, duotone, soft-3d, ink, and grain finishes", async () => {
    reduceMotion = true;
    expect(avatarFinishes).toEqual(["flat", "duotone", "soft-3d", "ink", "grain"]);

    await render("idle", shaped("blob", { finish: "duotone", accentColor: "#FF309B" }));
    expect(container.querySelector("defs linearGradient")).not.toBeNull();
    expect(container.querySelector(".avatar-body")!.getAttribute("fill")).toMatch(
      /^url\(#body-grad-/,
    );

    await render("idle", shaped("blob", { finish: "soft-3d" }));
    expect(container.querySelector("defs radialGradient")).not.toBeNull();
    expect(container.querySelector(".avatar-body")!.getAttribute("fill")).toMatch(
      /^url\(#body-3d-/,
    );
    expect(container.querySelector('path[d="M24 26 Q35 15 52 17"]')).not.toBeNull();

    await render("idle", shaped("blob", { finish: "ink" }));
    const outline = container.querySelector(".avatar-ink-outline")!;
    expect(outline.getAttribute("stroke-width")).toBe("3.2");

    await render("idle", shaped("blob", { finish: "grain" }));
    expect(container.querySelector("defs pattern")).not.toBeNull();
    expect(container.querySelector(".avatar-grain")!.getAttribute("fill")).toMatch(/^url\(#grain-/);
  });

  it.each(avatarPatterns.filter((p) => p !== "none"))(
    "renders clipped body pattern %s behind eyes",
    async (pattern) => {
      reduceMotion = true;
      await render("idle", shaped("blob", { pattern }));
      const patternNode = container.querySelector("svg g[clip-path] .avatar-pattern");
      expect(patternNode).not.toBeNull();
      expect(drawnEyes()).toHaveLength(2);
    },
  );

  it("renders all 10 eye styles including single cyclops eye, zero eyes for none, and custom eyeColor", async () => {
    reduceMotion = true;
    const paired: Eyes[] = ["oval", "round", "visor", "spark", "dots", "sleepy", "cat", "pixel"];
    for (const eyes of paired) {
      await render("idle", shaped("blob", { eyes, eyeColor: "#223344" }));
      expect(drawnEyes(), eyes).toHaveLength(2);
      expect(container.querySelector("svg g[clip-path] g[fill]")!.getAttribute("fill")).toBe(
        "#223344",
      );
    }

    await render("idle", shaped("blob", { eyes: "cyclops" }));
    const cyclopsEyes = drawnEyes();
    expect(cyclopsEyes).toHaveLength(1);
    expect(cyclopsEyes[0]!.x).toBeCloseTo(50, 5);

    await render("idle", shaped("blob", { eyes: "none" }));
    expect(drawnEyes()).toHaveLength(0);
  });

  it.each(avatarMouths.filter((m) => m !== "none"))(
    "renders %s mouth inside the face",
    async (mouth) => {
      reduceMotion = true;
      await render("idle", shaped("blob", { mouth }));
      expect(container.querySelector("svg g[clip-path] .avatar-mouth")).not.toBeNull();
    },
  );

  it("stacks headwear, eyewear, and flair simultaneously and preserves legacy accessory fallback", async () => {
    reduceMotion = true;
    for (const headwear of avatarHeadwear.filter((h) => h !== "none")) {
      await render("idle", shaped("blob", { headwear }));
      expect(
        container.querySelector(`.avatar-headwear[data-headwear="${headwear}"]`),
      ).not.toBeNull();
    }
    for (const eyewear of avatarEyewear.filter((e) => e !== "none")) {
      await render("idle", shaped("blob", { eyewear }));
      expect(container.querySelector(`.avatar-eyewear[data-eyewear="${eyewear}"]`)).not.toBeNull();
    }
    for (const flair of avatarFlairs.filter((f) => f !== "none")) {
      await render("idle", shaped("blob", { flair }));
      expect(
        container.querySelectorAll(
          ".avatar-flair-back path, .avatar-flair-front path, .avatar-flair-front circle",
        ).length,
      ).toBeGreaterThan(0);
    }

    // Stacked all at once: crown + monocle + sparkles + smile + blush
    await render(
      "idle",
      shaped("cat", {
        headwear: "crown",
        eyewear: "monocle",
        flair: "sparkles",
        mouth: "smile",
        pattern: "blush",
      }),
    );
    expect(container.querySelector('.avatar-headwear[data-headwear="crown"]')).not.toBeNull();
    expect(container.querySelector('.avatar-eyewear[data-eyewear="monocle"]')).not.toBeNull();
    expect(container.querySelector(".avatar-flair-front")).not.toBeNull();
    expect(container.querySelector(".avatar-mouth")).not.toBeNull();
    expect(container.querySelector(".avatar-blush")).not.toBeNull();

    // Legacy accessory fallback when headwear/eyewear are omitted
    await render("idle", shaped("blob", { accessory: "hat" }));
    expect(container.querySelector('.avatar-headwear[data-headwear="hat"]')).not.toBeNull();
    await render("idle", shaped("blob", { accessory: "glasses" }));
    expect(container.querySelector('.avatar-eyewear[data-eyewear="glasses"]')).not.toBeNull();

    // Explicit eyewear works on cyclops too (single centered lens)
    await render("idle", shaped("blob", { eyes: "cyclops", eyewear: "shades" }));
    expect(container.querySelectorAll('.avatar-eyewear[data-eyewear="shades"] > g')).toHaveLength(
      1,
    );
  });

  it("holds completely still when vibe is still", async () => {
    await render("working", shaped("blob", { vibe: "still" }));
    const frozen = svg();
    await advance(1);
    expect(svg()).toBe(frozen);
    expect(frames.size).toBe(0);
  });
});

describe("interactive tap-to-boop", () => {
  it("preserves role=img by default and switches to accessible button with click/keyboard boop when interactive", async () => {
    await render("idle", shaped("blob"));
    const nonInteractive = container.querySelector(".avatar-wrap")!;
    expect(nonInteractive.getAttribute("role")).toBe("img");
    expect(nonInteractive.getAttribute("data-interactive")).toBeNull();
    expect(nonInteractive.getAttribute("tabindex")).toBeNull();

    // After failed settles, animation stops; interactive click restarts it for the boop.
    await render("failed", shaped("blob"), { interactive: true });
    await advance(1.0);
    expect(frames.size).toBe(0);

    const wrap = container.querySelector<HTMLSpanElement>(".avatar-wrap")!;
    expect(wrap.getAttribute("role")).toBe("button");
    expect(wrap.getAttribute("tabindex")).toBe("0");
    expect(wrap.getAttribute("data-interactive")).toBe("true");
    expect(wrap.getAttribute("aria-label")).toBe("Ranch hand: Failed");

    const beforeClick = container
      .querySelector(".avatar-body")!
      .parentElement!.getAttribute("transform");
    await act(async () => {
      wrap.click();
    });
    expect(frames.size).toBeGreaterThan(0);
    await advance(0.08);
    const midBoop = container
      .querySelector(".avatar-body")!
      .parentElement!.getAttribute("transform");
    expect(midBoop).not.toBe(beforeClick);

    // Boop settles cleanly after 0.65s and stops animating again.
    await advance(0.75);
    expect(frames.size).toBe(0);

    // Space key also triggers boop on geometric avatar.
    await act(async () => {
      wrap.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
    });
    expect(frames.size).toBeGreaterThan(0);
    await advance(0.75);
    expect(frames.size).toBe(0);

    // Keyboard Space/Enter also triggers boop on a wisp avatar, hopping the pebble and stroke.
    await render(
      "failed",
      { mode: "wisp", variant: "loop", color: "#D97757", seed: 12 },
      { interactive: true },
    );
    await advance(1.0);
    expect(frames.size).toBe(0);
    const wispCoreBefore = container.querySelector(".avatar-wisp-core")!.getAttribute("d");
    await act(async () => {
      wrap.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(frames.size).toBeGreaterThan(0);
    await advance(0.08);
    expect(container.querySelector(".avatar-wisp-core")!.getAttribute("d")).not.toBe(
      wispCoreBefore,
    );
    await advance(0.75);
    expect(frames.size).toBe(0);
  });

  it("plays the boop when the next frame is stamped just before the tap", async () => {
    await render("failed", shaped("blob"), { interactive: true });
    await advance(1);
    const transform = () =>
      container.querySelector(".avatar-body")!.parentElement!.getAttribute("transform");
    const settled = transform();
    now += 5;
    await act(async () => container.querySelector<HTMLElement>(".avatar-wrap")!.click());
    now -= 5 + 1000 / 60;
    await advance(1 / 60);
    now += 5;
    await advance(0.1);
    expect(transform()).not.toBe(settled);
  });

  it("renders as a plain image and skips boop motion when reduced motion, still vibe, or portrait disables interaction", async () => {
    // Portrait bots never expose a do-nothing boop button.
    await render(
      "idle",
      { mode: "portrait", src: "/api/files/p", origin: "uploaded" },
      { interactive: true },
    );
    let wrap = container.querySelector<HTMLSpanElement>(".avatar-wrap")!;
    expect(wrap.getAttribute("role")).toBe("img");
    expect(wrap.getAttribute("tabindex")).toBeNull();
    expect(wrap.dataset.interactive).toBeUndefined();

    // Still vibe disables interactive boop role as well.
    await render("idle", shaped("blob", { vibe: "still" }), { interactive: true });
    wrap = container.querySelector<HTMLSpanElement>(".avatar-wrap")!;
    expect(wrap.getAttribute("role")).toBe("img");
    expect(wrap.getAttribute("tabindex")).toBeNull();

    // Reduced motion keeps the avatar as a plain image and runs no boop frames.
    await render("idle", shaped("blob"), { interactive: true, reducedMotion: true });
    wrap = container.querySelector<HTMLSpanElement>(".avatar-wrap")!;
    expect(wrap.getAttribute("role")).toBe("img");
    expect(wrap.getAttribute("tabindex")).toBeNull();
    const before = svg();
    await act(async () => {
      wrap.click();
    });
    await advance(0.2);
    expect(svg()).toBe(before);
    expect(frames.size).toBe(0);
  });

  it("drops idle wisps to the slow idle cadence after settling and reuses stroke DOM nodes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await render(
      "idle",
      { mode: "wisp", variant: "loop", color: "#D97757", seed: 12 },
      { size: 64 },
    );
    const strokeNode = container.querySelector(".avatar-wisp-front path");
    expect(strokeNode).not.toBeNull();
    // Settle past the 0.7 s entry window into slow idle cadence.
    await advance(0.8);
    expect(frames.size).toBe(0);
    // 30 ms is shorter than IDLE_FRAME_MS (83 ms), so the wisp stays asleep.
    await act(async () => {
      vi.advanceTimersByTime(30);
    });
    expect(frames.size).toBe(0);
    // Past 83 ms, it wakes up for one slow idle frame and updates the same DOM node in place.
    const beforeD = strokeNode!.getAttribute("d");
    await act(async () => {
      vi.advanceTimersByTime(60);
    });
    expect(frames.size).toBe(1);
    now += 90;
    const queued = [...frames.values()];
    frames = new Map();
    await act(async () => queued.forEach((callback) => callback(now)));
    const afterNode = container.querySelector(".avatar-wisp-front path");
    expect(afterNode).toBe(strokeNode);
    expect(afterNode!.getAttribute("d")).not.toBe(beforeD);
  });
});

describe("avatar observer and listener hygiene", () => {
  it("skips creating an IntersectionObserver for static avatars", async () => {
    reduceMotion = true;
    await render("working", shaped("blob"));
    expect(observerInstances).toBe(0);

    reduceMotion = false;
    await render("idle", { mode: "portrait", src: "/api/files/portrait" } as AvatarConfig);
    expect(observerInstances).toBe(0);

    await render("disconnected", shaped("blob"));
    expect(observerInstances).toBe(0);

    await render("interrupted", shaped("blob"));
    expect(observerInstances).toBe(0);

    await render("working", shaped("blob", { vibe: "still" }));
    expect(observerInstances).toBe(0);
  });

  it("shares one IntersectionObserver across animated avatars and disconnects when all unmount", async () => {
    await act(async () =>
      root.render(
        createElement(
          "div",
          null,
          createElement(Avatar, { state: "working", size: 48, name: "One" }),
          createElement(Avatar, { state: "thinking", size: 48, name: "Two" }),
          createElement(Avatar, { state: "idle", size: 48, name: "Three" }),
        ),
      ),
    );
    expect(observerInstances).toBe(1);
    expect(observedTargets.size).toBe(3);

    act(() => root.unmount());
    expect(observerDisconnects).toBe(1);
  });

  it("shares one reduced-motion matchMedia listener across avatars and reacts to changes", async () => {
    const listeners = new Set<() => void>();
    let added = 0;
    let removed = 0;
    vi.stubGlobal("matchMedia", (query: string) => ({
      media: query,
      matches: reduceMotion && query === "(prefers-reduced-motion: reduce)",
      addEventListener: (_type: string, fn: () => void) => {
        if (query === "(prefers-reduced-motion: reduce)") {
          added++;
          listeners.add(fn);
        }
      },
      removeEventListener: (_type: string, fn: () => void) => {
        if (query === "(prefers-reduced-motion: reduce)") {
          removed++;
          listeners.delete(fn);
        }
      },
    }));
    await act(async () =>
      root.render(
        createElement(
          "div",
          null,
          createElement(Avatar, { state: "working", size: 48, name: "One" }),
          createElement(Avatar, { state: "working", size: 48, name: "Two" }),
        ),
      ),
    );
    expect(added).toBe(1);
    expect(frames.size).toBeGreaterThan(0);

    reduceMotion = true;
    await act(async () => {
      for (const fn of listeners) fn();
    });
    expect(frames.size).toBe(0);

    act(() => root.unmount());
    expect(removed).toBe(1);
  });

  it("draws nothing again when its parent renders with the same avatar", async () => {
    const parent = () =>
      root.render(
        createElement(
          "div",
          { title: `${Math.random()}` },
          createElement(Avatar, { state: "idle", size: 48, name: "One" }),
        ),
      );
    await act(async () => parent());
    const drawn = [...container.querySelectorAll("svg, svg *")];
    expect(drawn.length).toBeGreaterThan(0);
    const before = drawn.map(renderedProps);
    await act(async () => parent());
    expect(drawn.filter((element, index) => renderedProps(element) !== before[index])).toEqual([]);
  });

  it("falls back to the default geometric face when a portrait fails, recovers on a new src, and retries on online", async () => {
    await render("idle", {
      mode: "portrait",
      src: "/api/files/broken-portrait",
      origin: "uploaded",
    });
    const img = container.querySelector("img.avatar-portrait")!;
    expect(img).not.toBeNull();
    expect(container.querySelector("svg.avatar-svg")).toBeNull();

    // Failing to load swaps in the default geometric face while keeping the portrait ring.
    await act(async () => {
      img.dispatchEvent(new Event("error"));
    });
    expect(container.querySelector("img.avatar-portrait")).toBeNull();
    expect(container.querySelector(".avatar-ring")).not.toBeNull();
    expect(container.querySelector("svg.avatar-svg .avatar-body")).not.toBeNull();

    // Coming back online retries loading the same portrait URL.
    await act(async () => {
      window.dispatchEvent(new Event("online"));
    });
    const retried = container.querySelector<HTMLImageElement>("img.avatar-portrait");
    expect(retried).not.toBeNull();
    expect(retried?.getAttribute("src")).toBe("/api/files/broken-portrait");
    expect(retried?.style.display).not.toBe("none");

    // Failing again and receiving a new src immediately shows the new image.
    await act(async () => {
      retried!.dispatchEvent(new Event("error"));
    });
    expect(container.querySelector("img.avatar-portrait")).toBeNull();

    await render("idle", {
      mode: "portrait",
      src: "/api/files/fresh-portrait",
      origin: "uploaded",
    });
    const fresh = container.querySelector<HTMLImageElement>("img.avatar-portrait");
    expect(fresh).not.toBeNull();
    expect(fresh?.getAttribute("src")).toBe("/api/files/fresh-portrait");
    expect(fresh?.style.display).not.toBe("none");
  });
});
