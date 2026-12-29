import SwiftUI

/// Outcome of paging earlier conversation history, so views only show a failure state when the
/// request actually failed rather than when it was skipped or overtaken.
enum LoadEarlierResult: Equatable, Sendable {
  case loaded
  case skipped
  case failed
}

// Opening a chat and reading its conversation, its history and its files.
extension AppStore {
  /// Another member made the open assistant personal, or it was deleted: return home and stop asking for it.
  func leave(_ id: String) async {
    save(Optional<String>.none, key(.readingPlace, id))
    if let url = offlineURL { try? OfflineCopies(library: url, botId: id).remove() }
    for upload in uploads.items.filter({ $0.botId == id }) { uploads.remove(upload.id) }
    conversationCache[id] = nil
    conversationCapturedAt[id] = nil
    appliedConversationTags[id] = nil
    cachedChats.remove(id)
    removePrefetchedConversation(id)
    saveOfflineLibrary()
    if deletedBotId == id { deletedBotId = nil } else { notice = "That assistant is no longer available to you." }
    error = nil
    stayHome = true
    if submissions[id]?.pending == nil { submissions[id] = nil }
    await select(nil)
    leftBotId = id
  }
  private static func missing(_ error: Error) -> Bool { (error as? APIError)?.code == "assistant_not_found" }
  /// Synchronous state snapshot captured when a selection starts, before its async draft and
  /// conversation reads run. Splitting `prepareSelection` from `completeSelection` lets tap
  /// handlers update `selectedBotId`, `conversation`, `turns`, and `draft` synchronously before
  /// pushing the chat view onto `NavigationStack`, preventing a Frame-0 flash of the previous bot
  /// (or an empty view) and avoiding tearing down and rebuilding `ConversationView` mid-transition.
  struct SelectionPreparation {
    var id: String?
    var generation: UUID
    var cachedDraft: Draft?
    var shouldFetch: Bool
  }

  /// Synchronously switches selection state (`selectedBotId`, `conversation`, `turns`, `draft`)
  /// so a navigation push renders the target assistant immediately on Frame 0. Pair with
  /// `completeSelection(_:automatic:)` to run the asynchronous draft and conversation refreshes.
  @discardableResult
  func prepareSelection(_ id: String?, navigate: Bool = true) -> SelectionPreparation {
    selections += 1
    // A window an open-at asked for belongs to the selection it was made in.
    requestedWindow = nil
    if id != nil { stayHome = false; notice = nil }
    persistDraft()
    flushDraft()
    let selectedGeneration = UUID()
    selectionGeneration = selectedGeneration
    resetTurnState()
    // Opening reads the conversation itself, so its view arriving on screen needs no read of its own.
    openingBotId = id
    conversationRefreshedAt = nil
    selectedBotId = id
    // A copy the notification extension saved is read off the main actor by `completeSelection`.
    if id != nil && navigate { conversationRequest = UUID() }
    // The cached copy is the one its tag was applied as, so showing it again keeps the tag: a read
    // answering with the same body then decodes and renders nothing.
    let tag = id.flatMap { appliedConversationTags[$0] }
    conversation = id.flatMap { conversationCache[$0] }
    if let id, let tag, conversation != nil { appliedConversationTags[id] = tag }
    offlineSavedAt = id.flatMap { cachedChats.contains($0) ? conversationCapturedAt[$0] : nil } ?? restoredRosterAt
    draftReady = false
    interruptionReviewed = false
    receipt = pending?.botId == id ? receipt : nil
    save(id, key(.selected))
    guard let id, api != nil, bootstrap != nil else {
      draft = Draft()
      if openingBotId == id { openingBotId = nil }
      return SelectionPreparation(id: id, generation: selectedGeneration, cachedDraft: nil, shouldFetch: false)
    }
    let cached: Draft? = read(key(.draft, id))
    draft = cached ?? Draft()
    if cached?.dirty == true { draftReady = true }
    if (deviceOffline || appUnavailable), !sessionExpired, knownBot(id) != nil {
      if cached == nil { draft = Draft(awaitingRemote: true) }
      draftReady = true
    }
    // Like the web, a chat opens at its latest page; the window grows from there.
    historyStarts[id] = nil
    replyWatch = nil
    return SelectionPreparation(id: id, generation: selectedGeneration, cachedDraft: cached, shouldFetch: true)
  }

  /// Completes the asynchronous draft and conversation reads for a selection started by
  /// `prepareSelection(_:navigate:)`.
  func completeSelection(_ preparation: SelectionPreparation, automatic session: UUID? = nil) async {
    let selectedGeneration = preparation.generation
    defer {
      if selectionGeneration == selectedGeneration && openingBotId == preparation.id {
        openingBotId = nil
      }
    }
    // The chat's copy from the notification extension, read and decoded off the main actor while
    // the draft read sets out. It shows before either read answers.
    let absorbing = preparation.id.map { id in
      Task {
        _ = await self.absorbPrefetchedConversationsInBackground(only: id)
        // A deliberately kept chat may have rotated out of the recent five while offline.
        guard !self.connected, self.conversation == nil, let library = self.offlineURL,
          let kept = await OfflineCopies(library: library, botId: id).load(),
          self.selectionGeneration == selectedGeneration, self.selectedBotId == id,
          !self.sessionExpired, self.offlineURL == library, self.knownBot(id) != nil,
          self.conversation == nil else { return }
        self.cachedChats.insert(id)
        self.conversationCapturedAt[id] = kept.savedAt
        self.conversationCache[id] = kept.chat
        self.touchRecentChat(id)
        self.offlineSavedAt = kept.savedAt
        self.conversation = kept.chat
      }
    }
    guard preparation.shouldFetch,
      let id = preparation.id,
      let api,
      bootstrap != nil,
      selectionGeneration == selectedGeneration
    else {
      await absorbing?.value
      return
    }
    let cached = preparation.cachedDraft
    // The draft and the conversation are asked for together, as the web does. The conversation
    // waits to apply until the draft has settled, so its copy still merges onto the draft.
    let draftLoad = Task {
      do {
        let remote: SavedDraft? = try await api.get("/bots/\(APIClient.component(id))/draft")
        guard self.selectionGeneration == selectedGeneration else { return }
        self.loadDraft(remote, botId: id)
      } catch {
        guard self.selectionGeneration == selectedGeneration else { return }
        if Self.missing(error) { await self.leave(id); return }
        let status = (error as? APIError)?.status ?? 0
        if !self.draftReady, !self.sessionExpired, self.knownBot(id) != nil,
          !(error is CancellationError), status == 0 || status >= 500 {
          // A file or recovered message could have landed while this read was pending.
          self.draft = self.read(self.key(.draft, id)) ?? Draft(awaitingRemote: true)
          self.draftReady = true
        } else if cached != nil { self.draftReady = true }
        // The web's wording. Polls keep reading the draft with the conversation.
        // The same member signing in again ended the read with its client, which is no failure to report.
        if cached?.dirty != true, !(error is CancellationError) { self.report(APIError(message: "Your saved draft could not be loaded. Retrying. \(error.localizedDescription)", status: 0)) }
      }
    }
    await withTaskCancellationHandler {
      // The conversation read waits only for that file read, so it asks for the latest page after
      // the staged copy, as when the copy was read on the main actor before the reads began.
      await absorbing?.value
      guard selectedGeneration == selectionGeneration else { return }
      historyStarts[id] = nil
      // An unsaved edit may start its save as the draft loads, and the conversation must see that
      // save finished, not in flight. That case, being rare, keeps the draft strictly first.
      if cached?.dirty == true { await draftLoad.value }
      // Another chat, or another account, opened meanwhile and reads for itself. The same member signing in
      // again keeps this chat open, and reads it on the new client.
      guard selectedGeneration == selectionGeneration else { return }
      await refreshConversation(after: draftLoad, automatic: session)
      await draftLoad.value
    } onCancel: { draftLoad.cancel() }
  }

  /// `automatic` is the session a chat nobody tapped was opened in, as bootstrap opens the last one; its
  /// conversation read is checked as it sets out, after any draft wait, like the poll's.
  func select(_ id: String?, navigate: Bool = true, automatic session: UUID? = nil) async {
    let preparation = prepareSelection(id, navigate: navigate)
    await completeSelection(preparation, automatic: session)
  }
  /// Every read asks for previews of settled tool calls, the running turn's included (`compactTools` and
  /// `livePreviews`, as the web's `pageQuery`): a call's long arguments and result load whole only when someone
  /// opens it (`wholeToolCall`).
  func conversationPath(_ id: String, query: String) -> String {
    ConversationQuery.path(botId: id, query: query)
  }
  /// `draftLoad` is the draft read opening this chat started alongside it. Whatever this read
  /// brings waits for the draft to settle before it applies. An `automatic` read, one nobody asked for,
  /// from the poll, a stream notice or a retry, names the session it was asked in, and each request it
  /// sends checks `automaticReadAllowed` as it sets out. Opening a chat, pull to refresh and Reconnect
  /// now read at once.
  func refreshConversation(
    after draftLoad: Task<Void, Never>? = nil,
    automatic session: UUID? = nil,
    ask: Int? = nil
  ) async {
    guard let id = selectedBotId, let api, bootstrap != nil else { return }
    if let session, !automaticReadAllowed(in: session) { return }
    let selectedGeneration = selectionGeneration
    let requestedWindow = windowGeneration
    let query = historyStarts[id].map { "start=\(APIClient.component($0))" }
      ?? "turns=\(Self.historyPageTurns)"
    // Once open, a chat reads from its first message, which is usually the page it opened with.
    let opened = historyStarts[id].map { _ in conversationPath(id, query: "turns=\(Self.historyPageTurns)") }
    let asked: Int
    if let ask {
      asked = ask
    } else {
      conversationReadAsks += 1
      asked = conversationReadAsks
    }
    conversationReads += 1
    let read = conversationReads
    conversationRefreshes += 1
    let refresh = conversationRefreshes
    conversationRefreshStartedAt = now()
    conversationRefreshBotId = id
    conversationReadsInFlight += 1
    defer { conversationReadsInFlight -= 1 }
    // This read is the retry a failed one was waiting for: its own outcome sets the next, if any.
    readRetry?.cancel()
    readRetry = nil
    // A draft still to load or to save again needs the conversation's copy applied every time.
    // One still loading is assumed to load; if it does not, the copy is read again below.
    let needsCopy = { !self.draftReady || self.draft.awaitingRemote == true || self.draft.dirty == true && self.settled(id) }
    let skippable =
      pendingTurn == nil && heldTurn == nil
      && (draftLoad != nil ? !(draft.dirty == true && settled(id)) : !needsCopy())
    do {
      var response: (value: Conversation?, etag: String?) = try await api.changed(
        conversationPath(id, query: query), since: skippable ? appliedConversationTags[id] : nil, sameBodyAs: opened)
      await draftLoad?.value
      if response.value == nil, selectedGeneration == selectionGeneration, needsCopy() {
        // The second request is checked too: the app may have left or the network dropped meanwhile.
        if let session, !automaticReadAllowed(in: session) { return }
        response = try await api.changed(conversationPath(id, query: query), since: nil, sameBodyAs: opened)
      }
      guard selectedGeneration == selectionGeneration, requestedWindow == windowGeneration,
        read > appliedConversationRead
      else { return }
      // Another process than the one shown answered, and a newer read is already asked: that one decides.
      if let value = response.value,
        let from = ConversationVersion.boot(value.version),
        let boot = conversationBoot,
        from != boot,
        asked < conversationReadAsks
      {
        return
      }
      appliedConversationRead = read
      conversationRefreshedAt = now()
      pollSucceeded(.chat)
      conversationReadsRecovered()
      // Echoes settle against each current read, changed or not.
      defer { if !echoes.isEmpty { updateEcho() } }
      // The conversation applied last time, unchanged: nothing to decode, merge or render.
      guard let value = response.value else {
        conversationCapturedAt[id] = Date(); chatReadAt[id] = now()
        confirmUnchangedConversation(id)
        return
      }
      hearReplies(in: value, botId: id)
      historyStarts[id] = value.messages.first?.id
      let needsFollowUp = apply(value, botId: id, asked: asked)
      appliedConversationTags[id] = heldTurn == nil && pendingTurn == nil ? response.etag : nil
      if needsFollowUp { requestConversationRefresh() }
    } catch is CancellationError {
      // Cancelled on its way, as pull to refresh is when the list lets go: it answered nothing. When it had
      // dropped the failed chat's retry and no newer refresh took over, the same wait starts again; the poll
      // leaves a failed chat to its retry, so nothing else would read it. A history page sets no retry, so
      // one read since does not count. A retry set for a chat no longer open finds it off screen.
      if readFailedFor == id, refresh == conversationRefreshes {
        scheduleReadRetry(id)
      }
    } catch {
      await draftLoad?.value
      // A failure that a newer read or a wider window has already overtaken says nothing current.
      guard selectedGeneration == selectionGeneration, requestedWindow == windowGeneration,
        read > appliedConversationRead
      else { return }
      if Self.missing(error) {
        await leave(id)
      } else {
        // One chat's failed read is that chat's, as on the web: the bootstrap it asks for says
        // whether the app or runtime is gone too.
        conversationReadFailed(id)
        reportPoll(error, .chat)
      }
    }
  }
  /// Adds one more page of history above what is loaded, as the web does: it reads only the turns before
  /// the first loaded message and puts them in front of it, keeping the live state the view already has.
  /// A failure is reported but does not mark the server unavailable, because the loaded conversation is
  /// still current.
  @discardableResult
  func loadEarlier() async -> LoadEarlierResult {
    // An open-at-message read in flight owns the window: a page read before it lands would move the
    // window start above the message that was asked for, and drop that read.
    guard let id = selectedBotId, api != nil, !loadingEarlier, requestedWindow == nil,
      let first = conversation?.messages.first?.id, (conversation?.earlier ?? 0) > 0
    else { return .skipped }
    loadingEarlier = true
    defer { loadingEarlier = false }
    switch await readEarlier(of: id, before: first, whole: false) {
    case .needsWhole:
      switch await readEarlier(of: id, before: first, whole: true) {
      case .loaded: return .loaded
      case .skipped, .needsWhole: return .skipped
      case .failed: return .failed
      }
    case .loaded: return .loaded
    case .skipped: return .skipped
    case .failed: return .failed
    }
  }
  private enum EarlierReadStep {
    case loaded
    case skipped
    case failed
    case needsWhole
  }
  /// One read of the page before `first`. `whole` asks the old way, `start=` that message, which answers
  /// everything from there to the newest message and replaces the view. Answers `.needsWhole` when the
  /// page cannot go in front of the view and should be read whole instead.
  private func readEarlier(of id: String, before first: String, whole: Bool) async -> EarlierReadStep {
    guard let api else { return .skipped }
    let selectedGeneration = selectionGeneration
    let windowAtStart = windowGeneration
    conversationReadAsks += 1
    let asked = conversationReadAsks
    conversationReads += 1
    let read = conversationReads
    conversationReadsInFlight += 1
    defer { conversationReadsInFlight -= 1 }
    do {
      let anchor = APIClient.component(first)
      let query = whole ? "start=\(anchor)&turns=\(Self.historyPageTurns)" : "before=\(anchor)&turns=\(Self.historyPageTurns)"
      let value: Conversation = try await api.get(conversationPath(id, query: query))
      guard selectedGeneration == selectionGeneration else { return .skipped }
      // The window was moved while this loaded, as by opening at a message: the answer is for the window
      // before it, and the person's request wins.
      guard windowAtStart == windowGeneration else { return .skipped }
      if let from = ConversationVersion.boot(value.version),
        let boot = conversationBoot,
        from != boot,
        asked < conversationReadAsks
      {
        return .skipped
      }
      if !whole, value.before == first {
        // Only the page's messages and files go in front of the message. The view keeps its own live
        // state, draft and version, which a newer read may have moved on since this one began.
        guard conversation?.botId == id, let merged = conversation?.prepending(value, before: first) else {
          // The view no longer starts at that message, as after a turn that replaced everything: read
          // the page whole, with everything after it.
          return .needsWhole
        }
        windowGeneration += 1
        historyStarts[id] = value.messages.first?.id ?? first
        conversation = merged
        conversationCache[id] = merged
        saveOfflineLibrary()
        // A read asked before the window moved is dropped when it answers, with whatever newer turns it
        // carried, so the whole window is read again.
        if conversationReadsInFlight > 1 { await refreshConversation() }
        return .loaded
      }
      // A whole read, or an answer that does not name the message because the history lost it: the
      // latest page, which replaces the view as any read does.
      windowGeneration += 1
      historyStarts[id] = value.messages.first?.id
      guard read > appliedConversationRead else {
        // A newer read landed while this page loaded. Keep the wider window, but read it fresh
        // instead of showing this older snapshot of the recent turns.
        await refreshConversation()
        return .loaded
      }
      appliedConversationRead = read
      hearReplies(in: value, botId: id)
      let needsFollowUp = apply(value, botId: id, asked: asked)
      // Moving the window dropped any read asked before it, with whatever newer turns it carried.
      if conversationReadsInFlight > 1 || needsFollowUp { await refreshConversation() }
      return .loaded
    } catch is CancellationError {
      return .skipped
    } catch {
      guard selectedGeneration == selectionGeneration else { return .skipped }
      report(error)
      return .failed
    }
  }
  /// Every file the open conversation knows, oldest first, with where it came from. Listed once per
  /// change of its inputs, not on every render of the header that counts them.
  var conversationArtifacts: [Artifact] {
    // The cache is not observed, so a view reading it still follows the inputs it comes from.
    _ = conversation; _ = earlierFileCache; _ = selectedBotId
    if let cachedArtifacts { return cachedArtifacts }
    let value = Artifacts.list(conversation, earlier: currentEarlierFiles?.messages ?? [])
    cachedArtifacts = value
    return value
  }
  var conversationFiles: [FileRef] { conversationArtifacts.map(\.file) }
  var earlierFilesFailed: Bool {
    earlierFilesFailure != nil && earlierFilesFailure == earlierFilesKey
  }
  private var earlierFilesKey: String? {
    selectedBotId.map { "\($0):\(conversation?.sessionId ?? "")" }
  }
  /// Whether the file list has anything to show or fetch.
  var hasConversationFiles: Bool {
    !conversationFiles.isEmpty || (conversation?.earlierFiles ?? 0) > 0
  }
  /// The header badge count, as the web counts it: known files plus earlier ones not yet fetched.
  var conversationFileCount: Int {
    conversationFiles.count + (currentEarlierFiles == nil ? conversation?.earlierFiles ?? 0 : 0)
  }
  /// Each reply's chips, attributed from the same history as the file list. A window that starts after
  /// the beginning reads the files before it, only when it holds a reply with files of its own; until
  /// they arrive it shows none rather than a guess.
  func refreshReplyFiles() {
    let earlier = currentEarlierFiles?.messages
    let next = Artifacts.windowReplyFiles(transcript, earlier: earlier)
    // Unchanged chips render nothing that reads them.
    if next != replyFiles { replyFiles = next }
    guard let window = transcript, earlier == nil, Artifacts.needsEarlier(window), !loadingEarlierFiles, !earlierFilesFailed,
      !Artifacts.replyFiles(window.messages, artifacts: Artifacts.list(window)).isEmpty else { return }
    Task { await loadEarlierFiles() }
  }
  private var currentEarlierFiles: EarlierFilePage? {
    guard let id = selectedBotId, let page = earlierFileCache[id],
      // Only the page for this exact window start: after older turns load, a page read for a later
      // start would count files the window now shows as earlier ones.
      page.sessionId == conversation?.sessionId, page.before == conversation?.messages.first?.id
    else { return nil }
    return page
  }
  /// Fetches the files of the history before the loaded window. Called when the file list opens.
  func loadEarlierFiles() async {
    guard let id = selectedBotId, let api, let current = conversation,
      Artifacts.needsEarlier(current), !loadingEarlierFiles, currentEarlierFiles == nil
    else { return }
    let selectedGeneration = selectionGeneration
    let before = current.messages.first?.id
    let key = earlierFilesKey
    earlierFilesFailure = nil
    loadingEarlierFiles = true
    // However this read ends, even for an assistant no longer open, the window now on screen is looked
    // at again: its own read may have waited for this one.
    defer { loadingEarlierFiles = false; refreshReplyFiles() }
    do {
      let suffix = before.map { "?before=\(APIClient.component($0))" } ?? ""
      let page: EarlierFiles = try await api.get("/bots/\(APIClient.component(id))/files\(suffix)")
      guard selectedGeneration == selectionGeneration else { return }
      earlierFileCache[id] = EarlierFilePage(sessionId: current.sessionId, before: before, messages: page.messages)
    } catch is CancellationError {} catch {
      if selectedGeneration == selectionGeneration { earlierFilesFailure = key }
    }
  }
  @discardableResult
  private func apply(_ value: Conversation, botId id: String, asked: Int? = nil) -> Bool {
    cachedChats.remove(id)
    if offlineSavedAt != nil { offlineSavedAt = nil }
    var needsFollowUp = false
    let from = ConversationVersion.boot(value.version)
    if let from { conversationBoot = from }
    if let asked, let pending = pendingTurn, asked >= pending.ask {
      let waiting = pending.turn
      pendingTurn = nil
      // From another process than this read's, the waiting turn is dropped. From this read's, it is
      // held unless a turn already held from this process is as new; `compose` then puts the held
      // turn on top only when it is newer.
      let order = ConversationVersion.compare(heldTurn?.version, waiting.version)
      if let from, ConversationVersion.boot(waiting.version) == from, (order ?? -1) < 0 {
        heldTurn = waiting
        // Newer than this read, which holds neither its first message nor `after`: one more read,
        // asked after it, is as new.
        if (ConversationVersion.compare(waiting.version, value.version) ?? 0) > 0,
          value.applying(turn: waiting) == nil
        {
          needsFollowUp = true
        }
      }
      // The live reply is the last turn heard, which can be from the other process. Growth continues
      // the held turn's.
      if let held = heldTurn, let from,
        ConversationVersion.boot(held.version) == from,
        ConversationVersion.boot(latestInflight?.version) != from
      {
        latestInflight = held.inflight
      }
    }
    let value = compose(value)
    let changed = conversationCache[id] != value
    conversationCapturedAt[id] = Date()
    chatReadAt[id] = now()
    if conversation?.activity.runId != value.activity.runId
      || conversation?.activity.state != .interrupted && value.activity.state == .interrupted
    {
      interruptionReviewed = false
    }
    // An unchanged poll leaves the transcript alone instead of rendering it again.
    if conversation != value {
      conversationChangeChecked = true
      conversation = value
    }
    conversationCache[id] = value
    touchRecentChat(id)
    if changed { saveOfflineLibrary() }
    removePrefetchedConversation(id)
    // The conversation carries the saved draft, so a draft that failed to load has now loaded.
    clearDraftLoadFailure()
    // Polling also brings in a draft changed on another device, or a send made there, and
    // settles a copy kept unsaved while saves were in flight.
    if !draftReady || draft.awaitingRemote == true || (value.draft?.revision ?? 0) != (draft.baseRevision ?? 0) || draft.dirty == true && settled(id) {
      loadDraft(value.draft, botId: id)
    }
    return needsFollowUp
  }
  /// Marks a chat the latest read, keeping at most `OfflineLibrary.maximumChats`. The open chat is
  /// never the one let go.
  func touchRecentChat(_ id: String) {
    if recentChats.last != id { recentChats.removeAll { $0 == id }; recentChats.append(id) }
    while recentChats.count > OfflineLibrary.maximumChats {
      let discardIndex = recentChats.firstIndex { $0 != selectedBotId && $0 != id } ?? 0
      forgetEvictedChat(recentChats.remove(at: discardIndex))
    }
  }
  /// A chat let go from `recentChats` keeps nothing else per chat either, so a long session that
  /// visits many assistants does not keep each one's history window, read times and tags.
  func forgetEvictedChat(_ id: String) {
    conversationCache[id] = nil
    if cachedChats.contains(id) { cachedChats.remove(id) }
    conversationCapturedAt[id] = nil
    historyStarts[id] = nil
    chatReadAt[id] = nil
    appliedConversationTags[id] = nil
    if earlierFileCache[id] != nil { earlierFileCache[id] = nil }
    // A save on its way still owns its sequence, so a new edit never reuses one it carries.
    if let draftKey = key(.draft, id), draftSavesInFlight[draftKey] == nil { draftSeqs[draftKey] = nil }
  }
  /// A read that answered the body this chat's shown copy was applied from, as when returning to a
  /// chat read moments ago (`appliedConversationTags`): the shown copy is the server's, so it stands
  /// as that read applied, without decoding or rendering anything.
  private func confirmUnchangedConversation(_ id: String) {
    guard let current = conversation, current.botId == id else { return }
    if cachedChats.contains(id) { cachedChats.remove(id) }
    if offlineSavedAt != nil { offlineSavedAt = nil }
    if historyStarts[id] == nil { historyStarts[id] = current.messages.first?.id }
    if conversationBoot == nil, let boot = ConversationVersion.boot(current.version) { conversationBoot = boot }
    // The first read after opening is the baseline, even when nothing changed.
    if replyWatch == nil { hearReplies(in: current, botId: id) }
    touchRecentChat(id)
    // The shown copy carries the saved draft as `apply` would merge it.
    clearDraftLoadFailure()
    if !draftReady || draft.awaitingRemote == true || (current.draft?.revision ?? 0) != (draft.baseRevision ?? 0) || draft.dirty == true && settled(id) {
      loadDraft(current.draft, botId: id)
    }
  }
  /// Layers a newer held turn event and the latest live reply onto a fetched conversation,
  /// matching `compose` in src/app/use-conversation.ts.
  func compose(_ value: Conversation) -> Conversation {
    var shown = value
    if let held = heldTurn, held.botId == value.botId,
      (ConversationVersion.compare(held.version, value.version) ?? 0) > 0
    {
      shown = value.applying(turn: held) ?? value
    } else {
      heldTurn = nil
    }
    return latestInflight?.applying(to: shown) ?? shown
  }

  /// A message the open conversation should scroll to and highlight once it shows it.
  struct MessageFocus: Equatable {
    var botId: String
    var messageId: String
    var request = UUID()
  }

  /// Opens an assistant's live conversation, as a search hit in its canonical session does (contract
  /// C2). With a message, the conversation loads from that message when it is not loaded yet,
  /// `GET /bots/:id/conversation?start=`, and the view scrolls to it and highlights it briefly.
  /// Earlier history then pages in as usual. Without one, the chat opens at its latest message.
  /// Each call is one operation: a later open, a find step to a loaded message, another account or
  /// another assistant makes it obsolete, and an obsolete one changes neither window nor focus.
  func openConversation(botId: String, atMessage messageId: String?) async {
    // A newer open supersedes the last one, whatever it targets: its window request is dropped too.
    cancelOpeningAtMessage()
    let request = openRequests, account = scope, before = selections
    if selectedBotId != botId || conversation?.botId != botId {
      await select(botId)
      // Bound to the selection it made: any other selection meanwhile makes it obsolete.
      guard selections == before + 1 else { return }
    } else { conversationRequest = UUID() }
    let selection = selections
    let current = { [weak self] in
      self?.openRequests == request && self?.scope == account && self?.selectedBotId == botId && self?.selections == selection
    }
    guard let messageId, current() else { return }
    if conversation?.messages.contains(where: { $0.id == messageId }) != true {
      // The window now starts at the message; polls keep it, and pages add history above it.
      requestedWindow = (botId, messageId, historyStarts[botId], selections, account)
      historyStarts[botId] = messageId
      windowGeneration += 1
      await refreshConversation()
      guard current() else { return }
      requestedWindow = nil
    }
    guard conversation?.messages.contains(where: { $0.id == messageId }) == true else {
      // The message is gone or the read failed: keep the window that did load, at its latest message.
      historyStarts[botId] = conversation?.messages.first?.id
      return
    }
    focusedMessage = MessageFocus(botId: botId, messageId: messageId)
  }
  /// Makes any open-at-message still loading obsolete, as a newer open or find moving to a loaded
  /// message does. A window it asked for and has not applied is dropped: the window before it comes
  /// back, and its read, still on the way, is refused.
  func cancelOpeningAtMessage() {
    openRequests += 1
    guard let requested = requestedWindow else { return }
    requestedWindow = nil
    // Only the selection and account that asked for it, so matching message IDs alone never roll back.
    guard requested.selection == selections, requested.account == scope, historyStarts[requested.botId] == requested.start else { return }
    historyStarts[requested.botId] = requested.previous
    windowGeneration += 1
  }
}

/// Why an opened tool call still shows its preview, as the web's `ToolCallNote`.
enum ToolCallLoad: Error, Equatable {
  case loading, offline, gone, failed
  var note: String {
    switch self {
    case .loading: "Loading the full details…"
    case .offline: "Can't reach the server, so this is a preview. The full details load when you reconnect."
    case .gone: "The full details are no longer available. This is a preview."
    case .failed: "Couldn't load the full details. This is a preview."
    }
  }
  var retryable: Bool { self == .offline || self == .failed }
}

/// Settled tool calls a conversation read sent as previews (`ToolCall.compacted`), read whole the first time someone
/// opens one and kept for this account's session, so opening it again reads nothing. Keyed by assistant, message and
/// call, since a provider may reuse a call ID across turns. A failed read is forgotten, so opening it again retries.
struct ToolCallDetailCache {
  struct Key: Hashable {
    var botId: String
    var messageId: String
    var callId: String
  }
  /// The account generation the calls were read for. Another one starts the cache over.
  var generation: UUID?
  var whole: [Key: ToolCall] = [:]
  var reads: [Key: Task<ToolCall, Error>] = [:]
}

// Reading a previewed tool call whole, as the web's conversation/tool-call-details.ts.
extension AppStore {
  /// The call already read whole for this account, if any. Views read it as they draw, so it changes nothing.
  func knownToolCall(botId: String, messageId: String, callId: String) -> ToolCall? {
    guard toolCallDetails.generation == generation else { return nil }
    return toolCallDetails.whole[.init(botId: botId, messageId: messageId, callId: callId)]
  }
  /// Reads one call whole, once per session. Views opening it at the same time share the read.
  func wholeToolCall(botId: String, messageId: String, callId: String) async throws -> ToolCall {
    let key = ToolCallDetailCache.Key(botId: botId, messageId: messageId, callId: callId)
    if toolCallDetails.generation != generation { toolCallDetails = ToolCallDetailCache(generation: generation) }
    // A call read by its ID alone is not kept: a later turn may reuse the ID.
    let saved = Message.savedId(messageId)
    if saved != nil, let known = toolCallDetails.whole[key] { return known }
    if let read = toolCallDetails.reads[key] { return try await read.value }
    guard let api else { throw ToolCallLoad.failed }
    let made = generation
    let query = saved.map { "?messageId=\(APIClient.component($0))" } ?? ""
    let path = "/bots/\(APIClient.component(botId))/tool-calls/\(APIClient.component(callId))\(query)"
    let read = Task { @MainActor () throws -> ToolCall in try await api.get(path) }
    toolCallDetails.reads[key] = read
    defer { if generation == made { toolCallDetails.reads[key] = nil } }
    let call = try await read.value
    if saved != nil, generation == made { toolCallDetails.whole[key] = call }
    return call
  }
  /// What an opened call shows: the call read whole, or why it still shows its preview. Nil when there is nothing to
  /// read: the call arrived whole, or nothing names the chat or message it is saved in.
  func openToolCall(_ call: ToolCall, messageId: String?, botId: String? = nil) async -> Result<ToolCall, ToolCallLoad>? {
    guard call.compacted == true, let messageId, let botId = botId ?? selectedBotId else { return nil }
    do {
      return .success(try await wholeToolCall(botId: botId, messageId: messageId, callId: call.id))
    } catch let error as APIError where error.status == 404 {
      return .failure(.gone)
    } catch let error as APIError where error.code == "CONNECTION_UNAVAILABLE" {
      // The client's word for a read that never reached the server (`APIClient.unreachable`).
      return .failure(.offline)
    } catch {
      return .failure(.failed)
    }
  }
  /// The call to show for a row before or without opening it: the copy read whole this session, else as sent.
  func shownToolCall(_ call: ToolCall, messageId: String?, botId: String? = nil) -> ToolCall {
    guard call.compacted == true, let messageId, let botId = botId ?? selectedBotId else { return call }
    return knownToolCall(botId: botId, messageId: messageId, callId: call.id) ?? call
  }
}
