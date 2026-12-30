import { matchCombo, shortcuts } from "./shortcuts";
import {
  lazy,
  memo,
  Suspense,
  useEffect,
  useInsertionEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { RefCallback, RefObject } from "react";
import type { ActivityState, Bootstrap, Bot, FileRef, Message } from "../shared/types";
import { Avatar } from "../components/Avatar";
import { avatarProp } from "../components/avatar-motion";
import { MessageMarkdown, ReplyMarkdown } from "../components/MessageMarkdown";
import { ConnectionPanel } from "../components/ConnectionPanel";
import { Icon } from "../components/Icon";
import { NotificationOnboarding } from "../components/DeviceNotifications";
import type { useDeviceNotifications } from "../components/use-device-notifications";
import { openComputer, usesComputer } from "../components/ComputerHandoffCard";
import {
  ExchangeBots,
  exchangeDisplay,
  exchangeWork,
  isAgentExchange,
} from "../components/AgentExchange";
import { T3ThreadCard } from "../components/T3ThreadCard";
import { t3ThreadLaunch } from "../shared/t3-code";
import { Shimmer } from "../components/Shimmer";
import { ComputerPeek } from "../components/ComputerPeek";
import { WorkTape } from "./WorkTape";
import { receipt } from "../shared/discovery";
import { toolTitle } from "../shared/tool-name";
import { decisionStates } from "../shared/unread";
import { activityAction } from "../shared/activity-sentence";
import { MAX_ATTACHMENTS } from "../shared/uploads";
import { messageOrigin } from "../shared/message-origin";
import type { SavedConversation } from "./storage";
import type { SentEcho } from "./sent-echo";
import { CHECKING_CONNECTION, type useConversation } from "./use-conversation";
import { useStableCallback } from "./use-stable-callback";
import { useTurnRetry } from "./use-turn-retry";
import { useReplyKeys } from "./reply-keys";
import { renderTurns } from "./render-turns";
import { AttentionList } from "./AttentionList";
import { ActionConfirmationCard } from "../components/ActionConfirmationCard";
import { botCapability } from "./harness";
import { FindBar } from "./FindBar";
import { ApiError, request as apiRequest } from "../client-api";
import { MessageMeta, QuoteSelection, TranscriptTools } from "./ReplyActions";
import { useReplySpeech } from "./use-reply-speech";
import { useSavedItems } from "./use-saved-items";
import { useTalkLive } from "./talk-live";
import { quoteBlock, regenerateTarget } from "./transcript-logic";
import { RoutineRunCard } from "../components/RoutineRunCard";
import { placeRuns, type RoutineRun } from "../shared/routine-runs";
import { useRoutineRuns } from "./use-routine-runs";
import { ReplyFiles } from "./ReplyFiles";
import { DraftRevisions } from "../components/EmailDraftCard";
import { continueDraftRevisions } from "../shared/draft-diff";
import { unknownEarlierFiles, type Artifact } from "../shared/artifacts";
import {
  continueChips,
  continueTurns,
  settleChips,
  settleRevisions,
  settleTurns,
  useSettledWindow,
  type Turn,
} from "./transcript-window";
import {
  captureUnreadAnchor,
  planTurnDividers,
  useLocalDay,
  type TurnDividers,
  type UnreadAnchor,
} from "./transcript-dates";
import { useEarlierFiles } from "./use-earlier-files";
import { sameFiles, sameTurn } from "./conversation/turn-equality";
import {
  ExchangeMessages,
  FileLink,
  HistoryEdge,
  HistorySkeleton,
  isPrivateAssistant,
  isReplyRow,
  latestReasoning,
  TurnWork,
  UNKNOWN_SENDER,
} from "./conversation/TurnDetails";
const ArtifactsPanel = lazy(() =>
  import("../components/Artifacts").then((module) => ({ default: module.ArtifactsPanel })),
);
const activeStates: ActivityState[] = ["thinking", "working", "waiting", "blocked"];
const noMessages: Message[] = [];
const noChips = new Map<string, Artifact[]>();
const findMessageElement = (container: HTMLElement, messageId: string): HTMLElement | null => {
  const escaped =
    typeof CSS !== "undefined" && typeof CSS.escape === "function"
      ? CSS.escape(messageId)
      : messageId.replace(/["\\]/g, "\\$&");
  return container.querySelector<HTMLElement>(`[data-message-id="${escaped}"]`);
};
const isMessageVisibleInContainer = (container: HTMLElement, messageId: string): boolean => {
  if (container.clientHeight <= 0) return false;
  const node = findMessageElement(container, messageId);
  if (!node) return false;
  const containerRect = container.getBoundingClientRect();
  const nodeRect = node.getBoundingClientRect();
  if (containerRect.height <= 0 || nodeRect.height <= 0) return false;
  return nodeRect.top >= containerRect.top - 1 && nodeRect.top < containerRect.bottom;
};
/**
 * Memoized, with stable callbacks from App, so a keystroke in the composer, which changes App's draft,
 * does not re-render the transcript, its decisions, or its activity avatar.
 */
export const Conversation = memo(function Conversation({
  boot,
  selected,
  botId,
  conversation,
  canonical,
  ownRows,
  echo,
  state,
  showActivity,
  avatarState,
  connectionLost,
  connectionShown,
  offline,
  appUnavailable,
  checkingConnection,
  reconnect,
  error,
  setError,
  notifications,
  scroll,
  endSpace,
  content,
  history,
  reply,
  onScroll,
  onCreate,
  onDraft,
  onRoutineResults,
  onHideRoutineRuns,
  startFormSend,
  settleFormSend,
  readThroughAt,
  computerOpen = false,
  reviewed = false,
}: {
  boot: Bootstrap;
  selected?: Bot;
  botId: string;
  /** Includes the echo of a message still on its way, which is drawn as sending. */
  conversation: SavedConversation | null;
  /** The conversation as the server has it, without messages still drawn from this device. */
  canonical: SavedConversation | null;
  /** The saved messages with no sender that are this person's own sends; see ownSentRows. */
  ownRows: ReadonlySet<string>;
  startFormSend: TranscriptTools["startFormSend"];
  settleFormSend: TranscriptTools["settleFormSend"];
  echo: SentEcho | null;
  state: ActivityState;
  showActivity: boolean;
  avatarState: ActivityState;
  /** A read just failed, or the connection is down: actions that need it are refused. */
  connectionLost: boolean;
  /** The connection is down, as the chat shows it. It follows `connectionLost` after a grace period; see useOutage. */
  connectionShown: boolean;
  offline: boolean;
  appUnavailable: boolean;
  checkingConnection: boolean;
  reconnect: () => Promise<void>;
  error: string;
  setError: (message: string) => void;
  notifications: ReturnType<typeof useDeviceNotifications>;
  scroll: RefObject<HTMLDivElement | null>;
  endSpace: RefObject<HTMLDivElement | null>;
  content: RefCallback<HTMLDivElement>;
  history: ReturnType<typeof useConversation>["history"];
  reply: ReturnType<typeof useConversation>["reply"];
  onScroll: () => void;
  onCreate: () => void;
  /** Adds to the person's draft without replacing it. Returns false while a send is on its way; otherwise how many files did not fit. */
  onDraft: (text: string, files?: FileRef[]) => number | false;
  /** Opens a routine's full results at one run. */
  onRoutineResults: (routineId: string, resultId: string) => void;
  /** Keeps a routine's runs out of this chat, with a way back. */
  onHideRoutineRuns: (routineId: string, routineName: string) => void;
  /** The latest message time previously read in this session, for the initial "New messages" divider. */
  readThroughAt?: string;
  /** The full computer view is open, so the transcript's small live view steps aside. */
  computerOpen?: boolean;
  /** The person reviewed an interrupted task in the message box; form cards send under the same review. */
  reviewed?: boolean;
}) {
  const prefs = boot.preferences;
  const advanced = prefs.presentation === "advanced";
  // Work over the whole window is done once for the settled messages and continued over the live
  // rows, so a streaming reply costs its own rows, not the window's. See transcript-window.ts.
  const { settled, live } = useSettledWindow(conversation?.messages ?? noMessages);
  const settledTurns = useMemo(() => settleTurns(settled, advanced), [settled, advanced]);
  const blocks = useMemo(
    () => continueTurns(settledTurns, live, conversation?.toolCalls),
    [settledTurns, live, conversation?.toolCalls],
  );
  // Each reply's files, attributed from the same history as the Outputs panel. A window that starts
  // after the beginning reads the files before it, only when it holds a reply with files of its own.
  const files = conversation?.files,
    loaded = !!conversation;
  const ownChips = useMemo(() => settleChips(settled, files, noMessages), [settled, files]);
  const candidates = useMemo(
    () => loaded && continueChips(ownChips, settled, live, files, noMessages).size > 0,
    [loaded, ownChips, settled, live, files],
  );
  const earlierFiles = useEarlierFiles(botId, conversation, candidates);
  // Until the files before the window are known, a file in it may be the person's or an earlier turn's, so it has no chips.
  const unknownEarlier = !!conversation && unknownEarlierFiles(conversation, earlierFiles.messages);
  const earlier = earlierFiles.messages ?? noMessages;
  const windowChips = useMemo(
    () => (earlier.length ? settleChips(settled, files, earlier) : ownChips),
    [earlier, ownChips, settled, files],
  );
  const replyFiles = useMemo(
    () =>
      !loaded || unknownEarlier
        ? noChips
        : continueChips(windowChips, settled, live, files, earlier),
    [loaded, unknownEarlier, windowChips, settled, live, files, earlier],
  );
  // Email drafts that revise an earlier one here, so their cards can mark what changed. The map keeps
  // its identity while the live rows add no draft, so the cards reading it do not re-render.
  const settledRevisions = useMemo(() => settleRevisions(settled), [settled]);
  const revisions = useMemo(
    () => continueDraftRevisions(settledRevisions, live).revisions,
    [settledRevisions, live],
  );
  // Capture the initial read-through / readPosition boundary once per chat visit so the
  // "New messages" divider stays stable while reading and clears on send or when switching chats.
  const [visitAnchor, setVisitAnchor] = useState<{
    botId: string;
    captured: boolean;
    jumped?: boolean;
    anchor: UnreadAnchor | null;
  }>({ botId, captured: false, anchor: null });
  if (visitAnchor.botId !== botId) {
    setVisitAnchor(
      canonical?.botId === botId
        ? {
            botId,
            captured: true,
            anchor: echo
              ? null
              : captureUnreadAnchor(canonical.messages, canonical.readPosition, readThroughAt),
          }
        : { botId, captured: false, anchor: null },
    );
  } else if (echo && visitAnchor.anchor) {
    setVisitAnchor({ botId, captured: true, anchor: null });
  } else if (!visitAnchor.captured && canonical?.botId === botId) {
    setVisitAnchor({
      botId,
      captured: true,
      anchor: echo
        ? null
        : captureUnreadAnchor(canonical.messages, canonical.readPosition, readThroughAt),
    });
  }
  const activeAnchor = visitAnchor.botId === botId && !echo ? visitAnchor.anchor : null;
  const today = useLocalDay();
  const dividers = useMemo(
    () =>
      planTurnDividers(
        blocks.map((block) => ({ timestamp: turnTime(block), messageIds: block.order })),
        { unreadAnchor: activeAnchor, now: today.at },
      ),
    [blocks, activeAnchor, today.at],
  );
  const firstUnread = blocks[dividers.unreadIndex]?.messages[0]?.id;
  const rawSavedPlace = activeAnchor?.readMessageId;
  const savedPlace =
    rawSavedPlace && !rawSavedPlace.endsWith("-inflight") ? rawSavedPlace : undefined;
  const latestSettledId = canonical?.messages.findLast(
    (message) => !message.id.endsWith("-inflight"),
  )?.id;
  const resume =
    savedPlace &&
    savedPlace !== latestSettledId &&
    (history.earlier ||
      blocks.some((block) => block.messages.some((message) => message.id === savedPlace)))
      ? savedPlace
      : undefined;
  const [seenUnread, setSeenUnread] = useState<{ botId: string; messageId: string } | null>(null);
  // Run after parent layout effects (useConversation) finish placing scrollTop, so an unread turn
  // near the top of the page is not marked visible at scrollTop 0 before jumping to the end.
  useEffect(() => {
    if (!firstUnread) return;
    if (seenUnread?.botId === botId && seenUnread.messageId === firstUnread) return;
    const container = scroll.current;
    if (!container) return;
    const markSeen = () => {
      setSeenUnread((prev) =>
        prev?.botId === botId && prev.messageId === firstUnread
          ? prev
          : { botId, messageId: firstUnread },
      );
    };
    if (isMessageVisibleInContainer(container, firstUnread)) {
      markSeen();
      return;
    }
    if (typeof IntersectionObserver === "undefined") return;
    const node = findMessageElement(container, firstUnread);
    if (!node) return;
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (
            entry.isIntersecting &&
            (!entry.rootBounds || entry.boundingClientRect.top >= entry.rootBounds.top - 1)
          ) {
            markSeen();
            observer.disconnect();
            return;
          }
        }
      },
      { root: container, threshold: 0 },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [botId, firstUnread, scroll, seenUnread, blocks.length]);
  const unreadSeen =
    !!firstUnread && seenUnread?.botId === botId && seenUnread.messageId === firstUnread;
  // When the first unread message is already visible (or has been seen), suppress the pill instead
  // of falling back to an earlier "Resume reading" position.
  const catchUp = firstUnread ? (unreadSeen ? undefined : firstUnread) : resume;
  // The Outputs panel opened from a chip, on one file or, from "+N more", on the first.
  const [artifactFocus, setArtifactFocus] = useState<{ fileId?: string | undefined } | null>(null);
  const openFile = useStableCallback((fileId?: string) => setArtifactFocus({ fileId }));
  const jumpToArtifactMessage = useStableCallback((messageId: string) => {
    history.openMessage(messageId);
  });
  // Routine runs sit among the turns by time. See src/shared/routine-runs.ts for the rules.
  const hiddenRoutines = useMemo(
    () =>
      (prefs.hiddenRoutineRuns ?? [])
        .filter((entry) => entry.botId === botId)
        .map((entry) => entry.routineId),
    [prefs.hiddenRoutineRuns, botId],
  );
  const routinesCap = botCapability(boot, selected, "routines");
  const chatCap = botCapability(boot, selected, "chat");
  const idempotencyCap = botCapability(boot, selected, "idempotency");
  const runs = useRoutineRuns({
    botId,
    messages: canonical?.botId === botId ? canonical.messages : undefined,
    complete: history.complete,
    enabled: !!selected && !!routinesCap.supported,
    hiddenRoutines,
  });
  const runSlots = useMemo(() => placeRuns(blocks.map(turnTime), runs), [blocks, runs]);
  const runActions = useMemo(
    () => ({ onResults: onRoutineResults, onHide: onHideRoutineRuns }),
    [onRoutineResults, onHideRoutineRuns],
  );
  const runningCall = connectionShown
    ? undefined
    : conversation?.toolCalls?.findLast((call) => call.status === "running");
  const prop = avatarProp(runningCall?.name);
  const action = activityAction(state, conversation?.activity.detail, {
    offline,
    connectionLost: connectionShown,
  });
  const running = !!conversation && activeStates.includes(conversation.activity.state);
  // The running turn's one live row: the current tool's receipt, and in Advanced, the latest reasoning line.
  // While a person has to decide, the tool that asked them is not getting on with anything.
  const liveTool =
    runningCall && !decisionStates.has(state)
      ? `${receipt(runningCall).label} · ${toolTitle(runningCall.name)}`
      : undefined;
  const liveThought =
    advanced && conversation && running && !connectionShown
      ? latestReasoning(conversation.messages)
      : undefined;
  // The running turn's tools so far. The server lists only the current turn's calls while it runs.
  const turnCalls =
    conversation && running && !connectionShown ? (conversation.toolCalls ?? []) : [];
  const peeking = !!selected && !computerOpen && turnCalls.some((call) => usesComputer(call.name));
  // Short results of reply actions, each its own node so a repeat still reads out.
  const [notice, setNotice] = useState<{ id: number; text: string } | null>(null);
  const announce = useStableCallback((text: string) =>
    setNotice((previous) => ({ id: (previous?.id ?? 0) + 1, text })),
  );
  const attachArtifactToDraft = useStableCallback((file: FileRef) => {
    const left = onDraft("", [file]);
    if (left === false) return announce("Your message is still sending. Attach once it has gone.");
    announce(
      left
        ? `Couldn't attach ${file.name}: a message can carry only ${MAX_ATTACHMENTS} files.`
        : `Attached ${file.name} to your message.`,
    );
    requestAnimationFrame(() => document.getElementById("message")?.focus());
  });
  const focusComposerEnd = () => {
    // The composer is outside the transcript; its field takes the caret at the end.
    requestAnimationFrame(() => {
      const field = document.getElementById("message");
      if (!(field instanceof HTMLTextAreaElement)) return;
      field.focus();
      field.setSelectionRange(field.value.length, field.value.length);
    });
  };
  const quote = useStableCallback((text: string) => {
    if (onDraft(`${quoteBlock(text)}\n\n`) === false)
      return announce("Your message is still sending. Quote once it has gone.");
    announce("Quoted in your message.");
    focusComposerEnd();
  });
  const draftUpdate = useStableCallback(
    (text: string, announcement: string = "Added to your message.") => {
      if (!text.trim()) return;
      if (onDraft(text) === false)
        return announce("Your message is still sending. Try again once it has gone.");
      announce(announcement);
      focusComposerEnd();
    },
  );
  // A refused retry's words, or a reused user prompt, go into the message box beside whatever the person already wrote.
  const putBack = useStableCallback((original: Message) => {
    const left = onDraft(original.text, original.files);
    if (left === false)
      return announce("Your message is still sending. Try again once it has gone.");
    announce(
      left
        ? `Your message is in the message box, without ${left} of its files: a message can carry only ${MAX_ATTACHMENTS}.`
        : "Your message is in the message box.",
    );
    focusComposerEnd();
  });
  // Live Talk owns the speaker, so replies are not read aloud while it runs.
  const talking = useTalkLive();
  // Clicking a step glyph in the WorkTape opens its detail disclosure (or latest turn work) and scrolls it into view.
  const inspectToolCall = useStableCallback((callId: string) => {
    const container = scroll.current;
    if (!container) return;
    const escaped =
      typeof CSS !== "undefined" && typeof CSS.escape === "function"
        ? CSS.escape(callId)
        : callId.replace(/["\\]/g, "\\$&");
    const match = container.querySelector<HTMLElement>(`[data-tool-call-id="${escaped}"]`);
    const target =
      match ??
      Array.from(container.querySelectorAll<HTMLDetailsElement>(".turn-work")).at(-1) ??
      null;
    if (!target) return;
    renderTurns(container);
    let node: HTMLElement | null = target;
    while (node && node !== container) {
      if (node instanceof HTMLDetailsElement) node.open = true;
      node = node.parentElement;
    }
    if (!match && target instanceof HTMLDetailsElement) {
      for (const group of target.querySelectorAll<HTMLDetailsElement>(".tool-calls")) {
        group.open = true;
      }
    }
    const reduced =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    target.scrollIntoView?.({
      behavior: reduced ? "auto" : "smooth",
      block: "center",
    });
    const focusable =
      target instanceof HTMLDetailsElement
        ? target.querySelector<HTMLElement>(":scope > summary")
        : target;
    focusable?.focus?.({ preventScroll: true });
  });
  // A reply already playing stops only once the chat shows it is disconnected; starting one is refused at once (`tools.unavailable`).
  const speech = useReplySpeech(botId, connectionShown || talking);
  const savedReplies = useSavedItems(botId, conversation?.sessionId, connectionLost, announce);
  // The row reads as thinking before the server reports the new turn (see awaitingTurn), so the failed turn's retry steps aside.
  const startingTurn =
    activeStates.includes(state) && !activeStates.includes(canonical?.activity.state ?? "idle");
  const regenBlocked = !!echo || startingTurn || connectionLost || !chatCap.supported || running;
  const regenTarget = useMemo(
    () =>
      canonical?.botId === botId && !regenBlocked
        ? regenerateTarget(canonical.messages, canonical.activity.state)
        : undefined,
    [canonical, botId, regenBlocked],
  );
  const [regeneratingBotId, setRegeneratingBotId] = useState<string | null>(null);
  const regenerating = regeneratingBotId === botId;
  const regenInFlight = useRef(false);
  const regenRequest = useRef<{
    botId: string;
    replyId: string;
    requestId: string;
    uncertain?: boolean | undefined;
  } | null>(null);
  const botRef = useRef(botId);
  useInsertionEffect(() => {
    botRef.current = botId;
  });
  useEffect(() => {
    regenInFlight.current = false;
  }, [botId, regenTarget?.replyId]);
  // The target also goes away while the chat is offline or working. That settles nothing about a
  // request already sent for the reply, so only another assistant drops its ID here.
  useEffect(() => {
    regenRequest.current = null;
  }, [botId]);
  const regenerate = useStableCallback((replyId: string) => {
    if (
      regenInFlight.current ||
      !regenTarget ||
      regenTarget.replyId !== replyId ||
      connectionLost ||
      !chatCap.supported
    )
      return;
    const forBot = botId;
    const promptMessage = regenTarget.prompt;
    const earlier = regenRequest.current;
    const reused = earlier?.botId === forBot && earlier.replyId === replyId ? earlier : undefined;
    const requestId = reused?.requestId ?? crypto.randomUUID();
    const sent = { botId: forBot, replyId, requestId, uncertain: reused?.uncertain };
    regenRequest.current = sent;
    const clearRequest = () => {
      if (regenRequest.current?.requestId === requestId) regenRequest.current = null;
    };
    regenInFlight.current = true;
    setRegeneratingBotId(forBot);
    setError("");
    void (async () => {
      try {
        const receiptResult = await apiRequest("POST /bots/:id/messages", {
          params: { id: forBot },
          body: {
            requestId,
            text: promptMessage.text,
            attachments: promptMessage.files ?? [],
            ...(reviewed ? { reviewedInterruption: true } : {}),
            // Without this the server repeats the same uncertain receipt. With it, the server asks the
            // assistant first and sends the prompt only if it never arrived.
            ...(sent.uncertain ? { reviewedUncertain: true } : {}),
          },
        });
        if (receiptResult.status === "uncertain") sent.uncertain = true;
        if (botRef.current !== forBot) return;
        if (receiptResult.status === "uncertain") {
          setError(
            receiptResult.message ||
              "Couldn't confirm whether WildBots started a new reply. Try again.",
          );
        } else if (receiptResult.status === "rejected" || receiptResult.status === "interrupted") {
          clearRequest();
          setError(receiptResult.message || "WildBots didn't start a new reply.");
        } else {
          clearRequest();
          announce("Asked for another reply.");
          history.refresh();
        }
      } catch (cause) {
        // A refusal only settles a request this tap created. An earlier one with the same ID may
        // have been admitted, so its ID is kept.
        if (!reused && cause instanceof ApiError && cause.status >= 400 && cause.status < 500)
          clearRequest();
        if (botRef.current === forBot) {
          setError(
            cause instanceof Error ? cause.message : "Couldn't try again. Try again in a moment.",
          );
        }
      } finally {
        if (botRef.current === forBot) {
          regenInFlight.current = false;
        }
        setRegeneratingBotId((current) => (current === forBot ? null : current));
      }
    })();
  });
  const tools = useMemo<TranscriptTools>(
    () => ({
      botId,
      sessionId: conversation?.sessionId,
      unavailable: connectionLost,
      quote,
      draftUpdate,
      reusePrompt: putBack,
      announce,
      speech,
      savedItems: savedReplies.items,
      savingIds: savedReplies.busy,
      toggleSave: savedReplies.toggle,
      regenerateReplyId: regenTarget?.replyId,
      regenerating,
      regenerate,
      reviewedInterruption: reviewed,
      formKey: boot.formKey,
      startFormSend,
      settleFormSend,
    }),
    [
      botId,
      conversation?.sessionId,
      connectionLost,
      quote,
      draftUpdate,
      putBack,
      announce,
      speech,
      savedReplies.items,
      savedReplies.busy,
      savedReplies.toggle,
      regenTarget?.replyId,
      regenerating,
      regenerate,
      reviewed,
      boot.formKey,
      startFormSend,
      settleFormSend,
    ],
  );
  const frame = useRef<HTMLDivElement>(null);
  const retry = useTurnRetry({
    botId,
    userId: boot.user.id,
    canonical,
    blocked: !!echo || startingTurn || connectionLost || !chatCap.supported,
    resendable: idempotencyCap.supported,
    report: setError,
  });
  // Find in chat takes Cmd/Ctrl+F while a conversation is on screen. Covered by a dialog or the
  // phone's assistant list, the browser's own find stays.
  const [findingBotId, setFindingBotId] = useState<string | null>(null);
  if (findingBotId !== null && findingBotId !== botId) {
    setFindingBotId(null);
  }
  const finding = findingBotId === botId;
  const findReturn = useRef<HTMLElement | null>(null);
  useEffect(() => {
    findReturn.current = null;
  }, [botId]);
  const findable = !!selected && !!conversation;
  useEffect(() => {
    if (!findable) return;
    const open = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !matchCombo(event, shortcuts.find)) return;
      const view = scroll.current;
      if (!view || view.closest("[inert]") || document.querySelector("dialog[open]")) return;
      event.preventDefault();
      const field = frame.current?.querySelector<HTMLInputElement>(".find-bar input");
      if (field) return field.select();
      findReturn.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setFindingBotId(botId);
    };
    // Assistant details and the palette ask for find in chat by event, once this chat is on screen.
    const requested = (event: Event) => {
      if ((event as CustomEvent<{ botId?: string }>).detail?.botId !== botId) return;
      const field = frame.current?.querySelector<HTMLInputElement>(".find-bar input");
      if (field) return field.select();
      findReturn.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setFindingBotId(botId);
    };
    const openArtifacts = (event: Event) => {
      const detail = (event as CustomEvent<{ botId?: string }>).detail;
      if (detail?.botId && detail.botId !== botId) return;
      setArtifactFocus({});
    };
    window.addEventListener("keydown", open);
    window.addEventListener("wildbots:find", requested);
    window.addEventListener("wildbots:artifacts", openArtifacts);
    return () => {
      window.removeEventListener("keydown", open);
      window.removeEventListener("wildbots:find", requested);
      window.removeEventListener("wildbots:artifacts", openArtifacts);
    };
  }, [findable, scroll, botId]);
  const exchangeBots = useMemo(
    () => ({ bots: boot.bots, currentBotId: botId }),
    [boot.bots, botId],
  );
  const closeFind = useStableCallback(() => {
    setFindingBotId(null);
    const back = findReturn.current;
    findReturn.current = null;
    (back?.isConnected ? back : scroll.current)?.focus({ preventScroll: true });
  });
  return (
    <DraftRevisions.Provider value={revisions}>
      <TranscriptTools.Provider value={tools}>
        <ExchangeBots.Provider value={exchangeBots}>
          {error && (
            <div className="notice error text-sm leading-[1.5]" role="alert">
              {error}
              <button
                className="min-h-[44px] min-w-[44px]"
                aria-label="Dismiss error"
                onClick={() => setError("")}
              >
                <Icon name="close" size={16} />
              </button>
            </div>
          )}
          <NotificationOnboarding notifications={notifications} />
          <div
            className="transcript-frame relative flex min-h-0 flex-1 flex-col phone:mb-[calc(-1*var(--composer-overlap,0px))] phone:min-h-[var(--composer-overlap,0px)] [&_details>summary]:cursor-pointer [&_details>summary]:list-none [&_details>summary::-webkit-details-marker]:hidden [&_details>summary]:after:mr-[3px] [&_details>summary]:after:mb-0.5 [&_details>summary]:after:ml-[9px] [&_details>summary]:after:inline-block [&_details>summary]:after:h-1.5 [&_details>summary]:after:w-1.5 [&_details>summary]:after:flex-none [&_details>summary]:after:rotate-[-45deg] [&_details>summary]:after:border-r-[1.6px] [&_details>summary]:after:border-b-[1.6px] [&_details>summary]:after:border-current [&_details>summary]:after:align-middle [&_details>summary]:after:transition-transform [&_details>summary]:after:duration-160 [&_details>summary]:after:content-[''] [&_details>summary]:after:motion-reduce:transition-none [&_details[open]>summary]:after:translate-y-[-2px] [&_details[open]>summary]:after:rotate-45 [&_.tool-calls>summary]:after:mx-[3px] [&_.tool-calls>summary]:after:my-0 [&_.turn-work>summary]:after:mx-[3px] [&_.turn-work>summary]:after:my-0"
            ref={frame}
          >
            {finding && findable && (
              <FindBar
                botId={botId}
                conversation={conversation}
                scroll={scroll}
                openMessage={history.openMessage}
                onClose={closeFind}
              />
            )}
            {/* Always mounted, so a screen reader is already watching when a reply lands. */}
            {/* Each reply is its own node, so a repeat of the same words still reads out. */}
            <span className="sr-only" role="status">
              {selected && reply?.botId === botId && (
                <span key={reply.id}>{`${selected.name} replied: ${reply.text}`}</span>
              )}
            </span>
            <span className="sr-only" role="status">
              {notice && <span key={notice.id}>{notice.text}</span>}
            </span>
            <div
              className="transcript relative min-h-0 flex-1 overflow-auto overscroll-contain px-[max(32px,calc((100%-720px)/2))] pt-[30px] pb-3 outline-offset-[-4px] [overflow-anchor:none] [scrollbar-gutter:stable] tablet:px-7 tablet:pt-[26px] phone:px-5 phone:pt-[25px] phone:pb-[calc(10px+var(--composer-overlap,0px))] phone:[scroll-padding-bottom:var(--composer-overlap,0px)]"
              ref={scroll}
              onScroll={onScroll}
              role="region"
              aria-label="Conversation"
              data-focus-next="#message"
              // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Keeps the scrollable transcript region keyboard-scrollable (WCAG 2.1.1).
              tabIndex={0}
              // Scopes the find ::highlight rules in styles.css to a transcript that is searching.
              data-find-highlights={finding && findable ? "" : undefined}
            >
              <div
                className="transcript-content [&>.conversation-turn:last-child>:last-child]:mb-0 [&>:last-child]:mb-0"
                ref={content}
              >
                {!selected && connectionShown ? (
                  <ConnectionPanel
                    connection={boot.connection}
                    offline={offline}
                    appUnavailable={appUnavailable}
                    busy={checkingConnection}
                    retry={() => void reconnect()}
                  />
                ) : !selected ? (
                  <div className="empty-state mx-auto my-[clamp(20px,8vh,100px)] max-w-[550px] text-center phone:mt-[55px] [&_.muted]:text-[0.8125rem] [&_.muted]:[overflow-wrap:anywhere] [&_h2]:mt-[30px] [&_h2]:mb-3 [&_h2]:text-[1.75rem] phone:[&_h2]:text-[1.5625rem] [&_p]:text-[0.9375rem] [&_p]:text-muted-text">
                    <Avatar size={100} />
                    <h2>A little less to carry.</h2>
                    <p>
                      Return to the same assistants, with the context and conversations you share.
                    </p>
                    <button
                      className="primary"
                      disabled={!boot.capabilities.botConfiguration.supported || connectionLost}
                      title={
                        boot.capabilities.botConfiguration.reason ??
                        (connectionLost ? CHECKING_CONNECTION : undefined)
                      }
                      onClick={onCreate}
                    >
                      Create an assistant
                    </button>
                    {!boot.capabilities.botConfiguration.supported && (
                      <p className="muted">
                        Assistant setup is unavailable while the server is disconnected.
                      </p>
                    )}
                    {prefs.presentation === "advanced" && (
                      <details className="activity-details text-xs text-muted-text [&_p]:leading-[1.6] [&_p]:whitespace-pre-wrap [&_p]:[overflow-wrap:anywhere] [&_summary]:cursor-pointer [&_summary]:py-2">
                        <summary>Connection details</summary>
                        <p>{boot.connection.detail}</p>
                      </details>
                    )}
                  </div>
                ) : !conversation && !connectionShown ? (
                  <HistorySkeleton />
                ) : !conversation ? (
                  // Never read, so not known to be empty: the notice above the composer says why and retries.
                  <div className="empty-state mx-auto my-[clamp(20px,8vh,100px)] max-w-[550px] text-center phone:mt-[55px] [&_.muted]:text-[0.8125rem] [&_.muted]:[overflow-wrap:anywhere] [&_h2]:mt-[30px] [&_h2]:mb-3 [&_h2]:text-[1.75rem] phone:[&_h2]:text-[1.5625rem] [&_p]:text-[0.9375rem] [&_p]:text-muted-text">
                    <Avatar
                      avatar={selected.avatar}
                      state="disconnected"
                      size={112}
                      name={selected.name}
                      offline={offline}
                      reducedMotion
                    />
                    <h2>This conversation hasn't loaded yet</h2>
                    <p>It will show here as soon as the connection is back.</p>
                  </div>
                ) : blocks.length || runs.length ? (
                  <>
                    <HistoryEdge
                      history={history}
                      scroll={scroll}
                      name={selected.name}
                      disabled={connectionLost}
                    />
                    <Turns
                      blocks={blocks}
                      dividers={dividers}
                      advanced={advanced}
                      bubbles={prefs.chatStyle !== "classic"}
                      unavailable={connectionLost}
                      disconnected={connectionShown}
                      name={selected.name}
                      botId={botId}
                      userId={boot.user.id}
                      sharedChat={!isPrivateAssistant(selected)}
                      ownRows={ownRows}
                      running={running}
                      {...(echo
                        ? { outgoingId: echo.request.requestId, outgoing: echo.status }
                        : {})}
                      runSlots={runSlots}
                      runActions={runActions}
                      replyFiles={replyFiles}
                      onOpenFile={openFile}
                    />
                  </>
                ) : !showActivity ? (
                  <div className="empty-state mx-auto my-[clamp(20px,8vh,100px)] max-w-[550px] text-center phone:mt-[55px] [&_.muted]:text-[0.8125rem] [&_.muted]:[overflow-wrap:anywhere] [&_h2]:mt-[30px] [&_h2]:mb-3 [&_h2]:text-[1.75rem] phone:[&_h2]:text-[1.5625rem] [&_p]:text-[0.9375rem] [&_p]:text-muted-text">
                    <Avatar
                      avatar={selected.avatar}
                      state={avatarState}
                      size={112}
                      name={selected.name}
                      reducedMotion
                    />
                    <h2>What can {selected.name} help with?</h2>
                    <p>{selected.description || "Tap an example or type your own."}</p>
                    <ExampleRequests onDraft={onDraft} />
                    {!chatCap.supported && <p className="muted">{chatCap.reason}</p>}
                  </div>
                ) : null}
                {selected && showActivity && (
                  <div
                    className={`activity-status conversation-activity message-activity state-${state} mb-7 flex min-h-[68px] items-center gap-[15px] text-[0.6875rem] text-muted-text phone:gap-2.5 [&>button]:flex [&>button]:shrink-0 [&>button]:items-center [&>button]:gap-[7px] [&>button]:border [&>button]:border-line [&>button]:px-[13px] [&>button]:py-[9px] [&>button]:text-xs phone:[&>button]:min-h-[44px] phone:[&>button]:p-[9px] [&_button:not(.work-tape-button)]:border-0 [&_button:not(.work-tape-button)]:px-2 [&_button:not(.work-tape-button)]:py-[3px] [&_button:not(.work-tape-button)]:text-[0.6875rem]${state === "failed" || state === "interrupted" ? " recovery-activity items-start" : ""}`}
                  >
                    {/* Headers, home and lists keep avatars still; this one moves to show live work. */}
                    {/* The status beside it says the same in words, and names states the drawing does not. */}
                    <span className="flex shrink-0" aria-hidden="true">
                      <Avatar
                        avatar={selected.avatar}
                        state={state === "blocked" ? "idle" : state}
                        size={52}
                        name={selected.name}
                        botId={selected.id}
                        offline={offline}
                        prop={state === "working" ? prop : undefined}
                      />
                    </span>
                    <div className="activity-copy min-w-0 flex-1 [&_p]:mt-[5px] [&_p]:mb-0 [&_p]:text-xs [&_p]:leading-[1.4] [&_p]:[overflow-wrap:anywhere] [&_strong]:flex [&_strong]:items-center [&_strong]:gap-[7px] [&_strong]:text-[0.8125rem] [&_strong]:font-medium [&_strong]:text-ink">
                      {/* Offline is the connection's news, which the app's connection live region announces once. */}
                      <div
                        role={state === "disconnected" ? undefined : "status"}
                        aria-atomic="true"
                      >
                        {state === "failed" || state === "interrupted" ? (
                          <>
                            <p className="recovery-title m-0 text-base leading-[1.5] font-semibold text-ink">
                              {state === "failed"
                                ? `${selected.name} couldn't finish.`
                                : `${selected.name}'s task was interrupted.`}
                            </p>
                            {conversation?.activity.detail?.trim() && (
                              <p className="recovery-detail mt-2 text-sm leading-[1.55] text-muted-text [overflow-wrap:anywhere]">
                                {conversation.activity.detail}
                              </p>
                            )}
                            {state === "interrupted" && (
                              <p className="recovery-guidance mt-2 text-sm leading-[1.55] text-muted-text [overflow-wrap:anywhere]">
                                Review the last actions above before continuing.
                              </p>
                            )}
                            {conversation?.activity.reference && (
                              <p className="recovery-reference mt-2 text-xs text-muted-text [overflow-wrap:anywhere]">
                                Reference {conversation.activity.reference}
                              </p>
                            )}
                          </>
                        ) : (
                          <Shimmer text={`${selected.name} is ${action}...`} />
                        )}
                      </div>
                      {running && (liveTool || liveThought || turnCalls.length > 0) && (
                        <div className="activity-live mt-0.5 grid gap-0.5 text-xs text-muted-text [&_p]:truncate">
                          <WorkTape calls={turnCalls} onSelect={inspectToolCall} />
                          {liveTool &&
                            (usesComputer(runningCall?.name) ? (
                              <div className="activity-live-computer flex min-w-0 items-center gap-2.5">
                                <p className="activity-live-tool min-w-0">{liveTool}</p>
                                <button
                                  type="button"
                                  className="activity-watch inline-flex min-h-8 flex-none items-center gap-1.5 rounded-full border border-line bg-raised px-3 py-1 text-[0.8125rem] text-ink hover:enabled:bg-accent-soft coarse:min-h-[44px] phone:min-h-[44px] [.activity-status_&]:border-0 [.activity-status_&]:px-2 [.activity-status_&]:py-[3px] [.activity-status_&]:text-[0.6875rem]"
                                  aria-label={`Watch ${selected.name} on the computer`}
                                  onClick={() => openComputer()}
                                >
                                  <Icon name="computer" size={16} />
                                  Watch
                                </button>
                              </div>
                            ) : (
                              <p className="activity-live-tool">{liveTool}</p>
                            ))}
                          {liveThought && (
                            <p className="activity-live-thought italic">{liveThought}</p>
                          )}
                        </div>
                      )}
                      {retry.message && (
                        <p
                          className="recovery-guidance mt-2 text-sm leading-[1.55] text-muted-text [overflow-wrap:anywhere]"
                          role={retry.checking ? "status" : undefined}
                        >
                          {retry.checking
                            ? retry.resendable
                              ? "Checking whether the retry arrived… Retry sends the same request again, so it can't run twice."
                              : "WildBots hasn't confirmed the retry yet. It's being checked and won't be sent again. If it never arrives, send the message again from the message box."
                            : "Retry sends your last message again. Your draft stays as it is."}
                        </p>
                      )}
                      {retry.refusal && (
                        <div className="retry-refused [&_p]:mt-2 [&_p]:text-sm [&_p]:leading-[1.55] [&_p]:text-muted-text [&_p]:[overflow-wrap:anywhere]">
                          <p role="status">{retry.refusal.text}</p>
                          <button
                            type="button"
                            className="primary retry-turn mt-2 border border-brand px-3.5 py-1.5 text-[0.8125rem] [.recovery-activity_&]:mt-3 [.recovery-activity_&]:min-h-[44px] [.recovery-activity_&]:px-4 [.recovery-activity_&]:py-2.5 [.recovery-activity_&]:text-start [.recovery-activity_&]:text-sm [.recovery-activity_&]:leading-[1.5] [.recovery-activity_&]:whitespace-normal [.recovery-activity_&]:focus-visible:outline-3 [.recovery-activity_&]:focus-visible:outline-brand [.recovery-activity_&]:focus-visible:outline-offset-3"
                            onClick={() => putBack(retry.refusal!.message)}
                          >
                            Put my message in the message box
                          </button>
                        </div>
                      )}
                      {retry.message && (
                        <button
                          type="button"
                          className="primary with-progress retry-turn mt-2 border border-brand px-3.5 py-1.5 text-[0.8125rem] [.recovery-activity_&]:mt-3 [.recovery-activity_&]:min-h-[44px] [.recovery-activity_&]:px-4 [.recovery-activity_&]:py-2.5 [.recovery-activity_&]:text-start [.recovery-activity_&]:text-sm [.recovery-activity_&]:leading-[1.5] [.recovery-activity_&]:whitespace-normal [.recovery-activity_&]:focus-visible:outline-3 [.recovery-activity_&]:focus-visible:outline-brand [.recovery-activity_&]:focus-visible:outline-offset-3"
                          disabled={retry.busy || (retry.checking && !retry.resendable)}
                          title={
                            retry.checking
                              ? retry.resendable
                                ? "Sends the same request again, so it can't run twice"
                                : boot.capabilities.idempotency.reason
                              : undefined
                          }
                          onClick={() => void retry.run(retry.message!)}
                        >
                          {retry.busy ? (
                            <Icon name="spinner" className="spin" size={16} />
                          ) : (
                            <Icon name="refresh" size={16} />
                          )}
                          {retry.busy ? "Retrying…" : "Retry"}
                        </button>
                      )}
                    </div>
                  </div>
                )}
                <AttentionList
                  conversation={conversation}
                  botId={botId}
                  userId={boot.user.id}
                  {...(selected?.name !== undefined ? { assistantName: selected.name } : {})}
                  disconnected={connectionLost}
                  report={setError}
                  onDone={history.refresh}
                />
                {(conversation?.confirmations ?? []).map((item) => (
                  <ActionConfirmationCard
                    key={`${boot.user.id}:${botId}:confirm:${item.id}`}
                    item={item}
                    disabled={connectionLost}
                    onDone={history.refresh}
                  />
                ))}
              </div>
              {/* Room for a message just sent to sit near the top while its reply grows; see use-conversation. */}
              <div className="transcript-end-space flex-none" ref={endSpace} aria-hidden="true" />
            </div>
            <QuoteSelection frame={frame} scroll={scroll} />
            {selected &&
              catchUp &&
              !visitAnchor.jumped &&
              !finding &&
              history.atLatest &&
              !history.atAttention && (
                <button
                  type="button"
                  className="absolute bottom-3.5 left-1/2 z-[2] inline-flex min-h-11 -translate-x-1/2 items-center gap-2 rounded-full border border-line bg-raised px-4 py-2 text-sm font-semibold text-ink shadow-sm hover:enabled:bg-accent-soft phone:bottom-[calc(14px+var(--composer-overlap,0px))]"
                  aria-label={firstUnread ? "First unread" : "Resume reading"}
                  onClick={() => {
                    setVisitAnchor({ ...visitAnchor, jumped: true });
                    history.openMessage(catchUp);
                    scroll.current?.focus({ preventScroll: true });
                  }}
                >
                  {firstUnread ? "First unread" : "Resume reading"}
                </button>
              )}
            {selected && conversation && !history.atLatest && !history.atAttention && (
              <button
                type="button"
                className={`jump-latest absolute bottom-3.5 left-1/2 z-[2] inline-flex min-h-10 -translate-x-1/2 items-center gap-[7px] rounded-full py-2 pr-4 pl-[13px] text-[0.8125rem] font-semibold active:enabled:translate-y-px phone:bottom-[calc(14px+var(--composer-overlap,0px))] ${history.unseen ? "has-new border-brand bg-brand text-surface hover:enabled:bg-brand" : "bg-raised text-ink hover:enabled:bg-accent-soft"}`}
                onClick={() => {
                  history.jumpToLatest();
                  // The button disappears, so keyboard focus continues from the transcript.
                  scroll.current?.focus({ preventScroll: true });
                }}
              >
                <Icon name="latest" size={16} />
                {history.unseen
                  ? `${history.unseen} new ${history.unseen === 1 ? "message" : "messages"}`
                  : "Jump to latest"}
              </button>
            )}
            {peeking && selected && <ComputerPeek name={selected.name} />}
            {artifactFocus && selected && (
              <Suspense fallback={null}>
                <ArtifactsPanel
                  bot={selected}
                  conversation={conversation}
                  unavailable={connectionLost}
                  {...(artifactFocus.fileId !== undefined ? { focus: artifactFocus.fileId } : {})}
                  onJumpToMessage={jumpToArtifactMessage}
                  onAttachToDraft={attachArtifactToDraft}
                  onClose={() => setArtifactFocus(null)}
                />
              </Suspense>
            )}
          </div>
        </ExchangeBots.Provider>
      </TranscriptTools.Provider>
    </DraftRevisions.Provider>
  );
});
type TurnProps = {
  block: Turn;
  advanced: boolean;
  /** Reply prose sits in bubbles; see the person's chat style. */
  bubbles: boolean;
  name: string;
  botId: string;
  userId: string;
  /** Other members may have written in this chat, so a message with no sender is not assumed to be the viewer's own. */
  sharedChat: boolean;
  /** The messages with no sender that this person sent from here, which read as theirs even in a shared chat. */
  ownRows: ReadonlySet<string>;
  /** Actions that need the connection are refused. Only a turn whose replies hold reply cards gets it. */
  unavailable: boolean;
  /** The chat shows it is disconnected. Only a turn with a running call, which then reads "Last seen running", gets it. */
  disconnected: boolean;
  /** This is the latest turn and it is still working, so its work reads as live rather than finished. */
  live: boolean;
  /** A finished turn above the latest one, which the browser may skip while it is off screen. */
  settled: boolean;
  /** The person's sent message still shown from this device, and how far it got. Only the turn that holds it gets these. */
  outgoingId?: string | undefined;
  outgoing?: SentEcho["status"] | undefined;
  /** The files this turn produced and the reply they show under, when it has both. */
  files?: { replyId: string; artifacts: Artifact[] } | undefined;
  onOpenFile: (fileId?: string) => void;
};
/**
 * Reply cards are the only part of a reply that reads `unavailable`, and a change to it re-parses the
 * reply's Markdown, so only a reply that may hold one gets it. Matched as loosely as sameBlock does.
 */
const holdsCards = (message: Message) => message.text.includes("agent-ui");
/** When a turn started, for placing routine runs: its first dated message, shown or folded. */
const turnTime = (block: Turn) =>
  block.messages.find((message) => message.createdAt)?.createdAt ??
  [...block.tools.values()].find((message) => message.createdAt)?.createdAt;
type RunActions = {
  onResults: (routineId: string, resultId: string) => void;
  onHide: (routineId: string, routineName: string) => void;
};
const runCards = (runs: RoutineRun[] | undefined, botId: string, actions: RunActions) =>
  (runs ?? []).map((run) => (
    <RoutineRunCard
      key={`run:${run.routineId}:${run.id}`}
      run={run}
      botId={botId}
      onResults={actions.onResults}
      onHide={actions.onHide}
    />
  ));
/** A few things to ask first. Tapping one fills the message box, so it can be changed first. */
function ExampleRequests({ onDraft }: { onDraft: (text: string) => unknown }) {
  return (
    <div className="example-requests mb-3 flex flex-col items-center gap-2">
      {[
        "What can you help me with?",
        "Help me plan my week.",
        "Ask me what you need to know to help me well.",
      ].map((example) => (
        <button
          type="button"
          key={example}
          className="min-h-[44px]"
          onClick={() => onDraft(example)}
        >
          {example}
        </button>
      ))}
    </div>
  );
}

// Memoized so typing in the composer does not re-render the whole transcript.
const Turns = memo(function Turns({
  blocks,
  dividers,
  running,
  outgoingId,
  outgoing,
  runSlots,
  runActions,
  replyFiles,
  unavailable,
  disconnected,
  ...shared
}: Omit<TurnProps, "block" | "live" | "settled" | "outgoingId" | "outgoing" | "files"> & {
  replyFiles: Map<string, Artifact[]>;
  blocks: Turn[];
  dividers: TurnDividers;
  /** The latest turn is still working. */
  running: boolean;
  outgoingId?: string;
  outgoing?: SentEcho["status"];
  /** Routine runs before each turn, and after the last; see placeRuns. */
  runSlots: RoutineRun[][];
  runActions: RunActions;
}) {
  // One keyed list, so an opened run card stays open when a new turn lands after it.
  return (
    <>
      {blocks.flatMap((block, index) => {
        const holdsEcho =
          outgoingId !== undefined && block.messages.some((message) => message.id === outgoingId);
        const reply = block.messages.findLast((message) => replyFiles.has(message.id));
        const day = dividers.days[index];
        const showUnread = dividers.unreadIndex === index;
        // A turn gets the connection flags only when it shows them, so a change re-renders no other turn.
        return [
          ...runCards(runSlots[index], shared.botId, runActions),
          ...(day
            ? [
                <div
                  key={`day:${day.key}`}
                  role="separator"
                  aria-label={day.label}
                  data-day-key={day.key}
                  className="transcript-day-divider my-5 flex items-center gap-3 text-xs font-medium text-muted-text select-none"
                >
                  <span className="h-px flex-1 bg-line" aria-hidden="true" />
                  <span className="rounded-full border border-line bg-raised px-3 py-0.5">
                    {day.label}
                  </span>
                  <span className="h-px flex-1 bg-line" aria-hidden="true" />
                </div>,
              ]
            : []),
          ...(showUnread
            ? [
                <div
                  key="unread-divider"
                  role="separator"
                  aria-label="New messages"
                  className="transcript-unread-divider my-4 flex items-center gap-3 text-xs font-semibold text-brand select-none"
                >
                  <span className="h-px flex-1 bg-brand/45" aria-hidden="true" />
                  <span>New messages</span>
                  <span className="h-px flex-1 bg-brand/45" aria-hidden="true" />
                </div>,
              ]
            : []),
          <TurnView
            key={block.messages[0]?.id || `tools-${index}`}
            block={block}
            {...shared}
            live={running && index === blocks.length - 1}
            settled={
              index < blocks.length - 1 &&
              !block.messages.some((message) => message.id.endsWith("-inflight"))
            }
            unavailable={unavailable && block.messages.some(holdsCards)}
            disconnected={
              disconnected &&
              [...block.tools.values()].some((message) => message.toolCall?.status === "running")
            }
            outgoingId={holdsEcho ? outgoingId : undefined}
            outgoing={holdsEcho ? outgoing : undefined}
            files={reply && { replyId: reply.id, artifacts: replyFiles.get(reply.id)! }}
          />,
        ];
      })}
      {runCards(runSlots[blocks.length], shared.botId, runActions)}
    </>
  );
});
// A stream changes the latest reply up to ten times a second, and `turns` rebuilds every block each
// time. A turn is compared by what it shows, so finished turns, and a reload with the same content, bail out.
const sameTurnProps = (a: TurnProps, b: TurnProps) =>
  a.advanced === b.advanced &&
  a.bubbles === b.bubbles &&
  a.unavailable === b.unavailable &&
  a.disconnected === b.disconnected &&
  a.name === b.name &&
  a.botId === b.botId &&
  a.userId === b.userId &&
  a.sharedChat === b.sharedChat &&
  a.block.messages.every((message) => a.ownRows.has(message.id) === b.ownRows.has(message.id)) &&
  a.live === b.live &&
  a.settled === b.settled &&
  a.outgoingId === b.outgoingId &&
  a.outgoing === b.outgoing &&
  a.onOpenFile === b.onOpenFile &&
  sameFiles(a.files, b.files) &&
  sameTurn(a.block, b.block);
const TurnView = memo(function TurnView({
  block,
  advanced,
  bubbles,
  unavailable,
  disconnected,
  name,
  botId,
  userId,
  sharedChat,
  ownRows,
  live: running,
  settled,
  outgoingId,
  outgoing,
  files: turnFiles,
  onOpenFile,
}: TurnProps) {
  const allWork = [...block.tools.values()];
  const work = allWork.flatMap((message) => exchangeWork(message) ?? []);
  // Keep bot messages in saved order beside ordinary replies, without changing the server's origin
  // classification or duplicating a tool-call row that is already conversation-visible.
  const byId = new Map([...block.messages, ...allWork].map((message) => [message.id, message]));
  const shownIds = new Set(block.messages.map((message) => message.id));
  const sources = new Map<string, string>();
  const ordered = block.order.flatMap<Message | { id: string }>((id) => {
    const shown = byId.has(id) ? exchangeDisplay(byId.get(id)!) : [{ id }];
    for (const message of shown) sources.set(message.id, id);
    return shown;
  });
  const messages = ordered.filter(
    (message): message is Message =>
      "role" in message &&
      (isAgentExchange(message) || (message.role !== "tool" && shownIds.has(message.id))),
  );
  // A turn's intermediate work folds into one row: before the reply that follows the work, before the
  // first reply when there is only reasoning, or at the end.
  const fold =
    work.length || block.reasoning.length ? (
      <TurnWork
        key="turn-work"
        work={work}
        reasoning={block.reasoning}
        messages={block.messages}
        advanced={advanced}
        disconnected={disconnected}
        recipient={name}
        live={running}
        botId={botId}
      />
    ) : null;
  const foldAt = work.length
    ? block.replyAt
    : block.messages.find((message) => message.role !== "user")?.id;
  // Work the person should see without opening the fold, such as a T3 Code thread it started, follows it.
  const shown = work.flatMap((message) => {
    const thread = message.toolCall && t3ThreadLaunch(message.toolCall);
    return thread ? [<T3ThreadCard key={`t3:${message.id}`} thread={thread} />] : [];
  });
  const afterFold = [...(fold ? [fold] : []), ...shown];
  // One keyed list, so the fold keeps its open state when finishing moves it above the reply.
  // Each row is keyed by its own identity. A streamed reply's saved copy takes the live row's key
  // when the hand-off is unambiguous (see replyKeys), so React keeps the row's node, with any
  // selection in it, instead of building the reply again.
  const rowKey = useReplyKeys(block.messages);
  const positions = new Map(ordered.map((message, index) => [message.id, index]));
  const consecutive = (earlier: Message, later: Message) =>
    positions.get(later.id) === positions.get(earlier.id)! + 1;
  const rows = messages.flatMap((message, position) => {
    if (isAgentExchange(message)) {
      const previous = messages[position - 1];
      if (
        position > 0 &&
        previous &&
        isAgentExchange(previous) &&
        consecutive(previous, message) &&
        message.id !== foldAt
      )
        return [];
      const run = [message];
      for (let at = position + 1; at < messages.length; at++) {
        const next = messages[at];
        const prev = messages[at - 1];
        if (
          !next ||
          !prev ||
          !isAgentExchange(next) ||
          !consecutive(prev, next) ||
          next.id === foldAt
        )
          break;
        run.push(next);
      }
      const article = (
        <ExchangeMessages key={rowKey(message)} messages={run} recipient={name} sources={sources} />
      );
      return message.id === foldAt ? [...afterFold, article] : [article];
    }
    // The conversation is with one assistant, so its replies need no name. Consecutive reply parts
    // in a turn read as one reply, with the time under the last part.
    const reply = isReplyRow(message);
    // A progress line stands apart from the answer around it.
    const joins = (earlier: Message | undefined, later: Message | undefined) =>
      !!later &&
      isReplyRow(later) &&
      earlier?.role === "assistant" &&
      later.id !== block.replyAt &&
      !isAgentExchange(earlier) &&
      !isAgentExchange(later) &&
      !earlier.interim &&
      !later.interim;
    const continued = joins(messages[position - 1], message);
    const endsRun = !joins(message, messages[position + 1]);
    const scheduled = messageOrigin(message)?.kind === "scheduled";
    const own = message.role === "user" && !scheduled;
    // A name goes above a message only where it tells the reader something: a scheduled prompt, or
    // another member of the household. The person's own words and the assistant's replies need none.
    // A person's message with no sender is theirs in a
    // private chat, where they are the only member. In a shared one it could be anyone's, so it is
    // labeled rather than passed off as theirs, unless it is a send of this person's own that the server
    // saved without saying so, as it does a steer or a queued send (see ownSentRows).
    const label = scheduled
      ? "Scheduled"
      : own
        ? message.sender
          ? message.sender.id !== userId
            ? message.sender.name
            : ""
          : sharedChat && !ownRows.has(message.id)
            ? UNKNOWN_SENDER
            : ""
        : reply
          ? ""
          : (message.toolName && toolTitle(message.toolName)) || message.role;
    // Accepted, it reads as any other message until the server's own copy takes its place.
    const delivery = outgoingId === message.id && outgoing !== "accepted" ? outgoing : undefined;
    const streaming = message.id.endsWith("-inflight");
    const progress = message.interim === true;
    let when = message.createdAt;
    for (let at = position; !when && at > 0 && joins(messages[at - 1], messages[at]); at--)
      when = messages[at - 1]?.createdAt;
    const files = message.files?.map((file) => <FileLink file={file} key={file.id} />);
    const article = (
      <article
        className={`message message-${message.role} m-0 mb-7 max-w-full py-1 data-[found]:rounded-xl data-[found]:motion-safe:animate-[message-found_2.4s_ease-out] data-[found]:motion-reduce:outline-3 data-[found]:motion-reduce:outline-brand data-[found]:motion-reduce:outline-offset-4${message.role === "user" ? " mb-3.5 ml-[max(0px,10%)] transition-opacity duration-240 has-[>.message-bubble]:ml-0 [&:has(>.message-bubble)>.message-attribution]:justify-end" : ""}${message.role === "system" ? " border-l-2 border-line pl-3.5 text-xs text-muted-text" : ""}${progress ? " message-interim mb-2 text-message-meta [&_.message-markdown]:text-[0.9375rem] [&_.message-markdown]:leading-[1.6] [&_.message-markdown_a]:text-inherit" : ""}${continued ? " message-continued -mt-4" : ""}${delivery ? ` message-outgoing message-${delivery} origin-bottom-right` : ""}`}
        key={rowKey(message)}
        data-message-id={message.id}
        aria-busy={delivery === "sending" || undefined}
      >
        {!continued && label && (
          <div className="message-attribution mb-[9px] flex flex-wrap items-center gap-3 text-xs font-semibold text-message-meta [overflow-wrap:anywhere] [&_time]:text-[0.6875rem] [&_time]:font-normal">
            {label}
          </div>
        )}
        {/* Only a person's own message has a bubble, so its meta line can sit beneath it. */}
        {reply ? (
          <ReplyMarkdown
            live={streaming}
            bubbles={bubbles && !progress && message.role === "assistant"}
            text={message.text}
            botId={botId}
            messageId={message.id}
            userId={userId}
            unavailable={unavailable && holdsCards(message)}
            inlineUi={message.role === "assistant" && (streaming || !progress)}
          />
        ) : (
          message.role !== "tool" &&
          (own ? (
            <div className="message-bubble ms-auto w-fit max-w-[min(86%,560px)] rounded-[18px_18px_4px_18px] border border-transparent bg-user px-[19px] py-3.5 high-contrast:border-message-meta forced-colors:border-[CanvasText] [.conversation-panel[data-tint][data-own-bubble='solid']_&]:[--accent:#fff] [.conversation-panel[data-tint][data-own-bubble='solid']_&]:bg-[var(--solid-fill)] [.conversation-panel[data-tint][data-own-bubble='solid']_&]:text-white [.conversation-panel[data-tint][data-own-bubble='solid']_&_.file-link]:border-white/50">
              {message.text && <MessageMarkdown text={message.text} bubbles={false} breaks />}
              {files}
            </div>
          ) : (
            <div className="message-text text-base leading-[1.7] whitespace-pre-wrap [overflow-wrap:anywhere]">
              {message.text}
            </div>
          ))
        )}
        {own && message.steered && (
          <p className="message-steered mt-1 mb-0 text-right text-xs text-message-meta">
            Added to the current task
          </p>
        )}
        {!own && files}
        {turnFiles?.replyId === message.id && !streaming && (
          <ReplyFiles artifacts={turnFiles.artifacts} onOpen={onOpenFile} />
        )}
        {/* A live reply holds its meta row's place, hidden, so nothing moves when it is saved. */}
        {!progress && (reply || own) && (
          <MessageMeta
            message={message}
            own={own}
            {...(endsRun && when !== undefined ? { when } : {})}
            {...(delivery !== undefined ? { delivery } : {})}
            pending={streaming}
            actions={!!message.text.trim() && (message.role === "assistant" || own)}
          />
        )}
      </article>
    );
    return message.id === foldAt ? [...afterFold, article] : [article];
  });
  if (foldAt === undefined) rows.push(...afterFold);
  return (
    <div className="conversation-turn" data-settled={settled || undefined}>
      {rows}
    </div>
  );
}, sameTurnProps);
