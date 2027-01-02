import { Suspense, useState } from "react";
import { createPortal } from "react-dom";
import { Icon } from "../../components/Icon";
import { ModelSelector } from "../../components/ModelSelector";
import { Button } from "../../components/ui/button";
import { CloseButton } from "../../components/ui/close-button";
import { Dialog } from "../../components/ui/dialog";
import { FormMessage } from "../../components/ui/form-message";
import { NativeSelect } from "../../components/ui/native-select";
import { MAX_FALLBACKS, sameFallbackModel, type FallbackTarget } from "../../shared/harness";
import { formatModelSlugName } from "../../shared/model-name";
import type { ProviderAccount, ProviderAccountsOverview } from "../../shared/provider-accounts";
import type { Bootstrap, Bot } from "../../shared/types";
import { harnessLabel, type BotForm } from "../harness";
import { ProviderConnectDialog } from "../panels";
import type { Resource } from "../use-resource";

interface Props {
  context:
    | { kind: "household"; fallbacks: FallbackTarget[] | null; userId: string | undefined }
    | {
        kind: "assistant";
        form: BotForm;
        bootstrap: Bootstrap;
        hiddenOrder: boolean;
        fallbackCount: number | undefined;
        onFavoritesSaved: () => void;
      };
  fallbackDefault: Bot["fallbackDefault"];
  overview: Resource<ProviderAccountsOverview>;
  disabled: boolean;
  onChange: (targets: FallbackTarget[] | null) => void;
  onConnected: () => void;
}

function canUse(account: ProviderAccount, shared: boolean) {
  if (account.state !== "connected") return false;
  if (shared) return account.scope === "household" && account.signInFor !== "mine";
  return (
    account.signInFor !== "shared" &&
    (account.scope === "household" ? account.source !== "cli_login" : account.mine)
  );
}

function describe(target: Omit<FallbackTarget, "credentialId">) {
  return `${harnessLabel(target.harness)} · ${formatModelSlugName(target.model)}`;
}

const accountKey = (harness: string, id: string) => `${harness}:${id}`;

export function FallbackModels({
  context,
  fallbackDefault: savedDefault,
  overview,
  disabled,
  onChange,
  onConnected,
}: Props) {
  const [editing, setEditing] = useState<number | null>(null);
  const household = context.kind === "household";
  const form = household ? { shared: true, fallbacks: context.fallbacks } : context.form;
  const hiddenOrder = !household && context.hiddenOrder;
  const routing = overview.data?.canManageHousehold ? overview.data.routing : undefined;
  const fallbackDefault =
    savedDefault !== undefined
      ? savedDefault
      : routing?.fallbacks === null
        ? routing.serverDefault
        : routing
          ? (routing.fallbacks[0] ?? null)
          : undefined;
  const defaultLabel = household ? "Server default" : "Household default";
  const targets = form.fallbacks ?? [];
  const inherited = form.fallbacks == null && !hiddenOrder;
  const choices = (overview.data?.accounts ?? [])
    .filter((account) => canUse(account, form.shared))
    .flatMap((account) =>
      account.harnesses
        .filter((harness) =>
          household
            ? overview.data?.methods.some(
                (method) => method.harness === harness && method.cliAvailable,
              )
            : context.bootstrap.harnesses?.some(
                (option) => option.id === harness && option.available,
              ),
        )
        .map((harness) => ({ harness, account, key: accountKey(harness, account.id) })),
    );
  const accountFor = (target: FallbackTarget) =>
    choices.find((option) => option.key === accountKey(target.harness, target.credentialId))
      ?.account;
  const warning = (target: FallbackTarget) => {
    if (!household && sameFallbackModel(context.form, target)) return "Already the primary model";
    if (overview.data && !accountFor(target)) return "Account or harness unavailable";
    return undefined;
  };
  const summary = () => {
    if (hiddenOrder) return "Account details hidden";
    if (inherited) {
      const count = household ? 1 : (context.fallbackCount ?? routing?.fallbacks?.length ?? 1);
      if (fallbackDefault)
        return (
          `${defaultLabel} · ${describe(fallbackDefault)}` +
          (count > 1 ? ` + ${count - 1} more` : "")
        );
      return fallbackDefault === null ? `${defaultLabel} · Off` : defaultLabel;
    }
    if (!targets[0]) return "Off";
    return describe(targets[0]) + (targets.length > 1 ? ` + ${targets.length - 1} more` : "");
  };
  const move = (from: number, to: number) => {
    const order = [...targets];
    order.splice(to, 0, ...order.splice(from, 1));
    onChange(order);
  };
  const close = () => setEditing(null);
  return (
    <details
      className="group mb-2 min-w-0 border-y border-line"
      id="fallback-models"
      open={household || undefined}
    >
      <summary className="flex min-h-[52px] cursor-pointer list-none items-center gap-3 rounded-lg py-2.5 [&::-webkit-details-marker]:hidden">
        <span className="grid min-w-0 flex-1 gap-1">
          <strong>Fallback models</strong>
          <span
            className="text-sm text-muted-text [overflow-wrap:anywhere] data-[custom=true]:group-open:sr-only"
            data-custom={targets.length > 0}
            aria-live="polite"
          >
            {summary()}
          </span>
          {targets.some(warning) && (
            <span className="text-sm text-attention">Review fallback order</span>
          )}
        </span>
        <Icon
          name="chevron"
          size={16}
          className="shrink-0 text-muted-text group-open:rotate-90 motion-safe:transition-transform"
        />
      </summary>
      {hiddenOrder ? (
        <p className="muted">
          Only members with access to all fallback accounts can edit this order.
        </p>
      ) : (
        <div className="pb-3">
          <p className="muted mb-2">
            WildBots tries up to {MAX_FALLBACKS} models in order if a turn fails before a reply or
            action.
            {inherited &&
              fallbackDefault &&
              ` Adding a fallback replaces the ${defaultLabel.toLowerCase()}.`}
            {(household || (inherited && !form.shared && fallbackDefault !== null)) &&
              " Personal assistants skip sign-ins reserved for shared assistants."}
          </p>
          {overview.error && !!targets.length && (
            <>
              <FormMessage tone="error">{overview.error}</FormMessage>
              <Button disabled={disabled} onClick={() => void overview.reload()}>
                Retry loading accounts
              </Button>
            </>
          )}
          {!!targets.length && (
            <ol className="m-0 mb-2 list-none p-0" aria-label="Fallback order">
              {targets.map((target, index) => {
                const account = accountFor(target);
                const issue = warning(target);
                return (
                  <li
                    key={JSON.stringify([target.harness, target.model])}
                    className="flex flex-wrap items-center gap-x-1 border-t border-line py-1"
                  >
                    <Button
                      aria-label={`Edit fallback ${index + 1}, ${describe(target)}, ${account?.label ?? target.provider}${issue ? ", " + issue : ""}`}
                      className="flex min-h-[44px] min-w-0 flex-[1_1_14rem] items-center gap-2 border-0 px-1 py-2 text-left"
                      disabled={disabled}
                      onClick={() => setEditing(index)}
                    >
                      <span className="text-sm text-muted-text tabular-nums">{index + 1}.</span>
                      <span className="grid min-w-0 flex-1 gap-1 [overflow-wrap:anywhere]">
                        <strong className="text-sm">{formatModelSlugName(target.model)}</strong>
                        <span className="text-[0.8125rem] text-muted-text">
                          {harnessLabel(target.harness)}
                          {` · ${account?.label ?? target.provider}`}
                          {account?.scope === "personal" && " · Personal"}
                        </span>
                        {issue && <span className="text-sm text-attention">{issue}</span>}
                      </span>
                      <Icon name="pencil" size={16} className="shrink-0 text-muted-text" />
                    </Button>
                    <div className="ml-auto flex [&_button]:grid [&_button]:size-[44px] [&_button]:place-items-center [&_button]:border-0 [&_button]:p-0">
                      {targets.length > 1 && (
                        <>
                          <Button
                            aria-label={`Move fallback ${index + 1} up`}
                            disabled={disabled || index === 0}
                            onClick={() => move(index, index - 1)}
                          >
                            <Icon name="up" />
                          </Button>
                          <Button
                            aria-label={`Move fallback ${index + 1} down`}
                            disabled={disabled || index === targets.length - 1}
                            onClick={() => move(index, index + 1)}
                          >
                            <Icon name="down" />
                          </Button>
                        </>
                      )}
                      <Button
                        aria-label={`Remove fallback ${index + 1}`}
                        disabled={disabled}
                        onClick={() => onChange(targets.filter((_, i) => i !== index))}
                      >
                        <Icon name="close" size={18} />
                      </Button>
                    </div>
                  </li>
                );
              })}
            </ol>
          )}
          <div className="flex flex-wrap gap-1 text-sm [&_button]:min-h-[44px]">
            {targets.length < MAX_FALLBACKS && (
              <Button
                disabled={disabled}
                className="inline-flex items-center gap-1.5 text-brand"
                onClick={() => setEditing(targets.length)}
              >
                <Icon name="plus" size={16} />
                Add fallback
              </Button>
            )}
            {!inherited && (
              <Button disabled={disabled} className="border-0" onClick={() => onChange(null)}>
                Use {defaultLabel.toLowerCase()}
              </Button>
            )}
            {(inherited || targets.length > 0) && (
              <Button disabled={disabled} className="border-0" onClick={() => onChange([])}>
                Turn off fallbacks
              </Button>
            )}
          </div>
        </div>
      )}
      {!hiddenOrder && editing !== null && (
        <FallbackPicker
          index={editing}
          context={context}
          overview={overview}
          choices={choices}
          onClose={close}
          onConnected={onConnected}
          onSelect={(target) => {
            const next = [...targets];
            next[editing] = target;
            onChange(next);
            close();
          }}
        />
      )}
    </details>
  );
}

function FallbackPicker({
  context,
  index,
  overview,
  choices,
  onSelect,
  onClose,
  onConnected,
}: Pick<Props, "context" | "overview" | "onConnected"> & {
  index: number;
  choices: { key: string; harness: FallbackTarget["harness"]; account: ProviderAccount }[];
  onSelect: (target: FallbackTarget) => void;
  onClose: () => void;
}) {
  const household = context.kind === "household";
  const form = household ? { shared: true, fallbacks: context.fallbacks } : context.form;
  const current = form.fallbacks?.[index];
  const [key, setKey] = useState(current ? accountKey(current.harness, current.credentialId) : "");
  const [connecting, setConnecting] = useState(false);
  const selected = choices.find((option) => option.key === key);
  return (
    <Dialog
      className="settings-sheet"
      aria-labelledby="fallback-picker-title"
      initialFocus="#fallback-account"
      fallbackFocus="#fallback-models > summary"
      onCancel={(event) => {
        event.stopPropagation();
        event.preventDefault();
        onClose();
      }}
      onClose={(event) => {
        event.stopPropagation();
        onClose();
      }}
    >
      <header className="sheet-header">
        <CloseButton label="Cancel fallback" className="sheet-close" onClick={onClose} />
        <h2 id="fallback-picker-title">
          {current ? "Edit" : "Add"} fallback {index + 1}
        </h2>
      </header>
      <div className="sheet-body">
        {overview.error ? (
          <>
            <FormMessage tone="error">{overview.error}</FormMessage>
            <Button onClick={() => void overview.reload()}>Retry loading accounts</Button>
          </>
        ) : overview.loading ? (
          <p role="status">Loading accounts…</p>
        ) : (
          <>
            {choices.length ? (
              <label htmlFor="fallback-account" className="mb-1 font-semibold">
                Fallback account
                <NativeSelect
                  id="fallback-account"
                  value={selected?.key ?? ""}
                  onChange={(event) => setKey(event.target.value)}
                >
                  <option value="" disabled>
                    Choose an account
                  </option>
                  {choices.map(({ harness, account, key }) => (
                    <option key={key} value={key}>
                      {harnessLabel(harness)} · {account.label} ·{" "}
                      {account.scope === "personal" ? "Personal" : "Household"}
                    </option>
                  ))}
                </NativeSelect>
              </label>
            ) : (
              <p className="muted">
                Connect {form.shared ? "a household" : "an"} account to choose a fallback model.
              </p>
            )}
            {selected ? (
              <p className="muted m-0 [overflow-wrap:anywhere]">
                {selected.account.scope === "household" ? "Household" : "Personal"} ·{" "}
                {selected.account.label}
              </p>
            ) : (
              !household &&
              form.shared &&
              choices.length > 0 && (
                <p className="muted m-0">Shared assistants need a household account.</p>
              )
            )}
            {key && !selected && (
              <p role="status" className="text-sm text-attention">
                This account can't serve this assistant. Choose another account.
              </p>
            )}
            {(!form.shared ||
              overview.data?.canManageHousehold ||
              overview.data?.signInAccounts?.shared) && (
              <Button
                className="mb-2 min-h-[44px] border-0 px-1 text-sm text-brand"
                onClick={() => setConnecting(true)}
              >
                Connect another account
              </Button>
            )}
            {selected && (
              <ModelSelector
                key={selected.key}
                inline
                value={
                  current && current.harness === selected.harness
                    ? current
                    : { provider: "", model: "" }
                }
                harness={selected.harness}
                credentialId={selected.account.id}
                onlyProvider={
                  (selected.harness === "pi" || selected.harness === "opencode") &&
                  selected.account.vendor !== "custom"
                    ? selected.account.vendor
                    : undefined
                }
                shared={form.shared}
                favorites={household ? [] : (context.bootstrap.preferences.modelFavorites ?? [])}
                onFavoritesSaved={household ? undefined : context.onFavoritesSaved}
                disabled={false}
                unavailableReason={(choice) => {
                  const target = { ...choice, harness: selected.harness };
                  if (!household && sameFallbackModel(target, context.form)) return "Primary model";
                  return form.fallbacks?.some(
                    (item, i) => i !== index && sameFallbackModel(item, target),
                  )
                    ? "Already in the fallback order"
                    : undefined;
                }}
                onChange={({ provider, model }) =>
                  onSelect({
                    provider,
                    model,
                    harness: selected.harness,
                    credentialId: selected.account.id,
                  })
                }
              />
            )}
          </>
        )}
      </div>
      {connecting &&
        createPortal(
          <Suspense fallback={null}>
            <ProviderConnectDialog
              userId={household ? context.userId : context.bootstrap.user.id}
              forAssistant={form.shared ? "shared_fallback" : "personal"}
              onClose={() => setConnecting(false)}
              onConnected={(account) => {
                setConnecting(false);
                if (account.harnesses[0]) setKey(accountKey(account.harnesses[0], account.id));
                onConnected();
              }}
            />
          </Suspense>,
          document.body,
        )}
    </Dialog>
  );
}
