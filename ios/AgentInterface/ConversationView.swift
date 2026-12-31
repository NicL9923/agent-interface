import SwiftUI
import UniformTypeIdentifiers

/// Mutually exclusive scroll positioning modes for the conversation transcript.
enum TranscriptScrollMode: Equatable, Sendable {
  /// Pinned to the latest message; `jumpingUntil` holds a grace window while a multi-page jump settles.
  case following(jumpingUntil: Date?)
  /// Reader scrolled away from the latest message.
  case reading
  /// Holding a focused/found message in view while layout settles, until user drags or highlight expires.
  case holdingFocus(messageId: String)
  /// Placing an opening clarify card at the top of the viewport until it lands or user interacts.
  case openingCard(target: String)
  /// Resting on an attention card after it finished placing (suppresses the jump button).
  case attention(target: String)
  /// Holding a freshly sent message near the top while its reply grows below it.
  case anchoringSend(requestId: String?, scrollPending: Bool)
  /// The reader dragged away from a held sent message. Its room below stays, so nothing jumps, but
  /// nothing scrolls back to it until the reader jumps to the latest message or sends again, as the
  /// web ends an anchor on any intent (`afterIntent("anchored", _) == "free"`).
  case anchorReleased(requestId: String)

  var isFollowing: Bool {
    if case .following = self { return true }
    return false
  }

  var jumpingUntil: Date {
    if case .following(let until) = self, let until { return until }
    return .distantPast
  }

  var heldMessageId: String? {
    if case .holdingFocus(let id) = self { return id }
    return nil
  }

  var openingCardTarget: String? {
    if case .openingCard(let target) = self { return target }
    return nil
  }

  var attentionTarget: String? {
    switch self {
    case .openingCard(let target), .attention(let target): return target
    default: return nil
    }
  }

  var isWaitingForSentAnchor: Bool {
    if case .anchoringSend(nil, _) = self { return true }
    return false
  }

  /// The send whose message keeps its room below it, held or released.
  var sentAnchorRequestId: String? {
    switch self {
    case .anchoringSend(let requestId, _): return requestId
    case .anchorReleased(let requestId): return requestId
    default: return nil
    }
  }

  /// Whether the transcript may scroll to the sent message: never once the reader dragged away.
  var pinsSentAnchor: Bool {
    if case .anchoringSend(.some, _) = self { return true }
    return false
  }

  /// Whether a message arriving now counts as new below the reader, as the web counts only while free:
  /// never while following, nor while a sent message is held at the top with its reply growing below it.
  var countsUnseen: Bool {
    switch self {
    case .following, .anchoringSend: return false
    case .reading, .holdingFocus, .openingCard, .attention, .anchorReleased: return true
    }
  }

  var isAnchorScrollPending: Bool {
    if case .anchoringSend(_, let pending) = self { return pending }
    return false
  }
}

/// Where the transcript sits relative to its bottom-most valid scroll offset (`max(0, height - viewport)`).
/// Unlike a one-sided `distance < 100` check, this distinguishes overshooting past the end into
/// blank space (`pastEnd`, `remaining < -2`) from resting at the true end (`atEnd`), including for
/// short chats (`height <= viewport`) sitting cleanly at `top == 0`.
enum TranscriptEnd: Equatable, Sendable {
  /// Scroll offset overshot past the real end of content into empty space (for example after
  /// `LazyVStack` estimated heights shrank or a disclosure/card collapsed).
  case pastEnd
  /// Flush with the bottom-most valid scroll position (within 2pt).
  case atEnd
  /// Within the 100pt "near latest" band above the bottom.
  case near
  /// Scrolled 100pt or more above the bottom.
  case away

  static func remaining(top: CGFloat, height: CGFloat, viewport: CGFloat) -> CGFloat {
    max(0, height - viewport) + top
  }

  static func classify(top: CGFloat, height: CGFloat, viewport: CGFloat) -> Self {
    // A short chat pulled down (e.g. pull-to-refresh with top > 0) is still at its end, never away.
    if height <= viewport && top >= -2 { return .atEnd }
    let remaining = Self.remaining(top: top, height: height, viewport: viewport)
    if remaining < -2 { return .pastEnd }
    if remaining <= 2 { return .atEnd }
    if remaining < 100 { return .near }
    return .away
  }

  /// True when the reader is resting at or near the real bottom, never when overshot past it.
  var isAtLatest: Bool {
    switch self {
    case .atEnd, .near: return true
    case .pastEnd, .away: return false
    }
  }

  /// Whether the "Jump to latest" pill should treat this position as at the end. While the scroll
  /// view is actively dragging or decelerating (or on iOS 17 where scroll phase is unavailable),
  /// bottom rubber-band bounce (`.pastEnd`) stays treated as at-latest so the pill never flashes.
  func showsAtLatest(scrollIdle: Bool, tracksScrollPhase: Bool) -> Bool {
    if isAtLatest { return true }
    return self == .pastEnd && (!tracksScrollPhase || !scrollIdle)
  }

  /// Whether a settle step should hop through the last turn to force `LazyVStack` to materialize
  /// off-screen tail rows before landing on `"latest"`. Only hops on step 0 when unmeasured, away,
  /// or overshot, or on steps 1–3 when still more than a full viewport away from the end (never
  /// when only composer or footer clearance separates the last turn from `"latest"`).
  static func shouldTargetLastTurn(step: Int, end: TranscriptEnd?, remaining: CGFloat, viewport: CGFloat) -> Bool {
    guard let end else { return step == 0 }
    if step == 0 { return end == .away || end == .pastEnd }
    return step < 4 && end == .away && viewport > 0 && remaining > viewport
  }
}

/// Consolidated scroll and paging state for `ConversationView`, fenced by `botEpoch` so async
/// paging/scroll tasks from a previous chat never mutate the new chat.
struct TranscriptScrollState: Equatable, Sendable {
  /// Changed only through the methods below, so every change keeps the rules they state.
  private(set) var mode: TranscriptScrollMode = .following(jumpingUntil: nil)
  var botEpoch = 0
  var placed = false
  var atEnd = true
  var earlierEdgeVisible = false
  var anchoringEarlier = false
  var unseen = 0
  var earlierFailed = false

  mutating func resetForBot() {
    botEpoch += 1
    mode = .following(jumpingUntil: nil)
    placed = false
    atEnd = true
    earlierEdgeVisible = false
    anchoringEarlier = false
    unseen = 0
    earlierFailed = false
  }

  /// An account change: work started for the old account (a page of history, a settle, a highlight)
  /// must not land on the new one, and what it left behind is cleared.
  mutating func scopeChanged() {
    botEpoch += 1
    anchoringEarlier = false
    earlierFailed = false
  }

  /// The reader's own drag ends following and lets go of a sent message, keeping its room.
  mutating func userDragged(hasConversation: Bool) {
    switch mode {
    case .anchoringSend(.some(let requestId), _), .anchorReleased(let requestId):
      mode = .anchorReleased(requestId: requestId)
    default:
      mode = .reading
    }
    if !placed && hasConversation { placed = true }
  }

  /// The reader moved on from where the app put them: find, a tool step or a card brought into view.
  mutating func startReading() {
    mode = .reading
  }

  /// Follows the latest message. Nothing below it is unseen.
  mutating func follow() {
    mode = .following(jumpingUntil: nil)
    unseen = 0
  }

  /// Messages arrived below the reader. They count only where the reader is free to be elsewhere.
  mutating func messagesArrived(_ count: Int) {
    if mode.countsUnseen { unseen += count }
  }

  /// A card the reader touched: an opening card stops being placed, and at the end, following
  /// resumes, unless a sent message still keeps its room below it.
  mutating func cardInteracted(atEnd: Bool) {
    if mode.openingCardTarget != nil { mode = .reading }
    if atEnd && mode.sentAnchorRequestId == nil { follow() }
  }

  mutating func beganScrolling() {
    switch mode {
    case .openingCard, .attention:
      mode = .reading
    default:
      break
    }
  }

  mutating func beginOpeningCard(target: String) {
    mode = .openingCard(target: target)
  }

  mutating func finishOpeningCard(atBottom: Bool) {
    guard case .openingCard(let target) = mode else { return }
    if atBottom { follow() } else { mode = .attention(target: target) }
  }

  mutating func clearAttentionIfRemoved(pendingIds: [String]) -> Bool {
    guard let target = mode.attentionTarget, !pendingIds.contains(target) else { return false }
    follow()
    return true
  }

  mutating func beginFocus(messageId: String) {
    holdFocus(messageId: messageId)
    placed = false
  }

  /// Holds a found message in view while layout settles, until the highlight ends or the reader drags.
  mutating func holdFocus(messageId: String) {
    mode = .holdingFocus(messageId: messageId)
  }

  mutating func releaseFocus(messageId: String) {
    if case .holdingFocus(let current) = mode, current == messageId {
      mode = .reading
    }
  }

  /// The highlight that would have released a held message was cancelled, so nothing else will: the
  /// hold ends now, or every later layout pass would scroll back to it.
  mutating func cancelFocus() {
    if case .holdingFocus = mode { mode = .reading }
  }

  /// A send holds the new message near the top; nothing below it is unseen, as on the web.
  mutating func beginSend() {
    mode = .anchoringSend(requestId: nil, scrollPending: false)
    unseen = 0
  }

  mutating func attachSentAnchor(requestId: String) -> Bool {
    guard mode.isWaitingForSentAnchor else { return false }
    mode = .anchoringSend(requestId: requestId, scrollPending: true)
    return true
  }

  /// Only a held anchor can be waiting to scroll; a released one never re-arms.
  mutating func setAnchorScrollPending(_ pending: Bool) {
    if case .anchoringSend(let requestId, _) = mode {
      mode = .anchoringSend(requestId: requestId, scrollPending: pending)
    }
  }

  /// The room below the sent message changed from `old` to `room`. Returns whether to scroll the sent
  /// message back to the top: only while it is held, when room first appears after a layout pass or
  /// grows again, as when the keyboard goes away.
  mutating func anchorRoomChanged(from old: CGFloat, to room: CGFloat) -> Bool {
    guard mode.pinsSentAnchor, room > 0, mode.isAnchorScrollPending || room - old > 1 else { return false }
    setAnchorScrollPending(true)
    return true
  }

  mutating func clearWaitingSendAnchorIfIdle(sending: Bool, hasOutgoing: Bool) {
    if !sending && !hasOutgoing && mode.isWaitingForSentAnchor {
      mode = .reading
    }
  }

  /// Jumping to the latest message. While a sent message still has room below it, the end is that
  /// message near the top, so the jump holds it there again; otherwise it follows, with a grace window
  /// while a multi-page jump settles. `anchorRoom` exists only for a sent anchor, so it decides alone.
  mutating func beginJumpToLatest(anchorRoomOpen: Bool, now: Date) {
    unseen = 0
    if anchorRoomOpen, let requestId = mode.sentAnchorRequestId {
      mode = .anchoringSend(requestId: requestId, scrollPending: false)
    } else {
      mode = .following(jumpingUntil: now.addingTimeInterval(1.5))
    }
  }

  /// Whether the transcript, out of following, has come back to the true end, so following resumes,
  /// as the web does at its true end. Not while a sent message keeps room below it, an opening card is
  /// still being placed, or a finger is on the transcript.
  ///
  /// A tall transcript must have scrolled into its content (`top < 0`): at `top >= 0` it rests at its
  /// top, or is pulled past it, never at its end. A chat shorter than the screen rests at `top == 0`,
  /// which is its end, so a reader there resumes too, but only at rest (within 2pt), not while pulled
  /// down or held open by pull to refresh. Only a free reader: not a found message held in view as
  /// layout settles, and not a send whose message has no room laid out below it yet.
  func resumesFollowing(top: CGFloat, height: CGFloat, viewport: CGFloat, anchorRoom: CGFloat, userInteracting: Bool) -> Bool {
    guard !mode.isFollowing, anchorRoom == 0, mode.openingCardTarget == nil, !userInteracting,
      TranscriptEnd.remaining(top: top, height: height, viewport: viewport) < 24
    else { return false }
    if top < 0 { return true }
    guard height <= viewport && abs(top) <= 2 else { return false }
    switch mode {
    case .reading, .attention: return true
    case .following, .holdingFocus, .openingCard, .anchoringSend, .anchorReleased: return false
    }
  }

  /// Whether `reachedLatest` would change anything, so a scroll resting at the end writes nothing.
  var needsReachedLatest: Bool { unseen != 0 || mode.jumpingUntil != .distantPast }

  mutating func reachedLatest() {
    unseen = 0
    if case .following = mode {
      mode = .following(jumpingUntil: nil)
    }
  }

  /// Starts loading a page of history and returns the epoch its result must still match.
  mutating func beginLoadEarlier() -> Int {
    anchoringEarlier = true
    return botEpoch
  }

  /// The page's scroll position has settled. A page from before a chat or account change leaves the
  /// new one's paging alone.
  mutating func endLoadEarlier(epoch: Int) {
    if epoch == botEpoch { anchoringEarlier = false }
  }

  mutating func applyLoadEarlier(_ result: LoadEarlierResult, epoch: Int) {
    guard epoch == botEpoch else { return }
    switch result {
    case .loaded:
      earlierFailed = false
    case .failed:
      earlierFailed = true
    case .skipped:
      break
    }
  }
}

/// Reports the chat as read while it is on screen, uncovered, and the app is in use.
private struct ReadingChat: ViewModifier {
  var botId: String
  @State private var visible = false
  @Environment(AppStore.self) private var store
  @Environment(\.scenePhase) private var scenePhase
  func body(content: Content) -> some View {
    content
      .onAppear { visible = true; update(scenePhase, store.chatCovers) }
      .onChange(of: scenePhase, initial: true) { _, phase in update(phase, store.chatCovers) }
      .onChange(of: store.chatCovers) { _, covers in update(scenePhase, covers) }
      // An account change ends presence; the next account reports this chat once its account loads.
      .onChange(of: store.scope) { _, _ in update(scenePhase, store.chatCovers) }
      .onDisappear { visible = false; store.leave(botId) }
  }
  private func update(_ phase: ScenePhase, _ covers: Int) {
    if visible && phase == .active && covers == 0 { store.viewing(botId) } else { store.leave(botId) }
  }
}

/// Marks a sheet as covering the chat underneath for as long as it shows.
private struct CoveringChat: ViewModifier {
  let store: AppStore
  func body(content: Content) -> some View {
    content
      .environment(\.motionPaused, false)
      .onAppear { store.cover(true) }
      .onDisappear { store.cover(false) }
  }
}

extension View {
  func coveringChat(_ store: AppStore) -> some View { modifier(CoveringChat(store: store)) }

  /// Starts tall chat transcripts at their latest message on Frame 0 (iOS 18+) without bottom-aligning
  /// short conversations or empty states, eliminating the initial top-then-snap-to-bottom flicker.
  @ViewBuilder func transcriptInitialBottomAnchor() -> some View {
    if #available(iOS 18, *) {
      defaultScrollAnchor(.bottom, for: .initialOffset)
    } else {
      self
    }
  }
}

struct ArtifactSheetPresentation: Identifiable {
  let id = UUID()
  var focus: String?
}

struct ConversationView: View {
  var bot: Bot
  var edit: () -> Void
  @Environment(AppStore.self) var store
  @Environment(\.colorScheme) var scheme
  @Environment(\.horizontalSizeClass) var sizeClass
  @Environment(\.dynamicTypeSize) var chatTextSize
  @Environment(\.accessibilityReduceMotion) var reduceMotion
  let reachability = NetworkReachability.shared
  /// Scroll positions and other values the screen never draws. A plain reference, not observed, so
  /// a scroll that moves the content every frame never renders the conversation again.
  @State var bookkeeping = TranscriptScrollBookkeeping()
  /// The transcript rows' actions, behind one identity, so they never invalidate rows on render.
  @State var actionsRelay = TranscriptActionsRelay()
  @State var scroll = TranscriptScrollState()
  @State var jumpToLatestTask: Task<Void, Never>?
  @State var highlightTask: Task<Void, Never>?
  @State var visibleMessage: String?
  /// Initial unread boundary captured once when opening a chat, cleared on send or switch.
  @State var catchUpState = TranscriptCatchUpState()
  @State var readSaveTask: Task<Void, Never>?
  @State var latestTrigger = 0
  @State var viewportHeight: CGFloat = 0
  /// The message box floating over the transcript's bottom, which the transcript keeps room for.
  /// Seeded with the standard single-line composer height so Frame 0 already clears the composer
  /// before `onGeometryChange` refines it to the exact measured height.
  @State var composerHeight: CGFloat = 72
  /// The Artifacts sheet presentation, carrying the optional file chip focus atomically.
  @State var artifactSheet: ArtifactSheetPresentation?
  /// Shared `SelectTextSheet` presentation hosted once at the conversation root instead of per message row.
  @State var selectingTextMessage: Message?
  @State var profileOpen = false
  @Namespace var profileZoom
  @State var modelOpen = false
  /// Reads replies aloud, one at a time, from each reply's own row.
  @State var speech = SpeechController()
  /// Hydrates saved/bookmarked replies for the active session and toggles Save / Unsave in place.
  @State var savedReplies = SavedRepliesController()
  /// Regenerates ("Try again") the latest settled assistant reply without touching the composer draft.
  @State var regenerate = RegenerateController()
  @State var profileAction: BotProfileAction?
  @State var composerFocused = false
  @State var peekDismissedTurn: String?
  /// A tool step tapped in `WorkTapeView`, which expands the matching turn work and scrolls to it.
  @State var inspectedToolCall: InspectedToolCall?
  @State var visible = false
  /// The banner message VoiceOver last heard here, so it hears each one once.
  @State var announcedBanner: String?
  @State var findOpen = false
  @State var findQuery = ""
  @State var findTarget: FindMatches.Target?
  /// Matches the server found in this chat's canonical session, for history not loaded yet.
  @State var findHits: FindHits?
  @FocusState var findFocused: Bool
  /// A message opened from search or find, highlighted for a moment.
  @State var highlighted: String?
  /// The sent words, and the message the receipt names, which the anchor follows once the echo goes.
  /// Observed, unlike `bookkeeping`: `anchoredMessage` reads them while rendering, and each changes
  /// once per send, never per scrolled frame.
  @State var sentAnchorText: String?
  @State var sentAnchorMessage: String?
  @State var anchorTop: CGFloat?
  @State var contentEnd: CGFloat = 0
  /// Stable identity-equatable relay so `SentAnchorTracker` never invalidates on body re-renders.
  @State var sentAnchorRelay = SentAnchorRelay()
  /// The anchored message whose reply has filled the screen, so it reserves no more room.
  @State var anchorFilled: String?
  /// This assistant's routine runs, placed among the turns by time; see RoutineRuns.swift.
  @State var routineRuns = RoutineRunsFeed()
  @State var runPlacement = RoutineRunPlacement()
  @State var runUndo = UndoQueue()
  /// Counts taps on the run toast's Undo, for its haptic.
  @State var undoTaps = 0

  /// What the relays' closures hold. A relay that reached itself through the view it serves would keep
  /// every closed chat in memory.
  var withoutRelays: Self {
    var view = self
    view._actionsRelay = State(initialValue: TranscriptActionsRelay())
    view._sentAnchorRelay = State(initialValue: SentAnchorRelay())
    return view
  }

  var matches: [FindMatches.Match] {
    FindMatches.merge(loaded: store.transcript?.messages ?? [], query: findQuery,
      hits: findHits?.query == findQuery ? findHits?.hits ?? [] : [], botId: bot.id, sessionId: store.conversationSessionId)
  }
  /// The sent message the transcript holds near the top, followed by identity as the web does.
  var anchoredMessage: String? {
    guard let sentAnchor = scroll.mode.sentAnchorRequestId, let messages = store.transcript?.messages else { return nil }
    return SendAnchor.resolve(messages, requestId: sentAnchor, messageId: sentAnchorMessage, text: sentAnchorText,
      senderId: store.bootstrap?.user.id)
  }
  /// Room below the sent message so it can sit at the top before its reply fills the screen. Once
  /// what follows it has filled the screen, it gets none again: a request card or tool rows that
  /// fold or leave must not turn into a blank screen below the finished reply, as on the web.
  func openAnchorRoom(for anchored: String?) -> CGFloat {
    guard anchored != nil, let anchorTop else { return 0 }
    return SendAnchor.room(viewport: max(0, viewportHeight - composerHeight), contentEnd: contentEnd, anchorTop: anchorTop)
  }
  func anchorRoom(for anchored: String?, openRoom: CGFloat) -> CGFloat {
    guard let message = anchored, anchorFilled != message else { return 0 }
    return openRoom
  }
  var anchorRoom: CGFloat {
    let anchored = anchoredMessage
    return anchorRoom(for: anchored, openRoom: openAnchorRoom(for: anchored))
  }
  var advanced: Bool { store.bootstrap?.preferences.presentation == "advanced" }
  var chatPreferences: Preferences { store.bootstrap?.preferences ?? Preferences() }
  /// The person's messages take the assistant's drawn color when they chose Solid; a portrait keeps the tint.
  var ownBubbleFill: Color? {
    guard chatPreferences.ownBubbleChoice == .solid, let tint = SolidBubble.tint(bot.avatar), let fill = SolidBubble.fill(tint) else { return nil }
    return Color(hex: fill)
  }

  var body: some View {
    VStack(spacing: 0) {
      if chatTextSize > .xLarge {
        // The navigation bar has a fixed height. Give the audience its own scalable row.
        HStack(spacing: 8) {
          Image(systemName: bot.hasPrivateAudience ? "lock" : "person.2")
            .accessibilityHidden(true)
          Text(bot.chatAudience)
            .lineLimit(nil).fixedSize(horizontal: false, vertical: true)
            .accessibilityIdentifier("chatAudience")
        }
        .font(.caption.weight(.semibold)).foregroundStyle(Color.primary)
        .padding(.horizontal).padding(.vertical, 4)
      }
      modelBar
      banners
      if findOpen { findBar }
      // The transcript runs under the message box, which floats over it. The transcript ends with
      // room as tall as the box, so its end, and anything placed there, rests just above it. The
      // computer peek, jump pill and undo toast share one stack above the box; see `bottomOverlays`.
      transcript
        .overlay(alignment: .bottom) {
          composer.onGeometryChange(for: CGFloat.self) { $0.size.height.rounded() } action: { next in
            if abs(composerHeight - next) > 0.5 { composerHeight = next }
          }
        }
    }.modifier(ReadingChat(botId: bot.id)).background(Palette.surface(scheme)).navigationTitle(bot.name)
    .navigationBarTitleDisplayMode(.inline)
    .bareToolbarItem(.principal) { header }
    .toolbar {
      // On a phone the model sits at the end of the header row as its provider's mark alone.
      if modelShown && sizeClass == .compact {
        ToolbarItem(placement: .topBarTrailing) { modelButton(iconOnly: true) }
      }
    }
    .environment(speech)
    .environment(savedReplies)
    .environment(regenerate)
    .onAppear { configureSpeech(); configureTranscriptControllers() }
    .onChange(of: store.scope) { _, _ in
      cancelScrollTasks()
      scroll.scopeChanged()
      catchUpState.clear()
      speech.reset()
      savedReplies.reset()
      regenerate.reset()
      configureSpeech()
      configureTranscriptControllers()
    }
    // Each sign-in has its own client; the one this chat was given ends with the last sign-in.
    .onChange(of: store.api.map(ObjectIdentifier.init)) { _, _ in configureSpeech(); configureTranscriptControllers() }
    .onChange(of: store.conversationSessionId) { _, _ in configureTranscriptControllers() }
    .onChange(of: store.lastMessageId) { _, _ in updateRegenerate() }
    .onChange(of: store.activity) { _, _ in updateRegenerate() }
    .onChange(of: store.outgoing) { _, _ in updateRegenerate() }
    // Audio belongs to a reachable chat on screen, so it stops when the connection drops or the chat closes.
    .onChange(of: store.connected) { _, connected in
      if !connected { speech.cancel() }
      configureTranscriptControllers()
    }
    .sheet(isPresented: $modelOpen) { ChatModelSheet(botId: bot.id).appStore(store).coveringChat(store) }
    .sheet(item: $artifactSheet) { presentation in
      ConversationFilesView(focus: presentation.focus, onJumpToMessage: { messageId in
        artifactSheet = nil
        Task { await store.openConversation(botId: bot.id, atMessage: messageId) }
      }).appStore(store).coveringChat(store)
    }
    .sheet(item: Bindable(store).openComputer) { opening in
      NavigationStack {
        ComputerView(take: opening.take).toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { store.openComputer = nil } } }
      }.appStore(store).coveringChat(store)
    }
    .sheet(item: Bindable(store).openTerminal) { opening in
      NavigationStack {
        TerminalView(command: opening.command).toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { store.openTerminal = nil }.accessibilityIdentifier("terminalClose") } }
      }.appStore(store).coveringChat(store)
    }
    .sheet(isPresented: $profileOpen, onDismiss: profileClosed) { profileSheet }
    .sheet(item: $selectingTextMessage) { SelectTextSheet(message: $0).coveringChat(store) }
    // On screen, even under a sheet, the conversation is polled and streamed; elsewhere it is not.
    .onAppear {
      if !visible { store.conversationShown(bot.id, true) }
      visible = true
      // A banner already showing as the chat opens is heard too; `onChange` sees only later changes.
      announceBanner(store.chatErrorBanner)
    }
    .onDisappear {
      if visible { store.conversationShown(bot.id, false) }
      visible = false
      announcedBanner = nil
      cancelScrollTasks()
      speech.reset()
    }
    .onChange(of: findQuery) { _, _ in findTarget = nil }
    .onChange(of: store.chatErrorBanner) { _, shown in announceBanner(shown) }
    .task(id: "\(findOpen):\(findQuery)") { await searchHistory() }
    .task(id: "\(bot.id):\(modelShown):\(store.connected):\(store.scope ?? "")") {
      guard modelShown, store.connected, !store.sessionExpired, store.supports(.botConfiguration) else { return }
      async let catalog: Void = store.prefetchModelCatalog(botId: bot.id, scopeAll: true)
      async let inference: Void = store.prefetchInferenceSettings(botId: bot.id)
      _ = await (catalog, inference)
    }
    // Handoff to another device, and the assistant on screen for Siri. Holds only what it reads: a closure
    // that held the view here kept closed chats in memory.
    .userActivity(ChatHandoff.activityType, isActive: store.api != nil && !store.sessionExpired) { [bot, store] activity in
      ChatHandoff.describe(activity, bot: bot, server: store.api?.baseURL)
    }
    .findShortcut(botId: bot.id, open: openFind)
    .onChange(of: store.keyboardCommand) { _, command in
      guard let command, store.viewingBotId == bot.id else { return }
      switch command.kind {
      case .focusComposer:
        composerFocused = true
      case .artifacts:
        artifactSheet = ArtifactSheetPresentation(focus: nil)
      default:
        break
      }
    }
  }

  /// Cancels the scroll tasks in flight. The highlight task is the only thing that releases a held
  /// message, so the hold and its outline end with it.
  func cancelScrollTasks() {
    jumpToLatestTask?.cancel()
    jumpToLatestTask = nil
    highlightTask?.cancel()
    highlightTask = nil
    scroll.cancelFocus()
    if highlighted != nil { highlighted = nil }
  }
}

/// Where the transcript's content sits in its scroll view, for following and holding a place.
struct OpeningCardMetrics: Equatable {
  static let contentSpace = "paddedTranscript"
  var top: CGFloat
  var viewport: CGFloat
  var contentEnd: CGFloat
  init?(_ geometry: GeometryProxy) {
    guard let viewport = geometry.bounds(of: .named("transcript")),
      let content = geometry.bounds(of: .named(Self.contentSpace)) else { return nil }
    top = geometry.frame(in: .named("transcript")).minY
    self.viewport = viewport.height
    contentEnd = top + content.maxY
  }
}

struct TranscriptMetrics: Equatable {
  var top: CGFloat = 0
  var height: CGFloat = 0
  /// Measured on half-point steps, so a deceleration's sub-pixel drift does not report a move.
  static let step: CGFloat = 0.5
  init(top: CGFloat = 0, height: CGFloat = 0) { self.top = top; self.height = height }
  init(snapping frame: CGRect) {
    top = Self.snap(frame.minY)
    height = Self.snap(frame.height)
  }
  static func snap(_ value: CGFloat) -> CGFloat { (value / step).rounded() * step }
}

/// What the transcript remembers between scroll callbacks but never draws: where its content sat,
/// whether a finger is on it, which chat it last opened and the last place read. A plain class held
/// in `@State`, so writing it, as every scrolled frame does, never renders `ConversationView` again.
/// Anything that changes what the screen shows belongs in observed state instead.
@MainActor final class TranscriptScrollBookkeeping {
  var content = TranscriptMetrics()
  var userInteracting = false
  /// True when `ScrollView` is in `.idle` scroll phase (iOS 18+). Guards `.pastEnd` clamping so
  /// rubber-band deceleration bounces are never interrupted mid-fling.
  var scrollIdle = true
  /// Generation token fencing `settleAtLatest`'s `defer` cleanup so a cancelled settle task never
  /// clears a newer restarted task's handle.
  var settleToken = UUID()
  var openedBot: String?
  /// The last place read here, for saving as the chat leaves the screen, when another may already be open.
  var lastReadPlace: ReadPlace?
  nonisolated init() {}
  /// Records where the content moved and returns where it was.
  func move(to next: TranscriptMetrics) -> TranscriptMetrics {
    let previous = content
    content = next
    return previous
  }
  /// A newly opened chat starts measuring afresh. The last place read stays, for saving the old one.
  func open(_ botId: String) {
    openedBot = botId
    content = TranscriptMetrics()
    scrollViewReplaced()
  }
  /// A new `ScrollView` starts idle with no finger on it and never reports that phase, so a finger or
  /// deceleration the old one last reported must not stay behind: a stuck finger stops every settle at
  /// the end, and a stuck deceleration hides the pill over blank space past the end.
  func scrollViewReplaced() {
    userInteracting = false
    scrollIdle = true
  }
  /// The distance from the content's end to the viewport's bottom.
  func distanceToEnd(viewport: CGFloat) -> CGFloat { content.top + content.height - viewport }
  /// Signed points remaining to the bottom-most valid scroll offset (`max(0, height - viewport) + top`).
  func remainingToEnd(viewport: CGFloat) -> CGFloat {
    TranscriptEnd.remaining(top: content.top, height: content.height, viewport: viewport)
  }
  func endPosition(viewport: CGFloat) -> TranscriptEnd {
    TranscriptEnd.classify(top: content.top, height: content.height, viewport: viewport)
  }
}

/// Identity-equatable relay for the transcript rows' actions: select text, open a reply's file, hide
/// a routine's runs and scroll to a card. Closures are never `Equatable`, so passing them through the
/// environment would invalidate every row each time `ConversationView` renders; this relay compares
/// by its box, which `ConversationView` refills in place.
struct TranscriptActionsRelay: Equatable, Sendable {
  final class Box: @unchecked Sendable {
    @MainActor var selectMessageText: (@MainActor (Message) -> Void)?
    @MainActor var openReplyFile: (@MainActor (String?) -> Void)?
    @MainActor var hideRoutineRuns: (@MainActor (RoutineRun) -> Void)?
    @MainActor var scrollTranscript: (@MainActor (String) -> Void)?
    nonisolated init() {}
  }
  let box: Box
  /// One closure for the relay's whole life, for `ReplyFilesView`, which reads the plain
  /// `openReplyFile` key. The same closure every render compares equal there, so chips never invalidate.
  let openReplyFile: @MainActor @Sendable (String?) -> Void
  nonisolated init() {
    let box = Box()
    self.box = box
    openReplyFile = { [weak box] id in box?.openReplyFile?(id) }
  }
  @MainActor func selectMessageText(_ message: Message) { box.selectMessageText?(message) }
  @MainActor func hideRoutineRuns(_ run: RoutineRun) { box.hideRoutineRuns?(run) }
  /// Scrolls the transcript to a view's ID, as a question card does to move on to the next question.
  @MainActor func scrollTranscript(_ id: String) { box.scrollTranscript?(id) }
  nonisolated static func == (lhs: Self, rhs: Self) -> Bool { lhs.box === rhs.box }
}

/// Where the sent message held at the top starts, in the transcript content's own coordinates, so
/// scrolling does not change it.
enum SentAnchorTop {
  static let space = "transcriptContent"
}

/// Identity-equatable relay for `SentAnchorTracker` so passing it through the environment never
/// invalidates `SentAnchorTracker` on `ConversationView.body` re-renders (preventing layout loops).
struct SentAnchorRelay: Equatable, Sendable {
  final class Box: @unchecked Sendable {
    @MainActor var onTop: (@MainActor (String, CGFloat) -> Void)?
    nonisolated init() {}
  }
  let box = Box()
  nonisolated static func == (lhs: Self, rhs: Self) -> Bool { lhs.box === rhs.box }
}

struct SentAnchorTracker: View {
  var id: String
  @Environment(\.sentAnchorRelay) private var relay
  var body: some View {
    Color.clear.onGeometryChange(for: CGFloat.self) {
      $0.frame(in: .named(SentAnchorTop.space)).minY.rounded()
    } action: { top in
      relay?.box.onTop?(id, top)
    }
  }
}

private struct SentAnchorKey: EnvironmentKey { static let defaultValue: String? = nil }
private struct SentAnchorRelayKey: EnvironmentKey { static let defaultValue: SentAnchorRelay? = nil }
private struct TranscriptActionsRelayKey: EnvironmentKey { static let defaultValue: TranscriptActionsRelay? = nil }

extension EnvironmentValues {
  var sentAnchor: String? {
    get { self[SentAnchorKey.self] }
    set { self[SentAnchorKey.self] = newValue }
  }
  var sentAnchorRelay: SentAnchorRelay? {
    get { self[SentAnchorRelayKey.self] }
    set { self[SentAnchorRelayKey.self] = newValue }
  }
  /// The transcript rows' actions. Nil outside a conversation, where the actions do nothing.
  var transcriptActionsRelay: TranscriptActionsRelay? {
    get { self[TranscriptActionsRelayKey.self] }
    set { self[TranscriptActionsRelayKey.self] = newValue }
  }
}

/// The reader's own drag: it stops following at once, so they keep the place they scrolled to while a
/// reply streams in, and lets history page in after a chat opened at a message. iOS 17 has no scroll
/// phase; there the transcript's position decides, as before.
struct OnDrag: ViewModifier {
  var action: () -> Void
  var beganScrolling: () -> Void = {}
  var interactingChanged: (Bool) -> Void = { _ in }
  var readerScrollingChanged: (Bool) -> Void = { _ in }
  var idleChanged: (Bool) -> Void = { _ in }
  func body(content: Content) -> some View {
    if #available(iOS 18.0, *) {
      content.onScrollPhaseChange { _, phase in
        interactingChanged(phase == .tracking || phase == .interacting)
        readerScrollingChanged(phase == .tracking || phase == .interacting || phase == .decelerating)
        idleChanged(phase == .idle)
        if phase == .tracking || phase == .interacting || phase == .animating { beganScrolling() }
        if phase == .interacting { action() }
      }
    } else { content }
  }
}
