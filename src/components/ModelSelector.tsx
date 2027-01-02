import { useEffect, useId, useInsertionEffect, useMemo, useRef, useState } from "react";
import { request } from "../client-api";
import { getCachedModelCatalog, modelCatalogKey, setCachedModelCatalog } from "../app/model-cache";
import type { NativeHarnessKind } from "../shared/harness";
import { MODEL_FAVORITE_LIMIT } from "../shared/limits";
import { formatModelSlugName } from "../shared/model-name";
import type { ModelCatalog, ModelChoice, ModelProvider } from "../shared/types";
import { harnessLabel } from "../app/harness";
import { Icon } from "./Icon";
import { ProviderIcon } from "./ProviderIcon";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { FormMessage } from "./ui/form-message";
import { cn } from "../lib/utils";
import { foldOlderModels } from "./model-folding";

const identity = (choice: ModelChoice) =>
  JSON.stringify([choice.harness || "", choice.provider, choice.model]);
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

const choiceFor = (provider: ModelProvider, model: ModelProvider["models"][number]) => ({
  provider: provider.id,
  model: model.id,
  ...(provider.harness ? { harness: provider.harness } : {}),
});

function matchesTerms(
  terms: string[],
  provider: ModelProvider,
  modelName: string,
  modelId: string,
) {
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
}

function handleKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
  const choices = Array.from(
    event.currentTarget.querySelectorAll<HTMLButtonElement>(".model-choice:not(:disabled)"),
  ).filter((button) => !button.closest("details:not([open])"));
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
}

export function ModelSelector({
  value,
  profile,
  scope,
  harness,
  currentHarness,
  crossHarnessDisabled = false,
  unavailableReason,
  onlyProvider,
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
  /** Renders the searchable list inside an existing popover or dialog. */
  inline?: boolean | undefined;
  profile?: string | undefined;
  /** Pass "all" to load models across every registered harness. */
  scope?: "bot" | "all" | undefined;
  /** Filter or load models for a specific harness (e.g. while editing harness in Bot Settings). */
  harness?: string | undefined;
  /** The assistant's currently saved harness, to badge cross-harness switches. */
  currentHarness?: string | undefined;
  /** Disables switching to a different harness (e.g. while a turn is running). */
  crossHarnessDisabled?: boolean | undefined;
  unavailableReason?: (choice: ModelChoice) => string | undefined;
  onlyProvider?: string | undefined;
  /** Preview models for a specific model account. */
  credentialId?: string | undefined;
  /** Whether the assistant being created or edited is shared with the household. */
  shared?: boolean | undefined;
  /** Increment to force a cache-bypassing refresh after connecting a provider. */
  refreshToken?: number | undefined;
  favorites: ModelChoice[];
  disabled: boolean;
  onChange: (choice: ModelChoice) => void;
  onFavoritesSaved?: (() => void) | undefined;
  onCatalog?: ((catalog: ModelCatalog) => void) | undefined;
  onConnectProvider?: ((harness: NativeHarnessKind, provider: ModelProvider) => void) | undefined;
}) {
  const labelId = useId();
  const searchId = useId();
  const queryParams = useMemo(() => {
    const sharedParam: "1" | "0" = shared ? "1" : "0";
    return {
      ...(profile ? { botId: profile } : {}),
      ...(scope ? { scope } : {}),
      ...(harness ? { harness } : {}),
      ...(credentialId ? { credentialId } : {}),
      ...(shared !== undefined ? { shared: sharedParam } : {}),
    };
  }, [profile, scope, harness, credentialId, shared]);
  const cacheKey = modelCatalogKey(queryParams);
  const [catalog, setCatalog] = useState<ModelCatalog | undefined>(() =>
    getCachedModelCatalog(cacheKey),
  );
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const [manualRefresh, setManualRefresh] = useState(0);
  const refreshPair = `${refreshToken}:${manualRefresh}`;
  const requestKey = `${cacheKey}|${retry}|${refreshPair}`;
  const [fetchMeta, setFetchMeta] = useState({
    requestKey,
    refreshPair,
    forceRefresh: false,
  });
  const [loading, setLoading] = useState(() => !getCachedModelCatalog(cacheKey));
  const [refreshing, setRefreshing] = useState(() => !!getCachedModelCatalog(cacheKey));
  const [explicitRefresh, setExplicitRefresh] = useState(false);
  const [search, setSearch] = useState("");
  const [activeProvider, setActiveProvider] = useState<string>("all");
  // Providers whose older models "Show more" revealed.
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const [favorites, setFavorites] = useState(initialFavorites);
  const [savingFavorite, setSavingFavorite] = useState(false);
  const [favoriteError, setFavoriteError] = useState("");
  const onCatalogRef = useRef(onCatalog);
  useInsertionEffect(() => {
    onCatalogRef.current = onCatalog;
  });

  // Keep local favorites synced when parent preferences change, unless a local save is in flight.
  const propFavKey = JSON.stringify(initialFavorites);
  const [prevPropFavKey, setPrevPropFavKey] = useState(propFavKey);
  if (propFavKey !== prevPropFavKey) {
    setPrevPropFavKey(propFavKey);
    if (!savingFavorite) setFavorites(initialFavorites);
  }

  if (requestKey !== fetchMeta.requestKey) {
    const cached = getCachedModelCatalog(cacheKey);
    const forceRefresh = refreshPair !== fetchMeta.refreshPair;
    setFetchMeta({ requestKey, refreshPair, forceRefresh });
    if (cached && !forceRefresh) {
      setCatalog(cached);
      setLoading(false);
      setRefreshing(true);
      setExplicitRefresh(false);
    } else if (!cached) {
      setCatalog(undefined);
      setLoading(true);
      setRefreshing(false);
      setExplicitRefresh(forceRefresh);
    } else {
      setLoading(false);
      setRefreshing(true);
      setExplicitRefresh(true);
    }
    setError("");
  }

  const { forceRefresh } = fetchMeta;
  useEffect(() => {
    const controller = new AbortController();
    const cached = getCachedModelCatalog(cacheKey);
    if (cached && !forceRefresh) {
      onCatalogRef.current?.(cached);
    }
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
  }, [cacheKey, queryParams, retry, refreshToken, manualRefresh, forceRefresh]);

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
  const allProviders = (catalog?.providers ?? []).filter(
    (entry) => !onlyProvider || matchesProvider(entry, onlyProvider),
  );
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
      models: provider.models.filter((model) =>
        matchesTerms(terms, provider, model.name, model.id),
      ),
    }))
    .filter((provider) => provider.models.length > 0 || !query);

  const favoriteChoices = favorites.flatMap((choice) => {
    const provider = allProviders.find((entry) =>
      providerMatchesChoice(entry, choice, choice.harness ? undefined : effectiveHarness),
    );
    const model = provider?.models.find((entry) => entry.id === choice.model);
    if (!provider || !model || !matchesTerms(terms, provider, model.name, model.id)) return [];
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
    const isFav = favorites.some((item) => identity(item) === identity(choice));
    const next = isFav
      ? favorites.filter((item) => identity(item) !== identity(choice))
      : [
          ...favorites,
          choice.harness ? choice : { provider: choice.provider, model: choice.model },
        ];
    setSavingFavorite(true);
    setFavoriteError("");
    try {
      const result = await request("PUT /preferences/models", { body: { modelFavorites: next } });
      setFavorites(result.modelFavorites);
      onFavoritesSaved?.();
    } catch (e) {
      setFavoriteError((e as Error).message);
    } finally {
      setSavingFavorite(false);
    }
  };

  const isSelected = (choice: ModelChoice) => {
    const resolvedHarness = value.harness ?? effectiveHarness;
    return sameChoice(
      resolvedHarness
        ? { provider: value.provider, model: value.model, harness: resolvedHarness }
        : { provider: value.provider, model: value.model },
      choice,
    );
  };
  const isFavorite = (choice: ModelChoice) => favorites.some((item) => sameChoice(item, choice));
  // Older models fold behind "Show more", except while searching or when the chosen one is among them.
  const foldFor = (provider: ModelProvider) => {
    if (query) return null;
    const { primary, older } = foldOlderModels(provider.models, (model) =>
      isFavorite(choiceFor(provider, model)),
    );
    if (!older.length || older.some((model) => isSelected(choiceFor(provider, model)))) return null;
    return { primary, older, open: expanded.has(providerKey(provider)) };
  };
  const toggleFolded = (key: string) =>
    setExpanded((current) => {
      const next = new Set(current);
      if (!next.delete(key)) next.add(key);
      return next;
    });

  const row = (
    provider: ModelProvider,
    model: ModelProvider["models"][number],
    showProvider = false,
  ) => {
    const choice: ModelChoice = choiceFor(provider, model);
    const selected = isSelected(choice);
    const showId = provider.id === "openrouter" && model.id !== model.name;
    const savedFavorite = favorites.find((item) => sameChoice(item, choice));
    const favorite = !!savedFavorite;
    // Keep an existing provider alias until the user explicitly chooses another model.
    const favoriteChoice = savedFavorite || choice;
    const isCrossHarness = Boolean(
      currentHarness && provider.harness && provider.harness !== currentHarness,
    );
    const reason =
      unavailableReason?.(choice) ||
      (!model.available &&
        (model.unavailableReason || "Check provider credentials to use this model"));
    const rowDisabled = disabled || !!reason || (isCrossHarness && crossHarnessDisabled);
    const providerSubtitle =
      provider.harness &&
      provider.name.toLowerCase() !== harnessLabel(provider.harness).toLowerCase()
        ? `${harnessLabel(provider.harness)} · ${provider.name}`
        : provider.name;
    return (
      <div
        className="model-option flex min-w-0 items-stretch gap-[3px]"
        key={`${showProvider ? "fav:" : ""}${providerKey(provider)}:${model.id}`}
      >
        <Button
          className="model-choice flex min-h-[44px] min-w-0 flex-1 items-center justify-between gap-2 rounded-lg border-0 bg-transparent px-2.5 py-[9px] text-left font-normal hover:enabled:bg-accent-soft aria-pressed:bg-accent-soft aria-pressed:text-brand aria-pressed:[&_small]:text-inherit data-[unavailable='true']:disabled:cursor-not-allowed data-[unavailable='true']:disabled:bg-transparent data-[unavailable='true']:disabled:text-muted-text data-[unavailable='true']:disabled:opacity-100 [&>.icon]:shrink-0 [&_small]:text-[0.8125rem] [&_small]:text-muted-text"
          aria-pressed={selected}
          data-unavailable={!!reason || undefined}
          disabled={rowDisabled}
          onClick={() => onChange(choice)}
        >
          <span className="model-choice-copy grid min-w-0 gap-[3px]">
            <span className="model-name-row inline-flex min-w-0 flex-wrap items-center gap-1.5 [&>svg]:shrink-0 [&>svg]:text-muted-text">
              {showProvider && (
                <ProviderIcon provider={provider.id} harness={provider.harness} size={14} />
              )}
              <span className="model-name [overflow-wrap:anywhere]">{model.name}</span>
              {isCrossHarness && !reason && (
                <span className="model-badge inline-flex items-center whitespace-nowrap rounded-full border border-line px-1.5 py-px text-[0.6875rem] font-semibold text-muted-text">
                  New session
                </span>
              )}
            </span>
            {showId && <small className="[overflow-wrap:anywhere]">{model.id}</small>}
            {showProvider && <small>{providerSubtitle}</small>}
            {reason && <small>{reason}</small>}
          </span>
          {selected && <Icon name="check" size={18} />}
        </Button>
        {onFavoritesSaved && (
          <Button
            className="model-favorite grid min-h-[44px] w-[44px] shrink-0 place-items-center rounded-lg border-0 bg-transparent p-0 text-muted-text hover:enabled:bg-accent-soft data-[favorite='true']:text-brand"
            data-favorite={favorite || undefined}
            aria-label={`${favorite ? "Remove" : "Add"} ${model.name} ${favorite ? "from" : "to"} favorites${showId ? ", " + model.id : ""}`}
            disabled={savingFavorite || (favorites.length >= MODEL_FAVORITE_LIMIT && !favorite)}
            onClick={() => void toggleFavorite(favoriteChoice)}
          >
            <Icon name="star" size={18} filled={favorite} />
          </Button>
        )}
      </div>
    );
  };

  const pillClass =
    "model-provider-pill inline-flex min-h-8 cursor-pointer items-center gap-[5px] rounded-full border border-line bg-surface px-2.5 py-1 text-[0.8125rem] font-medium text-muted-text hover:enabled:border-brand hover:enabled:bg-accent-soft hover:enabled:text-ink aria-pressed:border-brand aria-pressed:bg-accent-soft aria-pressed:font-semibold aria-pressed:text-brand coarse:min-h-[44px]";
  const showFilterPills = allProviders.length >= 2 && !query;
  const content = (
    // oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- roving arrow-key navigation across model choice buttons inside the picker
    <div
      className={cn(
        "model-picker-content max-h-[min(440px,55dvh)] overflow-y-auto overscroll-contain border-t border-line p-3",
        inline && "max-h-none overflow-visible border-t-0 p-0",
      )}
      role="group"
      aria-label="Model choices"
      onKeyDown={handleKeyDown}
    >
      <div className="model-search-row mb-2 flex items-center gap-1.5">
        <label htmlFor={searchId} className="model-search m-0 min-w-0 flex-1">
          <span className="sr-only">Search models</span>
          <Input
            id={searchId}
            type="search"
            className="min-h-[44px] p-2.5 text-sm tablet:[font-size:max(16px,1rem)]"
            value={search}
            placeholder="Search models, providers, or IDs"
            onChange={(event) => setSearch(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") event.preventDefault();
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
            className="model-refresh m-0 grid min-h-[44px] w-[44px] shrink-0 place-items-center p-0"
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
        <div
          className="model-provider-pills mb-2.5 flex flex-wrap gap-1.5"
          role="group"
          aria-label="Filter by provider"
        >
          <button
            type="button"
            className={pillClass}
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
                className={pillClass}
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
        className={
          loading || emptyMessage
            ? "muted model-status text-sm leading-normal [.settings-content_&]:leading-[1.55]"
            : "sr-only"
        }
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
        <div className="model-favorites pb-3">
          <h3 className="m-0 mb-1.5 text-[0.8125rem]">Favorites</h3>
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
            className="model-provider border-t border-line open:[&>summary>.icon]:rotate-90"
            key={`${providerKey(provider)}:${!!query}:${effectiveFilter}`}
            open={
              query ||
              effectiveFilter !== "all" ||
              isCurrentProvider ||
              (inline && providers.length === 1)
                ? true
                : undefined
            }
          >
            <summary className="flex min-h-12 cursor-pointer list-none items-center gap-2 px-0.5 py-2 font-semibold [&::-webkit-details-marker]:hidden [&>small]:text-[0.8125rem] [&>small]:font-normal [&>small]:text-muted-text [&>svg]:shrink-0">
              <Icon name="chevron" size={16} />
              <ProviderIcon provider={provider.id} harness={provider.harness} size={16} />
              <span className="model-provider-heading grid min-w-0 flex-1 gap-0.5">
                <span className="model-provider-title [overflow-wrap:anywhere]">
                  {headingTitle}
                </span>
                {provider.connection?.accountLabel && (
                  <small className="model-provider-account truncate text-xs font-normal text-muted-text">
                    {provider.connection.accountLabel}
                  </small>
                )}
              </span>
              {isCrossHarness && badge.state === "connected" && (
                <span className="model-badge inline-flex items-center whitespace-nowrap rounded-full border border-line px-1.5 py-px text-[0.6875rem] font-semibold text-muted-text">
                  New session
                </span>
              )}
              {badge.state !== "connected" && (
                <span
                  className="model-provider-state whitespace-nowrap rounded-full border border-line px-[7px] py-0.5 text-xs font-medium text-muted-text"
                  data-state={badge.state}
                >
                  {badge.label}
                </span>
              )}
              <small>{provider.models.length}</small>
            </summary>
            {canConnect && (
              <div className="model-provider-connect-bar mt-1 mb-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-[10px] border border-line bg-surface px-3 py-2.5">
                <p className="muted m-0 min-w-[160px] flex-1 text-[0.8125rem] leading-[1.45]">
                  {provider.connection?.reason ||
                    provider.warning ||
                    `Connect ${harnessLabel(provider.harness!)} to use these models.`}
                </p>
                <Button
                  type="button"
                  className="primary model-provider-connect-btn min-h-9 px-3 py-1.5 text-[0.8125rem] coarse:min-h-[44px]"
                  disabled={disabled}
                  onClick={() => onConnectProvider!(provider.harness!, provider)}
                >
                  Connect {harnessLabel(provider.harness!)}
                </Button>
              </div>
            )}
            {!canConnect && provider.warning && (
              <p className="muted model-warning mx-2 mt-1 mb-2.5 text-sm leading-[1.55] [overflow-wrap:anywhere]">
                {provider.warning}
              </p>
            )}
            {(() => {
              const fold = foldFor(provider);
              if (!fold) return provider.models.map((model) => row(provider, model));
              const key = providerKey(provider);
              return (
                <>
                  {fold.primary.map((model) => row(provider, model))}
                  {fold.open && fold.older.map((model) => row(provider, model))}
                  <Button
                    type="button"
                    className="model-fold-toggle flex min-h-[44px] w-full items-center rounded-lg border-0 bg-transparent px-2.5 py-2 text-left text-sm font-normal text-muted-text hover:enabled:bg-accent-soft hover:enabled:text-ink"
                    aria-expanded={fold.open}
                    data-provider={key}
                    onClick={() => toggleFolded(key)}
                  >
                    {fold.open ? "Show less" : `Show more (${fold.older.length})`}
                  </Button>
                </>
              );
            })()}
            {provider.models.length === 0 && !canConnect && (
              <p className="muted model-warning mx-2 mt-1 mb-2.5 text-sm leading-[1.55] [overflow-wrap:anywhere]">
                No models reported. Check this provider's connection.
              </p>
            )}
          </details>
        );
      })}
      {!loading && !error && allProviders.length === 0 && (
        <div className="model-empty-actions mt-2 flex flex-wrap gap-2">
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
      <section
        className="model-selector model-selector-inline m-0 min-w-0"
        aria-label="Choose a model"
      >
        {content}
      </section>
    );

  return (
    <section className="model-selector my-[18px] min-w-0" aria-labelledby={labelId}>
      <span className="model-label mb-[7px] block font-semibold" id={labelId}>
        Model
      </span>
      <details className="model-picker rounded-xl border border-line bg-surface open:[&>summary>.icon]:rotate-90 [&_small]:text-muted-text [&_strong]:[overflow-wrap:anywhere] [&_summary:focus-visible]:rounded-lg [&_summary:focus-visible]:outline-[3px] [&_summary:focus-visible]:outline-brand [&_summary:focus-visible]:outline-offset-2">
        <summary className="flex min-h-[62px] cursor-pointer list-none items-center justify-between gap-3 px-3.5 py-2.5 [&::-webkit-details-marker]:hidden">
          <span className="model-picker-summary-main flex min-w-0 items-center gap-2.5 [&>span]:grid [&>span]:min-w-0 [&>span]:gap-[3px] [&>svg]:shrink-0 [&>svg]:text-muted-text">
            <ProviderIcon provider={value.provider} harness={effectiveHarness} size={18} />
            <span>
              <strong>{selectedModelDisplay}</strong>
              {selectedProvider?.id === "openrouter" && value.model !== selectedModelDisplay && (
                <small className="[overflow-wrap:anywhere]">{value.model}</small>
              )}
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
          <p className="muted model-saved-note text-sm leading-[1.55] [overflow-wrap:anywhere]">
            Your saved model is kept. It was not included in the current model catalog.
          </p>
        )}
      <p className="muted model-saved-note text-sm leading-[1.55] [overflow-wrap:anywhere]">
        Model choices come from your connected providers. Star models to keep them handy.
      </p>
    </section>
  );
}
