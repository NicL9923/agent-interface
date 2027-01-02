import { useEffect, useId, useState } from "react";
import { clearModelCache } from "../app/model-cache";
import { useAction } from "../app/use-action";
import { useResource } from "../app/use-resource";
import { pollWhileVisible, request } from "../client-api";
import { routeUrl } from "../shared/api";
import type {
  ProviderMethodInfo,
  ProviderUpdateBatch,
  ProviderUpdatesOverview,
} from "../shared/provider-accounts";
import { Icon } from "./Icon";
import { ProviderIcon } from "./ProviderIcon";
import { Button } from "./ui/button";
import { Dialog } from "./ui/dialog";
import { CloseButton } from "./ui/close-button";
import { FormMessage } from "./ui/form-message";

const changed = "wildbots:provider-updates";
export function refreshProviderBanner() {
  window.dispatchEvent(new Event(changed));
}

const eligible = (m: ProviderMethodInfo) =>
  m.cliAvailable && m.update?.updateAvailable && m.update.canUpdate;
const active = (data: ProviderUpdatesOverview) =>
  data.batch?.items.some((item) => item.state === "queued" || item.state === "running") ||
  data.methods.some((m) => m.update?.state === "running");

function UpdateRow({
  method,
  item,
}: {
  method: ProviderMethodInfo;
  item: ProviderUpdateBatch["items"][number] | undefined;
}) {
  const { cliVersion, update } = method;
  const state = update?.state === "running" ? "running" : item?.state;
  const status =
    state === "failed"
      ? "Failed"
      : state === "running"
        ? "Updating…"
        : state === "queued"
          ? "Queued"
          : state === "succeeded"
            ? "Updated"
            : eligible(method)
              ? "Ready"
              : "Manual update";
  return (
    <li className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-start gap-x-3 gap-y-1 py-3 first:pt-0 last:pb-0 [&+li]:border-t [&+li]:border-line">
      <ProviderIcon
        className="mt-0.5 text-muted-text"
        provider={method.vendor}
        harness={method.harness}
        size={19}
      />
      <div className="flex flex-wrap justify-between gap-x-3 gap-y-1 [overflow-wrap:anywhere]">
        <strong>{method.displayName}</strong>
        <span
          className={
            state === "failed"
              ? "text-danger"
              : state === "succeeded"
                ? "text-brand"
                : "text-muted-text"
          }
        >
          {status}
        </span>
      </div>
      <div className="col-start-2 text-muted-text tabular-nums [overflow-wrap:anywhere]">
        {cliVersion && `v${cliVersion}`}
        {update?.updateAvailable && update.latestVersion && ` → v${update.latestVersion}`}
      </div>
      {state === "failed" && item?.message && (
        <div className="col-start-2 text-danger [overflow-wrap:anywhere]">{item.message}</div>
      )}
    </li>
  );
}

interface Accounts {
  methods: ProviderMethodInfo[];
  disabled: boolean;
  finished: (next: ProviderMethodInfo[]) => void;
}

export function useProviderUpdates(admin: boolean, accounts?: Accounts) {
  const [open, setOpen] = useState(false);
  const action = useAction();
  const heading = useId();
  const home = !accounts;
  const alreadyRunning = accounts?.methods.some((m) => m.update?.state === "running");
  // Settings already has release information. Ask for the batch separately only if work is underway.
  const { data, reload, error, setData } = useResource<ProviderUpdatesOverview>(
    admin ? routeUrl("GET /provider-accounts/updates", {}) : null,
    {
      enabled: home || !!alreadyRunning,
      load: (_, signal) => request("GET /provider-accounts/updates", { signal }),
      pollMs: home ? 5 * 60_000 : 0,
      wake: home,
      onData(next) {
        if (running && !active(next)) finish(next);
      },
    },
  );
  const current =
    accounts && !open && !(data && active(data))
      ? { methods: accounts.methods }
      : (data ?? { methods: accounts?.methods ?? [] });
  const running = admin && active(current);
  const count = current.methods.filter(eligible).length;
  const busy = running || action.busy;
  useEffect(() => {
    if (!home || !admin) return;
    const refresh = () => void reload();
    window.addEventListener(changed, refresh);
    return () => window.removeEventListener(changed, refresh);
  }, [reload, admin, home]);
  useEffect(() => {
    if (!running) return;
    // A version probe can take longer than one poll interval. Let the earlier read finish.
    let pending = false;
    return pollWhileVisible(() => {
      if (pending) return;
      pending = true;
      void reload().finally(() => {
        pending = false;
      });
    }, 2000);
  }, [running, reload]);
  function finish(next: ProviderUpdatesOverview) {
    clearModelCache();
    if (accounts) {
      accounts.finished(next.methods);
      refreshProviderBanner();
    }
  }
  const start = () => {
    if (accounts && data && !active(data)) setData(null);
    setOpen(true);
    void action.run(() => request("POST /provider-accounts/updates", {}), {
      onSuccess(next) {
        setData(next);
        if (!active(next)) finish(next);
        else if (accounts) refreshProviderBanner();
      },
    });
  };
  const close = () => setOpen(false);
  const rows = current.methods.filter(
    (m) =>
      (m.cliAvailable && m.update?.updateAvailable) ||
      m.update?.state === "running" ||
      current.batch?.items.some((i) => i.harness === m.harness),
  );
  const failed = current.batch?.items.some((i) => i.state === "failed");
  const showFailure = home && !busy && !count && failed;
  const title = busy
    ? "Updating providers…"
    : showFailure
      ? "Provider update failed"
      : `${count} provider ${count === 1 ? "update" : "updates"} available`;
  const trigger =
    admin && (busy || count > 0 || showFailure) ? (
      home ? (
        <Button
          className="mb-3.5 flex min-h-11 w-full items-center gap-2.5 rounded-[14px] border border-line bg-accent-soft px-3 py-2.5 text-left text-sm font-semibold text-ink hover:enabled:border-brand"
          aria-haspopup="dialog"
          onClick={() => setOpen(true)}
        >
          <Icon
            name={busy ? "spinner" : showFailure ? "alert" : "upgrade"}
            className={
              busy
                ? "spin shrink-0 text-brand"
                : showFailure
                  ? "shrink-0 text-attention"
                  : "shrink-0 text-brand"
            }
            size={19}
          />
          <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{title}</span>
          <Icon name="chevron" size={16} className="shrink-0 text-muted-text" />
        </Button>
      ) : (
        <Button
          disabled={accounts.disabled}
          onClick={busy ? () => setOpen(true) : start}
          aria-haspopup="dialog"
        >
          {busy ? "View progress" : "Update all"}
        </Button>
      )
    ) : null;
  const done = !busy && !count;
  const dialog =
    admin && open ? (
      <Dialog
        className="settings-sheet"
        aria-labelledby={heading}
        initialFocus="h2"
        fallbackFocus={home ? ".home-account" : ".provider-toolbar button"}
        onCancel={(event) => {
          event.stopPropagation();
          event.preventDefault();
          close();
        }}
        onClose={(event) => {
          event.stopPropagation();
          close();
        }}
      >
        <header className="sheet-header">
          <CloseButton className="sheet-close" label="Close provider updates" onClick={close} />
          <h2 id={heading}>Provider updates</h2>
        </header>
        <div className="sheet-body grid gap-4">
          <p role="status" className="m-0 text-sm text-muted-text">
            {busy
              ? "Updates run one at a time. You can close this window."
              : failed
                ? count
                  ? "Some updates failed. Update all retries the available updates."
                  : "Some updates failed. Check their installation on the server."
                : done
                  ? "All automatic updates finished."
                  : "Update all installs available versions for the whole household. Manual updates are skipped."}
          </p>
          {rows.length > 0 && (
            <ul className="m-0 min-w-0 list-none rounded-2xl bg-raised p-4 text-sm">
              {rows.map((method) => (
                <UpdateRow
                  key={method.harness}
                  method={method}
                  item={current.batch?.items.find((item) => item.harness === method.harness)}
                />
              ))}
            </ul>
          )}
          {(action.error || error) && (
            <FormMessage tone="error">{action.error || error}</FormMessage>
          )}
          <div className="flex flex-wrap justify-end gap-2">
            <Button className={done ? "primary" : undefined} onClick={close}>
              {done ? "Done" : "Close"}
            </Button>
            {!done && (
              <Button className="primary" disabled={busy} onClick={start}>
                {busy ? "Updating…" : "Update all"}
              </Button>
            )}
          </div>
        </div>
      </Dialog>
    ) : null;
  return { busy, trigger, dialog };
}

export function ProviderUpdateBanner() {
  const { trigger, dialog } = useProviderUpdates(true);
  return (
    <>
      {trigger}
      {dialog}
    </>
  );
}
