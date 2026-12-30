import { useCallback, useEffect, useId, useInsertionEffect, useRef, useState } from "react";
import { ApiError, request } from "../client-api";
import { routeUrl } from "../shared/api";
import { useAction } from "../app/use-action";
import { useResource } from "../app/use-resource";
import {
  isUncertainVaultStatus,
  secretKey,
  validSecretName,
  VAULT_LIMITS,
  type ProfileVault,
  type VaultItemScope,
  type VaultLogin,
} from "../shared/vault";
import { FormMessage } from "./ui/form-message";
import { VaultLoginForm } from "./VaultLoginForm";

export { secretKey } from "../shared/vault";

function scopeTag(scope?: VaultItemScope): string | null {
  if (scope === "household") return "Household";
  if (scope === "owner") return "Personal";
  return null;
}

const AUTO_LOCK_MS = VAULT_LIMITS.autoLockMs;

type VaultMode =
  | { kind: "idle" }
  | { kind: "addLogin" }
  | { kind: "addSecret" }
  | { kind: "editLogin"; login: VaultLogin }
  | { kind: "removeLogin"; id: string }
  | { kind: "removeSecret"; key: string };

type ReturnFocus = () => HTMLButtonElement | null;

export function VaultPanel({
  botId,
  name,
  isPersonal = false,
}: {
  botId: string;
  name: string;
  isPersonal?: boolean;
}) {
  const addButton = useRef<HTMLButtonElement>(null);
  const addSecretButton = useRef<HTMLButtonElement>(null);
  const secretNameInput = useRef<HTMLInputElement>(null);
  const reloadButton = useRef<HTMLButtonElement>(null);
  const removeButtons = useRef(new Map<string, HTMLButtonElement>());
  const editButtons = useRef(new Map<string, HTMLButtonElement>());
  const keepButton = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef<ReturnFocus | null>(null);
  const shouldReturnFocus = useRef(false);
  const returnToReload = useRef(false);
  const removePromptId = useId();
  const removeSecretPromptId = useId();
  const secretNameErrorId = useId();
  const errorId = useId();
  const errorMessage = useRef<HTMLParagraphElement>(null);
  const [uncertain, setUncertain] = useState(false);
  const [hiddenView, setHiddenView] = useState(false);
  const [mode, setMode] = useState<VaultMode>({ kind: "idle" });
  const [secretName, setSecretName] = useState("");
  const [secretValue, setSecretValue] = useState("");
  const [secretScope, setSecretScope] = useState<VaultItemScope>("bot");
  const path = routeUrl("GET /bots/:id/vault", { id: botId });
  const vaultResource = useResource<ProfileVault>(path, {
    errorMessage: () =>
      "Could not load this assistant's saved logins and secrets. Check the connection and reload.",
    onData: () => setUncertain(false),
  });
  const { data: vault, loading } = vaultResource;
  const action = useAction();
  const { busy } = action;
  const error = action.error || vaultResource.error;

  const clearSecretFields = () => {
    setSecretValue("");
  };

  useEffect(() => {
    const hidden = () => {
      if (document.visibilityState === "hidden") clearSecretFields();
    };
    document.addEventListener("visibilitychange", hidden);
    window.addEventListener("pagehide", clearSecretFields);
    return () => {
      document.removeEventListener("visibilitychange", hidden);
      window.removeEventListener("pagehide", clearSecretFields);
    };
  }, []);

  const openMode = (next: VaultMode, trigger: ReturnFocus) => {
    clearSecretFields();
    if (next.kind === "addSecret") {
      setSecretName("");
      setSecretScope("bot");
    }
    returnFocus.current = trigger;
    shouldReturnFocus.current = false;
    setMode(next);
  };

  const closeToIdle = (restoreFocus = true) => {
    clearSecretFields();
    setSecretName("");
    setSecretScope("bot");
    shouldReturnFocus.current = restoreFocus;
    if (!restoreFocus) returnFocus.current = null;
    setMode({ kind: "idle" });
  };

  /** Hides the entries and drops everything half done in them, secrets included. */
  function lock() {
    closeToIdle(false);
    setHiddenView(true);
  }

  // The view locks after 5 minutes without the person touching it. Typing, clicking or tabbing inside the
  // panel starts the 5 minutes over, so an edit in progress is not wiped under their hands.
  const autoLock = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const lockLatest = useRef(lock);
  useInsertionEffect(() => {
    lockLatest.current = lock;
  });
  const armAutoLock = useCallback(() => {
    clearTimeout(autoLock.current);
    autoLock.current = setTimeout(() => lockLatest.current(), AUTO_LOCK_MS);
  }, []);
  useEffect(() => {
    if (hiddenView) return;
    armAutoLock();
    return () => clearTimeout(autoLock.current);
  }, [hiddenView, mode, armAutoLock]);

  // Reloading is how a person reviews an uncertain change, so it retires that warning.
  function reload() {
    returnToReload.current = true;
    clearSecretFields();
    action.setError("");
    void vaultResource.reload();
  }

  async function mutate(work: () => Promise<unknown>, success: string) {
    if (loading || uncertain) return;
    clearSecretFields();
    await action.run(work, {
      success,
      onSuccess: () => {
        closeToIdle(true);
        void vaultResource.reload();
      },
      onError: (cause) => {
        // Definite 4xx rejections (other than ambiguous 409 state conflicts) mean the server refused
        // before mutating the vault, so report the reason without locking the panel.
        if (
          cause instanceof ApiError &&
          !isUncertainVaultStatus(cause.status) &&
          cause.status >= 400
        ) {
          return `${cause.message} Secret fields have been cleared.`;
        }
        setUncertain(true);
        return "WildBots could not confirm this change. Reload and review the saved entries before trying again. Secret fields have been cleared.";
      },
    });
  }

  const disabled = busy || loading || uncertain;
  // A locked view shows no forms, so the buttons that would open them do nothing until it is shown again.
  const lockedOut = disabled || hiddenView;
  const trimmedSecretName = secretName.trim();
  const secretNameInvalid = trimmedSecretName.length > 0 && !validSecretName(trimmedSecretName);

  useEffect(() => {
    if (busy || loading) return;
    if (uncertain) {
      reloadButton.current?.focus();
      errorMessage.current?.scrollIntoView({ block: "nearest" });
      return;
    }
    if (returnToReload.current) {
      reloadButton.current?.focus();
      returnToReload.current = false;
      return;
    }
    if (mode.kind === "removeLogin" || mode.kind === "removeSecret") {
      keepButton.current?.focus();
      return;
    }
    if (mode.kind === "addSecret") {
      secretNameInput.current?.focus();
      return;
    }
    if (mode.kind === "idle" && shouldReturnFocus.current) {
      const trigger = returnFocus.current?.();
      (trigger && trigger.isConnected && !trigger.disabled
        ? trigger
        : !disabled
          ? addButton.current
          : reloadButton.current
      )?.focus();
      shouldReturnFocus.current = false;
      returnFocus.current = null;
    }
  }, [mode, busy, loading, disabled, uncertain]);

  const secrets = vault?.secrets ?? [];
  const adding = mode.kind === "addLogin";
  const addingSecret = mode.kind === "addSecret";

  return (
    <section
      className="vault-panel grid gap-4 [&_button]:min-h-[44px] [&_input]:min-w-0 [&_select]:min-w-0 [&_.actions]:flex-wrap [&_.actions]:gap-2.5"
      onKeyDownCapture={() => !hiddenView && armAutoLock()}
      onInputCapture={() => !hiddenView && armAutoLock()}
      onPointerDownCapture={() => !hiddenView && armAutoLock()}
    >
      <div className="vault-heading flex items-center justify-between gap-4 phone:flex-col phone:items-start phone:[&_.actions]:w-full">
        <h2>Passwords &amp; logins</h2>
        <div className="vault-heading-actions flex flex-wrap gap-2.5">
          <button
            ref={addButton}
            type="button"
            aria-expanded={adding}
            disabled={lockedOut}
            onClick={() => {
              if (adding) closeToIdle(true);
              else openMode({ kind: "addLogin" }, () => addButton.current);
            }}
          >
            Add login
          </button>
          <button
            ref={addSecretButton}
            type="button"
            aria-expanded={addingSecret}
            disabled={lockedOut}
            onClick={() => {
              if (addingSecret) closeToIdle(true);
              else openMode({ kind: "addSecret" }, () => addSecretButton.current);
            }}
          >
            Add secret
          </button>
          <button
            ref={reloadButton}
            className="vault-reload justify-self-start"
            type="button"
            aria-describedby={uncertain ? errorId : undefined}
            disabled={busy || loading || hiddenView}
            onClick={reload}
          >
            Reload logins
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              if (hiddenView) setHiddenView(false);
              else lock();
            }}
          >
            {hiddenView ? "Show vault" : "Lock view"}
          </button>
        </div>
      </div>
      {hiddenView ? (
        <p className="muted">
          Vault entries are hidden for privacy. Select Show vault when you are ready to view or edit
          saved logins and secrets.
        </p>
      ) : (
        <>
          <p className="muted">
            Manage this assistant's encrypted WildBots vault. Passwords and secrets stay out of your
            conversation and draft; usernames, labels, and secret names are visible metadata.
          </p>
          {vault && (
            <p className="capability-note">
              <strong>Assistant: {name}.</strong> {vault.notice}
            </p>
          )}
          {loading && <p role="status">Loading WildBots vault...</p>}
          {error && (
            <FormMessage ref={errorMessage} id={errorId} tone="error">
              {error}
            </FormMessage>
          )}
          {action.notice && <FormMessage tone="notice">{action.notice}</FormMessage>}
          {(mode.kind === "addLogin" || mode.kind === "editLogin") && (
            <VaultLoginForm
              key={mode.kind === "editLogin" ? mode.login.id : "add"}
              editing={mode.kind === "editLogin" ? mode.login : undefined}
              disabled={disabled}
              busy={busy}
              isPersonal={isPersonal}
              canManageHousehold={vault?.canManageHousehold !== false}
              onError={action.setError}
              onSubmitAdd={(input) =>
                void mutate(
                  () =>
                    request("POST /bots/:id/vault/logins", { params: { id: botId }, body: input }),
                  "Login saved in WildBots.",
                )
              }
              onSubmitEdit={(itemId, body) =>
                void mutate(
                  () =>
                    request("PATCH /bots/:id/vault/logins/:itemId", {
                      params: { id: botId, itemId },
                      body,
                    }),
                  "Login updated in WildBots.",
                )
              }
              onCancel={() => closeToIdle(true)}
            />
          )}
          {addingSecret && (
            <form
              className="vault-form grid gap-4 border-t border-line pt-4 [&_label]:m-0 [&_label]:text-sm [&>p.muted]:m-0 [&>p.muted]:text-sm [&>p.muted]:leading-[1.6]"
              autoComplete="off"
              onSubmit={(event) => {
                event.preventDefault();
                const normalizedName = secretName.trim();
                if (!validSecretName(normalizedName)) {
                  action.setError(
                    "Secret names use letters, numbers, dots, dashes, and underscores, up to 128 characters.",
                  );
                  return;
                }
                const value = secretValue;
                void mutate(
                  () =>
                    request("POST /bots/:id/vault/secrets", {
                      params: { id: botId },
                      body: {
                        name: normalizedName,
                        value,
                        ...(secretScope !== "bot" ? { scope: secretScope } : {}),
                      },
                    }),
                  "Secret saved in WildBots.",
                );
              }}
            >
              <label>
                Secret name
                <input
                  ref={secretNameInput}
                  required
                  maxLength={VAULT_LIMITS.secretName}
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="off"
                  spellCheck={false}
                  aria-invalid={secretNameInvalid || undefined}
                  aria-describedby={secretNameInvalid ? secretNameErrorId : undefined}
                  value={secretName}
                  disabled={disabled}
                  onChange={(event) => setSecretName(event.target.value)}
                  placeholder="API_TOKEN"
                />
              </label>
              {secretNameInvalid && (
                <FormMessage id={secretNameErrorId} tone="error">
                  Secret names use letters, numbers, dots, dashes, and underscores, up to 128
                  characters.
                </FormMessage>
              )}
              <label>
                Secret value
                <input
                  required
                  type="password"
                  maxLength={VAULT_LIMITS.secretValue}
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="off"
                  spellCheck={false}
                  value={secretValue}
                  disabled={disabled}
                  onChange={(event) => setSecretValue(event.target.value)}
                />
              </label>
              <label>
                Scope
                <select
                  value={secretScope}
                  disabled={disabled}
                  onChange={(event) => setSecretScope(event.target.value as VaultItemScope)}
                >
                  <option value="bot">This assistant only</option>
                  {isPersonal && <option value="owner">My personal assistants</option>}
                  {vault?.canManageHousehold !== false && (
                    <option value="household">Household (all assistants)</option>
                  )}
                </select>
              </label>
              <p className="muted">
                Encrypted at rest and available to this assistant's tools by name. Saving an
                existing name replaces its value.
              </p>
              <div className="actions">
                <button
                  className="primary"
                  disabled={disabled || !validSecretName(secretName) || !secretValue}
                >
                  {busy ? "Saving..." : "Save secret"}
                </button>
                <button type="button" disabled={busy} onClick={() => closeToIdle(true)}>
                  Cancel
                </button>
              </div>
            </form>
          )}
          {vault && (
            <>
              <div>
                <h3>Saved logins</h3>
                {!vault.items.length && (
                  <p className="muted">No saved logins in the enabled sources.</p>
                )}
                {vault.items.map((item) => (
                  <article
                    className="vault-entry border-b border-line py-4 [&_h3]:m-0 [&_p]:my-[0.4rem] [&_p]:[overflow-wrap:anywhere]"
                    key={item.id}
                  >
                    <div className="vault-entry-heading flex flex-wrap items-center justify-between gap-4">
                      <h4 className="m-0 min-w-0 text-[0.9375rem] leading-normal [overflow-wrap:anywhere]">
                        {item.label}
                      </h4>
                      <small className="vault-source-tag rounded-md bg-rail px-[7px] py-[3px] text-[0.8125rem] text-message-meta">
                        WildBots vault
                        {scopeTag(item.scope) ? ` · ${scopeTag(item.scope)}` : ""}
                      </small>
                    </div>
                    <p className="vault-identifier text-sm text-ink">{item.identifier}</p>
                    <p className="vault-origin text-sm font-normal text-muted-text [overflow-wrap:anywhere]">
                      {item.origin}
                    </p>
                    {item.hasOtp && <small>Includes a saved authenticator secret.</small>}
                    {item.canRemove &&
                      (mode.kind === "removeLogin" && mode.id === item.id ? (
                        <div className="vault-remove-confirmation my-3 rounded-[10px] bg-rail p-3 [&_.actions]:mt-3 [&_.actions]:mb-0 [&>p]:m-0 [&>p]:text-sm">
                          <p id={removePromptId}>Remove {item.label} from WildBots?</p>
                          <div className="actions">
                            <button
                              aria-describedby={removePromptId}
                              type="button"
                              className="danger"
                              disabled={disabled}
                              onClick={() =>
                                void mutate(
                                  () =>
                                    request("DELETE /bots/:id/vault/logins/:itemId", {
                                      params: { id: botId, itemId: item.id },
                                      ...(item.scope && item.scope !== "bot"
                                        ? { query: { scope: item.scope } }
                                        : {}),
                                    }),
                                  "Login removed from WildBots.",
                                )
                              }
                            >
                              Remove login
                            </button>
                            <button
                              ref={keepButton}
                              type="button"
                              aria-describedby={removePromptId}
                              disabled={busy}
                              onClick={() => closeToIdle(true)}
                            >
                              Keep login
                            </button>
                          </div>
                        </div>
                      ) : (
                        <div className="actions">
                          {item.backend === "local" && (
                            <button
                              ref={(node) => {
                                if (node) editButtons.current.set(item.id, node);
                                else editButtons.current.delete(item.id);
                              }}
                              type="button"
                              disabled={disabled}
                              onClick={() =>
                                openMode(
                                  { kind: "editLogin", login: item },
                                  () => editButtons.current.get(item.id) ?? null,
                                )
                              }
                            >
                              Edit
                            </button>
                          )}
                          <button
                            ref={(node) => {
                              if (node) removeButtons.current.set(item.id, node);
                              else removeButtons.current.delete(item.id);
                            }}
                            type="button"
                            disabled={disabled}
                            onClick={() =>
                              openMode(
                                { kind: "removeLogin", id: item.id },
                                () => removeButtons.current.get(item.id) ?? null,
                              )
                            }
                          >
                            Remove...
                          </button>
                        </div>
                      ))}
                  </article>
                ))}
              </div>
              <div>
                <h3>Saved secrets</h3>
                {!secrets.length && (
                  <p className="muted">No saved API keys or custom secrets for this assistant.</p>
                )}
                {secrets.map((secret) => {
                  const key = secretKey(secret);
                  return (
                    <article
                      className="vault-entry border-b border-line py-4 [&_h3]:m-0 [&_p]:my-[0.4rem] [&_p]:[overflow-wrap:anywhere]"
                      key={key}
                    >
                      <div className="vault-entry-heading flex flex-wrap items-center justify-between gap-4">
                        <h4 className="m-0 min-w-0 text-[0.9375rem] leading-normal [overflow-wrap:anywhere]">
                          <code>{secret.name}</code>
                        </h4>
                        <small className="vault-source-tag rounded-md bg-rail px-[7px] py-[3px] text-[0.8125rem] text-message-meta">
                          {secret.backend === "headnet" ? "Headnet vault" : "WildBots vault"}
                          {scopeTag(secret.scope) ? ` · ${scopeTag(secret.scope)}` : ""}
                        </small>
                      </div>
                      {secret.canRemove &&
                        (mode.kind === "removeSecret" && mode.key === key ? (
                          <div className="vault-remove-confirmation my-3 rounded-[10px] bg-rail p-3 [&_.actions]:mt-3 [&_.actions]:mb-0 [&>p]:m-0 [&>p]:text-sm">
                            <p id={removeSecretPromptId}>
                              Remove secret {secret.name} from WildBots?
                            </p>
                            <div className="actions">
                              <button
                                aria-describedby={removeSecretPromptId}
                                type="button"
                                className="danger"
                                disabled={disabled}
                                onClick={() => {
                                  const query: { scope: VaultItemScope; id?: string } = {
                                    scope: secret.scope ?? "bot",
                                    ...(secret.id ? { id: secret.id } : {}),
                                  };
                                  void mutate(
                                    () =>
                                      request("DELETE /bots/:id/vault/secrets/:name", {
                                        params: { id: botId, name: secret.name },
                                        query,
                                      }),
                                    "Secret removed from WildBots.",
                                  );
                                }}
                              >
                                Remove secret
                              </button>
                              <button
                                ref={keepButton}
                                type="button"
                                aria-describedby={removeSecretPromptId}
                                disabled={busy}
                                onClick={() => closeToIdle(true)}
                              >
                                Keep secret
                              </button>
                            </div>
                          </div>
                        ) : (
                          <button
                            ref={(node) => {
                              const buttonKey = `secret:${key}`;
                              if (node) removeButtons.current.set(buttonKey, node);
                              else removeButtons.current.delete(buttonKey);
                            }}
                            type="button"
                            disabled={disabled}
                            onClick={() =>
                              openMode(
                                { kind: "removeSecret", key },
                                () => removeButtons.current.get(`secret:${key}`) ?? null,
                              )
                            }
                          >
                            Remove...
                          </button>
                        ))}
                    </article>
                  );
                })}
              </div>
              <div>
                <h3>Vault sources</h3>
                {vault.sources
                  .filter((source) => source.name === "local" || source.name === "headnet")
                  .map((source) => (
                    <div
                      className="vault-source grid grid-cols-[minmax(0,1fr)] gap-3 border-b border-line py-4 [&_p]:m-0"
                      key={source.name}
                    >
                      <div className="vault-source-summary flex items-center justify-between gap-4 phone:flex-col phone:items-start">
                        <div>
                          <strong>{source.displayName}</strong>
                          <p className="muted">
                            {source.detail
                              ? source.detail
                              : source.name === "headnet"
                                ? "Read-only remote vault"
                                : "Available to this assistant"}
                          </p>
                        </div>
                      </div>
                    </div>
                  ))}
              </div>
            </>
          )}
        </>
      )}
    </section>
  );
}
