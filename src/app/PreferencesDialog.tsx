import { Dialog } from "../components/ui/dialog";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { TimeField } from "../components/TimeField";
import { SaveRefusal, type Refusal } from "./SaveRefusal";
import { NativeSelect } from "../components/ui/native-select";
import { useEffect, useId, useRef, useState } from "react";
import type { ReactNode, RefObject } from "react";
import { useCloseRequest, type SheetClose } from "./close-request";
import type { Bootstrap, Bot, Preferences } from "../shared/types";
import { Avatar } from "../components/Avatar";
import { Icon } from "../components/Icon";
import type { IconName } from "../components/Icon";
import { OfflineDictationSetup } from "../components/VoiceControls";
import { NotificationSettings } from "../components/DeviceNotifications";
import type { useDeviceNotifications } from "../components/use-device-notifications";
import { useFinePointer, type InstallEvent } from "./use-browser";
import {
  addSection,
  checkSectionName,
  moveSection,
  newSectionId,
  sectionLimit,
  sectionNameLimit,
  removeSection,
  renameSection,
  sectionOf,
  setFollowing,
  setSectionBots,
} from "./preferences-editing";
import type { Section } from "./preferences-editing";
import { PREFERENCE_FIELDS, type PreferenceField } from "./preference-queue";
import type { EditPreferences } from "./use-preference-edits";
import { SettingsConfirmation } from "../components/SettingsConfirmation";
import { hasUnsyncedContent } from "./storage";
import { SignOutUnconfirmed } from "./account-change";
import { MacSettings } from "./MacSettings";
import { Loading, ProviderAccountsPanel, SignedInDevicesPanel } from "./panels";
import { initials } from "./AccountMenu";
import { formatCombo, shortcuts } from "./shortcuts";

type Page =
  | { kind: "main" }
  | { kind: "accounts" }
  | { kind: "following" }
  | { kind: "devices" }
  | { kind: "section"; id: string };
type Commit = (
  edit: (value: Preferences) => Preferences,
  chosen: readonly PreferenceField[],
) => void;
const assistants = (count: number) => (count === 1 ? "1 assistant" : `${count} assistants`);

/** Account and app settings as grouped rows, opened from the home screen's account button. */
export function PreferencesDialog({
  boot,
  editPreferences,
  saveRefusal,
  notifications,
  installEvent,
  notice,
  destination,
  onClose,
  onSignOut,
  unsynced,
  onComputer,
  onIntegrations,
  onChooseMain,
  onShortcuts,
  closer,
}: {
  boot: Bootstrap;
  destination?:
    | { kind: "accounts" }
    | { kind: "following" }
    | { kind: "section"; id: string }
    | { kind: "signout" };
  editPreferences: EditPreferences;
  /** Why the last preferences save was refused; its change has already left the screen. */
  saveRefusal?: Refusal | null;
  notifications: ReturnType<typeof useDeviceNotifications>;
  installEvent: InstallEvent | null;
  notice: string;
  onClose: () => void;
  onSignOut: () => Promise<void>;
  unsynced?: boolean;
  onComputer: () => void;
  onIntegrations?: () => void;
  onChooseMain?: () => void;
  onShortcuts: () => void;
  /** Where this sheet offers its own close to the app. See close-request.ts. */
  closer?: RefObject<SheetClose | null>;
}) {
  const prefs = boot.preferences;
  // The edit shows at once; a refusal reaches the person through `saveRefusal`.
  const commit = (...args: Parameters<EditPreferences>) => void editPreferences(...args);
  const finePointer = useFinePointer();
  const bots = boot.bots;
  // A control's update names the fields it set, so its save carries them whatever the queue holds.
  const save = (update: Partial<Pick<Preferences, PreferenceField>>) =>
    commit(
      (value) => ({ ...value, ...update }),
      PREFERENCE_FIELDS.filter((field) => field in update),
    );
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const notify = (update: Partial<NonNullable<Preferences["notifications"]>>) =>
    commit(
      (value) => ({
        ...value,
        notifications: { timezone, batchMinutes: 0, ...value.notifications, ...update },
      }),
      ["notifications"],
    );
  const [quietError, setQuietError] = useState("");
  const fieldId = useId();
  // Sign out from the profile menu or the palette opens straight to its confirmation.
  const signOutLabel = "Sign out";
  const [confirmSignOut, setConfirmSignOut] = useState(destination?.kind === "signout");
  const [signingOut, setSigningOut] = useState(false);
  const [signOutError, setSignOutError] = useState("");
  const warn = confirmSignOut && (unsynced || hasUnsyncedContent(boot.user.id));
  const confirmLogout = async () => {
    if (signingOut) return;
    setSignOutError("");
    setSigningOut(true);
    try {
      await onSignOut();
    } catch (error) {
      setSignOutError(
        error instanceof SignOutUnconfirmed
          ? "Couldn’t confirm sign-out. Reconnect and try again."
          : "You’re still signed in. Try again.",
      );
    } finally {
      setSigningOut(false);
    }
  };
  const changeQuietTime = (field: "quietStart" | "quietEnd", value: string) => {
    const other =
      field === "quietStart" ? prefs.notifications?.quietEnd : prefs.notifications?.quietStart;
    if (value === other) {
      setQuietError("Start and end times can't match.");
      return false;
    }
    setQuietError("");
    notify({ [field]: value });
    return true;
  };
  // Following and each home section open as their own page in the sheet, like a phone's settings.
  const [page, setPage] = useState<Page>(
    destination && destination.kind !== "signout" ? destination : { kind: "main" },
  );
  const section =
    page.kind === "section" ? prefs.sections.find((item) => item.id === page.id) : undefined;
  const shown: Page = page.kind === "section" && !section ? { kind: "main" } : page;
  const body = useRef<HTMLDivElement>(null);
  const opener = useRef<string | null>(null);
  const beforeLeave = useRef<(() => boolean) | null>(null);
  const close = () => {
    if (beforeLeave.current?.() !== false) onClose();
  };
  // The app closes the sheet the same way, as when a notification is tapped: a section name being
  // typed is kept, and one that cannot be kept stays on screen with its reason.
  useCloseRequest(closer, (onStay) => {
    if (signingOut || beforeLeave.current?.() === false) onStay();
    else onClose();
  });
  const go = (next: Page) => {
    if (beforeLeave.current?.() === false) return;
    opener.current =
      next.kind === "main" ? (page.kind === "section" ? `section:${page.id}` : page.kind) : null;
    setPage(next);
  };
  const firstPage = useRef(true);
  useEffect(() => {
    if (firstPage.current) {
      firstPage.current = false;
      return;
    }
    if (body.current) body.current.scrollTop = 0;
    // Back on the main page, the row that opened the page keeps focus; a new page starts at its title.
    const row =
      opener.current &&
      body.current?.querySelector<HTMLElement>(`[data-opens="${CSS.escape(opener.current)}"]`);
    (row || document.getElementById("settings-title"))?.focus();
  }, [shown.kind, section?.id]);
  const title =
    shown.kind === "accounts"
      ? "Model accounts"
      : shown.kind === "following"
        ? "Following"
        : shown.kind === "devices"
          ? "Signed-in devices"
          : shown.kind === "section"
            ? section!.name
            : "Settings";
  return (
    <Dialog
      initialFocus={destination?.kind === "signout" ? "#settings-signout" : "#settings-title"}
      className="settings-sheet"
      aria-labelledby="settings-title"
      onClose={() => {
        // Chromium can force a native close after repeated Escape presses. Always
        // clear the parent's panel state; an invalid local name keeps its saved value.
        beforeLeave.current?.();
        onClose();
      }}
      onCancel={(event) => {
        event.preventDefault();
        if (shown.kind === "main") return close();
        go({ kind: "main" });
      }}
    >
      <header className="sheet-header">
        {shown.kind === "main" ? (
          <Button type="button" className="sheet-close" aria-label="Close settings" onClick={close}>
            <Icon name="close" />
          </Button>
        ) : (
          <Button
            type="button"
            className="sheet-close"
            aria-label="Back to settings"
            onClick={() => go({ kind: "main" })}
          >
            <Icon name="back" />
          </Button>
        )}
        <h2 id="settings-title" tabIndex={-1}>
          {title}
        </h2>
      </header>
      <div className="sheet-body" ref={body}>
        <SaveRefusal refusal={saveRefusal} />
        {shown.kind === "accounts" ? (
          <Loading>
            <ProviderAccountsPanel userId={boot.user.id} />
          </Loading>
        ) : shown.kind === "following" ? (
          <FollowingPage preferences={prefs} bots={bots} commit={commit} />
        ) : shown.kind === "devices" ? (
          <Loading>
            <SignedInDevicesPanel key={boot.user.id} />
          </Loading>
        ) : shown.kind === "section" ? (
          <SectionPage
            key={section!.id}
            preferences={prefs}
            bots={bots}
            section={section!}
            commit={commit}
            beforeLeave={beforeLeave}
            onDeleted={() => setPage({ kind: "main" })}
          />
        ) : (
          <>
            <div className="settings-group settings-account flex items-center gap-3.5 px-4 py-3.5 [&_small]:text-[0.8125rem] [&_small]:text-muted-text [&_small]:[overflow-wrap:anywhere] [&_strong]:text-base">
              <span
                className="account-avatar grid h-12 w-12 shrink-0 place-items-center overflow-hidden rounded-full bg-accent-soft font-[650] text-brand [&_img]:h-full [&_img]:w-full [&_img]:object-cover"
                aria-hidden="true"
              >
                {boot.user.picture ? (
                  <img src={boot.user.picture} alt="" referrerPolicy="no-referrer" />
                ) : (
                  initials(boot.user.name)
                )}
              </span>
              <span className="row-text">
                <strong>{boot.user.name}</strong>
                <small>{boot.user.email}</small>
              </span>
            </div>

            {onChooseMain && (
              <div className="settings-group">
                <NavRow
                  icon="star"
                  label="Main assistant"
                  detail={
                    bots.find((bot) => bot.id === prefs.mainBotId)?.name ||
                    "Choose a personal assistant for check-ins and morning brief"
                  }
                  onClick={onChooseMain}
                />
              </div>
            )}

            <MacSettings key={boot.user.id} />

            <h3 className="settings-heading">Display</h3>
            <div className="settings-group">
              <label className="settings-row" htmlFor={`${fieldId}-theme`}>
                <span className="row-label">Appearance</span>
                <NativeSelect
                  id={`${fieldId}-theme`}
                  value={prefs.theme}
                  onChange={(event) => save({ theme: event.target.value as Preferences["theme"] })}
                >
                  <option value="system">Follow device</option>
                  <option value="light">Light</option>
                  <option value="dark">Dark</option>
                </NativeSelect>
              </label>
              <label className="settings-row" htmlFor={`${fieldId}-chat-style`}>
                <span className="row-label">Chat style</span>
                <NativeSelect
                  id={`${fieldId}-chat-style`}
                  value={prefs.chatStyle ?? "bubbles"}
                  onChange={(event) =>
                    save({ chatStyle: event.target.value as "bubbles" | "classic" })
                  }
                >
                  <option value="bubbles">Bubbles</option>
                  <option value="classic">Classic</option>
                </NativeSelect>
              </label>
              <label className="settings-row" htmlFor={`${fieldId}-own-bubble`}>
                <span className="row-label">Your messages</span>
                <NativeSelect
                  id={`${fieldId}-own-bubble`}
                  value={prefs.ownBubble ?? "tint"}
                  onChange={(event) => save({ ownBubble: event.target.value as "tint" | "solid" })}
                >
                  <option value="tint">Tinted</option>
                  <option value="solid">Solid color</option>
                </NativeSelect>
              </label>
              <Switch
                label="Advanced details"
                detail="Reasoning, tool inputs and the model menu"
                checked={prefs.presentation === "advanced"}
                onChange={(checked) => save({ presentation: checked ? "advanced" : "simple" })}
              />
              <label className="settings-row" htmlFor={`${fieldId}-start-page`}>
                <span className="row-label">Start page</span>
                <NativeSelect
                  id={`${fieldId}-start-page`}
                  value={prefs.startPage || (prefs.defaultBotId ? "assistant" : "today")}
                  onChange={(event) =>
                    save({ startPage: event.target.value as "today" | "assistant" })
                  }
                >
                  <option value="today">Today</option>
                  <option value="assistant">Assistant</option>
                </NativeSelect>
              </label>
              <label className="settings-row">
                <span className="row-label">Open by default</span>
                <NativeSelect
                  value={prefs.defaultBotId || ""}
                  onChange={(event) => {
                    const nextBotId = event.target.value;
                    commit(
                      (value) => {
                        if (nextBotId) return { ...value, defaultBotId: nextBotId };
                        const { defaultBotId: _removed, ...rest } = value;
                        return rest;
                      },
                      ["defaultBotId"],
                    );
                  }}
                >
                  <option value="">First assistant</option>
                  {bots.map((bot) => (
                    <option value={bot.id} key={bot.id}>
                      {bot.name}
                    </option>
                  ))}
                </NativeSelect>
              </label>
              {/* Reachable everywhere; the key hint only where a keyboard is likely. */}
              <NavRow
                icon="keyboard"
                label="Keyboard shortcuts"
                {...(finePointer
                  ? { detail: `Press ${formatCombo(shortcuts.palette)} for the command palette` }
                  : {})}
                onClick={onShortcuts}
              />
            </div>

            <OfflineDictationSetup />
            <h3 className="settings-heading">Notifications</h3>
            <div className="settings-group">
              <div className="settings-row settings-notifications block [&_.notification-settings]:m-0 [&_.notification-settings]:border-0 [&_.notification-settings]:bg-transparent [&_.notification-settings]:p-0 [&_.notification-settings-header]:flex [&_.notification-settings-header]:items-center [&_.notification-settings-header]:justify-between [&_.notification-settings-header]:gap-3 [&_.notification-settings-header_h3]:m-0 [&_.notification-settings-header_h3]:text-[0.9375rem] [&_.notification-settings-header_h3]:font-normal [&_.notification-settings_p]:mt-1.5 [&_.notification-settings_p]:mb-0 [&_.notification-settings_p]:text-xs [&_.notification-settings_.notification-toggle]:m-0 [&_.notification-settings_.notification-toggle]:flex-row [&_.notification-settings_.notification-toggle]:items-center [&_.notification-settings_.notification-toggle]:gap-2.5 [&_.notification-settings_.notification-toggle]:text-[0.8125rem] [&_.notification-settings_.notification-toggle]:text-muted-text [&_.notification-settings.is-blocked_.notification-toggle]:text-attention [&_.notification-settings.is-blocked_input:disabled]:opacity-100 [&_.notification-toggle_input]:before:hidden">
                {(() => {
                  const testBotId = prefs.mainBotId || bots[0]?.id;
                  return (
                    <NotificationSettings
                      notifications={notifications}
                      title="This device"
                      {...(testBotId !== undefined ? { testBotId } : {})}
                    />
                  );
                })()}
              </div>
            </div>
            <h3 className="settings-heading">Notifications on all your devices</h3>
            <div className="settings-group">
              <div className="notification-batching block [&_.settings-footnote]:mx-4 [&_.settings-footnote]:mt-0 [&_.settings-footnote]:mb-2.5">
                <label className="settings-row" htmlFor={`${fieldId}-batching`}>
                  <span className="row-label">Batching</span>
                  <NativeSelect
                    id={`${fieldId}-batching`}
                    value={prefs.notifications?.batchMinutes || 0}
                    onChange={(event) => notify({ batchMinutes: Number(event.target.value) })}
                  >
                    <option value={0}>As updates arrive</option>
                    <option value={5}>Every 5 minutes</option>
                    <option value={15}>Every 15 minutes</option>
                    <option value={60}>Hourly</option>
                  </NativeSelect>
                </label>
                <p className="settings-footnote">Decisions and failures skip batching.</p>
              </div>
              {bots.length > 0 && (
                <NavRow
                  icon="bell"
                  label={
                    prefs.followBots.some((id) => bots.some((bot) => bot.id === id))
                      ? `Following ${assistants(bots.filter((bot) => prefs.followBots.includes(bot.id)).length)}`
                      : "Not following any assistants"
                  }
                  detail="Choose whose activity you want to follow"
                  opens="following"
                  onClick={() => go({ kind: "following" })}
                />
              )}
              <Switch
                label="Quiet hours"
                checked={!!prefs.notifications?.quietStart}
                onChange={(checked) => {
                  setQuietError("");
                  save({
                    notifications: {
                      timezone,
                      batchMinutes: prefs.notifications?.batchMinutes || 0,
                      ...(checked ? { quietStart: "22:00", quietEnd: "07:00" } : {}),
                    },
                  });
                }}
              />
              {prefs.notifications?.quietStart && (
                <>
                  <label className="settings-row" htmlFor={`${fieldId}-quiet-start`}>
                    <span className="row-label">From</span>
                    <TimeField
                      id={`${fieldId}-quiet-start`}
                      aria-invalid={!!quietError}
                      aria-describedby={quietError ? "quiet-hours-error" : undefined}
                      value={prefs.notifications.quietStart}
                      retryKey={prefs.notifications.quietEnd ?? ""}
                      onCommit={(value) => changeQuietTime("quietStart", value)}
                    />
                  </label>
                  <label className="settings-row" htmlFor={`${fieldId}-quiet-end`}>
                    <span className="row-label">Until</span>
                    <TimeField
                      id={`${fieldId}-quiet-end`}
                      aria-invalid={!!quietError}
                      aria-describedby={quietError ? "quiet-hours-error" : undefined}
                      value={prefs.notifications.quietEnd ?? ""}
                      retryKey={prefs.notifications.quietStart}
                      onCommit={(value) => changeQuietTime("quietEnd", value)}
                    />
                  </label>
                  {quietError && (
                    <p
                      id="quiet-hours-error"
                      className="quiet-hours-error mx-4 mt-0 mb-3 text-[0.8125rem] text-danger"
                      role="alert"
                    >
                      {quietError}
                    </p>
                  )}
                </>
              )}
            </div>
            <p className="settings-footnote">These apply wherever you get notifications.</p>
            {prefs.notifications?.quietStart && (
              <p className="settings-footnote">
                Times are in {prefs.notifications.timezone}. During quiet hours, alerts wait until
                the end, except security alerts.
              </p>
            )}

            <h3 className="settings-heading">Home sections</h3>
            <SectionList
              preferences={prefs}
              bots={bots}
              commit={commit}
              onOpen={(id) => go({ kind: "section", id })}
            />

            <h3 className="settings-heading">Advanced</h3>
            <div className="settings-group">
              <NavRow
                icon="model"
                label="Model accounts"
                detail="Codex, Claude Code, and provider API keys"
                opens="accounts"
                onClick={() => go({ kind: "accounts" })}
              />
              <NavRow
                icon="computer"
                label="Computer"
                detail="Shared desktop and terminal"
                onClick={onComputer}
              />
              {onIntegrations && (
                <NavRow
                  icon="plug"
                  label="Integrations & MCP"
                  detail="Custom MCP servers, OAuth, and API keys"
                  onClick={onIntegrations}
                />
              )}
            </div>

            <div className="settings-group">
              {installEvent && (
                <Button
                  type="button"
                  className="settings-row"
                  onClick={() => void installEvent.prompt()}
                >
                  <Icon name="download" size={18} />
                  <span className="row-label">Install app</span>
                </Button>
              )}
              <NavRow
                icon="devices"
                label="Signed-in devices"
                detail="Sign out a lost or old phone or computer"
                opens="devices"
                onClick={() => go({ kind: "devices" })}
              />
              <Button
                id="settings-signout"
                type="button"
                className="settings-row danger"
                disabled={notifications.busy}
                onClick={() => setConfirmSignOut(true)}
              >
                <span className="row-label">{signOutLabel}</span>
              </Button>
            </div>
            {notice && (
              <p className="settings-footnote" role="status">
                {notice}
              </p>
            )}
            <footer className="settings-footer grid justify-items-center gap-1.5 pt-2.5 pb-2 text-muted-text [&_small]:text-xs [&_strong]:text-[1.0625rem] [&_strong]:text-ink">
              <span
                className="brand-mark h-[44px] w-[44px] rounded-[14px] text-[36px] leading-[38px]"
                aria-hidden="true"
              >
                w.
              </span>
              <strong>WildBots</strong>
            </footer>
          </>
        )}
      </div>
      {confirmSignOut && (
        <SettingsConfirmation
          title={`${signOutLabel}?`}
          detail={
            warn
              ? "Unsynced work on this browser will be cleared. Drafts, Brain dump notes, pending messages and form answers without another copy may be lost."
              : "You will need to sign in again to use this workspace."
          }
          error={signOutError}
          confirmLabel={signingOut ? "Signing out…" : signOutLabel}
          cancelLabel={warn ? "Back to work" : "Stay signed in"}
          danger
          blockDismiss={signingOut}
          busy={notifications.busy || signingOut}
          fallbackFocus="#settings-signout"
          onCancel={() => {
            setSignOutError("");
            setConfirmSignOut(false);
            if (warn) close();
          }}
          onConfirm={() => void confirmLogout()}
        />
      )}
    </Dialog>
  );
}

function NavRow({
  icon,
  label,
  detail,
  badge,
  opens,
  onClick,
}: {
  icon: IconName;
  label: string;
  detail?: string;
  badge?: ReactNode;
  opens?: string;
  onClick: () => void;
}) {
  return (
    <Button type="button" className="settings-row" data-opens={opens} onClick={onClick}>
      <span className="row-icon">
        <Icon name={icon} size={18} />
        {badge}
      </span>
      <span className="row-text">
        <span className="row-label">{label}</span>
        {detail && <small>{detail}</small>}
      </span>
      <Icon name="chevron" size={16} className="row-chevron" />
    </Button>
  );
}

function Switch({
  label,
  detail,
  checked,
  onChange,
}: {
  label: string;
  detail?: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  const id = useId();
  return (
    <label className="settings-row" htmlFor={id}>
      <span className="row-text">
        <span className="row-label">{label}</span>
        {detail && <small>{detail}</small>}
      </span>
      <Input
        id={id}
        type="checkbox"
        role="switch"
        aria-checked={checked}
        className="switch"
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
      />
    </label>
  );
}

/** One row of a multi-select list: the assistant, and a check on the right. */
function BotChoice({
  bot,
  detail,
  checked,
  onChange,
}: {
  bot: Bot;
  detail?: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label className="settings-row bot-choice">
      <span aria-hidden="true">
        <Avatar avatar={bot.avatar} size={30} name={bot.name} reducedMotion />
      </span>
      <span className="row-text">
        <span className="row-label">{bot.name}</span>
        {detail && <small>{detail}</small>}
      </span>
      <Input
        type="checkbox"
        className="choice-check"
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
      />
    </label>
  );
}

function FollowingPage({
  preferences,
  bots,
  commit,
}: {
  preferences: Preferences;
  bots: Bot[];
  commit: Commit;
}) {
  return (
    <>
      <p className="settings-intro">
        Get a notification for every reply and update from these assistants. Shared tasks already
        notify the people in them.
      </p>
      <div className="settings-group" role="group" aria-label="Assistants you follow">
        {bots.map((bot) => (
          <BotChoice
            key={bot.id}
            bot={bot}
            checked={preferences.followBots.includes(bot.id)}
            onChange={(checked) =>
              commit((value) => setFollowing(value, bot.id, checked), ["followBots"])
            }
          />
        ))}
      </div>
    </>
  );
}

/** The sections on home, in order, with one field to add another. */
function SectionList({
  preferences,
  bots,
  commit,
  onOpen,
}: {
  preferences: Preferences;
  bots: Bot[];
  commit: Commit;
  onOpen: (id: string) => void;
}) {
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const field = useRef<HTMLInputElement>(null);
  const { sections } = preferences;
  const members = (section: Section) => {
    const known = section.botIds.filter((id) => bots.some((bot) => bot.id === id));
    const pinned = known.filter(
      (id) => id === preferences.mainBotId || preferences.favorites.includes(id),
    ).length;
    return known.length ? (
      <>
        {assistants(known.length)}
        {pinned > 0 && (
          <>
            {" "}
            ·{" "}
            <span className="section-pinned-count whitespace-nowrap">
              {pinned === known.length ? "All pinned" : `${pinned} pinned`}
            </span>
          </>
        )}
      </>
    ) : (
      "No assistants yet"
    );
  };
  return (
    <>
      <div className="settings-group">
        {sections.map((section, index) => (
          <div className="settings-row section-row gap-0 py-0 pr-2 pl-0" key={section.id}>
            <Button
              type="button"
              className="section-open flex min-h-[inherit] min-w-0 flex-1 items-center gap-3 rounded-none border-0 py-2.5 pr-3 pl-4 text-left text-inherit hover:enabled:bg-[color-mix(in_srgb,var(--accent-soft)_45%,transparent)]"
              data-opens={`section:${section.id}`}
              onClick={() => onOpen(section.id)}
            >
              <span className="row-icon">
                <Icon name="folder" size={18} />
              </span>
              <span className="row-text">
                <span className="row-label">{section.name}</span>
                <small>{members(section)}</small>
              </span>
              <Icon name="chevron" size={16} className="row-chevron" />
            </Button>
            {sections.length > 1 && (
              <span className="section-order flex gap-0.5 border-l border-line pl-1 [&_.icon-button]:h-9 [&_.icon-button]:w-9 coarse:[&_.icon-button]:h-[44px] coarse:[&_.icon-button]:w-[44px] phone:[&_.icon-button]:h-[44px] phone:[&_.icon-button]:w-[44px]">
                <Button
                  type="button"
                  className="icon-button"
                  aria-label={`Move ${section.name} up`}
                  title="Move up"
                  disabled={index === 0}
                  onClick={() =>
                    commit((value) => moveSection(value, section.id, -1), ["sections"])
                  }
                >
                  <Icon name="chevron-up" size={16} />
                </Button>
                <Button
                  type="button"
                  className="icon-button"
                  aria-label={`Move ${section.name} down`}
                  title="Move down"
                  disabled={index === sections.length - 1}
                  onClick={() => commit((value) => moveSection(value, section.id, 1), ["sections"])}
                >
                  <Icon name="chevron-down" size={16} />
                </Button>
              </span>
            )}
          </div>
        ))}
        {/* Add stays available: an empty name explains itself instead of leaving a greyed-out button. */}
        {sections.length < sectionLimit ? (
          <form
            className="settings-row section-add"
            onSubmit={(event) => {
              event.preventDefault();
              if (preferences.sections.length >= sectionLimit) {
                setError(`You can have up to ${sectionLimit} sections.`);
                return;
              }
              const checked = checkSectionName(preferences, name);
              if ("error" in checked) {
                setError(checked.error);
                field.current?.focus();
                return;
              }
              const id = newSectionId();
              commit((value) => addSection(value, checked.name, id), ["sections"]);
              setName("");
              setError("");
            }}
          >
            <span className="row-icon">
              <Icon name="plus" size={18} />
            </span>
            <Input
              ref={field}
              aria-label="New section name"
              aria-invalid={!!error || undefined}
              aria-describedby={error ? "section-add-error" : undefined}
              maxLength={sectionNameLimit}
              value={name}
              placeholder="New section, like Kids"
              onChange={(event) => {
                setName(event.target.value);
                setError("");
              }}
            />
            <Button type="submit" className="primary">
              Add
            </Button>
          </form>
        ) : (
          <p className="settings-row">You have the most sections home can show ({sectionLimit}).</p>
        )}
      </div>
      <p
        className="settings-footnote"
        id={error ? "section-add-error" : undefined}
        role={error ? "alert" : undefined}
      >
        {error ? (
          <span className="form-error">{error}</span>
        ) : (
          "Group assistants on home. Each assistant can be in one section."
        )}
      </p>
    </>
  );
}

/** One section: its name, its assistants as one multi-select, and delete. */
function SectionPage({
  preferences,
  bots,
  section,
  commit,
  beforeLeave: beforeLeaveRef,
  onDeleted,
}: {
  preferences: Preferences;
  bots: Bot[];
  section: Section;
  commit: Commit;
  beforeLeave: RefObject<(() => boolean) | null>;
  onDeleted: () => void;
}) {
  // What the person typed since the field was last in step with the screen, or null. An untouched field shows
  // the screen's name, so another tab's rename shows here, and a sent rename lets go of its text: if it is
  // refused, the field goes back to the name the screen holds, and Back does not send it again.
  const [typed, setTyped] = useState<string | null>(null);
  const name = typed ?? section.name;
  const [error, setError] = useState("");
  const [deleting, setDeleting] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  const changed = typed !== null && typed.trim().replace(/\s+/g, " ") !== section.name;
  const saveName = () => {
    if (!changed) {
      setTyped(null);
      return true;
    }
    const checked = checkSectionName(preferences, name, section.id);
    if ("error" in checked) {
      setError(checked.error);
      field.current?.focus();
      return false;
    }
    commit((value) => renameSection(value, section.id, checked.name), ["sections"]);
    setTyped(null);
    return true;
  };
  useEffect(() => {
    beforeLeaveRef.current = saveName;
    return () => {
      beforeLeaveRef.current = null;
    };
  });
  return (
    <>
      <form
        className="settings-group settings-row section-add section-rename rounded-[20px] [&_input[aria-invalid='true']:focus-visible]:outline-danger"
        onSubmit={(event) => {
          event.preventDefault();
          saveName();
        }}
      >
        <Input
          ref={field}
          aria-label="Section name"
          aria-invalid={!!error || undefined}
          maxLength={sectionNameLimit}
          value={name}
          onChange={(event) => {
            setTyped(event.target.value);
            setError("");
          }}
        />
        {changed && (
          <Button type="submit" className="primary">
            Rename
          </Button>
        )}
      </form>
      {error && (
        <p className="settings-footnote form-error" role="alert">
          {error}
        </p>
      )}
      <div className="section-name-help mx-4 mt-1 mb-3 flex items-center justify-between gap-3 [&_.settings-footnote]:m-0 [&_button]:min-h-[44px] [&_button]:shrink-0 [&_button]:text-[0.8125rem]">
        <p className="settings-footnote">Valid names save with Rename or Back.</p>
        {changed && (
          <Button
            type="button"
            onClick={() => {
              setTyped(null);
              setError("");
              field.current?.focus();
            }}
          >
            Keep original name
          </Button>
        )}
      </div>
      <h3 className="settings-heading">Assistants in {section.name}</h3>
      <div className="settings-group" role="group" aria-label={`Assistants in ${section.name}`}>
        {bots.map((bot) => {
          const elsewhere = sectionOf(preferences, bot.id);
          const isMain = preferences.mainBotId === bot.id;
          const choiceDetail = [
            elsewhere && elsewhere.id !== section.id ? `In ${elsewhere.name}` : undefined,
            isMain
              ? "Main assistant · Pinned on home"
              : preferences.favorites.includes(bot.id)
                ? "Pinned on home"
                : undefined,
          ]
            .filter(Boolean)
            .join(" · ");
          return (
            <BotChoice
              key={bot.id}
              bot={bot}
              checked={section.botIds.includes(bot.id)}
              {...(choiceDetail ? { detail: choiceDetail } : {})}
              onChange={(checked) =>
                commit(
                  (value) => {
                    const current =
                      value.sections.find((item) => item.id === section.id)?.botIds ?? [];
                    return setSectionBots(
                      value,
                      section.id,
                      checked ? [...current, bot.id] : current.filter((id) => id !== bot.id),
                    );
                  },
                  ["sections"],
                )
              }
            />
          );
        })}
      </div>
      <p className="settings-footnote">
        Choosing an assistant that is in another section moves it here.
      </p>
      <div className="settings-group">
        <Button type="button" className="settings-row danger" onClick={() => setDeleting(true)}>
          <span className="row-label">Delete section</span>
        </Button>
      </div>
      <p className="settings-footnote">Its assistants stay on home, under More assistants.</p>
      {deleting && (
        <SettingsConfirmation
          title={`Delete ${section.name}?`}
          detail="Its assistants stay on home, under More assistants."
          confirmLabel="Delete section"
          cancelLabel="Keep section"
          danger
          busy={false}
          fallbackFocus={() => field.current}
          onCancel={() => setDeleting(false)}
          onConfirm={() => {
            commit((value) => removeSection(value, section.id), ["sections"]);
            onDeleted();
          }}
        />
      )}
    </>
  );
}
