import {
  memo,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { stateLabels } from "../shared/activity-sentence";
import {
  wispVariants,
  type ActivityState,
  type Avatar as AvatarConfig,
  type AvatarShape,
  type Eyes,
} from "../shared/types";
import {
  FACE_RADIUS,
  IDLE_FRAME_MS,
  animatesAt,
  applyVibePose,
  approach,
  avatarPose,
  bodyEdge,
  boopScale,
  expressionFor,
  faceInk,
  frozenStates,
  idleQuietAt,
  motionClock,
  orbitArcs,
  perspective,
  pitchEyes,
  popIn,
  project,
  propMotion,
  ringOffset,
  smoothstep,
  soloPlan,
  tickMarks,
  vibeTempo,
  type AvatarProp,
  type Expression,
  type MotionPlan,
} from "./avatar-motion";
import {
  defaultWispInk,
  deriveAccentColor,
  deriveHighlightColor,
  deriveShadowColor,
  effectiveEyewear,
  effectiveHeadwear,
  vibeConfig,
} from "./avatar-style";
import {
  cubicPathToSvgPath,
  flairStrokes,
  pointsToSvgPath,
  taperedRibbonPolygon,
  wispFrame,
  type WispSpark,
  type WispStroke,
} from "./avatar-wisp";
import { avatarConductor } from "./avatar-conductor";
import { startFrames } from "./avatar-frames";
import "./avatar.css";
import { shapes } from "./avatar-shapes";

export { stateLabels };
export const avatarColors = [
  "#1084FE",
  "#FF6700",
  "#00BCA6",
  "#FF263C",
  "#FF309B",
  "#9159FE",
  "#FF9800",
  "#97683D",
  "#292929",
];
export const defaultAvatar: Extract<AvatarConfig, { mode: "geometric" }> = {
  mode: "geometric",
  shape: "blob",
  color: "#1084FE",
  eyes: "oval",
  accessory: "none",
};

const SPARK_PATH = "M0 -10 L3.2 -3.2 L10 0 L3.2 3.2 L0 10 L-3.2 3.2 L-10 0 L-3.2 -3.2Z";
const HAPPY_EYE_PATH = "M-7 3 Q0 -8 7 3";
const BOOP_DURATION = 0.65;

/**
 * A shape's outline and face. A shape this release does not have still draws, as the blob: one a
 * newer release saved, or anything else assistant metadata holds, such as the name of a property
 * every object inherits.
 */
const artOf = (shape: AvatarShape) => (Object.hasOwn(shapes, shape) ? shapes[shape] : shapes.blob);
/** Half the width of each eye style at full size, in avatar units. */
const eyeHalfWidths: Record<Eyes, number> = {
  oval: 5.5,
  round: 7.5,
  visor: 10,
  spark: 10,
  dots: 4.5,
  sleepy: 8,
  cat: 7.5,
  pixel: 6,
  cyclops: 14,
  none: 0,
};
const trailColors = ["#ff729d", "#85bcfb", "#b790fc", "#92d899"];
const trailOrbits = [
  [58, 13, -0.24],
  [56, 16, 0.16],
  [60, 11, 0.38],
  [54, 18, -0.48],
] as const;

function isDarkThemeActive(): boolean {
  if (typeof document === "undefined") return false;
  const theme = document.documentElement.dataset.theme;
  if (theme === "dark") return true;
  if (theme === "light") return false;
  if (theme === "system") {
    return (
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-color-scheme: dark)").matches
    );
  }
  return false;
}

const darkThemeListeners = new Set<() => void>();
let darkThemeCleanup: (() => void) | null = null;

function subscribeDarkTheme(listener: () => void): () => void {
  darkThemeListeners.add(listener);
  if (darkThemeListeners.size === 1 && typeof document !== "undefined") {
    const notify = () => {
      for (const fn of darkThemeListeners) fn();
    };
    const observer = typeof MutationObserver !== "undefined" ? new MutationObserver(notify) : null;
    observer?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    const media =
      typeof window !== "undefined" && typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-color-scheme: dark)")
        : null;
    media?.addEventListener("change", notify);
    darkThemeCleanup = () => {
      observer?.disconnect();
      media?.removeEventListener("change", notify);
    };
  }
  return () => {
    darkThemeListeners.delete(listener);
    if (darkThemeListeners.size === 0 && darkThemeCleanup) {
      darkThemeCleanup();
      darkThemeCleanup = null;
    }
  };
}

/** Tracks whether the active app surface is dark (`data-theme="dark"` or system dark). */
export function useDarkSurface(): boolean {
  return useSyncExternalStore(subscribeDarkTheme, isDarkThemeActive, () => false);
}

function wispOpticalScale(size: number): number {
  if (size <= 28) return 1.16;
  if (size <= 44) return 1.06;
  return 1;
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

const reducedMotionListeners = new Set<() => void>();
let reducedMotionCleanup: (() => void) | null = null;

function subscribeReducedMotion(listener: () => void): () => void {
  reducedMotionListeners.add(listener);
  if (
    reducedMotionListeners.size === 1 &&
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function"
  ) {
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    const notify = () => {
      for (const fn of reducedMotionListeners) fn();
    };
    media.addEventListener("change", notify);
    reducedMotionCleanup = () => {
      media.removeEventListener("change", notify);
    };
  }
  return () => {
    reducedMotionListeners.delete(listener);
    if (reducedMotionListeners.size === 0 && reducedMotionCleanup) {
      reducedMotionCleanup();
      reducedMotionCleanup = null;
    }
  };
}

function useReducedMotionPref(force = false) {
  const prefers = useSyncExternalStore(subscribeReducedMotion, prefersReducedMotion, () => false);
  return force || prefers;
}

type VisibilityListener = (visible: boolean) => void;
const visibilityListeners = new WeakMap<Element, VisibilityListener>();
let sharedVisibilityObserver: IntersectionObserver | null = null;
let observedCount = 0;

function observeVisibility(element: Element, listener: VisibilityListener): () => void {
  if (typeof IntersectionObserver === "undefined") return () => {};
  if (!sharedVisibilityObserver) {
    sharedVisibilityObserver = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        const notify = visibilityListeners.get(entry.target);
        notify?.(entry.isIntersecting);
      }
    });
  }
  const observer = sharedVisibilityObserver;
  visibilityListeners.set(element, listener);
  observedCount++;
  observer.observe(element);
  return () => {
    visibilityListeners.delete(element);
    observer.unobserve?.(element);
    observedCount = Math.max(0, observedCount - 1);
    if (observedCount === 0 && sharedVisibilityObserver === observer) {
      observer.disconnect();
      sharedVisibilityObserver = null;
    }
  };
}

/** Trails from the current pose, or residual trails still sweeping after a change. */
function trailsAt(
  pose: { trails: number; sweep: number },
  t: number,
  carry: number,
  carrySweep: number,
) {
  const residual = carry * (1 - smoothstep(t / 0.6));
  return pose.trails >= residual
    ? { level: pose.trails, sweep: pose.sweep }
    : { level: residual, sweep: carrySweep + t * 7 };
}

const morphTargets = (state: ActivityState) => ({
  bang: state === "blocked" ? 1 : 0,
});

/**
 * Who the conductor sees. A bot's ID wins over its name, because two bots can share a name and
 * must still move independently; an avatar with neither counts as its own bot.
 */
export function motionOwner(botId: string | undefined, name: string | undefined, instance: string) {
  return botId !== undefined
    ? `bot:${botId}`
    : name !== undefined
      ? `name:${name}`
      : `avatar-${instance}`;
}

function renderWispStrokes(
  strokes: readonly WispStroke[],
  strokeColor: string,
  prefix: string,
  widthScale = 1,
) {
  const nodes: React.ReactElement[] = [];
  for (let slot = 0; slot < strokes.length; slot++) {
    const stroke = strokes[slot];
    if (!stroke) continue;
    const scaledWidth = stroke.width * widthScale;
    if (stroke.taper) {
      const poly = taperedRibbonPolygon(stroke.points, scaledWidth);
      if (poly.length === 0) continue;
      const d = pointsToSvgPath(poly, true);
      nodes.push(
        <path key={`${prefix}:taper:${slot}`} d={d} fill={strokeColor} opacity={stroke.opacity} />,
      );
      continue;
    }
    const d = stroke.cubic
      ? cubicPathToSvgPath(stroke.cubic)
      : pointsToSvgPath(stroke.points, stroke.closed);
    const dash = stroke.dashed ? (stroke.dash ?? [0.1, 8.8]) : undefined;
    const dashArray = dash
      ? widthScale === 1
        ? dash.join(" ")
        : `${dash[0]} ${(dash[1] * widthScale).toFixed(2)}`
      : undefined;
    nodes.push(
      <path
        key={`${prefix}:stroke:${slot}`}
        d={d}
        fill="none"
        stroke={strokeColor}
        strokeWidth={scaledWidth}
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeDasharray={dashArray}
        opacity={stroke.opacity}
      />,
    );
  }
  return nodes;
}

function renderSparks(
  sparks: readonly WispSpark[],
  starFill: string,
  dotFill: string,
  prefix: string,
) {
  const nodes: React.ReactElement[] = [];
  for (let slot = 0; slot < sparks.length; slot++) {
    const spark = sparks[slot];
    if (!spark) continue;
    const x = spark.x.toFixed(2);
    const y = spark.y.toFixed(2);
    const r = spark.r.toFixed(2);
    const key = `${prefix}:${spark.kind ?? "dot"}:${slot}`;
    nodes.push(
      spark.kind === "star" ? (
        <path
          key={key}
          d={SPARK_PATH}
          fill={starFill}
          opacity={spark.opacity}
          transform={`translate(${x} ${y}) scale(${(spark.r / 10).toFixed(3)})`}
        />
      ) : (
        <circle key={key} cx={x} cy={y} r={r} fill={dotFill} opacity={spark.opacity} />
      ),
    );
  }
  return nodes;
}

export const Avatar = memo(function Avatar({
  avatar = defaultAvatar,
  state = "idle",
  size = 48,
  name,
  botId,
  reducedMotion = false,
  showState = false,
  offline = false,
  prop,
  interactive = false,
}: {
  avatar?: AvatarConfig | undefined;
  state?: ActivityState | undefined;
  size?: number | undefined;
  name?: string | undefined;
  botId?: string | undefined;
  reducedMotion?: boolean | undefined;
  showState?: boolean | undefined;
  offline?: boolean | undefined;
  /** A tool to hold while working, such as a magnifying glass during a search. */
  prop?: AvatarProp | undefined;
  /** When true, clicking or pressing Enter/Space triggers a playful elastic boop. */
  interactive?: boolean | undefined;
}) {
  const wrapper = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(true);
  const [boopTick, setBoopTick] = useState(0);
  const [failedPortraitSrc, setFailedPortraitSrc] = useState<string | null>(null);
  const portraitSrc = avatar.mode === "portrait" ? avatar.src : "";
  const portraitFailed =
    avatar.mode === "portrait" && !!portraitSrc && failedPortraitSrc === portraitSrc;
  useEffect(() => {
    if (!portraitFailed) return;
    const retry = () => setFailedPortraitSrc(null);
    window.addEventListener("online", retry);
    return () => window.removeEventListener("online", retry);
  }, [portraitFailed]);
  const reduce = useReducedMotionPref(reducedMotion);
  const darkSurface = useDarkSurface();
  const id = useId().replace(/:/g, "");
  const label = name ?? "Assistant";
  const statusLabel = state === "disconnected" && offline ? "Offline" : stateLabels[state];
  const owner = motionOwner(botId, name, id);
  const vibe = avatar.mode === "portrait" ? undefined : avatar.vibe;
  const vibeSettings = vibeConfig(vibe);
  const needsVisibility = !(
    reduce ||
    avatar.mode === "portrait" ||
    frozenStates.includes(state) ||
    vibeSettings.still
  );
  useEffect(() => {
    const element = wrapper.current;
    if (!needsVisibility || !element) return;
    return observeVisibility(element, setVisible);
  }, [needsVisibility]);
  const initialClock = {
    state,
    since: 0,
    /** Whether `since` marks a state change rather than the mount. */
    entered: false,
    plan: soloPlan,
    elapsed: 0,
    level: 0,
    sweep: 0,
    carry: 0,
    carrySweep: 0,
    now: 0,
    prop,
    propSince: 0,
    boopAt: null as number | null,
  };
  const [snapshot, setSnapshot] = useState(() => ({
    motion: initialClock,
    expression: expressionFor(state, 0),
    morph: morphTargets(state),
  }));
  // Mutable animation clock. Only commit-phase effects and frame callbacks write
  // it, so an interrupted or replayed render never disturbs the running motion.
  const motion = useRef(initialClock);
  const expression = useRef<Expression>(expressionFor(state, 0));
  const morph = useRef(morphTargets(state));
  const still =
    reduce ||
    !visible ||
    avatar.mode === "portrait" ||
    frozenStates.includes(state) ||
    vibeSettings.still;
  useLayoutEffect(() => {
    const now = performance.now();
    if (motion.current.since === 0) {
      motion.current = { ...motion.current, since: now, now, propSince: now };
    }
    if (motion.current.prop === prop) return;
    motion.current = { ...motion.current, prop, propSince: now };
  }, [prop]);
  useLayoutEffect(() => {
    const clock = motion.current;
    if (clock.state === state) return;
    // Keep residual trails sweeping while the next state settles in.
    motion.current = {
      ...clock,
      state,
      since: performance.now(),
      entered: true,
      elapsed: 0,
      carry: clock.level,
      carrySweep: clock.sweep,
    };
  }, [state]);
  useEffect(() => {
    if (still) {
      expression.current = expressionFor(state, Infinity);
      morph.current = morphTargets(state);
      motion.current = {
        ...motion.current,
        elapsed: 0,
        level: 0,
        sweep: 0,
        carry: 0,
        carrySweep: 0,
        boopAt: null,
      };
      setSnapshot({
        motion: motion.current,
        expression: expression.current,
        morph: morph.current,
      });
      return;
    }
    let last = performance.now();
    return startFrames({
      advance: (now) => {
        const dt = Math.min(Math.max(0, (now - last) / 1000), 0.05);
        last = now;
        const clock = motion.current;
        const cue = avatarConductor.cue(
          owner,
          state,
          clock.since / 1000,
          clock.entered,
          !!clock.prop,
          now / 1000,
        );
        // The conductor keeps changing its own plan, so each frame draws from a copy.
        const plan: MotionPlan = { ...cue.plan, tempo: vibeTempo(cue.plan.tempo, vibe) };
        const t = Math.max(0, now / 1000 - cue.since);
        const boopAge = clock.boopAt !== null ? (now - clock.boopAt) / 1000 : undefined;
        // A frame can be stamped just before the tap that asked for it, so a negative age still counts.
        const booping = boopAge !== undefined && boopAge < BOOP_DURATION;
        const nextBoopAt = booping ? clock.boopAt : null;

        if (avatar.mode === "wisp") {
          motion.current = { ...clock, elapsed: t, now, plan, boopAt: nextBoopAt };
          const wispAnimating = state === "failed" ? t < 0.65 : !frozenStates.includes(state);
          if (!wispAnimating && !booping) return null;
          const settling = t < 0.7;
          return state === "idle" && !settling && !booping ? IDLE_FRAME_MS : size >= 56 ? 0 : 24;
        }

        const trail = trailsAt(
          avatarPose(state, t, false, clock.prop, plan),
          t,
          clock.carry,
          clock.carrySweep,
        );
        motion.current = { ...clock, elapsed: t, now, plan, ...trail, boopAt: nextBoopAt };
        expression.current = approach(expression.current, expressionFor(state, t, plan), dt);
        const targets = morphTargets(state);
        const k = 1 - Math.exp(-dt / 0.13);
        morph.current = {
          bang: morph.current.bang + (targets.bang - morph.current.bang) * k,
        };
        const settling = Math.abs(targets.bang - morph.current.bang) > 0.002 || t < 0.7;
        if (!animatesAt(state, t, plan) && !settling && !booping) return null;
        return state === "idle" &&
          !settling &&
          !booping &&
          idleQuietAt(t, plan, (IDLE_FRAME_MS + 20) / 1000)
          ? IDLE_FRAME_MS
          : size >= 56
            ? 0
            : 24;
      },
      commit: () =>
        setSnapshot({
          motion: motion.current,
          expression: expression.current,
          morph: morph.current,
        }),
    });
  }, [state, still, size, owner, avatar.mode, vibe, boopTick]);

  const triggerBoop = () => {
    if (reduce || still) return;
    const now = performance.now();
    motion.current = { ...motion.current, boopAt: now, now };
    setBoopTick((tick) => tick + 1);
    setSnapshot((prev) => ({ ...prev, motion: motion.current }));
  };

  // A state that has not committed yet renders from its first frame.
  const clock = snapshot.motion;
  const fresh = clock.state !== state;
  const t = still || fresh ? 0 : clock.elapsed;
  const plan = still || fresh ? soloPlan : clock.plan;
  const held = state === "working" && avatar.mode !== "portrait" ? prop : undefined;
  const rawBoopAge =
    !still && clock.boopAt !== null ? (clock.now - clock.boopAt) / 1000 : undefined;
  const activeBoopAge =
    rawBoopAge !== undefined && rawBoopAge >= 0 && rawBoopAge < BOOP_DURATION
      ? rawBoopAge
      : undefined;

  // A held prop pops in when the assistant starts a new kind of tool.
  const propAge = still ? 1 : clock.prop !== prop ? 0 : (clock.now - clock.propSince) / 1000;
  const heldProp = held && (
    <g className="avatar-prop" data-prop={held} opacity={smoothstep(propAge / 0.2)}>
      <PropArt prop={held} t={motionClock(t, plan)} grow={popIn(propAge / 0.4)} />
    </g>
  );

  // A portrait's ring turns at this bot's own offset and pace.
  const ring = avatar.mode === "portrait" ? ringOffset(owner) : null;
  // A lost connection is the app's state, said once by the connection notice: its assistants only dim.
  const badge =
    state !== "disconnected" &&
    (avatar.mode === "portrait"
      ? state !== "idle" && state !== "thinking" && state !== "working"
      : ["failed", "interrupted", "done"].includes(state));

  const canBoop = interactive && avatar.mode !== "portrait" && !still;
  const interactiveProps = canBoop
    ? {
        role: "button" as const,
        tabIndex: 0,
        "data-interactive": "true",
        onClick: triggerBoop,
        onKeyDown: (event: React.KeyboardEvent<HTMLSpanElement>) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            triggerBoop();
          }
        },
      }
    : {
        role: "img" as const,
      };

  const renderWispSvg = () => {
    if (avatar.mode !== "wisp") return null;
    const variant = (wispVariants as readonly string[]).includes(avatar.variant)
      ? avatar.variant
      : "loop";
    const strokeStyle = avatar.strokeStyle ?? "smooth";
    const coreStyle = avatar.coreStyle ?? "solid";
    const wispEyeStyle = avatar.eyes ?? "none";
    const hasEyes = wispEyeStyle !== "none";
    const wispInk = avatar.inkColor ?? defaultWispInk(avatar.color, darkSurface);
    const wispEdge = bodyEdge(avatar.color);
    const opticalScale = wispOpticalScale(size);
    const frame = wispFrame({
      variant,
      seed: avatar.seed ?? 0,
      state,
      t,
      still,
      strokeStyle,
      vibe: avatar.vibe,
      boopAge: activeBoopAge,
      hasEyes,
    });
    const corePathD = cubicPathToSvgPath(frame.core.contour);
    const softTransform = `translate(${frame.core.cx.toFixed(2)} ${frame.core.cy.toFixed(2)}) scale(1.08) translate(${(-frame.core.cx).toFixed(2)} ${(-frame.core.cy).toFixed(2)})`;
    const wispEyeInk =
      coreStyle === "solid" || coreStyle === "soft" ? faceInk(avatar.color) : wispInk;
    const eyeSpacing = 7.5 * (frame.core.rx / 33.5);
    const wispEyeScale = (frame.core.rx / 33.5) * 0.88 * frame.eyeOffset.scale;
    const eyeBlink = Math.max(frame.eyeOffset.blink, 0.08);
    const dotSparkFill = wispEdge ? wispInk : avatar.color;

    return (
      <svg viewBox="0 0 100 100" aria-hidden="true" className="avatar-svg">
        {coreStyle === "soft" && (
          <defs>
            <radialGradient id={`wisp-core-${id}`} cx="42%" cy="38%" r="58%">
              <stop offset="0%" stopColor={deriveHighlightColor(avatar.color)} stopOpacity="0.98" />
              <stop offset="58%" stopColor={avatar.color} stopOpacity="0.88" />
              <stop offset="100%" stopColor={avatar.color} stopOpacity="0" />
            </radialGradient>
          </defs>
        )}
        <g
          className="avatar-wisp-scene"
          transform={frame.shakeX ? `translate(${frame.shakeX.toFixed(2)} 0)` : undefined}
        >
          <g className="avatar-wisp-back">
            {renderWispStrokes(frame.backStrokes, wispInk, "wisp-back", opticalScale)}
          </g>
          {coreStyle === "solid" && (
            <path
              className="avatar-wisp-core"
              d={corePathD}
              fill={avatar.color}
              stroke={wispEdge ?? undefined}
              strokeWidth={wispEdge ? 2.2 : undefined}
              opacity={frame.core.opacity}
            />
          )}
          {coreStyle === "soft" && (
            <path
              className="avatar-wisp-core"
              d={corePathD}
              transform={softTransform}
              fill={`url(#wisp-core-${id})`}
              opacity={frame.core.opacity}
            />
          )}
          {coreStyle === "ring" && (
            <path
              className="avatar-wisp-core"
              d={corePathD}
              fill="none"
              stroke={avatar.color}
              strokeWidth="3.8"
              strokeLinecap="round"
              strokeLinejoin="round"
              opacity={frame.core.opacity}
            />
          )}
          {hasEyes && (
            <g className="avatar-wisp-eyes" opacity={frame.core.opacity}>
              {[-1, 1].map((direction) => {
                const ex = frame.core.cx + frame.eyeOffset.x + direction * eyeSpacing;
                const ey = frame.core.cy + frame.eyeOffset.y;
                if (frame.eyeOffset.happy > 0.5) {
                  return (
                    <path
                      key={direction}
                      d={HAPPY_EYE_PATH}
                      fill="none"
                      stroke={wispEyeInk}
                      strokeWidth="4.5"
                      strokeLinecap="round"
                      transform={`translate(${ex.toFixed(2)} ${ey.toFixed(2)}) scale(${(wispEyeScale * 0.52).toFixed(3)})`}
                    />
                  );
                }
                return (
                  <g
                    key={direction}
                    transform={`translate(${ex.toFixed(2)} ${ey.toFixed(2)}) scale(${wispEyeScale.toFixed(3)} ${(wispEyeScale * eyeBlink).toFixed(3)})`}
                  >
                    {wispEyeStyle === "dots" && <circle r="3.4" fill={wispEyeInk} />}
                    {wispEyeStyle === "oval" && (
                      <rect
                        x="-3.4"
                        y="-6.2"
                        width="6.8"
                        height="12.4"
                        rx="3.4"
                        fill={wispEyeInk}
                      />
                    )}
                    {wispEyeStyle === "spark" && (
                      <path d={SPARK_PATH} fill={wispEyeInk} transform="scale(0.6)" />
                    )}
                  </g>
                );
              })}
            </g>
          )}
          <g className="avatar-wisp-front">
            {renderWispStrokes(frame.frontStrokes, wispInk, "wisp-front", opticalScale)}
          </g>
          {frame.sparks.length > 0 && (
            <g className="avatar-wisp-sparks">
              {renderSparks(frame.sparks, wispInk, dotSparkFill, "wisp-spark")}
            </g>
          )}
        </g>
        {heldProp}
      </svg>
    );
  };

  const renderGeometricSvg = () => {
    const rawPose = avatarPose(state, t, still, held, plan);
    const vibePose = applyVibePose(rawPose, vibe);
    const boop = still ? { scaleX: 1, scaleY: 1, lift: 0 } : boopScale(activeBoopAge);
    const pose = {
      ...vibePose,
      scaleX: vibePose.scaleX * boop.scaleX,
      scaleY: vibePose.scaleY * boop.scaleY,
      lift: vibePose.lift + boop.lift,
    };
    const { level: trailLevel, sweep } = still
      ? { level: 0, sweep: 0 }
      : fresh
        ? trailsAt(rawPose, 0, clock.level, clock.sweep)
        : trailsAt(rawPose, t, clock.carry, clock.carrySweep);
    const face = still ? expressionFor(state, Infinity) : snapshot.expression;
    const { bang } = still ? morphTargets(state) : snapshot.morph;
    const symbolic = bang;

    const geo = avatar.mode === "geometric" ? avatar : defaultAvatar;
    const color = geo.color;
    const eyes = geo.eyes;
    const finish = geo.finish ?? "flat";
    const pattern = geo.pattern ?? "none";
    const mouth = geo.mouth ?? "none";
    const headwear = effectiveHeadwear(geo);
    const eyewear = effectiveEyewear(geo);
    const flair = geo.flair ?? "none";
    const accent = geo.accentColor ?? deriveAccentColor(color);
    const highlight = deriveHighlightColor(color);
    const shadow = deriveShadowColor(color);
    const art = artOf(geo.shape);
    const anchor = art.face;
    const bodyPath = art.path;
    const ink = faceInk(color);
    const eyeInk = geo.eyeColor ?? ink;
    const edge = bodyEdge(color);
    const eyeScale = anchor.scale;
    const faceX = anchor.cx ?? 50;
    // The face turns on a sphere as wide as the part it sits on, and a glance travels in proportion.
    const faceRadius = anchor.radius ?? FACE_RADIUS;
    const reach = faceRadius / FACE_RADIUS;
    const eyeWidth = geo.eyeWidth ?? 1;
    const eyeHeight = geo.eyeHeight ?? 1;
    const eyeSpacing = geo.eyeSpacing ?? 1;
    const eyeY = anchor.cy + pose.gazeY * 3 * reach + (state === "waiting" ? 2 * reach : 0);
    // Tuned eyes stop growing at the edge of the part the face sits on. A visor at full width and
    // spacing fits the blob, but on a paint brush it would run past the bristles and be cut off.
    // An eye style this release does not have is drawn as the oval, so it is as wide as one.
    const style: Eyes = Object.hasOwn(eyeHalfWidths, eyes) ? eyes : "oval";
    const widest = eyeHalfWidths[style] * eyeScale * eyeWidth;
    const spread = style === "cyclops" ? 0 : ((anchor.spacing ?? 30 * eyeScale) / 2) * eyeSpacing;
    const fit = widest > 0 ? Math.min(1, (faceRadius - 1) / (spread + widest)) : 1;
    const eyeOffset = spread * fit;
    const center = project(pose.gazeX * 2 * reach, pose.yaw, faceRadius);
    const open = Math.max(face.open * pose.blink * eyeHeight * eyeScale, 0.04);
    // A pitched face rolls everything painted on it around the sphere.
    const roll = pitchEyes(pose.pitch, faceRadius);
    // Dots replace pills outright; other eye styles shrink toward a dot instead.
    const pill = style === "oval";
    const dotShrink = pill ? 1 + 0.12 * face.dot : 1 - 0.3 * face.dot;
    const trailArcs =
      trailLevel > 0.01
        ? trailOrbits.map(([rx, ry, tilt], i) => orbitArcs(-sweep - i * 0.9, 1.5, rx, ry, tilt))
        : [];
    const trailLayer = (part: "back" | "front") =>
      trailLevel > 0.01 && (
        <g fill="none" strokeWidth="3" strokeLinecap="round" opacity={trailLevel * 0.9}>
          {trailArcs.map((arcs, i) =>
            arcs[part].map((d) => (
              <path key={`${trailColors[i]}:${d}`} d={d} stroke={trailColors[i]} />
            )),
          )}
        </g>
      );

    const flairData = flair !== "none" ? flairStrokes(flair, motionClock(t, plan), still) : null;
    const flairBack = flairData && flairData.back.length > 0 && (
      <g className="avatar-flair-back">{renderWispStrokes(flairData.back, accent, "flair-back")}</g>
    );
    const flairFront = flairData && (flairData.front.length > 0 || flairData.sparks.length > 0) && (
      <g className="avatar-flair-front">
        {renderWispStrokes(flairData.front, accent, "flair-front")}
        {renderSparks(flairData.sparks, accent, accent, "flair-spark")}
      </g>
    );

    const bodyFill =
      finish === "duotone"
        ? `url(#body-grad-${id})`
        : finish === "soft-3d"
          ? `url(#body-3d-${id})`
          : color;

    const patternLayer =
      pattern === "belly" ? (
        <ellipse
          className="avatar-pattern"
          cx={faceX}
          cy="80"
          rx="28"
          ry="22"
          fill={accent}
          opacity="0.55"
        />
      ) : pattern === "stripes" ? (
        <g className="avatar-pattern" fill={accent} opacity="0.42">
          <rect x="-4" y="24" width="108" height="9" rx="4.5" />
          <rect x="-4" y="48" width="108" height="9" rx="4.5" />
          <rect x="-4" y="72" width="108" height="9" rx="4.5" />
        </g>
      ) : pattern === "spots" ? (
        <g className="avatar-pattern" fill={accent} opacity="0.48">
          <circle cx="22" cy="26" r="7.5" />
          <circle cx="78" cy="28" r="6" />
          <circle cx="18" cy="68" r="8.5" />
          <circle cx="82" cy="70" r="7" />
          <circle cx="52" cy="84" r="6.5" />
        </g>
      ) : pattern === "split" ? (
        <path
          className="avatar-pattern"
          d="M58 -6 L108 -6 L108 108 L40 108Z"
          fill={accent}
          opacity="0.65"
        />
      ) : null;

    const cheekSpread =
      ((anchor.spacing ?? 30 * eyeScale) / 2) * eyeSpacing * fit + 7 * eyeScale * fit;
    const blushLayer = pattern === "blush" && (
      <g className="avatar-pattern avatar-blush">
        {[-1, 1].map((direction) => {
          const p = project(
            direction * cheekSpread + pose.gazeX * 3.5 * reach,
            pose.yaw,
            faceRadius,
          );
          if (!p.visible) return null;
          return (
            <ellipse
              key={direction}
              cx={faceX + p.x}
              cy={eyeY + 11 * eyeScale * fit}
              rx={7.5 * eyeScale * p.scale * fit}
              ry={4.6 * eyeScale * fit}
              fill="#FF7A9E"
              opacity="0.4"
            />
          );
        })}
      </g>
    );

    const eyeShape = (side: number) => {
      if (style === "spark") return <path d={SPARK_PATH} />;
      if (style === "visor") return <rect x="-10" y="-4.5" width="20" height="9" rx="4.5" />;
      if (style === "round") return <circle r="7.5" />;
      if (style === "dots") return <circle r="4.2" />;
      if (style === "sleepy")
        return (
          <g>
            <path d="M-7.5 -1 C-7.5 6.2 7.5 6.2 7.5 -1Z" />
            <path
              d="M-8.5 -1.5 H8.5"
              fill="none"
              stroke={eyeInk}
              strokeWidth="2.8"
              strokeLinecap="round"
            />
          </g>
        );
      if (style === "cat")
        return (
          <path
            d="M-7.5 -2 Q1 -8.5 7.5 2 Q-1 8 -7.5 -2Z"
            transform={side < 0 ? "scale(-1 1)" : undefined}
          />
        );
      if (style === "pixel")
        return (
          <g>
            <rect x="-5.5" y="-6.5" width="11" height="13" rx="1" />
            <rect x="-3" y="-4" width="3" height="3" fill={color} />
          </g>
        );
      if (style === "cyclops")
        return (
          <g>
            <circle r="13.5" />
            <circle r="7.2" fill={color} />
            <circle r="4.2" />
            <circle cx="-2.4" cy="-2.4" r="1.8" fill={color} />
          </g>
        );
      const height = 25 - 14 * face.dot;
      return (
        <rect
          x="-5.5"
          y={-height / 2}
          width="11"
          height={height}
          rx="5.5"
          transform={`rotate(${face.tilt * side})`}
        />
      );
    };

    const eyesLayer =
      style === "none"
        ? null
        : style === "cyclops"
          ? (() => {
              const p = project(pose.gazeX * 4 * reach, pose.yaw, faceRadius);
              if (!p.visible) return null;
              const eyeMag = perspective(p.scale) * pose.eyeScale * dotShrink * fit;
              return (
                <g key="cyclops" transform={`translate(${faceX + p.x} ${eyeY})`}>
                  <g
                    opacity={1 - face.happy}
                    transform={`scale(${p.scale * eyeWidth * eyeScale * eyeMag * (1 + (1 - Math.min(face.open, 1)) * 0.4)} ${open * eyeMag})`}
                  >
                    {eyeShape(1)}
                  </g>
                  {face.happy > 0.01 && (
                    <path
                      d={HAPPY_EYE_PATH}
                      fill="none"
                      stroke={eyeInk}
                      strokeWidth="4.5"
                      strokeLinecap="round"
                      opacity={face.happy}
                      transform={`scale(${p.scale * eyeWidth * eyeScale * fit * 1.35} ${eyeScale * fit * 1.35})`}
                    />
                  )}
                </g>
              );
            })()
          : [-1, 1].map((direction) => {
              const p = project(
                direction * eyeOffset + pose.gazeX * 4 * reach,
                pose.yaw,
                faceRadius,
              );
              if (!p.visible) return null;
              const side = -direction;
              // Near eyes read a little larger as the face turns, and a pop of surprise grows both.
              const eyeMag = perspective(p.scale) * pose.eyeScale * dotShrink * fit;
              return (
                <g key={direction} transform={`translate(${faceX + p.x} ${eyeY})`}>
                  <g
                    opacity={1 - face.happy}
                    transform={`scale(${p.scale * eyeWidth * eyeScale * eyeMag * (1 + (1 - Math.min(face.open, 1)) * 0.4)} ${open * eyeMag})`}
                  >
                    {eyeShape(side)}
                  </g>
                  {face.happy > 0.01 && (
                    <path
                      d={HAPPY_EYE_PATH}
                      fill="none"
                      stroke={eyeInk}
                      strokeWidth="4.5"
                      strokeLinecap="round"
                      opacity={face.happy}
                      transform={`scale(${p.scale * eyeWidth * eyeScale * fit} ${eyeScale * fit})`}
                    />
                  )}
                </g>
              );
            });

    const mouthY = eyeY + (style === "cyclops" ? 18 : 13.5) * eyeScale * fit;
    const smileBoost = 1 + 0.14 * face.happy + 0.12 * (pose.eyeScale - 1);
    const mouthLayer = mouth !== "none" && center.visible && (
      <g
        className="avatar-mouth"
        transform={`translate(${faceX + center.x} ${mouthY}) scale(${center.scale * eyeScale * fit} ${eyeScale * fit})`}
      >
        {mouth === "smile" && (
          <path
            d="M-7 -1 Q0 6.5 7 -1"
            fill="none"
            stroke={eyeInk}
            strokeWidth="2.8"
            strokeLinecap="round"
            transform={`scale(${smileBoost.toFixed(3)} ${smileBoost.toFixed(3)})`}
          />
        )}
        {mouth === "cat" && (
          <path
            d="M-8 0 Q-4 5.5 0 0.5 Q4 5.5 8 0"
            fill="none"
            stroke={eyeInk}
            strokeWidth="2.6"
            strokeLinecap="round"
            strokeLinejoin="round"
            transform={`scale(${smileBoost.toFixed(3)} ${smileBoost.toFixed(3)})`}
          />
        )}
        {mouth === "o" && <ellipse rx={3.6 * smileBoost} ry={4.6 * smileBoost} fill={eyeInk} />}
        {mouth === "mustache" && (
          <path
            d="M0 -1 C-3 -4.5 -9 -4.5 -12 -0.5 C-14 2 -11 5 -7.5 3.5 C-4.5 2.2 -2 2 0 1 C2 2 4.5 2.2 7.5 3.5 C11 5 14 2 12 -0.5 C9 -4.5 3 -4.5 0 -1Z"
            fill={eyeInk}
            transform={`scale(${smileBoost.toFixed(3)} 1)`}
          />
        )}
      </g>
    );

    const lensScale = style === "cyclops" ? eyeScale * fit * 1.25 : eyeScale * fit;
    const eyewearTargets =
      style === "cyclops"
        ? [{ key: "center", p: project(pose.gazeX * 4 * reach, pose.yaw, faceRadius) }]
        : (eyewear === "monocle" ? [1] : [-1, 1]).map((direction) => ({
            key: String(direction),
            p: project(direction * eyeOffset + pose.gazeX * 4 * reach, pose.yaw, faceRadius),
          }));
    const eyewearLayer = eyewear !== "none" && (
      <g className="avatar-eyewear" data-eyewear={eyewear}>
        {eyewearTargets.map(({ key, p }) => {
          if (!p.visible) return null;
          return (
            <g key={key} transform={`translate(${faceX + p.x} ${eyeY})`}>
              {eyewear === "glasses" && (
                <ellipse
                  rx={12.5 * lensScale * p.scale}
                  ry={12.5 * lensScale}
                  fill="none"
                  stroke={ink}
                  strokeWidth="2.5"
                />
              )}
              {eyewear === "shades" && (
                <g transform={`scale(${p.scale * lensScale} ${lensScale})`}>
                  <path
                    d="M-13 -7 H13 Q14 7 6 9 H-6 Q-14 7 -13 -7Z"
                    fill="#1F2329"
                    stroke="#14171C"
                    strokeWidth="2"
                  />
                  <path
                    d="M-8 -4 L-3 3 M-4 -4 L0 2"
                    fill="none"
                    stroke="#FFFFFF"
                    strokeWidth="1.6"
                    strokeLinecap="round"
                    opacity="0.38"
                  />
                </g>
              )}
              {eyewear === "monocle" && (
                <g>
                  <ellipse
                    rx={13 * lensScale * p.scale}
                    ry={13 * lensScale}
                    fill="#FFF8DC"
                    fillOpacity="0.18"
                    stroke="#E0A82E"
                    strokeWidth="2.6"
                  />
                  <path
                    d="M12 4 Q16 15 11 25"
                    fill="none"
                    stroke="#E0A82E"
                    strokeWidth="1.8"
                    strokeLinecap="round"
                    transform={`scale(${p.scale * lensScale} ${lensScale})`}
                  />
                </g>
              )}
              {eyewear === "star-glasses" && (
                <path
                  d="M0 -14 L3.8 -4.8 L13.6 -4.4 L5.9 1.8 L8.5 11.4 L0 5.8 L-8.5 11.4 L-5.9 1.8 L-13.6 -4.4 L-3.8 -4.8Z"
                  fill="#FFE45E"
                  fillOpacity="0.22"
                  stroke="#F5B82E"
                  strokeWidth="2.2"
                  strokeLinejoin="round"
                  transform={`scale(${p.scale * lensScale} ${lensScale})`}
                />
              )}
            </g>
          );
        })}
        {style !== "cyclops" && center.visible && eyewear === "glasses" && (
          <path
            d={`M${faceX + center.x - 4 * center.scale} ${eyeY - 2} Q${faceX + center.x} ${eyeY - 5} ${faceX + center.x + 4 * center.scale} ${eyeY - 2}`}
            fill="none"
            stroke={ink}
            strokeWidth="2.5"
            strokeLinecap="round"
          />
        )}
        {style !== "cyclops" && center.visible && eyewear === "shades" && (
          <path
            d={`M${faceX + center.x - 6 * center.scale} ${eyeY - 5 * lensScale} H${faceX + center.x + 6 * center.scale}`}
            fill="none"
            stroke="#14171C"
            strokeWidth="3.2"
            strokeLinecap="round"
          />
        )}
        {style !== "cyclops" && center.visible && eyewear === "star-glasses" && (
          <path
            d={`M${faceX + center.x - 5 * center.scale} ${eyeY - 2} Q${faceX + center.x} ${eyeY - 5} ${faceX + center.x + 5 * center.scale} ${eyeY - 2}`}
            fill="none"
            stroke="#F5B82E"
            strokeWidth="2.4"
            strokeLinecap="round"
          />
        )}
      </g>
    );

    const headwearLayer = headwear !== "none" && (
      <g
        className="avatar-headwear"
        data-headwear={headwear}
        transform={`translate(${faceX} ${anchor.top + 15 * anchor.hat}) scale(${anchor.hat})`}
      >
        {headwear === "hat" && (
          <>
            <path d="M-20 -2 Q-21 -20 -10 -21 Q0 -16 10 -21 Q21 -20 20 -2Z" fill="#3a2f28" />
            <path d="M-20.3 -7 Q0 -3 20.3 -7 L20 -2 Q0 2 -20 -2Z" fill="#b48156" />
            <path
              d="M-37 -4 Q-34 5 0 5 Q34 5 37 -4 Q38 -8 33 -6 Q0 2 -33 -6 Q-38 -8 -37 -4Z"
              fill="#302925"
            />
          </>
        )}
        {headwear === "beanie" && (
          <>
            <circle cx="0" cy="-25" r="5.5" fill={accent} />
            <path d="M-22 -2 C-22 -20 -12 -24 0 -24 C12 -24 22 -20 22 -2Z" fill={accent} />
            <path d="M-24 -6 Q0 -10 24 -6 L23 2 Q0 -2 -23 2Z" fill={shadow} />
            <path
              d="M-13 -5 V0 M-4 -6 V-1 M5 -6 V-1 M14 -5 V0"
              fill="none"
              stroke={highlight}
              strokeWidth="1.6"
              strokeLinecap="round"
              opacity="0.6"
            />
          </>
        )}
        {headwear === "crown" && (
          <>
            <path
              d="M-20 0 L-23 -19 L-10 -9 L0 -23 L10 -9 L23 -19 L20 0Z"
              fill="#F4B942"
              stroke="#C58B1B"
              strokeWidth="1.6"
              strokeLinejoin="round"
            />
            <path d="M-20 0 Q0 3 20 0 L19 -5 Q0 -2 -19 -5Z" fill="#E09F24" />
            <circle cx="0" cy="-10" r="2.6" fill={accent} />
            <circle cx="-11" cy="-6" r="1.8" fill="#FFF4C8" />
            <circle cx="11" cy="-6" r="1.8" fill="#FFF4C8" />
          </>
        )}
        {headwear === "headphones" && (
          <>
            <path
              d="M-34 26 C-36 -18 36 -18 34 26"
              fill="none"
              stroke="#34383F"
              strokeWidth="5.5"
              strokeLinecap="round"
            />
            <path
              d="M-31 18 C-30 -12 30 -12 31 18"
              fill="none"
              stroke={accent}
              strokeWidth="2.2"
              strokeLinecap="round"
            />
            <rect x="-41" y="18" width="11" height="22" rx="5.5" fill="#2A2D33" />
            <rect x="-39" y="21" width="4" height="16" rx="2" fill={accent} />
            <rect x="30" y="18" width="11" height="22" rx="5.5" fill="#2A2D33" />
            <rect x="35" y="21" width="4" height="16" rx="2" fill={accent} />
          </>
        )}
        {headwear === "sprout" && (
          <>
            <path
              d="M0 1 Q-1 -9 0 -17"
              fill="none"
              stroke="#3B8C52"
              strokeWidth="3.2"
              strokeLinecap="round"
            />
            <path d="M0 -13 C-6 -24 -18 -23 -19 -14 C-13 -9 -4 -9 0 -13Z" fill="#52B76A" />
            <path d="M0 -15 C6 -25 18 -24 19 -15 C13 -10 4 -10 0 -15Z" fill="#6BCB77" />
          </>
        )}
        {headwear === "halo" && (
          <>
            <ellipse
              cx="0"
              cy="-19"
              rx="22"
              ry="6.2"
              fill="none"
              stroke="#F7C948"
              strokeWidth="4"
            />
            <ellipse
              cx="0"
              cy="-19"
              rx="22"
              ry="6.2"
              fill="none"
              stroke="#FFF4C2"
              strokeWidth="1.4"
              opacity="0.85"
            />
          </>
        )}
        {headwear === "antenna" && (
          <>
            <path d="M-7 0 Q0 -4 7 0Z" fill="#4A5260" />
            <path
              d="M0 -1 V-19"
              fill="none"
              stroke="#4A5260"
              strokeWidth="3"
              strokeLinecap="round"
            />
            <circle cx="0" cy="-22" r="5" fill="#FFCE45" stroke="#4A5260" strokeWidth="1.6" />
            <circle cx="-1.5" cy="-23.5" r="1.4" fill="#FFFDF5" />
          </>
        )}
        {headwear === "bow" && (
          <>
            <path d="M-2 -6 C-11 -16 -22 -14 -21 -5 C-20 3 -9 2 -2 -4Z" fill="#FF5D8F" />
            <path d="M2 -6 C11 -16 22 -14 21 -5 C20 3 9 2 2 -4Z" fill="#FF5D8F" />
            <circle cx="0" cy="-5" r="4.5" fill="#E03E72" />
          </>
        )}
      </g>
    );

    // Emphasis marks are lost at list sizes, so only larger avatars draw them.
    const ticks = size >= 40 && pose.ticks > 0.01 && (
      <g
        fill="none"
        stroke={color}
        strokeWidth="4.2"
        strokeLinecap="round"
        opacity={Math.min(pose.ticks, 1)}
        className="avatar-ticks"
      >
        {tickMarks(pose.ticks, pose.tickSide, anchor.top).map((d) => (
          <path key={d} d={d} />
        ))}
      </g>
    );
    const bodyScale = 1 - 0.45 * symbolic;
    const bodyTransform = [
      `translate(${pose.shiftX} ${pose.lift})`,
      `rotate(${pose.roll} 50 60)`,
      `translate(50 94) scale(${pose.scaleX * (1 - 0.3 * bang)} ${pose.scaleY}) translate(-50 -94)`,
      `translate(50 50) scale(${bodyScale}) translate(-50 -50)`,
    ].join(" ");

    return (
      <svg viewBox="-8 -8 116 116" aria-hidden="true" className="avatar-svg">
        <defs>
          <clipPath id={`face-${id}`}>
            <path d={bodyPath} />
          </clipPath>
          {finish === "duotone" && (
            <linearGradient id={`body-grad-${id}`} x1="0%" y1="0%" x2="100%" y2="100%">
              <stop offset="0%" stopColor={color} />
              <stop offset="100%" stopColor={accent} />
            </linearGradient>
          )}
          {finish === "soft-3d" && (
            <radialGradient id={`body-3d-${id}`} cx="34%" cy="28%" r="72%" fx="30%" fy="24%">
              <stop offset="0%" stopColor={highlight} />
              <stop offset="56%" stopColor={color} />
              <stop offset="100%" stopColor={shadow} />
            </radialGradient>
          )}
          {finish === "grain" && (
            <pattern id={`grain-${id}`} width="8" height="8" patternUnits="userSpaceOnUse">
              <circle cx="2" cy="2" r="1" fill={shadow} opacity="0.2" />
              <circle cx="6" cy="6" r="0.9" fill={highlight} opacity="0.22" />
              <circle cx="6" cy="2" r="0.6" fill={shadow} opacity="0.14" />
            </pattern>
          )}
        </defs>
        <g opacity={1 - smoothstep(symbolic)} transform={bodyTransform}>
          {trailLayer("back")}
          {flairBack}
          <path d={bodyPath} fill={bodyFill} className="avatar-body" />
          {finish === "grain" && (
            <path d={bodyPath} fill={`url(#grain-${id})`} className="avatar-grain" />
          )}
          <g clipPath={`url(#face-${id})`}>
            {finish === "soft-3d" && (
              <path
                d="M24 26 Q35 15 52 17"
                fill="none"
                stroke={highlight}
                strokeWidth="4.5"
                strokeLinecap="round"
                opacity="0.38"
              />
            )}
            {patternLayer}
            {roll.visible && (
              <g
                transform={
                  pose.pitch
                    ? `translate(0 ${anchor.cy + roll.y}) scale(1 ${roll.scale}) translate(0 ${-anchor.cy})`
                    : undefined
                }
              >
                {blushLayer}
                <g fill={eyeInk}>{eyesLayer}</g>
                {mouthLayer}
                {eyewearLayer}
              </g>
            )}
          </g>
          {edge && finish !== "ink" && (
            <path d={bodyPath} fill="none" stroke={edge} strokeWidth="2.2" />
          )}
          {finish === "ink" && (
            <path
              d={bodyPath}
              fill="none"
              stroke={defaultWispInk(color)}
              strokeWidth="3.2"
              strokeLinejoin="round"
              className="avatar-ink-outline"
            />
          )}
          {headwearLayer}
          {ticks}
          {flairFront}
          {trailLayer("front")}
        </g>
        {heldProp}
        {/* The symbol stands in for the body, so a very light one keeps the body's soft edge. */}
        <g fill={color} stroke={edge ?? undefined} strokeWidth={edge ? 2.2 : undefined}>
          {bang > 0.01 && (
            <g
              opacity={smoothstep(bang)}
              transform={`translate(50 50) rotate(${pose.symbolTilt} 0 30) scale(${0.4 + 0.6 * bang}) translate(-50 -50)`}
            >
              <path d="M42.5 21 Q50 12 57.5 21 L54.5 61 Q50 68 45.5 61Z" />
              <circle cx="50" cy="79" r="7.5" />
            </g>
          )}
        </g>
      </svg>
    );
  };

  return (
    <span
      ref={wrapper}
      className={`avatar-wrap avatar-${avatar.mode}`}
      style={{
        width: size,
        height: size,
        ["--avatar-size" as string]: `${size}px`,
        ...(ring && {
          ["--avatar-ring-phase" as string]: ring.phase.toFixed(3),
          ["--avatar-ring-pace" as string]: ring.pace.toFixed(3),
        }),
      }}
      data-state={state}
      data-shape={avatar.mode === "geometric" ? avatar.shape : undefined}
      data-variant={avatar.mode === "wisp" ? avatar.variant : undefined}
      data-reduced-motion={reduce}
      aria-label={`${label}: ${statusLabel}`}
      {...interactiveProps}
    >
      {avatar.mode === "portrait" ? (
        <>
          <span className="avatar-ring" aria-hidden="true" />
          {portraitFailed ? (
            renderGeometricSvg()
          ) : (
            <img
              className="avatar-portrait"
              src={avatar.src || undefined}
              alt=""
              width={size}
              height={size}
              loading="lazy"
              decoding="async"
              onError={() => {
                if (avatar.src) setFailedPortraitSrc(avatar.src);
              }}
            />
          )}
        </>
      ) : avatar.mode === "wisp" ? (
        renderWispSvg()
      ) : (
        renderGeometricSvg()
      )}
      {badge && (
        <span className="avatar-badge" aria-hidden="true" key={state}>
          <StateGlyph state={state} />
        </span>
      )}
      {showState && <span className="avatar-caption">{statusLabel}</span>}
    </span>
  );
});

/** Small held props, drawn in avatar units in front of the body. */
function PropArt({ prop, t, grow }: { prop: AvatarProp; t: number; grow: number }) {
  const { x, y, rotate } = propMotion(prop, t);
  const outline = {
    stroke: "#2b201b",
    strokeWidth: 2.2,
    strokeLinejoin: "round" as const,
    strokeLinecap: "round" as const,
  };
  const art =
    prop === "search" ? (
      <>
        <path d="M8 8 L19 19" {...outline} strokeWidth={6.5} />
        <path d="M8 8 L19 19" stroke="#b07a4a" strokeWidth={3.6} strokeLinecap="round" />
        <circle r="11" fill="#d9f2ff" fillOpacity="0.55" {...outline} strokeWidth={3.4} />
        <path
          d="M-6 -3 Q-5 -6 -2 -7"
          fill="none"
          stroke="#fff"
          strokeWidth={2}
          strokeLinecap="round"
          opacity="0.9"
        />
      </>
    ) : prop === "computer" ? (
      <>
        <rect x="-21" y="-23" width="42" height="27" rx="4" fill="#cfd5dc" {...outline} />
        <circle cy="-10" r="3" fill="#9aa4ae" />
        <path d="M-27 4 H27 L24 10 H-24Z" fill="#aab3bc" {...outline} />
        <circle cx="16" cy="7" r="1.1" fill="#7bd88f" opacity={0.5 + 0.5 * Math.sin(t * 5)} />
      </>
    ) : prop === "read" ? (
      <>
        <path d="M0 -10 Q-12 -15 -24 -11 V7 Q-12 3 0 8Z" fill="#fff8ec" {...outline} />
        <path d="M0 -10 Q12 -15 24 -11 V7 Q12 3 0 8Z" fill="#fff8ec" {...outline} />
        <path
          d="M-19 -6 Q-11 -9 -4 -6 M-19 -1 Q-11 -4 -4 -1 M4 -6 Q11 -9 19 -6 M4 -1 Q11 -4 19 -1"
          fill="none"
          stroke="#b9ab96"
          strokeWidth={1.4}
          strokeLinecap="round"
        />
        <path
          d="M-25 8 Q-12 4 0 9 Q12 4 25 8"
          fill="none"
          stroke="#c0503a"
          strokeWidth={3}
          strokeLinecap="round"
        />
      </>
    ) : (
      <>
        <g transform="rotate(-8 0 12)">
          <rect x="-15" y="2" width="26" height="20" rx="2.5" fill="#fff8ec" {...outline} />
          <path
            d={`M-10 9 H${-10 + 16 * ((t * 0.5) % 1)} M-10 15 H2`}
            fill="none"
            stroke="#9db7d6"
            strokeWidth={1.6}
            strokeLinecap="round"
          />
        </g>
        <g transform="rotate(38)">
          <rect x="-3.2" y="-22" width="6.4" height="22" rx="1.2" fill="#ffc94a" {...outline} />
          <path
            d="M-3.2 -22 H3.2 V-25.5 Q3.2 -27 0 -27 Q-3.2 -27 -3.2 -25.5Z"
            fill="#f28fa0"
            {...outline}
          />
          <path d="M-3.2 0 L0 6 L3.2 0Z" fill="#f2d1a8" {...outline} />
        </g>
      </>
    );
  const propSize = prop === "search" ? 1.3 : 1;
  return (
    <g
      transform={`translate(${x.toFixed(2)} ${y.toFixed(2)}) rotate(${rotate.toFixed(2)}) scale(${(grow * propSize).toFixed(3)})`}
    >
      {art}
    </g>
  );
}

function StateGlyph({ state }: { state: ActivityState }) {
  const stroke = {
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 2.4,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
  };
  return (
    <svg viewBox="0 0 16 16">
      {state === "done" ? (
        <path d="M4 8.4 L6.9 11.2 L12.2 5.2" {...stroke} />
      ) : state === "interrupted" || state === "waiting" ? (
        <path d="M6 4.5 V11.5 M10 4.5 V11.5" {...stroke} />
      ) : (
        <>
          <path d="M8 3.8 V8.8" {...stroke} />
          <circle cx="8" cy="12" r="1.35" fill="currentColor" />
        </>
      )}
    </svg>
  );
}
