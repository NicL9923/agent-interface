import { useEffect, useId, useMemo, useRef, useState } from "react";
import { request } from "../client-api";
import { getCachedModelCatalog, modelCatalogKey, setCachedModelCatalog } from "../app/model-cache";
import type { NativeHarnessKind } from "../shared/harness";
import { formatModelSlugName } from "../shared/model-name";
import type { ModelCatalog, ModelChoice, ModelProvider } from "../shared/types";
import { harnessLabel } from "../app/harness";
import { Icon } from "./Icon";
import { ProviderIcon } from "./ProviderIcon";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import "./model-selector.css";
import { FormMessage } from "./ui/form-message";

const identity = (choice: ModelChoice) =>
  JSON.stringify([choice.harness || "", choice.provider, choice.model]);
const legacyIdentity = (choice: ModelChoice) => JSON.stringify([choice.provider, choice.model]);
const matchesProvider = (provider: ModelProvider, id: string) =>
  provider.id === id || provider.aliases?.includes(id);
const providerKey = (provider: ModelProvider) => `${provider.harness || ""}:${provider.id}`;

function providerMatchesChoice(
  provider: ModelProvider,
  choice: ModelChoice,
  fallbackHarness?: string,
): boolean {
  if (!matchesProvider(provider, choice.provider)) return false;
  const targetHarness = choice.harness || fallbackHarness;
  if (!provider.harness || !targetHarness) return true;
  return provider.harness === targetHarness;
}

function connectionBadge(provider: ModelProvider): {
  label: string;
  state: "connected" | "needs_account" | "signed_out" | "unavailable";
  connectable: boolean;
} {
  const state = provider.connection?.state ?? (provider.authenticated ? "connected" : "signed_out");
  switch (state) {
    case "connected":
      return { label: "Connected", state, connectable: false };
    case "needs_account":
      return { label: "Not connected", state, connectable: true };
    case "signed_out":
      return { label: "Signed out", state, connectable: true };
    case "unavailable":
      return { label: "Unavailable", state, connectable: false };
  }
}

export function ModelSelector({
  value,
  profile,
  scope,
  harness,
  currentHarness,
  crossHarnessDisabled = false,
  credentialId,
  shared,
  refreshToken = 0,
  favorites: initialFavorites,
  disabled,
  inline,
  onChange,
  onFavoritesSaved,
  onCatalog,
  onConnectProvider,
}: {
  value: ModelChoice;
  /** Renders only the searchable list, for the chat header's model popover. */
  inline?: boolean;
  profile?: string;
  /** Pass "all" to load models across every registered harness. */
  scope?: "bot" | "all";
  /** Filter or load models for a specific harness (e.g. while editing harness in Bot Settings). */
  harness?: string;
  /** The assistant's currently saved harness, to badge cross-harness switches. */
  currentHarness?: string;
  /** Disables switching to a different harness (e.g. while a turn is running). */
  crossHarnessDisabled?: boolean;
  /** Preview models for a specific model account. */
  credentialId?: string;
  /** Whether the assistant being created or edited is shared with the household. */
  shared?: boolean;
  /** Increment to force a cache-bypassing refresh after connecting a provider. */
  refreshToken?: number;
  favorites: ModelChoice[];
  disabled: boolean;
  onChange: (choice: ModelChoice) => void;
  onFavoritesSaved: () => void;
  onCatalog?: (catalog: ModelCatalog) => void;
  onConnectProvider?: (harness: NativeHarnessKind, provider: ModelProvider) => void;
}) {
  const labelId = useId();
  const listRef = useRef<HTMLDivElement>(null);
  const queryParams = useMemo(
    () => ({
      botId: profile || undefined,
      ...(scope ? { scope } : {}),
      ...(harness ? { harness } : {}),
      ...(credentialId ? { credentialId } : {}),
      ...(shared !== undefined ? { shared: (shared ? "1" : "0") as "1" | "0" } : {}),
    }),
    [profile, scope, harness, credentialId, shared],
  );
  const cacheKey = modelCatalogKey(queryParams);
  const [catalog, setCatalog] = useState<ModelCatalog | undefined>(() =>
    getCachedModelCatalog(cacheKey),
  );
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const [manualRefresh, setManualRefresh] = useState(0);
  const lastRefreshPairRef = useRef(`${refreshToken}:0`);
  const [loading, setLoading] = useState(() => !getCachedModelCatalog(cacheKey));
  const [refreshing, setRefreshing] = useState(false);
  const [explicitRefresh, setExplicitRefresh] = useState(false);
  const [search, setSearch] = useState("");
  const [activeProvider, setActiveProvider] = useState<string>("all");
  const [favorites, setFavorites] = useState(initialFavorites);
  const [savingFavorite, setSavingFavorite] = useState(false);
  const [favoriteError, setFavoriteError] = useState("");
  const onCatalogRef = useRef(onCatalog);
  onCatalogRef.current = onCatalog;

  // Keep local favorites synced when parent preferences change, unless a local save is in flight.
  const propFavKey = JSON.stringify(initialFavorites);
  useEffect(() => {
    if (!savingFavorite) setFavorites(initialFavorites);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [propFavKey]);

  useEffect(() => {
    const controller = new AbortController();
    const cached = getCachedModelCatalog(cacheKey);
    const refreshPair = `${refreshToken}:${manualRefresh}`;
    const forceRefresh = refreshPair !== lastRefreshPairRef.current;
    lastRefreshPairRef.current = refreshPair;
    if (cached && !forceRefresh) {
      setCatalog(cached);
      onCatalogRef.current?.(cached);
      setLoading(false);
      setRefreshing(true);
      setExplicitRefresh(false);
    } else if (!cached) {
      setCatalog(undefined);
      setLoading(true);
      setExplicitRefresh(forceRefresh);
    } else {
      setRefreshing(true);
      setExplicitRefresh(true);
    }
    setError("");
    const query: {
      botId?: string;
      scope?: "bot" | "all";
      harness?: string;
      credentialId?: string;
      shared?: "1" | "0";
      refresh?: "1";
    } = {
      ...queryParams,
      ...(forceRefresh ? { refresh: "1" } : {}),
    };
    void request("GET /models", {
      query,
      signal: controller.signal,
    })
      .then((result) => {
        if (controller.signal.aborted) return;
        if (!Array.isArray(result.providers))
          throw new Error("The server returned an unreadable model catalog.");
        setCachedModelCatalog(cacheKey, result);
        setCatalog(result);
        onCatalogRef.current?.(result);
      })
      .catch((e: Error) => {
        if (!controller.signal.aborted && (!cached || forceRefresh)) setError(e.message);
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setLoading(false);
          setRefreshing(false);
          setExplicitRefresh(false);
        }
      });
    return () => controller.abort();
  }, [cacheKey, queryParams, retry, refreshToken, manualRefresh]);

  const effectiveHarness = value.harness || currentHarness || catalog?.harness;
  const sameChoice = (left: ModelChoice, right: ModelChoice) => {
    if (left.model !== right.model) return false;
    const leftHarness = left.harness || "";
    const rightHarness = right.harness || "";
    if (leftHarness && rightHarness && leftHarness !== rightHarness) return false;
    return (
      left.provider === right.provider ||
      !!catalog?.providers.some(
        (provider) =>
          (!leftHarness || !provider.harness || provider.harness === leftHarness) &&
          (!rightHarness || !provider.harness || provider.harness === rightHarness) &&
          matchesProvider(provider, left.provider) &&
          matchesProvider(provider, right.provider),
      )
    );
  };

  const terms = useMemo(() => search.trim().toLowerCase().split(/\s+/).filter(Boolean), [search]);
  const query = search.trim();
  const matchesTerms = (provider: ModelProvider, modelName: string, modelId: string) => {
    if (!terms.length) return true;
    const haystack = [
      provider.harness ? harnessLabel(provider.harness) : "",
      provider.harness ?? "",
      provider.name,
      provider.id,
      ...(provider.aliases ?? []),
      modelName,
      modelId,
    ]
      .join(" ")
      .toLowerCase();
    return terms.every((term) => haystack.includes(term));
  };

  const allProviders = catalog?.providers ?? [];
  const selectedProvider = allProviders.find((provider) =>
    providerMatchesChoice(provider, value, effectiveHarness),
  );
  const selectedModelInfo = selectedProvider?.models.find((model) => model.id === value.model);
  const selectedModelDisplay =
    selectedModelInfo?.name || (value.model ? formatModelSlugName(value.model) : "Choose a model");
  const selectedProviderLabel = selectedProvider
    ? selectedProvider.harness &&
      selectedProvider.name.toLowerCase() !== harnessLabel(selectedProvider.harness).toLowerCase()
      ? `${harnessLabel(selectedProvider.harness)} · ${selectedProvider.name}`
      : selectedProvider.name
    : value.provider || (effectiveHarness ? harnessLabel(effectiveHarness) : "Connected providers");

  // Reset provider filter pill if that provider is no longer present.
  const activeFilterValid =
    activeProvider === "all" || allProviders.some((p) => providerKey(p) === activeProvider);
  const effectiveFilter = activeFilterValid ? activeProvider : "all";

  const providers = allProviders
    .filter((provider) => effectiveFilter === "all" || providerKey(provider) === effectiveFilter)
    .map((provider) => ({
      ...provider,
      models: provider.models.filter((model) => matchesTerms(provider, model.name, model.id)),
    }))
    .filter((provider) => provider.models.length > 0 || !query);

  const favoriteChoices = favorites.flatMap((choice) => {
    const provider = allProviders.find((entry) =>
      providerMatchesChoice(entry, choice, choice.harness ? undefined : effectiveHarness),
    );
    const model = provider?.models.find((entry) => entry.id === choice.model);
    if (!provider || !model || !matchesTerms(provider, model.name, model.id)) return [];
    if (effectiveFilter !== "all" && providerKey(provider) !== effectiveFilter) return [];
    return [
      { choice: { ...choice, harness: choice.harness ?? provider.harness }, provider, model },
    ];
  });

  const resultCount = providers.reduce((count, provider) => count + provider.models.length, 0);
  const emptyMessage =
    !loading && !error && providers.length === 0
      ? query
        ? "No models match your search."
        : "No connected models were reported. Connect Codex, Claude, or another provider, then retry."
      : "";
  const statusMessage =
    loading || (refreshing && explicitRefresh)
      ? "Loading models…"
      : error
        ? ""
        : emptyMessage ||
          `${resultCount} ${resultCount === 1 ? "model" : "models"} ${query ? "match your search" : "available"}.`;

  const toggleFavorite = async (choice: ModelChoice) => {
    if (savingFavorite) return;
    const isFav = favorites.some(
      (item) =>
        identity(item) === identity(choice) ||
        (!item.harness && legacyIdentity(item) === legacyIdentity(choice)),
    );
    const next = isFav
      ? favorites.filter(
          (item) =>
            identity(item) !== identity(choice) &&
            !(!item.harness && legacyIdentity(item) === legacyIdentity(choice)),
        )
      : [
          ...favorites,
          choice.harness ? choice : { provider: choice.provider, model: choice.model },
        ];
    setSavingFavorite(true);
    setFavoriteError("");
    try {
      const result = await request("PUT /preferences/models", { body: { modelFavorites: next } });
      setFavorites(result.modelFavorites);
      onFavoritesSaved();
    } catch (e) {
      setFavoriteError((e as Error).message);
    } finally {
      setSavingFavorite(false);
    }
  };

  const handleKeyDown = (event: React.KeyboardEvent) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const choices = Array.from(
      listRef.current?.querySelectorAll<HTMLButtonElement>(".model-choice:not(:disabled)") ?? [],
    );
    if (!choices.length) return;
    const currentIndex = choices.indexOf(document.activeElement as HTMLButtonElement);
    event.preventDefault();
    const nextIndex =
      event.key === "ArrowDown"
        ? currentIndex < 0
          ? 0
          : (currentIndex + 1) % choices.length
        : currentIndex <= 0
          ? choices.length - 1
          : currentIndex - 1;
    choices[nextIndex]?.focus();
  };

  const row = (
    provider: ModelProvider,
    model: ModelProvider["models"][number],
    showProvider = false,
  ) => {
    const choice: ModelChoice = {
      provider: provider.id,
      model: model.id,
      ...(provider.harness ? { harness: provider.harness } : {}),
    };
    const selected = sameChoice({ ...value, harness: value.harness ?? effectiveHarness }, choice);
    const savedFavorite = favorites.find((item) => sameChoice(item, choice));
    const favorite = !!savedFavorite;
    // Keep an existing provider alias until the user explicitly chooses another model.
    const favoriteChoice = savedFavorite || choice;
    const isCrossHarness = Boolean(
      currentHarness && provider.harness && provider.harness !== currentHarness,
    );
    const unavailableText =
      model.unavailableReason || "Check provider credentials to use this model";
    const rowDisabled = disabled || !model.available || (isCrossHarness && crossHarnessDisabled);
    const providerSubtitle =
      provider.harness &&
      provider.name.toLowerCase() !== harnessLabel(provider.harness).toLowerCase()
        ? `${harnessLabel(provider.harness)} · ${provider.name}`
        : provider.name;
    return (
      <div
        className="model-option"
        key={`${showProvider ? "fav:" : ""}${providerKey(provider)}:${model.id}`}
      >
        <Button
          className="model-choice"
          aria-pressed={selected}
          data-unavailable={!model.available || undefined}
          disabled={rowDisabled}
          onClick={() => onChange(choice)}
        >
          <span className="model-choice-copy">
            <span className="model-name-row">
              {showProvider && (
                <ProviderIcon provider={provider.id} harness={provider.harness} size={14} />
              )}
              <span className="model-name">{model.name}</span>
              {isCrossHarness && model.available && (
                <span className="model-badge">New session</span>
              )}
            </span>
            {showProvider && <small>{providerSubtitle}</small>}
            {!model.available && <small>{unavailableText}</small>}
          </span>
          {selected && <Icon name="check" size={18} />}
        </Button>
        <Button
          className="model-favorite"
          data-favorite={favorite || undefined}
          aria-label={`${favorite ? "Remove" : "Add"} ${model.name} ${favorite ? "from" : "to"} favorites`}
          disabled={savingFavorite || (favorites.length >= 100 && !favorite)}
          onClick={() => void toggleFavorite(favoriteChoice)}
        >
          <Icon name="star" size={18} filled={favorite} />
        </Button>
      </div>
    );
  };

  const showFilterPills = allProviders.length >= 2 && !query;
  const content = (
    <div className="model-picker-content" ref={listRef} onKeyDown={handleKeyDown}>
      <div className="model-search-row">
        <label className="model-search">
          <span className="sr-only">Search models</span>
          <Input
            type="search"
            value={search}
            placeholder="Search models, providers, or IDs"
            onChange={(event) => setSearch(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && search) {
                event.preventDefault();
                event.stopPropagation();
                setSearch("");
              }
            }}
          />
        </label>
        {!error && !!allProviders.length && (
          <Button
            className="model-refresh"
            aria-label="Refresh models"
            title="Refresh models"
            disabled={loading || refreshing}
            onClick={() => {
              setManualRefresh((n) => n + 1);
            }}
          >
            <Icon name="refresh" size={18} className={loading || refreshing ? "spin" : undefined} />
          </Button>
        )}
      </div>
      {showFilterPills && (
        <div className="model-provider-pills" role="group" aria-label="Filter by provider">
          <button
            type="button"
            className="model-provider-pill"
            aria-pressed={effectiveFilter === "all"}
            onClick={() => setActiveProvider("all")}
          >
            All
          </button>
          {allProviders.map((provider) => {
            const key = providerKey(provider);
            const pillLabel = provider.harness ? harnessLabel(provider.harness) : provider.name;
            return (
              <button
                key={key}
                type="button"
                className="model-provider-pill"
                aria-pressed={effectiveFilter === key}
                onClick={() => setActiveProvider(key)}
              >
                <ProviderIcon provider={provider.id} harness={provider.harness} size={13} />
                <span>{pillLabel}</span>
              </button>
            );
          })}
        </div>
      )}
      <p
        className={loading || emptyMessage ? "muted model-status" : "sr-only"}
        role="status"
        aria-atomic="true"
      >
        {statusMessage}
      </p>
      {error && (
        <div className="model-load-error">
          <p role="alert">{error}</p>
          <Button onClick={() => setRetry((n) => n + 1)}>Retry loading models</Button>
        </div>
      )}
      {favoriteError && <FormMessage tone="error">{favoriteError}</FormMessage>}
      {favoriteChoices.length > 0 && (
        <div className="model-favorites">
          <h3>Favorites</h3>
          {favoriteChoices.map(({ provider, model }) => row(provider, model, true))}
        </div>
      )}
      {providers.map((provider) => {
        const badge = connectionBadge(provider);
        const canConnect = Boolean(onConnectProvider && provider.harness && badge.connectable);
        const isCurrentProvider = providerMatchesChoice(provider, value, effectiveHarness);
        const isCrossHarness = Boolean(
          currentHarness && provider.harness && provider.harness !== currentHarness,
        );
        const headingTitle =
          provider.harness &&
          provider.name.toLowerCase() !== harnessLabel(provider.harness).toLowerCase()
            ? `${harnessLabel(provider.harness)} · ${provider.name}`
            : provider.name;
        return (
          <details
            className="model-provider"
            key={`${providerKey(provider)}:${!!query}:${effectiveFilter}`}
            open={query || effectiveFilter !== "all" || isCurrentProvider ? true : undefined}
          >
            <summary>
              <Icon name="chevron" size={16} />
              <ProviderIcon provider={provider.id} harness={provider.harness} size={16} />
              <span className="model-provider-heading">
                <span className="model-provider-title">{headingTitle}</span>
                {provider.connection?.accountLabel && (
                  <small className="model-provider-account">
                    {provider.connection.accountLabel}
                  </small>
                )}
              </span>
              {isCrossHarness && badge.state === "connected" && (
                <span className="model-badge">New session</span>
              )}
              {badge.state !== "connected" && (
                <span className="model-provider-state" data-state={badge.state}>
                  {badge.label}
                </span>
              )}
              <small>{provider.models.length}</small>
            </summary>
            {canConnect && (
              <div className="model-provider-connect-bar">
                <p className="muted">
                  {provider.connection?.reason ||
                    provider.warning ||
                    `Connect ${harnessLabel(provider.harness!)} to use these models.`}
                </p>
                <Button
                  type="button"
                  className="primary model-provider-connect-btn"
                  disabled={disabled}
                  onClick={() => onConnectProvider!(provider.harness!, provider)}
                >
                  Connect {harnessLabel(provider.harness!)}
                </Button>
              </div>
            )}
            {!canConnect && provider.warning && (
              <p className="muted model-warning">{provider.warning}</p>
            )}
            {provider.models.map((model) => row(provider, model))}
            {provider.models.length === 0 && !canConnect && (
              <p className="muted model-warning">
                No models reported. Check this provider's connection.
              </p>
            )}
          </details>
        );
      })}
      {!loading && !error && allProviders.length === 0 && (
        <div className="model-empty-actions">
          <Button onClick={() => setRetry((n) => n + 1)}>Retry loading models</Button>
          {onConnectProvider && (
            <Button
              type="button"
              className="primary"
              onClick={() =>
                onConnectProvider("codex", {
                  id: "codex",
                  name: "Codex",
                  harness: "codex",
                  authenticated: false,
                  models: [],
                })
              }
            >
              Connect Codex or Claude
            </Button>
          )}
        </div>
      )}
    </div>
  );

  if (inline)
    return (
      <section className="model-selector inline" aria-label="Choose a model">
        {content}
      </section>
    );

  return (
    <section className="model-selector" aria-labelledby={labelId}>
      <span className="model-label" id={labelId}>
        Model
      </span>
      <details className="model-picker">
        <summary>
          <span className="model-picker-summary-main">
            <ProviderIcon provider={value.provider} harness={effectiveHarness} size={18} />
            <span>
              <strong>{selectedModelDisplay}</strong>
              <small>{selectedProviderLabel}</small>
            </span>
          </span>
          <Icon name="chevron" size={18} />
        </summary>
        {content}
      </details>
      {value.model &&
        !loading &&
        !error &&
        !selectedProvider?.models.some((model) => model.id === value.model) && (
          <p className="muted model-saved-note">
            Your saved model is kept. It was not included in the current model catalog.
          </p>
        )}
      <p className="muted model-saved-note">
        Model choices come from your connected providers. Star models to keep them handy.
      </p>
    </section>
  );
}
