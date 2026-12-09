import { useId, useInsertionEffect, useRef, useState, type ReactNode } from "react";
import {
  avatarShapeGroups,
  type Accessory,
  type ActivityState,
  type Avatar as AvatarConfig,
  type AvatarShape,
  type Eyes,
} from "../shared/types";
import { Avatar, avatarColors, defaultAvatar, stateLabels } from "./Avatar";
import { cn } from "../lib/utils";
import { Icon } from "./Icon";
import { isSeasonal, seasonalColors, shapeGroups, shapeLabel } from "./avatar-shapes";

type DrawnAvatar = Exclude<AvatarConfig, { mode: "portrait" }>;

const eyeStyles: Eyes[] = ["oval", "round", "visor", "spark"];
const accessories: Accessory[] = ["none", "hat", "glasses"];
const previewStates: ActivityState[] = [
  "idle",
  "thinking",
  "working",
  "waiting",
  "blocked",
  "done",
];
const modes = [
  ["geometric", "Character"],
  ["portrait", "Portrait"],
] as const;
const accessoryNames: Record<Accessory, string> = {
  none: "None",
  hat: "Cowboy hat",
  glasses: "Glasses",
};
const sliders = [
  ["eyeWidth", "Eye width"],
  ["eyeHeight", "Eye height"],
  ["eyeSpacing", "Eye spacing"],
] as const;
const title = (value: string) => value[0].toUpperCase() + value.slice(1);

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
    <label className="choice group m-0 flex cursor-pointer items-center gap-1.5 text-[0.8125rem] text-muted-text">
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
      <span className="choice-label peer-checked:font-semibold peer-checked:text-ink">{label}</span>
    </label>
  );
}

/**
 * Visual avatar customization. Portrait upload and generation stay with the
 * caller, which owns storage; they render as `portraitControls`.
 */
export function AvatarEditor({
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
  const drawn = avatar.mode === "portrait" ? null : avatar;
  // Switching styles keeps every earlier choice: the drawn character as it was, and a
  // portrait chosen before.
  const lastDrawn = useRef<DrawnAvatar>(drawn ?? defaultAvatar);
  const lastPortrait = useRef(avatar.mode === "portrait" ? avatar : null);
  useInsertionEffect(() => {
    if (drawn) lastDrawn.current = drawn;
    if (avatar.mode === "portrait" && avatar.src) lastPortrait.current = avatar;
  });
  const switchMode = (mode: AvatarConfig["mode"]) => {
    if (mode === avatar.mode) return;
    if (mode === "geometric") onChange(lastDrawn.current);
    else onChange(lastPortrait.current ?? { mode: "portrait", src: "", origin: "uploaded" });
  };
  const update = (patch: Partial<DrawnAvatar>) => drawn && onChange({ ...drawn, ...patch });
  // A seasonal shape arrives in its own color; every other shape keeps the one already chosen.
  const tint = (shape: AvatarShape) => (isSeasonal(shape) ? { color: seasonalColors[shape] } : {});
  return (
    <div
      className={cn(
        "avatar-editor relative [&_fieldset]:m-0 [&_fieldset]:mb-[22px] [&_fieldset]:min-w-0 [&_fieldset]:border-0 [&_fieldset]:p-0 [&_legend]:mb-2.5 [&_legend]:p-0 [&_legend]:text-[0.8125rem] [&_legend]:font-semibold [&_.avatar-portrait-group]:grid [&_.avatar-portrait-group]:gap-3 [&_.avatar-portrait-group>p]:m-0 [&_.avatar-portrait-group_label]:m-0 [&_.avatar-portrait-group>button]:min-h-[44px] [&_.avatar-portrait-group>button]:justify-self-start [&_.avatar-portrait-group_input[type='file']]:min-h-[44px] [&_.avatar-portrait-group_input[type='file']]:w-full [&_.avatar-portrait-group_input[type='file']]:p-2 [&_.avatar-portrait-group_input[type='file']]:text-sm [&_.avatar-portrait-group_fieldset]:m-0 [&_.avatar-operation]:flex [&_.avatar-operation]:items-center [&_.avatar-operation]:gap-2 [&_.avatar-operation]:text-sm [&_.avatar-operation]:text-message-meta [&_.avatar-save-actions]:z-3 [&_.avatar-save-actions]:justify-end [&_.avatar-save-actions>button]:min-h-[44px] [&_.avatar-save-actions_.avatar-operation]:m-0 [&_.avatar-save-actions_.avatar-operation]:min-w-[min(100%,10rem)] [&_.avatar-save-actions_.avatar-operation]:flex-1 [&_.portrait-prompt-limit]:text-sm [&_.portrait-prompt-limit]:leading-normal [&_.portrait-prompt-limit]:text-muted-text [&_.portrait-prompt-limit[data-invalid='true']]:text-danger",
        compactPreview && "avatar-editor--compact",
      )}
    >
      <div
        className={cn(
          "avatar-stage mb-[22px] flex flex-col items-center gap-[18px] rounded-[18px] bg-[radial-gradient(circle_at_50%_38%,var(--raised)_0_28%,transparent_62%),var(--rail)] px-4 pt-7 pb-3.5 [&>p]:m-0 [&>p]:text-[0.8125rem] [&>p]:leading-normal [&>p]:text-message-meta",
          compactPreview &&
            "sticky top-[-26px] z-2 mx-[-26px] mt-0 mb-[22px] flex-row gap-4 rounded-none border-b border-line bg-surface bg-none px-[26px] py-3 phone:top-[-20px] phone:mx-[-20px] phone:px-5 [.settings-content>.avatar-editor--compact:first-child_&]:mt-[-26px] phone:[.settings-content>.avatar-editor--compact:first-child_&]:mt-[-20px]",
        )}
      >
        {compactPreview && avatar.mode === "portrait" && !avatar.src ? (
          <div
            className={cn(
              "avatar-portrait-empty grid shrink-0 place-items-center rounded-full bg-rail text-muted-text",
              compactPreview ? "h-16 w-16" : "h-[124px] w-[124px]",
            )}
            role="img"
            aria-label="No portrait selected"
          >
            <Icon name="robot" size={compactPreview ? 36 : 56} />
          </div>
        ) : (
          <Avatar avatar={avatar} state={preview} size={compactPreview ? 64 : 124} name={name} />
        )}
        {compactPreview ? (
          <div className="avatar-preview-controls min-w-0 max-w-[20rem] flex-1">
            <label className="m-0 grid gap-1 text-[0.8125rem] text-muted-text">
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
            <p>Preview only. Real activity comes from the live assistant.</p>
          </>
        )}
      </div>
      {compactPreview && (
        <p
          className="avatar-preview-note m-0 mb-5 text-[0.8125rem] leading-normal text-message-meta"
          id={`${id}-preview-note`}
        >
          Preview only. Real activity comes from the live assistant.
        </p>
      )}
      <fieldset className="segmented flex flex-wrap gap-1 rounded-[14px] bg-rail !p-1">
        <legend className="float-left mt-0.5 mr-1.5 mb-2 ml-1.5 w-full">Style</legend>
        {modes.map(([mode, label]) => (
          <label
            key={mode}
            className="group m-0 flex-1 cursor-pointer text-center text-[0.8125rem]"
          >
            <input
              className="peer sr-only"
              type="radio"
              name={`${id}-mode`}
              checked={avatar.mode === mode}
              onChange={() => switchMode(mode)}
            />
            <span className="block rounded-[10px] px-2.5 py-[9px] text-muted-text transition-[background-color,color,box-shadow] duration-140 ease-out group-hover:text-ink peer-checked:bg-raised peer-checked:font-semibold peer-checked:text-ink peer-checked:shadow-[0_1px_4px_#1b251a1a] peer-focus-visible:outline-[3px] peer-focus-visible:outline-brand peer-focus-visible:outline-offset-2 motion-reduce:transition-none">
              {label}
            </span>
          </label>
        ))}
      </fieldset>
      {drawn ? (
        <>
          <fieldset className="choice-group">
            <legend>Shape</legend>
            {shapeGroups.map((group) => (
              <div key={group.id} role="group" aria-labelledby={`${id}-${group.id}`}>
                <p
                  className="choice-category mt-[18px] mb-2.5 text-xs font-semibold text-muted-text"
                  id={`${id}-${group.id}`}
                >
                  {group.label}
                </p>
                <div className="choice-grid grid grid-cols-[repeat(auto-fill,minmax(min(100%,4.5rem),1fr))] gap-2 phone:grid-cols-[repeat(auto-fill,minmax(min(100%,4rem),1fr))]">
                  {avatarShapeGroups[group.id].map((shape: AvatarShape) => (
                    <Choice
                      key={shape}
                      group={`${id}-shape`}
                      label={shapeLabel(shape)}
                      checked={drawn.shape === shape}
                      onSelect={() => update({ shape, ...tint(shape) })}
                    >
                      <Avatar
                        avatar={{ ...drawn, shape, ...tint(shape), accessory: "none" }}
                        size={44}
                        reducedMotion
                      />
                    </Choice>
                  ))}
                </div>
              </div>
            ))}
          </fieldset>
          <fieldset className="choice-group">
            <legend>Color</legend>
            <div className="swatches flex flex-wrap gap-2.5">
              {avatarColors.map((color) => (
                <label
                  key={color}
                  className="swatch relative m-0 h-8 w-8 cursor-pointer rounded-full shadow-[inset_0_0_0_1px_#0000001a] outline-1 outline-muted-text outline-offset-1 has-[input:checked]:shadow-[0_0_0_2px_var(--surface),0_0_0_4px_var(--accent)] has-[input:focus-visible]:outline-[3px] has-[input:focus-visible]:outline-brand has-[input:focus-visible]:outline-offset-2 phone:h-[44px] phone:w-[44px]"
                  style={{ background: color }}
                >
                  <input
                    className="sr-only"
                    type="radio"
                    name={`${id}-color`}
                    aria-label={`Color ${color}`}
                    checked={drawn.color.toLowerCase() === color.toLowerCase()}
                    onChange={() => update({ color })}
                  />
                </label>
              ))}
              <label
                className="swatch swatch-custom relative m-0 h-8 w-8 cursor-pointer overflow-hidden rounded-full bg-[conic-gradient(#ff263c,#ff9800,#ffd600,#00bca6,#1084fe,#9159fe,#ff309b,#ff263c)] shadow-[inset_0_0_0_1px_#0000001a] outline-1 outline-muted-text outline-offset-1 has-[input:focus-visible]:outline-[3px] has-[input:focus-visible]:outline-brand has-[input:focus-visible]:outline-offset-2 data-[selected='true']:shadow-[0_0_0_2px_var(--surface),0_0_0_4px_var(--accent)] phone:h-[44px] phone:w-[44px]"
                title="Custom color"
                data-selected={
                  !avatarColors.some((color) => color.toLowerCase() === drawn.color.toLowerCase())
                }
              >
                <span className="sr-only">Custom color</span>
                <input
                  type="color"
                  className="absolute inset-0 h-full w-full cursor-pointer border-0 p-0 opacity-0"
                  value={drawn.color}
                  onChange={(e) => update({ color: e.target.value })}
                />
              </label>
            </div>
          </fieldset>
          <fieldset className="choice-group">
            <legend>Eyes</legend>
            <div className="choice-grid grid grid-cols-[repeat(auto-fill,minmax(min(100%,4.5rem),1fr))] gap-2 phone:grid-cols-[repeat(auto-fill,minmax(min(100%,4rem),1fr))]">
              {eyeStyles.map((eyes) => (
                <Choice
                  key={eyes}
                  group={`${id}-eyes`}
                  label={title(eyes)}
                  checked={drawn.eyes === eyes}
                  onSelect={() => update({ eyes })}
                >
                  <Avatar avatar={{ ...drawn, eyes, accessory: "none" }} size={44} reducedMotion />
                </Choice>
              ))}
            </div>
          </fieldset>
          <fieldset className="choice-group">
            <legend>Accessory</legend>
            <div className="choice-grid grid grid-cols-[repeat(auto-fill,minmax(min(100%,4.5rem),1fr))] gap-2 phone:grid-cols-[repeat(auto-fill,minmax(min(100%,4rem),1fr))]">
              {accessories.map((accessory) => (
                <Choice
                  key={accessory}
                  group={`${id}-accessory`}
                  label={accessoryNames[accessory]}
                  checked={drawn.accessory === accessory}
                  onSelect={() => update({ accessory })}
                >
                  <Avatar avatar={{ ...drawn, accessory }} size={44} reducedMotion />
                </Choice>
              ))}
            </div>
          </fieldset>
          <fieldset className="choice-group eye-tuning">
            <legend>Fine-tune eyes</legend>
            {sliders.map(([key, label]) => (
              <label key={key} htmlFor={`${id}-${key}`} className="mb-3.5">
                <span className="flex justify-between text-[0.8125rem]">
                  {label}
                  <output className="tabular-nums text-muted-text">
                    {Math.round((drawn[key] ?? 1) * 100)}%
                  </output>
                </span>
                <input
                  id={`${id}-${key}`}
                  type="range"
                  className="border-0 bg-transparent accent-brand"
                  min="0.6"
                  max="1.5"
                  step="0.05"
                  value={drawn[key] ?? 1}
                  onChange={(e) => update({ [key]: Number(e.target.value) })}
                />
              </label>
            ))}
            {sliders.some(([key]) => (drawn[key] ?? 1) !== 1) && (
              <button
                type="button"
                className="text-button border-0 px-0 py-1 text-[0.8125rem] text-brand hover:enabled:bg-transparent hover:enabled:underline"
                onClick={() =>
                  update({ eyeWidth: undefined, eyeHeight: undefined, eyeSpacing: undefined })
                }
              >
                Reset eyes
              </button>
            )}
          </fieldset>
        </>
      ) : (
        portraitControls
      )}
    </div>
  );
}
