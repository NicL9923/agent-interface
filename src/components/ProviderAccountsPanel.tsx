import { useRef, useState, type SubmitEvent } from "react";
import { request } from "../client-api";
import { routeUrl } from "../shared/api";
import { MAX_ACCOUNT_LABEL, type NativeHarnessKind } from "../shared/harness";
import type { ProviderAccount, ProviderAccountsOverview } from "../shared/provider-accounts";
import { harnessLabel } from "../app/harness";
import { clearModelCache } from "../app/model-cache";
import { useAction } from "../app/use-action";
import { useConfirmFocus } from "../app/use-confirm-focus";
import { useResource } from "../app/use-resource";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { FormMessage } from "./ui/form-message";
import { Icon } from "./Icon";
import { HouseholdRoutingSettings, HarnessCapabilities } from "./HouseholdRoutingSettings";
import { refreshProviderBanner, useProviderUpdates } from "./ProviderUpdates";
import { ProviderIcon } from "./ProviderIcon";
import { ProviderConnectDialog } from "./ProviderConnectDialog";
import { cn } from "../lib/utils";

const stateLabels: Record<ProviderAccount["state"], string> = {
  connected: "Connected",
  signed_out: "Signed out",
  invalid: "Needs attention",
  unavailable: "Unavailable",
};

function canReconnect(account: ProviderAccount, data: ProviderAccountsOverview | null) {
  if (!account.canManage || account.source !== "cli_login" || account.state === "connected")
    return false;
  return (
    account.harnesses[0] !== "grok" ||
    Boolean(data?.signInAccounts || (account.useHostHome && data?.canManageHousehold))
  );
}

function sourceSummary(account: ProviderAccount): string {
  if (account.signInFor)
    return account.signInFor === "shared"
      ? "Subscription for shared assistants"
      : "Subscription for your own assistants";
  if (account.source === "cli_login") {
    return account.useHostHome ? "Host CLI login" : "CLI subscription";
  }
  if (account.source === "stored_key") {
    return account.keyHint ? `API key · ••••${account.keyHint}` : "Stored API key";
  }
  return account.envVar ? `Host env · ${account.envVar}` : "Host environment";
}

const quickConnections = {
  codex: "Sign in with ChatGPT or add an OpenAI API key.",
  "claude-code": "Sign in with Claude Code or add an Anthropic API key.",
  opencode: "Use OpenRouter models with an API key.",
} as const;

function QuickConnections({
  data: { methods, accounts },
  onSelect,
}: {
  data: ProviderAccountsOverview;
  onSelect: (harness: NativeHarnessKind) => void;
}) {
  const featuredHarnesses = (["codex", "claude-code", "opencode"] as const).filter(
    (id) =>
      id !== "opencode" || methods.some((method) => method.harness === id && method.cliAvailable),
  );

  return (
    <div className="provider-quick-grid grid grid-cols-[repeat(auto-fit,minmax(min(180px,100%),1fr))] gap-2.5">
      {featuredHarnesses.map((harnessId) => {
        const info = methods.find((item) => item.harness === harnessId);
        const connectedCount = accounts.filter(
          (item) => item.harnesses.includes(harnessId) && item.state === "connected",
        ).length;
        return (
          <div
            className="provider-quick-card grid grid-rows-[auto_1fr_auto] gap-2.5 rounded-xl border border-line bg-surface px-3.5 py-3 [&_button]:inline-flex [&_button]:min-h-10 [&_button]:w-full [&_button]:items-center [&_button]:justify-center [&_button]:gap-1.5 [&_button]:px-2.5 [&_button]:py-2 [&_p]:m-0 [&_p]:text-[0.8125rem] [&_p]:leading-[1.45] [&_p]:text-muted-text"
            key={harnessId}
          >
            <div className="provider-quick-card-head flex items-center gap-2 [&_strong]:text-[0.9375rem]">
              <ProviderIcon provider={info?.vendor} harness={harnessId} size={18} />
              <strong>{info?.displayName ?? harnessLabel(harnessId)}</strong>
            </div>
            <p>
              {connectedCount > 0
                ? `${connectedCount} connected ${connectedCount === 1 ? "account" : "accounts"}`
                : info?.hostLoginDetected
                  ? `Signed in on host${info.hostLoginLabel ? ` (${info.hostLoginLabel})` : ""}`
                  : quickConnections[harnessId]}
            </p>
            <Button
              type="button"
              className={connectedCount === 0 ? "primary" : undefined}
              onClick={() => onSelect(harnessId)}
            >
              <Icon name="plus" size={16} />{" "}
              {connectedCount === 0 ? `Connect ${harnessLabel(harnessId)}` : "Add account"}
            </Button>
          </div>
        );
      })}
    </div>
  );
}

const statePill = (state: string) =>
  cn(
    "provider-state-pill inline-flex items-center gap-[5px] whitespace-nowrap rounded-full border border-line px-2 py-0.5 text-xs font-semibold text-muted-text",
    (state === "connected" || state === "update") && "border-brand bg-accent-soft text-brand",
    (state === "signed_out" || state === "invalid" || state === "unavailable") &&
      "border-current text-danger",
  );

export function ProviderAccountsPanel({
  userId,
  onChanged,
}: {
  userId?: string;
  onChanged?: () => void;
}) {
  const resource = useResource<ProviderAccountsOverview>(routeUrl("GET /provider-accounts", {}), {
    load: (_, signal) => request("GET /provider-accounts", { signal }),
  });
  const { data, loading, reload, setData } = resource;
  const [connectTarget, setConnectTarget] = useState<{
    harness?: NativeHarnessKind | undefined;
    account?: ProviderAccount | undefined;
  } | null>(null);
  const action = useAction();
  const [busyAction, setBusyAction] = useState<{
    id: string;
    kind: "sign_out" | "rotate" | "rename" | "remove" | "update" | "refresh";
  } | null>(null);
  const refreshing = busyAction?.kind === "refresh";
  const { error, notice } = action;
  const [rotatingId, setRotatingId] = useState("");
  const [newKey, setNewKey] = useState("");
  const [renamingId, setRenamingId] = useState("");
  const [newLabel, setNewLabel] = useState("");
  const [removingId, setRemovingId] = useState("");
  const lastRemovingId = useRef("");
  const keepAccountRef = useRef<HTMLButtonElement>(null);
  const removeTriggerRefs = useRef(new Map<string, HTMLButtonElement>());
  const refreshButtonRef = useRef<HTMLButtonElement>(null);

  useConfirmFocus(
    Boolean(removingId),
    keepAccountRef,
    () => removeTriggerRefs.current.get(lastRemovingId.current) ?? refreshButtonRef.current,
  );

  const refresh = async (force = false) => {
    clearModelCache();
    if (force) {
      await action.run(async ({ current }) => {
        setBusyAction({ id: "refresh", kind: "refresh" });
        try {
          const next = await request("GET /provider-accounts", { query: { refresh: "1" } });
          if (!current()) return;
          setData(next);
          refreshProviderBanner();
          onChanged?.();
        } finally {
          if (current()) setBusyAction(null);
        }
      });
      return;
    }
    await reload();
    onChanged?.();
  };

  const runAction = async (
    id: string,
    kind: "sign_out" | "rotate" | "rename" | "remove" | "update",
    fn: () => Promise<void>,
    success?: string,
  ): Promise<boolean> => {
    let ok = false;
    await action.run(
      async ({ current }) => {
        setBusyAction({ id, kind });
        try {
          await fn();
          ok = true;
          await refresh();
        } finally {
          if (current()) setBusyAction(null);
        }
      },
      success !== undefined ? { success } : undefined,
    );
    return ok;
  };

  const updateProviderCli = async (harness: NativeHarnessKind, displayName: string) => {
    await action.run(async ({ current }) => {
      setBusyAction({ id: `cli:${harness}`, kind: "update" });
      try {
        const result = await request("POST /provider-accounts/providers/:harness/update", {
          params: { harness },
        });
        if (!current()) return;
        refreshProviderBanner();
        action.setNotice(result.message || `Updated ${displayName}.`);
        clearModelCache();
        setData((currentData) =>
          currentData
            ? {
                ...currentData,
                methods: currentData.methods.map((item) =>
                  item.harness === harness ? result.method : item,
                ),
              }
            : currentData,
        );
        onChanged?.();
      } finally {
        if (current()) setBusyAction(null);
      }
    });
  };

  const rotateKey = async (event: SubmitEvent<HTMLFormElement>, account: ProviderAccount) => {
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

  const renameAccount = async (event: SubmitEvent<HTMLFormElement>, account: ProviderAccount) => {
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
  const updates = useProviderUpdates(!!data?.canManageHousehold, {
    methods,
    disabled: action.busy || loading,
    finished(next) {
      // The update feed omits host sign-in details. Keep account-specific fields on refresh.
      setData((current) =>
        current
          ? {
              ...current,
              methods: current.methods.map((method) => {
                const probe = next.find((item) => item.harness === method.harness);
                return probe ? keepHostLogin(probe, method) : method;
              }),
            }
          : current,
      );
      onChanged?.();
    },
  });
  const renderAccount = (account: ProviderAccount) => {
    const busy = busyAction?.id === account.id;
    const busyKind = busy ? busyAction.kind : null;
    return (
      <article
        className="provider-account-card grid gap-2.5 rounded-xl border border-line bg-surface px-3.5 py-3"
        key={account.id}
      >
        <div className="provider-account-head flex items-center justify-between gap-2.5">
          <div className="provider-account-title flex min-w-0 items-center gap-2 [&_strong]:[overflow-wrap:anywhere]">
            <ProviderIcon provider={account.vendor} harness={account.harnesses[0]} size={18} />
            <strong>{account.label}</strong>
          </div>
          <span className={statePill(account.state)} data-state={account.state}>
            {stateLabels[account.state]}
          </span>
        </div>
        <div className="provider-account-meta flex flex-wrap gap-x-3 gap-y-1.5 text-[0.8125rem] text-muted-text">
          <span>{account.harnesses.map(harnessLabel).join(", ")}</span>
          <span>{sourceSummary(account)}</span>
          {account.accountLabel && <span>{account.accountLabel}</span>}
          <span>
            {account.usedBy === 1 ? "Used by 1 assistant" : `Used by ${account.usedBy} assistants`}
          </span>
        </div>
        {account.detail && <p className="muted">{account.detail}</p>}
        {removingId === account.id ? (
          <div className="provider-account-actions flex flex-wrap gap-2 [&_button]:inline-flex [&_button]:items-center [&_button]:justify-center [&_button]:gap-1.5">
            <Button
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
                  },
                  `Removed ${account.label}.`,
                ).then((ok) => {
                  if (ok) setRemovingId("");
                })
              }
            >
              {busyKind === "remove" ? "Removing…" : "Confirm remove"}
            </Button>
            <Button
              ref={keepAccountRef}
              type="button"
              disabled={busy}
              onClick={() => setRemovingId("")}
            >
              Keep account
            </Button>
          </div>
        ) : (
          <div className="provider-account-actions flex flex-wrap gap-2 [&_button]:inline-flex [&_button]:items-center [&_button]:justify-center [&_button]:gap-1.5">
            {canReconnect(account, data) && (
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
              <Button
                ref={(node) => {
                  if (node) removeTriggerRefs.current.set(account.id, node);
                  else removeTriggerRefs.current.delete(account.id);
                }}
                type="button"
                disabled={busy}
                onClick={() => {
                  lastRemovingId.current = account.id;
                  setRemovingId(account.id);
                }}
              >
                Remove
              </Button>
            )}
          </div>
        )}
        {renamingId === account.id && (
          <form
            className="provider-rotate-form flex flex-wrap items-center gap-2 border-t border-line pt-1.5 [&_input]:min-w-[180px] [&_input]:flex-1"
            onSubmit={(event) => void renameAccount(event, account)}
          >
            <Input
              type="text"
              required
              maxLength={MAX_ACCOUNT_LABEL}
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
            className="provider-rotate-form flex flex-wrap items-center gap-2 border-t border-line pt-1.5 [&_input]:min-w-[180px] [&_input]:flex-1"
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
    <div className="provider-accounts-panel grid grid-cols-[minmax(0,1fr)] gap-4 [&>div>button]:inline-flex [&>div>button]:items-center [&>div>button]:justify-center [&>div>button]:gap-1.5">
      <div className="provider-toolbar flex flex-wrap items-start justify-between gap-3 [&_p]:m-0 [&_p]:min-w-0 [&_p]:flex-[1_1_12rem]">
        <p className="muted">Connect model providers using CLI sign-ins or encrypted API keys.</p>
        <Button
          ref={refreshButtonRef}
          type="button"
          disabled={loading || action.busy}
          onClick={() => void refresh(true)}
        >
          <Icon name="refresh" size={16} className={refreshing ? "spin" : undefined} />
          {refreshing ? "Refreshing…" : "Refresh"}
        </Button>
      </div>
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
          <HouseholdRoutingSettings
            overview={resource}
            userId={userId}
            onChanged={onChanged}
            onConnected={() => void refresh()}
            disabled={loading || action.busy}
          />
          <QuickConnections data={data} onSelect={(harness) => setConnectTarget({ harness })} />
          <div>
            <Button type="button" onClick={() => setConnectTarget({})}>
              <Icon name="plus" size={16} /> Connect another provider
            </Button>
          </div>
          {methods.length > 0 && (
            <CliSection
              data={data}
              busy={action.busy}
              busyId={busyAction?.id}
              updateProviderCli={updateProviderCli}
              updates={updates}
            />
          )}
          {personal.length > 0 && (
            <section className="provider-account-list grid gap-2.5" aria-label="Your accounts">
              <h3 className="settings-heading">Yours</h3>
              {personal.map(renderAccount)}
            </section>
          )}
          {household.length > 0 && (
            <section className="provider-account-list grid gap-2.5" aria-label="Household accounts">
              <h3 className="settings-heading">Household</h3>
              {household.map(renderAccount)}
            </section>
          )}
          {accounts.length === 0 && (
            <p className="muted">No model accounts connected yet. Choose a provider above.</p>
          )}
        </>
      )}
      {connectTarget && (
        <ProviderConnectDialog
          userId={userId}
          harness={connectTarget.harness}
          existingAccount={connectTarget.account}
          onClose={() => setConnectTarget(null)}
          onConnected={(account) => {
            setConnectTarget(null);
            action.setNotice(`Connected ${account.label}.`);
            void refresh();
          }}
        />
      )}
    </div>
  );
}

function keepHostLogin(
  probe: ProviderAccountsOverview["methods"][number],
  method: ProviderAccountsOverview["methods"][number],
) {
  const { hostLoginDetected, hostLoginLabel } = method;
  return {
    ...probe,
    ...(hostLoginDetected !== undefined ? { hostLoginDetected } : {}),
    ...(hostLoginLabel !== undefined ? { hostLoginLabel } : {}),
  };
}

function CliSection({
  data,
  busy,
  busyId,
  updateProviderCli,
  updates,
}: {
  data: ProviderAccountsOverview;
  busy: boolean;
  busyId: string | undefined;
  updateProviderCli: (harness: NativeHarnessKind, displayName: string) => Promise<void>;
  updates: ReturnType<typeof useProviderUpdates>;
}) {
  const methods = data.methods;
  return (
    <section className="provider-cli-section grid gap-2.5" aria-label="Provider CLIs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="settings-heading">Provider CLIs</h3>
        {updates.trigger}
      </div>
      {updates.dialog}
      {methods.some((method) => method.capabilities) && (
        <p className="muted">
          Harness features depend on the CLI version, model and account. Native tools use the
          provider account.
        </p>
      )}
      <div className="provider-cli-list grid gap-2">
        {methods.map((method) => {
          const update = method.update;
          const updating = busyId === `cli:${method.harness}` || update?.state === "running";
          const canUpdate = Boolean(
            data.canManageHousehold &&
            method.cliAvailable &&
            update?.updateAvailable &&
            update.canUpdate,
          );
          return (
            <div
              className="provider-cli-row flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-surface px-3.5 py-2.5"
              key={method.harness}
            >
              <div className="provider-cli-info grid min-w-0 gap-0.5">
                <div className="provider-account-title flex min-w-0 items-center gap-2 [&_strong]:[overflow-wrap:anywhere]">
                  <ProviderIcon provider={method.vendor} harness={method.harness} size={18} />
                  <strong>{method.displayName}</strong>
                  {method.cliVersion && (
                    <span className="provider-cli-version font-mono text-xs text-muted-text">
                      v{method.cliVersion}
                    </span>
                  )}
                </div>
                <small className="muted">
                  {!method.cliAvailable
                    ? method.cliReason || "CLI not installed on this host."
                    : update?.updateAvailable && update.latestVersion
                      ? `Update available: v${update.latestVersion}`
                      : update?.latestVersion
                        ? "Up to date"
                        : "Installed"}
                </small>
              </div>
              <div className="provider-cli-actions flex items-center gap-2">
                {canUpdate && (
                  <Button
                    type="button"
                    className="primary"
                    disabled={updating || busy || updates.busy}
                    onClick={() => void updateProviderCli(method.harness, method.displayName)}
                  >
                    {updating
                      ? "Updating…"
                      : update?.latestVersion
                        ? `Update to v${update.latestVersion}`
                        : "Update"}
                  </Button>
                )}
                {!canUpdate && update?.updateAvailable && update.latestVersion && (
                  <span className={statePill("update")} data-state="update">
                    v{update.latestVersion} available
                  </span>
                )}
                {!update?.updateAvailable && method.cliAvailable && (
                  <span className={statePill("connected")} data-state="connected">
                    {update?.latestVersion ? "Up to date" : "Ready"}
                  </span>
                )}
                {!method.cliAvailable && (
                  <span className={statePill("unavailable")} data-state="unavailable">
                    Unavailable
                  </span>
                )}
              </div>
              <HarnessCapabilities capabilities={method.capabilities} />
            </div>
          );
        })}
      </div>
    </section>
  );
}
