import type { ReactNode } from "react";
import type { CatalogDraft } from "../app/use-catalog-draft";
import type { Skill } from "../shared/types";
import { Button } from "./ui/button";
import { Input } from "./ui/input";

/** The checklist for an assistant's skills. The settings sheet's Save changes sends it. */
export function CatalogEditor({
  draft,
  supported,
  note,
  busy,
  extras,
}: {
  draft: CatalogDraft;
  supported: boolean;
  /** Why the capability is unavailable, when it is, and any messages about the list. */
  note: ReactNode;
  busy: boolean;
  /** More about one row and what can be done with it. */
  extras?: (item: Skill) => ReactNode;
}) {
  const { kind, items, ready } = draft;
  const title = "Skills";
  return (
    <section
      className="catalog-editor min-w-0 [&_.capability-extras]:grid [&_.capability-extras]:gap-2 [&_.capability-extras]:pb-3.5 [&_.capability-extras]:pl-8 [&_.capability-extras_.actions]:m-0"
      aria-label={title}
    >
      <header className="mb-2">
        <h2 className="m-0 mb-1.5 text-lg">{title}</h2>
        {kind === "skills" && (
          <p className="m-0 text-sm leading-[1.55] text-muted-text">
            Required skills stay enabled.
          </p>
        )}
      </header>
      {note}
      {supported &&
        !ready &&
        (draft.failed ? (
          <Button onClick={draft.retry}>Retry loading {kind}</Button>
        ) : (
          <p role="status">Loading {kind}…</p>
        ))}
      <div className="capability-list">
        {items.map((item) => {
          const required = "required" in item && !!item.required;
          const more = extras?.(item);
          return (
            <div className="capability-row border-b border-line" key={item.id}>
              <label className="capability-item mb-0 flex min-h-[44px] flex-row items-start gap-3 border-b-0 py-4">
                <Input
                  type="checkbox"
                  className="mt-0.5 h-5 w-5 shrink-0"
                  checked={item.enabled || required}
                  disabled={busy || !ready || !supported || required}
                  onChange={(event) => draft.toggle(item.id, event.target.checked)}
                />
                <span className="min-w-0 [overflow-wrap:anywhere]">
                  <strong className="block">{item.name}</strong>
                  {item.description && (
                    <small className="mt-1.5 block text-sm leading-normal text-muted-text">
                      {item.description}
                    </small>
                  )}
                  {required && (
                    <small className="mt-1.5 block text-sm leading-normal text-muted-text">
                      Required by WildBots
                    </small>
                  )}
                </span>
              </label>
              {more}
            </div>
          );
        })}
      </div>
      {ready && supported && !items.length && (
        <p className="muted">No {kind} were reported by the assistant.</p>
      )}
    </section>
  );
}
