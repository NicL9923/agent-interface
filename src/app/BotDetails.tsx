import OfflineCopies from "./OfflineCopies";
import { UNATTENDED_HELP, UNATTENDED_LABEL } from "./unattended";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { ActivityState, Bootstrap, Bot } from "../shared/types";
import { excerpt } from "../shared/event-copy";
import { Avatar, stateLabels } from "../components/Avatar";
import { ArtifactsButton } from "../components/Artifacts";
import { Icon } from "../components/Icon";
import { Button } from "../components/ui/button";
import { Dialog } from "../components/ui/dialog";
import { Input } from "../components/ui/input";
import { NativeSelect } from "../components/ui/native-select";
import { TimeField } from "../components/TimeField";
import { When } from "../components/When";
import { formatCombo, shortcuts } from "./shortcuts";
import {
  addSection,
  checkSectionName,
  moveBotToSection,
  newSectionId,
  sectionNameLimit,
  sectionOf,
  setFollowing,
  setPinned,
} from "./preferences-editing";
import type { SavedConversation } from "./storage";
import { conversationContextSummary } from "./transcript-logic";
import type { EditPreferences } from "./use-preference-edits";
import { FormMessage } from "../components/ui/form-message";
import { SaveRefusal, type Refusal } from "./SaveRefusal";
import {
  CHECK_IN_HOURS,
  MORNING_BRIEF_DEFAULT_TIME,
  checkInFrequencyLabel,
  mainEligible,
} from "../shared/main-assistant";
import type { CheckInSettings, MorningBriefSettings, Preferences } from "../shared/types";
import { botSummary } from "./ChatHeader";
import { useMainChange } from "./main-change";

const newSectionValue = "\u0000new";

const sharing = botSummary;

function AllowanceSwitch({
  checked,
  disabled,
  onChange,
}: {
  checked: boolean;
  disabled: boolean;
  onChange: (allow: boolean) => void;
}) {
  const id = useId();
  return (
    <label className="settings-row" htmlFor={id}>
      <span className="row-text">
        <span className="row-label">{UNATTENDED_LABEL}</span>
        <small>{UNATTENDED_HELP}</small>
      </span>
      <Input
        id={id}
        type="checkbox"
        role="switch"
        aria-checked={checked}
        className="switch"
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
      />
    </label>
  );
}

/**
 * One assistant's card, like a contact in a messaging app: who it is, quick actions, what it
 * runs on and when it last spoke, and the per-assistant home and notification choices.
 */
export function BotDetails({
  boot,
  bot,
  avatarState,
  conversation,
  connectionLost,
  startNewSection,
  editPreferences,
  saveRefusal,
  applyPreferences,
  onCheckIns,
  onMorningBrief,
  onSettings,
  onFind,
  onClose,
}: {
  boot: Bootstrap;
  bot: Bot;
  avatarState: ActivityState;
  /** The open conversation, when it is this assistant's; artifacts come from it. */
  conversation: SavedConversation | null;
  connectionLost: boolean;
  /** Opens with the new section field ready, as from the home menu. */
  startNewSection?: boolean;
  editPreferences: EditPreferences;
  /** Why the last preferences save was refused; its change has already left the screen. */
  saveRefusal?: Refusal | null;
  /** Offers making this assistant the main one, or stopping, and applies what the server saved. */
  applyPreferences?: (value: Preferences) => void;
  onCheckIns?: (change: Partial<CheckInSettings>) => Promise<Preferences>;
  onMorningBrief?: (change: Partial<MorningBriefSettings>) => Promise<Preferences>;
  onSettings: (bot: Bot) => void;
  /** Opens this assistant's chat with Find in chat ready. */
  onFind: (botId: string) => void;
  onClose: () => void;
}) {
  const titleId = useId();
  const checkInId = useId();
  const morningBriefId = useId();
  const deliveryTimeId = useId();
  const followId = useId();
  const prefs = boot.preferences;
  // The edit shows at once; a refusal reaches the person through `saveRefusal`.
  const commit = (...args: Parameters<EditPreferences>) => void editPreferences(...args);
  const pinned = prefs.favorites.includes(bot.id);
  const following = prefs.followBots.includes(bot.id);
  const section = sectionOf(prefs, bot.id);
  const [creating, setCreating] = useState(!!startNewSection);
  const [name, setName] = useState("");
  const [nameError, setNameError] = useState("");
  const nameField = useRef<HTMLInputElement>(null);
  // Choosing New section later moves focus to its field; on open, the dialog does.
  const opened = useRef(false);
  useEffect(() => {
    if (opened.current && creating) nameField.current?.focus();
    opened.current = true;
  }, [creating]);
  const ownConversation = conversation?.botId === bot.id ? conversation : null;
  const contextSummary = useMemo(
    () => (ownConversation ? conversationContextSummary(ownConversation) : null),
    [ownConversation],
  );
  const [copiedSession, setCopiedSession] = useState(false);
  const copyTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(copyTimer.current), []);
  const copySessionId = async (id: string) => {
    try {
      await navigator.clipboard.writeText(id);
      setCopiedSession(true);
      clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => setCopiedSession(false), 2000);
    } catch {
      /* Clipboard may be unavailable; the session ID stays selectable. */
    }
  };
  const advanced = prefs.presentation === "advanced";
  // Only your own personal assistant can be your main one; see src/shared/main-assistant.ts.
  const isMain = boot.preferences.mainBotId === bot.id;
  const canBeMain =
    !!applyPreferences && mainEligible(bot, boot.user.id) && (isMain || !bot.topicChannel);
  const main = useMainChange(boot, applyPreferences ?? (() => {}));
  const checkIns = boot.preferences.checkIns;
  const checkingIn = isMain && !!checkIns?.enabled;
  const morningBrief = boot.preferences.morningBrief;
  const briefing = isMain && !!morningBrief?.enabled;
  const [mainBusy, setMainBusy] = useState(false);
  const [mainError, setMainError] = useState("");
  const [moveNotice, setMoveNotice] = useState("");
  const runMain = (work: () => Promise<unknown>): Promise<void> => {
    setMainBusy(true);
    setMainError("");
    return work()
      .then(() => undefined)
      .catch((error: unknown) => {
        setMainError(error instanceof Error ? error.message : "That didn't save. Try again.");
      })
      .finally(() => setMainBusy(false));
  };
  const act = (work: () => Promise<unknown>) => {
    void runMain(work);
  };
  const working = !["idle", "done", "disconnected"].includes(avatarState);
  const create = () => {
    const checked = checkSectionName(prefs, name);
    if ("error" in checked) {
      setNameError(checked.error);
      nameField.current?.focus();
      return;
    }
    const id = newSectionId();
    commit((value) => addSection(value, checked.name, id, bot.id), ["sections"]);
    setCreating(false);
    setName("");
    setNameError("");
  };
  return (
    <>
      <Dialog
        className="settings-sheet bot-details phone:inset-x-2 phone:top-auto phone:bottom-0 phone:max-h-[calc(100dvh-max(10px,env(safe-area-inset-top)))] phone:[padding-bottom:env(safe-area-inset-bottom)] [&_.row-text_small]:text-sm [&_.row-text_small]:leading-[1.5] [&_.section-add]:pt-1.5 [&_.sheet-body]:pb-2 [&_.sheet-body]:[container-type:inline-size] [&_.sheet-header]:min-h-14"
        aria-labelledby={titleId}
        initialFocus={
          startNewSection ? "[aria-label='New section name']" : `#${CSS.escape(titleId)}`
        }
        onCancel={onClose}
        onClose={onClose}
      >
        <header className="sheet-header">
          <Button className="sheet-close" aria-label="Close details" onClick={onClose}>
            <Icon name="close" />
          </Button>
        </header>
        <div className="sheet-body">
          <div className="bot-details-hero grid justify-items-center gap-1.5 px-3 pt-0 pb-[22px] text-center [&_.avatar-wrap]:mb-2.5 [&_h2]:m-0 [&_h2]:text-2xl [&_h2]:outline-none [&_h2]:[overflow-wrap:anywhere] [&_p]:m-0 [&_p]:text-sm [&_p]:text-muted-text [&_p]:[overflow-wrap:anywhere]">
            <Avatar
              avatar={bot.avatar}
              state={avatarState === "done" ? "idle" : avatarState}
              size={88}
              name={bot.name}
              botId={bot.id}
              interactive
            />
            <h2 id={titleId} tabIndex={-1}>
              {bot.name}
            </h2>
            {bot.description && (
              <p className="bot-details-description mt-1.5 text-[0.9375rem] leading-[1.55] text-ink">
                {bot.description}
              </p>
            )}
            <p>{sharing(bot)}</p>
          </div>
          <div
            className="bot-details-actions mb-[22px] grid auto-cols-[minmax(0,1fr)] grid-flow-col gap-2.5 @max-[20rem]:grid-flow-row @max-[20rem]:grid-cols-2 [&>button]:relative [&>button]:flex [&>button]:h-auto [&>button]:min-h-[72px] [&>button]:w-auto [&>button]:flex-col [&>button]:items-center [&>button]:gap-1.5 [&>button]:rounded-2xl [&>button]:border-0 [&>button]:bg-raised [&>button]:px-2 [&>button]:pt-3 [&>button]:pb-2.5 [&>button]:text-sm [&>button]:text-ink [&>button.on]:text-brand [&>button:hover:enabled]:bg-accent-soft [&_.artifacts-button-icon]:relative [&_.artifacts-button-icon]:inline-flex [&_.artifacts-button-icon]:h-[1.625rem] [&_.artifacts-button-icon]:items-center [&_.artifacts-count]:absolute [&_.artifacts-count]:top-0 [&_.artifacts-count]:left-[calc(100%+0.125rem)] [&_.artifacts-count]:min-w-[1.125rem] [&_.artifacts-count]:rounded-full [&_.artifacts-count]:bg-brand [&_.artifacts-count]:px-[0.3125rem] [&_.artifacts-count]:py-[0.0625rem] [&_.artifacts-count]:text-xs [&_.artifacts-count]:font-[650] [&_.artifacts-count]:text-surface [&>button_.icon]:h-[1.625rem] [&>button_.icon]:w-5 [&>button_.icon]:text-brand"
            role="group"
            aria-label="Quick actions"
          >
            {!isMain && (
              <Button
                className={`bot-details-action${pinned ? " on" : ""}`}
                aria-pressed={pinned}
                onClick={() => commit((value) => setPinned(value, bot.id, !pinned), ["favorites"])}
              >
                <Icon name="pin" filled={pinned} />
                {pinned ? "Unpin" : "Pin"}
              </Button>
            )}
            {canBeMain && (
              <Button
                className={`bot-details-action${isMain ? " on" : ""}`}
                aria-pressed={isMain}
                disabled={mainBusy}
                title={
                  isMain
                    ? "Your main assistant. Choose again to stop."
                    : "Make this your main assistant"
                }
                onClick={() => act(() => main.change(isMain ? null : bot.id))}
              >
                <Icon name="star" filled={isMain} />
                {isMain ? "Main" : "Make main"}
              </Button>
            )}
            <Button
              className="bot-details-action"
              title={`Find in chat (${formatCombo(shortcuts.find)})`}
              onClick={() => onFind(bot.id)}
            >
              <Icon name="search" />
              Find
            </Button>
            {ownConversation && (
              <ArtifactsButton
                key={`${boot.user.id}:${bot.id}`}
                bot={bot}
                conversation={ownConversation}
                unavailable={connectionLost}
              />
            )}
            <Button className="bot-details-action" onClick={() => onSettings(bot)}>
              <Icon name="gear" />
              Settings
            </Button>
          </div>
          <OfflineCopies
            key={bot.id}
            bot={bot}
            conversation={ownConversation}
            connected={!connectionLost}
          />
          <dl className="settings-group bot-details-facts m-0 mb-[22px] [&_.settings-row]:grid [&_.settings-row]:min-h-12 [&_.settings-row]:items-start [&_.settings-row]:gap-1.5 [&_.settings-row]:border-b [&_.settings-row]:border-line [&_.settings-row:last-child]:border-b-0 [&_dt]:text-sm [&_dt]:font-semibold [&_dd]:m-0 [&_dd]:grid [&_dd]:min-w-0 [&_dd]:justify-items-start [&_dd]:gap-1 [&_dd]:text-start [&_dd]:text-sm [&_dd]:leading-[1.55] [&_dd]:text-muted-text [&_dd]:[overflow-wrap:anywhere] [&_dd_small]:max-w-full [&_dd_small]:text-sm [&_dd_small]:leading-[1.55] [&_.bot-activity]:!flex [&_.bot-activity]:items-center [&_.bot-activity]:gap-1.5 [&_.bot-activity]:!text-brand [&_.bot-activity]:before:mr-0 [&_.bot-activity.state-failed]:!text-danger [&_.bot-activity.state-blocked]:!text-attention [&_.bot-activity.state-waiting]:!text-muted-text [&_.bot-activity.state-interrupted]:!text-muted-text">
            <div className="settings-row">
              <dt className="row-label">Model</dt>
              <dd>
                {bot.provider
                  ? `${bot.provider} / ${bot.modelName || bot.model}`
                  : bot.modelName || bot.model}
              </dd>
            </div>
            {working && (
              <div className="settings-row">
                <dt className="row-label">Now</dt>
                <dd className={`bot-activity state-${avatarState}`}>{stateLabels[avatarState]}</dd>
              </div>
            )}
            <div className="settings-row">
              <dt className="row-label">Last message</dt>
              <dd>
                {bot.lastMessage?.at ? (
                  <>
                    <When value={bot.lastMessage.at} inline />
                    {bot.lastMessage.text && <small>{excerpt(bot.lastMessage.text)}</small>}
                  </>
                ) : bot.lastMessage?.text ? (
                  <small>{excerpt(bot.lastMessage.text)}</small>
                ) : (
                  "No messages yet"
                )}
              </dd>
            </div>
            {ownConversation && contextSummary && (
              <div className="settings-row bot-details-context">
                <dt className="row-label">This conversation</dt>
                <dd>
                  {contextSummary.loaded === 0 ? (
                    "No messages in this session yet"
                  ) : (
                    <>
                      <span>
                        {contextSummary.earlier > 0
                          ? `${contextSummary.loaded.toLocaleString("en-US")} of ${contextSummary.total.toLocaleString("en-US")} messages loaded`
                          : `${contextSummary.loaded.toLocaleString("en-US")} ${contextSummary.loaded === 1 ? "message" : "messages"}`}
                      </span>
                      {advanced && (
                        <small>
                          ~{contextSummary.words.toLocaleString("en-US")}{" "}
                          {contextSummary.words === 1 ? "word" : "words"} ·{" "}
                          {contextSummary.chars.toLocaleString("en-US")} chars
                          {contextSummary.earlier > 0 ? " in view" : ""}
                        </small>
                      )}
                    </>
                  )}
                  {advanced && ownConversation.sessionId && (
                    <div className="mt-1 flex flex-wrap items-center gap-2 text-xs">
                      <span className="text-muted-text">Session</span>
                      <code className="rounded bg-surface px-1.5 py-0.5 font-mono text-xs text-ink">
                        {ownConversation.sessionId}
                      </code>
                      <Button
                        type="button"
                        className="inline-flex min-h-7 items-center gap-1 px-2 py-0.5 text-xs"
                        onClick={() => void copySessionId(ownConversation.sessionId!)}
                        aria-label={copiedSession ? "Copied session ID" : "Copy session ID"}
                      >
                        <Icon name={copiedSession ? "check" : "copy"} size={13} />
                        {copiedSession ? "Copied" : "Copy"}
                      </Button>
                    </div>
                  )}
                </dd>
              </div>
            )}
          </dl>
          {isMain && onCheckIns && boot.capabilities.routines.supported && (
            <div className="settings-group main-check-ins">
              <label className="settings-row" htmlFor={checkInId}>
                <span className="row-text">
                  <span className="row-label">Check in with me</span>
                  <small>
                    {bot.name} looks over your calendar, email and tasks and messages you only when
                    something needs you. Quiet overnight.
                  </small>
                </span>
                <Input
                  id={checkInId}
                  type="checkbox"
                  role="switch"
                  aria-checked={checkingIn}
                  className="switch"
                  checked={checkingIn}
                  disabled={mainBusy || connectionLost}
                  onChange={(event) => {
                    const enabled = event.target.checked;
                    act(() => onCheckIns({ enabled }));
                  }}
                />
              </label>
              {checkingIn && checkIns && (
                <label className="settings-row">
                  <span className="row-label">How often</span>
                  <NativeSelect
                    value={String(checkIns.everyHours)}
                    disabled={mainBusy || connectionLost}
                    onChange={(event) => {
                      const everyHours = Number(event.target.value);
                      act(() => onCheckIns({ enabled: true, everyHours }));
                    }}
                  >
                    {Array.from(
                      { length: CHECK_IN_HOURS.max - CHECK_IN_HOURS.min + 1 },
                      (_, index) => CHECK_IN_HOURS.min + index,
                    ).map((hours) => (
                      <option key={hours} value={hours}>
                        {checkInFrequencyLabel(hours)}
                      </option>
                    ))}
                  </NativeSelect>
                </label>
              )}
              {checkingIn && checkIns && (
                <AllowanceSwitch
                  checked={checkIns.allowUnattendedActions === true}
                  disabled={mainBusy || connectionLost}
                  onChange={(allowUnattendedActions) =>
                    act(() => onCheckIns({ enabled: true, allowUnattendedActions }))
                  }
                />
              )}
              {onMorningBrief && (
                <>
                  <label className="settings-row" htmlFor={morningBriefId}>
                    <span className="row-text">
                      <span className="row-label">Morning brief</span>
                      <small>
                        {bot.name} prepares a daily summary with ready-to-review drafts and pins it
                        at the top of Today.
                      </small>
                    </span>
                    <Input
                      id={morningBriefId}
                      type="checkbox"
                      role="switch"
                      aria-checked={briefing}
                      className="switch"
                      checked={briefing}
                      disabled={mainBusy || connectionLost}
                      onChange={(event) => {
                        const enabled = event.target.checked;
                        act(() => onMorningBrief({ enabled }));
                      }}
                    />
                  </label>
                  {briefing && (
                    <label className="settings-row" htmlFor={deliveryTimeId}>
                      <span className="row-label">Delivery time</span>
                      <TimeField
                        id={deliveryTimeId}
                        value={morningBrief?.timeOfDay ?? MORNING_BRIEF_DEFAULT_TIME}
                        disabled={connectionLost}
                        onCommit={(timeOfDay) =>
                          runMain(() => onMorningBrief({ enabled: true, timeOfDay }))
                        }
                      />
                    </label>
                  )}
                  {briefing && (
                    <AllowanceSwitch
                      checked={morningBrief?.allowUnattendedActions === true}
                      disabled={mainBusy || connectionLost}
                      onChange={(allowUnattendedActions) =>
                        act(() => onMorningBrief({ enabled: true, allowUnattendedActions }))
                      }
                    />
                  )}
                </>
              )}
            </div>
          )}
          {mainError && (
            <FormMessage tone="error" className="settings-footnote">
              {mainError}
            </FormMessage>
          )}
          <SaveRefusal refusal={saveRefusal} />
          {moveNotice && (
            <FormMessage tone="error" className="settings-footnote">
              {moveNotice}
            </FormMessage>
          )}
          <div className="settings-group">
            <label className="settings-row" htmlFor={followId}>
              <span className="row-text">
                <span className="row-label">Notify me about all activity</span>
                <small>Every reply and update, not only shared tasks</small>
              </span>
              <Input
                id={followId}
                type="checkbox"
                role="switch"
                aria-checked={following}
                className="switch"
                checked={following}
                onChange={(event) => {
                  const on = event.target.checked;
                  commit((value) => setFollowing(value, bot.id, on), ["followBots"]);
                }}
              />
            </label>
            {!isMain && (
              <label className="settings-row">
                <span className="row-label">Home section</span>
                <NativeSelect
                  value={creating ? newSectionValue : (section?.id ?? "")}
                  onChange={(event) => {
                    const value = event.target.value;
                    if (value === newSectionValue) {
                      setCreating(true);
                      return;
                    }
                    setCreating(false);
                    setMoveNotice("");
                    void editPreferences(
                      (current) => moveBotToSection(current, bot.id, value || null),
                      ["sections"],
                    ).then((result) => {
                      if (result === "unchanged" && value)
                        setMoveNotice(`That section is gone, so ${bot.name} stayed where it was.`);
                    });
                  }}
                >
                  <option value="">None</option>
                  {prefs.sections.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name}
                    </option>
                  ))}
                  <option value={newSectionValue}>New section…</option>
                </NativeSelect>
              </label>
            )}
            {creating && (
              <form
                className="settings-row section-add"
                onSubmit={(event) => {
                  event.preventDefault();
                  create();
                }}
              >
                <Input
                  ref={nameField}
                  aria-label="New section name"
                  aria-invalid={!!nameError || undefined}
                  maxLength={sectionNameLimit}
                  value={name}
                  placeholder="Section name, like Kids"
                  onChange={(event) => {
                    setName(event.target.value);
                    setNameError("");
                  }}
                />
                <Button type="submit" className="primary">
                  Add
                </Button>
              </form>
            )}
          </div>
          {nameError && (
            <FormMessage tone="error" className="settings-footnote">
              {nameError}
            </FormMessage>
          )}
        </div>
      </Dialog>
      {main.confirmation}
    </>
  );
}
