import { routeUrl } from "../shared/api";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { TextareaHTMLAttributes } from "react";
import { ApiError, request } from "../client-api";
import { useAction } from "../app/use-action";
import { useResource } from "../app/use-resource";
import { FormMessage } from "./ui/form-message";
import { SettingsConfirmation } from "./SettingsConfirmation";
import { Icon } from "./Icon";
import type { MemoryDocument, MemoryEntry, ProfileMemory } from "../shared/experience";

/** The server counts Unicode scalars. Infer only known overhead between entries. */
export function memoryDraftSize(
  document: MemoryDocument,
  entries: MemoryEntry[],
): number | undefined {
  const lengths = (texts: string[]) =>
    texts.reduce((sum, text) => sum + Array.from(text).length, 0);
  const texts = entries.map((entry) => entry.text.trim());
  const textSize = lengths(texts);
  if (texts.length <= 1) return textSize;
  if (document.entries.length < 2) return undefined;
  const overhead =
    (document.charCount - lengths(document.entries.map((entry) => entry.text))) /
    (document.entries.length - 1);
  return Number.isInteger(overhead) && overhead >= 0
    ? textSize + overhead * (texts.length - 1)
    : undefined;
}

function MemoryText({
  value,
  ...props
}: TextareaHTMLAttributes<HTMLTextAreaElement> & { value: string }) {
  const field = useRef<HTMLTextAreaElement>(null);
  const [clipped, setClipped] = useState(false);
  const hint = useId();
  const fit = useCallback(() => {
    const element = field.current;
    if (!element) return;
    const scroll = element.scrollTop;
    element.style.height = "auto";
    const border = element.offsetHeight - element.clientHeight;
    element.style.height = `${element.scrollHeight + border}px`;
    element.scrollTop = scroll;
    setClipped(element.scrollHeight > element.clientHeight + 1);
  }, []);
  useLayoutEffect(fit, [value, fit]);
  useEffect(() => {
    const element = field.current;
    let width = element?.clientWidth;
    let observer: ResizeObserver | undefined;
    if (element && typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(() => {
        const next = field.current?.clientWidth;
        if (next !== width) {
          width = next;
          fit();
        }
      });
      observer.observe(element);
    }
    window.addEventListener("resize", fit);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", fit);
    };
  }, [fit]);
  return (
    <>
      <textarea
        {...props}
        ref={field}
        value={value}
        rows={3}
        aria-describedby={[props["aria-describedby"], clipped ? hint : ""]
          .filter(Boolean)
          .join(" ")}
      />
      {clipped && (
        <span id={hint} className="memory-scroll-hint text-sm leading-[1.5] text-muted-text">
          Scroll within this entry to read more.
        </span>
      )}
    </>
  );
}

function MemoryEditor({
  document,
  botId,
  busy,
  filter = "",
  notice,
  onSaved,
  onDirty,
  onEdit,
  onSaving,
}: {
  document: MemoryDocument;
  botId: string;
  busy: boolean;
  filter?: string | undefined;
  notice?: string | undefined;
  onSaved: (target: string, memory: ProfileMemory) => void;
  onDirty: (target: string, dirty: boolean) => void;
  onEdit: (target: string) => void;
  onSaving: (target: string, saving: boolean) => void;
}) {
  const [entries, setEntries] = useState(document.entries.map((entry) => ({ ...entry })));
  const { busy: saving, error, run, setError } = useAction();
  const [focused, setFocused] = useState<number>();
  const [conflict, setConflict] = useState(false);
  const [forget, setForget] = useState<string | null>(null);
  const headingId = useId(),
    countId = useId(),
    limitId = useId(),
    dirtyHintId = useId();
  const pendingEntryFocus = useRef<number | null>(null);
  const sectionRef = useRef<HTMLElement>(null);
  const errorRef = useRef<HTMLParagraphElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const noticeRef = useRef<HTMLParagraphElement>(null);
  const keepRef = useRef<HTMLButtonElement>(null);
  const changed = JSON.stringify(entries) !== JSON.stringify(document.entries);
  const size = memoryDraftSize(document, entries);
  const over = size !== undefined && size > document.charLimit;
  const label = document.target === "user" ? "About this profile" : document.label;
  const locked = saving || busy || conflict || !document.enabled;
  const canMoveFocus = () => {
    const section = sectionRef.current,
      active = section?.ownerDocument.activeElement;
    return (
      !!section && (active === section.ownerDocument.body || (!!active && section.contains(active)))
    );
  };
  useEffect(() => {
    if (pendingEntryFocus.current === null) return;
    const field = sectionRef.current?.querySelector<HTMLTextAreaElement>(
      `textarea[data-entry-index="${pendingEntryFocus.current}"]`,
    );
    field?.focus();
    pendingEntryFocus.current = null;
  }, [entries.length]);
  useEffect(() => {
    onSaving(document.target, saving);
  }, [document.target, saving, onSaving]);
  useEffect(() => () => onSaving(document.target, false), [document.target, onSaving]);
  useEffect(() => {
    if (forget) keepRef.current?.focus();
  }, [forget]);
  useEffect(() => {
    if (notice && !changed && canMoveFocus()) {
      noticeRef.current?.focus();
      noticeRef.current?.scrollIntoView({ block: "nearest" });
    }
  }, [notice, changed]);
  const restoreHeading = () =>
    requestAnimationFrame(() => {
      headingRef.current?.focus();
      headingRef.current?.scrollIntoView({ block: "start" });
    });
  useEffect(() => {
    onDirty(document.target, changed);
  }, [document.target, changed, onDirty]);
  useEffect(() => () => onDirty(document.target, false), [document.target, onDirty]);
  useEffect(() => {
    if (!error || !canMoveFocus()) return;
    const message = errorRef.current;
    if (!message) return;
    message.focus({ preventScroll: true });
    const box = message.getBoundingClientRect(),
      view = message.closest(".settings-content")?.getBoundingClientRect();
    if (!view || box.top < view.top + 12 || box.bottom > view.bottom - 12)
      message.scrollIntoView({ block: "start" });
  }, [error]);
  const edit = (next: MemoryEntry[]) => {
    setEntries(next);
    onEdit(document.target);
  };
  const params = { id: botId, target: document.target };
  const mutate = (work: () => Promise<ProfileMemory>) =>
    run(work, {
      onSuccess: (result) => onSaved(document.target, result),
      onError: (cause) => {
        if (cause instanceof ApiError && cause.status === 409) setConflict(true);
      },
    });
  const needle = filter.trim().toLowerCase();
  return (
    <section
      ref={sectionRef}
      className="memory-document border-t border-line py-6 [&_.memory-heading+.form-error]:mt-0 [&_.memory-heading+.form-error]:mb-4"
      data-memory-target={document.target}
      aria-labelledby={headingId}
    >
      <div className="memory-heading mb-4 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1.5">
        <h3
          id={headingId}
          ref={headingRef}
          tabIndex={-1}
          className="m-0 text-[1.0625rem] leading-[1.5]"
        >
          {label}
        </h3>
        <small
          id={countId}
          className={
            over
              ? "memory-count-over text-sm leading-[1.5] text-danger tabular-nums"
              : "text-sm leading-[1.5] text-muted-text tabular-nums"
          }
        >
          {size === undefined
            ? `Saved size: ${document.charCount.toLocaleString()}`
            : size.toLocaleString()}{" "}
          / {document.charLimit.toLocaleString()} characters
        </small>
      </div>
      {error && conflict && (
        <FormMessage tone="error" ref={errorRef} tabIndex={-1}>
          {error}
          {changed
            ? " Your edits are kept. Copy any text you want to keep, then reload profile memory to continue."
            : " Reload profile memory before editing again."}
        </FormMessage>
      )}
      {!document.enabled && (
        <p className="memory-note mt-0 mb-4 text-sm leading-[1.6] text-muted-text">
          Editing is disabled for this assistant. You can still read and copy these notes.
        </p>
      )}
      {changed && !locked && (
        <p id={dirtyHintId} className="memory-note mt-0 mb-4 text-sm leading-[1.6] text-muted-text">
          Save or discard your edits before forgetting a saved entry.
        </p>
      )}
      {!entries.length && (
        <p className="memory-empty mt-0 mb-4 text-sm leading-[1.6] text-muted-text">
          Nothing saved here yet. Add a fact you want this profile to remember.
        </p>
      )}
      {entries.map((entry, index) => {
        const saved = document.entries[index];
        // Saved entries stay in order. New entries are appended and never filtered.
        if (
          needle &&
          saved &&
          focused !== index &&
          entry.text === saved.text &&
          entry.text.trim() &&
          !saved.text.toLowerCase().includes(needle)
        )
          return null;
        return (
          <div
            className="memory-entry mt-0 mb-5 [&>button]:mt-1.5 [&_label]:flex [&_label]:flex-col [&_label]:gap-2 [&_label]:text-sm [&_label]:leading-[1.5] [&_textarea]:max-h-[min(32rem,50dvh)] [&_textarea]:min-h-[112px] [&_textarea]:w-full [&_textarea]:resize-y [&_textarea]:p-3 [&_textarea]:text-base [&_textarea]:leading-[1.55] [&_textarea[readonly]]:cursor-text [&_textarea[readonly]]:resize-none [&_textarea[readonly]]:border-dashed [&_textarea[readonly]]:bg-rail [&_textarea[readonly]]:text-ink"
            key={entry.id || `new-${index}`}
          >
            <label>
              {document.target === "user" ? "Profile fact" : "Assistant note"} {index + 1}
              <MemoryText
                data-entry-index={index}
                onFocus={() => setFocused(index)}
                onBlur={() => setFocused(undefined)}
                value={entry.text}
                readOnly={locked}
                aria-label={`${document.target === "user" ? "Profile fact" : "Assistant note"} ${index + 1}`}
                aria-describedby={`${countId}${over ? ` ${limitId}` : ""}`}
                onChange={(event) =>
                  edit(
                    entries.map((item, i) =>
                      i === index ? { ...item, text: event.target.value } : item,
                    ),
                  )
                }
              />
            </label>
            {entry.id && forget === entry.id ? (
              <div
                className="memory-forget mt-2.5 rounded-[10px] border border-line p-3 [&_p]:mt-0 [&_p]:mb-2 [&_p]:text-sm [&_p]:leading-[1.5]"
                role="group"
                aria-label="Confirm forgetting this entry"
              >
                <p>Forget this entry from the profile?</p>
                <div className="actions">
                  <button
                    type="button"
                    className="danger"
                    disabled={locked || changed}
                    onClick={() =>
                      void mutate(() =>
                        request("DELETE /bots/:id/memory/:target", {
                          params,
                          body: { revision: document.revision, entryId: entry.id },
                        }),
                      )
                    }
                  >
                    Forget entry
                  </button>
                  <button
                    type="button"
                    ref={keepRef}
                    disabled={saving}
                    onClick={() => {
                      setForget(null);
                      restoreHeading();
                    }}
                  >
                    Keep it
                  </button>
                </div>
              </div>
            ) : (
              <button
                type="button"
                className="memory-entry-action text-sm text-muted-text"
                aria-describedby={changed && !locked && entry.id ? dirtyHintId : undefined}
                disabled={locked || (!!entry.id && changed)}
                onClick={() => {
                  if (entry.id) setForget(entry.id);
                  else {
                    edit(entries.filter((_, i) => i !== index));
                    restoreHeading();
                  }
                }}
              >
                {entry.id ? "Forget..." : "Remove new entry"}
              </button>
            )}
          </div>
        );
      })}
      {size !== undefined && over && (
        <p className="memory-limit my-3 text-sm leading-[1.6] text-danger" id={limitId}>
          This document is {(size - document.charLimit).toLocaleString()} characters over the limit.
          Shorten or remove an entry before saving.
        </p>
      )}
      <div className="actions memory-actions gap-2 [&>button]:min-h-[44px] [&>button:first-child]:inline-flex [&>button:first-child]:items-center [&>button:first-child]:gap-1.5">
        <button
          type="button"
          disabled={locked || entries.length >= 100}
          onClick={() => {
            pendingEntryFocus.current = entries.length;
            edit([...entries, { id: "", text: "" }]);
          }}
        >
          <Icon name="plus" size={18} />
          Add memory
        </button>
        <button
          type="button"
          className="primary"
          disabled={locked || !changed || over || entries.some((entry) => !entry.text.trim())}
          onClick={() =>
            void mutate(() =>
              request("PATCH /bots/:id/memory/:target", {
                params,
                body: {
                  revision: document.revision,
                  entries: entries.map((entry) => ({
                    ...(entry.id ? { id: entry.id } : {}),
                    text: entry.text,
                  })),
                },
              }),
            )
          }
        >
          Save memories
        </button>
        {changed && (
          <button
            type="button"
            disabled={saving}
            onClick={() => {
              edit(document.entries.map((entry) => ({ ...entry })));
              if (!conflict) setError("");
              restoreHeading();
            }}
          >
            Discard edits
          </button>
        )}
      </div>
      <p
        role="status"
        className="memory-progress m-0 text-sm leading-[1.6] text-muted-text not-empty:mt-3"
      >
        {saving ? "Saving memories..." : ""}
      </p>
      {error && !conflict && (
        <FormMessage tone="error" ref={errorRef} tabIndex={-1}>
          {error}
        </FormMessage>
      )}
      {notice && !changed && (
        <FormMessage tone="notice" ref={noticeRef} tabIndex={-1}>
          {notice}
        </FormMessage>
      )}
    </section>
  );
}

export function MemoryPanel({
  botId,
  name,
  onDirtyChange,
  onSavingChange,
}: {
  botId: string;
  name: string;
  onDirtyChange?: (dirty: boolean) => void;
  onSavingChange?: (saving: boolean) => void;
}) {
  const [generation, setGeneration] = useState(0);
  const [dirty, setDirty] = useState<Record<string, boolean>>({});
  const [saving, setSaving] = useState<Record<string, boolean>>({});
  const [saveGenerations, setSaveGenerations] = useState<Record<string, number>>({});
  const [notices, setNotices] = useState<Record<string, string>>({});
  const filterField = useRef<HTMLInputElement>(null);
  const [filter, setFilter] = useState("");
  const [confirmReload, setConfirmReload] = useState(false);
  const reloadButton = useRef<HTMLButtonElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const resource = useResource(routeUrl("GET /bots/:id/memory", { id: botId }), {
    load: (_, signal) => request("GET /bots/:id/memory", { params: { id: botId }, signal }),
    onData: () => {
      setGeneration((value) => value + 1);
      setNotices({});
    },
  });
  const { data: memory, error, loading, setData: setMemory } = resource;
  const changed = Object.values(dirty).some(Boolean);
  const writing = Object.values(saving).some(Boolean);
  useEffect(() => {
    onSavingChange?.(writing);
  }, [writing, onSavingChange]);
  useEffect(() => () => onSavingChange?.(false), [onSavingChange]);
  useEffect(() => {
    onDirtyChange?.(changed);
  }, [changed, onDirtyChange]);
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);
  const reportDirty = useCallback(
    (target: string, value: boolean) =>
      setDirty((previous) =>
        previous[target] === value ? previous : { ...previous, [target]: value },
      ),
    [],
  );
  const reportSaving = useCallback(
    (target: string, value: boolean) =>
      setSaving((previous) =>
        previous[target] === value ? previous : { ...previous, [target]: value },
      ),
    [],
  );
  const clearNotice = useCallback(
    (target: string) =>
      setNotices((previous) => (previous[target] ? { ...previous, [target]: "" } : previous)),
    [],
  );
  const saved = (target: string, result: ProfileMemory) => {
    setSaveGenerations((previous) => ({ ...previous, [target]: (previous[target] || 0) + 1 }));
    setNotices((previous) => ({
      ...previous,
      [target]: result.refresh?.message || "Saved.",
    }));
    setMemory((previous) => {
      if (!previous) return result;
      const next: ProfileMemory = {
        ...previous,
        notice: result.notice,
        documents: previous.documents.map((document) =>
          document.target === target
            ? result.documents.find((updated) => updated.target === target) || document
            : document,
        ),
      };
      if (result.refresh !== undefined) next.refresh = result.refresh;
      else delete next.refresh;
      return next;
    });
  };
  const reload = () => {
    setConfirmReload(false);
    heading.current?.focus();
    heading.current?.scrollIntoView({ block: "start" });
    void resource.reload();
  };
  const requestReload = () => (changed ? setConfirmReload(true) : reload());
  return (
    <div className="memory-panel mx-auto max-w-[720px] [&>button]:mt-[18px] [&_.actions]:flex-wrap [&_.form-error]:mt-3 [&_.form-error]:mb-0 [&_.form-error]:scroll-mt-3 [&_.form-error]:text-sm [&_.form-error]:leading-[1.6] [&_.form-notice]:mt-3 [&_.form-notice]:mb-0 [&_.form-notice]:text-sm [&_.form-notice]:leading-[1.6]">
      <header className="memory-intro mb-5 [&_h2]:mt-0 [&_h2]:mb-1.5 [&_h2]:text-[1.375rem] [&_h2]:leading-[1.35] [&_p]:m-0 [&_p]:text-sm [&_p]:leading-[1.6] [&_p]:text-muted-text">
        <h2 ref={heading} tabIndex={-1}>
          What this assistant remembers
        </h2>
        <p>Review and correct the facts saved for this assistant.</p>
      </header>
      {memory && (
        <div className="memory-scope mb-6 border-l-[3px] border-line pl-3.5 [&_p]:m-0 [&_p]:text-sm [&_p]:leading-[1.6] [&_p]:text-muted-text [&_p+p]:mt-1.5 [&_strong]:mb-1 [&_strong]:block [&_strong]:text-sm [&_strong]:leading-[1.6]">
          <strong>Assistant: {name}</strong>
          <p>Changes apply at the next safe turn boundary. Chat history stays unchanged.</p>
          <p>Anyone with access to this assistant can reach its memory.</p>
          {(filter || memory.documents.some((doc) => doc.entries.length > 0)) && (
            <label className="memory-filter">
              <span className="sr-only">Filter memories</span>
              <input
                type="search"
                ref={filterField}
                className="mt-2 w-full"
                value={filter}
                onChange={(event) => setFilter(event.target.value)}
                placeholder="Filter saved facts and notes…"
              />
            </label>
          )}
          {filter && (
            <button
              type="button"
              onClick={() => {
                setFilter("");
                filterField.current?.focus();
              }}
            >
              Clear filter
            </button>
          )}
          {filter.trim() &&
            !memory.documents.some((doc) =>
              doc.entries.some((entry) =>
                entry.text.toLowerCase().includes(filter.trim().toLowerCase()),
              ),
            ) && (
              <p role="status">
                No saved memories match this filter.{changed && " Unsaved edits are still shown."}
              </p>
            )}
        </div>
      )}
      {loading && <p role="status">Loading profile memory...</p>}
      {error && (
        <div className="memory-load-error mb-6 grid justify-items-start gap-2.5 [&>button]:min-h-[44px]">
          <FormMessage tone="error">{error}</FormMessage>
          <button
            type="button"
            className="primary"
            disabled={loading || writing}
            onClick={requestReload}
          >
            Try loading again
          </button>
        </div>
      )}
      {memory?.refresh?.revision &&
        memory.refresh.busy &&
        !Object.values(notices).some(Boolean) && (
          <FormMessage tone="notice">{memory.refresh.message}</FormMessage>
        )}
      {memory?.documents.map((document) => (
        <MemoryEditor
          key={`${document.target}:${document.revision}:${generation}:${saveGenerations[document.target] || 0}`}
          document={document}
          botId={botId}
          busy={loading}
          filter={filter}
          notice={notices[document.target]}
          onSaved={saved}
          onDirty={reportDirty}
          onEdit={clearNotice}
          onSaving={reportSaving}
        />
      ))}
      {memory && !error && (
        <button
          type="button"
          ref={reloadButton}
          disabled={loading || writing}
          onClick={requestReload}
        >
          Reload profile memory
        </button>
      )}
      {confirmReload && (
        <SettingsConfirmation
          title="Reload profile memory?"
          detail="Your unsaved edits will be discarded when the latest memory loads. Copy anything you want to keep first."
          confirmLabel="Reload and discard edits"
          danger
          busy={writing || loading}
          onConfirm={reload}
          onCancel={() => setConfirmReload(false)}
          fallbackFocus={heading}
        />
      )}
    </div>
  );
}
