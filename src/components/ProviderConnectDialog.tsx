import { useEffect, useId, useInsertionEffect, useRef, useState, type SubmitEvent } from "react";
import { ApiError, request } from "../client-api";
import { routeUrl } from "../shared/api";
import {
  MAX_ACCOUNT_LABEL,
  PROVIDER_METHOD_DEFAULTS,
  supportsIsolatedCliLogin,
  type CredentialSource,
  type NativeHarnessKind,
} from "../shared/harness";
import type {
  ProviderAccount,
  ProviderAccountScope,
  ProviderAccountsOverview,
  ProviderLoginFlow,
  ProviderMethodInfo,
} from "../shared/provider-accounts";
import { harnessLabel } from "../app/harness";
import { useResource } from "../app/use-resource";
import { Dialog } from "./ui/dialog";
import { Button } from "./ui/button";
import { CloseButton } from "./ui/close-button";
import { Input } from "./ui/input";
import { NativeSelect } from "./ui/native-select";
import { FormMessage } from "./ui/form-message";
import { Icon } from "./Icon";
import { ProviderIcon } from "./ProviderIcon";
import { safeExternalUrl } from "../lib/external-url";

type MethodOption =
  | { kind: "host_cli"; source: "cli_login"; useHostHome: true; title: string; detail: string }
  | { kind: "fresh_cli"; source: "cli_login"; useHostHome: false; title: string; detail: string }
  | {
      kind: "own_account" | "shared_account";
      source: "cli_login";
      forShared: boolean;
      title: string;
      detail: string;
    }
  | { kind: "stored_key"; source: "stored_key"; title: string; detail: string }
  | { kind: "host_env"; source: "host_env"; title: string; detail: string };

function defaultLabelFor(harness: NativeHarnessKind, option: MethodOption): string {
  const base = harnessLabel(harness);
  if (option.kind === "stored_key") return `${base} API key`;
  if (option.kind === "host_env") return `${base} (host env)`;
  if (harness === "codex") return "Codex (ChatGPT)";
  if (harness === "claude-code") return "Claude Code";
  return base;
}

function keyLabel(harness: NativeHarnessKind) {
  if (harness === "codex") return "OpenAI API key";
  if (harness === "claude-code") return "Anthropic API key";
  if (harness === "opencode" || harness === "pi") return "OpenRouter API key";
  return "API key";
}

type AssistantScope = "shared_fallback" | "shared" | "personal";

function buildMethodOptions(
  method: ProviderMethodInfo | undefined,
  harness: NativeHarnessKind,
  canManageHousehold: boolean,
  signInAccounts: ProviderAccountsOverview["signInAccounts"],
  forAssistant?: AssistantScope,
): MethodOption[] {
  const sources = method?.sources ?? defaultSourcesFor(harness);
  const options: MethodOption[] = [];
  if (sources.includes("cli_login") && signInAccounts) {
    // Assistants run as their own accounts, so the sign-in is made in one of those.
    for (const forShared of [false, true]) {
      if (!method?.accountSignIn || !signInAccounts[forShared ? "shared" : "mine"]) continue;
      options.push({
        kind: forShared ? "shared_account" : "own_account",
        source: "cli_login",
        forShared,
        title: forShared ? "Sign in for shared assistants" : "Sign in for my assistants",
        detail: forShared
          ? "Uses your subscription for the assistants everyone can see."
          : "Uses your subscription for your own assistants.",
      });
    }
  } else if (sources.includes("cli_login")) {
    if (canManageHousehold && method?.hostLoginDetected) {
      options.push({
        kind: "host_cli",
        source: "cli_login",
        useHostHome: true,
        title: `Use existing ${harnessLabel(harness)} sign-in`,
        detail: method.hostLoginLabel
          ? `Already signed in on this host (${method.hostLoginLabel}). Connect in one click.`
          : `Already signed in on this host. Connect in one click.`,
      });
    }
    if (supportsIsolatedCliLogin(harness)) {
      options.push({
        kind: "fresh_cli",
        source: "cli_login",
        useHostHome: false,
        title:
          harness === "codex"
            ? "Sign in with ChatGPT (device code)"
            : harness === "claude-code"
              ? "Sign in with Claude subscription"
              : `Sign in with ${harnessLabel(harness)} CLI`,
        detail:
          harness === "codex"
            ? "Generates a one-time device code to authorize your ChatGPT plan in an isolated auth folder."
            : harness === "claude-code"
              ? "Runs `claude auth login` on this host in an isolated config folder for your Claude plan."
              : "Uses a dedicated CLI sign-in folder on this host.",
      });
    }
  }
  if (sources.includes("stored_key")) {
    options.push({
      kind: "stored_key",
      source: "stored_key",
      title: keyLabel(harness),
      detail:
        "Stored encrypted in WildBots and validated before saving. Never shown again after saving.",
    });
  }
  if (sources.includes("host_env") && canManageHousehold) {
    options.push({
      kind: "host_env",
      source: "host_env",
      title: "Host environment variable",
      detail: `Read ${method?.defaultEnvVar ?? "an API key"} from the server environment (administrators only).`,
    });
  }
  if (!forAssistant) return options;
  const shared = forAssistant !== "personal";
  return options.filter((option) => {
    if ("forShared" in option) return option.forShared === shared;
    if (option.source === "cli_login") return forAssistant !== "shared_fallback";
    return !shared || canManageHousehold;
  });
}

function defaultSourcesFor(harness: NativeHarnessKind): readonly CredentialSource[] {
  return PROVIDER_METHOD_DEFAULTS[harness].sources;
}

export function providerFlowStorageKey(userId: string | undefined, target: string): string {
  return `wildbots:provider-flow:${userId ? `${userId}:` : ""}${target}`;
}

function flowTitle(flow: ProviderLoginFlow) {
  if (flow.status === "approved") return "Connected";
  if (flow.status !== "pending") return "Sign-in did not complete";
  if (flow.kind === "device_code")
    return flow.userCode ? "Enter this code to sign in" : "Continue in your browser";
  if (flow.kind === "paste_code") return "Sign in, then paste the code";
  return "Run this command on your WildBots host";
}

function readStoredFlow(key: string): ProviderLoginFlow | undefined {
  try {
    const saved = sessionStorage.getItem(key);
    if (!saved) return undefined;
    const parsed = JSON.parse(saved) as ProviderLoginFlow;
    return parsed?.flowId && parsed?.status === "pending" ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function initialProvider(overview: ProviderAccountsOverview): NativeHarnessKind {
  return (
    overview.methods.find(
      (method) => method.harness === "codex" || method.harness === "claude-code",
    )?.harness ??
    overview.methods[0]?.harness ??
    "codex"
  );
}

function connectable(overview: ProviderAccountsOverview, forAssistant?: AssistantScope) {
  if (!forAssistant) return overview.methods;
  return overview.methods.filter(
    (method) =>
      method.cliAvailable &&
      buildMethodOptions(
        method,
        method.harness,
        overview.canManageHousehold,
        overview.signInAccounts,
        forAssistant,
      ).length,
  );
}

function flowKey(
  userId: string | undefined,
  account: ProviderAccount | undefined,
  harness: NativeHarnessKind,
  forAssistant?: AssistantScope,
) {
  const target = forAssistant ? `${harness}:${forAssistant}` : harness;
  return providerFlowStorageKey(userId, account?.id ?? target);
}

function persistFlow(next: ProviderLoginFlow | undefined, key: string) {
  try {
    if (next?.status === "pending") sessionStorage.setItem(key, JSON.stringify(next));
    else sessionStorage.removeItem(key);
  } catch {
    /* Ignore sessionStorage unavailability in restricted browsing contexts. */
  }
}

function restoredAccount(
  flow: ProviderLoginFlow,
  harness: NativeHarnessKind,
  label: string,
  method: ProviderMethodInfo | undefined,
  forAssistant?: AssistantScope,
): ProviderAccount {
  const shared =
    forAssistant === "shared_fallback" || (forAssistant === "shared" && !!method?.accountSignIn);
  return {
    id: flow.accountId,
    label: label.trim() || harnessLabel(harness),
    vendor: method?.vendor ?? PROVIDER_METHOD_DEFAULTS[harness].vendor,
    harnesses: [harness],
    source: "cli_login",
    scope: shared ? "household" : "personal",
    mine: !shared,
    state: "connected",
    usedBy: 0,
    canManage: true,
  };
}

export function ProviderConnectDialog({
  userId,
  harness: initialHarness,
  forAssistant,
  existingAccount,
  onClose,
  onConnected,
}: {
  /** Signed-in user ID used to scope persisted login flows in sessionStorage. */
  userId?: string | undefined;
  /** Pre-selected harness to connect (e.g. "codex" or "claude-code"). */
  harness?: NativeHarnessKind | undefined;
  forAssistant?: AssistantScope;
  /** When re-authenticating an existing signed-out `cli_login` account. */
  existingAccount?: ProviderAccount | undefined;
  onClose: () => void;
  onConnected: (account: ProviderAccount) => void;
}) {
  const titleId = useId();
  const codeFieldId = useId();
  const envVarId = useId();
  const labelId = useId();
  const scopeId = useId();
  const [overview, setOverview] = useState<ProviderAccountsOverview>();
  const [loading, setLoading] = useState(true);
  const [harness, setHarness] = useState<NativeHarnessKind>(
    initialHarness ?? existingAccount?.harnesses[0] ?? "codex",
  );
  const [methodKey, setMethodKey] = useState<MethodOption["kind"]>();
  const [scope, setScope] = useState<ProviderAccountScope>("personal");
  const [label, setLabel] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [code, setCode] = useState("");
  const [sentFlowId, setSentFlowId] = useState("");
  const [envVar, setEnvVar] = useState("");
  const flowStorageKey = flowKey(userId, existingAccount, harness, forAssistant);
  const [flow, setFlow] = useState<ProviderLoginFlow | undefined>(() =>
    readStoredFlow(flowStorageKey),
  );
  const [busy, setBusy] = useState(() => Boolean(existingAccount && !flow));
  const [error, setError] = useState("");
  const [copyStatus, setCopyStatus] = useState("");
  const [retrySignIn, setRetrySignIn] = useState(0);
  const [holdAutoSignIn, setHoldAutoSignIn] = useState(false);
  const [pendingAccount, setPendingAccount] = useState<ProviderAccount | undefined>(
    existingAccount,
  );
  const cancellingRef = useRef(false);
  const saveFlow = (next: ProviderLoginFlow | undefined, key = flowStorageKey) =>
    persistFlow(next, key);
  const onConnectedRef = useRef(onConnected);
  useInsertionEffect(() => {
    onConnectedRef.current = onConnected;
  });

  const switchHarness = (nextHarness: NativeHarnessKind) => {
    setHarness(nextHarness);
    setHoldAutoSignIn(false);
    setFlow(readStoredFlow(flowKey(userId, existingAccount, nextHarness, forAssistant)));
    setPendingAccount(existingAccount);
  };

  const loadKey = `${initialHarness ?? ""}|${existingAccount?.id ?? ""}|${userId ?? ""}`;
  const [prevLoadKey, setPrevLoadKey] = useState(loadKey);
  if (loadKey !== prevLoadKey) {
    setPrevLoadKey(loadKey);
    setLoading(true);
    setError("");
    setHoldAutoSignIn(false);
  }

  useEffect(() => {
    const controller = new AbortController();
    void request("GET /provider-accounts", { signal: controller.signal })
      .then((result) => {
        if (controller.signal.aborted) return;
        setOverview(result);
        const targetHarness =
          initialHarness ??
          existingAccount?.harnesses[0] ??
          initialProvider({ ...result, methods: connectable(result, forAssistant) });
        setHarness(targetHarness);
        setFlow(readStoredFlow(flowKey(userId, existingAccount, targetHarness, forAssistant)));
        setPendingAccount(existingAccount);
      })
      .catch((cause: Error) => {
        if (!controller.signal.aborted) setError(cause.message);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [initialHarness, existingAccount, userId, forAssistant]);

  const method = overview?.methods.find((item) => item.harness === harness);
  const canManageHousehold = overview?.canManageHousehold ?? false;
  const options =
    forAssistant && !method?.cliAvailable
      ? []
      : buildMethodOptions(
          method,
          harness,
          canManageHousehold,
          overview?.signInAccounts,
          forAssistant,
        );
  const noSubscriptionAccount = Boolean(
    overview?.signInAccounts &&
    method?.sources.includes("cli_login") &&
    !options.some((item) => item.source === "cli_login"),
  );
  const selectedOption = options.find((item) => item.kind === methodKey) ?? options[0];

  const defaultsKey = `${loading}|${harness}|${method?.hostLoginDetected ?? ""}|${method?.defaultEnvVar ?? ""}`;
  const [prevDefaultsKey, setPrevDefaultsKey] = useState("");
  if (defaultsKey !== prevDefaultsKey) {
    setPrevDefaultsKey(defaultsKey);
    if (!loading && selectedOption) {
      if (!methodKey || !options.some((item) => item.kind === methodKey)) {
        setMethodKey(selectedOption.kind);
        setLabel(defaultLabelFor(harness, selectedOption));
      }
      if (selectedOption.kind === "host_env" && !envVar.trim() && method?.defaultEnvVar) {
        setEnvVar(method.defaultEnvVar);
      }
    }
  }

  // If re-signing into an existing cli_login account, start its sign-in flow immediately.
  const autoSignInKey =
    existingAccount && !flow && !holdAutoSignIn ? `${existingAccount.id}|${retrySignIn}` : "";
  const [prevAutoSignInKey, setPrevAutoSignInKey] = useState(autoSignInKey);
  if (autoSignInKey !== prevAutoSignInKey) {
    setPrevAutoSignInKey(autoSignInKey);
    if (autoSignInKey) {
      setBusy(true);
      setError("");
    }
  }

  useEffect(() => {
    if (!existingAccount || flow || holdAutoSignIn) return;
    const controller = new AbortController();
    void request("POST /provider-accounts/:id/sign-in", {
      params: { id: existingAccount.id },
      signal: controller.signal,
    })
      .then((next) => {
        if (controller.signal.aborted) return;
        setPendingAccount(existingAccount);
        if (next.status === "approved" || next.kind === "connected") {
          saveFlow(undefined);
          onConnectedRef.current({ ...existingAccount, state: "connected" });
        } else {
          saveFlow(next);
          setFlow(next);
        }
      })
      .catch((cause: Error) => {
        if (!controller.signal.aborted) setError(cause.message);
      })
      .finally(() => {
        if (!controller.signal.aborted) setBusy(false);
      });
    return () => controller.abort();
  }, [existingAccount, flow, holdAutoSignIn, retrySignIn]);

  // Poll pending login flow until settled.
  const pendingFlowId = flow?.status === "pending" ? flow.flowId : undefined;
  const flowPoll = useResource<ProviderLoginFlow>(
    pendingFlowId
      ? routeUrl("GET /provider-accounts/flows/:flowId", { flowId: pendingFlowId })
      : null,
    {
      load: async (_, signal) => {
        try {
          return await request("GET /provider-accounts/flows/:flowId", {
            params: { flowId: pendingFlowId! },
            signal,
          });
        } catch (cause) {
          if (!signal.aborted && cause instanceof ApiError && cause.status === 404) {
            saveFlow(undefined);
            setHoldAutoSignIn(true);
            setFlow(undefined);
            setError("This sign-in expired. Start again.");
          }
          throw cause;
        }
      },
      pollMs: 2500,
      onData: (next) => {
        if (!next || typeof next.status !== "string") return;
        setFlow((prev) => {
          const merged = prev && prev.flowId === next.flowId ? { ...prev, ...next } : next;
          saveFlow(merged.status === "pending" ? merged : undefined);
          return merged;
        });
        if (next.status === "approved") {
          saveFlow(undefined);
          const resolved = pendingAccount
            ? { ...pendingAccount, state: "connected" as const }
            : restoredAccount(next, harness, label, method, forAssistant);
          onConnectedRef.current(resolved);
        }
      },
    },
  );

  const copyText = async (value: string, successLabel: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopyStatus(successLabel);
    } catch {
      setCopyStatus("Select and copy the text manually.");
    }
  };

  const effectiveScope: ProviderAccountScope =
    selectedOption?.source === "cli_login" || !canManageHousehold
      ? "personal"
      : forAssistant
        ? forAssistant === "personal"
          ? "personal"
          : "household"
        : scope;
  const submit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    event.stopPropagation();
    if (!selectedOption || busy) return;
    setBusy(true);
    setError("");
    setCopyStatus("");
    try {
      const result = await request("POST /provider-accounts", {
        body: {
          harness,
          source: selectedOption.source,
          scope: effectiveScope,
          label: label.trim() || defaultLabelFor(harness, selectedOption),
          ...("useHostHome" in selectedOption ? { useHostHome: selectedOption.useHostHome } : {}),
          ...("forShared" in selectedOption ? { forShared: selectedOption.forShared } : {}),
          ...(selectedOption.source === "stored_key" ? { apiKey: apiKey.trim() } : {}),
          ...(selectedOption.source === "host_env" ? { envVar: envVar.trim() } : {}),
        },
      });
      setApiKey("");
      setPendingAccount(result.account);
      if (result.flow && result.flow.status === "pending") {
        saveFlow(result.flow);
        setFlow(result.flow);
      } else if (result.account.state === "connected") {
        saveFlow(undefined);
        onConnectedRef.current(result.account);
      } else {
        setError(
          result.account.detail ||
            "Account was saved, but sign-in could not start. Check your CLI setup or try again.",
        );
      }
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const sendCode = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    event.stopPropagation();
    if (!flow || busy || !code.trim()) return;
    setBusy(true);
    setError("");
    try {
      const next = await request("POST /provider-accounts/flows/:flowId/code", {
        params: { flowId: flow.flowId },
        body: { code: code.trim() },
      });
      setCode("");
      setSentFlowId(flow.flowId);
      saveFlow(next);
      setFlow(next);
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const checkPending = async () => {
    const accountId = flow?.accountId ?? pendingAccount?.id;
    if (!accountId || busy) return;
    setBusy(true);
    setError("");
    try {
      const checked = await request("POST /provider-accounts/:id/check", {
        params: { id: accountId },
      });
      setPendingAccount(checked);
      if (checked.state === "connected") {
        saveFlow(undefined);
        setFlow(undefined);
        onConnectedRef.current(checked);
      } else {
        setError(
          checked.detail || "Not signed in yet. Finish signing in on the host, then check again.",
        );
      }
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const cancelFlow = async () => {
    if (cancellingRef.current) return;
    if (!flow) return onClose();
    cancellingRef.current = true;
    setBusy(true);
    try {
      await request("DELETE /provider-accounts/flows/:flowId", {
        params: { flowId: flow.flowId },
      });
    } catch {
      /* Close even if already settled. */
    } finally {
      cancellingRef.current = false;
      setBusy(false);
      saveFlow(undefined);
      setFlow(undefined);
      onClose();
    }
  };

  const linkUrl = safeExternalUrl(flow?.url);
  const selectableHarnesses = overview ? connectable(overview, forAssistant) : [];
  const visibleError = error || flowPoll.error;

  return (
    <Dialog
      className="provider-connect-dialog max-h-[min(680px,88dvh)] w-[min(480px,calc(100vw-24px))] overflow-hidden rounded-2xl border border-line bg-raised p-0 text-ink"
      aria-labelledby={titleId}
      onClose={(event) => {
        event.stopPropagation();
        onClose();
      }}
      onCancel={(event) => {
        event.stopPropagation();
        if (busy) event.preventDefault();
      }}
    >
      <header className="flex items-center gap-3 border-b border-line px-4 py-3.5">
        <CloseButton
          label="Close provider connection"
          className="bg-surface"
          disabled={busy}
          onClick={onClose}
        />
        <div className="provider-connect-heading flex min-w-0 items-center gap-2.5">
          <ProviderIcon harness={harness} size={20} />
          <h2 id={titleId} className="m-0 text-[1.0625rem]">
            {existingAccount
              ? `Sign in to ${existingAccount.label}`
              : `Connect ${harnessLabel(harness)}`}
          </h2>
        </div>
      </header>
      <div className="provider-connect-body flex max-h-[calc(min(680px,88dvh)-68px)] flex-col gap-3.5 overflow-y-auto p-4 [&_p]:m-0 [&_p]:text-[0.9375rem] [&_p]:leading-normal">
        {loading && !overview && (
          <p className="muted" role="status">
            Checking available sign-in methods…
          </p>
        )}
        {visibleError && <FormMessage tone="error">{visibleError}</FormMessage>}
        {method && !method.cliAvailable && (
          <FormMessage tone="notice">
            {method.cliReason || `${method.displayName} CLI is not available on this host yet.`}
          </FormMessage>
        )}
        {flow ? (
          <section
            className="provider-flow-box grid gap-3 rounded-xl border border-line bg-surface p-3.5"
            aria-label="Provider sign-in"
            role="status"
          >
            <strong>{flowTitle(flow)}</strong>
            <p>{flow.message}</p>
            {flow.userCode && (
              <div className="provider-device-code flex items-center justify-between gap-2.5 rounded-[10px] border border-line bg-raised px-3.5 py-3 [&_button]:inline-flex [&_button]:items-center [&_button]:justify-center [&_button]:gap-1.5 [&_button]:whitespace-nowrap">
                <code className="break-all text-[1.375rem] font-bold tracking-[0.14em]">
                  {flow.userCode}
                </code>
                <Button type="button" onClick={() => void copyText(flow.userCode!, "Code copied.")}>
                  <Icon name="copy" size={16} /> Copy code
                </Button>
              </div>
            )}
            {flow.command && (
              <div className="provider-command-box flex items-center justify-between gap-2.5 rounded-[10px] border border-line bg-raised px-3 py-2.5 [&_button]:inline-flex [&_button]:items-center [&_button]:justify-center [&_button]:gap-1.5 [&_button]:whitespace-nowrap">
                <code className="select-all text-[0.8125rem] [overflow-wrap:anywhere]">
                  {flow.command}
                </code>
                <Button
                  type="button"
                  onClick={() => void copyText(flow.command!, "Command copied.")}
                >
                  <Icon name="copy" size={16} /> Copy
                </Button>
              </div>
            )}
            {copyStatus && <p className="muted">{copyStatus}</p>}
            {flow.status === "pending" && linkUrl && (
              <a
                className="provider-flow-link inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-[10px] bg-brand px-4 font-semibold text-surface no-underline"
                href={linkUrl}
                target="_blank"
                rel="noopener noreferrer"
              >
                Open sign-in page <Icon name="external" size={16} />
              </a>
            )}
            {flow.kind === "paste_code" && flow.status === "pending" && (
              <form className="grid gap-2" onSubmit={(event) => void sendCode(event)}>
                <label htmlFor={codeFieldId} className="grid gap-1.5 text-sm font-semibold">
                  Code from the sign-in page
                  <Input
                    id={codeFieldId}
                    type="text"
                    required
                    autoComplete="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    value={code}
                    disabled={busy || sentFlowId === flow.flowId}
                    onChange={(event) => setCode(event.target.value)}
                  />
                </label>
                <Button
                  type="submit"
                  className="primary"
                  disabled={busy || sentFlowId === flow.flowId || !code.trim()}
                >
                  {sentFlowId === flow.flowId ? "Checking the code…" : "Send code"}
                </Button>
              </form>
            )}
            {harness === "codex" && flow.kind === "device_code" && flow.status === "pending" && (
              <p className="muted">
                If OpenAI asks you to enable device code sign-in, turn it on under ChatGPT Settings
                → Security. Waiting automatically…
              </p>
            )}
            <div className="provider-connect-actions flex flex-wrap justify-end gap-2 pt-1">
              {flow.status === "pending" && (
                <Button type="button" disabled={busy} onClick={() => void checkPending()}>
                  {busy ? "Refreshing…" : "Refresh"}
                </Button>
              )}
              {flow.status === "pending" && (
                <Button type="button" disabled={busy} onClick={onClose}>
                  Keep waiting in background
                </Button>
              )}
              <Button type="button" disabled={busy} onClick={() => void cancelFlow()}>
                {flow.status === "pending" ? "Cancel sign-in" : "Close"}
              </Button>
            </div>
          </section>
        ) : existingAccount ? (
          <div className="provider-connect-actions flex flex-wrap justify-end gap-2 pt-1">
            {(error || holdAutoSignIn) && (
              <Button
                type="button"
                className="primary"
                disabled={busy}
                onClick={() => {
                  setHoldAutoSignIn(false);
                  setRetrySignIn((n) => n + 1);
                }}
              >
                {busy ? "Retrying…" : holdAutoSignIn ? "Start again" : "Try again"}
              </Button>
            )}
            <Button type="button" disabled={busy} onClick={onClose}>
              Close
            </Button>
          </div>
        ) : (
          <form
            className="provider-connect-form grid gap-3 [&_label]:grid [&_label]:gap-1.5 [&_label]:text-sm [&_label]:font-semibold"
            onSubmit={(event) => void submit(event)}
          >
            {!initialHarness && selectableHarnesses.length > 1 && (
              <label>
                Provider
                <NativeSelect
                  value={harness}
                  disabled={busy}
                  onChange={(event) => {
                    const next = event.target.value as NativeHarnessKind;
                    switchHarness(next);
                    setScope("personal");
                    setLabel("");
                    setApiKey("");
                    setEnvVar("");
                    setMethodKey(undefined);
                    setError("");
                  }}
                >
                  {selectableHarnesses.map((item) => (
                    <option key={item.harness} value={item.harness}>
                      {item.displayName}
                      {item.cliAvailable ? "" : " (CLI unavailable)"}
                    </option>
                  ))}
                </NativeSelect>
              </label>
            )}
            {!loading && !options.length && (
              <FormMessage tone="notice">
                No connection method is available here. Ask a household admin to add a compatible
                account.
              </FormMessage>
            )}
            {noSubscriptionAccount && options.length > 0 && (
              <FormMessage tone="notice">
                A subscription sign-in is not available for your assistants here yet. Ask whoever
                runs the server, or use an API key.
              </FormMessage>
            )}
            <div
              className="provider-method-list grid gap-2"
              role="group"
              aria-label="Connection method"
            >
              {options.map((option) => {
                const chosen = selectedOption?.kind === option.kind;
                return (
                  <button
                    key={option.kind}
                    type="button"
                    className="provider-method-card flex min-h-[54px] w-full cursor-pointer items-start gap-3 rounded-xl border border-line bg-surface px-3.5 py-3 text-left text-ink hover:enabled:border-brand hover:enabled:bg-accent-soft aria-pressed:border-brand aria-pressed:bg-accent-soft"
                    aria-pressed={chosen}
                    disabled={busy}
                    onClick={() => {
                      if (chosen) return;
                      setScope("personal");
                      setApiKey("");
                      setEnvVar("");
                      setMethodKey(option.kind);
                      setLabel(defaultLabelFor(harness, option));
                      if (option.kind === "host_env" && method?.defaultEnvVar) {
                        setEnvVar(method.defaultEnvVar);
                      }
                      setError("");
                    }}
                  >
                    <span className="provider-method-copy grid min-w-0 flex-1 gap-[3px]">
                      <strong className="text-[0.9375rem]">{option.title}</strong>
                      <small className="text-[0.8125rem] leading-[1.4] text-muted-text">
                        {option.detail}
                      </small>
                    </span>
                    {chosen && <Icon name="check" size={18} />}
                  </button>
                );
              })}
            </div>
            {selectedOption?.source === "stored_key" && (
              <label>
                {keyLabel(harness)}
                <Input
                  type="password"
                  required
                  autoComplete="off"
                  placeholder={
                    harness === "claude-code"
                      ? "sk-ant-…"
                      : harness === "codex"
                        ? "sk-…"
                        : "Paste key"
                  }
                  value={apiKey}
                  disabled={busy}
                  onChange={(event) => setApiKey(event.target.value)}
                />
              </label>
            )}
            {selectedOption?.source === "host_env" && (
              <label htmlFor={envVarId}>
                Environment variable name
                <Input
                  id={envVarId}
                  type="text"
                  required
                  autoComplete="off"
                  placeholder={method?.defaultEnvVar ?? PROVIDER_METHOD_DEFAULTS[harness].envVar}
                  value={envVar}
                  disabled={busy}
                  onChange={(event) => setEnvVar(event.target.value)}
                />
              </label>
            )}
            <label htmlFor={labelId}>
              Account label
              <Input
                id={labelId}
                type="text"
                maxLength={MAX_ACCOUNT_LABEL}
                value={label}
                disabled={busy}
                onChange={(event) => setLabel(event.target.value)}
              />
            </label>
            {canManageHousehold && !forAssistant && selectedOption?.source !== "cli_login" && (
              <label htmlFor={scopeId}>
                Who can use this account
                <NativeSelect
                  id={scopeId}
                  value={scope}
                  disabled={busy}
                  onChange={(event) => setScope(event.target.value as ProviderAccountScope)}
                >
                  <option value="personal">Personal (your assistants)</option>
                  <option value="household">Shared household (all assistants)</option>
                </NativeSelect>
              </label>
            )}
            {selectedOption && (
              <p role="status" className="m-0 text-sm">
                {"forShared" in selectedOption
                  ? selectedOption.forShared
                    ? "Owned by you. Shared assistants can use this sign-in."
                    : "Owned by you. Your own assistants can use this sign-in."
                  : selectedOption.source === "cli_login"
                    ? "Owned by you. Your personal assistants and household assistants can use this sign-in."
                    : effectiveScope === "household"
                      ? "Owned by the household. Available to all assistants."
                      : "Owned by you. Available to your personal assistants."}
              </p>
            )}
            <div className="provider-connect-actions flex flex-wrap justify-end gap-2 pt-1">
              <Button type="button" disabled={busy} onClick={onClose}>
                Cancel
              </Button>
              <Button type="submit" className="primary" disabled={busy || !selectedOption}>
                {busy
                  ? "Connecting…"
                  : selectedOption?.kind === "fresh_cli" ||
                      (selectedOption && "forShared" in selectedOption)
                    ? "Start sign-in"
                    : selectedOption?.kind === "host_cli"
                      ? "Connect host sign-in"
                      : "Connect"}
              </Button>
            </div>
          </form>
        )}
      </div>
    </Dialog>
  );
}
