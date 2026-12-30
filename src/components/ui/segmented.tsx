import { useId, useRef } from "react";
import { cn } from "../../lib/utils";

export type SegmentOption<T extends string> = {
  value: T;
  label: string;
  /** Spoken and shown on hover when the label is abbreviated. */ name?: string | undefined;
};

/**
 * A compact single choice, like a native segmented control. It is a radio group: Tab reaches the
 * chosen segment, arrows move and choose, Home and End jump. While `busy`, it keeps focus but
 * ignores changes, so a save in progress cannot be stacked or knock focus out of the group.
 */
export function Segmented<T extends string>({
  label,
  hideLabel = false,
  value,
  options,
  busy = false,
  onChange,
}: {
  label: string;
  /** Names the group for screen readers only, where the choices explain themselves. */
  hideLabel?: boolean | undefined;
  value: T;
  options: readonly SegmentOption<T>[];
  busy?: boolean | undefined;
  onChange: (value: T) => void;
}) {
  const labelId = useId();
  const group = useRef<HTMLDivElement>(null);
  const index = options.findIndex((option) => option.value === value);
  const many = options.length > 4;
  const choose = (next: number) => {
    const option = options[next];
    if (!option || busy) return;
    group.current?.querySelectorAll<HTMLButtonElement>("[role='radio']")[next]?.focus();
    if (option.value !== value) onChange(option.value);
  };
  return (
    <div className="segmented-field @container grid min-w-0 gap-1.5">
      <span
        className={cn("segmented-label text-sm text-muted-text", hideLabel && "sr-only")}
        id={labelId}
      >
        {label}
      </span>
      <div
        ref={group}
        className={cn(
          "segmented flex gap-0.5 overflow-x-auto rounded-[11px] bg-accent-soft p-[3px] [scrollbar-width:none] @max-[16rem]:grid @max-[16rem]:grid-cols-1 @max-[16rem]:overflow-visible",
          many &&
            "segmented-many @max-[34rem]:grid @max-[34rem]:grid-cols-4 @max-[34rem]:overflow-visible @max-[16rem]:grid-cols-2",
        )}
        role="radiogroup"
        tabIndex={-1}
        aria-labelledby={labelId}
        aria-busy={busy || undefined}
        onKeyDown={(event) => {
          const last = options.length - 1,
            from = Math.max(index, 0);
          const next =
            event.key === "ArrowRight" || event.key === "ArrowDown"
              ? (from + 1) % options.length
              : event.key === "ArrowLeft" || event.key === "ArrowUp"
                ? (from - 1 + options.length) % options.length
                : event.key === "Home"
                  ? 0
                  : event.key === "End"
                    ? last
                    : -1;
          if (next < 0) return;
          event.preventDefault();
          choose(next);
        }}
      >
        {options.map((option, position) => (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={option.value === value}
            aria-label={option.name}
            title={option.name}
            aria-disabled={busy || undefined}
            tabIndex={position === (index < 0 ? 0 : index) ? 0 : -1}
            className={cn(
              "min-h-[2.75rem] flex-auto min-w-max whitespace-nowrap rounded-lg border-0 bg-transparent px-[0.375rem] py-[0.25rem] text-sm text-ink transition-[background,box-shadow] duration-120 ease-out hover:enabled:bg-[color-mix(in_srgb,var(--raised)_55%,transparent)] focus-visible:-outline-offset-2 aria-checked:bg-raised aria-checked:font-semibold aria-checked:text-brand aria-checked:shadow-[0_1px_3px_#0002] motion-reduce:transition-none",
              many && "@max-[34rem]:min-w-0",
              busy && "cursor-progress",
            )}
            onClick={() => choose(position)}
          >
            {option.label}
          </button>
        ))}
      </div>
    </div>
  );
}
