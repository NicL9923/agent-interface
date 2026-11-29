import { useEffect, useRef, useState, type FormEvent } from "react";
import { request } from "../client-api";
import { routeUrl } from "../shared/api";
import type { NativeHarnessKind } from "../shared/harness";
import type { ProviderAccount, ProviderAccountsOverview } from "../shared/provider-accounts";
import { harnessLabel } from "../app/harness";
import { useResource } from "../app/use-resource";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { FormMessage } from "./ui/form-message";
import { Icon } from "./Icon";
import { ProviderIcon } from "./ProviderIcon";
import { ProviderConnectDialog } from "./ProviderConnectDialog";
import "./provider-accounts.css";

const stateLabels: Record<ProviderAccount["state"], string> = {
  connected: "Connected",
  signed_out: "Signed out",
  invalid: "Needs attention",
  unavailable: "Unavailable",
};

function sourceSummary(account: ProviderAccount): string {
  if (account.source === "cli_login") {
    return account.useHostHome ? "Host CLI login" : "CLI subscription";
  }
  if (account.source === "stored_key") {
    return account.keyHint ? `API key · ••••${account.keyHint}` : "Stored API key";
  }
  return account.envVar ? `Host env · ${account.envVar}` : "Host environment";
}

export function ProviderAccountsPanel({ onChanged }: { onChanged?: () => void }) {
  const resource = useResource<ProviderAccountsOverview>(routeUrl("GET /provider-accounts", {}), {
    load: (_, signal) => request("GET /provider-accounts", { signal }),
  });
  const { data, loading, reload } = resource;
  const [connectTarget, setConnectTarget] = useState<{
    harness?: NativeHarnessKind;
    account?: ProviderAccount;
  } | null>(null);
  const [busyAction, setBusyAction] = useState<{
    id: string;
    kind: "check" | "sign_out" | "rotate" | "rename" | "remove";
  } | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [rotatingId, setRotatingId] = useState("");
  const [newKey, setNewKey] = useState("");
  const [renamingId, setRenamingId] = useState("");
  const [newLabel, setNewLabel] = useState("");
  const [removingId, setRemovingId] = useState("");
  const confirmRemoveRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (removingId) confirmRemoveRef.current?.focus();
  }, [removingId]);

  const refresh = async () => {
    await reload();
    onChanged?.();
  };

  const runAction = async (
    id: string,
    kind: "check" | "sign_out" | "rotate" | "rename" | "remove",
    fn: () => Promise<void>,
    success?: string,
  ) => {
    setBusyAction({ id, kind });
    setError("");
    setNotice("");
    try {
      await fn();
      if (success) setNotice(success);
      await refresh();
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusyAction(null);
    }
  };

  const rotateKey = async (event: FormEvent, account: ProviderAccount) => {
    event.preventDefault();
    if (!newKey.trim()) return;
    await runAction(
      account.id,
      "rotate",
      async () => {
        await request("PATCH /provider-accounts/:id", {
          params: { id: account.id },
          body: { apiKey: newKey.trim() },
        });
        setNewKey("");
        setRotatingId("");
      },
      `Updated API key for ${account.label}.`,
    );
  };

  const renameAccount = async (event: FormEvent, account: ProviderAccount) => {
    event.preventDefault();
    const trimmed = newLabel.trim();
    if (!trimmed) return;
    await runAction(
      account.id,
      "rename",
      async () => {
        await request("PATCH /provider-accounts/:id", {
          params: { id: account.id },
          body: { label: trimmed },
        });
        setNewLabel("");
        setRenamingId("");
      },
      `Renamed account to ${trimmed}.`,
    );
  };

  const accounts = data?.accounts ?? [];
  const personal = accounts.filter((item) => item.scope === "personal");
  const household = accounts.filter((item) => item.scope === "household");
  const methods = data?.methods ?? [];
  const featuredHarnesses: NativeHarnessKind[] = ["codex", "claude-code"];

  const renderAccount = (account: ProviderAccount) => {
    const busy = busyAction?.id === account.id;
    const busyKind = busy ? busyAction.kind : null;
    return (
      <article className="provider-account-card" key={account.id}>
        <div className="provider-account-head">
          <div className="provider-account-title">
            <ProviderIcon provider={account.vendor} harness={account.harnesses[0]} size={18} />
            <strong>{account.label}</strong>
          </div>
          <span className="provider-state-pill" data-state={account.state}>
            {stateLabels[account.state]}
          </span>
        </div>
        <div className="provider-account-meta">
          <span>{account.harnesses.map(harnessLabel).join(", ")}</span>
          <span>{sourceSummary(account)}</span>
          {account.accountLabel && <span>{account.accountLabel}</span>}
          <span>
            {account.usedBy === 1 ? "Used by 1 assistant" : `Used by ${account.usedBy} assistants`}
          </span>
        </div>
        {account.detail && <p className="muted">{account.detail}</p>}
        {removingId === account.id ? (
          <div className="provider-account-actions">
            <Button
              ref={confirmRemoveRef}
              type="button"
              className="danger"
              disabled={busy}
              onClick={() =>
                void runAction(
                  account.id,
                  "remove",
                  async () => {
                    await request("DELETE /provider-accounts/:id", {
                      params: { id: account.id },
                    });
                    setRemovingId("");
                  },
                  `Removed ${account.label}.`,
                )
              }
            >
              {busyKind === "remove" ? "Removing…" : "Confirm remove"}
            </Button>
            <Button type="button" disabled={busy} onClick={() => setRemovingId("")}>
              Keep account
            </Button>
          </div>
        ) : (
          <div className="provider-account-actions">
            <Button
              type="button"
              disabled={busy}
              onClick={() =>
                void runAction(account.id, "check", async () => {
                  await request("POST /provider-accounts/:id/check", {
                    params: { id: account.id },
                  });
                })
              }
            >
              {busyKind === "check" ? "Checking…" : "Check"}
            </Button>
            {account.canManage &&
              account.source === "cli_login" &&
              account.state !== "connected" && (
                <Button
                  type="button"
                  className="primary"
                  disabled={busy}
                  onClick={() => setConnectTarget({ harness: account.harnesses[0], account })}
                >
                  Sign in
                </Button>
              )}
            {account.canManage &&
              account.source === "cli_login" &&
              !account.useHostHome &&
              account.state === "connected" && (
                <Button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    void runAction(
                      account.id,
                      "sign_out",
                      async () => {
                        await request("POST /provider-accounts/:id/sign-out", {
                          params: { id: account.id },
                        });
                      },
                      `Signed out of ${account.label}.`,
                    )
                  }
                >
                  {busyKind === "sign_out" ? "Signing out…" : "Sign out"}
                </Button>
              )}
            {account.canManage && (
              <Button
                type="button"
                disabled={busy}
                onClick={() => {
                  setRenamingId(renamingId === account.id ? "" : account.id);
                  setNewLabel(account.label);
                  setRotatingId("");
                }}
              >
                Rename
              </Button>
            )}
            {account.canManage && account.source === "stored_key" && (
              <Button
                type="button"
                disabled={busy}
                onClick={() => {
                  setRotatingId(rotatingId === account.id ? "" : account.id);
                  setRenamingId("");
                  setNewKey("");
                }}
              >
                Rotate key
              </Button>
            )}
            {account.canManage && (
              <Button type="button" disabled={busy} onClick={() => setRemovingId(account.id)}>
                Remove
              </Button>
            )}
          </div>
        )}
        {renamingId === account.id && (
          <form
            className="provider-rotate-form"
            onSubmit={(event) => void renameAccount(event, account)}
          >
            <Input
              type="text"
              required
              maxLength={80}
              aria-label={`New label for ${account.label}`}
              placeholder="Account label"
              value={newLabel}
              disabled={busy}
              onChange={(event) => setNewLabel(event.target.value)}
            />
            <Button type="submit" className="primary" disabled={busy || !newLabel.trim()}>
              {busyKind === "rename" ? "Saving…" : "Save name"}
            </Button>
            <Button type="button" disabled={busy} onClick={() => setRenamingId("")}>
              Cancel
            </Button>
          </form>
        )}
        {rotatingId === account.id && (
          <form
            className="provider-rotate-form"
            onSubmit={(event) => void rotateKey(event, account)}
          >
            <Input
              type="password"
              required
              autoComplete="off"
              aria-label={`New API key for ${account.label}`}
              placeholder="New API key"
              value={newKey}
              disabled={busy}
              onChange={(event) => setNewKey(event.target.value)}
            />
            <Button type="submit" className="primary" disabled={busy}>
              {busyKind === "rotate" ? "Saving…" : "Save key"}
            </Button>
            <Button type="button" disabled={busy} onClick={() => setRotatingId("")}>
              Cancel
            </Button>
          </form>
        )}
      </article>
    );
  };

  return (
    <div className="provider-accounts-panel">
      <p className="muted">
        Connect Codex, Claude Code, and other model providers using CLI sign-ins or encrypted API
        keys.
      </p>
      {(error || resource.error) && (
        <FormMessage tone="error">{error || resource.error}</FormMessage>
      )}
      {notice && <FormMessage tone="notice">{notice}</FormMessage>}
      {loading && !data && (
        <p className="muted" role="status">
          Loading model accounts…
        </p>
      )}
      {data && (
        <>
          <div className="provider-quick-grid">
            {featuredHarnesses.map((harnessId) => {
              const info = methods.find((item) => item.harness === harnessId);
              const connectedCount = accounts.filter(
                (item) => item.harnesses.includes(harnessId) && item.state === "connected",
              ).length;
              return (
                <div className="provider-quick-card" key={harnessId}>
                  <div className="provider-quick-card-head">
                    <ProviderIcon harness={harnessId} size={18} />
                    <strong>{info?.displayName ?? harnessLabel(harnessId)}</strong>
                  </div>
                  <p>
                    {connectedCount > 0
                      ? `${connectedCount} connected ${connectedCount === 1 ? "account" : "accounts"}`
                      : info?.hostLoginDetected
                        ? `Signed in on host${info.hostLoginLabel ? ` (${info.hostLoginLabel})` : ""}`
                        : harnessId === "codex"
                          ? "Sign in with ChatGPT or add an OpenAI API key."
                          : "Sign in with Claude Code or add an Anthropic API key."}
                  </p>
                  <Button
                    type="button"
                    className={connectedCount === 0 ? "primary" : undefined}
                    onClick={() => setConnectTarget({ harness: harnessId })}
                  >
                    <Icon name="plus" size={16} />{" "}
                    {connectedCount === 0 ? `Connect ${harnessLabel(harnessId)}` : "Add account"}
                  </Button>
                </div>
              );
            })}
          </div>
          <div>
            <Button type="button" onClick={() => setConnectTarget({})}>
              <Icon name="plus" size={16} /> Connect another provider
            </Button>
          </div>
          {personal.length > 0 && (
            <section className="provider-account-list" aria-label="Your accounts">
              <h3 className="settings-heading">Yours</h3>
              {personal.map(renderAccount)}
            </section>
          )}
          {household.length > 0 && (
            <section className="provider-account-list" aria-label="Household accounts">
              <h3 className="settings-heading">Household</h3>
              {household.map(renderAccount)}
            </section>
          )}
          {accounts.length === 0 && (
            <p className="muted">No model accounts connected yet. Connect Codex or Claude above.</p>
          )}
        </>
      )}
      {connectTarget && (
        <ProviderConnectDialog
          harness={connectTarget.harness}
          existingAccount={connectTarget.account}
          onClose={() => setConnectTarget(null)}
          onConnected={(account) => {
            setConnectTarget(null);
            setNotice(`Connected ${account.label}.`);
            void refresh();
          }}
        />
      )}
    </div>
  );
}
