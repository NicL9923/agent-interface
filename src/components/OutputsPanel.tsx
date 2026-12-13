import { useEffect, useId, useState } from "react";
import { request } from "../client-api";
import type { DeliverableItem, DeliverableKind } from "../shared/deliverables";
import { eventCalendarFile, eventGoogleCalendarUrl } from "../shared/reply-cards";
import type { Bootstrap } from "../shared/types";
import { EmailDraftCard } from "./EmailDraftCard";
import { Icon } from "./Icon";
import { InlineUi } from "./InlineUi";
import { ReplyCards } from "./ReplyCards";
import { When } from "./When";
import { Button } from "./ui/button";
import { FormMessage } from "./ui/form-message";
import { Input } from "./ui/input";
import { NativeSelect } from "./ui/native-select";

const FILTERS: { value: "all" | DeliverableKind; label: string }[] = [
  { value: "all", label: "All outputs" },
  { value: "view", label: "Interactive views" },
  { value: "card", label: "Cards & drafts" },
  { value: "file", label: "Files" },
];

import { downloadIcs } from "../lib/ics";

function kindLabel(item: DeliverableItem) {
  if (item.kind === "view") return "Interactive view";
  if (item.kind === "file") return "File";
  if (item.card?.type === "email") return "Email draft";
  if (item.card?.type === "event") return "Calendar event";
  if (item.card?.type === "itinerary") return "Itinerary";
  return "Checklist";
}

export function OutputsPanel({
  bootstrap,
  onOpenMessage,
}: {
  bootstrap: Bootstrap;
  onOpenMessage: (botId: string, messageId?: string) => void;
}) {
  const searchId = useId();
  const [kind, setKind] = useState<"all" | DeliverableKind>(() => {
    const params = new URLSearchParams(location.search);
    if (params.get("view") !== "outputs") return "all";
    const param = params.get("kind");
    return param === "view" || param === "card" || param === "file" ? param : "all";
  });
  const [botId, setBotId] = useState("");
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [refreshTick, setRefreshTick] = useState(0);
  const [items, setItems] = useState<DeliverableItem[]>([]);
  const [selectedId, setSelectedId] = useState<string>("");
  const [settled, setSettled] = useState<{ key: string; error: string } | null>(null);

  useEffect(() => {
    const url = new URL(location.href);
    if (url.searchParams.get("view") !== "outputs") return;
    if (kind === "all") url.searchParams.delete("kind");
    else url.searchParams.set("kind", kind);
    window.history.replaceState(window.history.state, "", url);
  }, [kind]);

  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) return;
    const timer = setTimeout(() => setDebouncedQuery(trimmed), 300);
    return () => clearTimeout(timer);
  }, [query]);

  const effectiveQuery = query.trim() ? debouncedQuery : "";
  const requestKey = `${kind}\0${botId}\0${effectiveQuery}\0${refreshTick}`;
  const loading = settled?.key !== requestKey;
  const error = settled?.key === requestKey ? settled.error : "";

  useEffect(() => {
    const controller = new AbortController();
    void request("GET /deliverables", {
      query: {
        kind,
        ...(botId ? { botId } : {}),
        ...(effectiveQuery ? { q: effectiveQuery } : {}),
      },
      signal: controller.signal,
    })
      .then((res) => {
        if (controller.signal.aborted) return;
        setItems(res.items);
        setSelectedId((current) =>
          res.items.some((item) => item.id === current) ? current : (res.items[0]?.id ?? ""),
        );
        setSettled({ key: requestKey, error: "" });
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setSettled({
          key: requestKey,
          error: err instanceof Error ? err.message : "Could not load outputs.",
        });
      });
    return () => controller.abort();
  }, [kind, botId, effectiveQuery, refreshTick, requestKey]);

  const selected = items.find((item) => item.id === selectedId) ?? items[0];
  const filtered = kind !== "all" || Boolean(botId) || Boolean(query.trim());

  return (
    <div className="today-panel outputs-panel min-h-0 flex-1 overflow-y-auto px-8 pt-6 pb-12 phone:px-4 phone:pt-5 phone:pb-9">
      <div className="outputs-content mx-auto grid w-full max-w-[1040px] gap-4">
        <div className="outputs-toolbar flex flex-wrap items-center justify-between gap-3">
          <div
            className="outputs-filter-pills flex flex-wrap gap-1.5"
            role="tablist"
            aria-label="Output type"
          >
            {FILTERS.map((filter) => (
              <Button
                key={filter.value}
                role="tab"
                aria-selected={kind === filter.value}
                className={kind === filter.value ? "primary" : undefined}
                onClick={() => setKind(filter.value)}
              >
                {filter.label}
              </Button>
            ))}
          </div>
          <div className="outputs-controls flex flex-wrap items-center gap-2">
            <label htmlFor={searchId} className="sr-only">
              Search outputs
            </label>
            <Input
              id={searchId}
              type="search"
              placeholder="Search views, drafts, files…"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
            <NativeSelect
              aria-label="Filter by assistant"
              value={botId}
              onChange={(event) => setBotId(event.target.value)}
            >
              <option value="">All assistants</option>
              {bootstrap.bots.map((bot) => (
                <option key={bot.id} value={bot.id}>
                  {bot.name}
                </option>
              ))}
            </NativeSelect>
            <Button
              disabled={loading}
              aria-label="Refresh outputs"
              onClick={() => setRefreshTick((tick) => tick + 1)}
            >
              <Icon name="refresh" size={16} /> Refresh
            </Button>
          </div>
        </div>

        {error && <FormMessage tone="error">{error}</FormMessage>}
        {loading && !items.length && (
          <p className="today-empty my-4 text-sm leading-[1.6] text-muted-text" role="status">
            Loading outputs…
          </p>
        )}
        {!loading && !items.length && !error && (
          <div className="today-empty my-4 text-sm leading-[1.6] text-muted-text">
            <p>
              {filtered
                ? "No outputs match the current filters."
                : "No saved interactive views, cards, drafts, or generated files yet."}
            </p>
            {filtered && (
              <Button
                onClick={() => {
                  setKind("all");
                  setBotId("");
                  setQuery("");
                  setDebouncedQuery("");
                }}
              >
                Clear filters
              </Button>
            )}
          </div>
        )}

        {items.length > 0 && (
          <div className="outputs-grid grid items-start gap-4 [grid-template-columns:minmax(220px,300px)_1fr] max-[720px]:grid-cols-1">
            <ul className="outputs-list m-0 grid list-none gap-1.5 p-0" aria-label="Deliverables">
              {items.map((item) => (
                <li key={item.id}>
                  <button
                    type="button"
                    className={`outputs-item grid w-full gap-1 rounded-xl border px-3 py-2.5 text-left [&_small]:text-xs [&_small]:text-muted-text [&_strong]:text-[0.9375rem] [&_strong]:[overflow-wrap:anywhere] ${selected?.id === item.id ? "selected border-brand bg-accent-soft" : "border-line bg-raised"}`}
                    onClick={() => setSelectedId(item.id)}
                  >
                    <strong>{item.title}</strong>
                    <small>
                      {item.botName} · {kindLabel(item)}
                      {item.createdAt && (
                        <>
                          {" "}
                          · <When value={item.createdAt} inline />
                        </>
                      )}
                    </small>
                  </button>
                </li>
              ))}
            </ul>

            {selected && (
              <section
                className="outputs-preview grid gap-3 rounded-2xl border border-line bg-raised p-4"
                aria-label={selected.title}
              >
                <header className="outputs-preview-header flex items-start justify-between gap-3 [&_h2]:mt-0.5 [&_h2]:mb-0 [&_h2]:text-lg">
                  <div>
                    <p className="eyebrow">
                      {selected.botName} · {kindLabel(selected)}
                    </p>
                    <h2>{selected.title}</h2>
                  </div>
                  <Button onClick={() => onOpenMessage(selected.botId, selected.messageId)}>
                    Open in chat
                  </Button>
                </header>

                {selected.kind === "view" && selected.inlineDoc && (
                  <InlineUi document={selected.inlineDoc} />
                )}

                {selected.kind === "card" && selected.card?.type === "email" && (
                  <EmailDraftCard card={selected.card} />
                )}

                {selected.kind === "card" && selected.card?.type === "event" && (
                  <div className="outputs-card-detail">
                    <p>
                      <strong>Starts:</strong>{" "}
                      <When value={selected.card.start} relative={false} inline />
                    </p>
                    {selected.card.end && (
                      <p>
                        <strong>Ends:</strong>{" "}
                        <When value={selected.card.end} relative={false} inline />
                      </p>
                    )}
                    {selected.card.location && (
                      <p>
                        <strong>Location:</strong> {selected.card.location}
                      </p>
                    )}
                    {selected.card.description && <p>{selected.card.description}</p>}
                    <div className="outputs-card-actions mt-2 flex flex-wrap gap-2">
                      <a
                        className="button"
                        href={eventGoogleCalendarUrl(selected.card)}
                        target="_blank"
                        rel="noreferrer"
                      >
                        Open in Google Calendar
                      </a>
                      <Button
                        onClick={() =>
                          downloadIcs(
                            selected.card!.title,
                            eventCalendarFile(selected.card as never),
                          )
                        }
                      >
                        Download ICS
                      </Button>
                    </div>
                  </div>
                )}

                {selected.kind === "card" &&
                  (selected.card?.type === "checklist" || selected.card?.type === "itinerary") && (
                    <ReplyCards
                      document={{ version: 1, cards: [selected.card] }}
                      botId={selected.botId}
                      messageId={selected.messageId}
                      userId={bootstrap.user.id}
                    />
                  )}

                {selected.kind === "file" && selected.file && (
                  <div className="outputs-file-detail">
                    {selected.file.mime.startsWith("image/") && (
                      <img
                        src={`/api/files/${encodeURIComponent(selected.file.id)}`}
                        alt={selected.file.name}
                        className="outputs-file-image max-w-full rounded-[10px]"
                      />
                    )}
                    <p className="muted">
                      {selected.file.mime}
                      {selected.file.size ? ` · ${(selected.file.size / 1024).toFixed(1)} KB` : ""}
                    </p>
                    <a
                      className="button primary"
                      href={`/api/files/${encodeURIComponent(selected.file.id)}`}
                      download={selected.file.name}
                    >
                      <Icon name="download" size={16} /> Download {selected.file.name}
                    </a>
                  </div>
                )}
              </section>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
