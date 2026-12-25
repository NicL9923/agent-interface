import { useEffect, useInsertionEffect, useRef, useState } from "react";
import type { ComponentProps } from "react";
import { Input } from "./ui/input";

type TimeFieldProps = Omit<
  ComponentProps<typeof Input>,
  "type" | "value" | "defaultValue" | "onChange" | "onBlur" | "onKeyDown"
> & {
  value: string;
  /**
   * Commits a changed non-empty time value on blur, Enter, or unmount. Return `false` (or a Promise
   * resolving to `false`) to keep the typed value on screen after a local validation refusal.
   */
  onCommit: (value: string) => boolean | void | Promise<boolean | void>;
};

export function TimeField({ value, disabled, onCommit, ...rest }: TimeFieldProps) {
  const [draft, setDraft] = useState<string | null>(null);
  const [savedValue, setSavedValue] = useState(value);
  const draftRef = useRef<string | null>(null);
  const valueRef = useRef(value);
  const disabledRef = useRef(disabled);
  const onCommitRef = useRef(onCommit);
  const committedRef = useRef<string | null>(null);
  const mountedRef = useRef(true);

  if (value !== savedValue) {
    setSavedValue(value);
    if (draft === value) setDraft(null);
  }

  useInsertionEffect(() => {
    draftRef.current = draft;
    valueRef.current = value;
    disabledRef.current = disabled;
    onCommitRef.current = onCommit;
    if (value !== committedRef.current && draft === null) committedRef.current = null;
  });

  const commit = () => {
    const current = draftRef.current;
    if (current === null) return;
    if (disabledRef.current || !current || current === valueRef.current) {
      setDraft(null);
      committedRef.current = null;
      return;
    }
    if (committedRef.current === current) return;
    committedRef.current = current;
    const outcome = onCommitRef.current(current);
    if (outcome === false) return;
    if (outcome && typeof outcome === "object" && "then" in outcome) {
      void Promise.resolve(outcome).then(
        (resolved) => {
          if (!mountedRef.current) return;
          if (resolved === false) return;
          setDraft((previous) => (previous === current ? null : previous));
          if (committedRef.current === current) committedRef.current = null;
        },
        () => {
          if (!mountedRef.current) return;
          setDraft((previous) => (previous === current ? null : previous));
          if (committedRef.current === current) committedRef.current = null;
        },
      );
      return;
    }
    setDraft(null);
    committedRef.current = null;
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      const current = draftRef.current;
      if (
        !disabledRef.current &&
        current &&
        current !== valueRef.current &&
        committedRef.current !== current
      ) {
        committedRef.current = current;
        void onCommitRef.current(current);
      }
    };
  }, []);

  return (
    <Input
      {...rest}
      type="time"
      value={draft ?? value}
      disabled={disabled}
      onChange={(event) => {
        committedRef.current = null;
        setDraft(event.target.value);
      }}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          commit();
        } else if (event.key === "Escape" && draft !== null) {
          event.preventDefault();
          event.stopPropagation();
          committedRef.current = null;
          setDraft(null);
        }
      }}
    />
  );
}
