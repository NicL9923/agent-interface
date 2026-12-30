import {
  memo,
  useDeferredValue,
  useId,
  useInsertionEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import {
  avatarEyewear,
  avatarFinishes,
  avatarFlairs,
  avatarHeadwear,
  avatarMouths,
  avatarPatterns,
  avatarShapeGroups,
  avatarVibes,
  wispCoreStyles,
  wispEyes,
  wispStrokeStyles,
  wispVariants,
  type ActivityState,
  type Avatar as AvatarConfig,
  type AvatarEyewear,
  type AvatarFinish,
  type AvatarFlair,
  type AvatarHeadwear,
  type AvatarMouth,
  type AvatarPattern,
  type AvatarShape,
  type AvatarShapeGroup,
  type AvatarVibe,
  type Eyes,
  type WispCoreStyle,
  type WispEyes,
  type WispStrokeStyle,
  type WispVariant,
} from "../shared/types";
import { Avatar, avatarColors, defaultAvatar, stateLabels, useDarkSurface } from "./Avatar";
import { faceInk, type AvatarProp } from "./avatar-motion";
import { isSeasonal, seasonalColors, shapeGroups, shapeLabel } from "./avatar-shapes";
import { avatarPresets, randomAvatar } from "./avatar-presets";
import {
  defaultWispInk,
  deriveAccentColor,
  effectiveEyewear,
  effectiveHeadwear,
  legacyAccessoryFor,
  type GeometricAvatar,
  type WispAvatar,
} from "./avatar-style";
import { cn } from "../lib/utils";
import { Icon } from "./Icon";

type PortraitAvatar = Extract<AvatarConfig, { mode: "portrait" }>;

const previewStates: readonly ActivityState[] = [
  "idle",
  "thinking",
  "working",
  "waiting",
  "blocked",
  "done",
];

const toolPropOptions: readonly (readonly [AvatarProp | undefined, string])[] = [
  [undefined, "None"],
  ["search", "Search"],
  ["computer", "Computer"],
  ["read", "Read"],
  ["write", "Write"],
];

const modes: readonly (readonly [AvatarConfig["mode"], string])[] = [
  ["geometric", "Character"],
  ["wisp", "Wisp"],
  ["portrait", "Portrait"],
];

const defaultWisp: WispAvatar = {
  mode: "wisp",
  variant: "loop",
  color: "#D97757",
  strokeStyle: "smooth",
  coreStyle: "solid",
  seed: 12,
  eyes: "none",
  vibe: "lively",
};

const wispColors = ["#D97757", ...avatarColors] as const;

const presetColorNames: Record<string, string> = {
  "#D97757": "Terracotta",
  "#1084FE": "Blue",
  "#FF6700": "Orange",
  "#00BCA6": "Teal",
  "#FF263C": "Red",
  "#FF309B": "Pink",
  "#9159FE": "Purple",
  "#FF9800": "Amber",
  "#97683D": "Brown",
  "#292929": "Charcoal",
};

function avatarColorLabel(hex: string) {
  return presetColorNames[hex.toUpperCase()] ?? `Color ${hex}`;
}

const wispInkSwatches = [
  { hex: "#141413", label: "Charcoal" },
  { hex: "#FAF9F5", label: "Cream" },
  { hex: "#1084FE", label: "Cobalt" },
  { hex: "#E5A024", label: "Gold" },
  { hex: "#E05A47", label: "Coral" },
] as const;

const wispVariantLabels: Record<WispVariant, string> = {
  loop: "Loop",
  orbit: "Orbit",
  ribbon: "Ribbon",
  scribble: "Scribble",
  spirit: "Spirit",
  thread: "Thread",
};

const wispStrokeLabels: Record<WispStrokeStyle, string> = {
  smooth: "Smooth",
  tapered: "Tapered",
  sketch: "Sketch",
  dotted: "Dotted",
};

const wispCoreLabels: Record<WispCoreStyle, string> = {
  solid: "Solid",
  soft: "Soft glow",
  ring: "Ring",
  none: "Line only",
};

const wispEyeLabels: Record<WispEyes, string> = {
  none: "None",
  dots: "Dots",
  oval: "Oval",
  spark: "Spark",
};

const finishLabels: Record<AvatarFinish, string> = {
  flat: "Flat",
  duotone: "Duotone",
  "soft-3d": "Soft 3D",
  ink: "Ink",
  grain: "Grain",
};

const patternLabels: Record<AvatarPattern, string> = {
  none: "None",
  belly: "Belly",
  stripes: "Stripes",
  spots: "Spots",
  split: "Split",
  blush: "Blush",
};

const characterEyeOrder: readonly Eyes[] = [
  "oval",
  "round",
  "visor",
  "spark",
  "dots",
  "sleepy",
  "cat",
  "pixel",
  "cyclops",
  "none",
];

const eyeLabels: Record<Eyes, string> = {
  oval: "Oval",
  round: "Round",
  visor: "Visor",
  spark: "Spark",
  dots: "Dots",
  sleepy: "Sleepy",
  cat: "Cat",
  pixel: "Pixel",
  cyclops: "Cyclops",
  none: "None",
};

const mouthLabels: Record<AvatarMouth, string> = {
  none: "None",
  smile: "Smile",
  cat: "Cat",
  o: "Surprised",
  mustache: "Mustache",
};

const headwearLabels: Record<AvatarHeadwear, string> = {
  none: "None",
  hat: "Cowboy hat",
  beanie: "Beanie",
  crown: "Crown",
  headphones: "Headphones",
  sprout: "Sprout",
  halo: "Halo",
  antenna: "Antenna",
  bow: "Bow",
};

const eyewearLabels: Record<AvatarEyewear, string> = {
  none: "None",
  glasses: "Glasses",
  shades: "Shades",
  monocle: "Monocle",
  "star-glasses": "Star shades",
};

const flairLabels: Record<AvatarFlair, string> = {
  none: "None",
  loop: "Loop",
  sparkles: "Sparkles",
  "halo-ring": "Halo ring",
};

const vibeOptions: readonly (readonly [AvatarVibe, string])[] = avatarVibes.map((vibe) => [
  vibe,
  vibe.slice(0, 1).toUpperCase() + vibe.slice(1),
]);

const sliders = [
  ["eyeWidth", "Eye width"],
  ["eyeHeight", "Eye height"],
  ["eyeSpacing", "Eye spacing"],
] as const;

const shapeToGroup = new Map<AvatarShape, AvatarShapeGroup>();
for (const group of shapeGroups) {
  for (const shape of avatarShapeGroups[group.id]) {
    shapeToGroup.set(shape, group.id);
  }
}
const shapeGroupOf = (shape: AvatarShape): AvatarShapeGroup => shapeToGroup.get(shape) ?? "classic";

const sameHex = (left: string | undefined, right: string) =>
  left?.toLowerCase() === right.toLowerCase();

const sameAvatar = (left: AvatarConfig, right: AvatarConfig) =>
  JSON.stringify(left) === JSON.stringify(right);

const normalizeColorInput = (hex: string, fallback = "#1084fe") => {
  if (/^#[0-9a-f]{6}$/i.test(hex)) return hex.toLowerCase();
  if (/^#[0-9a-f]{3}$/i.test(hex)) {
    const [r, g, b] = hex.slice(1);
    return `#${r}${r}${g}${g}${b}${b}`.toLowerCase();
  }
  return fallback;
};

const CHOICE_GRID_CLASS =
  "choice-grid grid grid-cols-[repeat(auto-fill,minmax(min(100%,4.5rem),1fr))] gap-2 phone:grid-cols-[repeat(auto-fill,minmax(min(100%,4rem),1fr))]";

const SWATCH_CLASS =
  "swatch relative m-0 h-8 w-8 shrink-0 cursor-pointer rounded-full shadow-[inset_0_0_0_1px_#0000001a] outline-1 outline-muted-text outline-offset-1 has-[input:checked]:shadow-[0_0_0_2px_var(--surface),0_0_0_4px_var(--accent)] has-[input:focus-visible]:outline-[3px] has-[input:focus-visible]:outline-brand has-[input:focus-visible]:outline-offset-2 phone:h-[44px] phone:w-[44px]";

const CUSTOM_SWATCH_CLASS =
  "swatch swatch-custom relative m-0 h-8 w-8 shrink-0 cursor-pointer overflow-hidden rounded-full bg-[conic-gradient(#ff263c,#ff9800,#ffd600,#00bca6,#1084fe,#9159fe,#ff309b,#ff263c)] shadow-[inset_0_0_0_1px_#0000001a] outline-1 outline-muted-text outline-offset-1 has-[input:focus-visible]:outline-[3px] has-[input:focus-visible]:outline-brand has-[input:focus-visible]:outline-offset-2 data-[selected='true']:shadow-[0_0_0_2px_var(--surface),0_0_0_4px_var(--accent)] phone:h-[44px] phone:w-[44px]";

const AUTO_BUTTON_CLASS =
  "inline-flex min-h-[34px] shrink-0 items-center gap-1.5 rounded-full border border-line bg-raised px-3 py-1 text-xs font-medium text-muted-text transition-[border-color,background-color,color] duration-140 ease-out hover:enabled:border-[color-mix(in_srgb,var(--accent)_45%,var(--line))] hover:enabled:text-ink aria-pressed:border-brand aria-pressed:bg-accent-soft aria-pressed:font-semibold aria-pressed:text-ink phone:min-h-[44px]";

function Choice({
  group,
  checked,
  label,
  onSelect,
  children,
}: {
  group: string;
  checked: boolean;
  label: string;
  onSelect: () => void;
  children: ReactNode;
}) {
  return (
    <label className="choice group m-0 flex min-w-0 cursor-pointer flex-col items-center gap-1.5 text-[0.8125rem] text-muted-text">
      <input
        className="peer sr-only"
        type="radio"
        name={group}
        checked={checked}
        onChange={onSelect}
      />
      <span
        className="choice-art grid aspect-[1.15] w-full place-items-center rounded-[14px] border border-line bg-raised transition-[border-color,box-shadow,transform] duration-140 ease-out group-hover:border-[color-mix(in_srgb,var(--accent)_45%,var(--line))] peer-checked:border-brand peer-checked:bg-accent-soft peer-checked:shadow-[inset_0_0_0_1px_var(--accent)] peer-focus-visible:outline-[3px] peer-focus-visible:outline-brand peer-focus-visible:outline-offset-2 motion-reduce:transition-none"
        aria-hidden="true"
      >
        {children}
      </span>
      <span className="choice-label text-center leading-tight peer-checked:font-semibold peer-checked:text-ink">
        {label}
      </span>
    </label>
  );
}

function SegmentedField<T extends string>({
  legend,
  name,
  value,
  options,
  onSelect,
}: {
  legend: string;
  name: string;
  value: T;
  options: readonly (readonly [T, string])[];
  onSelect: (next: T) => void;
}) {
  return (
    <fieldset className="segmented flex flex-wrap gap-1 rounded-[14px] bg-rail !p-1">
      <legend className="float-left mt-0.5 mr-1.5 mb-2 ml-1.5 w-full">{legend}</legend>
      {options.map(([option, label]) => (
        <label
          key={option}
          className="group m-0 min-w-0 flex-1 cursor-pointer text-center text-[0.8125rem]"
        >
          <input
            className="peer sr-only"
            type="radio"
            name={name}
            checked={value === option}
            onChange={() => onSelect(option)}
          />
          <span className="flex min-h-[38px] items-center justify-center rounded-[10px] px-2.5 py-[9px] text-muted-text transition-[background-color,color,box-shadow] duration-140 ease-out group-hover:text-ink peer-checked:bg-raised peer-checked:font-semibold peer-checked:text-ink peer-checked:shadow-[0_1px_4px_#1b251a1a] peer-focus-visible:outline-[3px] peer-focus-visible:outline-brand peer-focus-visible:outline-offset-2 motion-reduce:transition-none phone:min-h-[44px]">
            {label}
          </span>
        </label>
      ))}
    </fieldset>
  );
}

function ColorOverrideRow({
  label,
  value,
  fallback,
  onClear,
  onPick,
}: {
  label: string;
  value?: string | undefined;
  fallback: string;
  onClear: () => void;
  onPick: (hex: string) => void;
}) {
  const lower = label.toLowerCase();
  return (
    <div
      className="mt-3 flex flex-wrap items-center gap-2.5 border-t border-line pt-3"
      role="group"
      aria-label={label}
    >
      <span className="text-xs font-medium text-muted-text">{label}</span>
      <button
        type="button"
        className={AUTO_BUTTON_CLASS}
        aria-label={`Auto ${lower}`}
        aria-pressed={!value}
        onClick={onClear}
      >
        <span
          className="h-3.5 w-3.5 rounded-full border border-black/15"
          style={{ background: fallback }}
          aria-hidden="true"
        />
        Auto
      </button>
      <label
        className={CUSTOM_SWATCH_CLASS}
        style={value ? { background: value } : undefined}
        title={`Custom ${lower}`}
        data-selected={Boolean(value)}
      >
        <span className="sr-only">Custom {lower}</span>
        <input
          type="color"
          className="absolute inset-0 h-full w-full cursor-pointer border-0 p-0 opacity-0"
          value={normalizeColorInput(value ?? fallback)}
          onChange={(event) => onPick(event.target.value)}
        />
      </label>
      <span className="text-xs text-muted-text tabular-nums">
        {value ? value.toUpperCase() : "Auto"}
      </span>
    </div>
  );
}

// A seasonal shape arrives in its own color; every other shape keeps the one already chosen.
const shapeTint = (shape: AvatarShape) =>
  isSeasonal(shape) ? { color: seasonalColors[shape] } : {};

/**
 * Memoized option tiles for Character and Wisp customization. Receives a deferred avatar so the
 * large stage preview tracks continuous color drags immediately while tiles catch up, and takes no
 * `name` prop so typing a name in parent forms skips re-rendering every tile.
 */
const AvatarOptionTiles = memo(function AvatarOptionTiles({
  id,
  avatar,
  latestAvatar,
  onChange,
}: {
  id: string;
  avatar: GeometricAvatar | WispAvatar;
  latestAvatar: RefObject<AvatarConfig>;
  onChange: (avatar: AvatarConfig) => void;
}) {
  const darkSurface = useDarkSurface();
  const geometric = avatar.mode === "geometric" ? avatar : null;
  const wisp = avatar.mode === "wisp" ? avatar : null;

  // Track the selected shape category tab and automatically sync when the shape changes externally.
  const currentShapeGroup: AvatarShapeGroup = geometric ? shapeGroupOf(geometric.shape) : "classic";
  const [shapeTabOverride, setShapeTabOverride] = useState<{
    forShape: AvatarShape | null;
    group: AvatarShapeGroup;
  }>(() => ({
    forShape: geometric?.shape ?? null,
    group: currentShapeGroup,
  }));
  const activeShapeGroup: AvatarShapeGroup =
    geometric && shapeTabOverride.forShape === geometric.shape
      ? shapeTabOverride.group
      : currentShapeGroup;
  const selectShapeGroup = (group: AvatarShapeGroup) => {
    if (!geometric) return;
    setShapeTabOverride({ forShape: geometric.shape, group });
  };
  const shapeTabRefs = useRef<Partial<Record<AvatarShapeGroup, HTMLButtonElement | null>>>({});
  const onShapeTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight") nextIndex = (index + 1) % shapeGroups.length;
    else if (event.key === "ArrowLeft")
      nextIndex = (index - 1 + shapeGroups.length) % shapeGroups.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = shapeGroups.length - 1;
    if (nextIndex === null) return;
    event.preventDefault();
    const targetGroup = shapeGroups[nextIndex];
    if (!targetGroup) return;
    const nextGroup = targetGroup.id;
    selectShapeGroup(nextGroup);
    shapeTabRefs.current[nextGroup]?.focus();
  };

  const mergeAvatar = <T extends GeometricAvatar | WispAvatar>(
    base: T,
    patch: { [K in keyof T]?: T[K] | undefined },
  ): T => {
    const next: Record<string, unknown> = { ...base, ...patch };
    return next as T;
  };
  const updateGeometric = (patch: {
    [K in keyof GeometricAvatar]?: GeometricAvatar[K] | undefined;
  }) => {
    const base = latestAvatar.current.mode === "geometric" ? latestAvatar.current : geometric;
    if (base) onChange(mergeAvatar(base, patch));
  };
  const updateWisp = (patch: { [K in keyof WispAvatar]?: WispAvatar[K] | undefined }) => {
    const base = latestAvatar.current.mode === "wisp" ? latestAvatar.current : wisp;
    if (base) onChange(mergeAvatar(base, patch));
  };

  const currentHeadwear = geometric ? effectiveHeadwear(geometric) : "none";
  const currentEyewear = geometric ? effectiveEyewear(geometric) : "none";

  return (
    <>
      <section className="mb-[22px] min-w-0" aria-labelledby={`${id}-quick-start`}>
        <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
          <h3 id={`${id}-quick-start`} className="m-0 text-[0.8125rem] font-semibold">
            Quick start
          </h3>
          <button
            type="button"
            className="inline-flex min-h-[34px] items-center gap-1.5 rounded-full border border-line bg-raised px-3 py-1 text-[0.8125rem] font-medium text-ink hover:enabled:border-brand hover:enabled:bg-accent-soft phone:min-h-[44px]"
            onClick={() => onChange(randomAvatar(avatar.mode === "wisp" ? "wisp" : "geometric"))}
          >
            Surprise me
          </button>
        </div>
        <div
          className="avatar-presets flex max-w-full gap-2 overflow-x-auto pb-1 [scrollbar-width:thin]"
          role="group"
          aria-label="Avatar presets"
        >
          {avatarPresets.map((preset) => (
            <button
              type="button"
              key={preset.id}
              className="inline-flex min-h-[44px] shrink-0 items-center gap-2 rounded-[12px] border border-line bg-raised px-2.5 py-1.5 text-left text-xs font-medium text-ink transition-[border-color,background-color,box-shadow] duration-140 ease-out hover:enabled:border-[color-mix(in_srgb,var(--accent)_45%,var(--line))] hover:enabled:bg-accent-soft aria-pressed:border-brand aria-pressed:bg-accent-soft aria-pressed:shadow-[inset_0_0_0_1px_var(--accent)] motion-reduce:transition-none"
              aria-pressed={sameAvatar(avatar, preset.avatar)}
              onClick={() => onChange(preset.avatar)}
            >
              {/* The preset's name says which one it is; the picture has no state to report. */}
              <span className="contents" aria-hidden="true">
                <Avatar avatar={preset.avatar} size={32} reducedMotion />
              </span>
              <span className="whitespace-nowrap">{preset.name}</span>
            </button>
          ))}
        </div>
      </section>

      {geometric ? (
        <>
          <fieldset className="choice-group">
            <legend>Shape</legend>
            <div
              className="mb-3 flex flex-wrap gap-1 rounded-[12px] bg-rail p-1"
              role="tablist"
              aria-label="Shape categories"
            >
              {shapeGroups.map((group, index) => {
                const selected = activeShapeGroup === group.id;
                return (
                  <button
                    key={group.id}
                    ref={(node) => {
                      shapeTabRefs.current[group.id] = node;
                    }}
                    type="button"
                    role="tab"
                    id={`${id}-tab-${group.id}`}
                    aria-selected={selected}
                    aria-controls={`${id}-panel-${group.id}`}
                    tabIndex={selected ? 0 : -1}
                    className={cn(
                      "min-h-[36px] flex-1 rounded-[9px] border-0 px-2.5 py-1.5 text-[0.8125rem] whitespace-nowrap transition-[background-color,color,box-shadow] duration-140 ease-out motion-reduce:transition-none phone:min-h-[44px]",
                      selected
                        ? "bg-raised font-semibold text-ink shadow-[0_1px_4px_#1b251a1a] hover:enabled:bg-raised"
                        : "bg-transparent text-muted-text hover:enabled:bg-transparent hover:enabled:text-ink",
                    )}
                    onClick={() => selectShapeGroup(group.id)}
                    onKeyDown={(event) => onShapeTabKeyDown(event, index)}
                  >
                    {group.label}
                  </button>
                );
              })}
            </div>
            {shapeGroups.map((group) => (
              <div
                key={group.id}
                id={`${id}-panel-${group.id}`}
                role="tabpanel"
                aria-labelledby={`${id}-tab-${group.id}`}
                hidden={activeShapeGroup !== group.id}
              >
                {activeShapeGroup === group.id && (
                  <div className={CHOICE_GRID_CLASS}>
                    {avatarShapeGroups[group.id].map((shape: AvatarShape) => (
                      <Choice
                        key={shape}
                        group={`${id}-shape`}
                        label={shapeLabel(shape)}
                        checked={geometric.shape === shape}
                        onSelect={() => updateGeometric({ shape, ...shapeTint(shape) })}
                      >
                        <Avatar
                          avatar={{
                            ...geometric,
                            shape,
                            ...shapeTint(shape),
                            accessory: "none",
                            headwear: "none",
                            eyewear: "none",
                            flair: "none",
                          }}
                          size={44}
                          reducedMotion
                        />
                      </Choice>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </fieldset>

          <fieldset className="choice-group">
            <legend>Color</legend>
            <div className="swatches flex flex-wrap gap-2.5">
              {avatarColors.map((color) => (
                <label key={color} className={SWATCH_CLASS} style={{ background: color }}>
                  <input
                    className="sr-only"
                    type="radio"
                    name={`${id}-color`}
                    aria-label={avatarColorLabel(color)}
                    checked={sameHex(geometric.color, color)}
                    onChange={() => updateGeometric({ color })}
                  />
                </label>
              ))}
              <label
                className={CUSTOM_SWATCH_CLASS}
                title="Custom color"
                data-selected={!avatarColors.some((color) => sameHex(geometric.color, color))}
              >
                <span className="sr-only">Custom color</span>
                <input
                  type="color"
                  className="absolute inset-0 h-full w-full cursor-pointer border-0 p-0 opacity-0"
                  value={normalizeColorInput(geometric.color)}
                  onChange={(event) => updateGeometric({ color: event.target.value })}
                />
              </label>
            </div>
            <ColorOverrideRow
              label="Accent color"
              value={geometric.accentColor}
              fallback={deriveAccentColor(geometric.color)}
              onClear={() => updateGeometric({ accentColor: undefined })}
              onPick={(accentColor) => updateGeometric({ accentColor })}
            />
          </fieldset>

          <fieldset className="choice-group">
            <legend>Finish</legend>
            <div className={CHOICE_GRID_CLASS}>
              {avatarFinishes.map((finish) => (
                <Choice
                  key={finish}
                  group={`${id}-finish`}
                  label={finishLabels[finish]}
                  checked={(geometric.finish ?? "flat") === finish}
                  onSelect={() => updateGeometric({ finish })}
                >
                  <Avatar
                    avatar={{
                      ...geometric,
                      finish,
                      accessory: "none",
                      headwear: "none",
                      eyewear: "none",
                    }}
                    size={44}
                    reducedMotion
                  />
                </Choice>
              ))}
            </div>
          </fieldset>

          <fieldset className="choice-group">
            <legend>Pattern</legend>
            <div className={CHOICE_GRID_CLASS}>
              {avatarPatterns.map((pattern) => (
                <Choice
                  key={pattern}
                  group={`${id}-pattern`}
                  label={patternLabels[pattern]}
                  checked={(geometric.pattern ?? "none") === pattern}
                  onSelect={() => updateGeometric({ pattern })}
                >
                  <Avatar
                    avatar={{
                      ...geometric,
                      pattern,
                      accessory: "none",
                      headwear: "none",
                      eyewear: "none",
                    }}
                    size={44}
                    reducedMotion
                  />
                </Choice>
              ))}
            </div>
          </fieldset>

          <fieldset className="choice-group">
            <legend>Eyes</legend>
            <div className={CHOICE_GRID_CLASS}>
              {characterEyeOrder.map((eyes) => (
                <Choice
                  key={eyes}
                  group={`${id}-eyes`}
                  label={eyeLabels[eyes]}
                  checked={geometric.eyes === eyes}
                  onSelect={() => updateGeometric({ eyes })}
                >
                  <Avatar
                    avatar={{
                      ...geometric,
                      eyes,
                      accessory: "none",
                      headwear: "none",
                      eyewear: "none",
                    }}
                    size={44}
                    reducedMotion
                  />
                </Choice>
              ))}
            </div>
            <ColorOverrideRow
              label="Eye color"
              value={geometric.eyeColor}
              fallback={faceInk(geometric.color)}
              onClear={() => updateGeometric({ eyeColor: undefined })}
              onPick={(eyeColor) => updateGeometric({ eyeColor })}
            />
          </fieldset>

          <fieldset className="choice-group">
            <legend>Mouth</legend>
            <div className={CHOICE_GRID_CLASS}>
              {avatarMouths.map((mouth) => (
                <Choice
                  key={mouth}
                  group={`${id}-mouth`}
                  label={mouthLabels[mouth]}
                  checked={(geometric.mouth ?? "none") === mouth}
                  onSelect={() => updateGeometric({ mouth })}
                >
                  <Avatar
                    avatar={{
                      ...geometric,
                      mouth,
                      accessory: "none",
                      headwear: "none",
                      eyewear: "none",
                    }}
                    size={44}
                    reducedMotion
                  />
                </Choice>
              ))}
            </div>
          </fieldset>

          <fieldset className="choice-group">
            <legend>Headwear</legend>
            <div className={CHOICE_GRID_CLASS}>
              {avatarHeadwear.map((headwear) => (
                <Choice
                  key={headwear}
                  group={`${id}-headwear`}
                  label={headwearLabels[headwear]}
                  checked={currentHeadwear === headwear}
                  onSelect={() =>
                    updateGeometric({
                      headwear,
                      eyewear: currentEyewear,
                      accessory: legacyAccessoryFor(headwear, currentEyewear),
                    })
                  }
                >
                  <Avatar
                    avatar={{
                      ...geometric,
                      headwear,
                      eyewear: currentEyewear,
                      accessory: legacyAccessoryFor(headwear, currentEyewear),
                    }}
                    size={44}
                    reducedMotion
                  />
                </Choice>
              ))}
            </div>
          </fieldset>

          <fieldset className="choice-group">
            <legend>Eyewear</legend>
            <div className={CHOICE_GRID_CLASS}>
              {avatarEyewear.map((eyewear) => (
                <Choice
                  key={eyewear}
                  group={`${id}-eyewear`}
                  label={eyewearLabels[eyewear]}
                  checked={currentEyewear === eyewear}
                  onSelect={() =>
                    updateGeometric({
                      headwear: currentHeadwear,
                      eyewear,
                      accessory: legacyAccessoryFor(currentHeadwear, eyewear),
                    })
                  }
                >
                  <Avatar
                    avatar={{
                      ...geometric,
                      headwear: currentHeadwear,
                      eyewear,
                      accessory: legacyAccessoryFor(currentHeadwear, eyewear),
                    }}
                    size={44}
                    reducedMotion
                  />
                </Choice>
              ))}
            </div>
          </fieldset>

          <fieldset className="choice-group">
            <legend>Flair</legend>
            <div className={CHOICE_GRID_CLASS}>
              {avatarFlairs.map((flair) => (
                <Choice
                  key={flair}
                  group={`${id}-flair`}
                  label={flairLabels[flair]}
                  checked={(geometric.flair ?? "none") === flair}
                  onSelect={() => updateGeometric({ flair })}
                >
                  <Avatar avatar={{ ...geometric, flair }} size={44} reducedMotion />
                </Choice>
              ))}
            </div>
          </fieldset>

          <SegmentedField
            legend="Motion vibe"
            name={`${id}-vibe`}
            value={geometric.vibe ?? "lively"}
            options={vibeOptions}
            onSelect={(vibe) => updateGeometric({ vibe })}
          />

          <fieldset className="choice-group eye-tuning">
            <legend>Fine-tune eyes</legend>
            {sliders.map(([key, label]) => (
              <label key={key} htmlFor={`${id}-${key}`} className="mb-3.5">
                <span className="flex justify-between text-[0.8125rem]">
                  {label}
                  <output className="tabular-nums text-muted-text">
                    {Math.round((geometric[key] ?? 1) * 100)}%
                  </output>
                </span>
                <input
                  id={`${id}-${key}`}
                  type="range"
                  className="border-0 bg-transparent accent-brand"
                  min="0.6"
                  max="1.5"
                  step="0.05"
                  value={geometric[key] ?? 1}
                  onChange={(event) => updateGeometric({ [key]: Number(event.target.value) })}
                />
              </label>
            ))}
            {sliders.some(([key]) => (geometric[key] ?? 1) !== 1) && (
              <button
                type="button"
                className="text-button border-0 px-0 py-1 text-[0.8125rem] text-brand hover:enabled:bg-transparent hover:enabled:underline"
                onClick={() =>
                  updateGeometric({
                    eyeWidth: undefined,
                    eyeHeight: undefined,
                    eyeSpacing: undefined,
                  })
                }
              >
                Reset eyes
              </button>
            )}
          </fieldset>
        </>
      ) : wisp ? (
        <>
          <fieldset className="choice-group">
            <legend>Variant</legend>
            <div className={CHOICE_GRID_CLASS}>
              {wispVariants.map((variant) => (
                <Choice
                  key={variant}
                  group={`${id}-wisp-variant`}
                  label={wispVariantLabels[variant]}
                  checked={wisp.variant === variant}
                  onSelect={() => updateWisp({ variant })}
                >
                  <Avatar avatar={{ ...wisp, variant }} size={44} reducedMotion />
                </Choice>
              ))}
            </div>
          </fieldset>

          <fieldset className="choice-group">
            <legend>Color</legend>
            <div className="swatches flex flex-wrap gap-2.5">
              {wispColors.map((color) => (
                <label key={color} className={SWATCH_CLASS} style={{ background: color }}>
                  <input
                    className="sr-only"
                    type="radio"
                    name={`${id}-color`}
                    aria-label={avatarColorLabel(color)}
                    checked={sameHex(wisp.color, color)}
                    onChange={() => updateWisp({ color })}
                  />
                </label>
              ))}
              <label
                className={CUSTOM_SWATCH_CLASS}
                title="Custom color"
                data-selected={!wispColors.some((color) => sameHex(wisp.color, color))}
              >
                <span className="sr-only">Custom color</span>
                <input
                  type="color"
                  className="absolute inset-0 h-full w-full cursor-pointer border-0 p-0 opacity-0"
                  value={normalizeColorInput(wisp.color)}
                  onChange={(event) => updateWisp({ color: event.target.value })}
                />
              </label>
            </div>
          </fieldset>

          <fieldset className="choice-group">
            <legend>Ink color</legend>
            <div className="swatches flex flex-wrap items-center gap-2.5">
              <button
                type="button"
                className={AUTO_BUTTON_CLASS}
                aria-label="Auto ink color"
                aria-pressed={!wisp.inkColor}
                onClick={() => updateWisp({ inkColor: undefined })}
              >
                <span
                  className="h-3.5 w-3.5 rounded-full border border-black/15"
                  style={{ background: defaultWispInk(wisp.color, darkSurface) }}
                  aria-hidden="true"
                />
                Auto
              </button>
              {wispInkSwatches.map(({ hex, label }) => (
                <label
                  key={hex}
                  className={SWATCH_CLASS}
                  style={{ background: hex }}
                  title={`${label} (${hex})`}
                >
                  <input
                    className="sr-only"
                    type="radio"
                    name={`${id}-wisp-ink`}
                    aria-label={`Ink color ${label}`}
                    checked={sameHex(wisp.inkColor, hex)}
                    onChange={() => updateWisp({ inkColor: hex })}
                  />
                </label>
              ))}
              <label
                className={CUSTOM_SWATCH_CLASS}
                style={
                  wisp.inkColor &&
                  !wispInkSwatches.some((swatch) => sameHex(wisp.inkColor, swatch.hex))
                    ? { background: wisp.inkColor }
                    : undefined
                }
                title="Custom ink color"
                data-selected={Boolean(
                  wisp.inkColor &&
                  !wispInkSwatches.some((swatch) => sameHex(wisp.inkColor, swatch.hex)),
                )}
              >
                <span className="sr-only">Custom ink color</span>
                <input
                  type="color"
                  className="absolute inset-0 h-full w-full cursor-pointer border-0 p-0 opacity-0"
                  value={normalizeColorInput(
                    wisp.inkColor ?? defaultWispInk(wisp.color, darkSurface),
                  )}
                  onChange={(event) => updateWisp({ inkColor: event.target.value })}
                />
              </label>
            </div>
          </fieldset>

          <fieldset className="choice-group">
            <legend>Stroke style</legend>
            <div className={CHOICE_GRID_CLASS}>
              {wispStrokeStyles.map((strokeStyle) => (
                <Choice
                  key={strokeStyle}
                  group={`${id}-wisp-stroke`}
                  label={wispStrokeLabels[strokeStyle]}
                  checked={(wisp.strokeStyle ?? "smooth") === strokeStyle}
                  onSelect={() => updateWisp({ strokeStyle })}
                >
                  <Avatar avatar={{ ...wisp, strokeStyle }} size={44} reducedMotion />
                </Choice>
              ))}
            </div>
          </fieldset>

          <fieldset className="choice-group">
            <legend>Core style</legend>
            <div className={CHOICE_GRID_CLASS}>
              {wispCoreStyles.map((coreStyle) => (
                <Choice
                  key={coreStyle}
                  group={`${id}-wisp-core`}
                  label={wispCoreLabels[coreStyle]}
                  checked={(wisp.coreStyle ?? "solid") === coreStyle}
                  onSelect={() => updateWisp({ coreStyle })}
                >
                  <Avatar avatar={{ ...wisp, coreStyle }} size={44} reducedMotion />
                </Choice>
              ))}
            </div>
          </fieldset>

          <fieldset className="choice-group">
            <legend>Variation</legend>
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <button
                type="button"
                className="inline-flex min-h-[38px] items-center gap-1.5 rounded-[10px] border border-line bg-raised px-3 py-1.5 text-[0.8125rem] font-medium text-ink hover:enabled:border-brand hover:enabled:bg-accent-soft phone:min-h-[44px]"
                onClick={() => updateWisp({ seed: ((wisp.seed ?? 0) + 37) % 1000 })}
              >
                Shuffle variation
              </button>
              <output
                className="tabular-nums text-[0.8125rem] font-medium text-muted-text"
                htmlFor={`${id}-wisp-seed`}
                aria-label="Variation seed"
              >
                #{wisp.seed ?? 0}
              </output>
            </div>
            <label htmlFor={`${id}-wisp-seed`} className="m-0">
              <span className="text-[0.8125rem] text-muted-text">Seed</span>
              <input
                id={`${id}-wisp-seed`}
                type="range"
                className="border-0 bg-transparent accent-brand"
                min="0"
                max="999"
                step="1"
                value={wisp.seed ?? 0}
                onChange={(event) => updateWisp({ seed: Number(event.target.value) })}
              />
            </label>
          </fieldset>

          <fieldset className="choice-group">
            <legend>Eyes</legend>
            <div className={CHOICE_GRID_CLASS}>
              {wispEyes.map((eyes) => (
                <Choice
                  key={eyes}
                  group={`${id}-wisp-eyes`}
                  label={wispEyeLabels[eyes]}
                  checked={(wisp.eyes ?? "none") === eyes}
                  onSelect={() => updateWisp({ eyes })}
                >
                  <Avatar avatar={{ ...wisp, eyes }} size={44} reducedMotion />
                </Choice>
              ))}
            </div>
          </fieldset>

          <SegmentedField
            legend="Motion vibe"
            name={`${id}-wisp-vibe`}
            value={wisp.vibe ?? "lively"}
            options={vibeOptions}
            onSelect={(vibe) => updateWisp({ vibe })}
          />
        </>
      ) : null}
    </>
  );
});

/**
 * Visual avatar customization. Portrait upload and generation stay with the
 * caller, which owns storage; they render as `portraitControls`.
 */
export const AvatarEditor = memo(function AvatarEditor({
  avatar,
  onChange,
  name,
  portraitControls,
  compactPreview = false,
}: {
  avatar: AvatarConfig;
  onChange: (avatar: AvatarConfig) => void;
  name?: string;
  portraitControls?: ReactNode;
  compactPreview?: boolean;
}) {
  const id = useId();
  const [preview, setPreview] = useState<ActivityState>("idle");
  const [previewProp, setPreviewProp] = useState<AvatarProp | undefined>(undefined);
  const geometric = avatar.mode === "geometric" ? avatar : null;
  const wisp = avatar.mode === "wisp" ? avatar : null;
  const deferredAvatar = useDeferredValue(avatar);
  const latestAvatar = useRef<AvatarConfig>(avatar);

  // Switching styles keeps every earlier choice across Character, Wisp, and Portrait.
  const lastGeometric = useRef<GeometricAvatar>(geometric ?? defaultAvatar);
  const lastWisp = useRef<WispAvatar | null>(wisp);
  const lastPortrait = useRef<PortraitAvatar | null>(
    avatar.mode === "portrait" && avatar.src ? avatar : null,
  );
  useInsertionEffect(() => {
    latestAvatar.current = avatar;
    if (avatar.mode === "geometric") lastGeometric.current = avatar;
    else if (avatar.mode === "wisp") lastWisp.current = avatar;
    else if (avatar.src) lastPortrait.current = avatar;
  });

  const switchMode = (mode: AvatarConfig["mode"]) => {
    if (mode === avatar.mode) return;
    if (mode === "geometric") onChange(lastGeometric.current);
    else if (mode === "wisp") onChange(lastWisp.current ?? defaultWisp);
    else onChange(lastPortrait.current ?? { mode: "portrait", src: "", origin: "uploaded" });
  };

  const showWorkingProps = preview === "working" && avatar.mode !== "portrait";
  const stageProp = showWorkingProps ? previewProp : undefined;
  const previewNote =
    avatar.mode === "portrait"
      ? "Preview only. Real activity comes from the live assistant."
      : "Preview only. Tap the avatar to boop. Real activity comes from the live assistant.";

  return (
    <div
      className={cn(
        "avatar-editor relative min-w-0 [&_fieldset]:m-0 [&_fieldset]:mb-[22px] [&_fieldset]:min-w-0 [&_fieldset]:border-0 [&_fieldset]:p-0 [&_legend]:mb-2.5 [&_legend]:p-0 [&_legend]:text-[0.8125rem] [&_legend]:font-semibold [&_.avatar-portrait-group]:grid [&_.avatar-portrait-group]:gap-3 [&_.avatar-portrait-group>p]:m-0 [&_.avatar-portrait-group_label]:m-0 [&_.avatar-portrait-group>button]:min-h-[44px] [&_.avatar-portrait-group>button]:justify-self-start [&_.avatar-portrait-group_input[type='file']]:min-h-[44px] [&_.avatar-portrait-group_input[type='file']]:w-full [&_.avatar-portrait-group_input[type='file']]:p-2 [&_.avatar-portrait-group_input[type='file']]:text-sm [&_.avatar-portrait-group_fieldset]:m-0 [&_.avatar-operation]:flex [&_.avatar-operation]:items-center [&_.avatar-operation]:gap-2 [&_.avatar-operation]:text-sm [&_.avatar-operation]:text-message-meta [&_.avatar-save-actions]:z-3 [&_.avatar-save-actions]:justify-end [&_.avatar-save-actions>button]:min-h-[44px] [&_.avatar-save-actions_.avatar-operation]:m-0 [&_.avatar-save-actions_.avatar-operation]:min-w-[min(100%,10rem)] [&_.avatar-save-actions_.avatar-operation]:flex-1 [&_.portrait-prompt-limit]:text-sm [&_.portrait-prompt-limit]:leading-normal [&_.portrait-prompt-limit]:text-muted-text [&_.portrait-prompt-limit[data-invalid='true']]:text-danger",
        compactPreview && "avatar-editor--compact",
      )}
    >
      <div
        className={cn(
          "avatar-stage mb-[22px] flex flex-col items-center gap-[18px] rounded-[18px] bg-[radial-gradient(circle_at_50%_38%,var(--raised)_0_28%,transparent_62%),var(--rail)] px-4 pt-7 pb-3.5 [&>p]:m-0 [&>p]:text-center [&>p]:text-[0.8125rem] [&>p]:leading-normal [&>p]:text-message-meta",
          compactPreview &&
            "sticky top-[-26px] z-2 mx-[-26px] mt-0 mb-[22px] flex-row gap-4 rounded-none border-b border-line bg-surface bg-none px-[26px] py-3 phone:top-[-20px] phone:mx-[-20px] phone:px-5 [.settings-content>.avatar-editor--compact:first-child_&]:mt-[-26px] phone:[.settings-content>.avatar-editor--compact:first-child_&]:mt-[-20px]",
        )}
      >
        {compactPreview && avatar.mode === "portrait" && !avatar.src ? (
          <div
            className="avatar-portrait-empty grid h-16 w-16 shrink-0 place-items-center rounded-full bg-rail text-muted-text"
            role="img"
            aria-label="No portrait selected"
          >
            <Icon name="robot" size={36} />
          </div>
        ) : (
          <Avatar
            avatar={avatar}
            state={preview}
            prop={stageProp}
            size={compactPreview ? 64 : 124}
            name={name}
            interactive={avatar.mode !== "portrait"}
          />
        )}
        {compactPreview ? (
          <div className="avatar-preview-controls flex min-w-0 max-w-[24rem] flex-1 flex-wrap gap-2">
            <label className="m-0 grid min-w-[7.5rem] flex-1 gap-1 text-[0.8125rem] text-muted-text">
              Preview state
              <select
                className="min-h-[44px] w-full rounded-[10px] border border-line bg-raised px-2.5 py-1.5 text-sm text-ink"
                aria-describedby={`${id}-preview-note`}
                disabled={avatar.mode === "portrait" && !avatar.src}
                value={preview}
                onChange={(event) => setPreview(event.target.value as ActivityState)}
              >
                {previewStates.map((state) => (
                  <option key={state} value={state}>
                    {stateLabels[state]}
                  </option>
                ))}
              </select>
            </label>
            {showWorkingProps && (
              <label className="m-0 grid min-w-[6.5rem] flex-1 gap-1 text-[0.8125rem] text-muted-text">
                Tool prop
                <select
                  className="min-h-[44px] w-full rounded-[10px] border border-line bg-raised px-2.5 py-1.5 text-sm text-ink"
                  value={previewProp ?? "none"}
                  onChange={(event) =>
                    setPreviewProp(
                      event.target.value === "none"
                        ? undefined
                        : (event.target.value as AvatarProp),
                    )
                  }
                >
                  {toolPropOptions.map(([value, label]) => (
                    <option key={value ?? "none"} value={value ?? "none"}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>
        ) : (
          <>
            <div
              className="avatar-stage-states flex flex-wrap justify-center gap-1.5"
              role="group"
              aria-label="Preview a state"
            >
              {previewStates.map((state) => (
                <button
                  type="button"
                  key={state}
                  className="rounded-full bg-raised px-[11px] py-1.5 text-xs hover:enabled:bg-accent-soft aria-pressed:border-brand aria-pressed:bg-brand aria-pressed:text-surface aria-pressed:hover:enabled:bg-brand phone:min-h-[44px]"
                  disabled={avatar.mode === "portrait" && !avatar.src}
                  aria-pressed={preview === state}
                  onClick={() => setPreview(state)}
                >
                  {stateLabels[state]}
                </button>
              ))}
            </div>
            {showWorkingProps && (
              <div
                className="avatar-stage-props flex flex-wrap items-center justify-center gap-1.5"
                role="group"
                aria-label="Tool prop"
              >
                <span className="text-xs text-muted-text">Tool</span>
                {toolPropOptions.map(([value, label]) => (
                  <button
                    type="button"
                    key={value ?? "none"}
                    className="rounded-full bg-raised px-2.5 py-1 text-xs hover:enabled:bg-accent-soft aria-pressed:border-brand aria-pressed:bg-brand aria-pressed:text-surface aria-pressed:hover:enabled:bg-brand phone:min-h-[44px]"
                    aria-pressed={previewProp === value}
                    onClick={() => setPreviewProp(value)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            )}
            <p>{previewNote}</p>
          </>
        )}
      </div>
      {compactPreview && (
        <p
          className="avatar-preview-note m-0 mb-5 text-[0.8125rem] leading-normal text-message-meta"
          id={`${id}-preview-note`}
        >
          {previewNote}
        </p>
      )}

      <SegmentedField
        legend="Style"
        name={`${id}-mode`}
        value={avatar.mode}
        options={modes}
        onSelect={switchMode}
      />

      {avatar.mode === "portrait" ? (
        portraitControls
      ) : (
        <AvatarOptionTiles
          id={id}
          avatar={deferredAvatar.mode === "portrait" ? avatar : deferredAvatar}
          latestAvatar={latestAvatar}
          onChange={onChange}
        />
      )}
    </div>
  );
});
