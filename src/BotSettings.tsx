import { preparePortrait } from "./portrait-upload";
import { Dialog, SETTINGS_ROWS_CLASS } from "./components/ui/dialog";
import { Button } from "./components/ui/button";
import { CloseButton } from "./components/ui/close-button";
import { Suspense, useEffect, useRef, useState, type RefObject, type SubmitEvent } from "react";
import { stayAlso, useCloseRequest, type SheetClose } from "./app/close-request";
import type { NativeHarnessKind } from "./shared/harness";
import type { Avatar as AvatarConfig, Bootstrap, Bot } from "./shared/types";
import { formatModelSlugName } from "./shared/model-name";
import { defaultHarness, harnessLabel, harnessOf, type BotForm } from "./app/harness";
import { ProviderConnectDialog } from "./app/panels";
import { asksForNativeHarness, sameFallbackModel } from "./shared/harness";
import { api, ApiError, request } from "./client-api";
import { routeUrl, type ApiResponse } from "./shared/api";
import { BOT_LIMITS } from "./shared/limits";
import { useAction } from "./app/use-action";
import { useMobile } from "./app/use-browser";
import { useCatalogDraft } from "./app/use-catalog-draft";
import { useResource } from "./app/use-resource";
import { FormMessage } from "./components/ui/form-message";
import { SaveRefusal, type Refusal } from "./app/SaveRefusal";
import { Icon } from "./components/Icon";
import { defaultAvatar } from "./components/Avatar";
import type { EditPreferences } from "./app/use-preference-edits";
import { SaveProgress } from "./app/bot-settings/BotFields";
import { CreateBotLookStep, CreateBotRoleStep } from "./app/bot-settings/CreateBotSteps";
import { ProfileSection } from "./app/bot-settings/ProfileSection";
import { BehaviorSection } from "./app/bot-settings/BehaviorSection";
import { AccessSection } from "./app/bot-settings/AccessSection";
import {
  AutomationSection,
  MemoryLearningSection,
} from "./app/bot-settings/AutomationMemorySections";
import {
  SettingsConfirmations,
  type SettingsConfirmationState,
  type SettingsPlace,
} from "./app/bot-settings/SettingsConfirmations";
import type { SettingsTab } from "./app/view";

const settingsSections: readonly { id: SettingsTab; label: string }[] = [
  { id: "profile", label: "Profile" },
  { id: "behavior", label: "Behavior" },
  { id: "access", label: "Access" },
  { id: "automation", label: "Automation" },
  { id: "memory", label: "Memory & learning" },
];
const sectionLabel = (id: SettingsTab) =>
  settingsSections.find((section) => section.id === id)!.label;

/**
 * A lean roster row lacks some fields, so each one has a safe default. A missing bot takes the first
 * one's model and the first harness the server offers.
 */
function formFromBot(bot: Bot | null, boot: Bootstrap): BotForm {
  const modelSource = bot?.model ? bot : boot.bots[0];
  return {
    harness: bot ? harnessOf(bot) : defaultHarness(boot),
    name: bot?.name || "",
    description: bot?.description || "",
    instructions: bot?.instructions || "",
    model: modelSource?.model || "",
    ...(modelSource?.provider !== undefined ? { provider: modelSource.provider } : {}),
    ...(bot?.credential?.id ? { credentialId: bot.credential.id } : {}),
    ...(bot?.fallbacks !== undefined ? { fallbacks: bot.fallbacks } : {}),
    shared: bot?.shared ?? true,
    ...(bot?.enabledMcpServers !== undefined ? { enabledMcpServers: bot.enabledMcpServers } : {}),
  };
}

const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);

function introducedDuplicate(form: BotForm, baseline: BotForm) {
  if (sameFallbackModel(form, baseline) && same(form.fallbacks, baseline.fallbacks)) return false;
  return form.fallbacks?.some((target) => sameFallbackModel(form, target));
}

function changedFields(form: BotForm, baseline: BotForm) {
  const { harness, fallbacks, ...fields } = form;
  return {
    ...fields,
    ...(harness !== undefined && harness !== baseline.harness ? { harness } : {}),
    ...(fallbacks !== undefined && !same(fallbacks, baseline.fallbacks) ? { fallbacks } : {}),
  };
}

function LoadedBotSettings({
  bot,
  bootstrap,
  initialTab,
  onClose,
  onSaved,
  onCreated,
  personal = false,
  onDeleted,
  onOpenRoutine,
  onOpenDetails,
  editPreferences,
  saveRefusal,
  loading,
  closer,
}: {
  loading?: { error: string; retry(): void } | undefined;
  /** Where this sheet offers its own close to the app. See close-request.ts. */
  closer?: RefObject<SheetClose | null> | undefined;
  bot: Bot | "new";
  bootstrap: Bootstrap;
  initialTab?: SettingsTab | undefined;
  onClose: () => void;
  onSaved: () => void;
  personal?: boolean | undefined;
  /** Called once a new assistant exists, so the app can open its conversation. */
  onCreated?: ((botId: string) => void) | undefined;
  onDeleted?: ((botId: string) => (() => void) | void) | undefined;
  onOpenRoutine?: ((botId: string, routineId: string) => void) | undefined;
  onOpenDetails?: (() => void) | undefined;
  /** Saves this person's preferences, for "Show runs in chat". */
  editPreferences?: EditPreferences | undefined;
  /** Why the last preferences save was refused; its change has already left the screen. */
  saveRefusal?: Refusal | null | undefined;
}) {
  // Creating saves the assistant and then its avatar. Once it exists, this same sheet edits it,
  // so an avatar that failed to save is still here to retry.
  const [created, setCreated] = useState<Bot | null>(null);
  const existing = created ?? (bot === "new" ? null : bot);
  const [step, setStep] = useState<"look" | "role">("look");
  const [avatarFailure, setAvatarFailure] = useState("");
  const compactSettings = useMobile();
  const validInitialTab = settingsSections.some((section) => section.id === initialTab)
    ? (initialTab as SettingsTab)
    : undefined;
  const [tab, setTab] = useState<SettingsTab>(validInitialTab ?? "profile");
  // On a phone the sheet opens on the section list; wider layouts always show a section.
  const [atIndex, setAtIndex] = useState(!validInitialTab);
  const showingIndex = compactSettings && atIndex;
  const section: SettingsTab | null = existing && !showingIndex ? tab : null;
  const [memoryDirty, setMemoryDirty] = useState(false);
  const [memorySaving, setMemorySaving] = useState(false);
  const [routineDirty, setRoutineDirty] = useState(false);
  const [confirmation, setConfirmation] = useState<SettingsConfirmationState | null>(null);
  const advanced = bootstrap.preferences.presentation === "advanced";

  // What the form and avatar last matched on the server; saves move it forward.
  const [baseline, setBaseline] = useState<{ form: BotForm; avatar: AvatarConfig }>(() => ({
    form: {
      ...formFromBot(existing, bootstrap),
      ...(!existing && personal ? { shared: false } : {}),
    },
    avatar: existing?.avatar || defaultAvatar,
  }));
  const savedName = baseline.form.name || existing?.name || "";
  const [form, setForm] = useState<BotForm>(baseline.form);
  const [avatar, setAvatar] = useState<AvatarConfig>(baseline.avatar);

  // The dialog stays mounted while detail loads; only authoritative detail seeds the form.
  const wasLoading = useRef(!!loading);
  useEffect(() => {
    if (loading) {
      wasLoading.current = true;
      return;
    }
    if (!wasLoading.current || !existing) return;
    wasLoading.current = false;
    const loadedForm = formFromBot(existing, bootstrap);
    setBaseline({ form: loadedForm, avatar: existing.avatar || defaultAvatar });
    setForm(loadedForm);
    setAvatar(existing.avatar || defaultAvatar);
  }, [loading, existing, bootstrap]);

  const actions = useAction();
  const { busy, error, notice, setError, setNotice } = actions;
  const skillsDraft = useCatalogDraft("skills", {
    botId: existing?.id,
    active: section === "behavior",
    supported: bootstrap.capabilities.skills.supported,
    report: setError,
  });
  const formDirty = !same(form, baseline.form);
  // An avatar whose first save failed still needs saving, even when it matches the default.
  const avatarDirty = !same(avatar, baseline.avatar) || !!avatarFailure;
  // Everything the one Save changes button sends. Memory and routines keep their own Save.
  const configDirty = formDirty || avatarDirty || skillsDraft.staged;
  const unsaved = configDirty || memoryDirty || routineDirty;
  const portraitIncomplete = avatar.mode === "portrait" && !avatar.src;

  // Derive active confirmation so clearing dirty state dismisses stale discard/section prompts without effects.
  const activeConfirmation: SettingsConfirmationState | null =
    confirmation?.kind === "discard" && !unsaved
      ? null
      : confirmation?.kind === "memory" && !memoryDirty
        ? null
        : confirmation?.kind === "routine" && !routineDirty
          ? null
          : confirmation;
  const confirmDiscard = activeConfirmation?.kind === "discard";
  const setConfirmDiscard = (show: boolean) =>
    setConfirmation((current) =>
      show ? { kind: "discard" } : current?.kind === "discard" ? null : current,
    );
  const setPendingMemoryPlace = (place: SettingsPlace | null) =>
    setConfirmation((current) =>
      place ? { kind: "memory", place } : current?.kind === "memory" ? null : current,
    );
  const setPendingRoutinePlace = (place: SettingsPlace | null) =>
    setConfirmation((current) =>
      place ? { kind: "routine", place } : current?.kind === "routine" ? null : current,
    );
  const setConfirmModel = (message: string | null) =>
    setConfirmation((current) =>
      message ? { kind: "model", message } : current?.kind === "model" ? null : current,
    );
  const setConfirmPersonal = (show: boolean) =>
    setConfirmation((current) =>
      show ? { kind: "personal" } : current?.kind === "personal" ? null : current,
    );

  const keepEditing = useRef<HTMLButtonElement>(null);
  const beforePrompt = useRef<HTMLElement | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (!confirmDiscard) return;
    beforePrompt.current = document.activeElement as HTMLElement | null;
    keepEditing.current?.focus();
  }, [confirmDiscard]);
  // The prompt unmounts its own focused button, so focus goes back to where the reader was.
  const resumeEditing = () => {
    const target = beforePrompt.current;
    setConfirmDiscard(false);
    (target?.isConnected && dialog.current?.contains(target)
      ? target
      : dialog.current?.querySelector<HTMLElement>("#assistant-settings-title")
    )?.focus();
  };
  // Escape and the close button both land here, so nothing is discarded without asking.
  const requestClose = () =>
    memorySaving ? undefined : unsaved ? setConfirmDiscard(true) : onClose();
  // The app asks too, as when a notification is tapped: the same question, and if the person keeps
  // editing, whatever asked does not go ahead. Saving clears the question the same way.
  const stay = useRef<(() => void) | null>(null);
  useCloseRequest(closer, (onStay) => {
    if (memorySaving) return onStay();
    if (!unsaved) return onClose();
    stay.current = stayAlso(stay.current, onStay);
    setConfirmDiscard(true);
  });
  useEffect(() => {
    if (confirmDiscard || !stay.current) return;
    const kept = stay.current;
    stay.current = null;
    kept();
  }, [confirmDiscard]);

  const routinesResource = useResource(
    existing && section === "automation" && bootstrap.capabilities.routines.supported
      ? routeUrl("GET /routines", {})
      : null,
    { load: (_, signal) => request("GET /routines", { signal }) },
  );
  const routines = (routinesResource.data || []).filter(
    (routine) => routine.botId === existing?.id,
  );
  const [personalConfirmed, setPersonalConfirmed] = useState(false);
  const [connectHarness, setConnectHarness] = useState<NativeHarnessKind | null>(null);
  const [catalogRefresh, setCatalogRefresh] = useState(0);
  const shownError = error || routinesResource.error;
  const [portraitUploading, setPortraitUploading] = useState(false);
  const portraitNotice = section === "profile" && notice?.startsWith("Portrait ") ? notice : "";
  const portraitNextStep = bootstrap.capabilities.uploads?.supported
    ? "Upload a portrait before saving."
    : "Portraits are unavailable. Choose Character.";
  // The banner sits above the fold on phones, so the save button reports its own progress.
  const [saving, setSaving] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const savedTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(savedTimer.current), []);
  const progress = (key: string) =>
    saving === key ? "saving" : saved === key ? "saved" : undefined;
  const errorBanner = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (shownError) errorBanner.current?.scrollIntoView?.({ block: "nearest" });
  }, [shownError]);
  // Each creation step, each section, and the created assistant's first view start at the top.
  useEffect(() => {
    dialog.current?.querySelector(".settings-content")?.scrollTo?.(0, 0);
  }, [step, created, tab, showingIndex]);
  // Focus moves to the name only once Profile, which holds it, has rendered.
  const [focusName, setFocusName] = useState(0);
  useEffect(() => {
    if (focusName) dialog.current?.querySelector<HTMLInputElement>("#assistant-name")?.focus();
  }, [focusName]);

  const run = (action: () => Promise<unknown>, success = "Saved", key?: string) =>
    actions.run(
      async () => {
        if (key) {
          setSaving(key);
          setSaved(null);
          clearTimeout(savedTimer.current);
        }
        try {
          await action();
        } finally {
          if (key) setSaving(null);
        }
        if (key) {
          setSaved(key);
          savedTimer.current = setTimeout(
            () => setSaved((current) => (current === key ? null : current)),
            2500,
          );
        }
        onSaved();
      },
      {
        success,
        onError: (cause) => {
          if (cause instanceof ApiError && cause.code === "private_confirmation_required") {
            setConfirmPersonal(true);
            return null;
          }
          if (cause instanceof ApiError && cause.code === "main_share_confirmation_required") {
            setConfirmation({ kind: "main" });
            return null;
          }
          if (cause instanceof ApiError && cause.code === "credential_required") {
            setConnectHarness((form.harness ?? existing?.harness ?? "codex") as NativeHarnessKind);
            return null;
          }
          if (cause instanceof ApiError && cause.confirmRequired) {
            setConfirmModel(cause.message);
            return null;
          }
          return undefined;
        },
      },
    );

  const createBot = (submitted: BotForm, confirmed: boolean) =>
    actions.run(
      async () => {
        setSaving("config");
        let savedBot: Bot;
        try {
          savedBot = await request("POST /bots", {
            body: { ...submitted, confirmModel: confirmed },
          });
          setConfirmModel(null);
        } finally {
          setSaving(null);
        }
        onCreated?.(savedBot.id);
        const chosen = avatar;
        // Portraits are stored with the assistant, so a portrait is added once it exists.
        const portraitNext = chosen.mode === "portrait" && !chosen.src;
        let failure = "";
        if (!portraitNext) {
          try {
            await request("PUT /bots/:id/avatar", { params: { id: savedBot.id }, body: chosen });
          } catch (e) {
            failure = (e as Error).message || "The avatar could not be saved.";
          }
        }
        onSaved();
        if (!failure && !portraitNext) return onClose();
        const nextForm: BotForm = {
          ...submitted,
          ...savedBotFields(savedBot),
        };
        setCreated(savedBot);
        setForm(nextForm);
        setBaseline({ form: nextForm, avatar: savedBot.avatar || defaultAvatar });
        setTab("profile");
        setAtIndex(false);
        if (failure) setAvatarFailure(failure);
        else setNotice(`${savedBot.name} is ready. Upload its portrait here, then save it.`);
      },
      {
        onError: (cause) => {
          if (cause instanceof ApiError && cause.code === "credential_required") {
            setConnectHarness((submitted.harness ?? "codex") as NativeHarnessKind);
            return null;
          }
          if (cause instanceof ApiError && cause.confirmRequired) {
            setConfirmModel(cause.message);
            return null;
          }
          return undefined;
        },
      },
    );

  /**
   * Saves every unsaved part of the configuration in turn. Each part that saves becomes its new
   * baseline, so after a failure, saving again sends only what is still unsaved.
   */
  const saveChanges = (confirmed = false, personal = personalConfirmed, mainCleared = false) => {
    if (loading) return;
    if (introducedDuplicate(form, baseline.form)) {
      if (existing && section !== "behavior") go("behavior");
      setError("Choose a fallback different from the primary model.");
      return;
    }
    if (!existing) return createBot(form, confirmed);
    if (!configDirty || portraitIncomplete) return;
    const submitted = form;
    // Save changes sits outside the Profile form, so its required name is checked here.
    if (formDirty && !submitted.name.trim()) {
      // Moving to Profile clears messages, so the reason is set after it.
      if (section !== "profile") go("profile");
      setError("Give your assistant a name.");
      setFocusName((count) => count + 1);
      return;
    }
    personal = personal && !submitted.shared;
    if (
      formDirty &&
      !submitted.shared &&
      !(existing.shared === false && existing.ownerId) &&
      !personal
    ) {
      setConfirmPersonal(true);
      return;
    }
    // Sharing your main assistant ends it being main and turns off its check-ins and morning brief, so that needs a yes too.
    if (
      formDirty &&
      submitted.shared &&
      existing.shared === false &&
      bootstrap.preferences.mainBotId === existing.id &&
      !mainCleared
    ) {
      setConfirmation({ kind: "main" });
      return;
    }
    setConfirmPersonal(false);
    setPersonalConfirmed(personal);
    const chosenAvatar = avatar;
    const atomicNativeSkills =
      formDirty && skillsDraft.staged && asksForNativeHarness(submitted.harness);
    return run(
      async () => {
        if (formDirty) {
          await request("PATCH /bots/:id", {
            params: { id: existing.id },
            body: {
              ...changedFields(submitted, baseline.form),
              ...(atomicNativeSkills ? { enabledSkills: skillsDraft.selectedIds } : {}),
              confirmModel: confirmed,
              ...(personal ? { confirmPrivate: true } : {}),
              ...(mainCleared ? { confirmMainCleared: true } : {}),
            },
          });
          setConfirmModel(null);
          setBaseline((current) => ({ ...current, form: submitted }));
          if (atomicNativeSkills) skillsDraft.commitBaseline();
        }
        if (avatarDirty) {
          await request("PUT /bots/:id/avatar", {
            params: { id: existing.id },
            body: chosenAvatar,
          });
          setBaseline((current) => ({ ...current, avatar: chosenAvatar }));
          setAvatarFailure("");
        }
        if (skillsDraft.staged && !atomicNativeSkills) await skillsDraft.save(existing.id);
      },
      !formDirty
        ? "Saved"
        : submitted.shared
          ? "Changes saved for both household members."
          : "Assistant saved.",
      "config",
    );
  };

  const uploadPortrait = async (file: File | undefined) => {
    if (!file || !existing) return;
    setPortraitUploading(true);
    try {
      await run(async () => {
        const data = new FormData();
        data.append("file", await preparePortrait(file));
        // Multipart, so the mapped route is posted with a form body instead of through request().
        const result = await api<ApiResponse<"POST /bots/:id/uploads">>(
          routeUrl("POST /bots/:id/uploads", { id: existing.id }),
          { method: "POST", body: data },
        );
        setAvatar({
          mode: "portrait",
          src: result.url || `/api/files/${encodeURIComponent(result.id)}`,
          origin: "uploaded",
        });
      }, "Portrait ready to save.");
    } finally {
      setPortraitUploading(false);
    }
  };

  const unavailable = (key: "botConfiguration" | "skills" | "routines" | "uploads") =>
    bootstrap.capabilities[key] && !bootstrap.capabilities[key].supported ? (
      <p className="capability-note">
        {bootstrap.capabilities[key].reason || "This capability is unavailable on this server."}
      </p>
    ) : null;
  const focusTitle = () =>
    dialog.current?.querySelector<HTMLElement>("#assistant-settings-title")?.focus();
  const go = (place: SettingsPlace, discardSection = false) => {
    if (memorySaving) return;
    const current: SettingsPlace = showingIndex ? "index" : tab;
    if (current === "memory" && place !== current && memoryDirty && !discardSection) {
      setPendingMemoryPlace(place);
      return;
    }
    if (current === "automation" && place !== current && routineDirty && !discardSection) {
      setPendingRoutinePlace(place);
      return;
    }
    if (place === "index") setAtIndex(true);
    else {
      setTab(place);
      setAtIndex(false);
    }
    setError("");
    setNotice("");
    // A phone replaces the whole view, so focus starts again at its heading.
    if (compactSettings) requestAnimationFrame(focusTitle);
  };

  const modelSummary =
    existing?.modelName || (form.model ? formatModelSlugName(form.model) : "No model chosen");
  const savedHarness = baseline.form.harness;
  const summaries: Record<SettingsTab, string> = {
    profile: form.shared ? "Shared with your household" : "Personal",
    behavior: savedHarness ? `${harnessLabel(savedHarness)} · ${modelSummary}` : modelSummary,
    access: "Logins and MCP servers",
    automation: "Scheduled routines",
    memory: "What it remembers and learns",
  };
  const mcpServers = [
    ...new Set([...(existing?.availableMcpServers ?? []), ...(form.enabledMcpServers ?? [])]),
  ].sort();
  // Profile and Behavior always offer Save; elsewhere, the phone's section list included, it appears
  // once there is something to save, so leaving a section never hides unsaved changes.
  const saveBarShown =
    !!existing && (section === "profile" || section === "behavior" || configDirty);
  const submitChanges = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    void saveChanges();
  };

  return (
    <Dialog
      ref={dialog}
      fallbackFocus={() =>
        [".chat-identity", ".bot-rail [aria-label='Settings']", "[aria-label='Back to assistants']"]
          .map((selector) => document.querySelector<HTMLElement>(selector))
          .find((control) => control && !control.closest("[inert]")) ?? null
      }
      className="settings-dialog max-h-[calc(100dvh-30px)] w-[640px] max-w-[calc(100vw-max(15px,env(safe-area-inset-left))-max(15px,env(safe-area-inset-right)))] overflow-clip rounded-[20px] border border-line bg-surface p-0 text-ink shadow-[0_25px_100px_#0004] open:flex open:flex-col backdrop:bg-[#101a1480] backdrop:backdrop-blur-[3px] phone:max-h-[calc(100dvh-max(10px,env(safe-area-inset-top))-max(10px,env(safe-area-inset-bottom)))] phone:max-w-[calc(100vw-max(15px,env(safe-area-inset-left))-max(15px,env(safe-area-inset-right)))] phone:rounded-2xl phone:[&_button]:min-h-[44px] [&>header]:relative [&>header]:z-[1] [&>header]:flex [&>header]:shrink-0 [&>header]:items-center [&>header]:gap-3 [&>header]:bg-surface [&>header]:px-[26px] [&>header]:pt-6 [&>header]:pb-3.5 phone:[&>header]:p-5 [&>header>div]:min-w-0 [&>header>div]:flex-1 [&>header>div]:[overflow-wrap:anywhere] [&_.catalog-editor+.catalog-editor]:mt-6 [&_.checkbox-label]:min-h-[44px] [&_.settings-section+.settings-section]:mt-7 [&_.settings-section+.settings-section]:border-t [&_.settings-section+.settings-section]:border-line [&_.settings-section+.settings-section]:pt-6 [&_.settings-section>h2]:mt-0 [&_.settings-section>h2]:mb-3 [&_.settings-section>h2]:text-lg [&_h2]:m-0"
      aria-labelledby="assistant-settings-title"
      onCancel={(event) => {
        if (memorySaving) {
          event.preventDefault();
          return;
        }
        if (!unsaved) return onClose();
        event.preventDefault();
        setConfirmDiscard(true);
      }}
      onClose={() => {
        // Closing and reopening in one pass, as Strict Mode does, queues an event for a dialog that is open.
        if (dialog.current?.open) return;
        if (memorySaving) {
          dialog.current?.showModal();
          return;
        }
        // A second Escape can close the dialog without a cancelable event, so put it back.
        if (!unsaved) return onClose();
        dialog.current?.showModal();
        setConfirmDiscard(true);
      }}
    >
      <header>
        {/* A phone's section goes back to the list, in the place where the list closes. */}
        {existing && compactSettings && !atIndex && !loading ? (
          <Button
            className="icon-button settings-back"
            aria-label="All settings"
            disabled={memorySaving}
            onClick={() => go("index")}
          >
            <Icon name="back" />
          </Button>
        ) : (
          <CloseButton
            label="Close assistant settings"
            onClick={requestClose}
            disabled={memorySaving}
          />
        )}
        <div>
          <p className="eyebrow">
            {!existing
              ? `New assistant · Step ${step === "look" ? 1 : 2} of 2`
              : compactSettings && !atIndex
                ? savedName
                : "Assistant settings"}
          </p>
          <h2 id="assistant-settings-title" tabIndex={-1}>
            {!existing
              ? step === "look"
                ? "Name and purpose"
                : "Role and model"
              : compactSettings && !atIndex
                ? sectionLabel(tab)
                : savedName}
          </h2>
        </div>
      </header>
      {loading ? (
        <div className="settings-content settings-load-state flex min-h-0 flex-1 flex-col items-start gap-4 overflow-auto p-[26px] [scroll-padding-bottom:calc(3rem+44px)] phone:p-5 [&>p]:m-0">
          <p role={loading.error ? "alert" : "status"}>
            {loading.error || "Loading assistant settings…"}
          </p>
          {loading.error && (
            <Button
              onClick={() => {
                focusTitle();
                loading.retry();
              }}
            >
              Retry settings
            </Button>
          )}
        </div>
      ) : (
        <>
          {/* Sections need the assistant to exist, so they appear once it does. */}
          {existing && !compactSettings && (
            <nav
              className="settings-tabs relative z-[1] grid min-w-0 shrink-0 grid-cols-[repeat(5,minmax(0,auto))] justify-start gap-0.5 border-b border-line bg-surface px-6 phone:px-3 [&_button]:rounded-none [&_button]:border-0 [&_button]:border-b-2 [&_button]:border-b-transparent [&_button]:px-3 [&_button]:py-3.5 [&_button]:text-sm [&_button]:whitespace-nowrap [&_button[aria-current='page']]:border-b-brand [&_button[aria-current='page']]:text-brand"
              aria-label="Settings sections"
            >
              {settingsSections.map(({ id, label }) => (
                <Button
                  type="button"
                  aria-current={tab === id ? "page" : undefined}
                  key={id}
                  disabled={memorySaving}
                  onClick={() => go(id)}
                >
                  {label}
                </Button>
              ))}
            </nav>
          )}
          <div className="settings-content min-h-0 flex-1 overflow-auto p-[26px] [scroll-padding-bottom:calc(3rem+44px)] phone:p-5 [&>.capability-note]:text-sm [&>.capability-note]:leading-[1.55] [&>.form-error]:text-sm [&>.form-error]:leading-[1.55] [&>.form-notice]:text-sm [&>.form-notice]:leading-[1.55] [&_.muted]:text-sm [&_.muted]:leading-[1.55]">
            {shownError && (
              <FormMessage tone="error" ref={errorBanner}>
                {shownError}
              </FormMessage>
            )}
            {notice && !portraitNotice && <FormMessage tone="notice">{notice}</FormMessage>}
            <SaveRefusal refusal={saveRefusal} />
            <SettingsConfirmations
              confirmation={activeConfirmation}
              existing={existing}
              savedName={savedName}
              bootstrap={bootstrap}
              busy={busy}
              avatarFailure={avatarFailure}
              keepEditingRef={keepEditing}
              dialogRef={dialog}
              onDiscardClose={onClose}
              onResumeEditing={resumeEditing}
              onCancelMemory={() => setPendingMemoryPlace(null)}
              onConfirmMemory={(place) => {
                setPendingMemoryPlace(null);
                setMemoryDirty(false);
                go(place, true);
              }}
              onCancelRoutine={() => setPendingRoutinePlace(null)}
              onConfirmRoutine={(place) => {
                setPendingRoutinePlace(null);
                setRoutineDirty(false);
                go(place, true);
              }}
              onCancelPersonal={() => setConfirmPersonal(false)}
              onConfirmPersonal={() => {
                setConfirmPersonal(false);
                void saveChanges(false, true);
              }}
              onCancelMain={() => setConfirmation(null)}
              onConfirmMain={() => {
                setConfirmation(null);
                void saveChanges(false, personalConfirmed, true);
              }}
              onCancelModel={() => setConfirmModel(null)}
              onConfirmModel={() => {
                setConfirmModel(null);
                void saveChanges(true);
              }}
              onRetryAvatar={() => void saveChanges()}
            />
            {existing && showingIndex && (
              <nav
                aria-label="Settings sections"
                className={`settings-index ${SETTINGS_ROWS_CLASS} [&_.settings-group]:border [&_.settings-group]:border-line [&_.settings-row]:min-h-[60px]`}
              >
                <div className="settings-group">
                  {settingsSections.map(({ id, label }) => (
                    <Button
                      type="button"
                      className="settings-row"
                      key={id}
                      disabled={memorySaving}
                      onClick={() => go(id)}
                    >
                      <span className="row-text">
                        <span className="row-label">{label}</span>
                        <small>{summaries[id]}</small>
                      </span>
                      <Icon name="chevron" size={18} className="row-chevron" />
                    </Button>
                  ))}
                </div>
              </nav>
            )}
            {!existing && step === "look" && (
              <CreateBotLookStep
                form={form}
                setForm={setForm}
                avatar={avatar}
                setAvatar={setAvatar}
                bootstrap={bootstrap}
                unavailable={unavailable("botConfiguration")}
                setError={setError}
                onNext={() => {
                  setStep("role");
                  focusTitle();
                }}
                focusNameInput={() =>
                  dialog.current?.querySelector<HTMLInputElement>("#create-name")?.focus()
                }
              />
            )}
            {!existing && step === "role" && (
              <CreateBotRoleStep
                form={form}
                setForm={setForm}
                busy={busy}
                bootstrap={bootstrap}
                catalogRefresh={catalogRefresh}
                unavailable={unavailable("botConfiguration")}
                onSubmit={submitChanges}
                onBack={() => {
                  setStep("look");
                  setError("");
                  setConfirmModel(null);
                  focusTitle();
                }}
                onModelChange={() => {
                  setConfirmModel(null);
                  setError("");
                }}
                onFavoritesSaved={onSaved}
              />
            )}
            {existing && section === "profile" && (
              <ProfileSection
                existing={existing}
                savedName={savedName}
                form={form}
                setForm={setForm}
                avatar={avatar}
                setAvatar={setAvatar}
                busy={busy}
                bootstrap={bootstrap}
                unavailableConfig={unavailable("botConfiguration")}
                unavailableUploads={unavailable("uploads")}
                onSubmit={submitChanges}
                onUploadPortrait={(file) => void uploadPortrait(file)}
                onVoiceSaved={() => {
                  setNotice("");
                  onSaved();
                }}
                onDelete={() =>
                  void run(async () => {
                    const undo = onDeleted?.(existing.id);
                    try {
                      await request("DELETE /bots/:id", { params: { id: existing.id } });
                    } catch (error) {
                      undo?.();
                      throw error;
                    }
                    onClose();
                  }, "Assistant deleted")
                }
              />
            )}
            {existing && section === "behavior" && (
              <BehaviorSection
                existing={existing}
                form={form}
                setForm={setForm}
                busy={busy}
                savedHarness={savedHarness}
                bootstrap={bootstrap}
                catalogRefresh={catalogRefresh}
                skillsDraft={skillsDraft}
                unavailableConfig={unavailable("botConfiguration")}
                unavailableSkills={unavailable("skills")}
                onSubmit={submitChanges}
                onModelChange={() => {
                  setConfirmModel(null);
                  setError("");
                }}
                onFavoritesSaved={onSaved}
              />
            )}
            {existing && section === "access" && (
              <AccessSection
                existing={existing}
                form={form}
                setForm={setForm}
                busy={busy}
                advanced={advanced}
                bootstrap={bootstrap}
                mcpServers={mcpServers}
              />
            )}
            {existing && section === "automation" && (
              <AutomationSection
                existing={existing}
                routines={routines}
                reload={routinesResource.reload}
                bootstrap={bootstrap}
                actions={actions}
                editPreferences={editPreferences}
                advanced={advanced}
                unavailableRoutines={unavailable("routines")}
                onDirtyChange={setRoutineDirty}
                {...(onOpenRoutine !== undefined ? { onOpenRoutine } : {})}
                {...(onOpenDetails !== undefined ? { onOpenDetails } : {})}
              />
            )}
            {existing && section === "memory" && (
              <MemoryLearningSection
                existing={existing}
                onDirtyChange={setMemoryDirty}
                onSavingChange={setMemorySaving}
              />
            )}
            {saveBarShown && existing && (
              <div className="actions sticky-actions settings-save-actions sticky -bottom-[26px] z-[1] -mx-[26px] mt-0 -mb-[26px] justify-end bg-[linear-gradient(to_bottom,transparent,var(--surface)_30%)] px-[26px] pt-3.5 pb-[18px] phone:-bottom-5 phone:-mx-5 phone:-mb-5 phone:px-5 phone:pt-3.5 phone:pb-4 [&>.primary]:min-h-[44px] [&>.primary]:min-w-[6rem]">
                <p className="avatar-operation" role="status">
                  {portraitUploading ? (
                    <>
                      <Icon name="spinner" className="spin" size={16} />
                      Uploading portrait…
                    </>
                  ) : (
                    portraitNotice || (portraitIncomplete ? portraitNextStep : "")
                  )}
                </p>
                <Button
                  type="button"
                  data-settings-save
                  className="primary with-progress"
                  disabled={
                    busy ||
                    !configDirty ||
                    portraitIncomplete ||
                    !form.model ||
                    form.instructions.length > BOT_LIMITS.instructions ||
                    !bootstrap.capabilities.botConfiguration.supported
                  }
                  onClick={() => void saveChanges()}
                >
                  {(() => {
                    const configProgress = progress("config");
                    return (
                      <SaveProgress
                        {...(configProgress !== undefined ? { state: configProgress } : {})}
                        label="Save changes"
                      />
                    );
                  })()}
                </Button>
              </div>
            )}
          </div>
        </>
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
              setCatalogRefresh((n) => n + 1);
              setForm((current) => ({
                ...current,
                ...(account.harnesses[0] ? { harness: account.harnesses[0] } : {}),
                credentialId: account.id,
              }));
              setNotice(
                `Connected ${account.label}. ${existing ? "Save changes" : "Choose Create"} to finish.`,
              );
              onSaved();
            }}
          />
        </Suspense>
      )}
    </Dialog>
  );
}

function savedBotFields(bot: Bot) {
  return {
    ...(bot.enabledMcpServers !== undefined ? { enabledMcpServers: bot.enabledMcpServers } : {}),
    ...(bot.fallbacks !== undefined ? { fallbacks: bot.fallbacks } : {}),
  };
}

export function BotSettings(props: Parameters<typeof LoadedBotSettings>[0]) {
  const botId = props.bot === "new" ? undefined : props.bot.id;
  const hasConfiguration = props.bot === "new" || typeof props.bot.instructions === "string";
  const detail = useResource<ApiResponse<"GET /bots/:id">>(
    botId && !hasConfiguration ? routeUrl("GET /bots/:id", { id: botId }) : null,
    {
      validate: (value) => {
        if (typeof value.instructions !== "string")
          throw new Error("Assistant settings are incomplete. Try again.");
      },
    },
  );
  const ready = hasConfiguration || detail.data?.id === botId;
  return (
    <LoadedBotSettings
      {...props}
      key={botId ?? "new"}
      bot={detail.data?.id === botId ? detail.data! : props.bot}
      loading={ready ? undefined : { error: detail.error, retry: () => void detail.reload() }}
    />
  );
}
