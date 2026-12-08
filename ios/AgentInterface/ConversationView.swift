import SwiftUI
import UniformTypeIdentifiers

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
    content.onAppear { store.cover(true) }.onDisappear { store.cover(false) }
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

struct ConversationView: View {
  var bot: Bot
  var edit: () -> Void
  @Environment(AppStore.self) private var store
  @Environment(\.colorScheme) private var scheme
  @Environment(\.horizontalSizeClass) private var sizeClass
  private let reachability = NetworkReachability.shared
  @State private var userInteracting = false
  @State private var earlierFailed = false
  @State private var visibleMessage: String?
  @State private var openedBot: String?
  /// Initial unread boundary captured once when opening a chat, cleared on send or switch.
  @State private var unreadAnchor: TranscriptUnreadAnchor?
  @State private var readSaveTask: Task<Void, Never>?
  /// The last place read here, for saving as the chat leaves the screen, when another may already be open.
  @State private var lastReadPlace: ReadPlace?
  @State private var latestTrigger = 0
  @State private var viewportHeight: CGFloat = 0
  /// The message box floating over the transcript's bottom, which the transcript keeps room for.
  /// Seeded with the standard single-line composer height so Frame 0 already clears the composer
  /// before `onGeometryChange` refines it to the exact measured height.
  @State private var composerHeight: CGFloat = 72
  @State private var content = TranscriptMetrics()
  /// Following keeps the latest message in view as replies and cards grow, as on the web.
  @State private var following = true
  /// Set once the opened chat sits at its latest message, so history only pages in after that.
  @State private var placed = false
  /// A smooth jump reports positions short of the end until it lands.
  @State private var jumpingUntil = Date.distantPast
  @State private var earlierEdgeVisible = false
  @State private var anchoringEarlier = false
  @State private var unseen = 0
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  private struct ArtifactSheetPresentation: Identifiable {
    let id = UUID()
    var focus: String?
  }
  /// The Artifacts sheet presentation, carrying the optional file chip focus atomically.
  @State private var artifactSheet: ArtifactSheetPresentation?
  /// Shared `SelectTextSheet` presentation hosted once at the conversation root instead of per message row.
  @State private var selectingTextMessage: Message?
  @State private var profileOpen = false
  @Namespace private var profileZoom
  @State private var modelOpen = false
  /// Reads replies aloud, one at a time, from each reply's own row.
  @State private var speech = SpeechController()
  /// Hydrates saved/bookmarked replies for the active session and toggles Save / Unsave in place.
  @State private var savedReplies = SavedRepliesController()
  /// Regenerates ("Try again") the latest settled assistant reply without touching the composer draft.
  @State private var regenerate = RegenerateController()
  @State private var profileAction: BotProfileAction?
  @State private var composerFocused = false
  @State private var peekDismissedTurn: String?
  /// A tool step tapped in `WorkTapeView`, which expands the matching turn work and scrolls to it.
  @State private var inspectedToolCall: InspectedToolCall?
  @State private var visible = false
  /// The banner message VoiceOver last heard here, so it hears each one once.
  @State private var announcedBanner: String?
  @State private var findOpen = false
  @State private var findQuery = ""
  @State private var findTarget: String?
  /// Matches the server found in this chat's canonical session, for history not loaded yet.
  @State private var findHits: FindHits?
  @FocusState private var findFocused: Bool
  /// A message opened from search or find, highlighted for a moment.
  @State private var highlighted: String?
  /// The found message kept in view while the chat lays out around it, until the reader drags.
  @State private var held: String?
  /// Initial card placement follows layout until it lands or the reader takes over.
  @State private var openingCard: String?
  /// Opening at a decision is a useful reading position, not unread history.
  @State private var attentionPosition: String?
  /// After Send, the next message on its way is held near the top while its reply grows below.
  @State private var anchorNext = false
  @State private var anchorScrollPending = false
  @State private var sentAnchor: String?
  /// The sent words, and the message the receipt names, which the anchor follows once the echo goes.
  @State private var sentAnchorText: String?
  @State private var sentAnchorMessage: String?
  @State private var anchorTop: CGFloat?
  @State private var contentEnd: CGFloat = 0
  /// Stable identity-equatable relay so `SentAnchorTracker` never invalidates on body re-renders.
  @State private var sentAnchorRelay = SentAnchorRelay()
  /// The anchored message whose reply has filled the screen, so it reserves no more room.
  @State private var anchorFilled: String?
  /// Whether the reader sits at the end, where the jump control has nothing to jump to.
  @State private var atEnd = true
  /// This assistant's routine runs, placed among the turns by time; see RoutineRuns.swift.
  @State private var routineRuns = RoutineRunsFeed()
  @State private var runUndo = UndoQueue()
  private var runsEnabled: Bool { store.supports(.routines) }
  private var runSlots: [[RoutineRun]] {
    guard runsEnabled, routineRuns.botId == bot.id, !routineRuns.runs.isEmpty, let conversation = store.conversation, conversation.botId == bot.id else { return [] }
    let hidden = Set((store.currentPreferences?.hiddenRoutineRuns ?? []).filter { $0.botId == bot.id }.map(\.routineId))
    let shown = RoutineRunRules.shown(routineRuns.runs, conversation: conversation, hidden: hidden)
    return shown.isEmpty ? [] : RoutineRunRules.place(turnTimes: store.turns.map(\.startedAt), runs: shown)
  }
  private var matches: [FindMatches.Match] {
    FindMatches.merge(loaded: store.transcript?.messages ?? [], query: findQuery,
      hits: findHits?.query == findQuery ? findHits?.hits ?? [] : [], botId: bot.id, sessionId: store.conversation?.sessionId)
  }
  /// The sent message the transcript holds near the top, followed by identity as the web does.
  private var anchoredMessage: String? {
    guard let sentAnchor, let messages = store.transcript?.messages else { return nil }
    return SendAnchor.resolve(messages, requestId: sentAnchor, messageId: sentAnchorMessage, text: sentAnchorText,
      senderId: store.bootstrap?.user.id)
  }
  /// Room below the sent message so it can sit at the top before its reply fills the screen. Once
  /// what follows it has filled the screen, it gets none again: a request card or tool rows that
  /// fold or leave must not turn into a blank screen below the finished reply, as on the web.
  private var anchorRoom: CGFloat {
    guard let message = anchoredMessage, anchorFilled != message else { return 0 }
    return openAnchorRoom
  }
  private var openAnchorRoom: CGFloat {
    guard anchoredMessage != nil, let anchorTop else { return 0 }
    return SendAnchor.room(viewport: max(0, viewportHeight - composerHeight), contentEnd: contentEnd, anchorTop: anchorTop)
  }
  var body: some View {
    VStack(spacing: 0) {
      modelBar
      banners
      if findOpen { findBar }
      // The transcript runs under the message box, which floats over it. The transcript ends with
      // room as tall as the box, so its end, and anything placed there, rests just above it.
      transcript.overlay(alignment: .bottomTrailing) { computerPeek.padding(.bottom, composerHeight) }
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
    .onChange(of: bot.id) { _, _ in earlierFailed = false; unreadAnchor = nil; speech.reset(); savedReplies.reset(); regenerate.reset(); configureSpeech(); configureTranscriptControllers() }
    .environment(speech)
    .environment(savedReplies)
    .environment(regenerate)
    .onAppear { configureSpeech(); configureTranscriptControllers() }
    .onChange(of: store.scope) { _, _ in unreadAnchor = nil; speech.reset(); savedReplies.reset(); regenerate.reset(); configureSpeech(); configureTranscriptControllers() }
    // Each sign-in has its own client; the one this chat was given ends with the last sign-in.
    .onChange(of: store.api.map(ObjectIdentifier.init)) { _, _ in configureSpeech(); configureTranscriptControllers() }
    .onChange(of: store.conversation?.sessionId) { _, _ in configureTranscriptControllers() }
    .onChange(of: store.conversation?.messages.last?.id) { _, _ in updateRegenerate() }
    .onChange(of: store.activity) { _, _ in updateRegenerate() }
    .onChange(of: store.outgoing) { _, _ in updateRegenerate() }
    // Audio belongs to a reachable chat on screen, so it stops when the connection drops or the chat closes.
    .onChange(of: store.connected) { _, connected in
      if !connected { speech.cancel() }
      configureTranscriptControllers()
    }
    .sheet(isPresented: $modelOpen) { ChatModelSheet(botId: bot.id).appStore(store) }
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
    .sheet(item: $selectingTextMessage) { SelectTextSheet(message: $0) }
    // On screen, even under a sheet, the conversation is polled and streamed; elsewhere it is not.
    .onAppear {
      if !visible { store.conversationShown(bot.id, true) }
      visible = true
      // A banner already showing as the chat opens is heard too; `onChange` sees only later changes.
      announceBanner(store.chatErrorBanner)
    }
    .onDisappear { if visible { store.conversationShown(bot.id, false) }; visible = false; announcedBanner = nil; speech.reset() }
    .onChange(of: findQuery) { _, _ in findTarget = nil }
    .onChange(of: store.chatErrorBanner) { _, shown in announceBanner(shown) }
    .task(id: "\(findOpen):\(findQuery)") { await searchHistory() }
    .task(id: "\(bot.id):\(modelShown):\(store.connected):\(store.scope ?? "")") {
      guard modelShown, store.connected, !store.sessionExpired, store.supports(.botConfiguration) else { return }
      async let catalog: Void = store.prefetchModelCatalog(botId: bot.id, scopeAll: true)
      async let inference: Void = store.prefetchInferenceSettings(botId: bot.id)
      _ = await (catalog, inference)
    }
    // Handoff to another device, and the assistant on screen for Siri.
    .userActivity(ChatHandoff.activityType, isActive: store.api != nil && !store.sessionExpired) { activity in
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
  /// Only an error the banner shows, as it comes into view, and each once: a failed poll is the connection's
  /// news, said once by the store.
  private func announceBanner(_ shown: String?) {
    guard visible, shown != announcedBanner else { return }
    announcedBanner = shown
    if let shown { store.announce(shown) }
  }
  private func configureSpeech() {
    speech.api = store.api
    speech.botId = bot.id
    speech.botName = bot.name
  }
  private func configureTranscriptControllers() {
    savedReplies.configure(api: store.api, botId: bot.id, sessionId: store.conversation?.sessionId, connected: store.connected)
    updateRegenerate()
  }
  private func updateRegenerate() {
    let blocked = store.outgoing != nil || store.activity.active || !store.supports(.chat)
    regenerate.update(botId: bot.id, conversation: store.conversation, connected: store.connected, blocked: blocked)
  }
  /// Advanced only: the model chip, under the assistant's name on a wide screen and at the end of
  /// the header on a phone. Simple never shows the model.
  private var modelShown: Bool { store.bootstrap?.preferences.presentation == "advanced" }
  @ViewBuilder private var modelBar: some View {
    if modelShown && sizeClass != .compact { modelButton(iconOnly: false).frame(maxWidth: .infinity) }
  }
  private func modelButton(iconOnly: Bool) -> some View {
    ModelChipButton(bot: bot, disabled: !store.supports(.botConfiguration) || !store.connected || store.sending, iconOnly: iconOnly) { modelOpen = true }
  }
  @ViewBuilder private var banners: some View {
    // Home is live but this chat is still the copy saved on the device: say so, with its age,
    // until it reloads; Hermes itself is reachable, so the reconnect card would mislead.
    if let date = store.offlineSavedAt, store.householdConnected, !reachability.offline {
      Text("Saved on this device \(date.formatted(date: .abbreviated, time: .shortened)). Reloading this chat…")
        .font(.caption).foregroundStyle(.secondary).padding(8).accessibilityIdentifier("chatSavedCopy")
    }
    // A failed poll waits with the connection notice and gives way to it; see `chatErrorShown`.
    if let error = store.chatErrorBanner {
      ErrorBanner(message: error, dismiss: { store.dismissError() }).padding(.horizontal).padding(.bottom, 8)
    }
    if store.sessionExpired {
      Button("Sign in again. Your draft is saved.") { Task { await store.signIn() } }.buttonStyle(.bordered).padding(8)
    }
  }
  private var findBar: some View {
    let matches = matches
    let position = findTarget.flatMap { id in matches.firstIndex { $0.id == id } }
    return HStack {
      TextField("Find in chat", text: $findQuery).textFieldStyle(.roundedBorder).submitLabel(.search)
        .onSubmit { find(1) }
        .accessibilityIdentifier("findConversation").focused($findFocused)
      Text(FindMatches.status(position: position, count: matches.count)).font(.caption).monospacedDigit()
        .accessibilityIdentifier("findStatus")
      Button { find(-1) } label: { Image(systemName: "chevron.up") }.accessibilityLabel("Previous match").disabled(matches.isEmpty)
      Button { find(1) } label: { Image(systemName: "chevron.down") }.accessibilityLabel("Next match").disabled(matches.isEmpty)
      Button { findOpen = false; findTarget = nil; findHits = nil } label: { Image(systemName: "xmark") }.accessibilityLabel("Close find")
    }.padding(.horizontal).padding(.vertical, 8)
  }
  /// Like a messaging app: the system back button alone on the left, and the assistant in the
  /// middle. Tapping it opens the assistant's card, which holds find, pin, artifacts and settings.
  private var header: some View {
    Button { profileOpen = true } label: {
      // The avatar's shape sits inside its frame with room to move, so no extra gap is needed.
      VStack(spacing: 0) {
        AvatarView(avatar: bot.avatar ?? AvatarConfig(), state: headerState == .blocked ? .idle : headerState, size: 40, name: bot.name, botId: bot.id)
        Text(bot.name).font(.caption.weight(.semibold)).foregroundStyle(.primary).lineLimit(1)
      }.frame(maxWidth: 220).contentShape(Rectangle())
      // The bar does not grow with text, so the name stops at a size the bar can hold.
      .dynamicTypeSize(...DynamicTypeSize.xLarge)
    }.buttonStyle(.plain)
      .zoomSource(id: "profile-\(bot.id)", in: profileZoom)
      .accessibilityElement(children: .ignore).accessibilityLabel(bot.name).accessibilityAddTraits(.isButton)
      .accessibilityHint("Shows find, pin, artifacts and settings").accessibilityIdentifier("botProfile")
  }
  /// The assistant's live state, as home shows it: a finished turn rests.
  private var headerState: ActivityState {
    store.activity == .disconnected || store.connectionShown ? .disconnected : store.activity == .done ? .idle : store.activity
  }
  private var profileSheet: some View {
    BotProfileView(bot: bot, state: headerState) { action in
      profileAction = action
      profileOpen = false
    }.appStore(store).coveringChat(store)
      .zoomTransition(sourceID: "profile-\(bot.id)", in: profileZoom)
  }
  /// Runs once the card has gone, so the next sheet or the find field can take over cleanly.
  private func profileClosed() {
    let action = profileAction
    profileAction = nil
    switch action {
    case .find: openFind()
    case .artifacts: artifactSheet = ArtifactSheetPresentation(focus: nil)
    case .settings: edit()
    case nil: break
    }
  }
  private func openFind() {
    findOpen = true
    // The field exists only once the bar is shown.
    Task { @MainActor in findFocused = true }
  }
  /// Moves to the next or previous match. A new query (`delta` 0) starts at the first loaded match, so
  /// typing never reloads the chat; stepping onto history not loaded yet opens the chat there.
  private func find(_ delta: Int) {
    let matches = matches
    guard !matches.isEmpty else { findTarget = nil; return }
    let current = findTarget.flatMap { id in matches.firstIndex { $0.id == id } }
    let index: Int
    if let current { index = (current + delta + matches.count) % matches.count }
    else if delta == 0 { guard let loaded = matches.firstIndex(where: \.loaded) else { return }; index = loaded }
    else { index = delta < 0 ? matches.count - 1 : matches.firstIndex(where: \.loaded) ?? 0 }
    let match = matches[index]
    following = false
    findTarget = match.id
    if match.loaded { store.cancelOpeningAtMessage(); highlight(match.id) }
    else { Task { await store.openConversation(botId: bot.id, atMessage: match.id) } }
  }
  /// After a 300 ms pause in typing, moves to the first loaded match, so the chat does not jump on
  /// every keystroke, then asks the server for matches in this chat's history, as the web's find
  /// does, for two characters or more. A later query cancels this one, and a late answer is dropped.
  private func searchHistory() async {
    guard findOpen, !findQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { findHits = nil; return }
    try? await Task.sleep(for: .milliseconds(300))
    guard !Task.isCancelled else { return }
    if findTarget == nil { find(0) }
    let query = findQuery.trimmingCharacters(in: .whitespacesAndNewlines)
    guard query.count >= 2, let api = store.api else { findHits = nil; return }
    let scope = store.scope, typed = findQuery
    let path = "/search?q=\(query.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? "")&botId=\(APIClient.component(bot.id))"
    let result: SearchResponse? = try? await api.get(path)
    guard !Task.isCancelled, scope == store.scope, typed == findQuery else { return }
    let before = matches.count
    findHits = FindHits(query: typed, hits: result?.hits ?? [], failed: result == nil)
    let after = matches.count
    if after != before { AccessibilityNotification.Announcement(after == 1 ? "1 match" : "\(after) matches").post() }
  }
  private var pendingCardIDs: [String] {
    (store.conversation?.attention?.map { "attention-" + $0.id } ?? [])
      + (store.conversation?.confirmations?.map { "confirmation-" + $0.id } ?? [])
  }
  private var transcript: some View {
    ScrollViewReader { proxy in
      transcriptWithNavigation(proxy)
        .onChange(of: store.outgoing?.id) { _, id in
          guard anchorNext, let id else { return }
          anchorNext = false
          anchorTop = nil
          anchorFilled = nil
          sentAnchor = id
          sentAnchorText = store.transcript?.messages.first { $0.id == id }?.text
          sentAnchorMessage = nil
          anchorScrollPending = true
          scrollToAnchor(proxy)
        }
        .onChange(of: openAnchorRoom) { _, room in
          if room == 0, anchorTop != nil, let message = anchoredMessage { anchorFilled = message }
        }
        .onChange(of: anchorRoom) { old, room in
          // The room below the sent message exists only after a layout pass, and grows again if the
          // keyboard dismisses; keep the sent message pinned to the top whenever room expands.
          if room > 0 && (anchorScrollPending || room - old > 1) {
            anchorScrollPending = true
            scrollToAnchor(proxy)
          }
        }
        .onChange(of: store.sending) { _, sending in if !sending && store.outgoing == nil { anchorNext = false } }
        .onChange(of: store.receipt) { _, receipt in
          if let receipt, receipt.requestId == sentAnchor, let id = receipt.messageId { sentAnchorMessage = id }
        }
        .overlay(alignment: .bottom) {
          if !following && !atEnd && attentionPosition == nil && store.conversation != nil { jumpButton(proxy).padding(.bottom, composerHeight) }
        }
        .animation(.easeOut(duration: 0.15), value: following)
        .refreshable {
          await store.refreshConversation()
          await store.reconcilePending()
        }
        .onChange(of: visibleMessage) { _, _ in saveReadPosition() }
        // A progress line arrives mid-task and is not something to catch up on, so it never counts as new.
        .onChange(of: store.conversation?.visibleMessages.last(where: { !$0.isProgressLine })?.id) { old, new in
          if let old, old != new, !following {
            let messages = (store.conversation?.visibleMessages ?? []).filter { !$0.isProgressLine }
            unseen += messages.firstIndex { $0.id == old }.map { messages.count - $0 - 1 } ?? 1
          }
        }
        // After Send, the new message is held near the top and its reply grows below it, instead of
        // the transcript pinning to the bottom. Following resumes once the reader reaches the end.
        .onChange(of: latestTrigger) { _, _ in openingCard = nil; attentionPosition = nil; unreadAnchor = nil; following = false; anchorNext = true }
        .onChange(of: findTarget) { _, id in
          if let id { openingCard = nil; attentionPosition = nil; following = false; scrollToMessage(id, anchor: .top, proxy: proxy) }
        }
        // VoiceOver reads each settled reply once, as the web's live region does.
        .onChange(of: store.replyAnnouncement) { _, reply in
          if visible, let reply, reply.botId == bot.id { AccessibilityNotification.Announcement("\(bot.name) replied: \(reply.text)").post() }
        }
        .onDisappear { saveReadPositionNow() }
    }
  }
  private func transcriptWithNavigation(_ proxy: ScrollViewProxy) -> some View {
    transcriptScroll(proxy)
      .onChange(of: store.conversation?.botId, initial: true) { _, id in
        guard let id, id != openedBot else { return }
        // Like the web, a chat always opens at its latest message, unless search opened it at one.
        openedBot = id
        unreadAnchor = TranscriptDividers.captureAnchor(
          messages: store.conversation?.messages ?? [],
          readPosition: store.conversation?.readPosition,
          readThroughAt: store.readHere.seenAt(id))
        following = true
        placed = false
        content = TranscriptMetrics()
        earlierEdgeVisible = false
        anchoringEarlier = false
        unseen = 0
        visibleMessage = nil
        openingCard = nil
        attentionPosition = nil
        earlierFailed = false
        sentAnchor = nil; anchorNext = false; anchorScrollPending = false; anchorTop = nil; anchorFilled = nil
        if store.focusedMessage?.botId == id { showFocus(proxy) }
        else if let request = store.conversation?.attention?.first, request.kind == "clarify" {
          following = false
          openingCard = "attention-" + request.id
          attentionPosition = openingCard
          placeOpeningCard(proxy)
        }
        else {
          // On iOS 18+, `.defaultScrollAnchor(.bottom, for: .initialOffset)` already lands at the
          // bottom on Frame 0 without a follow-up scroll jump; only iOS 17 needs an explicit scroll.
          if #unavailable(iOS 18) { scrollToLatest(proxy) }
        }
      }
      .onChange(of: store.focusedMessage, initial: true) { _, _ in showFocus(proxy) }
      .onChange(of: store.transcript?.messages.count) { _, _ in if store.focusedMessage != nil { showFocus(proxy) } }
      .onChange(of: store.attentionScrollRequest) { _, request in if request != nil { showAttention(proxy) } }
      .onChange(of: store.keyboardCommand) { _, command in
        if command?.kind == .jumpLatest, store.viewingBotId == bot.id { jumpToLatest(proxy) }
      }
      .onChange(of: pendingCardIDs) { _, ids in
        if let attentionPosition, !ids.contains(attentionPosition) {
          self.openingCard = nil
          self.attentionPosition = nil
          following = true
          scrollToLatest(proxy)
        }
      }
  }
  private func transcriptScroll(_ proxy: ScrollViewProxy) -> some View {
    sentAnchorRelay.box.onTop = { id, top in
      guard id == anchoredMessage, abs((anchorTop ?? -.infinity) - top) > 0.5 else { return }
      anchorTop = top
    }
    return ScrollView {
      // LazyVStack virtualizes off-screen turns so tapping a cached chat only builds and measures
      // the bottom turns visible on Frame 0 and never stalls scrolling after opening.
      transcriptRows(proxy).padding(EdgeInsets(top: 16, leading: 16, bottom: 6, trailing: 16)).coordinateSpace(name: OpeningCardMetrics.contentSpace)
        .frame(maxWidth: 752, alignment: .leading).frame(maxWidth: .infinity)
        .disclosureGroupStyle(TranscriptDisclosureStyle())
        .environment(\.transcriptConnected, store.connected)
        .environment(\.transcriptRecipient, bot.name)
        .environment(\.transcriptUserId, store.bootstrap?.user.id)
        .environment(\.transcriptSharedChat, bot.othersCanWrite)
        .environment(\.transcriptOwnRows, store.ownRows)
        .environment(\.transcriptHasSession, store.conversation?.sessionId != nil)
        .environment(\.selectMessageText, { selectingTextMessage = $0 })
        .environment(\.openReplyFile, { id in artifactSheet = ArtifactSheetPresentation(focus: id) })
        .environment(\.foundMessage, findTarget ?? highlighted)
        .environment(\.hideRoutineRuns, { run in
          store.setRunsShown(botId: bot.id, routineId: run.routineId, shown: false)
          runUndo.show(UndoToast(message: "Hid \(run.routineName) runs from this chat", change: .routineRuns(botId: bot.id, routineId: run.routineId)))
        })
        .environment(\.chatBubbles, chatPreferences.chatStyleChoice == .bubbles)
        .environment(\.ownBubbleFill, ownBubbleFill)
        .environment(\.sentAnchor, anchoredMessage)
        .environment(\.sentAnchorRelay, sentAnchorRelay)
        .environment(\.scrollTranscript, { id in
          openingCard = nil
          scrollToMessage(id, anchor: .center, animated: true, proxy: proxy)
        })
        .onGeometryChange(for: TranscriptMetrics.self) { geometry in
          let frame = geometry.frame(in: .named("transcript"))
          return TranscriptMetrics(top: frame.minY, height: frame.height)
        } action: { contentMoved(to: $0, proxy) }
    }
    // Separate the loading placeholder from the loaded transcript so an uncached chat gets a fresh
    // `.initialOffset` at the bottom the moment its first page arrives, without flashing the top.
    .id(store.conversation != nil)
    .transcriptInitialBottomAnchor()
    .scrollPosition(id: $visibleMessage, anchor: .top)
    .coordinateSpace(name: "transcript")
    .undoToast($runUndo, above: composerHeight) { change in Task { await store.undo(change) } }
    // Runs reread every minute, every 15 seconds while one runs, and when a saved message arrives.
    .task(id: "\(store.scope ?? ""):\(bot.id):\(runsEnabled):\(store.conversation?.messages.last { !$0.id.hasSuffix("-inflight") }?.id ?? "")") {
      guard runsEnabled else { return }
      routineRuns.reset(bot.id)
      while !Task.isCancelled {
        await routineRuns.load(store, botId: bot.id)
        try? await Task.sleep(for: routineRuns.running ? RoutineRunRules.runningPoll : RoutineRunRules.poll)
      }
    }
    .onGeometryChange(for: CGFloat.self) {
      // The whole frame, under the message box too: the transcript's end includes room for the box.
      $0.size.height
    } action: { nextHeight in
      let previousHeight = viewportHeight
      viewportHeight = nextHeight
      guard nextHeight > 0 && previousHeight != nextHeight else { return }
      if previousHeight == 0 {
        // Frame 0 already lands at the bottom via `.defaultScrollAnchor(.bottom, for: .initialOffset)`;
        // only recover if the initial layout missed the bottom while following.
        guard content.height > 0 else { return }
        let atLatest = content.top + content.height - nextHeight < 100
        if atLatest != atEnd { atEnd = atLatest }
        if atLatest && following && store.conversation != nil && !earlierEdgeVisible { placed = true }
        if following && !atLatest { scrollToLatest(proxy) }
        return
      }
      if following { scrollToLatest(proxy) }
      else if anchoredMessage != nil && anchorRoom > 0 { scrollToAnchor(proxy) }
      else if let held { Task { @MainActor in scrollToMessage(held, anchor: .top, proxy: proxy) } }
      else { placeOpeningCard(proxy) }
    }
    .modifier(OnDrag(action: {
      openingCard = nil
      attentionPosition = nil
      anchorScrollPending = false
      jumpingUntil = .distantPast
      if following { following = false }
      if held != nil { held = nil }
      if !placed && store.conversation != nil { placed = true }
    }, beganScrolling: {
      openingCard = nil; attentionPosition = nil
    }, interactingChanged: { userInteracting = $0 }))
    .scrollDismissesKeyboard(.interactively)
    // A short chat cannot be dragged, so a tap anywhere on the transcript puts the keyboard away
    // too. It runs beside the transcript's own buttons and links rather than instead of them.
    .simultaneousGesture(TapGesture().onEnded { openingCard = nil; if composerFocused { composerFocused = false } })
    .accessibilityIdentifier("conversationTranscript")
  }
  private func transcriptRows(_ proxy: ScrollViewProxy) -> some View {
    LazyVStack(alignment: .leading, spacing: 18) {
      if (store.conversation?.earlier ?? 0) > 0 { earlierButton(proxy) }
      // The transcript includes a message still on its way.
      if store.conversation != nil && (store.conversation?.earlier ?? 0) == 0 && store.transcript?.messages.isEmpty == false {
        Text("This is the start of your conversation with \(bot.name).").font(.caption).foregroundStyle(Palette.muted).frame(maxWidth: .infinity)
      }
      emptyState
      TranscriptTurns(turns: store.turns, advanced: advanced, delivery: store.outgoing,
        liveTurn: store.activity.active ? store.turns.last?.id : nil, runSlots: runSlots, botId: bot.id,
        replyFiles: store.replyFiles, revisions: store.draftRevisions, inspectedToolCall: inspectedToolCall, unreadAnchor: unreadAnchor)
      // The row says what the assistant is doing. A lost connection is the notice's news, not the assistant's.
      if store.activityRowShown { liveActivity(proxy) }
      // A request or confirmation this device just settled keeps its line a moment after Hermes stops listing it.
      let listedRequests = Set(
        (store.conversation?.attention ?? []).map(\.id)
          + (store.conversation?.confirmations ?? []).map { "confirm:\($0.id)" }
      )
      ForEach(SettledRequests.shared.lingering(botId: bot.id, listed: listedRequests)) { SettledReceiptRow(text: $0.text) }
      // Questions and secure requests come before approvals, as on the web.
      ForEach(store.conversation?.attention ?? []) { request in
        let target = "attention-" + request.id
        AttentionView(request: request, botId: bot.id, interacted: {
          openingCard = nil
          if atEnd { following = true }
        }, sendStarted: {
          openingCard = nil; attentionPosition = nil
          following = true
          scrollToLatest(proxy)
        }).id(target)
          .onGeometryChange(for: OpeningCardMetrics?.self) { OpeningCardMetrics($0) } action: { openingCardMoved($0, target, proxy) }
      }
      ForEach(store.conversation?.confirmations ?? []) { item in
        let target = "confirmation-" + item.id
        ActionConfirmationCardView(
          confirmation: item,
          disabled: !store.connected,
          onDone: { Task { await store.refreshConversation() } }
        )
        .padding(14)
        .background(Palette.raised(scheme), in: RoundedRectangle(cornerRadius: 16))
        .overlay(RoundedRectangle(cornerRadius: 16).strokeBorder(Palette.line))
        .id(target)
      }
    }
    .scrollTargetLayout()
    .coordinateSpace(name: SentAnchorTop.space)
    .onGeometryChange(for: CGFloat.self) { $0.size.height.rounded() } action: { next in
      if abs(contentEnd - next) > 0.5 { contentEnd = next }
    }
    // Keep SendAnchor room, composer clearance, and the "latest" target outside LazyVStack's
    // children (as padding + overlay) so they are never virtualized while LazyVStack stays the
    // ScrollView's direct target layout (preserving `.scrollPosition` across earlier-history prepends).
    .padding(.bottom, anchorRoom + composerHeight + 18)
    .overlay(alignment: .bottom) { Color.clear.frame(height: 1).allowsHitTesting(false).id("latest") }
  }
  private func earlierButton(_ proxy: ScrollViewProxy) -> some View {
    Button { loadEarlier(proxy) } label: {
      HStack(spacing: 7) {
        if store.loadingEarlier { ProgressView() }
        Text(store.loadingEarlier ? "Loading earlier messages…" : earlierFailed ? "Try loading earlier messages again" : "Show earlier messages")
      }
    }.buttonStyle(.bordered).disabled(store.loadingEarlier || !store.connected).frame(maxWidth: .infinity)
      .onGeometryChange(for: Bool.self) { geometry in geometry.frame(in: .named("transcript")).maxY >= -600 } action: {
        earlierEdgeVisible = $0
        if !$0 && atEnd && following && store.conversation != nil { placed = true }
      }
      .onDisappear { earlierEdgeVisible = false }
      .task(id: "\(store.conversation?.earlier ?? 0):\(earlierEdgeVisible):\(placed):\(following):\(anchoringEarlier)") {
        // A failed page waits for the button, as on the web, instead of retrying on every scroll.
        // Auto-paging runs only once the reader has scrolled away from the bottom (`!following`),
        // never while opening at the latest message or while anchoring the previous page.
        guard earlierEdgeVisible, placed, !following, !anchoringEarlier, !earlierFailed, store.connected, !store.loadingEarlier else { return }
        loadEarlier(proxy)
      }
  }
  @ViewBuilder private var emptyState: some View {
    if store.conversation == nil {
      if store.offlineSavedAt != nil {
        ContentUnavailableView("No saved messages", systemImage: "wifi.slash",
          description: Text(store.draftReady ? "Reconnect to load this assistant's conversation. You can keep writing a draft." : "Reconnect to load this assistant's conversation and saved draft."))
      } else if store.connectionShown {
        // Never read, so not known to be empty: the notice above the composer says why and retries.
        VStack(spacing: 14) {
          AvatarView(avatar: bot.avatar ?? AvatarConfig(), state: .disconnected, size: 112, name: bot.name, forceReducedMotion: true)
          Text("This conversation hasn't loaded yet").font(.title2.bold())
          Text("It will show here as soon as the connection is back.").foregroundStyle(.secondary)
        }.multilineTextAlignment(.center).frame(maxWidth: .infinity).padding(.vertical, 36)
          .accessibilityElement(children: .combine).accessibilityIdentifier("conversationNotLoaded")
      } else { ProgressView("Opening your conversation…").frame(maxWidth: .infinity).padding(40) }
    } else if store.transcript?.messages.isEmpty == true && [.idle, .done].contains(store.activity) {
      VStack(spacing: 14) {
        AvatarView(avatar: bot.avatar ?? AvatarConfig(), size: 112, name: bot.name, forceReducedMotion: true)
        Text("Start with \(bot.name)'s role").font(.title2.bold())
        Text(bot.description?.isEmpty == false ? bot.description! : "Tell \(bot.name) what you need help with.").foregroundStyle(.secondary)
        Button("Discuss \(bot.name)'s role") {
          store.editComposer { $0.text = RoleDiscussion.draft(appendingTo: $0.text, description: bot.description) }
          composerFocused = true
        }.buttonStyle(.bordered).disabled(!store.draftReady)
        if !store.supports(.chat) { Text(store.reason(.chat)).font(.footnote).foregroundStyle(.secondary) }
      }.multilineTextAlignment(.center).frame(maxWidth: .infinity).padding(.vertical, 36).id("welcome")
    }
  }
  private func jumpButton(_ proxy: ScrollViewProxy) -> some View {
    let label = unseen == 0 ? "Jump to latest" : "\(unseen) new \(unseen == 1 ? "message" : "messages")"
    return Button { jumpToLatest(proxy) } label: {
      Label(label, systemImage: "arrow.down").font(.subheadline).padding(.horizontal, 16).padding(.vertical, 10)
        .glassSurface(Capsule(), interactive: true)
    }.accessibilityLabel(unseen == 0 ? label : label + ", jump to latest")
      .accessibilityIdentifier("jumpToLatest").padding(12).transition(.opacity)
  }
  /// Content grew or the reader scrolled. Growth keeps a follower at the end; a scroll decides
  /// whether the reader is following, as the web's scroll handler does.
  private func contentMoved(to next: TranscriptMetrics, _ proxy: ScrollViewProxy) {
    let previous = content
    content = next
    guard viewportHeight > 0 else { return }
    let distance = next.top + next.height - viewportHeight
    let atLatest = distance < 100
    if atLatest != atEnd { atEnd = atLatest }
    // History pages in only once the opened chat is seen at its end, not while it is still at
    // the top waiting for the first scroll.
    if atLatest && following && store.conversation != nil && !earlierEdgeVisible { placed = true }
    if next.height != previous.height {
      // Only re-pin on real content growth after initial layout (`previous.height > 0`), or when
      // initial layout missed the bottom (`!atLatest`), so Frame 0 never flickers when already anchored.
      if previous.height > 0 {
        if following { scrollToLatest(proxy) }
        else if anchorScrollPending && anchoredMessage != nil && anchorRoom > 0 && !userInteracting {
          anchorScrollPending = false
          scrollToAnchor(proxy)
        }
        // A reloaded window can finish its layout after the scroll to the found message.
        else if let held { Task { @MainActor in scrollToMessage(held, anchor: .top, proxy: proxy) } }
        else { placeOpeningCard(proxy) }
      } else {
        if following && !atLatest { scrollToLatest(proxy) }
        else if let held { Task { @MainActor in scrollToMessage(held, anchor: .top, proxy: proxy) } }
        else { placeOpeningCard(proxy) }
      }
      return
    }
    // On iOS 18+, `OnDrag` stops following on the reader's own drag, so `LazyVStack` height/offset
    // jitter never turns off following on launch. iOS 17 has no scroll phase and falls back to position.
    if following {
      if #unavailable(iOS 18) {
        if !atLatest && Date() >= jumpingUntil { following = false }
      } else if !atLatest && !userInteracting && Date() >= jumpingUntil && !placed {
        scrollToLatest(proxy)
      }
    }
    else if distance < 24 && anchorRoom == 0 && openingCard == nil && !userInteracting && next.top < 0 { following = true }
    if atLatest { unseen = 0; jumpingUntil = .distantPast }
  }
  /// Scrolls to a message even when its enclosing `ConversationTurnView` has not yet been
  /// materialized by `LazyVStack`: first scrolls to the turn's top-level ID to realize it, then
  /// refines to the exact message ID inside that turn.
  private func scrollToMessage(_ id: String, anchor: UnitPoint, animated: Bool = false, proxy: ScrollViewProxy) {
    visibleMessage = nil
    let turnId = store.turns.first { $0.messages.contains { $0.id == id } }?.id
    let jump = {
      if let turnId, turnId != id { proxy.scrollTo(turnId, anchor: anchor) }
      proxy.scrollTo(id, anchor: anchor)
    }
    if animated && !reduceMotion { withAnimation(.easeOut(duration: 0.3)) { jump() } } else { jump() }
    if let turnId, turnId != id {
      Task { @MainActor in
        await Task.yield()
        if animated && !reduceMotion { withAnimation(.easeOut(duration: 0.3)) { proxy.scrollTo(id, anchor: anchor) } }
        else { proxy.scrollTo(id, anchor: anchor) }
      }
    }
  }
  /// Puts the sent message at the top of the transcript.
  private func scrollToAnchor(_ proxy: ScrollViewProxy) {
    guard let id = anchoredMessage else { return }
    visibleMessage = nil
    Task { @MainActor in
      if reduceMotion { proxy.scrollTo(id, anchor: .top) } else { withAnimation(.easeOut(duration: 0.3)) { proxy.scrollTo(id, anchor: .top) } }
    }
  }
  /// Scrolls to the message search or find opened the chat at, once it is loaded, and highlights it.
  private func showFocus(_ proxy: ScrollViewProxy) {
    guard let focus = store.focusedMessage, focus.botId == bot.id,
      store.transcript?.messages.contains(where: { $0.id == focus.messageId }) == true
    else { return }
    openingCard = nil
    attentionPosition = nil
    store.focusedMessage = nil
    following = false
    // Earlier history waits for the reader's own scroll (or Show earlier messages), so a page added
    // above does not move the message away, and the reading position is not saved back here.
    placed = false
    sentAnchor = nil
    highlight(focus.messageId)
    // At the top, as the transcript's scroll position holds its top row: a centered message drifted
    // out of a short, keyboard-sized view when a later layout pass restored that position.
    Task { @MainActor in scrollToMessage(focus.messageId, anchor: .top, proxy: proxy) }
  }
  /// Outlines a message for a moment. Meanwhile a page of history added above keeps it in view.
  private func highlight(_ id: String) {
    highlighted = id
    held = id
    Task { @MainActor in
      try? await Task.sleep(for: .seconds(2.5))
      if held == id { held = nil }
      guard highlighted == id else { return }
      if reduceMotion { highlighted = nil } else { withAnimation(.easeOut(duration: 0.4)) { highlighted = nil } }
    }
  }
  /// Brings the first card waiting on the person into view, as the composer's status dock asks.
  private func showAttention(_ proxy: ScrollViewProxy) {
    openingCard = nil
    attentionPosition = nil
    store.attentionScrollRequest = nil
    let target = store.conversation?.attention?.first.map { "attention-" + $0.id }
      ?? store.conversation?.confirmations?.first.map { "confirmation-" + $0.id }
    guard let target else { return }
    following = false
    Task { @MainActor in
      if reduceMotion { proxy.scrollTo(target, anchor: .top) } else { withAnimation(.easeOut(duration: 0.3)) { proxy.scrollTo(target, anchor: .top) } }
    }
  }
  private func openingCardMoved(_ metrics: OpeningCardMetrics?, _ target: String, _ proxy: ScrollViewProxy) {
    guard openingCard == target, let metrics else { return }
    // All values come from one layout pass. Only landing at the top or the true end
    // completes placement; a card fitting a stale viewport can cancel the scroll too early.
    if abs(metrics.top) <= 1 || metrics.contentEnd <= metrics.viewport + 1 {
      openingCard = nil
      following = metrics.contentEnd - metrics.viewport < 100
    } else { placeOpeningCard(proxy) }
  }
  private func placeOpeningCard(_ proxy: ScrollViewProxy) {
    guard let target = openingCard else { return }
    Task { @MainActor in
      guard openingCard == target else { return }
      proxy.scrollTo(target, anchor: .top)
    }
  }
  /// Waits for the layout pass that changed the content, then shows its end — never interrupting
  /// an active user touch/drag on the scroll view.
  private func scrollToLatest(_ proxy: ScrollViewProxy) {
    guard !userInteracting else { return }
    Task { @MainActor in
      guard following, !userInteracting else { return }
      visibleMessage = nil
      proxy.scrollTo("latest", anchor: .bottom)
    }
  }
  private func jumpToLatest(_ proxy: ScrollViewProxy) {
    openingCard = nil
    attentionPosition = nil
    // Clear `.scrollPosition(id:)` before programmatic scrolling so SwiftUI does not re-pin
    // the ScrollView back to the old top turn on the state update that hides the jump pill.
    visibleMessage = nil
    following = anchorRoom == 0
    unseen = 0
    // Keep `following` active while LazyVStack settles across multi-page jumps.
    jumpingUntil = Date().addingTimeInterval(1.5)
    // A short trip glides; a long one jumps rather than scrolling through pages of history.
    let distance = content.top + content.height - viewportHeight
    if distance < viewportHeight * 3 && !reduceMotion {
      withAnimation(.easeOut(duration: 0.3)) { proxy.scrollTo("latest", anchor: .bottom) }
    } else {
      // First jump directly to the last turn so LazyVStack materializes it in one hop, then settle
      // onto "latest" below it on the next frame so it clears the floating composer.
      let lastTurn = store.turns.last?.id
      if let lastTurn {
        proxy.scrollTo(lastTurn, anchor: .bottom)
      } else {
        proxy.scrollTo("latest", anchor: .bottom)
      }
      Task { @MainActor in
        for step in 0..<6 {
          try? await Task.sleep(for: .milliseconds(32))
          guard following, !userInteracting else { return }
          visibleMessage = nil
          if step == 0, let lastTurn {
            proxy.scrollTo(lastTurn, anchor: .bottom)
          } else {
            proxy.scrollTo("latest", anchor: .bottom)
            if content.top + content.height - viewportHeight <= 4 { break }
          }
        }
      }
    }
    saveReadPosition()
  }
  /// The web's reading position: the latest message while following, otherwise the top one in view.
  private var readPosition: String? {
    let messages = store.conversation?.messages ?? []
    if following { return messages.last?.id }
    return visibleMessage.flatMap { id in messages.contains { $0.id == id } ? id : nil }
  }
  private var readPlace: ReadPlace? {
    guard let id = readPosition else { return nil }
    return store.readPlace(id, in: bot.id)
  }
  /// As the chat leaves the screen: its place now while it is still the open chat, or the last one kept from then.
  private func saveReadPositionNow() {
    readSaveTask?.cancel()
    guard let place = readPlace ?? lastReadPlace else { return }
    store.markRead(place)
  }
  private func saveReadPosition() {
    readSaveTask?.cancel()
    guard visible, placed, let place = readPlace else { return }
    lastReadPlace = place
    readSaveTask = store.markReadSoon(place)
  }
  /// The tool the working avatar can hold, as the web picks it: the latest running call while connected.
  /// Beside it, the running turn's tool-step tape, the current tool's receipt and, in Advanced
  /// presentation, the latest line of reasoning. A failed turn offers Retry here.
  private func liveActivity(_ proxy: ScrollViewProxy) -> some View {
    let live = LiveWork(turn: store.turns.last, toolCalls: store.conversation?.toolCalls)
    let working = [.thinking, .working].contains(store.activity)
    let recovering = store.activity == .failed || store.activity == .interrupted
    let turnCalls = working && store.activity != .disconnected ? (store.conversation?.toolCalls ?? []) : []
    return HStack(alignment: recovering ? .top : .center, spacing: 12) {
      AvatarView(avatar: bot.avatar ?? AvatarConfig(), state: store.activity == .blocked ? .idle : store.activity, size: 52, name: bot.name, botId: bot.id,
        prop: store.activity != .disconnected ? AvatarProp.from(toolCalls: store.conversation?.toolCalls) : nil)
      VStack(alignment: .leading, spacing: 4) {
        if recovering {
          Text(store.activity == .failed ? "\(bot.name) couldn't finish." : "\(bot.name)'s task was interrupted.")
            .font(.body.weight(.semibold)).accessibilityIdentifier("recoveryTitle")
          if let detail = store.conversation?.activity.detail?.trimmingCharacters(in: .whitespacesAndNewlines), !detail.isEmpty {
            Text(detail).font(.subheadline).foregroundStyle(Palette.muted).padding(.top, 4).accessibilityIdentifier("recoveryDetail")
          }
          if store.activity == .interrupted {
            Text("Review the last actions above before continuing.").font(.subheadline).foregroundStyle(Palette.muted).padding(.top, 4)
          }
        } else {
          ShimmerText(
            text: ActivitySentence.text(name: bot.name, state: store.activity, detail: store.conversation?.activity.detail),
            moving: [.thinking, .working, .waiting].contains(store.activity))
        }
        if working && !turnCalls.isEmpty {
          WorkTapeView(calls: turnCalls) { callId in
            inspectToolCall(callId, proxy: proxy)
          }
        }
        if working, let receipt = live.receipt {
          HStack(spacing: 8) {
            Text(receipt).font(.caption).foregroundStyle(Palette.muted).lineLimit(1).accessibilityIdentifier("liveReceipt")
            if ComputerHandoff.usesComputer(store.conversation?.toolCalls?.last { $0.status == "running" }?.name) {
              Button { store.openComputer = ComputerOpening(take: false) } label: {
                Label("Watch", systemImage: "desktopcomputer").font(.caption.weight(.semibold)).padding(.horizontal, 6).frame(minHeight: 44)
                  .contentShape(Rectangle())
              }.buttonStyle(.borderless)
                .accessibilityLabel("Watch \(bot.name) on the computer").accessibilityIdentifier("liveWatch")
            }
          }
        }
        if working && advanced, let line = live.reasoning {
          Text(line).font(.caption).italic().foregroundStyle(Palette.muted).lineLimit(2).accessibilityIdentifier("liveReasoning")
        }
        if let offer = store.retryOffer { retryControls(offer) }
        if let refusal = store.retryRefusal { refusedRetry(refusal) }
      }
      Spacer(minLength: 0)
    }.padding(.vertical, 8).accessibilityElement(children: .contain).accessibilityIdentifier("liveActivity")
  }
  /// Expands the latest turn's work disclosure (and matching tool call if present) and scrolls it into view.
  private func inspectToolCall(_ callId: String, proxy: ScrollViewProxy) {
    let targetTurn = store.turns.last(where: { !$0.intermediateGroups.isEmpty || (advanced && !$0.reasoning.isEmpty) }) ?? store.turns.last
    guard let turn = targetTurn else { return }
    let hasCallInTurn = turn.intermediateGroups.contains { group in
      group.messages.contains { $0.toolCall?.id == callId }
    }
    inspectedToolCall = InspectedToolCall(turnId: turn.id, callId: callId)
    let targetId = hasCallInTurn ? "tool-call-\(callId)" : "turn-work-\(turn.id)"
    following = false
    Task { @MainActor in
      proxy.scrollTo(turn.id, anchor: .center)
      await Task.yield()
      if reduceMotion {
        proxy.scrollTo(targetId, anchor: .center)
      } else {
        withAnimation(.easeOut(duration: 0.3)) {
          proxy.scrollTo(targetId, anchor: .center)
        }
      }
    }
  }
  /// A retry Hermes refused, which stays refused: the reason, and the message back in the composer.
  @ViewBuilder private func refusedRetry(_ refusal: AppStore.RetryRefusal) -> some View {
    Text(refusal.text).font(.subheadline).foregroundStyle(Palette.muted).padding(.top, 4).accessibilityIdentifier("retryRefused")
    Button("Put my message in the message box") {
      guard let left = store.putRetriedMessageInDraft(refusal.message) else {
        AccessibilityNotification.Announcement("Your message is still sending. Try again once it has gone.").post()
        return
      }
      composerFocused = true
      AccessibilityNotification.Announcement(left > 0
        ? "Your message is in the message box, without \(left) of its files: a message can carry only \(UploadRules.maxAttachments)."
        : "Your message is in the message box.").post()
    }.buttonStyle(.accentProminent).controlSize(.large).font(.subheadline).padding(.top, 8)
      .disabled(store.sendingDraft || !store.draftReady)
      .accessibilityIdentifier("retryPutBack")
  }
  /// Retry for a failed turn, and while its outcome is unknown, what is being done about it.
  @ViewBuilder private func retryControls(_ offer: AppStore.RetryOffer) -> some View {
    if offer.checking {
      Text(offer.resendable ? "Checking whether the retry arrived… Retry sends the same request again, so it can't run twice." : RetryTurn.unconfirmedNotice)
        .font(.subheadline).foregroundStyle(Palette.muted).padding(.top, 4).accessibilityIdentifier("retryChecking")
    } else {
      Text("Retry sends your last message again. Your draft stays as it is.")
        .font(.subheadline).foregroundStyle(Palette.muted).padding(.top, 4)
    }
    Button { Task { await store.retry() } } label: {
      HStack(spacing: 6) {
        if offer.busy { ProgressView().controlSize(.small) } else { Image(systemName: "arrow.clockwise").accessibilityHidden(true) }
        Text(offer.busy ? "Retrying…" : "Retry")
      }
    }.buttonStyle(.accentProminent).controlSize(.large).font(.subheadline).padding(.top, 8)
      .disabled(!offer.enabled || !store.connected || !store.supports(.chat))
      .accessibilityHint(offer.checking ? "Sends the same request again, so it can't run twice. Your draft stays as it is."
        : "Sends your last message again. Your draft stays as it is.")
      .accessibilityIdentifier("retryTurn")
  }
  /// The watch-only desktop view docked above the composer while the turn's tools use the computer.
  /// Dismissing collapses it to a compact restore pill for the remainder of the turn.
  @ViewBuilder private var computerPeek: some View {
    let turn = store.turns.last?.id
    let tools = store.conversation?.toolCalls?.map(\.name) ?? []
    if ComputerPeekRules.shows(selected: true, computerOpen: store.openComputer != nil, active: store.activity.active,
      toolNames: tools, turn: turn, dismissedTurn: peekDismissedTurn) {
      ComputerPeekView(name: bot.name, open: { store.openComputer = ComputerOpening(take: false) }, dismiss: { peekDismissedTurn = turn })
    } else if ComputerPeekRules.available(selected: true, computerOpen: store.openComputer != nil, active: store.activity.active, toolNames: tools) {
      ComputerPeekRestorePill(label: "Show live desktop", systemImage: "desktopcomputer", identifier: "computerPeekRestore") {
        peekDismissedTurn = nil
      }
    }
  }
  private var composer: some View {
    ComposerView(bot: bot, focused: $composerFocused) { latestTrigger += 1 }
  }
  private var advanced: Bool { store.bootstrap?.preferences.presentation == "advanced" }
  private var chatPreferences: Preferences { store.bootstrap?.preferences ?? Preferences() }
  /// The person's messages take the assistant's drawn color when they chose Solid; a portrait keeps the tint.
  private var ownBubbleFill: Color? {
    guard chatPreferences.ownBubbleChoice == .solid, let tint = SolidBubble.tint(bot.avatar), let fill = SolidBubble.fill(tint) else { return nil }
    return Color(hex: fill)
  }
  private func loadEarlier(_ proxy: ScrollViewProxy) {
    let first = store.conversation?.messages.first?.id
    // Hold the reader's current turn (never a day divider that shifts onto the new page) in view
    // after prepending earlier history into `LazyVStack`, and block chained auto-loads until the
    // scroll position has settled off the top edge.
    let anchor = visibleMessage.flatMap { id in store.turns.contains { $0.id == id } ? id : nil } ?? store.turns.first?.id
    anchoringEarlier = true
    Task { @MainActor in
      defer { anchoringEarlier = false }
      await store.loadEarlier()
      let loaded = store.conversation?.messages.first?.id != first
      // The store reports a failed page as an error and leaves the window as it was.
      earlierFailed = (store.conversation?.earlier ?? 0) > 0 && !loaded
      guard loaded, !following else { return }
      // A message just opened from find or search stays in view as history pages in above it.
      // Otherwise restore the turn that was at the top before the page arrived so `LazyVStack`
      // does not jump past the newly prepended turns.
      if let held {
        scrollToMessage(held, anchor: .top, proxy: proxy)
      } else if let anchor {
        for _ in 0..<2 {
          await Task.yield()
          guard !following else { return }
          proxy.scrollTo(anchor, anchor: .top)
        }
      }
      try? await Task.sleep(for: .milliseconds(150))
    }
  }
}
/// A conversation row. Tool calls and reasoning render in the turn's groups, not here.
struct MessageView: View {
  var message: Message
  var continued = false
  /// False for a reply part that another part of the same reply follows, which has no time of its own.
  var endsRun = true
  /// The time shown under the message. Nil takes the message's own.
  var when: String? = nil
  /// Set while the person's sent message is on its way: faint while sending, with its progress
  /// in place of the time.
  var delivery: SentEcho.Status? = nil
  /// The files this reply's turn produced, shown as chips under it.
  var replyFiles: [Artifact]? = nil
  @Environment(\.transcriptRecipient) private var recipient
  @Environment(\.transcriptUserId) private var userId
  @Environment(\.transcriptSharedChat) private var sharedChat
  @Environment(\.transcriptOwnRows) private var ownRows
  @Environment(\.foundMessage) private var foundMessage
  @Environment(\.sentAnchor) private var sentAnchor
  @Environment(\.chatBubbles) private var chatBubbles
  @Environment(\.ownBubbleFill) private var ownBubbleFill
  /// Only words a person sent sit in the person's bubble. A scheduled delivery reads flat at the full
  /// width, labeled at the leading edge, as on the web.
  private var bubble: Bool { message.role == "user" && !message.isAgentExchange && !scheduled }
  /// The solid fill, which applies only to the signed-in person's own words, never another member's.
  private var solidFill: Color? { bubble && own && label.isEmpty ? ownBubbleFill : nil }
  private var scheduled: Bool { message.presentationOrigin?.kind == "scheduled" && !message.isInternalActivity }
  /// The person's own words, which sit on the right with their time beneath.
  private var own: Bool { message.role == "user" && !scheduled && !message.isInternalActivity }
  /// An assistant answer in the bubbles style. Progress lines, activity and agent exchanges stay flat.
  private var replyBubbles: Bool {
    chatBubbles && message.role == "assistant" && !message.isProgressLine && !message.isAgentExchange
      && !message.isInternalActivity && !message.isToolActivity
  }
  var body: some View {
    VStack(alignment: .leading, spacing: 4) {
      if bubble {
        // A person's bubble sits at the trailing edge, with any name above it on that side.
        if !continued && !label.isEmpty {
          Text(label).font(.caption.weight(.semibold)).foregroundStyle(Palette.messageMetadata)
            .frame(maxWidth: .infinity, alignment: .trailing)
        }
        PersonBubble(solid: solidFill, found: foundMessage == message.id) {
          VStack(alignment: .leading, spacing: 10) { content }.padding(.vertical, 10).padding(.horizontal, 14)
        }
      } else {
        VStack(alignment: .leading, spacing: 10) {
          if !continued && !message.isAgentExchange && !label.isEmpty {
            Text(label).font(.caption.weight(.semibold)).foregroundStyle(Palette.messageMetadata)
          }
          content
        }
          .overlay { if foundMessage == message.id { RoundedRectangle(cornerRadius: 14).stroke(Palette.accent, lineWidth: 2) } }
      }
      if own && message.steered == true {
        Text("Added to the current task").font(.caption).foregroundStyle(Palette.messageMetadata)
          .frame(maxWidth: .infinity, alignment: .trailing).accessibilityIdentifier("steeredLabel")
      }
      if showsMeta && !message.isProgressLine {
        MessageMetaRow(message: message, own: own, when: endsRun ? when ?? message.createdAt : nil, delivery: delivery,
          actions: (message.role == "assistant" && !message.isInternalActivity || own) && !message.id.hasSuffix("-inflight")
            && !message.text.isEmpty)
      }
    }
      .modifier(SendingMessage(delivery: delivery, solid: solidFill != nil))
      .background {
        if sentAnchor == message.id { SentAnchorTracker(id: message.id) }
      }
      .modifier(ReplyActions(message: message))
      .modifier(DraggableReplyText(message: message))
      .accessibilityElement(children: .contain)
      // Names the row, so a UI test can tell a streamed reply from its saved copy.
      .accessibilityIdentifier("message-" + message.id)
  }
  @ViewBuilder private var content: some View {
    if message.isAgentExchange {
      AgentExchangeView(message: message, recipient: recipient)
    } else if !message.isToolActivity {
      ReplyContentView(message: message, bubbles: replyBubbles ? endsRun : nil).modifier(ProgressLineStyle(on: message.isProgressLine))
    }
    ForEach(message.files ?? []) { FileAttachmentView(file: $0) }
    if let replyFiles, !message.id.hasSuffix("-inflight") { ReplyFilesView(artifacts: replyFiles) }
  }
  /// Replies and a person's own messages carry a time line. Streaming replies do not until they settle.
  private var showsMeta: Bool {
    !message.isAgentExchange && !message.isInternalActivity && !message.isToolActivity && message.role != "tool"
      && !message.id.hasSuffix("-inflight") && (message.role == "assistant" || message.role == "user")
  }
  /// A name goes above a message only where it tells the reader something: a scheduled prompt, or
  /// another member of the household. The person's own words and the assistant's replies need none.
  /// A person's message with no sender, such as one a native Hermes client wrote, is theirs in a private
  /// chat, where they are the only member. In a shared one it could be anyone's, so it is labeled rather
  /// than passed off as theirs, unless it is a send of this person's own that Hermes saved without saying
  /// so, as it does a steer or a queued send (see `SentEcho.ownRows`).
  private var label: String { Self.label(for: message, userId: userId, sharedChat: sharedChat, ownRows: ownRows) }
  static func label(for message: Message, userId: String?, sharedChat: Bool, ownRows: Set<String>) -> String {
    if message.presentationOrigin?.kind == "scheduled" && !message.isInternalActivity { return "Scheduled" }
    if message.isInternalActivity { return message.presentationOrigin?.title ?? message.activityGroup }
    switch message.role {
    case "assistant": return ""
    case "user":
      guard let sender = message.sender else { return sharedChat && !ownRows.contains(message.id) ? SentEcho.unknownSender : "" }
      return sender.id == userId ? "" : sender.name
    case "tool": return message.toolName ?? "Tool"
    default: return message.role.capitalized
    }
  }
}
/// Allows dragging settled assistant replies out of WildBots into other iPad apps.
private struct DraggableReplyText: ViewModifier {
  var message: Message
  private var draggable: Bool {
    message.role == "assistant" && !message.isProgressLine && !message.isInternalActivity
      && !message.isToolActivity && !message.id.hasSuffix("-inflight")
      && !message.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }
  func body(content: Content) -> some View {
    if draggable {
      content.draggable(message.text) {
        Text(String(message.text.prefix(120)))
          .font(.footnote)
          .lineLimit(3)
          .padding(10)
          .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 10))
      }
    } else {
      content
    }
  }
}

/// A progress line reads as the assistant talking, in a quieter voice than its answer, as on the web.
private struct ProgressLineStyle: ViewModifier {
  var on: Bool
  func body(content: Content) -> some View {
    if on { content.font(.callout).foregroundStyle(Palette.muted) } else { content }
  }
}
/// A sent message rises into the transcript at once, faint until Hermes accepts it, as on the web.
private struct SendingMessage: ViewModifier {
  var delivery: SentEcho.Status?
  var solid: Bool
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  /// False only for the first frame of a message that appears on its way.
  @State private var risen: Bool
  init(delivery: SentEcho.Status?, solid: Bool) {
    self.delivery = delivery; self.solid = solid
    _risen = State(initialValue: delivery == nil)
  }
  func body(content: Content) -> some View {
    let rising = delivery != nil && !risen && !reduceMotion
    content
      .opacity(rising ? 0 : delivery == .sending ? PersonBubbles.sendingOpacity(solid: solid) : 1)
      .scaleEffect(rising ? 0.96 : 1, anchor: .bottomTrailing)
      .offset(y: rising ? 14 : 0)
      .animation(.easeInOut(duration: 0.24), value: delivery)
      .onAppear {
        guard !risen else { return }
        if reduceMotion { risen = true } else { withAnimation(.spring(duration: 0.38, bounce: 0.3)) { risen = true } }
      }
  }
}
/// A message between assistants, as the web's AgentExchange shows it.
struct AgentExchangeView: View {
  var message: Message
  var recipient: String
  var botId: String? = nil
  @Environment(AppStore.self) private var store
  var body: some View {
    let handoff = AgentHandoff(message: message)
    // A handoff to or from one of this person's assistants opens its chat; anyone else's is never named.
    let route = handoff.route(bots: store.bootstrap?.bots ?? [], currentBotId: botId ?? store.selectedBotId ?? "", recipient: recipient)
    let partner = route.partner
    VStack(alignment: .leading, spacing: 8) {
      AgentExchangeRouteView(route: route)
      Text("Bot message").font(.caption).foregroundStyle(Palette.muted)
      if let incoming = handoff.incoming {
        Text(incoming.body).textSelection(.enabled)
      } else if message.toolCall == nil {
        Text(message.text).textSelection(.enabled)
      } else {
        if !handoff.body.isEmpty { Text(handoff.body).textSelection(.enabled) }
        DisclosureGroup(handoff.summary) {
          VStack(alignment: .leading, spacing: 8) {
            Text(handoff.response).font(.caption.monospaced()).textSelection(.enabled)
          }.frame(maxWidth: .infinity, alignment: .leading).padding(.top, 4)
        }.font(.subheadline)
      }
      if let partner {
        Button("Open \(partner.name)'s chat") { Task { await store.select(partner.id) } }
          .font(.subheadline.weight(.semibold)).buttonStyle(.bordered).tint(Palette.accent)
          .accessibilityIdentifier("openExchangeChat.\(partner.id)")
      }
      if let time = message.createdAt { Text(When.format(time)).font(.caption).foregroundStyle(Palette.muted) }
    }.padding(.horizontal, 16).padding(.vertical, 12).frame(maxWidth: .infinity, alignment: .leading)
      .overlay(alignment: .leading) { Rectangle().fill(Palette.line).frame(width: 2) }
  }
}
struct AgentExchangeRoute {
  var sender: String
  var receiver: String
  var senderBot: Bot?
  var receiverBot: Bot?
  var partner: Bot?
  var id: String { "\(senderBot?.id ?? sender)\n\(receiverBot?.id ?? receiver)" }
}
struct AgentExchangeRouteView: View {
  var route: AgentExchangeRoute
  var body: some View {
    ViewThatFits(in: .horizontal) {
      HStack(spacing: 6) {
        participant(route.sender, route.senderBot)
        Image(systemName: "arrow.right").foregroundStyle(Palette.muted).accessibilityHidden(true)
        participant(route.receiver, route.receiverBot)
      }
      VStack(alignment: .leading, spacing: 6) {
        participant(route.sender, route.senderBot)
        HStack(spacing: 6) { Image(systemName: "arrow.right").foregroundStyle(Palette.muted).accessibilityHidden(true); participant(route.receiver, route.receiverBot) }
      }
    }.font(.caption).accessibilityElement(children: .ignore).accessibilityLabel("\(route.sender) to \(route.receiver)")
  }
  private func participant(_ name: String, _ bot: Bot?) -> some View {
    HStack(spacing: 6) {
      if let bot { AvatarView(avatar: bot.avatar ?? AvatarConfig(), size: 28, name: name, botId: bot.id, forceReducedMotion: true).accessibilityHidden(true) }
      else { Image(systemName: "person.crop.circle.badge.questionmark").frame(width: 28, height: 28).foregroundStyle(Palette.muted).accessibilityHidden(true) }
      Text(name).bold().fixedSize(horizontal: false, vertical: true)
    }
  }
}
/// A consecutive run stays closed until requested, including while live messages append.
struct AgentExchangeGroupView<Content: View>: View {
  var messages: [Message]
  var recipient: String
  var botId: String? = nil
  @ViewBuilder var content: () -> Content
  @State private var expanded = false
  @Environment(AppStore.self) private var store
  @Environment(\.foundMessage) private var foundMessage
  var body: some View {
    if messages.count < 2 { content() }
    else {
      DisclosureGroup(isExpanded: $expanded) { content() } label: {
        VStack(alignment: .leading, spacing: 8) {
          ForEach(routes, id: \.id) { AgentExchangeRouteView(route: $0) }
          HStack {
            Text("\(messages.count) bot messages").foregroundStyle(Palette.muted)
            if failed > 0 { Text("\(failed) failed").foregroundStyle(.red) }
            if messages.contains(where: { $0.toolCall?.status == "running" }) { Text("Sending…").foregroundStyle(Palette.muted) }
          }.font(.caption)
        }
      }.disclosureIdentifier("botMessages")
        .onChange(of: foundMessage, initial: true) { _, value in
          if messages.contains(where: { $0.id == value }) { expanded = true }
        }
    }
  }
  private var failed: Int { messages.filter { $0.toolCall?.status == "failed" }.count }
  private var routes: [AgentExchangeRoute] {
    var seen = Set<String>()
    return messages.map { AgentHandoff(message: $0).route(bots: store.bootstrap?.bots ?? [], currentBotId: botId ?? store.selectedBotId ?? "", recipient: recipient) }
      .filter { seen.insert($0.id).inserted }
  }
}
/// A tool call's detail, as the web's ToolCallDetail: identifiers and times, then the call's
/// arguments, result and error as preformatted text.
struct ToolActivityView: View {
  var message: Message
  var inspectedCall: InspectedToolCall? = nil
  @State private var expanded = false
  @Environment(\.transcriptConnected) private var connected
  var body: some View {
    DisclosureGroup(isExpanded: $expanded) {
      VStack(alignment: .leading, spacing: 8) {
        if let call = message.toolCall { times(call) }
        if let arguments = message.toolCall?.arguments { section("Arguments", arguments) }
        if let result { section("Result", result) }
        if let error = message.toolCall?.error, !error.isEmpty { section("Error", error, danger: true) }
        if let waiting = Self.waiting(message.toolCall, result: result, connected: connected) {
          Text(waiting).font(.footnote).foregroundStyle(.secondary)
        }
      }.frame(maxWidth: .infinity, alignment: .leading).padding(.vertical, 4)
    } label: {
      HStack {
        Label(message.displayToolName, systemImage: "wrench.and.screwdriver").font(.caption.bold())
        Spacer()
        if let call = message.toolCall {
          Text(Self.status(call.status, connected: connected)).font(.caption)
            .foregroundStyle(call.status == "failed" ? Palette.danger : .secondary)
        }
      }
    }
    .id(message.toolCall.map { "tool-call-\($0.id)" } ?? "tool-message-\(message.id)")
    .onChange(of: inspectedCall, initial: true) { _, target in
      if let id = message.toolCall?.id, target?.callId == id { expanded = true }
    }
  }
  /// The call's own result, or the text of a tool row that carries it.
  private var result: String? {
    message.toolCall?.result ?? (message.toolResult.isEmpty ? nil : message.toolResult)
  }
  @ViewBuilder private func times(_ call: ToolCall) -> some View {
    LabeledContent("Call") { Text(call.id).font(.caption.monospaced()) }.font(.caption).textSelection(.enabled)
    if let date = call.startedAt, !When.format(date).isEmpty { LabeledContent("Started") { WhenText(value: date) }.font(.caption) }
    if let date = call.completedAt, !When.format(date).isEmpty { LabeledContent("Finished") { WhenText(value: date) }.font(.caption) }
  }
  private func section(_ title: String, _ text: String, danger: Bool = false) -> some View {
    VStack(alignment: .leading, spacing: 4) {
      Text(title).font(.caption.bold()).accessibilityAddTraits(.isHeader)
      ToolOutputView(text: text, label: "\(title) for \(message.displayToolName)").font(.caption)
    }.foregroundStyle(danger ? Palette.danger : Color.primary)
  }
  static func status(_ status: String, connected: Bool) -> String {
    status == "running" ? connected ? "Running" : "Last seen running" : status == "failed" ? "Failed" : "Completed"
  }
  /// What a running call with no result yet is waiting for.
  static func waiting(_ call: ToolCall?, result: String?, connected: Bool) -> String? {
    guard call?.status == "running", result == nil else { return nil }
    return connected ? "Waiting for the result from the server." : "The current tool status will be checked when the server reconnects."
  }
}
/// Short results keep their natural height; long results scroll inside the receipt.
struct ToolOutputView: View {
  var text: String
  var label: String = "Tool output"
  @Environment(\.font) private var font
  @State private var contentHeight: CGFloat = 1
  var body: some View {
    ScrollView(.vertical) {
      Text(text).font((font ?? .body).monospaced()).textSelection(.enabled)
        .frame(maxWidth: .infinity, alignment: .leading)
        .fixedSize(horizontal: false, vertical: true)
        .background(GeometryReader { geometry in
          Color.clear.preference(key: ToolOutputHeight.self, value: geometry.size.height)
        })
    }
    .frame(height: min(contentHeight, 280))
    .scrollDisabled(contentHeight <= 280)
    .scrollBounceBehavior(.basedOnSize)
    .accessibilityElement(children: .contain)
    .accessibilityLabel(label)
    .onPreferenceChange(ToolOutputHeight.self) { contentHeight = $0 }
  }
}
private struct ToolOutputHeight: PreferenceKey {
  static let defaultValue: CGFloat = 0
  static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) { value = max(value, nextValue()) }
}
struct AttentionView: View {
  var request: Attention
  var botId: String
  var interacted: () -> Void = {}
  var sendStarted: () -> Void = {}
  @Environment(AppStore.self) private var store
  @Environment(\.colorScheme) private var scheme
  @Environment(\.scrollTranscript) private var scrollTranscript
  @State private var answers: QuestionAnswers
  init(request: Attention, botId: String, interacted: @escaping () -> Void = {}, sendStarted: @escaping () -> Void = {}) {
    self.request = request; self.botId = botId; self.interacted = interacted; self.sendStarted = sendStarted
    _answers = State(initialValue: QuestionAnswers(recommending: request.questions ?? []))
  }
  @State private var busy = false
  @State private var settled = false
  @FocusState private var focusedQuestion: String?
  private var secure: Bool { request.kind == "secure" && request.secure?.supported == true }
  private var handoff: ComputerHandoff? { request.kind == "computer" ? request.computer : nil }
  private var questions: [Question] { request.questions ?? [] }
  var body: some View {
    // A request this device settled folds to one line until the server stops listing it.
    if let settled = SettledRequests.shared.item(botId: botId, requestId: request.id), settled.collapsed {
      SettledReceiptRow(text: settled.text)
    } else { card }
  }
  private var card: some View {
    VStack(alignment: .leading, spacing: 12) {
      Text(request.kind == "clarify" ? "A question for you" : secure ? "Secure input for WildBots" : handoff != nil ? "Household computer" : "Action required")
        .font(.caption.weight(.semibold)).foregroundStyle(Palette.attention)
      // A handoff card names the assistant and its reason itself.
      if handoff == nil {
        Text(request.title).font(.headline)
        Text(request.detail).textSelection(.enabled)
      }
      if request.kind == "clarify" {
        ForEach(questions) { question in questionView(question).id(questionAnchor(question)).disabled(settled) }
        Text(settled ? "Answers sent." : !store.connected ? "Connect to send your answers. Your answers stay here while this form is open." : answers.complete(questions) ? "Ready to send." : "Answer every question to send.")
          .font(.footnote).foregroundStyle(Palette.muted)
        Button(busy ? "Sending answers…" : settled ? "Answers sent" : "Send answers", action: sendAnswers).buttonStyle(.accentProminent)
          .controlSize(.large)
          .disabled(busy || settled || !store.connected || !answers.complete(questions))
          .id("answers-" + request.id)
      } else if secure, let value = request.secure {
        SecureAttentionView(request: request, botId: botId)
          .id(request.id + value.binding)
      } else if let handoff {
        ComputerHandoffView(request: request, handoff: handoff, botId: botId)
      } else {
        Text("Handle this request in the assistant's runtime interface, then return here when it is complete.").font(.footnote)
          .foregroundStyle(Palette.muted)
      }
    }.padding(16).frame(maxWidth: .infinity, alignment: .leading)
      .background(Palette.raised(scheme), in: RoundedRectangle(cornerRadius: 14))
      .overlay(alignment: .leading) { UnevenRoundedRectangle(topLeadingRadius: 14, bottomLeadingRadius: 14).fill(Palette.attention).frame(width: 4) }
      .sensoryFeedback(.selection, trigger: answers.choices)
      .onChange(of: answers.choices) { _, _ in interacted() }
      .onChange(of: answers.writing) { _, _ in interacted() }
      .onChange(of: focusedQuestion) { _, value in if value != nil { interacted() } }
  }
  private func questionAnchor(_ question: Question) -> String { "question-\(request.id)-\(question.id)" }
  @ViewBuilder private func questionView(_ question: Question) -> some View {
    let options = question.options ?? []
    let multiple = question.multiple == true
    VStack(alignment: .leading, spacing: 8) {
      Text(question.prompt).font(.subheadline.weight(.semibold)).accessibilityAddTraits(.isHeader)
      if multiple && !options.isEmpty { Text("Choose any that apply.").font(.caption).foregroundStyle(Palette.muted) }
      if !options.isEmpty {
        VStack(spacing: 6) {
          ForEach(options.indices, id: \.self) { index in
            QuestionOption(text: question.label(index), selected: answers.isSelected(index, question), multiple: multiple,
              recommended: index == question.recommended) {
              if answers.choose(index, in: question) { advance(after: question) }
            }.accessibilityIdentifier("questionOption-\(question.id)-\(index)")
          }
          QuestionOption(text: "Write my own answer", selected: answers.writing.contains(question.id), multiple: multiple) {
            answers.writeOwn(question)
            if answers.writing.contains(question.id) { Task { @MainActor in focusedQuestion = question.id } }
          }.accessibilityIdentifier("questionOwn-\(question.id)")
        }
      }
      if options.isEmpty || answers.writing.contains(question.id) {
        TextField(question.prompt, text: Binding(get: { answers.text[question.id] ?? "" }, set: { answers.text[question.id] = $0 }),
          prompt: Text("Your answer").foregroundStyle(Palette.muted), axis: .vertical)
          .textFieldStyle(.plain).labelsHidden().focused($focusedQuestion, equals: question.id)
          .lineLimit(2...5)
          .padding(12).frame(minHeight: 44)
          .background(Palette.surface(scheme), in: RoundedRectangle(cornerRadius: 10))
          .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(focusedQuestion == question.id ? Palette.accent : Palette.line))
          .accessibilityLabel(options.isEmpty ? question.prompt : "Your answer: \(question.prompt)")
          .accessibilityIdentifier("questionAnswer-\(question.id)")
      }
    }
  }
  /// After a single choice, the next unanswered question comes into view, its field focused when
  /// it is written; with every question answered, Send answers does.
  private func advance(after question: Question) {
    guard let next = answers.next(after: question, in: questions) else {
      focusedQuestion = nil
      scrollTranscript("answers-" + request.id)
      return
    }
    scrollTranscript(questionAnchor(next))
    if next.options?.isEmpty != false { focusedQuestion = next.id }
  }
  private func sendAnswers() {
    guard !busy && !settled else { return }
    sendStarted()
    store.dismissError()
    busy = true
    let scope = store.scope
    Task {
      defer { busy = false }
      do {
        try await store.perform(
          "/bots/\(APIClient.component(botId))/requests/\(APIClient.component(request.id))",
          QuestionAnswers.Submission(answers: answers.payload(questions)), gate: .openChat)
        guard scope == store.scope else { return }
        settled = true
        AccessibilityNotification.Announcement("Answers sent.").post()
        store.buzz(.decided)
        await store.refreshConversation()
      } catch { if scope == store.scope { store.buzz(.failed); store.report(error) } }
    }
  }
}
/// One answer to a question, as a row to tap: a radio for one choice, a checkbox for several.
private struct QuestionOption: View {
  var text: String
  var selected: Bool
  var multiple: Bool
  var recommended = false
  var action: () -> Void
  @Environment(\.colorScheme) private var scheme
  var body: some View {
    Button(action: action) {
      HStack(alignment: .firstTextBaseline, spacing: 10) {
        Image(systemName: multiple ? selected ? "checkmark.square.fill" : "square" : selected ? "largecircle.fill.circle" : "circle")
          .foregroundStyle(selected ? Palette.accent : Palette.muted).accessibilityHidden(true)
        Text(text).multilineTextAlignment(.leading).frame(maxWidth: .infinity, alignment: .leading)
        if recommended {
          Text("Recommended").font(.caption.weight(.semibold)).foregroundStyle(Palette.accent)
            .padding(.horizontal, 8).padding(.vertical, 2)
            .background(selected ? Palette.raised(scheme) : Palette.accentSoft, in: Capsule())
        }
      }.padding(.horizontal, 12).padding(.vertical, 10).frame(minHeight: 44).contentShape(RoundedRectangle(cornerRadius: 10))
        .background(selected ? Palette.accentSoft : Palette.surface(scheme), in: RoundedRectangle(cornerRadius: 10))
        .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(selected ? Palette.accent : Palette.line))
    }.buttonStyle(.plain)
      .accessibilityAddTraits(selected ? .isSelected : [])
      .accessibilityLabel(recommended ? "\(text), recommended" : text)
  }
}
/// The person's answers to a question card: chosen options, written answers, and which questions
/// they chose to answer in their own words. One answer per question, as the server takes them; a
/// question with several choices sends them as one JSON array, which Hermes's clarify tool reads.
struct QuestionAnswers: Equatable {
  /// What `POST /bots/:id/requests/:id` takes. `answerFormat` says multi-select answers are JSON arrays.
  struct Submission: Encodable {
    var answers: [String: String]
    var answerFormat = "json"
  }
  /// Chosen option indices per question, in the order they were chosen.
  var chosen: [String: [Int]] = [:]
  var writing: Set<String> = []
  var text: [String: String] = [:]
  init() {}
  /// Hermes's recommended option starts chosen for a single-choice question, so one tap sends it.
  /// Several picks are the person's to make, so a multi-select question starts empty.
  init(recommending questions: [Question]) {
    for question in questions where question.multiple != true {
      if let index = question.recommended, question.options?.indices.contains(index) == true { chosen[question.id] = [index] }
    }
  }
  /// Changes with each choice, for the selection haptic. Typing does not change it.
  var choices: [String: [Int]] { chosen.merging(Dictionary(uniqueKeysWithValues: writing.map { ($0, [-1]) })) { $0 + $1 } }
  func isSelected(_ index: Int, _ question: Question) -> Bool { chosen[question.id]?.contains(index) == true }
  /// Records a tap on an option. Returns true when it settled a single-choice question, so the card
  /// can move on; choices among several toggle and stay.
  mutating func choose(_ index: Int, in question: Question) -> Bool {
    guard let options = question.options, options.indices.contains(index) else { return false }
    if question.multiple == true {
      var current = chosen[question.id] ?? []
      if let at = current.firstIndex(of: index) { current.remove(at: at) } else { current.append(index) }
      chosen[question.id] = current.isEmpty ? nil : current
      return false
    }
    chosen[question.id] = [index]
    writing.remove(question.id)
    return true
  }
  /// "Write my own answer": for one choice it replaces the chosen option; among several it adds to them.
  mutating func writeOwn(_ question: Question) {
    if question.multiple == true {
      if writing.contains(question.id) { writing.remove(question.id) } else { writing.insert(question.id) }
    } else {
      chosen[question.id] = nil
      writing.insert(question.id)
    }
  }
  func answer(_ question: Question) -> String {
    let options = question.options ?? []
    let written = (text[question.id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    if options.isEmpty { return written }
    let picked = (chosen[question.id] ?? []).sorted().compactMap { options.indices.contains($0) ? options[$0] : nil }
    if question.multiple == true {
      let all = picked + (writing.contains(question.id) && !written.isEmpty ? [written] : [])
      guard !all.isEmpty, let data = try? JSONEncoder().encode(all) else { return "" }
      return String(decoding: data, as: UTF8.self)
    }
    return writing.contains(question.id) ? written : picked.first ?? ""
  }
  func complete(_ questions: [Question]) -> Bool { questions.allSatisfy { !answer($0).isEmpty } }
  func payload(_ questions: [Question]) -> [String: String] {
    Dictionary(uniqueKeysWithValues: questions.map { ($0.id, answer($0)) })
  }
  /// The first unanswered question after this one, then from the top; nil once all are answered.
  func next(after question: Question, in questions: [Question]) -> Question? {
    guard let index = questions.firstIndex(where: { $0.id == question.id }) else { return nil }
    return (questions[(index + 1)...] + questions[..<index]).first { answer($0).isEmpty }
  }
}

/// The working line's sentence, ported from the web conversation: one sentence that names the
/// current step while working and a plain verb for every other state. The line is hidden while
/// the chat shows a lost connection, which is the connection notice's news, not the assistant's.
enum ActivitySentence {
  static let actions: [ActivityState: String] = [
    .idle: "ready", .thinking: "thinking", .working: "working", .waiting: "waiting for approval",
    .blocked: "waiting for your input", .done: "done", .disconnected: "reconnecting",
    .failed: "having trouble", .interrupted: "stopped",
  ]
  static func text(name: String, state: ActivityState, detail: String?) -> String {
    let step = (detail ?? "").trimmingCharacters(in: .whitespacesAndNewlines).replacingOccurrences(of: #"[.…]+$"#, with: "", options: .regularExpression)
    if state == .working && !step.isEmpty { return "\(name) is \(step.prefix(1).lowercased() + step.dropFirst())..." }
    // A state from a newer server has no web verb yet.
    guard let action = actions[state] else { return "\(name)'s status is unknown" }
    return "\(name) is \(action)..."
  }
}

/// What the "Discuss role" button adds to the draft. It appends, so typed text is kept, as on the web.
enum RoleDiscussion {
  static func draft(appendingTo text: String, description: String?) -> String {
    let role = description.flatMap { $0.isEmpty ? nil : ": \($0)" } ?? ". Ask me what I need help with and how I like to work"
    let line = "Let's discuss your role\(role)."
    return text.isEmpty ? line : "\(text)\n\n\(line)"
  }
}

/// A message between assistants. Incoming ones carry an envelope; outgoing ones are a
/// `message_bot` / `message_agent` call whose arguments name the target, as the web's AgentExchange reads them.
struct AgentHandoff {
  private static func isHandoffCall(_ message: Message) -> Bool {
    message.toolCall.map { isBotHandoffTool($0.name) } ?? false
  }
  /// The tool call can share a saved row with a normal reply. Its narration stays in chat.
  static func exchangeMessage(_ message: Message) -> Message? {
    let narration = message.role == "assistant" && (!message.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !(message.files?.isEmpty ?? true))
    let handoff = isHandoffCall(message)
    if message.isAgentExchange && !handoff {
      if message.toolCall != nil && !narration { return nil }
      var reply = message
      reply.toolCall = nil
      return reply
    }
    if message.isAgentExchange && !narration { return message }
    guard handoff else { return nil }
    var exchange = message
    exchange.id = "agent-call:" + message.id
    exchange.role = "tool"
    exchange.text = ""
    exchange.files = nil
    exchange.origin = MessageOrigin(kind: "agent", visibility: "activity")
    return exchange
  }
  static func displayMessages(_ messages: [Message]) -> [Message] {
    messages.flatMap { message in
      let exchange = exchangeMessage(message)
      if let exchange, exchange.id != message.id {
        var narration = message
        narration.toolCall = nil
        return [narration, exchange]
      }
      if message.isAgentExchange, let call = message.toolCall, !isBotHandoffTool(call.name), var work = workMessage(message) {
        work.id = "agent-tool:" + message.id
        return exchange.map { [$0, work] } ?? [work]
      }
      if let exchange { return [exchange] }
      return [message]
    }
  }
  /// Tools called while replying to a bot stay in the ordinary work fold.
  static func workMessage(_ message: Message) -> Message? {
    if message.isAgentExchange, let call = message.toolCall, !isBotHandoffTool(call.name) {
      var work = message
      work.role = "tool"
      work.text = ""
      work.origin = nil
      work.files = nil
      return work
    }
    return exchangeMessage(message) == nil ? message : nil
  }
  var incoming: (name: String, body: String)?
  var target = "another assistant"
  var body = ""
  var summary: String
  var response: String
  var handle: String?
  var replyHandle: String?
  init(message: Message) {
    let envelope = message.agentEnvelope
    handle = message.presentationOrigin?.handle ?? envelope?.handle
    replyHandle = message.toolCall == nil ? handle : nil
    if let envelope { incoming = (envelope.name, envelope.body) }
    else if message.role == "user", let name = message.presentationOrigin?.name { incoming = (name, message.text) }
    if incoming == nil {
      if let name = message.presentationOrigin?.name { target = name }
      if let namedTarget = handoffTarget(from: message.toolCall?.arguments) { target = namedTarget }
      if let data = message.toolCall?.arguments?.data(using: .utf8),
        let arguments = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
        let value = arguments["message"] as? String
      {
        body = value
      }
    }
    summary = message.toolCall?.status == "running" ? "Sending message…" : message.toolCall?.status == "failed" ? "Delivery failed" : "View handoff and response"
    response = [message.toolCall?.error, message.toolCall?.result, message.text].compactMap { $0 }.first { !$0.isEmpty }
      ?? "Waiting for the server to report delivery."
  }
  func route(bots: [Bot], currentBotId: String, recipient: String) -> AgentExchangeRoute {
    let partner = MainAssistant.exchangePartner(target: incoming == nil ? replyHandle ?? target : nil, incomingName: incoming.map { handle ?? $0.name }, bots: bots, currentBotId: currentBotId)
    let current = bots.first { $0.id == currentBotId }
    let otherName = partner?.name ?? incoming?.name ?? target
    return AgentExchangeRoute(sender: incoming == nil ? recipient : otherName, receiver: incoming == nil ? otherName : recipient,
      senderBot: incoming == nil ? current : partner, receiverBot: incoming == nil ? partner : current, partner: partner)
  }
  static func runs(_ messages: [Message]) -> [[Message]] {
    var result: [[Message]] = []
    for message in displayMessages(messages) {
      if message.isAgentExchange, result.last?.first?.isAgentExchange == true { result[result.count - 1].append(message) }
      else { result.append([message]) }
    }
    return result
  }
}

/// What the connection notice says, and what VoiceOver hears, from the web's `connectionCopy` in
/// `ConnectionPanel.tsx`. The rules a person would notice broken: it never mentions a draft that
/// does not exist, it says one line until a loss lasts, and the most certain fact wins.
struct ConnectionCopy: Equatable {
  var title: String
  /// Nil for the one-line form, which has nothing to explain while the app retries.
  var detail: String?
  var setup = false
  /// What waiting cannot fix: someone has to set the installation up or repair it.
  private static let setups: [String: ConnectionCopy] = [
    "not_configured": ConnectionCopy(title: "Set up an assistant runtime", detail: "No assistant harness is set up on the server yet. Set one up on the computer running this app. Your assistants will appear here automatically.", setup: true),
    "invalid_config": ConnectionCopy(title: "The connection needs a small correction", detail: "The saved server address or token is incomplete. Run setup on the computer hosting this app to correct it.", setup: true),
    "unauthorized": ConnectionCopy(title: "The server didn't accept the connection", detail: "The saved connection token needs to be updated. Your conversations are saved.", setup: true),
    "incompatible": ConnectionCopy(title: "The server and this app need matching versions", detail: "Run the connection check on the app's computer for the required version and update instructions.", setup: true),
  ]
  /// Whether Hermes is down in a way that needs a person, so no retry of the app's own brings it back.
  static func needsSetup(_ connection: RuntimeStatus?) -> Bool {
    guard let connection, !connection.connected, let code = connection.code else { return false }
    return setups[code] != nil
  }
  /// `appUnavailable`: the app server cannot be reached. `chatOnly`: the app and Hermes answer and
  /// only the open chat's reads fail. `lasting`: the loss has lasted, or is certain; until then the
  /// notice is one plain line. `hasDraft`: words or files wait in the message box.
  static func of(connection: RuntimeStatus?, offline: Bool = false, appUnavailable: Bool = false,
    chatOnly: Bool = false, lasting: Bool = false, hasDraft: Bool = false) -> ConnectionCopy {
    let kept = hasDraft ? "Your draft is kept. " : ""
    if offline {
      return ConnectionCopy(title: "You're offline", detail: "\(hasDraft ? "Your draft is kept on this device. " : "")We'll reconnect when you're back online.")
    }
    let hermes = !appUnavailable && !chatOnly
    if hermes, needsSetup(connection), let code = connection?.code, let setup = setups[code] { return setup }
    // A server that just started is connecting for the first time; to the person every other loss is a reconnect.
    let connecting = hermes && connection?.code == "connecting"
    if !lasting { return ConnectionCopy(title: connecting ? "Connecting…" : "Reconnecting…") }
    if appUnavailable { return ConnectionCopy(title: "Can't reach the app", detail: "\(kept)We'll keep trying.") }
    if chatOnly { return ConnectionCopy(title: "Can't refresh this chat", detail: "New messages may not show yet. \(kept)We'll keep trying.") }
    if connecting { return ConnectionCopy(title: "Connecting to the server", detail: "Checking the connection and restoring your assistants.") }
    return ConnectionCopy(title: "The server isn't answering", detail: "Messages can't be sent until it's back. \(kept)We'll keep trying.")
  }
  /// The copy as one announcement. A title that already ends its sentence, as "Reconnecting…" does, gets no period.
  var spoken: String {
    let first = title.hasSuffix(".") || title.hasSuffix("…") ? title : title + "."
    return [first, detail].compactMap { $0 }.joined(separator: " ")
  }
}

/// The web's shimmering activity line: a highlight sweeps across while the assistant is busy.
struct ShimmerText: View {
  var text: String
  var moving: Bool
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  var body: some View {
    let label = Text(text).font(.footnote)
    if moving && !reduceMotion {
      label.foregroundStyle(Palette.muted).overlay {
        // A footnote's sweep reads the same at 30 frames a second, at a fraction of the redraws.
        TimelineView(.animation(minimumInterval: 1 / 30)) { context in
          let progress = context.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: 2.8) / 2.8
          label.foregroundStyle(.primary).mask {
            GeometryReader { proxy in
              LinearGradient(colors: [.clear, .black, .clear], startPoint: .leading, endPoint: .trailing)
                .frame(width: proxy.size.width * 0.5).offset(x: proxy.size.width * (1.5 * progress - 0.5))
            }
          }
        }.accessibilityHidden(true)
      }
    } else {
      label.foregroundStyle(moving ? Palette.muted : .primary)
    }
  }
}

/// A server timestamp in the web's wording, refreshed each minute so "Just now" ages.
struct WhenText: View {
  var value: String
  var inline = false
  var body: some View {
    TimelineView(.everyMinute) { context in Text(When.format(value, now: context.date, inline: inline)) }
  }
}

/// The web's robot icon (src/components/Icon.tsx), which SF Symbols has no match for.
struct RobotGlyph: View {
  var body: some View {
    Canvas { context, size in
      let scale = min(size.width, size.height) / 24
      var path = Path()
      path.addRoundedRect(in: CGRect(x: 4, y: 6, width: 16, height: 14), cornerSize: CGSize(width: 3, height: 3))
      for (from, to) in [((12.0, 3.0), (12.0, 6.0)), ((1, 11), (1, 15)), ((23, 11), (23, 15)), ((9, 16), (15, 16)), ((8, 11), (8.01, 11)), ((16, 11), (16.01, 11))] {
        path.move(to: CGPoint(x: from.0, y: from.1)); path.addLine(to: CGPoint(x: to.0, y: to.1))
      }
      context.stroke(path.applying(CGAffineTransform(scaleX: scale, y: scale)), with: .foreground,
        style: StrokeStyle(lineWidth: 1.8 * scale, lineCap: .round, lineJoin: .round))
    }.accessibilityHidden(true)
  }
}

/// A checkbox like the web's, for a confirmation that reads as a sentence.
struct CheckboxStyle: ToggleStyle {
  func makeBody(configuration: Configuration) -> some View {
    Button { configuration.isOn.toggle() } label: {
      HStack(alignment: .firstTextBaseline, spacing: 8) {
        Image(systemName: configuration.isOn ? "checkmark.square.fill" : "square").foregroundStyle(configuration.isOn ? Palette.accent : Palette.muted)
        configuration.label.multilineTextAlignment(.leading).frame(maxWidth: .infinity, alignment: .leading)
      }.padding(.vertical, 6).frame(minHeight: 44).contentShape(Rectangle())
    }.buttonStyle(.plain).accessibilityAddTraits(.isToggle).accessibilityValue(configuration.isOn ? "1" : "0")
  }
}

/// Where the transcript's content sits in its scroll view, for following and holding a place.
private struct OpeningCardMetrics: Equatable {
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
}

/// Which reply to read out after a refresh, ported from the web's src/app/reply-announcement.ts.
/// Only a message after the last one seen counts, so history, the first load and a switch stay
/// quiet, and a reply waits until the assistant stops working, so it is read once rather than as
/// it grows. A turn can save its reply as several rows, such as text, a tool call and more text, and
/// the reply is all of them, joined, including the rows of an earlier read that were still waiting.
/// An unsaved reply that was already read is not read again when saved rows replace it, however many
/// rows they are.
struct ReplyWatch: Equatable {
  struct Heard: Equatable { var text: String; var turn: String? }
  /// The newest saved message already accounted for. Pages of older history never move it.
  var lastId: String?
  /// A reply that arrived while the assistant was still working: its last row, which may be the unsaved
  /// tail, the words of the saved rows before it, and the turn it belongs to.
  var waiting: Message?
  var waitingBefore: [String] = []
  var waitingTurn: String?
  /// An unsaved reply already read, or already there on load, until its saved rows arrive.
  var heard: Heard?
  // Hermes shows the unsaved tail of a reply as a message replaced by saved rows with new IDs.
  private static func saved(_ message: Message) -> Bool { !message.id.hasSuffix("-inflight") }
  private static func speakable(_ message: Message) -> Bool {
    message.role == "assistant" && !message.isProgressLine && !message.isInternalActivity && !message.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }
  /// Streamed and saved copies of the same words separate them differently, so compare without whitespace.
  private static func bare(_ text: String) -> String { text.filter { !$0.isWhitespace } }
  /// What is left of a reply's parts after the last run of them that spells the words already read aloud.
  /// The run can be the whole reply, its tail or its head. With no such run, nothing was read and all of it is left.
  private static func after(heard: String, in parts: [String]) -> [String] {
    let words = bare(heard)
    for end in stride(from: parts.count, to: 0, by: -1) {
      for start in 0..<end where bare(parts[start..<end].joined()) == words { return Array(parts[end...]) }
    }
    return parts
  }
  static func next(_ watch: ReplyWatch, _ conversation: Conversation, baseline: Bool) -> (ReplyWatch, Message?) {
    let messages = conversation.messages
    // Steered guidance belongs to the running turn; only a new prompt changes its identity.
    func turn(at index: Int) -> String? { index < 0 ? nil : messages[...index].last { $0.role == "user" && $0.steered != true }?.id }
    let unsaved = messages.last.flatMap { !saved($0) && speakable($0) ? $0 : nil }
    let unsavedHeard = unsaved.map { Heard(text: $0.text, turn: turn(at: messages.count - 1)) }
    let lastId = messages.last(where: saved)?.id
    let knownIndex = watch.lastId.flatMap { id in messages.firstIndex { $0.id == id } }
    // A conversation that no longer holds the last message seen was replaced, not extended.
    if baseline || watch.lastId != nil && knownIndex == nil { return (ReplyWatch(lastId: lastId, heard: unsavedHeard), nil) }
    let known = knownIndex ?? -1
    let arrivedAt = messages.indices.last { $0 > known && saved(messages[$0]) && speakable(messages[$0]) }
    let arrived = arrivedAt.map { messages[$0] }
    let heard = watch.heard
    // The reply is every speakable saved row of the newest turn that arrived since the last read, and the
    // rows of that turn an earlier read held back while the assistant was still working, saved or not. A
    // saved row can grow in place while that lasts, so a held one is read again from the conversation. The
    // newest turn is the one the unsaved tail belongs to, or else the one of the newest saved row.
    let newest = unsaved != nil ? messages.count - 1 : arrivedAt ?? -1
    let turnStart = messages.indices.last { $0 <= newest && messages[$0].role == "user" && messages[$0].steered != true } ?? -1
    let heldRow = watch.waiting.map { waiting in messages.first { $0.id == waiting.id } ?? waiting }
    var held: [String] = []
    if watch.waiting != nil, watch.waitingTurn == turn(at: newest) {
      held = watch.waitingBefore + (heldRow.map { saved($0) ? [$0.text] : [] } ?? [])
    }
    var parts: [String] = []
    if arrived != nil || unsaved != nil {
      let from = max(known, turnStart) + 1
      parts = held + (from <= newest ? messages[from...newest].filter { saved($0) && speakable($0) }.map(\.text) : [])
    }
    // The saved rows of a reply that was already read replace it silently, and only rows after what was read are new.
    if unsaved == nil, let arrivedAt, let heard, turn(at: arrivedAt) == heard.turn {
      parts = after(heard: heard.text, in: parts)
      if parts.isEmpty { return (ReplyWatch(lastId: lastId), nil) }
    }
    let unread = unsaved.flatMap { $0.text != heard?.text || unsavedHeard?.turn != heard?.turn ? $0 : nil }
    // The row that ends the reply, the words of the rows before it, and the turn they belong to.
    var last: Message?, before: [String] = [], lastTurn = watch.waitingTurn
    if unsaved != nil { last = unread; before = parts; lastTurn = unsavedHeard?.turn }
    else if let arrived, let arrivedAt { last = arrived; before = Array(parts.dropLast()); lastTurn = turn(at: arrivedAt) }
    else { last = heldRow; before = watch.waitingBefore }
    if var last, ![.thinking, .working].contains(conversation.activity.state) {
      let next = ReplyWatch(lastId: lastId, heard: last.id == unsaved?.id ? unsavedHeard : heard)
      if !before.isEmpty { last.text = (before + [last.text]).map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.joined(separator: "\n\n") }
      return (next, last)
    }
    return (ReplyWatch(lastId: lastId, waiting: last, waitingBefore: before, waitingTurn: last == nil ? nil : lastTurn, heard: heard), nil)
  }
  /// Markdown read aloud as written would spell out its symbols, so keep only the words.
  static func snippet(_ text: String) -> String {
    var plain = text
    for (pattern, template) in snippetRules {
      plain = pattern.stringByReplacingMatches(in: plain, range: NSRange(plain.startIndex..., in: plain), withTemplate: template)
    }
    plain = plain.trimmingCharacters(in: .whitespacesAndNewlines)
    guard plain.count > 200 else { return plain }
    return String(plain.prefix(200)).trimmingCharacters(in: .whitespaces) + "…"
  }
  private static let snippetRules: [(NSRegularExpression, String)] = [
    (#"^(```|~~~)[^\n]*\n[\s\S]*?^\1\s*$"#, " "),
    (#"!?\[([^\]]*)\]\([^)]*\)"#, "$1"),
    (#"^\s{0,3}(?:#{1,6}|>|[-*+]|\d+[.)])\s+"#, ""),
    (#"^\s*\|?[\s:|-]+\|[\s:|-]*$"#, " "),
    (#"[`*_~|]"#, ""),
    (#"\s+"#, " "),
  ].map { (try! NSRegularExpression(pattern: $0.0, options: .anchorsMatchLines), $0.1) }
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
private struct SentAnchorTracker: View {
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
private struct ScrollTranscriptKey: EnvironmentKey { static let defaultValue: @MainActor (String) -> Void = { _ in } }
extension EnvironmentValues {
  var sentAnchor: String? {
    get { self[SentAnchorKey.self] }
    set { self[SentAnchorKey.self] = newValue }
  }
  var sentAnchorRelay: SentAnchorRelay? {
    get { self[SentAnchorRelayKey.self] }
    set { self[SentAnchorRelayKey.self] = newValue }
  }
  /// Scrolls the transcript to a view's ID, as a question card does to move on to the next question.
  var scrollTranscript: @MainActor (String) -> Void {
    get { self[ScrollTranscriptKey.self] }
    set { self[ScrollTranscriptKey.self] = newValue }
  }
}

/// The reader's own drag: it stops following at once, so they keep the place they scrolled to while a
/// reply streams in, and lets history page in after a chat opened at a message. iOS 17 has no scroll
/// phase; there the transcript's position decides, as before.
private struct OnDrag: ViewModifier {
  var action: () -> Void
  var beganScrolling: () -> Void = {}
  var interactingChanged: (Bool) -> Void = { _ in }
  func body(content: Content) -> some View {
    if #available(iOS 18.0, *) {
      content.onScrollPhaseChange { _, phase in
        interactingChanged(phase == .tracking || phase == .interacting)
        if phase == .tracking || phase == .interacting || phase == .animating { beganScrolling() }
        if phase == .interacting { action() }
      }
    } else { content }
  }
}

/// The running turn's live line: the current tool's receipt, as Simple presentation words it, and
/// the latest line of exposed reasoning.
struct LiveWork: Equatable {
  var receipt: String?
  var reasoning: String?
  @MainActor init(turn: ConversationTurn?, toolCalls: [ToolCall]?) {
    let calls = (turn?.activityGroups.flatMap(\.messages).compactMap(\.toolCall) ?? []) + (toolCalls ?? [])
    receipt = calls.last { $0.status == "running" }.map { "\(ActionReceiptView(call: $0).label) · \($0.name)" }
    reasoning = turn?.reasoning.last.flatMap { part in
      part.split(whereSeparator: \.isNewline).map { $0.trimmingCharacters(in: .whitespaces) }.last { !$0.isEmpty }
    }
  }
}

/// The server's matches for find in chat, for the query they answer.
struct FindHits {
  var query: String
  var hits: [SearchHit]
  var failed = false
}

/// Find in chat's matches (contract C2): loaded messages match at once, and the server's hits from
/// the chat's canonical session add the history not loaded yet. Those come first, being older than
/// anything loaded, ordered by their place in the session.
enum FindMatches {
  struct Match: Equatable {
    var id: String
    var loaded: Bool
  }
  static func merge(loaded messages: [Message], query: String, hits: [SearchHit], botId: String, sessionId: String?) -> [Match] {
    guard !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return [] }
    let local = AgentHandoff.displayMessages(messages).filter { $0.isConversationVisible || $0.isAgentExchange }.filter {
      let text: String
      if $0.isAgentExchange {
        let handoff = AgentHandoff(message: $0)
        text = handoff.incoming?.body ?? ($0.toolCall == nil ? $0.text : handoff.body)
      } else { text = $0.text }
      return text.localizedStandardContains(query) || ($0.files ?? []).contains { $0.name.localizedStandardContains(query) }
    }.map { Match(id: $0.id, loaded: true) }
    // Only the canonical session's hits open the live chat; other sessions keep their history views.
    guard let sessionId else { return local }
    let known = Set(messages.map(\.id))
    var seen = Set<String>()
    let older = hits.enumerated().compactMap { index, hit -> (Int, Int, String)? in
      guard hit.botId == botId, hit.sessionId == sessionId, let id = hit.messageId, !known.contains(id),
        seen.insert(id).inserted
      else { return nil }
      return (hit.offset ?? Int.max, index, id)
    }.sorted { ($0.0, $0.1) < ($1.0, $1.1) }.map { Match(id: $0.2, loaded: false) }
    return older + local
  }
  /// "2 of 5", or how many there are before one is chosen.
  static func status(position: Int?, count: Int) -> String {
    if count == 0 { return "0 matches" }
    guard let position else { return count == 1 ? "1 match" : "\(count) matches" }
    return "\(position + 1) of \(count)"
  }
}

/// Which row is the sent message the transcript holds near the top, as the web follows it: the echo
/// under its request ID, then the copy the receipt names, which it waits for rather than taking
/// another row. Only while no receipt names one does it guess this person's newest message with the
/// sent words, so another member's newer message, or a scheduled one, never takes the anchor.
enum SendAnchor {
  /// Room below a sent message starting at `anchorTop` so it can reach the top of the viewport.
  static func room(viewport: CGFloat, contentEnd: CGFloat, anchorTop: CGFloat) -> CGFloat {
    max(0, viewport - (contentEnd - anchorTop) - 16)
  }
  static func resolve(_ messages: [Message], requestId: String, messageId: String?, text: String?, senderId: String?) -> String? {
    if messages.contains(where: { $0.id == requestId }) { return requestId }
    if let messageId { return messages.contains { $0.id == messageId } ? messageId : nil }
    let words = text?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    guard !words.isEmpty else { return nil }
    return messages.last {
      $0.isHumanMessage && $0.text.trimmingCharacters(in: .whitespacesAndNewlines) == words && ($0.sender == nil || $0.sender?.id == senderId)
    }?.id
  }
}
