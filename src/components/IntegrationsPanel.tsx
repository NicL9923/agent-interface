import { Button } from "./ui/button";
import { Dialog } from "./ui/dialog";
import { Input } from "./ui/input";
import { NativeSelect } from "./ui/native-select";
import { useEffect, useId, useInsertionEffect, useRef, useState } from "react";
import { ApiError, request } from "../client-api";
import { routeUrl } from "../shared/api";
import { useAction } from "../app/use-action";
import { useConfirmFocus } from "../app/use-confirm-focus";
import { useResource } from "../app/use-resource";
import { integrationFlowKey } from "../app/storage";
import { FormMessage } from "./ui/form-message";
import type { Bot } from "../shared/types";
import type {
  IntegrationCatalog,
  IntegrationConnection,
  IntegrationFlow,
  IntegrationScope,
} from "../shared/integrations";
import { GoogleCard } from "./GoogleCard";
import { Icon } from "./Icon";
import { When } from "./When";
import { safeExternalUrl } from "../lib/external-url";
import { cn } from "../lib/utils";

const EMPTY_MCP = {
  name: "",
  url: "",
  auth: "none" as const,
  token: "",
  scope: "bot" as const,
  oauthScopes: "",
  clientId: "",
  clientSecret: "",
};

function connectionAudience(scope: IntegrationScope | undefined, name: string) {
  if (scope === "household") return "Household vault. Available to all assistants.";
  if (scope === "owner") return "Your personal vault. Available to your personal assistants.";
  return `Assistant vault. Only ${name} can use this connection.`;
}

function keyRemoval(item: IntegrationConnection, assistants: string) {
  const fallback =
    item.fallback === "host_env"
      ? "the host environment"
      : item.fallback === "household"
        ? "a household key"
        : item.fallback === "owner"
          ? "a personal key"
          : "";
  return `${item.name} · ${assistants}. ${
    fallback
      ? `The selected assistant may still connect through ${fallback}.`
      : "Assistants using this key may lose access. Other credentials may still work."
  }`;
}

const statusLabels: Record<IntegrationConnection["status"], string> = {
  connected: "Connected",
  configured: "Configured",
  not_connected: "Not connected",
  expired: "Expired",
  missing_permission: "Permission needed",
  unavailable: "Unavailable",
  unsupported: "Setup needed",
};
const categoryLabels: Record<string, string> = {
  productivity: "Accounts & productivity",
  development: "Development & infrastructure",
  files: "Files & storage",
  home: "Home",
  devices: "On your devices",
  providers: "Models, search & images",
  messaging: "Messaging",
  custom: "Custom connections",
};

/**
 * One assistant's connections. `only` narrows it to one catalog entry, as a connection request card
 * shows it; `onCatalog` sees each catalog read and `onApproved` hears which connection a finished
 * sign-in or setup was for, when known. A restored sign-in can belong to another connection.
 */
function readSavedIntegrationFlow(flowKey: string): IntegrationFlow | undefined {
  let saved: string | null = null;
  try {
    saved = sessionStorage.getItem(flowKey);
  } catch {
    /* Private browsing can disable storage. */
  }
  return saved
    ? {
        flowId: saved,
        kind: "instructions",
        status: "pending",
        message: "Restoring the sign-in status…",
      }
    : undefined;
}

type IntegrationListProps = {
  profile: string;
  bots: Bot[];
  accountScope?: string;
  only?: string;
  onCatalog?: (catalog: IntegrationCatalog) => void;
  onApproved?: (connectionId?: string) => void;
};

export function IntegrationList(props: IntegrationListProps) {
  const flowKey = integrationFlowKey(props.accountScope ?? "", props.profile);
  return <IntegrationListInner key={flowKey} {...props} flowKey={flowKey} />;
}

function IntegrationListInner({
  profile,
  bots,
  only,
  onCatalog,
  onApproved,
  flowKey,
}: IntegrationListProps & { flowKey: string }) {
  const disconnectButtons = useRef(new Map<string, HTMLButtonElement>());
  const keepConnected = useRef<HTMLButtonElement>(null);
  const refreshButton = useRef<HTMLButtonElement>(null);
  const setupFormRef = useRef<HTMLFormElement>(null);
  const setupTriggerRef = useRef<HTMLButtonElement | null>(null);
  const returnToDisconnect = useRef<string | null>(null);
  const disconnectPromptId = useId();
  const callbackId = useId();
  const mcpNameId = useId();
  const mcpUrlId = useId();
  const mcpAuthId = useId();
  const mcpTokenId = useId();
  const mcpOauthScopesId = useId();
  const mcpClientIdFieldId = useId();
  const mcpClientSecretId = useId();
  const [flowService, setFlowService] = useState("");
  const [editing, setEditing] = useState<IntegrationConnection>();
  const [editingScope, setEditingScope] = useState<IntegrationScope>("bot");
  const [fields, setFields] = useState<Record<string, string>>({});
  const [disconnect, setDisconnect] = useState("");
  const [flow, setFlow] = useState<IntegrationFlow | undefined>(() =>
    readSavedIntegrationFlow(flowKey),
  );
  const [callback, setCallback] = useState("");
  const [custom, setCustom] = useState(false);
  const [mcp, setMcp] = useState<{
    name: string;
    url: string;
    auth: "none" | "bearer" | "oauth";
    token: string;
    scope: IntegrationScope;
    oauthScopes: string;
    clientId: string;
    clientSecret: string;
  }>(EMPTY_MCP);
  const selectedBot = bots.find((bot) => bot.id === profile);
  const assistantName = selectedBot?.name ?? "this assistant";
  const allowOwnerScope = selectedBot?.shared === false;
  // A chat card has no Refresh button: it rereads on return to the tab and every 15 seconds, so a
  // connection someone finishes on another device still continues the assistant.
  const connections = useResource<IntegrationCatalog>(
    routeUrl("GET /integrations", {}, { profile }),
    {
      load: (_, signal) => request("GET /integrations", { query: { profile }, signal }),
      wake: true,
      ...(only ? { pollMs: 15000 } : {}),
    },
  );
  const { data: everything, loading, reload: refresh, setData } = connections;
  const [refreshing, setRefreshing] = useState(false);
  const catalog =
    everything && only
      ? { ...everything, connections: everything.connections.filter((item) => item.id === only) }
      : everything;
  const onCatalogRef = useRef(onCatalog);
  useInsertionEffect(() => {
    onCatalogRef.current = onCatalog;
  });
  useEffect(() => {
    if (everything) onCatalogRef.current?.(everything);
  }, [everything]);
  const action = useAction();
  const copyCode = useAction();
  const { reset: resetCopyCode } = copyCode;
  const { busy } = action;
  const canManageHousehold = catalog?.canManageHousehold ?? catalog?.canManage ?? false;
  const canWrite = (scope?: IntegrationScope) =>
    !!catalog?.canManage &&
    (scope !== "household" || canManageHousehold) &&
    (scope !== "owner" || allowOwnerScope);
  const connectScope = editing?.id.startsWith("key:") ? editingScope : editing?.scope;
  useEffect(() => {
    if (!editing) return;
    setupFormRef.current?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
  }, [editing]);
  useConfirmFocus(
    Boolean(editing),
    () => setupFormRef.current?.querySelector<HTMLElement>("input, select") ?? null,
    () =>
      setupTriggerRef.current?.isConnected && !setupTriggerRef.current.disabled
        ? setupTriggerRef.current
        : refreshButton.current,
  );
  useEffect(() => {
    if (busy || loading) return;
    if (disconnect) {
      keepConnected.current?.focus();
      return;
    }
    if (returnToDisconnect.current) {
      const trigger = disconnectButtons.current.get(returnToDisconnect.current);
      (trigger && !trigger.disabled ? trigger : refreshButton.current)?.focus();
      returnToDisconnect.current = null;
    }
  }, [disconnect, busy, loading]);
  useEffect(() => {
    resetCopyCode();
  }, [flow?.flowId, flow?.userCode, resetCopyCode]);
  // Which control started the work, to label it "Working…".
  const [working, setWorking] = useState("");
  // A pending sign-in is checked until it finishes. A check that lands after the flow changed is dropped.
  const pendingFlow = flow?.status === "pending" ? flow.flowId : undefined;
  const flowCheck = useResource<IntegrationFlow>(
    pendingFlow
      ? routeUrl("GET /integrations/flows/:flowId", { flowId: pendingFlow }, { profile })
      : null,
    {
      load: (_, signal) =>
        request("GET /integrations/flows/:flowId", {
          params: { flowId: pendingFlow! },
          query: { profile },
          signal,
        }),
      pollMs: 2500,
      onData: (next) => {
        setFlow(next);
        if (next.status === "approved") onApproved?.(next.connectionId);
        if (next.status !== "pending") {
          try {
            sessionStorage.removeItem(flowKey);
          } catch {
            /* Private browsing can disable storage. */
          }
          void refresh();
        }
      },
    },
  );
  const error = action.error || connections.error || flowCheck.error;
  // A refresh someone asks for answers "Refresh before trying again", so it retires that error.
  const refreshStatus = () => {
    action.setError("");
    setRefreshing(true);
    void request("GET /integrations", { query: { profile, refresh: "1" } })
      .then((next) => setData(next))
      .catch((cause) => action.setError((cause as Error).message))
      .finally(() => setRefreshing(false));
  };
  const acceptFlow = (next: IntegrationFlow, service = "", connectionId?: string) => {
    setFlowService(service);
    setFlow(next);
    if (next.status === "approved") onApproved?.(next.connectionId ?? connectionId);
    if (next.flowId && next.status === "pending")
      try {
        sessionStorage.setItem(flowKey, next.flowId);
      } catch {
        /* Private browsing can disable storage. */
      }
    const url = safeExternalUrl(next.url);
    if (url && next.status === "pending") window.open(url, "_blank", "noopener,noreferrer");
  };
  const actionError = (cause: unknown, checking = false) =>
    cause instanceof ApiError && cause.status >= 500
      ? checking
        ? "The connection check could not finish. Refresh status or try the check again."
        : "We couldn't confirm the connection change. Refresh status before trying again. Your request won't be sent again automatically."
      : (cause as Error).message;
  const act = (
    id: string,
    operation: "check" | "connect" | "disconnect",
    payload: { profile: string; fields?: Record<string, string>; scope?: IntegrationScope } = {
      profile,
    },
  ) =>
    action.run(
      async ({ current }) => {
        setWorking(id);
        const route =
          operation === "check"
            ? ("POST /integrations/:id/check" as const)
            : operation === "connect"
              ? ("POST /integrations/:id/connect" as const)
              : ("POST /integrations/:id/disconnect" as const);
        const next = await request(route, { params: { id }, body: payload });
        if (!current()) return;
        if (operation === "connect" && "kind" in next) {
          setFields({});
          setEditing(undefined);
          acceptFlow(next, catalog?.connections.find((item) => item.id === id)?.name, id);
        } else if (operation === "connect") {
          setFields({});
          setEditing(undefined);
        }
        setDisconnect("");
        await refresh();
      },
      { onError: (cause) => actionError(cause, operation === "check") },
    );
  const finishFlow = (cancel = false) => {
    if (!flow?.flowId) return;
    const { flowId } = flow;
    return action.run(async ({ current }) => {
      setWorking("flow");
      const next = cancel
        ? await request("DELETE /integrations/flows/:flowId", {
            params: { flowId },
            query: { profile },
          })
        : await request("POST /integrations/flows/:flowId/callback", {
            params: { flowId },
            body: { profile, callbackUrl: callback },
          });
      // A check that started before this answer could otherwise replace it with the older state.
      if (current()) {
        flowCheck.invalidate();
        setFlow(next);
        setCallback("");
        await refresh();
        if (next.status === "approved") onApproved?.(next.connectionId);
      }
      if (next.status !== "pending")
        try {
          sessionStorage.removeItem(flowKey);
        } catch {
          /* Private browsing can disable storage. */
        }
    });
  };
  const categories = [...new Set(catalog?.connections.map((item) => item.category))];
  return (
    <div className="integration-list">
      {only ? (
        !catalog && (
          <p className="muted" role="status">
            Checking connection…
          </p>
        )
      ) : (
        <div className="integration-toolbar my-4 flex items-center justify-between gap-3 text-sm max-[650px]:flex-wrap max-[650px]:items-start">
          <span className="muted">
            {catalog
              ? `${catalog.connections.filter((c) => c.status === "connected").length} connected`
              : "Checking connections…"}
          </span>
          <Button
            ref={refreshButton}
            disabled={loading || refreshing || busy}
            onClick={refreshStatus}
          >
            <Icon name="refresh" size={16} className={refreshing ? "spin" : undefined} />
            {loading || refreshing ? "Refreshing…" : "Refresh"}
          </Button>
        </div>
      )}
      {error && <FormMessage tone="error">{error}</FormMessage>}
      {!catalog && !loading && error && <Button onClick={refreshStatus}>Try again</Button>}
      {flow && (
        <section
          className="integration-flow my-4 rounded-[14px] bg-rail p-[18px] text-[0.8125rem] [overflow-wrap:anywhere] [&_a]:text-brand [&_p]:leading-[1.6] [&>button]:mt-3 [&>button]:min-h-[44px]"
          aria-label="Connection sign-in"
          role="status"
        >
          <strong>
            {flow.status === "approved" || flow.kind === "connected"
              ? `Connection ready${flowService ? ` for ${flowService}` : ""}`
              : flow.status === "pending"
                ? `Finish connecting ${flowService || "your account"}`
                : `Sign-in status${flowService ? ` for ${flowService}` : ""}`}
          </strong>
          <p>{flow.message}</p>
          {flow.userCode && (
            <div className="integration-code-row flex flex-wrap items-center gap-3 [&_button]:min-h-[44px] [&_p]:m-0">
              <p>
                Enter this code:{" "}
                <code className="integration-code text-xl tracking-[3px]">{flow.userCode}</code>
              </p>
              <Button
                disabled={copyCode.busy}
                onClick={() =>
                  void copyCode.run(() => navigator.clipboard.writeText(flow.userCode!), {
                    success: "Sign-in code copied.",
                    onError: () => "Could not copy the code. Select and copy it instead.",
                  })
                }
              >
                Copy code
              </Button>
            </div>
          )}
          {copyCode.notice && <FormMessage tone="notice">{copyCode.notice}</FormMessage>}
          {copyCode.error && <FormMessage tone="error">{copyCode.error}</FormMessage>}
          {flow.status === "pending" && safeExternalUrl(flow.url) && (
            <a href={safeExternalUrl(flow.url)} target="_blank" rel="noopener noreferrer">
              Open sign-in <Icon name="external" size={15} />
            </a>
          )}
          {flow.callbackInput && flow.status === "pending" && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void finishFlow();
              }}
            >
              <label htmlFor={callbackId}>
                Returned address
                <Input
                  id={callbackId}
                  type="url"
                  required
                  value={callback}
                  onChange={(e) => setCallback(e.target.value)}
                  placeholder="Paste the full browser address after sign-in"
                  autoComplete="off"
                />
              </label>
              <Button type="submit" disabled={busy}>
                Finish connection
              </Button>
            </form>
          )}
          {flow.status === "pending" ? (
            <Button disabled={busy} onClick={() => void finishFlow(true)}>
              Cancel sign-in
            </Button>
          ) : (
            <Button onClick={() => setFlow(undefined)}>Dismiss</Button>
          )}
        </section>
      )}
      {editing && (
        <form
          ref={setupFormRef}
          className="integration-setup my-4 rounded-[14px] bg-rail p-[18px] text-[0.8125rem] [overflow-wrap:anywhere]"
          onSubmit={(e) => {
            e.preventDefault();
            if (!canWrite(connectScope)) return;
            void act(editing.id, "connect", {
              profile,
              fields,
              ...(connectScope ? { scope: connectScope } : {}),
            });
          }}
        >
          <h3>Connect {editing.name}</h3>
          <p className="muted">
            Connection credentials stay encrypted in WildBots. Secret fields are cleared after
            saving.
          </p>
          {editing.id.startsWith("key:") && (
            <label>
              Scope
              <NativeSelect
                value={editingScope}
                onChange={(e) => setEditingScope(e.target.value as IntegrationScope)}
              >
                <option value="bot">This assistant only</option>
                {allowOwnerScope && <option value="owner">My personal assistants</option>}
                {canManageHousehold && (
                  <option value="household">Household (all assistants)</option>
                )}
              </NativeSelect>
            </label>
          )}
          {editing.setup.map((field) => (
            <label key={field.key}>
              {field.label}
              {field.options ? (
                <NativeSelect
                  required={field.required}
                  value={fields[field.key] || ""}
                  onChange={(e) => setFields({ ...fields, [field.key]: e.target.value })}
                >
                  {!fields[field.key] && <option value="">Choose a sign-in method</option>}
                  {field.options.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </NativeSelect>
              ) : (
                <Input
                  required={field.required}
                  type={
                    field.kind === "secret" ? "password" : field.kind === "url" ? "url" : "text"
                  }
                  autoComplete="off"
                  value={fields[field.key] || ""}
                  onChange={(e) => setFields({ ...fields, [field.key]: e.target.value })}
                />
              )}
            </label>
          ))}
          <p role="status">{connectionAudience(connectScope, assistantName)}</p>
          <div className="actions">
            <Button type="submit" className="primary" disabled={busy || !canWrite(connectScope)}>
              {busy ? "Connecting…" : "Connect"}
            </Button>
            <Button
              type="button"
              disabled={busy}
              onClick={() => {
                setEditing(undefined);
                setFields({});
              }}
            >
              Cancel
            </Button>
          </div>
        </form>
      )}
      {categories.map((category) => (
        <section className="integration-group" key={category}>
          <h3 className="mt-[26px] mb-3 text-sm font-semibold text-muted-text">
            {categoryLabels[category] || category}
          </h3>
          <div className="integration-cards grid grid-cols-[repeat(auto-fill,minmax(min(100%,20rem),1fr))] gap-3 max-[650px]:grid-cols-1">
            {catalog!.connections
              .filter((item) => item.category === category)
              .map((item) => {
                const localApple = item.id === "apple";
                const key = item.id.startsWith("key:");
                const removal =
                  key && item.scope === "household"
                    ? "Remove household key"
                    : key && item.scope === "owner"
                      ? "Remove personal key"
                      : key
                        ? "Remove assistant key"
                        : "Disconnect";
                const names = item.botIds
                  .map((id) => bots.find((bot) => bot.id === id)?.name ?? id)
                  .join(", ");
                const audience =
                  item.scope === "household"
                    ? "Household"
                    : item.scope === "owner"
                      ? "Personal assistants"
                      : "";
                const assistants = audience
                  ? audience + (names ? ` · Known assistants: ${names}` : "")
                  : names || "This assistant";
                const target = `${item.id}/${item.scope ?? ""}`;
                const recommendsConnect = [
                  "not_connected",
                  "unsupported",
                  "expired",
                  "missing_permission",
                ].includes(item.status);
                const warnStatus =
                  item.status === "expired" ||
                  item.status === "missing_permission" ||
                  item.status === "unavailable";
                return (
                  <article
                    className="integration-card min-w-0 rounded-2xl border border-line p-[18px] [&>:last-child]:mb-0 [&_button]:min-h-[44px] [&_button]:text-sm [&_.actions]:mt-3.5 [&_.actions]:mb-0 [&_.actions]:flex-wrap [&_.actions]:gap-1.5"
                    key={item.id}
                    data-status={item.status}
                  >
                    <div className="integration-card-heading flex flex-wrap items-start justify-between gap-3">
                      <h4 className="m-0 text-[0.9375rem]">
                        {localApple ? "Apple Calendar & Reminders" : item.name}
                      </h4>
                      <span
                        className={cn(
                          "integration-status rounded-md bg-rail px-[7px] py-1 text-[0.8125rem] text-message-meta",
                          item.status === "connected" && "bg-accent-soft text-brand",
                          warnStatus && "text-[color-mix(in_srgb,var(--attention),var(--ink)_20%)]",
                        )}
                      >
                        {localApple ? "On iPhone" : statusLabels[item.status]}
                      </span>
                    </div>
                    {item.account && (
                      <p className="integration-account mb-1 text-sm text-ink [overflow-wrap:anywhere]">
                        {item.account}
                      </p>
                    )}
                    <p className="text-sm leading-[1.6] text-muted-text [overflow-wrap:anywhere]">
                      {localApple
                        ? "Open Integrations in the iPhone app to choose calendars and reminders, review a snapshot, then add it to an assistant's draft."
                        : item.detail}
                    </p>
                    {item.uses && (
                      <p className="muted text-sm leading-[1.6] [overflow-wrap:anywhere]">
                        {item.uses}
                      </p>
                    )}
                    {(item.id === "key:openai" || item.id === "key:anthropic") && (
                      <p className="muted text-sm leading-[1.6] [overflow-wrap:anywhere]">
                        Assistant models for Codex and Claude Code are configured under Settings →
                        Model accounts.
                      </p>
                    )}
                    <dl className="my-3.5 text-[0.8125rem] [&>div]:my-1.5 [&>div]:flex [&>div]:gap-2.5 [&_dt]:w-20 [&_dt]:shrink-0 [&_dt]:text-muted-text [&_dd]:m-0 [&_dd]:min-w-0 [&_dd]:[overflow-wrap:anywhere]">
                      <div>
                        <dt>Managed by</dt>
                        <dd>{localApple ? "Your iPhone" : item.owner}</dd>
                      </div>
                      <div>
                        <dt>Assistants</dt>
                        <dd>{assistants}</dd>
                      </div>
                      {!localApple && (
                        <div>
                          <dt>Last checked</dt>
                          <dd>
                            {item.checkedAt ? <When value={item.checkedAt} /> : "Not checked yet"}
                          </dd>
                        </div>
                      )}
                    </dl>
                    {item.permissions.length > 0 && (
                      <details className="border-t border-line py-3 text-sm">
                        <summary className="cursor-pointer">Access & permissions</summary>
                        <ul className="pl-[18px]">
                          {item.permissions.map((permission) => (
                            <li key={permission.id} className="my-2">
                              {permission.name}
                              <span className="block text-[0.8125rem] text-muted-text">
                                {permission.granted === true
                                  ? "Granted"
                                  : permission.granted === false
                                    ? "Missing"
                                    : "Not checked"}
                              </span>
                            </li>
                          ))}
                        </ul>
                      </details>
                    )}
                    {(item.actions.connect || item.actions.disconnect) &&
                      (disconnect === target && item.actions.disconnect && canWrite(item.scope) ? (
                        <div className="integration-confirmation rounded-[10px] bg-rail p-3 text-sm">
                          <p id={disconnectPromptId} className="mt-0">
                            {key
                              ? `${removal}? ${keyRemoval(item, assistants)}`
                              : `Disconnect ${item.name}? ${assistants}. Assistants using it will lose access.`}
                          </p>
                          <div className="actions">
                            <Button
                              aria-describedby={disconnectPromptId}
                              className="danger"
                              disabled={busy}
                              onClick={() =>
                                void act(item.id, "disconnect", {
                                  profile,
                                  ...(item.scope ? { scope: item.scope } : {}),
                                })
                              }
                            >
                              {removal}
                            </Button>
                            <Button
                              ref={keepConnected}
                              aria-describedby={disconnectPromptId}
                              disabled={busy}
                              onClick={() => setDisconnect("")}
                            >
                              Keep connected
                            </Button>
                          </div>
                        </div>
                      ) : (
                        <div className="actions">
                          {item.actions.connect && (
                            <Button
                              className={recommendsConnect ? "primary" : ""}
                              disabled={
                                busy ||
                                !catalog!.canManage ||
                                (!key && !canWrite(item.scope)) ||
                                flow?.status === "pending"
                              }
                              onClick={(event) => {
                                if (item.setup.length) {
                                  setupTriggerRef.current = event.currentTarget;
                                  setEditing(item);
                                  setEditingScope(
                                    item.scope === "household" && !canManageHousehold
                                      ? "bot"
                                      : (item.scope ?? "bot"),
                                  );
                                  setFields(
                                    Object.fromEntries(
                                      item.setup
                                        .filter((field) => field.defaultValue !== undefined)
                                        .map((field) => [field.key, field.defaultValue!]),
                                    ),
                                  );
                                } else void act(item.id, "connect");
                              }}
                            >
                              {busy && working === item.id
                                ? "Working…"
                                : item.status === "not_connected" || item.status === "unsupported"
                                  ? "Connect"
                                  : "Reconnect"}
                            </Button>
                          )}
                          {item.actions.disconnect && (
                            <Button
                              ref={(node) => {
                                if (node) disconnectButtons.current.set(item.id, node);
                                else disconnectButtons.current.delete(item.id);
                              }}
                              disabled={busy || !canWrite(item.scope)}
                              onClick={() => {
                                returnToDisconnect.current = item.id;
                                setDisconnect(target);
                              }}
                            >
                              {removal}
                            </Button>
                          )}
                        </div>
                      ))}
                  </article>
                );
              })}
          </div>
        </section>
      ))}
      {catalog && catalog.connections.length === 0 && !only && (
        <p className="muted">No connections are configured for this assistant yet.</p>
      )}
      {catalog?.canManage && !only && (
        <section className="integration-custom mt-6 border-t border-line pt-5">
          <Button aria-expanded={custom} onClick={() => setCustom(!custom)}>
            <Icon name="plus" size={18} /> Add custom MCP connection
          </Button>
          {custom && (
            <form
              className="max-w-[440px] pt-4"
              onSubmit={(e) => {
                e.preventDefault();
                if (!canWrite(mcp.scope)) return;
                void action.run(
                  async ({ current }) => {
                    const oauthScopes = mcp.oauthScopes.trim();
                    const next = await request("POST /integrations/mcp", {
                      body: {
                        profile,
                        name: mcp.name,
                        url: mcp.url,
                        auth: mcp.auth,
                        ...(mcp.auth === "bearer" ? { token: mcp.token } : {}),
                        ...(mcp.scope !== "bot" ? { scope: mcp.scope } : {}),
                        ...(mcp.auth === "oauth" && oauthScopes ? { oauthScopes } : {}),
                        ...(mcp.auth === "oauth" && mcp.clientId.trim()
                          ? {
                              clientId: mcp.clientId,
                              ...(mcp.clientSecret ? { clientSecret: mcp.clientSecret } : {}),
                            }
                          : {}),
                      },
                    });
                    if (!current()) return;
                    if ("kind" in next) acceptFlow(next, mcp.name);
                    setMcp(EMPTY_MCP);
                    setCustom(false);
                    await refresh();
                  },
                  { onError: (cause) => actionError(cause) },
                );
              }}
            >
              <label htmlFor={mcpNameId}>
                Connection name
                <Input
                  id={mcpNameId}
                  required
                  pattern="[A-Za-z0-9_-]{1,80}"
                  title="Use letters, numbers, underscores, or hyphens, up to 80 characters"
                  value={mcp.name}
                  onChange={(e) => setMcp({ ...mcp, name: e.target.value })}
                />
              </label>
              <label htmlFor={mcpUrlId}>
                Server address
                <Input
                  id={mcpUrlId}
                  required
                  type="url"
                  placeholder="https://"
                  value={mcp.url}
                  onChange={(e) => setMcp({ ...mcp, url: e.target.value })}
                />
              </label>
              <label htmlFor={mcpAuthId}>
                Sign-in method
                <NativeSelect
                  id={mcpAuthId}
                  value={mcp.auth}
                  onChange={(e) =>
                    setMcp({
                      ...mcp,
                      auth: e.target.value as "none" | "bearer" | "oauth",
                      token: "",
                      scope: "bot",
                    })
                  }
                >
                  <option value="none">No sign-in</option>
                  <option value="oauth">Sign in with browser</option>
                  <option value="bearer">Access token</option>
                </NativeSelect>
              </label>
              <label>
                Scope
                <NativeSelect
                  value={mcp.scope}
                  onChange={(e) => setMcp({ ...mcp, scope: e.target.value as IntegrationScope })}
                >
                  <option value="bot">This assistant only</option>
                  {allowOwnerScope && <option value="owner">My personal assistants</option>}
                  {canManageHousehold && (
                    <option value="household">Household (all assistants)</option>
                  )}
                </NativeSelect>
              </label>
              {mcp.auth === "bearer" && (
                <label htmlFor={mcpTokenId}>
                  Access token
                  <Input
                    id={mcpTokenId}
                    required
                    type="password"
                    autoComplete="off"
                    value={mcp.token}
                    onChange={(e) => setMcp({ ...mcp, token: e.target.value })}
                  />
                </label>
              )}
              {mcp.auth === "oauth" && (
                <label htmlFor={mcpOauthScopesId}>
                  OAuth scopes (optional)
                  <Input
                    id={mcpOauthScopesId}
                    type="text"
                    autoComplete="off"
                    placeholder="Auto-discovered if left blank"
                    value={mcp.oauthScopes}
                    onChange={(e) => setMcp({ ...mcp, oauthScopes: e.target.value })}
                  />
                </label>
              )}
              {mcp.auth === "oauth" && canManageHousehold && (
                <fieldset>
                  <legend>Client created in advance (optional)</legend>
                  <p className="muted">
                    Only for a server that can't register WildBots itself. Its redirect address is{" "}
                    <code className="[overflow-wrap:anywhere]">
                      {window.location.origin}/integrations/mcp/callback
                    </code>
                  </p>
                  <label htmlFor={mcpClientIdFieldId}>
                    Client ID
                    <Input
                      id={mcpClientIdFieldId}
                      autoComplete="off"
                      spellCheck={false}
                      value={mcp.clientId}
                      onChange={(e) => setMcp({ ...mcp, clientId: e.target.value })}
                    />
                  </label>
                  <label htmlFor={mcpClientSecretId}>
                    Client secret
                    <Input
                      id={mcpClientSecretId}
                      type="password"
                      autoComplete="off"
                      value={mcp.clientSecret}
                      onChange={(e) => setMcp({ ...mcp, clientSecret: e.target.value })}
                    />
                  </label>
                </fieldset>
              )}
              <p role="status">{connectionAudience(mcp.scope, assistantName)}</p>
              <Button type="submit" className="primary" disabled={busy || !canWrite(mcp.scope)}>
                Add connection
              </Button>
            </form>
          )}
        </section>
      )}
    </div>
  );
}

/** Modal dialog for managing custom HTTP MCP servers, OAuth connections, and scoped API keys. */
export function IntegrationsDialog({
  bots,
  initialBotId,
  accountScope = "",
  onClose,
}: {
  bots: Bot[];
  initialBotId?: string;
  accountScope?: string;
  onClose: () => void;
}) {
  const defaultBotId =
    (initialBotId && bots.some((bot) => bot.id === initialBotId) ? initialBotId : bots[0]?.id) ??
    "";
  const [selectedBotId, setSelectedBotId] = useState(defaultBotId);
  const profile = bots.some((bot) => bot.id === selectedBotId) ? selectedBotId : defaultBotId;
  return (
    <Dialog
      initialFocus="#integrations-dialog-title"
      className="settings-sheet integrations-sheet"
      aria-labelledby="integrations-dialog-title"
      onClose={onClose}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      <header className="sheet-header">
        <Button
          type="button"
          className="sheet-close"
          aria-label="Close integrations"
          onClick={onClose}
        >
          <Icon name="close" />
        </Button>
        <h2 id="integrations-dialog-title" tabIndex={-1}>
          Integrations &amp; MCP
        </h2>
      </header>
      <div className="sheet-body">
        <p className="muted">
          Configure custom HTTP MCP servers (with OAuth or bearer tokens) and encrypted API keys.
          Household connections can be configured once and enabled per assistant in assistant
          settings.
        </p>
        <GoogleCard />
        {bots.length > 1 && (
          <label className="settings-row">
            <span className="row-label">Assistant</span>
            <NativeSelect value={profile} onChange={(e) => setSelectedBotId(e.target.value)}>
              {bots.map((bot) => (
                <option key={bot.id} value={bot.id}>
                  {bot.name}
                </option>
              ))}
            </NativeSelect>
          </label>
        )}
        {profile ? (
          <IntegrationList
            key={profile}
            profile={profile}
            bots={bots}
            accountScope={accountScope}
          />
        ) : (
          <p className="muted">Create an assistant before configuring integrations.</p>
        )}
      </div>
    </Dialog>
  );
}
