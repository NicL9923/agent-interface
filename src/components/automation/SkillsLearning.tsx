import { useEffect, useState, type ReactNode } from "react";
import { request } from "../../client-api";
import { routeUrl } from "../../shared/api";
import { useAction } from "../../app/use-action";
import { useResource } from "../../app/use-resource";
import type { MemoryOverview, WireRevision } from "../../shared/memory";
import { Button } from "../ui/button";
import { When } from "../When";

/** Review learned memory and skill updates via `/api/bots/:id/learning*`. */
export function LearningPanel({ botId }: { botId: string }) {
  const [historyOpen, setHistoryOpen] = useState(false);
  const [expandedProposal, setExpandedProposal] = useState<string | null>(null);
  const [prevBotId, setPrevBotId] = useState(botId);
  if (botId !== prevBotId) {
    setPrevBotId(botId);
    setHistoryOpen(false);
    setExpandedProposal(null);
  }
  const action = useAction();

  const overviewResource = useResource<MemoryOverview>(
    routeUrl("GET /bots/:id/learning", { id: botId }),
    {
      load: (_, signal) => request("GET /bots/:id/learning", { params: { id: botId }, signal }),
      validate: (result) => {
        if (!result || typeof result !== "object" || !("settings" in result)) {
          throw new Error("Unexpected learning response.");
        }
      },
    },
  );
  const historyResource = useResource<{ revisions: WireRevision[] }>(
    historyOpen ? routeUrl("GET /bots/:id/learning/revisions", { id: botId }) : null,
    {
      load: (_, signal) =>
        request("GET /bots/:id/learning/revisions", { params: { id: botId }, signal }),
    },
  );
  const overview = overviewResource.data;
  const loading = overviewResource.loading;
  const revisions = historyResource.data?.revisions ?? null;

  const updateSettings = (patch: { autoApply?: boolean; sharePersonalMemory?: boolean }) => {
    if (!overview) return;
    void action.run(
      async () => {
        const updated = await request("PUT /bots/:id/learning/settings", {
          params: { id: botId },
          body: {
            autoApply: patch.autoApply ?? overview.settings.autoApply,
            ...(patch.sharePersonalMemory !== undefined
              ? { sharePersonalMemory: patch.sharePersonalMemory }
              : overview.settings.sharePersonalMemory !== undefined
                ? { sharePersonalMemory: overview.settings.sharePersonalMemory }
                : {}),
          },
        });
        overviewResource.setData((prev) => (prev ? { ...prev, settings: updated } : prev));
      },
      { success: "Learning settings saved." },
    );
  };

  const decideProposal = (revisionId: string, decision: "approve" | "reject") =>
    void action.run(
      async () => {
        if (decision === "approve") {
          await request("POST /bots/:id/learning/proposals/:revisionId/approve", {
            params: { id: botId, revisionId },
          });
        } else {
          await request("POST /bots/:id/learning/proposals/:revisionId/reject", {
            params: { id: botId, revisionId },
          });
        }
        await Promise.all([overviewResource.reload(), historyResource.reload()]);
      },
      {
        success: decision === "approve" ? "Approved learned change." : "Rejected learned change.",
      },
    );

  const undoRevision = (revisionId: string) =>
    void action.run(
      async () => {
        await request("POST /bots/:id/learning/revisions/:revisionId/undo", {
          params: { id: botId, revisionId },
        });
        await Promise.all([overviewResource.reload(), historyResource.reload()]);
      },
      { success: "Reverted revision." },
    );

  const checkLabel =
    "automation-check m-0 flex min-h-[44px] flex-row items-start gap-2.5 py-2 text-base leading-normal [&_input]:mt-0.5 [&_input]:h-5 [&_input]:w-5 [&_input]:flex-none [&_input]:accent-brand";
  const codeBlock =
    "automation-code my-3 max-h-[420px] overflow-y-auto whitespace-pre-wrap rounded-[10px] border border-line bg-raised p-3 font-mono text-[0.8125rem] leading-[1.6] [overflow-wrap:anywhere] [&>code]:[font:inherit]";
  return (
    <div className="automation-panel automation-learning min-w-0 [&>.form-notice]:my-3 [&>.form-notice]:text-sm [&>.form-notice]:leading-[1.6]">
      <h2 className="m-0 mb-1.5 text-[1.375rem] leading-[1.35]">Learning</h2>
      <p className="muted m-0 mb-4 text-sm leading-[1.6]">
        Review changes the assistant wants to make to its memory and skills. Skills themselves are
        under Behavior.
      </p>
      <div className="automation-toolbar flex flex-wrap items-center justify-between gap-3">
        <span className="muted">Managed by WildBots</span>
        <Button
          className="aria-disabled:transform-none aria-disabled:cursor-not-allowed aria-disabled:bg-transparent aria-disabled:opacity-[0.42] aria-disabled:hover:bg-transparent"
          aria-disabled={loading || action.busy || undefined}
          onClick={() => {
            if (!loading && !action.busy) {
              void overviewResource.reload();
              if (historyOpen) void historyResource.reload();
            }
          }}
        >
          {loading ? "Refreshing..." : "Refresh status"}
        </Button>
      </div>
      {(overviewResource.error || action.error) && (
        <p className="form-error" role="alert">
          {action.error || overviewResource.error}
        </p>
      )}
      {action.notice && (
        <p className="muted" role="status">
          {action.notice}
        </p>
      )}
      {!overview && loading && <p role="status">Loading learning status...</p>}
      {overview && (
        <section className="automation-section automation-native-learning mt-3 border-t border-line py-[18px] phone:[&_button]:min-h-[44px] [&>p]:mt-2 [&>p]:mb-0 [&>p]:text-sm [&>p]:leading-[1.6]">
          <h3 className="m-0 mb-3 text-[1.0625rem] leading-[1.4]">Memory &amp; skill learning</h3>
          <label className={checkLabel}>
            <input
              type="checkbox"
              checked={overview.settings.autoApply}
              disabled={action.busy}
              onChange={(event) => updateSettings({ autoApply: event.target.checked })}
            />
            Auto-apply learned memory and skill updates
          </label>
          <p className="muted">
            When off, new facts and skills this assistant proposes wait for your review here and in
            Today.
          </p>
          {overview.settings.sharePersonalMemory !== undefined && (
            <>
              <label className={checkLabel}>
                <input
                  type="checkbox"
                  checked={overview.settings.sharePersonalMemory}
                  disabled={action.busy}
                  onChange={(event) =>
                    updateSettings({ sharePersonalMemory: event.target.checked })
                  }
                />
                Share personal facts across my personal assistants
              </label>
              <p className="muted">
                Allows your other personal assistants to read active facts this assistant learns
                about you.
              </p>
            </>
          )}
          {overview.pending.length > 0 && (
            <div className="automation-section mt-3 border-t border-line py-[18px]">
              <h4 className="m-0 mb-2">
                Pending memory &amp; skill proposals ({overview.pending.length})
              </h4>
              {overview.pending.map((proposal) => {
                const expanded = expandedProposal === proposal.id;
                return (
                  <article
                    className="automation-item border-b border-line py-3 [overflow-wrap:anywhere] last:border-b-0 [&>p]:mt-1.5 [&>p]:mb-3 [&>p]:whitespace-pre-wrap [&>p]:text-sm [&>p]:leading-normal [&>p.muted]:mt-0"
                    key={proposal.id}
                  >
                    <h5 className="mb-1 text-base leading-normal font-semibold">
                      {proposal.target === "skill" ? "Skill" : "Memory"}: {proposal.name} (
                      {proposal.action})
                    </h5>
                    {proposal.reason && <p className="muted">{proposal.reason}</p>}
                    <div className="actions mt-0 flex flex-wrap items-end gap-2.5">
                      <Button
                        type="button"
                        aria-expanded={expanded}
                        onClick={() => setExpandedProposal(expanded ? null : proposal.id)}
                      >
                        {expanded ? "Hide change" : "Preview change"}
                      </Button>
                      <Button
                        type="button"
                        className="primary"
                        disabled={action.busy}
                        onClick={() => decideProposal(proposal.id, "approve")}
                      >
                        Approve
                      </Button>
                      <Button
                        type="button"
                        className="danger"
                        disabled={action.busy}
                        onClick={() => decideProposal(proposal.id, "reject")}
                      >
                        Reject
                      </Button>
                    </div>
                    {expanded && (
                      <pre className={codeBlock}>
                        {proposal.previous?.text ? `- ${proposal.previous.text}\n` : ""}
                        {proposal.next.text ? `+ ${proposal.next.text}` : "(retire)"}
                      </pre>
                    )}
                  </article>
                );
              })}
            </div>
          )}
          <details
            open={historyOpen}
            onToggle={(event) => setHistoryOpen(event.currentTarget.open)}
            className="automation-history"
          >
            <summary>Revision history &amp; undo</summary>
            {historyOpen && (
              <>
                {historyResource.error && !historyResource.loading && (
                  <div className="my-2 flex flex-wrap items-center gap-2">
                    <p className="form-error m-0" role="alert">
                      {historyResource.error}
                    </p>
                    <Button type="button" onClick={() => void historyResource.reload()}>
                      Try again
                    </Button>
                  </div>
                )}
                {historyResource.loading && revisions === null ? (
                  <p className="muted" role="status">
                    Loading revision history…
                  </p>
                ) : revisions === null ? null : revisions.length === 0 ? (
                  <p className="muted">No memory or skill revisions recorded yet.</p>
                ) : (
                  <div className="automation-history-list">
                    {revisions.slice(0, 20).map((rev) => (
                      <article
                        className="automation-item border-b border-line py-3 [overflow-wrap:anywhere] last:border-b-0 [&>p]:mt-1.5 [&>p]:mb-3 [&>p]:whitespace-pre-wrap [&>p]:text-sm [&>p]:leading-normal [&>p.muted]:mt-0"
                        key={rev.id}
                      >
                        <div>
                          <strong>
                            {rev.target === "skill" ? "Skill" : "Memory"} · {rev.name} ({rev.action}
                            )
                          </strong>{" "}
                          <span className="muted">
                            {rev.status} · <When value={rev.createdAt} inline />
                          </span>
                        </div>
                        {rev.reason && <p className="muted">{rev.reason}</p>}
                        {rev.status === "applied" && !rev.undoneBy && (
                          <div className="actions mt-0 flex flex-wrap items-end gap-2.5">
                            <Button
                              type="button"
                              disabled={action.busy}
                              onClick={() => undoRevision(rev.id)}
                            >
                              Undo
                            </Button>
                          </div>
                        )}
                        {rev.undoneBy && <p className="muted">Undone</p>}
                      </article>
                    ))}
                  </div>
                )}
              </>
            )}
          </details>
        </section>
      )}
    </div>
  );
}

/**
 * Inline skill-body reader backed by `/api/bots/:id/learning`, matched to skill rows by slug.
 */
export function SkillReader({
  botId,
  children,
}: {
  botId: string;
  children: (extras: (item: { id: string }) => ReactNode, messages: ReactNode) => ReactNode;
}) {
  const [skills, setSkills] = useState<MemoryOverview["skills"]>([]);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    request("GET /bots/:id/learning", { params: { id: botId }, signal: controller.signal })
      .then((result) => {
        if (!controller.signal.aborted && result && Array.isArray(result.skills)) {
          setSkills(result.skills);
          setError("");
        }
      })
      .catch((cause) => {
        if (!controller.signal.aborted) setError((cause as Error).message);
      });
    return () => controller.abort();
  }, [botId]);

  const extras = (item: { id: string }) => {
    const skill = skills.find((entry) => entry.slug === item.id && entry.status === "active");
    if (!skill?.bodyMarkdown) return null;
    const open = expanded === skill.slug;
    return (
      <div className="capability-extras">
        <div className="actions">
          <Button
            type="button"
            aria-expanded={open}
            onClick={() => setExpanded(open ? null : skill.slug)}
          >
            {open ? "Hide skill" : "Read skill"}
          </Button>
        </div>
        {open && (
          <pre className="automation-code max-h-[420px] overflow-y-auto whitespace-pre-wrap rounded-[10px] border border-line bg-raised p-3.5 text-xs [overflow-wrap:anywhere]">
            {skill.bodyMarkdown}
          </pre>
        )}
      </div>
    );
  };

  const messages = error ? (
    <p className="form-error" role="alert">
      {error}
    </p>
  ) : null;

  return <>{children(extras, messages)}</>;
}
