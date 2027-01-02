import { Suspense, useRef, useState, type ReactNode } from "react";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Textarea } from "../../components/ui/textarea";
import { Icon } from "../../components/Icon";
import { ModelSelector } from "../../components/ModelSelector";
import { SettingsConfirmation } from "../../components/SettingsConfirmation";
import { routeUrl } from "../../shared/api";
import { useResource } from "../use-resource";
import { FallbackModels } from "./FallbackModels";
import { interactiveReplyInstructions } from "../../shared/reply-cards";
import {
  asksForNativeHarness,
  sameFallbackModel,
  type NativeHarnessKind,
} from "../../shared/harness";
import { BOT_LIMITS, limitMessage } from "../../shared/limits";
import type { ProviderAccountsOverview } from "../../shared/provider-accounts";
import { NativeSelect } from "../../components/ui/native-select";
import type { Bootstrap, Bot, ModelCatalog } from "../../shared/types";
import { ProviderConnectDialog } from "../panels";
import { harnessChoices, type BotForm } from "../harness";

/** The row that opens a `<details className="group">`, with a chevron so it reads as openable. */
export function DisclosureSummary({ children }: { children: ReactNode }) {
  return (
    <summary className="flex min-h-[44px] cursor-pointer list-none items-center gap-3 rounded-lg font-semibold [&::-webkit-details-marker]:hidden">
      {children}
      <Icon
        name="chevron"
        size={16}
        className="ml-auto text-muted-text group-open:rotate-90 motion-safe:transition-transform"
      />
    </summary>
  );
}

export function DescriptionField({
  form,
  setForm,
  label = "Description",
  placeholder,
}: {
  form: BotForm;
  setForm: (form: BotForm) => void;
  label?: string;
  placeholder?: string;
}) {
  return (
    <label htmlFor="assistant-description">
      <span id="assistant-description-label">{label}</span>
      <Textarea
        id="assistant-description"
        aria-labelledby="assistant-description-label"
        rows={2}
        maxLength={BOT_LIMITS.description}
        placeholder={placeholder}
        value={form.description}
        onChange={(e) => setForm({ ...form, description: e.target.value })}
      />
    </label>
  );
}

export function SharingField({
  form,
  setForm,
}: {
  form: BotForm;
  setForm: (form: BotForm) => void;
}) {
  return (
    <>
      <label className="checkbox-label">
        <Input
          type="checkbox"
          checked={form.shared}
          onChange={(e) => setForm({ ...form, shared: e.target.checked })}
        />{" "}
        Shared with your household
      </label>
      <p className="muted">
        {form.shared
          ? "This assistant has one shared model. Provider and model changes are visible to both people."
          : "Only you see a personal assistant in WildBots."}
      </p>
    </>
  );
}

/** Simple view leaves the harness out while there is nothing to choose between. */
const offersHarness = (bootstrap: Bootstrap, saved: string | undefined) =>
  bootstrap.preferences.presentation === "advanced" ||
  harnessChoices(bootstrap.harnesses, saved).filter((choice) => choice.available).length >= 2;

/**
 * The harness that runs this assistant's turns. Simple view leaves it out while fewer than two
 * harnesses are available, so nothing new appears there to decide.
 */
export function HarnessField({
  form,
  setForm,
  saved,
  bootstrap,
  disabled,
}: {
  form: BotForm;
  setForm: (form: BotForm) => void;
  /** The harness the assistant runs on now; undefined while creating one. */
  saved: string | undefined;
  bootstrap: Bootstrap;
  disabled: boolean;
}) {
  const choices = harnessChoices(bootstrap.harnesses, saved);
  if (!offersHarness(bootstrap, saved)) return null;
  const chosen = choices.find((choice) => choice.id === form.harness);
  const note =
    chosen && !chosen.available
      ? chosen.reason || `${chosen.label} is not available on this server.`
      : saved && form.harness !== saved
        ? "Switching starts a fresh session on the new harness. The chat history stays."
        : "The agent that runs this assistant's turns. Each harness offers its own models.";
  return (
    <div className="harness-setting">
      <label htmlFor="assistant-harness">
        <span id="assistant-harness-label">Harness</span>
        <NativeSelect
          id="assistant-harness"
          aria-labelledby="assistant-harness-label"
          aria-describedby="assistant-harness-note"
          value={form.harness ?? ""}
          disabled={disabled}
          onChange={(event) => setForm({ ...form, harness: event.target.value })}
        >
          {choices.map((choice) => (
            <option key={choice.id} value={choice.id} disabled={!choice.available}>
              {choice.available ? choice.label : `${choice.label} · not set up`}
            </option>
          ))}
        </NativeSelect>
      </label>
      <p className="muted" id="assistant-harness-note">
        {note}
      </p>
    </div>
  );
}

/** Instructions, harness and model, shared by creation's second step and the Behavior section. */
export function BehaviorFields({
  form,
  setForm,
  busy,
  profile,
  savedHarness,
  existingCredential,
  fallbackDefault,
  fallbackCount,
  bootstrap,
  refreshToken: externalRefreshToken = 0,
  onModelChange,
  onFavoritesSaved,
}: {
  form: BotForm;
  setForm: (form: BotForm) => void;
  busy: boolean;
  profile: string | undefined;
  /** The harness the assistant runs on now; undefined while creating one. */
  savedHarness: string | undefined;
  existingCredential?: Bot["credential"];
  fallbackDefault?: Bot["fallbackDefault"];
  fallbackCount?: Bot["fallbackCount"];
  bootstrap: Bootstrap;
  /** Increment from parent (e.g. after inline credential_required recovery) to refresh the catalog. */
  refreshToken?: number;
  onModelChange: () => void;
  onFavoritesSaved: () => void;
}) {
  const [connectHarness, setConnectHarness] = useState<NativeHarnessKind | null>(null);
  const [refreshToken, setRefreshToken] = useState(0);
  const [catalog, setCatalog] = useState<ModelCatalog>();
  const harnessChanged = Boolean(form.harness && savedHarness && form.harness !== savedHarness);
  const isNative = asksForNativeHarness(form.harness);
  const nativeAccountsAvailable =
    isNative &&
    Boolean(bootstrap.harnesses?.some((entry) => entry.id === form.harness && entry.available));

  const overview = useResource<ProviderAccountsOverview>(
    bootstrap.harnesses?.length || form.fallbacks?.length
      ? routeUrl("GET /provider-accounts", {})
      : null,
    { deps: [refreshToken, externalRefreshToken] },
  );
  const accounts = overview.data?.accounts ?? [];
  const matchingAccounts = nativeAccountsAvailable
    ? accounts.filter((account) => account.harnesses.includes(form.harness as NativeHarnessKind))
    : [];
  const selectedAccount =
    matchingAccounts.find((account) => account.id === form.credentialId) ??
    (existingCredential && existingCredential.id === form.credentialId ? existingCredential : null);

  const showsHarness = offersHarness(bootstrap, savedHarness);
  const showsAccount = isNative && (matchingAccounts.length > 0 || !!existingCredential);
  const chosenHarness = harnessChoices(bootstrap.harnesses, savedHarness).find(
    (choice) => choice.id === form.harness,
  );
  const needsAttention =
    harnessChanged ||
    chosenHarness?.available === false ||
    (!!selectedAccount && selectedAccount.state !== "connected");

  const instructionsLimitNote = limitMessage(
    "Instructions are",
    form.instructions.length,
    BOT_LIMITS.instructions,
  );
  const instructionsOver = form.instructions.length > BOT_LIMITS.instructions;

  return (
    <>
      <label htmlFor="assistant-instructions">
        <span id="assistant-instructions-label">Instructions</span>
        <Textarea
          id="assistant-instructions"
          aria-labelledby="assistant-instructions-label"
          aria-invalid={instructionsOver || undefined}
          aria-describedby={instructionsLimitNote ? "assistant-instructions-limit" : undefined}
          rows={7}
          value={form.instructions}
          onChange={(e) => setForm({ ...form, instructions: e.target.value })}
          placeholder="How should this assistant help?"
        />
      </label>
      {instructionsLimitNote && (
        <p
          id="assistant-instructions-limit"
          className={instructionsOver ? "form-error" : "muted"}
          role={instructionsOver ? "alert" : "status"}
        >
          {instructionsLimitNote}
        </p>
      )}
      <div className="interactive-replies-setting">
        <Button
          type="button"
          disabled={busy || form.instructions.includes(interactiveReplyInstructions)}
          onClick={() =>
            setForm({
              ...form,
              instructions: `${form.instructions.trim()}\n\n${interactiveReplyInstructions}`.trim(),
            })
          }
        >
          {form.instructions.includes(interactiveReplyInstructions)
            ? "Interactive replies enabled"
            : "Enable interactive replies"}
        </Button>
        <p className="muted">
          Adds instructions for checklists, itineraries and calendar proposals.
          {/* A new assistant has nothing saved yet; Create applies everything at once. */}
          {profile !== undefined && " Save changes to apply them."}
        </p>
      </div>
      <ModelSelector
        value={{
          provider: form.provider || "",
          model: form.model,
          ...(form.harness ? { harness: form.harness } : {}),
        }}
        {...(profile !== undefined ? { profile } : {})}
        {...(!harnessChanged ? { scope: "all" as const } : {})}
        {...(harnessChanged && form.harness !== undefined ? { harness: form.harness } : {})}
        {...(savedHarness !== undefined ? { currentHarness: savedHarness } : {})}
        {...(form.credentialId !== undefined ? { credentialId: form.credentialId } : {})}
        shared={form.shared}
        refreshToken={refreshToken + externalRefreshToken}
        favorites={bootstrap.preferences.modelFavorites || []}
        disabled={busy || !bootstrap.capabilities.botConfiguration.supported}
        unavailableReason={(choice) =>
          form.fallbacks?.some((target) => sameFallbackModel(target, choice))
            ? "Already in the fallback order"
            : undefined
        }
        onCatalog={(loaded) => {
          setCatalog(loaded);
          if (harnessChanged && loaded.providers.length > 0) {
            const currentStillValid = loaded.providers.some((provider) =>
              provider.models.some((model) => model.id === form.model && model.available),
            );
            if (!currentStillValid) {
              const eligible = (model: { id: string; available: boolean }) =>
                model.available &&
                !form.fallbacks?.some((target) =>
                  sameFallbackModel(target, { harness: form.harness, model: model.id }),
                );
              const firstProvider = loaded.providers.find((provider) =>
                provider.models.some(eligible),
              );
              const firstModel = firstProvider?.models.find(eligible);
              if (firstProvider && firstModel) {
                setForm({
                  ...form,
                  provider: firstProvider.id,
                  model: firstModel.id,
                  ...(firstProvider.connection?.accountId
                    ? { credentialId: firstProvider.connection.accountId }
                    : {}),
                });
              }
            }
          }
        }}
        onChange={({ provider, model, harness: chosenHarness }) => {
          const matched = catalog?.providers.find(
            (entry) =>
              (entry.id === provider || entry.aliases?.includes(provider)) &&
              (!chosenHarness || !entry.harness || entry.harness === chosenHarness),
          );
          setForm({
            ...form,
            provider,
            model,
            ...(chosenHarness ? { harness: chosenHarness } : {}),
            ...(matched?.connection?.accountId
              ? { credentialId: matched.connection.accountId }
              : {}),
          });
          onModelChange();
        }}
        onFavoritesSaved={onFavoritesSaved}
        onConnectProvider={(targetHarness) => setConnectHarness(targetHarness)}
      />
      {bootstrap.harnesses?.length ||
      form.fallbacks !== undefined ||
      fallbackDefault !== undefined ? (
        <FallbackModels
          context={{
            kind: "assistant",
            form,
            bootstrap,
            fallbackCount,
            onFavoritesSaved,
            hiddenOrder: !!profile && fallbackDefault !== undefined && form.fallbacks === undefined,
          }}
          fallbackDefault={fallbackDefault}
          overview={overview}
          disabled={busy || !bootstrap.capabilities.botConfiguration.supported}
          onChange={(fallbacks) => {
            setForm({ ...form, fallbacks });
            onModelChange();
          }}
          onConnected={() => {
            setRefreshToken((n) => n + 1);
            onFavoritesSaved();
          }}
        />
      ) : null}
      {(showsHarness || showsAccount) && (
        // Closed unless something here needs attention, so a problem is never hidden.
        <details className="advanced-fields group" open={needsAttention}>
          <DisclosureSummary>Advanced</DisclosureSummary>
          <HarnessField
            form={form}
            setForm={(next) => {
              if (next.harness !== form.harness) {
                const { credentialId: _, ...rest } = next;
                setForm(rest);
              } else {
                setForm(next);
              }
            }}
            saved={savedHarness}
            bootstrap={bootstrap}
            disabled={busy || !bootstrap.capabilities.botConfiguration.supported}
          />
          {showsAccount && (
            <div className="harness-setting">
              <label htmlFor="assistant-model-account">
                <span id="assistant-model-account-label">Model account</span>
                <NativeSelect
                  id="assistant-model-account"
                  aria-labelledby="assistant-model-account-label"
                  value={form.credentialId ?? ""}
                  disabled={busy || !bootstrap.capabilities.botConfiguration.supported}
                  onChange={(event) => {
                    const value = event.target.value;
                    if (value) {
                      setForm({ ...form, credentialId: value });
                    } else {
                      const { credentialId: _, ...rest } = form;
                      setForm(rest);
                    }
                    onModelChange();
                  }}
                >
                  <option value="">Default available account</option>
                  {existingCredential &&
                    !matchingAccounts.some((account) => account.id === existingCredential.id) && (
                      <option value={existingCredential.id}>
                        {existingCredential.label} ({existingCredential.state.replace("_", " ")})
                      </option>
                    )}
                  {matchingAccounts.map((account) => (
                    <option key={account.id} value={account.id}>
                      {account.label}
                      {account.scope === "household" ? " · Household" : " · Personal"}
                      {account.state !== "connected" ? ` (${account.state.replace("_", " ")})` : ""}
                    </option>
                  ))}
                </NativeSelect>
              </label>
              <p className="muted">
                {selectedAccount
                  ? `Using ${selectedAccount.label} (${selectedAccount.state.replace("_", " ")}).`
                  : "Choose which connected account runs turns for this assistant."}
              </p>
            </div>
          )}
        </details>
      )}
      {connectHarness && (
        <Suspense fallback={null}>
          <ProviderConnectDialog
            userId={bootstrap.user?.id}
            harness={connectHarness}
            forAssistant={form.shared ? "shared" : "personal"}
            onClose={() => setConnectHarness(null)}
            onConnected={(account) => {
              setConnectHarness(null);
              setRefreshToken((n) => n + 1);
              if (account.harnesses[0]) {
                setForm({ ...form, harness: account.harnesses[0], credentialId: account.id });
              }
              onFavoritesSaved();
            }}
          />
        </Suspense>
      )}
    </>
  );
}

export function DeleteBot({
  bot,
  busy,
  supported,
  remove,
}: {
  bot: Bot;
  busy: boolean;
  supported: boolean;
  remove: () => void;
}) {
  const [confirm, setConfirm] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  return (
    <>
      <Button
        ref={trigger}
        className="danger"
        disabled={busy || !supported}
        onClick={() => setConfirm(true)}
      >
        Delete assistant
      </Button>
      {confirm && (
        <SettingsConfirmation
          title={`Delete ${bot.name}?`}
          detail="This deletes the assistant and removes its settings and memory from WildBots."
          confirmLabel="Yes, delete"
          cancelLabel="Keep assistant"
          danger
          busy={busy}
          fallbackFocus={() =>
            trigger.current && !trigger.current.disabled
              ? trigger.current
              : document.getElementById("assistant-settings-title")
          }
          onCancel={() => setConfirm(false)}
          onConfirm={() => {
            setConfirm(false);
            remove();
          }}
        />
      )}
    </>
  );
}

export function SaveProgress({ state, label }: { state?: "saving" | "saved"; label: string }) {
  return state === "saving" ? (
    <>
      <Icon name="spinner" className="spin" size={16} />
      Saving…
    </>
  ) : state === "saved" ? (
    <>
      <Icon name="check" size={16} />
      Saved
    </>
  ) : (
    <>{label}</>
  );
}
