import { useCallback, useEffect, useState, type ReactNode } from "react";
import { request } from "../../client-api";
import { useAction } from "../../app/use-action";
import type { MemoryOverview, WireRevision } from "../../shared/memory";
import { Button } from "../ui/button";
import { When } from "../When";
import "../automation.css";

/** Review learned memory and skill updates via `/api/bots/:id/learning*`. */
export function LearningPanel({ botId }: { botId: string }) {
  const [overview, setOverview] = useState<MemoryOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [revisions, setRevisions] = useState<WireRevision[] | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [expandedProposal, setExpandedProposal] = useState<string | null>(null);
  const action = useAction();

  const loadOverview = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true);
      setLoadError("");
      try {
        const result = await request("GET /bots/:id/learning", { params: { id: botId }, signal });
        if (!signal?.aborted && result && typeof result === "object" && "settings" in result) {
          setOverview(result);
        }
      } catch (cause) {
        if (!signal?.aborted) setLoadError((cause as Error).message);
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [botId],
  );

  const loadRevisions = useCallback(async () => {
    try {
      const result = await request("GET /bots/:id/learning/revisions", { params: { id: botId } });
      if (result && Array.isArray(result.revisions)) setRevisions(result.revisions);
    } catch (cause) {
      action.setError((cause as Error).message);
    }
  }, [botId, action]);

  useEffect(() => {
    const controller = new AbortController();
    void loadOverview(controller.signal);
    return () => controller.abort();
  }, [loadOverview]);

  useEffect(() => {
    if (historyOpen && revisions === null) void loadRevisions();
  }, [historyOpen, revisions, loadRevisions]);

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
        setOverview((prev) => (prev ? { ...prev, settings: updated } : prev));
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
        await loadOverview();
        if (historyOpen) await loadRevisions();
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
        await loadOverview();
        await loadRevisions();
      },
      { success: "Reverted revision." },
    );

  return (
    <div className="automation-panel automation-learning">
      <h2>Learning</h2>
      <p className="muted">
        Review changes the assistant wants to make to its memory and skills. Skills themselves are
        under Behavior.
      </p>
      <div className="automation-toolbar">
        <span className="muted">Managed by WildBots</span>
        <Button
          aria-disabled={loading || action.busy || undefined}
          onClick={() => {
            if (!loading && !action.busy) void loadOverview();
          }}
        >
          {loading ? "Refreshing..." : "Refresh status"}
        </Button>
      </div>
      {(loadError || action.error) && (
        <p className="form-error" role="alert">
          {action.error || loadError}
        </p>
      )}
      {action.notice && (
        <p className="muted" role="status">
          {action.notice}
        </p>
      )}
      {!overview && loading && <p role="status">Loading learning status...</p>}
      {overview && (
        <section className="automation-section automation-native-learning">
          <h3>Memory &amp; skill learning</h3>
          <label className="automation-check">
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
              <label className="automation-check">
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
            <div className="automation-section">
              <h4>Pending memory &amp; skill proposals ({overview.pending.length})</h4>
              {overview.pending.map((proposal) => {
                const expanded = expandedProposal === proposal.id;
                return (
                  <article className="automation-item" key={proposal.id}>
                    <h5>
                      {proposal.target === "skill" ? "Skill" : "Memory"}: {proposal.name} (
                      {proposal.action})
                    </h5>
                    {proposal.reason && <p className="muted">{proposal.reason}</p>}
                    <div className="actions">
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
                      <pre className="automation-code">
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
            {historyOpen &&
              (revisions === null ? (
                <p className="muted" role="status">
                  Loading revision history…
                </p>
              ) : revisions.length === 0 ? (
                <p className="muted">No memory or skill revisions recorded yet.</p>
              ) : (
                <div className="automation-history-list">
                  {revisions.slice(0, 20).map((rev) => (
                    <article className="automation-item" key={rev.id}>
                      <div>
                        <strong>
                          {rev.target === "skill" ? "Skill" : "Memory"} · {rev.name} ({rev.action})
                        </strong>{" "}
                        <span className="muted">
                          {rev.status} · <When value={rev.createdAt} inline />
                        </span>
                      </div>
                      {rev.reason && <p className="muted">{rev.reason}</p>}
                      {rev.status === "applied" && !rev.undoneBy && (
                        <div className="actions">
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
              ))}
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
        {open && <pre className="automation-code">{skill.bodyMarkdown}</pre>}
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
