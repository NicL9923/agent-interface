import { reasoningLevels, serviceTiers } from "../shared/types";
import { Suspense, useEffect, useInsertionEffect, useRef, useState } from "react";
import { ApiError, request } from "../client-api";
import type { NativeHarnessKind } from "../shared/harness";
import { formatModelSlugName } from "../shared/model-name";
import type {
  Bootstrap,
  Bot,
  BotInput,
  InferenceSettings,
  ModelCatalog,
  ModelChoice,
  ReasoningLevel,
  ServiceTier,
} from "../shared/types";
import { harnessLabel } from "../app/harness";
import {
  getCachedInferenceSettings,
  prefetchInferenceSettings,
  prefetchModelCatalog,
  setCachedInferenceSettings,
} from "../app/model-cache";
import { ProviderConnectDialog } from "../app/panels";
import { Icon } from "./Icon";
import { MODEL_CHIP_CLASS, ModelChipFace, modelChipTitle } from "./ModelChip";
import { ModelSelector } from "./ModelSelector";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover";
import { Button } from "./ui/button";
import { NativeSelect } from "./ui/native-select";
import { Segmented, type SegmentOption } from "./ui/segmented";
import { FormMessage } from "./ui/form-message";
import { SettingsConfirmation } from "./SettingsConfirmation";

const reasoningNames: Record<ReasoningLevel, [string, string?]> = {
  none: ["Off"],
  minimal: ["Min", "Minimal"],
  low: ["Low"],
  medium: ["Med", "Medium"],
  high: ["High"],
  xhigh: ["XHigh", "Extra high"],
  max: ["Max"],
  ultra: ["Ultra"],
};
const reasoningOptions: SegmentOption<ReasoningLevel>[] = reasoningLevels.map((value) => ({
  value,
  label: reasoningNames[value][0],
  name: reasoningNames[value][1],
}));
const speedNames: Record<ServiceTier, string> = {
  normal: "Normal",
  auto: "Auto",
  fast: "Fast",
  ultrafast: "Ultrafast",
};
const speedOptions: SegmentOption<ServiceTier>[] = serviceTiers.map((value) => ({
  value,
  label: speedNames[value],
}));

type PendingConfirm = {
  kind: "model" | "harness";
  choice: ModelChoice;
  harnessConfirmed?: boolean;
  title: string;
  message: string;
  confirmLabel: string;
};

type ChatModelPickerProps = {
  bot: Bot;
  bootstrap: Bootstrap;
  disabled: boolean;
  onSaved: () => void;
};

/** Advanced mode's model chip in the chat header. Saves through the same assistant update as settings. */
export function ChatModelPicker(props: ChatModelPickerProps) {
  // Keying by bot.id and blocked resets open, errors, settingsError, catalog, confirm, and busyRef cleanly.
  const blocked = props.disabled || !props.bootstrap.capabilities.botConfiguration.supported;
  return <ChatModelPickerInner key={`${props.bot.id}:${blocked ? "1" : "0"}`} {...props} />;
}

function ChatModelPickerInner({ bot, bootstrap, disabled, onSaved }: ChatModelPickerProps) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [settings, setSettings] = useState<InferenceSettings | undefined>(() =>
    getCachedInferenceSettings(bot.id),
  );
  const [settingsError, setSettingsError] = useState("");
  const [settingsBusy, setSettingsBusy] = useState(false);
  const [settingsErrorScope, setSettingsErrorScope] = useState("Conversation settings");
  const [confirm, setConfirm] = useState<PendingConfirm | null>(null);
  const [catalog, setCatalog] = useState<ModelCatalog>();
  const [connectHarness, setConnectHarness] = useState<NativeHarnessKind | null>(null);
  const [refreshToken, setRefreshToken] = useState(0);
  const trigger = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const confirmationTrigger = useRef<HTMLElement>(null);
  const confirmationDone = useRef(false);
  const modelError = useRef<HTMLParagraphElement>(null);
  const inferenceError = useRef<HTMLParagraphElement>(null);
  const busyRef = useRef(false);
  const liveRef = useRef(true);
  // Answers for a previous assistant or unmounted picker must not land on the one now shown.
  const current = useRef(bot.id);
  useInsertionEffect(() => {
    current.current = bot.id;
  });
  useEffect(() => {
    liveRef.current = true;
    return () => {
      liveRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (error) {
      modelError.current?.focus({ preventScroll: true });
      modelError.current?.scrollIntoView?.({ block: "nearest" });
    }
  }, [error]);
  useEffect(() => {
    // A background load failure must not interrupt someone typing in model search.
    if (settingsError && settings) {
      inferenceError.current?.focus({ preventScroll: true });
      inferenceError.current?.scrollIntoView?.({ block: "nearest" });
    }
  }, [settingsError, settings]);

  // A model-only save resends the assistant's other fields, so it needs the real instructions.
  const unavailable = !bootstrap.capabilities.botConfiguration.supported;
  const blocked = disabled || unavailable;
  const shownOpen = open && !blocked;
  const shownConfirm = blocked ? null : confirm;
  const turnActive = ["thinking", "working", "waiting", "blocked"].includes(bot.activity);

  const handleOpenChange = (next: boolean) => {
    if (shownConfirm || connectHarness) return;
    setError("");
    if (next) {
      const cached = getCachedInferenceSettings(bot.id);
      if (cached) setSettings(cached);
      setSettingsError("");
    }
    setOpen(next);
  };

  useEffect(() => {
    if (blocked) return;
    // Warm both catalogs immediately on load so opening the picker renders instantly.
    const controller = new AbortController();
    void prefetchModelCatalog({ botId: bot.id, scope: "all" })
      .then((value) => {
        if (!controller.signal.aborted) setCatalog(value);
      })
      .catch(() => {});
    void prefetchInferenceSettings(bot.id)
      .then((value) => {
        if (!controller.signal.aborted) setSettings(value);
      })
      .catch(() => {});
    return () => controller.abort();
  }, [blocked, bot.id]);
  useEffect(() => {
    if (!shownOpen) return;
    const controller = new AbortController();
    const cached = getCachedInferenceSettings(bot.id);
    void request("GET /bots/:id/inference", { params: { id: bot.id }, signal: controller.signal })
      .then((value) => {
        if (!controller.signal.aborted) {
          setCachedInferenceSettings(bot.id, value);
          setSettings(value);
        }
      })
      .catch((cause) => {
        if (!controller.signal.aborted && !cached) setSettingsError((cause as Error).message);
      });
    return () => controller.abort();
  }, [shownOpen, bot.id]);

  async function changeSettings(update: Partial<Pick<InferenceSettings, "reasoning" | "speed">>) {
    if (blocked || busyRef.current || settingsBusy || busy) return;
    busyRef.current = true;
    const target = bot.id;
    setSettingsBusy(true);
    setSettingsError("");
    setSettingsErrorScope("reasoning" in update ? "Reasoning" : "Speed");
    try {
      const value = await request("PATCH /bots/:id/inference", {
        params: { id: target },
        body: update,
      });
      setCachedInferenceSettings(target, value);
      if (liveRef.current && current.current === target) setSettings(value);
    } catch (cause) {
      if (liveRef.current && current.current === target) setSettingsError((cause as Error).message);
    } finally {
      busyRef.current = false;
      if (liveRef.current && current.current === target) setSettingsBusy(false);
    }
  }

  function providerForChoice(choice: ModelChoice) {
    return catalog?.providers.find(
      (provider) =>
        (provider.id === choice.provider || provider.aliases?.includes(choice.provider)) &&
        (!choice.harness || !provider.harness || provider.harness === choice.harness),
    );
  }

  async function save(choice: ModelChoice, confirmed = false, harnessConfirmed = false) {
    if (blocked || busyRef.current || busy || settingsBusy) return;
    const switchingHarness = Boolean(
      choice.harness && bot.harness && choice.harness !== bot.harness,
    );
    if (switchingHarness && !harnessConfirmed) {
      confirmationDone.current = false;
      if (document.activeElement instanceof HTMLElement)
        confirmationTrigger.current = document.activeElement;
      const targetName = harnessLabel(choice.harness!);
      setConfirm({
        kind: "harness",
        choice,
        title: `Switch to ${targetName}?`,
        message: `Starts a fresh session on ${targetName}. Your chat history stays.`,
        confirmLabel: `Switch to ${targetName}`,
      });
      return;
    }
    if (!confirmed && !harnessConfirmed) {
      confirmationDone.current = false;
      if (document.activeElement instanceof HTMLElement)
        confirmationTrigger.current = document.activeElement;
    }
    busyRef.current = true;
    const target = bot.id;
    setBusy(true);
    setError("");
    try {
      const detail = await request("GET /bots/:id", { params: { id: target } });
      if (!liveRef.current || current.current !== target) return;
      if (typeof detail.instructions !== "string")
        throw new Error(
          "Assistant settings could not be loaded. Try again before changing the model.",
        );
      const matchedProvider = providerForChoice(choice);
      const input: BotInput = {
        name: detail.name,
        description: detail.description || "",
        instructions: detail.instructions || "",
        model: choice.model,
        provider: choice.provider || undefined,
        ...(switchingHarness ? { harness: choice.harness } : {}),
        ...(switchingHarness && matchedProvider?.connection?.accountId
          ? { credentialId: matchedProvider.connection.accountId }
          : {}),
        shared: detail.shared,
        enabledMcpServers: detail.enabledMcpServers || [],
        confirmModel: confirmed,
      };
      await request("PATCH /bots/:id", { params: { id: target }, body: input });
      onSaved();
      if (!liveRef.current || current.current !== target) return;
      confirmationDone.current = true;
      setConfirm(null);
      setOpen(false);
    } catch (e) {
      if (!liveRef.current || current.current !== target) return;
      if (e instanceof ApiError && e.code === "credential_required" && choice.harness) {
        setError("");
        setConfirm(null);
        setConnectHarness(choice.harness as NativeHarnessKind);
      } else if (e instanceof ApiError && e.confirmRequired) {
        setError("");
        setConfirm({
          kind: "model",
          choice,
          harnessConfirmed,
          title: "Use this model?",
          message: e.message,
          confirmLabel: "Use this model",
        });
      } else {
        setError((e as Error).message);
        setConfirm(null);
      }
    } finally {
      busyRef.current = false;
      if (liveRef.current && current.current === target) setBusy(false);
    }
  }

  const title = modelChipTitle(bot);
  const displayName = bot.modelName || formatModelSlugName(bot.model);
  const hasServerOptions = Boolean(settings?.options);
  const availableReasoning = hasServerOptions
    ? reasoningOptions.filter((option) => settings!.options!.reasoning.includes(option.value))
    : reasoningOptions;
  const availableSpeed = hasServerOptions
    ? speedOptions.filter((option) => settings!.options!.speed.includes(option.value))
    : speedOptions;
  const showReasoning = !hasServerOptions || availableReasoning.length >= 2;
  const showSpeed = !hasServerOptions || availableSpeed.length >= 2;
  const showInferenceBody = !settings || showReasoning || showSpeed;

  return (
    <Popover open={shownOpen} onOpenChange={handleOpenChange}>
      <div className="chat-model min-w-0">
        <PopoverTrigger
          render={
            <Button
              ref={trigger}
              className={MODEL_CHIP_CLASS}
              aria-label={`Model: ${displayName}. Change the model, reasoning and speed.`}
              disabled={blocked}
              title={
                unavailable
                  ? bootstrap.capabilities.botConfiguration.reason ||
                    "Change this model in assistant settings."
                  : title
              }
            />
          }
        >
          <ModelChipFace bot={bot} />
        </PopoverTrigger>
        <PopoverContent
          ref={popup}
          initialFocus={(openType) =>
            openType === "touch"
              ? popup.current
              : popup.current?.querySelector("input[type=search]") || true
          }
          className="model-popover max-h-[min(680px,75dvh,var(--available-height))] w-[min(440px,calc(100vw-24px))] overflow-y-auto overscroll-contain scroll-pt-[calc(3.5rem+12px)] rounded-[14px] border border-line bg-raised p-3 shadow-[0_12px_32px_#0000002e] [&_.actions]:mt-2.5 [&_.actions]:mb-0 [&>p]:mx-0.5 [&>p]:mt-2.5 [&>p]:mb-0"
          aria-label="Choose a model"
          side="bottom"
          align="start"
          sideOffset={8}
          positionerProps={{ collisionPadding: 12 }}
        >
          <header className="model-popover-header sticky top-[-12px] z-1 -mt-2 mb-3 flex items-center justify-between gap-3 border-b border-line bg-raised py-2">
            <h2 className="m-0 text-lg [overflow-wrap:anywhere]">Choose a model</h2>
            <Button
              className="icon-button h-[44px] min-h-[44px] w-[44px] min-w-[44px] shrink-0"
              aria-label="Close model picker"
              onClick={() => handleOpenChange(false)}
            >
              <Icon name="close" size={20} />
            </Button>
          </header>
          {showInferenceBody && (
            <div
              className="inference-controls mb-3 flex flex-col gap-2.5 rounded-[10px] border border-line bg-surface px-3 py-2.5 [&>p]:m-0 [&>p]:text-[0.8125rem] [&>p]:leading-normal [&>small]:m-0 [&>small]:text-[0.8125rem] [&>small]:leading-normal"
              aria-busy={settingsBusy}
            >
              <div className="inference-controls-head flex items-center justify-between gap-2">
                <p className="inference-scope m-0 text-xs font-semibold tracking-[0.02em] text-muted-text">
                  This conversation
                </p>
                {settingsBusy && (
                  <span role="status" className="muted">
                    <Icon name="spinner" className="spin" size={14} /> Saving…
                  </span>
                )}
              </div>
              {settings ? (
                <>
                  {showReasoning &&
                    (hasServerOptions && availableReasoning.length > 5 ? (
                      <label className="inference-select-field grid gap-1.5 text-sm font-semibold">
                        <span>Reasoning</span>
                        <NativeSelect
                          aria-label="Reasoning"
                          value={settings.reasoning}
                          disabled={busy || settingsBusy}
                          onChange={(event) =>
                            void changeSettings({
                              reasoning: event.target.value as ReasoningLevel,
                            })
                          }
                        >
                          {availableReasoning.map((option) => (
                            <option key={option.value} value={option.value}>
                              {option.name ?? option.label}
                            </option>
                          ))}
                        </NativeSelect>
                      </label>
                    ) : (
                      <Segmented
                        label="Reasoning"
                        value={settings.reasoning}
                        options={availableReasoning}
                        busy={busy || settingsBusy}
                        onChange={(reasoning) => void changeSettings({ reasoning })}
                      />
                    ))}
                  {settingsError && settingsErrorScope === "Reasoning" && (
                    <FormMessage
                      ref={inferenceError}
                      tabIndex={-1}
                      className="model-update-error focus-visible:outline-[3px] focus-visible:outline-brand focus-visible:outline-offset-2 [&_span]:block [&_strong]:mb-1 [&_strong]:block"
                      tone="error"
                    >
                      <strong>Reasoning</strong>
                      <span>{settingsError}</span>
                    </FormMessage>
                  )}
                  {showSpeed && (
                    <Segmented
                      label="Speed"
                      value={settings.speed}
                      options={availableSpeed}
                      busy={busy || settingsBusy}
                      onChange={(speed) => void changeSettings({ speed })}
                    />
                  )}
                  {settingsError && settingsErrorScope === "Speed" && (
                    <FormMessage
                      ref={inferenceError}
                      tabIndex={-1}
                      className="model-update-error focus-visible:outline-[3px] focus-visible:outline-brand focus-visible:outline-offset-2 [&_span]:block [&_strong]:mb-1 [&_strong]:block"
                      tone="error"
                    >
                      <strong>Speed</strong>
                      <span>{settingsError}</span>
                    </FormMessage>
                  )}
                  <small className="muted">
                    {hasServerOptions
                      ? `Effort for ${displayName}. Higher levels think longer and use more of your plan.`
                      : "Auto uses Fast at the start of each reply, then Normal. Available levels and speeds depend on the model."}
                  </small>
                </>
              ) : (
                !settingsError && (
                  <span role="status" className="muted">
                    Loading reasoning and speed…
                  </span>
                )
              )}
              {settingsError && !settings && (
                <FormMessage
                  ref={inferenceError}
                  tabIndex={-1}
                  className="model-update-error focus-visible:outline-[3px] focus-visible:outline-brand focus-visible:outline-offset-2 [&_span]:block [&_strong]:mb-1 [&_strong]:block"
                  tone="error"
                >
                  <span>{settingsError}</span>
                </FormMessage>
              )}
            </div>
          )}
          <div className="model-selection-heading mb-3">
            <p className="m-0 text-sm leading-normal text-muted-text">
              {bot.shared
                ? "Shared assistant. Changes for everyone."
                : "Applies to this assistant."}
            </p>
          </div>
          <p
            role="status"
            className={busy ? "model-save-status muted text-sm leading-normal" : "sr-only"}
          >
            {busy ? "Saving model…" : ""}
          </p>
          <ModelSelector
            inline
            scope="all"
            value={{
              provider: bot.provider || "",
              model: bot.model,
              ...(bot.harness ? { harness: bot.harness } : {}),
            }}
            profile={bot.id}
            currentHarness={bot.harness}
            crossHarnessDisabled={turnActive}
            refreshToken={refreshToken}
            favorites={bootstrap.preferences.modelFavorites || []}
            disabled={busy || settingsBusy}
            onChange={(choice) => void save(choice)}
            onFavoritesSaved={onSaved}
            onCatalog={setCatalog}
            onConnectProvider={(targetHarness) => setConnectHarness(targetHarness)}
          />
          {error && (
            <FormMessage ref={modelError} tabIndex={-1} className="model-update-error" tone="error">
              <strong>Model change</strong>
              <span>{error}</span>
            </FormMessage>
          )}
        </PopoverContent>
        {shownConfirm && (
          <SettingsConfirmation
            title={shownConfirm.title}
            detail={shownConfirm.message}
            confirmLabel={shownConfirm.confirmLabel}
            cancelLabel="Cancel"
            busy={busy || settingsBusy}
            fallbackFocus={() =>
              confirmationDone.current ? trigger.current : confirmationTrigger.current
            }
            onCancel={() => {
              setConfirm(null);
              setError("");
            }}
            onConfirm={() =>
              void save(
                shownConfirm.choice,
                shownConfirm.kind === "model",
                shownConfirm.kind === "harness" || Boolean(shownConfirm.harnessConfirmed),
              )
            }
          />
        )}
        {connectHarness && (
          <Suspense fallback={null}>
            <ProviderConnectDialog
              userId={bootstrap.user?.id}
              harness={connectHarness}
              onClose={() => setConnectHarness(null)}
              onConnected={() => {
                setConnectHarness(null);
                setRefreshToken((n) => n + 1);
                onSaved();
              }}
            />
          </Suspense>
        )}
      </div>
    </Popover>
  );
}
