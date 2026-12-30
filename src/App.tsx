import {
  Activity,
  lazy,
  useCallback,
  useEffect,
  useInsertionEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { reasonOf } from "./app/use-home-reasons";
import type { ActivityState, Bot, FileRef, Preferences, SubmissionReceipt } from "./shared/types";
import { MAX_ATTACHMENTS } from "./shared/uploads";
import { request } from "./client-api";
import {
  GROUP_LIMITS,
  isReservedGroupHandle,
  type GroupCatalog,
  type GroupRoom,
} from "./shared/collaboration";
import { AvatarTrio, SignIn } from "./components/SignIn";
import { useDeviceNotifications } from "./components/use-device-notifications";
import { botCapability } from "./app/harness";
import { pinnedShortcutBots } from "./app/palette";
import {
  clearReminderParam,
  hasDestination,
  initialPanel,
  initialReminder,
  initialRoom,
  initialView,
  startsOnToday,
  useUrlSync,
} from "./app/view";
import { depthOf, leaveAccountEntries, startsAtHome, useBackNavigation } from "./app/history-nav";
import type { Panel, View } from "./app/view";
import { chatStream, STREAM_NOTICE_MS, useStreamsDown } from "./app/stream-health";
import { useOutage } from "./app/outage";
import { GROUP_FALLBACK_POLL_MS, GROUPS_EVENT, useSession } from "./app/use-session";
import { useDraft, useDraftPersistence, useDraftSelector } from "./app/use-draft";
import { createPortal } from "react-dom";
import { DictationBanner } from "./components/VoiceControls";
import { createDictation } from "./components/dictation";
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
import {
  accountGeneration,
  accountMark,
  accountStart,
  accountStill,
  watchAccount,
} from "./app/account-epoch";
import { useResource } from "./app/use-resource";
import { orderRooms, pendingGroup } from "./app/home-rooms";
import { UpdateNotice } from "./app/UpdateNotice";
import { Sidebar, type HomeGroups } from "./app/Sidebar";
import { ChatHeader } from "./app/ChatHeader";
import { Conversation } from "./app/Conversation";
import { Composer, useOwnPrompts, useStopResponse, withTranscript } from "./app/Composer";
import { mainEligible } from "./shared/main-assistant";
import { saveCheckIns, saveMorningBrief } from "./app/main-assistant";
import {
  findExchangeMatch,
  OPEN_CHAT_EVENT,
  type OpenChatDetail,
} from "./components/AgentExchange";
import { StopConfirm } from "./app/StopConfirm";
import { Toast, useToast } from "./app/Toast";
import type { EditPreferences } from "./app/use-preference-edits";
import type { Refusal } from "./app/SaveRefusal";
import { useShortcuts } from "./app/shortcuts";
import { tintProps } from "./app/bot-tint";
import { waitingPlaceholder } from "./app/waiting-input";
import { badgeCount, useAppBadge } from "./app/badge";
import { ConnectionAnnouncer, ConnectionPanel, needsSetup } from "./components/ConnectionPanel";
import { DecisionsNotice, reviewFirstDecision, StatusDock, type DockItem } from "./app/StatusDock";
import { useWorkerOpens, type Destination } from "./app/worker-opens";
import { waitingOnClose, type SheetClose } from "./app/close-request";
import {
  BotDetails,
  BotSettings,
  BrainDumpDialog,
  ChannelCreateDialog,
  CommandPalette,
  ComputerPanel,
  DiscoveryPanel,
  IntegrationsDialog,
  ListsPanel,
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
import { signOutOf } from "./app/account-change";
import { renderTurns } from "./app/render-turns";
import { rememberTheme } from "./app/storage";

/**
 * The app for one account generation at a time (see account-epoch.ts). A sign-in, sign-out, refused
 * session, or switched account in this tab or another unmounts everything the previous generation
 * held before mounting the next one.
 */
export function App() {
  const [changes, setChanges] = useState(0);
  const [shown, setShown] = useState(() => ({
    changes: 0,
    start: accountStart(),
    generation: accountGeneration(),
  }));
  useEffect(() => watchAccount(() => setChanges((value) => value + 1)), []);
  const pending = changes !== shown.changes;
  useEffect(() => {
    if (!pending) return;
    const controller = new AbortController();
    const start = accountStart();
    const next = { changes, start, generation: accountGeneration() };
    const settle = () => {
      if (!controller.signal.aborted)
        setShown((held) => (held.changes > next.changes ? held : next));
    };
    if (
      start.leftAccount &&
      (location.search || location.hash || location.pathname !== "/" || depthOf(history.state) > 0)
    ) {
      void leaveAccountEntries().then(settle);
    } else {
      queueMicrotask(settle);
    }
    return () => {
      controller.abort();
    };
  }, [pending, changes]);
  if (pending) return <Connecting />;
  return <AccountApp key={shown.generation} start={shown.start.start} />;
}

const OfflineCopies = lazy(() => import("./app/OfflineCopies"));

function Connecting({ unavailable = false, retry }: { unavailable?: boolean; retry?: () => void }) {
  return (
    <main className="welcome m-0 flex min-h-dvh w-full flex-col justify-center [padding:max(35px,env(safe-area-inset-top))_max(35px,env(safe-area-inset-right))_max(35px,env(safe-area-inset-bottom))_max(35px,env(safe-area-inset-left))] phone:[padding:max(28px,env(safe-area-inset-top))_max(28px,env(safe-area-inset-right))_max(28px,env(safe-area-inset-bottom))_max(28px,env(safe-area-inset-left))] [&>*]:mx-auto [&>*]:w-full [&>*]:max-w-[500px] [&_form]:mt-[25px] [&_h1]:mt-8 [&_h1]:text-[2.625rem] [&_h1]:leading-[1.12] [&_h1]:tracking-[-1px] phone:[&_h1]:text-4xl [&_p]:text-[0.9375rem] [&_p]:text-muted-text">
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
      {unavailable && (
        <Loading loadingFallback={false} errorFallback={false}>
          <OfflineCopies />
        </Loading>
      )}
    </main>
  );
}

function AccountApp({ start }: { start: "bootstrap" | "signed-out" }) {
  const [view, setView] = useState<View>(initialView);
  // AccountApp is keyed by account generation. Keep the list DOM and its focus targets in that generation only.
  type ListView = "find" | "today" | "outputs";
  const [origins, setOrigins] = useState<ListView[]>([]);
  const origin = origins.at(-1);
  const findLoaded = useOnceActive(view === "find");
  const positions = useRef(
    new Map<View, { button: HTMLElement; panel: HTMLElement; top: number }>(),
  );
  const returning = useRef(false);
  useEffect(() => {
    for (const [list, position] of positions.current) {
      if (!position.panel.isConnected) positions.current.delete(list);
    }
    if (!returning.current) {
      if (origin) document.querySelector<HTMLElement>(".chat-back")?.focus({ preventScroll: true });
      return;
    }
    returning.current = false;
    const position = positions.current.get(view);
    if (!position?.panel.isConnected) return;
    position.panel.scrollTop = position.top;
    if (position.button.isConnected) position.button.focus({ preventScroll: true });
  }, [view, origin]);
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
      onFirstBootstrap: (next) => {
        if (startsOnToday(next.preferences)) setView("today");
      },
      // A refused or lost preferences save has already left the screen; say so wherever the person is,
      // in place of any "done" notice it would contradict.
      onPreferencesRefused: (message) => {
        setSaveRefusal({ message, id: ++refusalCount.current });
        toast.show(message);
      },
      onBotGone: gone,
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
      deps: [userId],
      pollMs: GROUP_FALLBACK_POLL_MS,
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
  const rooms = useMemo(() => orderRooms(catalog?.rooms ?? []), [catalog]);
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
    draftSource,
    setDraft,
    editDraft,
    draftReady,
    uploads,
    refusals,
    dismissRefusals,
    previews,
    uploading,
    hasPendingUploads,
    upload,
    retryUpload,
    cancelUpload,
  } = useDraft({ botId, userId, identityEpoch, setError });
  // One microphone for the app: a dictation outlives its chat's composer, so the person can open
  // another chat while it records, and its transcript still lands in the draft it began in.
  const [dictation] = useState(createDictation);
  const [voiceHost, setVoiceHost] = useState<HTMLDivElement | null>(null);
  const connectionLostRef = useRef(false);
  useEffect(
    () =>
      dictation.configure({
        deliver: (target, text) => editDraft(target, (draft) => withTranscript(draft, text)),
        connectionLost: () => connectionLostRef.current,
      }),
    [dictation, editDraft],
  );
  // A dictation belongs to the account that began it.
  useEffect(() => () => dictation.dispose(), [dictation, userId]);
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
      void session.refreshAfterChange();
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
  const openPage = conversation && conversation.botId === botId ? conversation : undefined;
  const openReason = openPage ? reasonOf(openPage) : undefined;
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
  // What is lost, as a fact: anything that needs the connection is refused from the first moment.
  const appDown = session.disconnected || offline;
  const connectionLost = appDown || conversationReadFailed;
  useInsertionEffect(() => {
    connectionLostRef.current = connectionLost;
  }, [connectionLost]);
  const inChat = view === "conversation";
  const chatOnScreen = inChat && !(mobile && railOpen);
  const chatDown = !appDown && conversationReadFailed && chatOnScreen;
  const outage = useOutage(
    appDown || chatDown,
    liveDown ||
      (appDown &&
        (!session.everConnected ||
          (!offline && !appUnavailable && !!boot && needsSetup(boot.connection)))),
    chatOnScreen ? botId : "",
  );
  const connectionShown = outage.shown;
  const appShown = connectionShown && appDown;
  const offlineShown = offline && appShown;
  const lasting = outage.lasting;
  // A chat's failed read may be the first sign the server or its runtime is gone, and only bootstrap can tell which.
  const refreshNow = session.refresh;
  useEffect(() => {
    if (conversationReadFailed) void refreshNow();
  }, [conversationReadFailed, refreshNow]);
  const { pending, receipt, sending, submissions, send, retry, discard } = useSubmission({
    botId,
    userId,
    identityEpoch,
    readDraft: draftSource.get,
    setDraft,
    draftReady: draftReady && !uploading,
    reviewed,
    connectionLost,
    setError,
  });
  useDraftPersistence({
    draftSource,
    setDraft,
    draftReady,
    botId,
    userId,
    identityEpoch,
    offline,
    appUnavailable,
    pending,
    setError,
  });
  // The anchored send follows the ID the server gave its message, once the receipt names one.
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
  // A sent message shows in the transcript at once; Send keeps spinning until the runtime answers.
  const { echoes, sends, echoNow, beginFormSend } = useSentEchoes({
    submissions,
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
  // At most one message is on its way per chat; accepted ones read as ordinary messages.
  const outgoing =
    echoes.find((echo) => echo.request.botId === botId && echo.status !== "accepted") ?? null;
  const theme = boot?.preferences.theme || "system";
  // The next launch paints the theme the server confirmed, not one still on its way.
  const confirmedTheme = session.confirmedPreferences?.theme;
  useEffect(() => {
    // Until bootstrap answers, the theme public/boot.js applied stays. Signed out, the system's.
    if (!userId && !session.auth) return;
    document.documentElement.dataset.theme = userId ? theme : "system";
    if (userId && confirmedTheme) rememberTheme(userId, confirmedTheme);
  }, [theme, confirmedTheme, userId, session.auth]);
  // The connecting and sign-in screens that follow this account show the theme a signed-out page has.
  useEffect(
    () => () => {
      document.documentElement.dataset.theme = "system";
    },
    [],
  );
  const { update, installEvent, notice } = useAppInstall();
  // These keep their state while closed (a running update, a terminal), so once opened they stay mounted.
  const computerLoaded = useOnceActive(panel?.kind === "computer");
  // Phone navigation hides one screen behind inert, so move focus to the one shown.
  const shownRail = useRef(railOpen);
  useEffect(() => {
    if (!mobile || shownRail.current === railOpen) return;
    shownRail.current = railOpen;
    (railOpen
      ? (document.querySelector<HTMLElement>(".bot-rail [data-here]") ??
        document.querySelector<HTMLElement>(".bot-rail .home-account"))
      : document.querySelector<HTMLElement>("[aria-label='Back to assistants']")
    )?.focus();
  }, [railOpen, mobile]);
  const selectBot = useStableCallback((id: string) => {
    persistPosition(true);
    setOrigins([]);
    setView("conversation");
    setBotId(id);
    setRailOpen(false);
    setError("");
  });
  const back = useStableCallback(() => {
    if (!origin) return setRailOpen(true);
    returning.current = true;
    setOrigins(origins.slice(0, -1));
    setView(origin);
  });
  const selectRoom = useStableCallback((id: string) => {
    persistPosition(true);
    setOrigins([]);
    setView("group");
    setRoomId(id);
    setRailOpen(false);
    setError("");
  });
  // A sign-out that the server takes starts the app again at sign-in, in every tab.
  const signOut = async () => {
    if (!userId) return;
    const mark = accountMark();
    await notifications.disable();
    if (accountStill(mark)) await signOutOf(userId);
  };
  // Home is memoized, so its handlers keep one identity across renders.
  const scrolled = useCallback(() => persistPosition(), [persistPosition]);
  const showView = useStableCallback((next: View) => {
    setOrigins([]);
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
  const [setupBot, setSetupBot] = useState<string>();
  const createPersonal = () => {
    setChoosingMain(false);
    setSetupBot(undefined);
    setPanel({ kind: "settings", bot: "new", fromMain: true });
  };
  // A refusal that comes after the server saved the change still shows what it saved.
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
  const [asking, setAsking] = useState<{ botId: string; text: string; seq: number } | null>(null);
  const askSeq = useRef(0);
  const consumedAskSeq = useRef(0);
  const askMain = useStableCallback((id: string, text: string) => {
    askSeq.current += 1;
    setAsking({ botId: id, text, seq: askSeq.current });
    setPanel(null);
    selectBot(id);
  });
  useEffect(() => {
    if (!asking || asking.botId !== botId || !draftReady) return;
    const { text, seq } = asking;
    if (consumedAskSeq.current === seq) return;
    consumedAskSeq.current = seq;
    setAsking((current) => (current?.seq === seq ? null : current));
    setDraft((previous) => ({
      ...previous,
      dirty: true,
      text: previous.text.trim() ? `${previous.text.trimEnd()}\n\n${text}` : text,
    }));
  }, [asking, botId, draftReady, setDraft]);
  // A handoff in a transcript opens the other assistant's chat, and scrolls to a matching exchange message if loaded.
  const pendingExchange = useRef<OpenChatDetail | null>(null);
  useEffect(() => {
    const opened = (event: Event) => {
      const detail = (event as CustomEvent<Partial<OpenChatDetail>>).detail;
      if (detail?.botId) {
        pendingExchange.current =
          detail.snippet || detail.createdAt
            ? {
                botId: detail.botId,
                ...(detail.snippet !== undefined ? { snippet: detail.snippet } : {}),
                ...(detail.createdAt !== undefined ? { createdAt: detail.createdAt } : {}),
              }
            : null;
        setPanel(null);
        selectBot(detail.botId);
      }
    };
    window.addEventListener(OPEN_CHAT_EVENT, opened);
    return () => window.removeEventListener(OPEN_CHAT_EVENT, opened);
  }, [selectBot]);
  useEffect(() => {
    const target = pendingExchange.current;
    if (!target || target.botId !== botId || conversation?.botId !== botId) return;
    pendingExchange.current = null;
    const match = findExchangeMatch(conversation.messages, target);
    if (match) history.openMessage(match.id, true);
  }, [botId, conversation, history]);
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
    const choosable = boot?.bots.filter((bot) => !isReservedGroupHandle(bot.id)).length ?? 0;
    const hint = pendingCreate
      ? undefined
      : !catalog?.canSend
        ? (catalog?.reason ?? "Group chats are unavailable right now.")
        : boot && !boot.connection.connected
          ? "Reconnect to WildBots to make a group chat."
          : undefined;
    return {
      rooms,
      roomId,
      pending: pendingCreate,
      onSelect: selectRoom,
      onCreate: newGroup,
      canCreate:
        !!pendingCreate || (catalog?.supported === true && choosable >= GROUP_LIMITS.minMembers),
      ...(hint !== undefined ? { hint } : {}),
    };
  }, [rooms, roomId, pendingCreate, selectRoom, newGroup, catalog, boot]);
  const [overlay, setOverlay] = useState<"palette" | "shortcuts" | "stop" | null>(null);
  const closeOverlay = useCallback(() => setOverlay(null), []);
  // Search from the palette opens Search & saved with the words already searched.
  const [findQuery, setFindQuery] = useState<{ text: string; id: number }>();
  const [findTabRequest, setFindTabRequest] = useState<{
    tab: "search" | "saved" | "automations";
    id: number;
  }>();
  const openDiscoveryTab = useStableCallback((tab: "search" | "saved" | "automations") => {
    setFindTabRequest((previous) => ({ tab, id: (previous?.id ?? 0) + 1 }));
    showView("find");
  });
  const searchMessages = useStableCallback((text: string) => {
    setFindQuery((previous) => ({ text, id: (previous?.id ?? 0) + 1 }));
    openDiscoveryTab("search");
  });
  // Search asks for its own page, so an earlier visit to Automations can't answer for it.
  const showFromHome = useStableCallback((next: View) =>
    next === "find" ? openDiscoveryTab("search") : showView(next),
  );
  const [findTab, setFindTab] = useState(() => new URLSearchParams(location.search).get("tab"));
  const automationsOpen = view === "find" && findTab === "automations";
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
  const openFromList = (source: ListView, id: string, messageId?: string) => {
    if (messageId) openMessage(id, messageId);
    else selectBot(id);
    setOrigins([...origins, source]);
  };
  const [focusReminderId, setFocusReminderId] = useState<string | undefined>(() =>
    initialReminder(),
  );
  const onReminderFocused = useStableCallback(() => {
    setFocusReminderId(undefined);
    clearReminderParam();
  });
  const goTo = (destination: Destination) => {
    if ("view" in destination) {
      if (destination.view === "group") return selectRoom(destination.roomId);
      if (destination.view === "accounts")
        return setPanel({ kind: "preferences", destination: { kind: "accounts" } });
      if (destination.view === "today") setFocusReminderId(destination.reminderId);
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
    else if (kind === "settings" && panel?.kind === "settings" && panel.fromMain)
      setChoosingMain(true);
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
    const draft = draftSource.get();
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
      text: text
        ? previous.text.trim()
          ? `${previous.text.trimEnd()}\n\n${text}`
          : text
        : previous.text,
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
    (ownConversation?.attention?.length ?? 0) + (ownConversation?.confirmations?.length ?? 0);
  const checkingConnection = session.checkingConnection;
  // A fact about the draft, not the draft: App renders again when it flips, never per keystroke.
  const draftFilled = useDraftSelector(
    draftSource,
    (draft) => draft.botId === botId && (!!draft.text.trim() || draft.attachments.length > 0),
  );
  const hasDraft = inChat && draftFilled;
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
  const stepTurn = (direction: -1 | 1) => {
    const viewEl = scroll.current;
    if (!viewEl || view !== "conversation" || (mobile && railOpen)) return false;
    const turns = [...viewEl.querySelectorAll<HTMLElement>(".conversation-turn")];
    if (!turns.length) return false;
    renderTurns(viewEl);
    const topEdge = viewEl.getBoundingClientRect().top + 16;
    const target =
      direction < 0
        ? ([...turns].reverse().find((turn) => turn.getBoundingClientRect().top < topEdge - 4) ??
          turns[0])
        : turns.find((turn) => turn.getBoundingClientRect().top > topEdge + 4);
    if (!target) return false;
    const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
    target.scrollIntoView?.({ block: "start", behavior: reduced ? "auto" : "smooth" });
    return true;
  };
  useShortcuts({
    palette: () => {
      if (!boot) return false;
      setOverlay((current) => (current === "palette" ? null : "palette"));
      return undefined;
    },
    pinned: ({ digit }) => {
      if (!boot) return false;
      const pinned = pinnedShortcutBots(boot.preferences, boot.bots, boot.channels);
      const bot = pinned[digit! - 1];
      if (!bot) return false;
      setOverlay(null);
      setPanel(null);
      selectBot(bot.id);
      return undefined;
    },
    focusComposer: () => {
      if (!boot || (mobile && railOpen)) return false;
      const id =
        view === "conversation" && liveBot
          ? "message"
          : view === "group" && roomId
            ? "group-message"
            : null;
      if (!id) return false;
      const input = document.getElementById(id);
      if (!(input instanceof HTMLTextAreaElement) || input.disabled) return false;
      input.focus();
      return undefined;
    },
    jumpLatest: () => {
      if (!boot || (mobile && railOpen)) return false;
      if (view === "conversation" && liveBot) {
        history.jumpToLatest();
        scroll.current?.focus({ preventScroll: true });
        return;
      }
      if (view === "group" && roomId) {
        window.dispatchEvent(new CustomEvent("wildbots:jump-latest", { detail: { roomId } }));
        return;
      }
      return false;
    },
    artifacts: () => {
      if (!boot || (mobile && railOpen) || view !== "conversation" || !liveBot) return false;
      window.dispatchEvent(
        new CustomEvent("wildbots:artifacts", { detail: { botId: liveBot.id } }),
      );
      return undefined;
    },
    prevTurn: () => stepTurn(-1),
    nextTurn: () => stepTurn(1),
    stop: () => {
      if (!canStop) return false;
      setStopQuestion({ run: shownRun, renewed: false });
      setOverlay("stop");
      return undefined;
    },
    help: () => {
      if (!boot) return false;
      setOverlay("shortcuts");
      return undefined;
    },
    undo: () => toast.undo(),
  });
  useAppBadge(boot ? badgeCount(boot.bots, shownBotId, readThrough, ownConversation) : 0);
  // On a phone, one step in from home is one history entry: a chat, group, Today or Search, or anything laid over home.
  // The system Back and the browser's Back take the step the on-screen Back takes, closing what covers the screen first.
  const covered = !!panel || overlay !== null || creatingGroup || choosingMain;
  const outputsBack = useRef<(() => boolean) | null>(null);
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
      setSetupBot(undefined);
      return true;
    }
    // The new group form asks before discarding a name or choices, the way an edited sheet does.
    if (creatingGroup) {
      const offered = panelClose.current;
      if (offered) offered.close(() => {});
      else setCreatingGroup(false);
      return true;
    }
    if (view === "outputs" && outputsBack.current?.()) return true;
    back();
    // A list beneath this chat still occupies the phone's one step over home.
    return !!origin;
  });
  const stepForward = useStableCallback(() => {
    if (mobile) setRailOpen(false);
  });
  useBackNavigation({
    depth: mobile && !session.auth && !!boot && (!railOpen || covered) ? 1 : 0,
    stepBack,
    stepForward,
    syncUrl,
  });
  if (session.auth) return <SignIn />;
  if (!boot) return <Connecting unavailable={appUnavailable} retry={refreshSession} />;
  const selected = boot.bots.find((bot) => bot.id === botId);
  const known: ActivityState = conversation?.activity.state || selected?.activity || "idle";
  const reported: ActivityState = connectionShown && connectionLost ? "disconnected" : known;
  const sent = conversation?.botId === botId && awaitingTurn(echoes, conversation, echoNow);
  const listed: ActivityState = sent ? "thinking" : known;
  const state: ActivityState = connectionShown ? "disconnected" : listed;
  const active = ["thinking", "working", "waiting", "blocked"].includes(reported);
  const showActivity = state !== "idle" && state !== "done" && state !== "disconnected";
  const avatarState = state === "done" ? "idle" : state;
  const open = openPanel;
  const detailsBot =
    panel?.kind === "details" ? boot.bots.find((bot) => bot.id === panel.botId) : undefined;

  return (
    <div className="app-shell mt-[var(--keyboard-top,0px)] flex h-[var(--keyboard-height,100dvh)] min-h-0 overflow-hidden">
      <ConnectionAnnouncer
        shown={connectionShown || liveDown}
        recoveries={outage.recoveries}
        connection={boot.connection}
        offline={offline}
        appUnavailable={appUnavailable}
        chatOnly={!appShown}
        liveOnly={!connectionShown}
        lasting={lasting}
        hasDraft={hasDraft}
      />
      <Sidebar
        voiceHost={setVoiceHost}
        boot={boot}
        botId={botId}
        {...(shownBotId !== undefined ? { shownBotId } : {})}
        {...(() => {
          const openBotId = openPage?.botId ?? shownBotId;
          return openBotId !== undefined ? { openBotId } : {};
        })()}
        {...(openReason?.text !== undefined ? { openReasonText: openReason.text } : {})}
        {...(openReason?.needs !== undefined ? { openReasonNeeds: openReason.needs } : {})}
        readThrough={readThrough}
        groups={homeGroups}
        view={view}
        state={listed}
        connectionLost={appShown}
        offline={offlineShown}
        mobile={mobile}
        open={railOpen}
        update={update}
        onSelectBot={selectBot}
        onView={showFromHome}
        onAutomations={openDiscoveryTab}
        automationsOpen={automationsOpen}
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
        className="conversation-panel relative flex min-h-0 min-w-0 flex-1 flex-col justify-end [padding-right:env(safe-area-inset-right)] [padding-left:env(safe-area-inset-left)] [&>.app-update]:mx-3 [&>.app-update]:my-2.5"
        inert={mobile && railOpen}
        onClickCapture={(event) => {
          if (view === "conversation" || view === "group") return;
          const button = (event.target as Element).closest("button");
          const panel = button?.closest<HTMLElement>(".discovery-panel, .today-panel");
          if (button && panel) positions.current.set(view, { button, panel, top: panel.scrollTop });
        }}
        {...(view === "conversation" ? tintProps(selected) : {})}
        data-own-bubble={boot.preferences.ownBubble === "solid" ? "solid" : undefined}
      >
        <ChatHeader
          offline={offlineShown}
          view={view}
          automationsOpen={automationsOpen}
          boot={boot}
          {...(selected !== undefined ? { selected } : {})}
          {...(rooms.find((room) => room.room_id === roomId) !== undefined
            ? { room: rooms.find((room) => room.room_id === roomId)! }
            : {})}
          modelLocked={connectionLost || sending}
          onModelSaved={refreshSession}
          avatarState={avatarState}
          railOpen={railOpen}
          onOpenRail={back}
          {...(origin === "find"
            ? { backLabel: "Back to results" }
            : origin === "today"
              ? { backLabel: "Back to Today" }
              : origin === "outputs"
                ? { backLabel: "Back to Outputs" }
                : {})}
          onDetails={showDetails}
        />
        {!chatOnScreen &&
          (mobile && railOpen && voiceHost ? (
            createPortal(<DictationBanner dictation={dictation} openChat={selectBot} />, voiceHost)
          ) : (
            <DictationBanner dictation={dictation} openChat={selectBot} />
          ))}
        {viewDock.length > 0 && (
          <div className="view-dock mx-auto mt-4 box-border w-full max-w-[calc(720px+64px)] shrink-0 px-8 phone:mt-3 phone:px-4">
            <StatusDock items={viewDock} />
          </div>
        )}
        {/* On a computer the rail is always beside this, so its notice is enough. In a chat it joins the composer's dock. */}
        {mobile && !(view === "conversation" && selected) && <UpdateNotice update={update} />}
        {findLoaded && (
          <Activity mode={view === "find" ? "visible" : "hidden"}>
            <Loading fill>
              <DiscoveryPanel
                key={boot.user.id}
                bootstrap={boot}
                {...(findQuery !== undefined ? { search: findQuery } : {})}
                {...(findTabRequest !== undefined ? { tabRequest: findTabRequest } : {})}
                onTabChange={setFindTab}
                onOpenMessage={(id, messageId) => openFromList("find", id, messageId)}
                onOpenBotDetails={(id) => openPanel({ kind: "details", botId: id })}
                onEditBotRoutines={(bot) =>
                  openPanel({ kind: "settings", bot, initialTab: "automation" })
                }
                onRoutine={(id, routineId, resultId) =>
                  setPanel({ kind: "routine", botId: id, routineId, resultId })
                }
                notify={toast.show}
              />
            </Loading>
          </Activity>
        )}
        {view === "group" && (
          <Loading key="group" fill>
            <GroupRoomView
              key={`${boot.user.id}:${roomId}`}
              bootstrap={boot}
              roomId={roomId}
              canSend={catalog?.canSend ?? false}
              {...(catalog?.reason !== undefined ? { reason: catalog.reason } : {})}
              onChanged={reloadGroups}
              onArchived={() => {
                reloadGroups();
                setRoomId("");
                showView("today");
              }}
            />
          </Loading>
        )}
        {view === "lists" && (
          <Loading key="lists" fill>
            <ListsPanel key={boot.user.id} />
          </Loading>
        )}
        {(view === "outputs" || origins.includes("outputs")) && (
          <Activity mode={view === "outputs" ? "visible" : "hidden"}>
            <Loading fill>
              <OutputsPanel
                key={boot.user.id}
                backRef={outputsBack}
                bootstrap={boot}
                onOpenMessage={(id, messageId) => openFromList("outputs", id, messageId)}
              />
            </Loading>
          </Activity>
        )}
        {(view === "today" || origins.includes("today")) && (
          <Activity mode={view === "today" ? "visible" : "hidden"}>
            <Loading fill>
              <TodayPanel
                key={boot.user.id}
                bootstrap={boot}
                notify={toast.show}
                onOpen={(id, routineId) => {
                  openFromList("today", id);
                  if (routineId) setPanel({ kind: "routine", botId: id, routineId });
                }}
                onOpenMessage={(id, messageId) => openFromList("today", id, messageId)}
                onOpenBotMemory={(bot) =>
                  openPanel({ kind: "settings", bot, initialTab: "memory" })
                }
                onOutputs={() => {
                  setOrigins(["today"]);
                  setView("outputs");
                }}
                onBrainDump={openBrainDump}
                {...(focusReminderId !== undefined ? { focusReminderId } : {})}
                onReminderFocused={onReminderFocused}
              />
            </Loading>
          </Activity>
        )}
        {view === "conversation" && (
          <>
            <Conversation
              boot={boot}
              {...(selected !== undefined ? { selected } : {})}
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
              {...(readThrough[botId] !== undefined ? { readThroughAt: readThrough[botId] } : {})}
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
                draft={draftSource}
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
                {...(() => {
                  const waiting = waitingPlaceholder(ownConversation, boot.user.id);
                  return waiting !== undefined ? { waiting } : {};
                })()}
                send={sendMessage}
                reviewed={reviewed}
                setReviewed={setReviewed}
                stopping={stopping}
                onStop={stopShownRun}
                dock={dock}
                talkHost={mobile && railOpen ? voiceHost : null}
                dictation={dictation}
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
            personal={panel.fromMain}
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
              return () => {
                if (deleted.current === id) deleted.current = "";
              };
            }}
            onOpenRoutine={(botId, routineId) => {
              selectBot(botId);
              setPanel({ kind: "routine", botId, routineId });
            }}
            editPreferences={editPreferences}
            saveRefusal={saveRefusal}
            onSaved={() => void session.refreshAfterChange()}
            onCreated={
              panel.fromMain
                ? setSetupBot
                : (id) =>
                    void session.refreshAfterChange().then((next) => {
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
            {...(panel.newSection !== undefined ? { startNewSection: panel.newSection } : {})}
            editPreferences={editPreferences}
            saveRefusal={saveRefusal}
            onFind={findInChat}
            applyPreferences={session.applyPreferences}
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
            {...(panel.resultId !== undefined ? { resultId: panel.resultId } : {})}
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
            {...(panel?.kind === "computer" && panel.tab !== undefined
              ? { initialTab: panel.tab }
              : {})}
            open={panel?.kind === "computer"}
            {...(panel?.kind === "computer" && panel.take !== undefined
              ? { take: panel.take }
              : {})}
            {...(panel?.kind === "computer" && panel.terminal !== undefined
              ? { terminal: panel.terminal }
              : {})}
            onClose={() => closePanels("computer")}
          />
        </Loading>
      )}
      {panel?.kind === "preferences" && (
        <Loading>
          <PreferencesDialog
            {...(panel.destination !== undefined ? { destination: panel.destination } : {})}
            boot={boot}
            editPreferences={editPreferences}
            saveRefusal={saveRefusal}
            notifications={notifications}
            installEvent={installEvent}
            notice={notice}
            onClose={() => sheetClosed("preferences")}
            closer={panelClose}
            onSignOut={signOut}
            unsynced={!!draftSource.get().dirty || !!pending || hasPendingUploads}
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
            {...(() => {
              const initialBotId = panel.botId ?? (botId || boot.bots[0]?.id);
              return initialBotId !== undefined ? { initialBotId } : {};
            })()}
            accountScope={boot.user.id}
            onClose={() => closePanels("integrations")}
          />
        </Loading>
      )}
      {panel?.kind === "braindump" &&
        (() => {
          const main = boot.bots.find((bot) => bot.id === boot.preferences.mainBotId);
          return main && mainEligible(main, boot.user.id) ? (
            <Loading>
              <BrainDumpDialog
                key={main.id}
                userId={boot.user.id}
                closer={panelClose}
                chatDictation={dictation}
                main={main}
                voiceSupported={typeof MediaRecorder !== "undefined"}
                onClose={() => sheetClosed("braindump")}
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
                applyPreferences={session.applyPreferences}
                onCreate={createPersonal}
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
                closer={panelClose}
                onClose={() => sheetClosed("channel-create")}
                onCreated={(id) => {
                  sheetClosed("channel-create");
                  void session.refreshAfterChange().then((next) => {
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
            {...(homeGroups.canCreate
              ? {
                  onNewGroup: () => {
                    setPanel(null);
                    newGroup();
                  },
                }
              : {})}
            {...(shownBotId !== undefined ? { shownBotId } : {})}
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
            {...(selected && view === "conversation"
              ? { onFind: () => findInChat(selected.id) }
              : {})}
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
            applyPreferences={session.applyPreferences}
            onCreate={createPersonal}
            {...(setupBot !== undefined ? { selectedId: setupBot } : {})}
            onMakePersonal={(bot) => setPanel({ kind: "settings", bot })}
            onClose={() => {
              setChoosingMain(false);
              setSetupBot(undefined);
            }}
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
          {...(connectionLost
            ? {
                unavailable: connectionShown ? WAITING_FOR_CONNECTION : CHECKING_CONNECTION,
              }
            : {})}
          onStop={confirmStop}
          onClose={closeOverlay}
        />
      )}
      <Toast toast={toast.toast} onDismiss={toast.dismiss} onUndo={toast.undo} />
    </div>
  );
}
