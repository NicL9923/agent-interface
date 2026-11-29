import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ActivityState, Bot, FileRef, Preferences, SubmissionReceipt } from "./shared/types";
import { MAX_ATTACHMENTS } from "./shared/uploads";
import { request } from "./client-api";
import type { GroupCatalog, GroupRoom } from "./shared/collaboration";
import { AvatarTrio, SignIn } from "./components/SignIn";
import { useDeviceNotifications } from "./components/use-device-notifications";
import { botCapability } from "./app/harness";
import { pinnedShortcutBots } from "./app/palette";
import {
  hasDestination,
  initialPanel,
  initialRoom,
  initialView,
  startsOnToday,
  useUrlSync,
} from "./app/view";
import { depthOf, leaveAccountEntries, startsAtHome, useBackNavigation } from "./app/history-nav";
import type { Panel, View } from "./app/view";
import { chatStream, STREAM_NOTICE_MS, useStreamsDown, useStreamsLive } from "./app/stream-health";
import { useOutage } from "./app/outage";
import {
  GROUP_FALLBACK_POLL_MS,
  GROUP_UNNOTIFIED_POLL_MS,
  GROUPS_EVENT,
  useSession,
} from "./app/use-session";
import { useDraft, useDraftPersistence } from "./app/use-draft";
import {
  CHECKING_CONNECTION,
  useConversation,
  WAITING_FOR_CONNECTION,
} from "./app/use-conversation";
import { useChatPresence } from "./app/use-chat-presence";
import { useDeviceActivity } from "./app/use-device-activity";
import { useSubmission } from "./app/use-submission";
import {
  awaitingTurn,
  ownSentRows,
  sendingDraft,
  useSentEchoes,
  withEchoes,
} from "./app/sent-echo";
import { moveSectionEdit, togglePinEdit, type UndoableEdit } from "./app/home-undo";
import { withRunsShown } from "./shared/routine-runs";
import { useAppInstall, useMobile } from "./app/use-browser";
import { useLatestMessageAt, useReadThrough } from "./app/unread";
import { useStableCallback } from "./app/use-stable-callback";
import { accountMark, accountStill } from "./app/account-epoch";
import { useResource } from "./app/use-resource";
import { orderRooms, pendingGroup } from "./app/home-rooms";
import { UpdateNotice } from "./app/UpdateNotice";
import { Sidebar, type HomeGroups } from "./app/Sidebar";
import { ChatHeader } from "./app/ChatHeader";
import { Conversation } from "./app/Conversation";
import { Composer, useOwnPrompts, useStopResponse } from "./app/Composer";
import { chooseMain, saveCheckIns, saveMorningBrief } from "./app/main-assistant";
import { OPEN_CHAT_EVENT } from "./components/AgentExchange";
import { StopConfirm } from "./app/StopConfirm";
import { Toast, useToast } from "./app/Toast";
import type { EditPreferences } from "./app/use-preference-edits";
import type { Refusal } from "./app/SaveRefusal";
import { useShortcuts } from "./app/shortcuts";
import { headerAvatar, morphNavigate, railAvatar } from "./app/navigation-morph";
import { tintProps } from "./app/bot-tint";
import { waitingPlaceholder } from "./app/waiting-input";
import { badgeCount, useAppBadge } from "./app/badge";
import { ConnectionAnnouncer, ConnectionPanel, needsSetup } from "./components/ConnectionPanel";
import { DecisionsNotice, reviewFirstDecision, StatusDock, type DockItem } from "./app/StatusDock";
import { useWorkerOpens, type Destination } from "./app/worker-opens";
import { waitingOnClose, type SheetClose } from "./app/close-request";
import { rememberTheme, savedTheme } from "./app/saved-theme";
import { readSavedRoster, rememberRoster, savedHome, savedRooms } from "./app/saved-roster";
import { prefetchLinkedChat } from "./app/linked-chat";
import {
  BotDetails,
  BotSettings,
  BrainDumpDialog,
  ChannelCreateDialog,
  CommandPalette,
  ComputerPanel,
  DiscoveryPanel,
  IntegrationsDialog,
  UsagePanel,
  GroupCreate,
  GroupRoomView,
  Loading,
  MainAssistantPicker,
  OutputsPanel,
  PreferencesDialog,
  RoutineResults,
  ShortcutsDialog,
  TodayPanel,
  useOnceActive,
} from "./app/panels";
import {
  accountGeneration,
  accountStart,
  checkHintExpiry,
  drawingAccount,
  hintUntil,
  uncoverEnded,
  watchAccount,
} from "./app/account-epoch";
import { canChangeAccounts, signOutHere, signOutOf } from "./app/account-change";

/**
 * The app for one account generation at a time (see account-epoch.ts). A sign-in, sign-out, refused
 * session, another account or a lapsed sign-in hint, in this tab or another, unmounts everything the
 * previous generation held, its streams, timers and reads included, before anything draws again.
 * While another tab's sign-in or sign-out is on its way this shows the connecting screen and asks
 * nothing; then the new generation starts from bootstrap, or from sign-in after a sign-out.
 */
export function App() {
  const [changes, setChanges] = useState(0);
  const [shown, setShown] = useState(() => ({
    changes: 0,
    start: accountStart(),
    generation: accountGeneration(),
  }));
  useEffect(() => watchAccount(() => setChanges((value) => value + 1)), []);
  // A change first unmounts the generation shown, in a commit of its own, so the cleanups it runs
  // still act under the old record and every request they make is refused. Only then does this
  // tab take the stored record as its own and draw the next generation.
  const pending = changes !== shown.changes;
  useEffect(() => {
    if (!pending) return;
    const start = accountStart();
    const next = { changes, start, generation: accountGeneration() };
    // An address that named the last account's chat, panel, room or message opens nothing of it for the next, and
    // neither does a history entry its phone steps pushed (see history-nav.ts), so they go before the next draws.
    if (
      "start" in start &&
      start.leftAccount &&
      (location.search || location.hash || location.pathname !== "/" || depthOf(history.state) > 0)
    ) {
      // A later change that has already drawn its own generation is not replaced by this older one.
      void leaveAccountEntries().then(() =>
        setShown((held) => (held.changes > next.changes ? held : next)),
      );
      return;
    }
    setShown(next);
  }, [pending, changes]);
  // Each generation's first draw, before it paints, shows the theme this device saved only while the
  // sign-in hint still names that theme's account and no other tab's sign-in or sign-out is under way,
  // which may bring another account; otherwise the system's. public/boot.js applied it by the same rule,
  // but a change can finish after boot.js ran and before this first draw, as after it in another tab.
  // Bootstrap's own answer replaces it in AccountApp.
  useLayoutEffect(() => {
    document.documentElement.dataset.theme =
      "wait" in shown.start ? "system" : (savedTheme() ?? "system");
  }, [shown]);
  // A page covered for the back-forward cache shows again once nothing of an ended generation is drawn.
  useLayoutEffect(uncoverEnded, [pending, shown]);
  const { start, generation } = shown;
  const wait = "wait" in start ? start.wait : undefined;
  useEffect(() => {
    if (wait === undefined) return;
    // A tab that closed mid-request never settles its mark; once it is stale, bootstrap decides.
    const timer = setTimeout(
      () => setChanges((value) => value + 1),
      Math.max(0, wait - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [wait]);
  useEffect(() => {
    const until = hintUntil();
    if (until === undefined) return;
    const timer = setTimeout(checkHintExpiry, Math.max(0, until - Date.now()));
    return () => clearTimeout(timer);
  }, [generation]);
  if (pending || "wait" in start) return <Connecting />;
  return <AccountApp key={generation} start={start.start} />;
}

function Connecting({ unavailable = false, retry }: { unavailable?: boolean; retry?: () => void }) {
  return (
    <main className="welcome">
      <p className="eyebrow">WildBots</p>
      <AvatarTrio />
      <h1>
        Your assistants,
        <br />
        in one familiar place.
      </h1>
      <p role="status">
        {unavailable
          ? "Can't reach the app right now. We'll keep trying."
          : "Connecting to your household…"}
      </p>
      {unavailable && retry && <button onClick={retry}>Try again</button>}
    </main>
  );
}

function AccountApp({ start }: { start: "bootstrap" | "signed-out" }) {
  const [view, setView] = useState<View>(initialView);
  // The group chat open in the main pane when the view is "group".
  const [roomId, setRoomId] = useState(initialRoom);
  const [creatingGroup, setCreatingGroup] = useState(false);
  const [panel, setPanel] = useState<Panel | null>(initialPanel);
  const closePanels = (...kinds: Panel["kind"][]) =>
    setPanel((current) => (current && kinds.includes(current.kind) ? null : current));
  const [error, setError] = useState("");
  // Phones open on the home list unless a link names a destination, or the page is an entry that stands for home (see history-nav.ts).
  const [railOpen, setRailOpen] = useState(
    () => matchMedia("(max-width: 620px)").matches && (!hasDestination() || startsAtHome()),
  );
  const mobile = useMobile();
  // The home this device last showed, drawn until bootstrap answers. Read once per account generation:
  // whatever ends it, a change of account in any tab, a sign-out, a refused session, cleared storage
  // or the sign-in hint's lapse, ends the generation and this copy with it (see App).
  const [saved] = useState(readSavedRoster);
  // The saved home draws its account, so the address may name its chats, and the next account clears it.
  useLayoutEffect(() => {
    if (saved) drawingAccount(saved.user);
  }, [saved]);
  /** Set once the person picks a chat or view on the saved home, so the start page does not replace it. */
  const chosenEarly = useRef(false);
  // An assistant this person just deleted leaves quietly; any other one explains itself.
  const deleted = useRef("");
  const gone = (id: string) => {
    setPanel((current) =>
      ((current?.kind === "routine" || current?.kind === "details") && current.botId === id) ||
      (current?.kind === "settings" && current.bot !== "new" && current.bot.id === id)
        ? null
        : current,
    );
    if (deleted.current === id) return;
    setError("That assistant is no longer available to you.");
    setRailOpen(mobile);
  };
  const session = useSession(
    {
      // A place chosen on the saved home before bootstrap answered stays chosen.
      onFirstBootstrap: (next) => {
        if (!chosenEarly.current && startsOnToday(next.preferences)) setView("today");
      },
      // A refused or lost preferences save has already left the screen; say so wherever the person is,
      // in place of any "done" notice it would contradict.
      onPreferencesRefused: (message) => {
        setSaveRefusal({ message, id: ++refusalCount.current });
        toast.show(message);
      },
      onBotGone: gone,
      savedRoster: (user) => (saved?.user === user ? savedHome(saved).bots : undefined),
    },
    start,
  );
  const { boot, botId, setBotId, identityEpoch, offline, appUnavailable } = session;
  const userId = boot?.user.id;
  const toast = useToast(session.auth ? undefined : userId);
  /** Why the last preferences save was refused, for the open sheet; a new edit or closing it clears it. */
  const [saveRefusal, setSaveRefusal] = useState<Refusal | null>(null);
  const refusalCount = useRef(0);
  const editPreferences: EditPreferences = useStableCallback(
    (...[edit, chosen]: Parameters<EditPreferences>) => {
      setSaveRefusal(null);
      return session.editPreferences(edit, chosen);
    },
  );
  const syncUrl = useUrlSync(view, panel, botId, userId, roomId);
  // Home lists the household's group chats beside its assistants. The catalog carries each room's
  // newest message, so one read serves every row; no room's log is read from here. The household
  // stream's notices drive reads; the slow poll only covers one it missed.
  // A read that finds nothing new returns the copy already held, so home does not redraw for it.
  const groupsHeld = useRef<{ json: string; value: { userId: string; catalog: GroupCatalog } }>(
    undefined,
  );
  const groupLoad = useResource<{ userId: string; catalog: GroupCatalog }>(
    userId ? "/groups" : null,
    {
      // A server that never sends `groups` notices gets the 30-second poll home always had, unless its catalog
      // says group chats are unsupported: that changes only with the server, so the slow poll is enough.
      deps: [userId],
      pollMs:
        session.groupsNotified || groupsHeld.current?.value.catalog?.supported === false
          ? GROUP_FALLBACK_POLL_MS
          : GROUP_UNNOTIFIED_POLL_MS,
      wake: true,
      load: async (path, signal) => {
        const catalog = await request("GET /groups", { signal });
        const json = JSON.stringify([userId, catalog]);
        if (groupsHeld.current?.json === json) return groupsHeld.current.value;
        groupsHeld.current = { json, value: { userId: userId!, catalog } };
        return groupsHeld.current.value;
      },
    },
  );
  // Another account's rooms never show while this one's load.
  const catalog = userId && groupLoad.data?.userId === userId ? groupLoad.data.catalog : null;
  // Until the catalog answers, home keeps this account's saved rooms in place (see saved-roster.ts).
  const roomsSaved = !catalog && !groupLoad.error && !!saved && (!userId || saved.user === userId);
  // Once bootstrap has reached Hermes, a saved room with an assistant no longer in the roster goes at once.
  const verifiedBots = boot?.connection.connected ? boot.bots : undefined;
  const rooms = useMemo(
    () =>
      roomsSaved && saved ? savedRooms(saved, verifiedBots) : orderRooms(catalog?.rooms ?? []),
    [catalog, roomsSaved, saved, verifiedBots],
  );
  const reloadGroups = useStableCallback(() => void groupLoad.reload());
  useEffect(() => {
    if (!userId) return;
    window.addEventListener(GROUPS_EVENT, reloadGroups);
    window.addEventListener("agent-interface:reconnect", reloadGroups);
    return () => {
      window.removeEventListener(GROUPS_EVENT, reloadGroups);
      window.removeEventListener("agent-interface:reconnect", reloadGroups);
    };
  }, [userId, reloadGroups]);
  const pendingCreate = useMemo(
    () => (userId && !creatingGroup ? pendingGroup(userId) : null),
    [userId, creatingGroup],
  );
  const notifications = useDeviceNotifications(userId, boot?.vapidPublicKey);
  const {
    draft,
    setDraft,
    draftReady,
    uploads,
    refusals,
    dismissRefusals,
    previews,
    uploading,
    upload,
    retryUpload,
    cancelUpload,
  } = useDraft({ botId, userId, identityEpoch, setError });
  const {
    conversation,
    readFailed: conversationReadFailed,
    reply,
    reviewed,
    setReviewed,
    scroll,
    endSpace,
    content,
    history,
    persistPosition,
  } = useConversation(
    botId,
    userId,
    (id) => {
      gone(id);
      setBotId("");
      void session.refresh();
    },
    boot?.bots.find((bot) => bot.id === botId)?.sessionId,
  );
  // The chat counts as on screen only when nothing covers it: no panel, and on a phone, not the home list.
  const shownBotId =
    view === "conversation" &&
    !panel &&
    !(mobile && railOpen) &&
    boot?.bots.some((bot) => bot.id === botId)
      ? botId
      : undefined;
  useChatPresence(shownBotId, userId);
  useDeviceActivity(userId);
  const shownLatest = useLatestMessageAt(
    boot?.bots.find((bot) => bot.id === shownBotId),
    conversation && conversation.botId === shownBotId ? conversation.messages : undefined,
  );
  const readThrough = useReadThrough(userId, shownBotId, shownBotId ? shownLatest : undefined);
  // Live updates stopped for long enough to matter: the household stream or this chat's has been down for
  // STREAM_NOTICE_MS without a break. The polls stand in meanwhile, so the notice is a quiet one.
  const liveStreams = useMemo(() => ["household", ...(botId ? [chatStream(botId)] : [])], [botId]);
  const liveDown = useStreamsDown(liveStreams, STREAM_NOTICE_MS);
  const { live, scope: liveScope } = useStreamsLive(liveStreams);
  // What is lost, as a fact: anything that needs the connection is refused from the first moment
  // (`connectionLost`). What the app shows of it waits out a loss that may be a blip (see useOutage).
  const appDown = session.disconnected || offline;
  const connectionLost = appDown || conversationReadFailed;
  // The app or Hermes is gone, or the device is offline: every assistant shows it. Nothing waits when
  // there is nothing to wait out: a loss that needs a person, Hermes never reached from this page, or
  // live updates already down for 20 seconds, whose notice is on screen and now has its reason.
  const appOutage = useOutage(
    appDown,
    liveDown ||
      !session.everConnected ||
      (!offline && !appUnavailable && !!boot && needsSetup(boot.connection)),
  );
  // Today, Outputs, Find and a group chat are not the assistant's chat. Its own failed reads are no news there
  // and its draft is not on screen.
  const inChat = view === "conversation";
  // The open chat's reads fail. While the app and Hermes answer, that chat alone shows it. The loss is
  // that chat's, and is timed only while the chat is on screen, which on a phone it is not behind the
  // home list: opening another chat or Today leaves it behind, which is not its end, and coming back
  // to it starts its grace period again.
  const chatOnScreen = inChat && !(mobile && railOpen);
  const chatOutage = useOutage(
    conversationReadFailed && chatOnScreen,
    liveDown,
    chatOnScreen ? botId : "",
  );
  // Stopped live updates, counted for the live region when their notice ends. They belong to the
  // streams that stopped: opening another chat, or a stream closed and reopened for a new session,
  // leaves them behind uncounted, and whether the rest are back is `live`'s to say. The notice itself
  // follows `liveDown`, so it never stays out a minimum time it was not on screen for.
  const liveOutage = useOutage(liveDown, true, liveScope);
  const appShown = appOutage.shown;
  const connectionShown = appShown || chatOutage.shown;
  // Offline as the views say it, which is once the loss shows.
  const offlineShown = offline && appShown;
  // What the notice says of it, in the form it had while it lingers after the connection is back.
  const lasting = appShown ? appOutage.lasting : chatOutage.lasting;
  // What the live region says of it, which is the loss itself: a notice that only lingers is over.
  const appLoss = appShown && !appOutage.lingering;
  const lossSpoken = appLoss || (chatOutage.shown && !chatOutage.lingering);
  // A chat's failed read may be the first sign the app or Hermes is gone, and only bootstrap can tell which.
  const refreshNow = session.refresh;
  useEffect(() => {
    if (conversationReadFailed) void refreshNow();
  }, [conversationReadFailed, refreshNow]);
  const { pending, receipt, sending, send, retry, discard } = useSubmission({
    botId,
    userId,
    identityEpoch,
    draft,
    setDraft,
    draftReady,
    reviewed,
    connectionLost,
    setError,
  });
  useDraftPersistence({
    draft,
    setDraft,
    draftReady,
    botId,
    userId,
    identityEpoch,
    offline,
    appUnavailable,
    pending,
  });
  // The anchored send follows the ID Hermes gave its message, once the receipt names one.
  const { sentAs } = history;
  useEffect(() => {
    if (receipt?.messageId) sentAs(receipt.requestId, receipt.messageId);
  }, [receipt, sentAs]);
  // A handoff card's Take over, a terminal card's Open terminal and the live row's Watch open the computer from the transcript.
  useEffect(() => {
    const opened = (event: Event) => {
      const detail = (event as CustomEvent<{ take?: boolean; terminal?: { command?: string } }>)
        .detail;
      setPanel({
        kind: "computer",
        ...(detail?.take ? { take: Date.now() } : {}),
        ...(detail?.terminal
          ? {
              tab: "terminal" as const,
              terminal: {
                at: Date.now(),
                ...(detail.terminal.command ? { command: detail.terminal.command } : {}),
              },
            }
          : {}),
      });
    };
    window.addEventListener("wildbots:computer", opened);
    return () => window.removeEventListener("wildbots:computer", opened);
  }, []);
  // A sent message shows in the transcript at once; Send keeps spinning until Hermes answers.
  const { echoes, sends, beginFormSend } = useSentEchoes({
    pending,
    receipt,
    sending,
    conversation,
    sender: boot?.user,
  });
  // Form cards unmount when a chat closes. Keep their original anchors until their receipts settle.
  const formAttempts = useRef(
    new Map<string, (receipt: SubmissionReceipt, own: boolean) => void>(),
  );
  const startFormSend = useStableCallback((id: string, senderId: string, text: string) => {
    const mark = accountMark();
    const record = beginFormSend(id, senderId, text);
    return (requestId: string) => {
      if (!accountStill(mark)) return;
      formAttempts.current.set(requestId, (accepted, own) => {
        if (own && accountStill(mark)) record(accepted);
        if (accepted.status !== "uncertain") formAttempts.current.delete(requestId);
      });
    };
  });
  const settleFormSend = useStableCallback((accepted: SubmissionReceipt, own: boolean) => {
    formAttempts.current.get(accepted.requestId)?.(accepted, own);
  });
  const ownRows = useMemo(() => ownSentRows(sends, conversation), [sends, conversation]);
  const transcript = useMemo(() => withEchoes(conversation, echoes), [conversation, echoes]);
  // At most one message is on its way; accepted ones read as ordinary messages.
  const outgoing = echoes.find((echo) => echo.status !== "accepted") ?? null;
  const theme = boot?.preferences.theme || "system";
  // The next launch paints the theme the server confirmed, not one still on its way.
  const confirmedTheme = session.confirmedPreferences?.theme || "system";
  useEffect(() => {
    // Until bootstrap answers, the theme public/boot.js applied from this device stays. Signed out, the system's.
    if (!userId && !session.auth) return;
    document.documentElement.dataset.theme = userId ? theme : "system";
    if (userId) rememberTheme(userId, confirmedTheme);
  }, [theme, confirmedTheme, userId, session.auth]);
  // The connecting and sign-in screens that follow this account show the theme a signed-out page has.
  useEffect(
    () => () => {
      document.documentElement.dataset.theme = "system";
    },
    [],
  );
  const { update, installEvent, notice, setNotice } = useAppInstall();
  // These keep their state while closed (a running update, a terminal), so once opened they stay mounted.
  const computerLoaded = useOnceActive(panel?.kind === "computer");
  // Phone navigation hides one screen behind inert, so move focus to the one shown.
  const shownRail = useRef(railOpen);
  useEffect(() => {
    if (!mobile || shownRail.current === railOpen) return;
    shownRail.current = railOpen;
    (railOpen
      ? (document.querySelector<HTMLElement>(".bot-rail [aria-current='page']") ??
        document.querySelector<HTMLElement>(".bot-rail .home-account"))
      : document.querySelector<HTMLElement>("[aria-label='Back to assistants']")
    )?.focus();
  }, [railOpen, mobile]);
  const selectBot = useStableCallback((id: string) => {
    persistPosition(true);
    setView("conversation");
    setBotId(id);
    setRailOpen(false);
    setError("");
  });
  // On a phone, choosing an assistant on home pushes its chat in, carrying the avatar to the header.
  const selectFromHome = useStableCallback((id: string) => {
    if (!mobile || !railOpen) return selectBot(id);
    morphNavigate(() => selectBot(id), railAvatar(id), headerAvatar, "forward");
  });
  // Back reverses it, returning the avatar to its place on home.
  const backToHome = useStableCallback(() => {
    if (!mobile || railOpen || view !== "conversation" || !botId) return setRailOpen(true);
    morphNavigate(() => setRailOpen(true), headerAvatar, railAvatar(botId), "back");
  });
  const selectRoom = useStableCallback((id: string) => {
    persistPosition(true);
    setView("group");
    setRoomId(id);
    setRailOpen(false);
    setError("");
  });
  // A sign-out that the server takes starts the app again at sign-in, in every tab.
  const signOut = async () => {
    if (!userId) return;
    try {
      if (!canChangeAccounts()) {
        if (!(await signOutHere(userId)))
          setNotice(
            "Couldn't sign out of this device. This browser didn't save the change, so you're still signed in here.",
          );
        return;
      }
      await notifications.disable();
      await signOutOf(userId);
    } catch (e) {
      setNotice((e as Error).message);
    }
  };
  // Home is memoized, so its handlers keep one identity across renders.
  const scrolled = useCallback(() => persistPosition(), [persistPosition]);
  const showView = useStableCallback((next: View) => {
    setView(next);
    setRailOpen(false);
  });
  const openPanel = useStableCallback((next: Panel) => {
    setPanel(next);
  });
  const newBot = useStableCallback(() => setPanel({ kind: "settings", bot: "new" }));
  const newGroup = useStableCallback(() => setCreatingGroup(true));
  const groupCreated = useStableCallback((room: GroupRoom) => {
    setCreatingGroup(false);
    // The new room shows at once; the next read of the catalog replaces this copy.
    groupLoad.setData(
      (current) =>
        current && {
          ...current,
          catalog: {
            ...current.catalog,
            rooms: [...current.catalog.rooms.filter((item) => item.room_id !== room.room_id), room],
          },
        },
    );
    selectRoom(room.room_id);
    reloadGroups();
  });
  const openPreferences = useStableCallback(() => setPanel({ kind: "preferences" }));
  const openUsage = useStableCallback(() => setPanel({ kind: "usage" }));
  // Sign out keeps its confirmation in Settings, so the profile menu opens Settings at that step.
  const confirmSignOut = useStableCallback(() =>
    setPanel({ kind: "preferences", destination: { kind: "signout" } }),
  );
  // Home menu changes can be taken back for a few seconds, by the toast's Undo or Cmd+Z. The
  // toast belongs to whoever made the change; useToast drops it for anyone else.
  // The change shows at once, so the toast says it at once; a refusal replaces the toast with its reason.
  const undoable = (change: UndoableEdit) => {
    toast.show(change.message, () => void editPreferences(change.undo, change.fields));
    void editPreferences(change.apply, change.fields).then((result) => {
      if (result === "unchanged" && change.unchanged) toast.show(change.unchanged);
    });
  };
  const togglePin = useStableCallback((bot: Bot) => {
    if (boot) undoable(togglePinEdit(boot.preferences, bot.id, bot.name));
  });
  const showDetails = useStableCallback((bot: Bot) =>
    openPanel({ kind: "details", botId: bot.id }),
  );
  const botSettings = useStableCallback((bot: Bot) => setPanel({ kind: "settings", bot }));
  // --- Main assistant ---
  const [choosingMain, setChoosingMain] = useState(false);
  // A refusal that comes after the server saved the change still shows what it saved.
  const setMain = useStableCallback((id: string | null) =>
    chooseMain(id, session.applyPreferences),
  );
  const setCheckIns = useStableCallback((change: Parameters<typeof saveCheckIns>[1]) =>
    saveCheckIns(boot?.preferences.checkIns, change, session.applyPreferences),
  );
  const setMorningBrief = useStableCallback((change: Parameters<typeof saveMorningBrief>[1]) =>
    saveMorningBrief(boot?.preferences.morningBrief, change, session.applyPreferences),
  );
  const openBrainDump = useStableCallback(() => openPanel({ kind: "braindump" }));
  const openChannelCreate = useStableCallback(() => openPanel({ kind: "channel-create" }));
  const chooseMainFromHome = useStableCallback(() => setChoosingMain(true));
  const dismissMainSuggestion = useStableCallback(
    () =>
      void editPreferences(
        (value) => ({ ...value, mainSuggestionDismissed: true }),
        ["mainSuggestionDismissed"],
      ),
  );
  // "Ask Sage…" from the palette opens the main assistant's chat with the question in its draft, once that draft has loaded.
  const asking = useRef<{ botId: string; text: string } | null>(null);
  const askMain = useStableCallback((id: string, text: string) => {
    asking.current = { botId: id, text };
    setPanel(null);
    selectBot(id);
  });
  useEffect(() => {
    const ask = asking.current;
    if (!ask || ask.botId !== botId || !draftReady) return;
    asking.current = null;
    setDraft((previous) => ({
      ...previous,
      dirty: true,
      text: previous.text.trim() ? `${previous.text.trimEnd()}\n\n${ask.text}` : ask.text,
    }));
  }, [botId, draftReady, setDraft]);
  // A handoff in a transcript opens the other assistant's chat.
  useEffect(() => {
    const opened = (event: Event) => {
      const id = (event as CustomEvent<{ botId?: string }>).detail?.botId;
      if (id) {
        setPanel(null);
        selectBot(id);
      }
    };
    window.addEventListener(OPEN_CHAT_EVENT, opened);
    return () => window.removeEventListener(OPEN_CHAT_EVENT, opened);
  }, [selectBot]);
  // --- End main assistant ---
  const moveToSection = useStableCallback((bot: Bot, sectionId: string | null) => {
    if (boot) undoable(moveSectionEdit(boot.preferences, bot.id, bot.name, sectionId));
  });
  const newSection = useStableCallback((bot: Bot) =>
    setPanel({ kind: "details", botId: bot.id, newSection: true }),
  );
  const openRoutineRun = useStableCallback((routineId: string, resultId: string) =>
    setPanel({ kind: "routine", botId, routineId, resultId }),
  );
  // Hiding a routine's runs from the chat can be taken back from the toast, or in its routine settings.
  const hideRoutineRuns = useStableCallback((routineId: string, name: string) =>
    undoable({
      apply: (value) => withRunsShown(value, botId, routineId, false),
      undo: (value) => withRunsShown(value, botId, routineId, true),
      message: `Hid ${name} runs from this chat`,
      fields: ["hiddenRoutineRuns"],
    }),
  );
  // Home is memoized, so its group props keep one identity until something they show changes.
  const homeGroups = useMemo<HomeGroups>(() => {
    // Making a group needs Hermes to host them and two assistants to put in one.
    const choosable =
      boot?.bots.filter((bot) => !["all", "everyone"].includes(bot.id.toLowerCase())).length ?? 0;
    return {
      rooms,
      roomId,
      pending: pendingCreate,
      onSelect: selectRoom,
      onCreate: newGroup,
      saved: roomsSaved,
      canCreate: !!pendingCreate || (catalog?.supported === true && choosable >= 2),
      hint: pendingCreate
        ? undefined
        : !catalog?.canSend
          ? (catalog?.reason ?? "Group chats are unavailable right now.")
          : boot && !boot.connection.connected
            ? "Reconnect to WildBots to make a group chat."
            : undefined,
    };
  }, [rooms, roomId, pendingCreate, selectRoom, newGroup, catalog, boot, roomsSaved]);
  const [overlay, setOverlay] = useState<"palette" | "shortcuts" | "stop" | null>(null);
  const closeOverlay = useCallback(() => setOverlay(null), []);
  // Search from the palette opens Search & saved with the words already searched.
  const [findQuery, setFindQuery] = useState<{ text: string; id: number }>();
  const [findTabRequest, setFindTabRequest] = useState<{
    tab: "search" | "saved" | "automations";
    id: number;
  }>();
  const searchMessages = useStableCallback((text: string) => {
    setFindQuery((previous) => ({ text, id: (previous?.id ?? 0) + 1 }));
    showView("find");
  });
  const openDiscoveryTab = useStableCallback((tab: "saved" | "automations") => {
    setFindTabRequest((previous) => ({ tab, id: (previous?.id ?? 0) + 1 }));
    showView("find");
  });
  const setTheme = useStableCallback(
    (theme: Preferences["theme"]) =>
      void editPreferences((preferences) => ({ ...preferences, theme }), ["theme"]),
  );
  const showShortcuts = useStableCallback(() => setOverlay("shortcuts"));
  // Find in chat belongs to the transcript, which listens for this once the chat is on screen.
  const findInChat = useStableCallback((id: string) => {
    closePanels("details");
    if (id !== botId || view !== "conversation") selectBot(id);
    requestAnimationFrame(() =>
      window.dispatchEvent(new CustomEvent("wildbots:find", { detail: { botId: id } })),
    );
  });
  // A search hit in the live conversation opens the chat at that message, which the transcript loads.
  const openMessage = useStableCallback((id: string, messageId: string) => {
    history.openAt(id, messageId);
    selectBot(id);
  });
  const goTo = (destination: Destination) => {
    if ("view" in destination) {
      if (destination.view === "group") return selectRoom(destination.roomId);
      return showView(destination.view);
    }
    if (destination.messageId) return openMessage(destination.botId, destination.messageId);
    selectBot(destination.botId);
    if (destination.routineId)
      setPanel({ kind: "routine", botId: destination.botId, routineId: destination.routineId });
  };
  // The open sheet's own close, when it is one that can hold unsaved work. See close-request.ts.
  const panelClose = useRef<SheetClose | null>(null);
  // Where a tapped notification goes once that sheet has closed, for the account it came to.
  const [leaving] = useState(waitingOnClose<Destination>);
  /** A sheet with its own close closed; a notification waiting on that sheet opens now. */
  const sheetClosed = (kind: Panel["kind"]) => {
    setSaveRefusal(null);
    const next = leaving.take(panelClose.current?.sheet, userId);
    closePanels(kind);
    if (next) goTo(next);
  };
  /** The new group form closed; a notification waiting on it opens now, as after a sheet. */
  const groupClosed = () => {
    const next = leaving.take(panelClose.current?.sheet, userId);
    setCreatingGroup(false);
    if (next) goTo(next);
  };
  // A notification tapped while this window is open switches it in place, as a click here would.
  // The palette, shortcuts and the stop question hold nothing to lose. Assistant settings and
  // Settings close the way their close buttons do, so an edited form asks first, and the chat opens
  // only once the sheet has closed: not at all if the person keeps editing.
  const openFromWorker = useStableCallback((destination: Destination) => {
    setOverlay(null);
    const offered = panelClose.current;
    if (!offered) {
      setPanel(null);
      return goTo(destination);
    }
    offered.close(leaving.wait(destination, offered.sheet, userId));
  });
  useWorkerOpens(openFromWorker);
  const { stopping, stop } = useStopResponse(botId, setError);
  // The composer is memoized, so these keep one identity while a reply streams.
  const sendMessage = useStableCallback(() =>
    send((request) => history.anchorSend(request.requestId)),
  );
  const refreshSession = useStableCallback(() => void session.refresh());
  const reconnect = useStableCallback(() => void session.reconnect());
  const uploadFiles = useStableCallback(upload);
  const retryUploadFile = useStableCallback(retryUpload);
  const dismissRefusalsStable = useStableCallback(dismissRefusals);
  const cancelUploadFile = useStableCallback(cancelUpload);
  const retrySend = useStableCallback(retry);
  const discardSend = useStableCallback(discard);
  // The transcript is memoized too, so a keystroke in the composer does not re-render it through this.
  const addToDraft = useStableCallback((text: string, files: FileRef[] = []) => {
    // Drafts are known by their text, so one on its way must not change.
    if (sendingDraft(draft, pending, sending)) return false;
    // Files join those already there, as many as a message can carry.
    const missing = files.filter((file) => !draft.attachments.some((kept) => kept.id === file.id));
    const added = missing.slice(
      0,
      Math.max(0, MAX_ATTACHMENTS - draft.attachments.length - uploads.length),
    );
    setDraft((previous) => ({
      ...previous,
      dirty: true,
      text: previous.text.trim() ? `${previous.text.trimEnd()}\n\n${text}` : text,
      attachments: [
        ...previous.attachments,
        ...added.filter((file) => !previous.attachments.some((kept) => kept.id === file.id)),
      ],
    }));
    return missing.length - added.length;
  });
  const ownConversation = conversation?.botId === botId ? conversation : null;
  // The run this screen shows. The Stop button names it as of the click, and Cmd+. as of the question it asked.
  const shownRun = ownConversation?.activity.runId;
  const stopShownRun = useStableCallback(() => stop(shownRun));
  // What Cmd+. asked about: the run shown then, if any, and whether the question was asked again because another run began.
  const [stopQuestion, setStopQuestion] = useState<{ run: string | undefined; renewed: boolean }>({
    run: undefined,
    renewed: false,
  });
  const confirmStop = () => {
    // Asked while no run was shown, as during a Discord turn: whatever runs now began while the question was open and the person
    // was never shown it, so stopping it would answer a different question. Ask again about this run.
    if (stopQuestion.run === undefined && shownRun !== undefined) {
      setStopQuestion({ run: shownRun, renewed: true });
      setOverlay("stop");
      return;
    }
    stop(stopQuestion.run);
  };
  const liveBot = boot?.bots.find((bot) => bot.id === botId);
  const prompts = useOwnPrompts(ownConversation?.messages, userId, {
    ownRows,
    privateAssistant: liveBot ? !liveBot.shared : false,
  });
  const decisions =
    (ownConversation?.attention?.length ?? 0) +
    (ownConversation?.confirmations?.length ?? 0) +
    (ownConversation?.approvals.filter((approval) => approval.status === "pending").length ?? 0);
  const checkingConnection = session.checkingConnection;
  const hasDraft =
    inChat && draft.botId === botId && (!!draft.text.trim() || draft.attachments.length > 0);
  // Notices from the rest of the app, rebuilt only when one of them changes.
  const dock = useMemo(() => {
    const items: DockItem[] = [];
    if (!boot) return items;
    // One notice either way: a lost connection says so, and otherwise a stopped stream says updates are late.
    if (connectionShown || liveDown)
      items.push({
        id: "connection",
        kind: "connection",
        node: (
          <ConnectionPanel
            compact
            connection={boot.connection}
            offline={offline}
            appUnavailable={appUnavailable}
            chatOnly={!appShown}
            liveOnly={!connectionShown}
            lasting={lasting}
            hasDraft={hasDraft}
            busy={checkingConnection}
            retry={reconnect}
          />
        ),
      });
    if (decisions)
      items.push({
        id: "decisions",
        kind: "decisions",
        node: (
          <DecisionsNotice
            disconnected={connectionShown}
            count={decisions}
            onReview={() => reviewFirstDecision()}
          />
        ),
      });
    if (mobile && update)
      items.push({ id: "update", kind: "update", node: <UpdateNotice update={update} /> });
    return items;
  }, [
    boot,
    connectionShown,
    appShown,
    lasting,
    hasDraft,
    liveDown,
    offline,
    appUnavailable,
    checkingConnection,
    reconnect,
    decisions,
    mobile,
    update,
  ]);
  // Today, Find, a group chat and a chat with no assistant have no composer, so the same connection item
  // shows at the top of the view instead. A chat with no assistant shows its own full panel once the
  // connection is lost, so there it adds only the live-updates notice.
  const viewDock = useMemo(
    () =>
      inChat && liveBot
        ? []
        : dock.filter((item) => item.kind === "connection" && !(inChat && connectionShown)),
    [inChat, liveBot, dock, connectionShown],
  );
  const liveState = conversation?.botId === botId ? conversation.activity.state : liveBot?.activity;
  const canStop =
    !!liveBot &&
    view === "conversation" &&
    !connectionLost &&
    !!boot &&
    botCapability(boot, liveBot, "stop").supported &&
    ["thinking", "working", "waiting", "blocked"].includes(liveState ?? "idle");
  useShortcuts({
    palette: () => {
      if (!boot) return false;
      setOverlay((current) => (current === "palette" ? null : "palette"));
    },
    pinned: ({ digit }) => {
      if (!boot) return false;
      const pinned = pinnedShortcutBots(boot.preferences, boot.bots);
      const bot = pinned[digit! - 1];
      if (!bot) return false;
      setOverlay(null);
      setPanel(null);
      selectBot(bot.id);
    },
    stop: () => {
      if (!canStop) return false;
      setStopQuestion({ run: shownRun, renewed: false });
      setOverlay("stop");
    },
    help: () => {
      if (!boot) return false;
      setOverlay("shortcuts");
    },
    undo: () => toast.undo(),
  });
  useAppBadge(boot ? badgeCount(boot.bots, shownBotId, readThrough) : 0, boot?.user.id);
  // Home as it stands, for the next visit to draw at once. A bootstrap that missed Hermes lists no live
  // roster, and one whose server knows none shows rows another tab may have saved over since.
  const connected = !!boot?.connection.connected && boot.rosterUnknown !== true;
  // It keeps the pins and sections the server confirmed, so a change still on its way is never drawn as saved.
  const confirmedPreferences = session.confirmedPreferences;
  useEffect(() => {
    if (boot && connected && confirmedPreferences)
      rememberRoster({ ...boot, preferences: confirmedPreferences }, catalog ? rooms : null);
  }, [boot, confirmedPreferences, connected, catalog, rooms]);
  // Read for the account the sign-in hint names (see readSavedRoster), once per account generation:
  // every change of account, in this tab or another, mounts a new one (see App).
  const early = !boot && saved ? saved : null;
  const earlyHome = useMemo(() => early && savedHome(early), [early]);
  const chooseEarly = useStableCallback((id: string) => {
    chosenEarly.current = true;
    // The chat starts reading now, as a linked chat does, and opens once bootstrap names this account.
    prefetchLinkedChat(id);
    selectFromHome(id);
  });
  const showEarly = useStableCallback((next: View) => {
    chosenEarly.current = true;
    showView(next);
  });
  const pickRoomEarly = useStableCallback((id: string) => {
    chosenEarly.current = true;
    selectRoom(id);
  });
  const earlyGroups = useMemo(
    () => ({ ...homeGroups, onSelect: pickRoomEarly }),
    [homeGroups, pickRoomEarly],
  );
  // An offline sign-out that storage would not keep leaves the person signed in here, and says so.
  const [signOutUnkept, setSignOutUnkept] = useState(false);
  const signOutEarly = useStableCallback(() => {
    if (!earlyHome) return;
    setSignOutUnkept(false);
    // A tab that has not yet seen another tab's change is refused; that change draws this tab again.
    void signOutHere(earlyHome.user.id).then(
      (done) => {
        if (!done) setSignOutUnkept(true);
      },
      () => {},
    );
  });
  // On a phone, one step in from home is one history entry: a chat, group, Today or Search, or anything laid over home.
  // The system Back and the browser's Back take the step the on-screen Back takes, closing what covers the screen first.
  const covered = !!panel || overlay !== null || creatingGroup || choosingMain;
  const stepBack = useStableCallback(() => {
    // A panel closes the way its own close does, so an edited form still asks. Back never discards its work.
    if (panel) {
      const offered = panelClose.current;
      if (offered) offered.close(() => {});
      else setPanel(null);
      return true;
    }
    if (overlay !== null) {
      setOverlay(null);
      return true;
    }
    if (choosingMain) {
      setChoosingMain(false);
      return true;
    }
    // The new group form asks before discarding a name or choices, the way an edited sheet does.
    if (creatingGroup) {
      const offered = panelClose.current;
      if (offered) offered.close(() => {});
      else setCreatingGroup(false);
      return true;
    }
    backToHome();
    return false;
  });
  const stepForward = useStableCallback(() => {
    if (mobile) setRailOpen(false);
  });
  useBackNavigation({
    depth: mobile && !session.auth && (!!boot || !!earlyHome) && (!railOpen || covered) ? 1 : 0,
    stepBack,
    stepForward,
    syncUrl,
  });
  if (session.auth) return <SignIn />;
  // The same tree as the full app below, so bootstrap's answer redraws home in place: rows, scroll and focus stay.
  if (!boot && earlyHome)
    return (
      <div className="app-shell">
        {/* The app's one connection live region, in the same place as below, so the swap keeps the tree. */}
        <ConnectionAnnouncer
          shown={appUnavailable || offline}
          connection={{ connected: false }}
          offline={offline}
          appUnavailable={appUnavailable}
          lasting
        />
        <Sidebar
          boot={earlyHome}
          saved
          botId={botId}
          readThrough={readThrough}
          groups={earlyGroups}
          view={view}
          state="idle"
          connectionLost={appUnavailable || offline}
          offline={offline}
          mobile={mobile}
          open={railOpen}
          update={null}
          onSelectBot={chooseEarly}
          onView={showEarly}
          onNewBot={newBot}
          onSettings={openPreferences}
          onUsage={openUsage}
          onSignOut={confirmSignOut}
          onPin={togglePin}
          onBotSettings={botSettings}
          onMoveToSection={moveToSection}
          onNewSection={newSection}
          onChooseMain={chooseMainFromHome}
          onDismissMainSuggestion={dismissMainSuggestion}
          onBrainDump={openBrainDump}
          onNewChannel={openChannelCreate}
        />
        <main className="conversation-panel saved-home-wait" inert={mobile && railOpen}>
          <p>
            {appUnavailable
              ? "Can't reach the app right now. We'll keep trying."
              : "Connecting to your household…"}
          </p>
          {appUnavailable && <button onClick={refreshSession}>Try again</button>}
          {/* Account is disabled until the app answers, so this is the way out for someone else at this browser. */}
          {appUnavailable && <button onClick={signOutEarly}>Sign out of this device</button>}
          {signOutUnkept && (
            <p role="alert">
              Couldn't sign out of this device. This browser didn't save the change, so you're still
              signed in here.
            </p>
          )}
        </main>
      </div>
    );
  if (!boot) return <Connecting unavailable={appUnavailable} retry={refreshSession} />;
  const selected = boot.bots.find((bot) => bot.id === botId);
  const known: ActivityState = conversation?.activity.state || selected?.activity || "idle";
  // What Stop and the message box act on: what Hermes reports, or nothing while a loss is on screen. A
  // notice that only lingers after the connection is back is no loss, so the gates that read this,
  // such as guidance an assistant cannot take, hold through that second.
  const reported: ActivityState = connectionShown && connectionLost ? "disconnected" : known;
  // A message that starts a turn shows the assistant thinking from the moment it is sent; Hermes's
  // report takes over the same row. Stop and the message box follow only what Hermes reports. The row's bounds
  // are read from the clock here, so a render never paints a bound that passed while another chat was open.
  const sent = conversation?.botId === botId && awaitingTurn(echoes, conversation, Date.now());
  // The list of assistants shows the app's own loss, which it is told apart; the open chat shows its own too.
  const listed: ActivityState = sent ? "thinking" : known;
  const state: ActivityState = connectionShown ? "disconnected" : listed;
  const active = ["thinking", "working", "waiting", "blocked"].includes(reported);
  // The row says what the assistant is doing. A lost connection is the notice's news, not the assistant's.
  const showActivity = state !== "idle" && state !== "done" && state !== "disconnected";
  const avatarState = state === "done" ? "idle" : state;
  const open = openPanel;
  const detailsBot =
    panel?.kind === "details" ? boot.bots.find((bot) => bot.id === panel.botId) : undefined;

  return (
    <div className="app-shell">
      <ConnectionAnnouncer
        shown={lossSpoken || liveDown}
        recoveries={appOutage.recoveries + chatOutage.recoveries}
        liveRecoveries={liveOutage.recoveries}
        live={live}
        liveScope={liveScope}
        connection={boot.connection}
        offline={offline}
        appUnavailable={appUnavailable}
        chatOnly={!appLoss}
        liveOnly={!lossSpoken}
        lasting={appLoss ? appOutage.lasting : chatOutage.lasting}
        hasDraft={hasDraft}
      />
      <Sidebar
        boot={boot}
        botId={botId}
        shownBotId={shownBotId}
        readThrough={readThrough}
        groups={homeGroups}
        view={view}
        state={listed}
        connectionLost={appShown}
        offline={offlineShown}
        mobile={mobile}
        open={railOpen}
        update={update}
        onSelectBot={selectFromHome}
        onView={showView}
        onNewBot={newBot}
        onSettings={openPreferences}
        onUsage={openUsage}
        onSignOut={confirmSignOut}
        onPin={togglePin}
        onBotSettings={botSettings}
        onMoveToSection={moveToSection}
        onNewSection={newSection}
        onChooseMain={chooseMainFromHome}
        onDismissMainSuggestion={dismissMainSuggestion}
        onBrainDump={openBrainDump}
        onNewChannel={openChannelCreate}
      />
      <main
        className="conversation-panel"
        inert={mobile && railOpen}
        {...(view === "conversation" ? tintProps(selected) : {})}
        data-own-bubble={boot.preferences.ownBubble === "solid" ? "solid" : undefined}
      >
        <ChatHeader
          offline={offlineShown}
          view={view}
          boot={boot}
          selected={selected}
          room={rooms.find((room) => room.room_id === roomId)}
          modelLocked={connectionLost || sending}
          onModelSaved={refreshSession}
          avatarState={avatarState}
          railOpen={railOpen}
          onOpenRail={backToHome}
          onDetails={showDetails}
        />
        {viewDock.length > 0 && (
          <div className="view-dock">
            <StatusDock items={viewDock} />
          </div>
        )}
        {/* On a computer the rail is always beside this, so its notice is enough. In a chat it joins the composer's dock. */}
        {mobile && !(view === "conversation" && selected) && <UpdateNotice update={update} />}
        {view === "find" ? (
          <Loading key="find" fill>
            <DiscoveryPanel
              key={boot.user.id}
              bootstrap={boot}
              search={findQuery}
              tabRequest={findTabRequest}
              onOpenMessage={openMessage}
              onOpenBotDetails={(id) => openPanel({ kind: "details", botId: id })}
              onEditBotRoutines={(bot) =>
                openPanel({ kind: "settings", bot, initialTab: "routines" })
              }
              onRoutine={(id, routineId, resultId) =>
                setPanel({ kind: "routine", botId: id, routineId, resultId })
              }
            />
          </Loading>
        ) : view === "group" ? (
          <Loading key="group" fill>
            <GroupRoomView
              key={`${boot.user.id}:${roomId}`}
              bootstrap={boot}
              roomId={roomId}
              canSend={catalog?.canSend ?? false}
              reason={catalog?.reason}
              onChanged={reloadGroups}
              onArchived={() => {
                reloadGroups();
                setRoomId("");
                showView("today");
              }}
            />
          </Loading>
        ) : view === "outputs" ? (
          <Loading key="outputs" fill>
            <OutputsPanel
              key={boot.user.id}
              bootstrap={boot}
              onOpenMessage={(id, messageId) => {
                if (messageId) openMessage(id, messageId);
                else selectBot(id);
              }}
            />
          </Loading>
        ) : view === "today" ? (
          <Loading key="today" fill>
            <TodayPanel
              key={boot.user.id}
              bootstrap={boot}
              onOpen={(id, routineId) => {
                selectBot(id);
                if (routineId) setPanel({ kind: "routine", botId: id, routineId });
              }}
              onOpenMessage={openMessage}
              onOpenBotMemory={(bot) => openPanel({ kind: "settings", bot, initialTab: "memory" })}
              onOutputs={() => showView("outputs")}
              onBrainDump={openBrainDump}
            />
          </Loading>
        ) : (
          <>
            <Conversation
              boot={boot}
              selected={selected}
              botId={botId}
              conversation={transcript}
              canonical={conversation}
              ownRows={ownRows}
              echo={outgoing}
              state={state}
              startFormSend={startFormSend}
              settleFormSend={settleFormSend}
              showActivity={showActivity}
              avatarState={avatarState}
              connectionLost={connectionLost}
              connectionShown={connectionShown}
              offline={offlineShown}
              appUnavailable={appUnavailable}
              checkingConnection={session.checkingConnection}
              reconnect={session.reconnect}
              error={error}
              setError={setError}
              notifications={notifications}
              scroll={scroll}
              endSpace={endSpace}
              content={content}
              history={history}
              reply={reply}
              onScroll={scrolled}
              onRoutineResults={openRoutineRun}
              onHideRoutineRuns={hideRoutineRuns}
              computerOpen={panel?.kind === "computer"}
              reviewed={reviewed}
              onDraft={addToDraft}
              onCreate={newBot}
            />
            {selected && (
              <Composer
                key={`${boot.user.id}:${botId}`}
                boot={boot}
                selected={selected}
                botId={botId}
                prompts={prompts}
                state={reported}
                active={active}
                connectionLost={connectionLost}
                connectionShown={connectionShown}
                draft={draft}
                setDraft={setDraft}
                draftReady={draftReady}
                uploads={uploads}
                refusals={refusals}
                dismissRefusals={dismissRefusalsStable}
                previews={previews}
                uploading={uploading}
                upload={uploadFiles}
                retryUpload={retryUploadFile}
                cancelUpload={cancelUploadFile}
                pending={pending}
                receipt={receipt}
                sending={sending}
                retry={retrySend}
                discard={discardSend}
                waiting={waitingPlaceholder(ownConversation, boot.user.id)}
                send={sendMessage}
                reviewed={reviewed}
                setReviewed={setReviewed}
                stopping={stopping}
                onStop={stopShownRun}
                dock={dock}
              />
            )}
          </>
        )}
      </main>
      {creatingGroup && (
        <Loading>
          <GroupCreate
            bootstrap={boot}
            canSend={catalog?.canSend ?? false}
            closer={panelClose}
            onClose={groupClosed}
            onCreated={groupCreated}
          />
        </Loading>
      )}
      {panel?.kind === "settings" && (
        <Loading>
          <BotSettings
            bot={panel.bot}
            initialTab={panel.initialTab}
            bootstrap={boot}
            onClose={() => sheetClosed("settings")}
            closer={panelClose}
            onOpenDetails={
              panel.bot !== "new"
                ? () => setPanel({ kind: "details", botId: (panel.bot as Bot).id })
                : undefined
            }
            onDeleted={(id) => {
              deleted.current = id;
            }}
            onOpenRoutine={(botId, routineId) => {
              selectBot(botId);
              setPanel({ kind: "routine", botId, routineId });
            }}
            editPreferences={editPreferences}
            saveRefusal={saveRefusal}
            onSaved={() => void session.refresh()}
            onCreated={(id) =>
              void session.refresh().then((next) => {
                if (next?.bots.some((bot) => bot.id === id)) selectBot(id);
              })
            }
          />
        </Loading>
      )}
      {panel?.kind === "details" && detailsBot && (
        <Loading>
          <BotDetails
            key={`${boot.user.id}:${detailsBot.id}`}
            boot={boot}
            bot={detailsBot}
            avatarState={
              detailsBot.id === botId
                ? avatarState
                : appShown
                  ? "disconnected"
                  : detailsBot.activity
            }
            conversation={conversation}
            connectionLost={connectionLost}
            startNewSection={panel.newSection}
            editPreferences={editPreferences}
            saveRefusal={saveRefusal}
            onFind={findInChat}
            onMain={setMain}
            onCheckIns={setCheckIns}
            onMorningBrief={setMorningBrief}
            onSettings={(bot) => open({ kind: "settings", bot })}
            onClose={() => {
              setSaveRefusal(null);
              closePanels("details");
            }}
          />
        </Loading>
      )}
      {panel?.kind === "routine" && (
        <Loading>
          <RoutineResults
            key={`${boot.user.id}:${panel.botId}:${panel.routineId}`}
            botId={panel.botId}
            routineId={panel.routineId}
            resultId={panel.resultId}
            onClose={() => closePanels("routine")}
          />
        </Loading>
      )}
      {panel?.kind === "usage" && (
        <Loading>
          <UsagePanel
            key={`usage:${boot.user.id}`}
            bots={boot.bots}
            onClose={() => closePanels("usage")}
          />
        </Loading>
      )}
      {computerLoaded && (
        <Loading>
          <ComputerPanel
            key={`computer:${boot.user.id}`}
            initialTab={panel?.kind === "computer" ? panel.tab : undefined}
            open={panel?.kind === "computer"}
            take={panel?.kind === "computer" ? panel.take : undefined}
            terminal={panel?.kind === "computer" ? panel.terminal : undefined}
            onClose={() => closePanels("computer")}
          />
        </Loading>
      )}
      {panel?.kind === "preferences" && (
        <Loading>
          <PreferencesDialog
            destination={panel.destination}
            boot={boot}
            connectionLost={appShown}
            offline={offlineShown}
            editPreferences={editPreferences}
            saveRefusal={saveRefusal}
            notifications={notifications}
            installEvent={installEvent}
            notice={notice}
            onClose={() => sheetClosed("preferences")}
            closer={panelClose}
            onSignOut={signOut}
            signOutOnDeviceOnly={!canChangeAccounts()}
            onComputer={() => open({ kind: "computer" })}
            onIntegrations={() => open({ kind: "integrations", botId: botId || boot.bots[0]?.id })}
            onChooseMain={() => {
              closePanels("preferences");
              setChoosingMain(true);
            }}
            onShortcuts={showShortcuts}
          />
        </Loading>
      )}
      {panel?.kind === "integrations" && (
        <Loading>
          <IntegrationsDialog
            bots={boot.bots}
            initialBotId={panel.botId ?? (botId || boot.bots[0]?.id)}
            accountScope={boot.user.id}
            onClose={() => closePanels("integrations")}
          />
        </Loading>
      )}
      {panel?.kind === "braindump" &&
        (() => {
          const main = boot.bots.find((bot) => bot.id === boot.preferences.mainBotId);
          return main ? (
            <Loading>
              <BrainDumpDialog
                main={main}
                voiceSupported={typeof MediaRecorder !== "undefined"}
                onClose={() => closePanels("braindump")}
                onSubmitted={(id) => {
                  closePanels("braindump");
                  selectBot(id);
                }}
              />
            </Loading>
          ) : (
            <Loading>
              <MainAssistantPicker
                boot={boot}
                onChoose={setMain}
                onMakePersonal={(bot) => setPanel({ kind: "settings", bot })}
                onClose={() => closePanels("braindump")}
              />
            </Loading>
          );
        })()}
      {panel?.kind === "channel-create" &&
        (() => {
          const main = boot.bots.find((bot) => bot.id === boot.preferences.mainBotId);
          return main ? (
            <Loading>
              <ChannelCreateDialog
                main={main}
                onClose={() => closePanels("channel-create")}
                onCreated={(id) => {
                  closePanels("channel-create");
                  void session.refresh().then((next) => {
                    if (next?.bots.some((bot) => bot.id === id)) selectBot(id);
                  });
                }}
              />
            </Loading>
          ) : null;
        })()}
      {overlay === "palette" && (
        <Loading>
          <CommandPalette
            boot={boot}
            botId={botId}
            rooms={rooms}
            onSelectRoom={(id) => {
              setPanel(null);
              selectRoom(id);
            }}
            onNewGroup={
              homeGroups.canCreate
                ? () => {
                    setPanel(null);
                    newGroup();
                  }
                : undefined
            }
            shownBotId={shownBotId}
            readThrough={readThrough}
            connectionLost={appShown}
            onClose={closeOverlay}
            onSelectBot={(id) => {
              setPanel(null);
              selectBot(id);
            }}
            onView={(next) => {
              setPanel(null);
              showView(next);
            }}
            onSearch={(text) => {
              setPanel(null);
              searchMessages(text);
            }}
            onSettings={(destination) => setPanel({ kind: "preferences", destination })}
            onUsage={openUsage}
            onNewBot={newBot}
            onTheme={setTheme}
            onShortcuts={showShortcuts}
            onFind={selected && view === "conversation" ? () => findInChat(selected.id) : undefined}
            onAsk={askMain}
            onBrainDump={openBrainDump}
            onNewChannel={openChannelCreate}
            onComputer={() => open({ kind: "computer" })}
            onIntegrations={() => open({ kind: "integrations", botId: botId || boot.bots[0]?.id })}
            onChooseMain={() => {
              setPanel(null);
              setChoosingMain(true);
            }}
            onOpenDiscoveryTab={(tab) => {
              setPanel(null);
              openDiscoveryTab(tab);
            }}
          />
        </Loading>
      )}
      {choosingMain && (
        <Loading>
          <MainAssistantPicker
            boot={boot}
            onChoose={setMain}
            onMakePersonal={(bot) => setPanel({ kind: "settings", bot })}
            onClose={() => setChoosingMain(false)}
          />
        </Loading>
      )}
      {overlay === "shortcuts" && (
        <Loading>
          <ShortcutsDialog onClose={closeOverlay} />
        </Loading>
      )}
      {overlay === "stop" && liveBot && (
        <StopConfirm
          key={`${stopQuestion.run}`}
          name={liveBot.name}
          renewed={stopQuestion.renewed}
          unavailable={
            connectionLost
              ? connectionShown
                ? WAITING_FOR_CONNECTION
                : CHECKING_CONNECTION
              : undefined
          }
          onStop={confirmStop}
          onClose={closeOverlay}
        />
      )}
      <Toast toast={toast.toast} onDismiss={toast.dismiss} onUndo={toast.undo} />
    </div>
  );
}
