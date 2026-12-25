import CryptoKit
import SwiftUI

// The offline library and the chats read ahead of a tap, which fill the same cache.
extension AppStore {
  var offlineURL: URL? {
    guard let api, let token = api.token else { return nil }
    return OfflineLibrary.url(origin: api.baseURL.absoluteString, token: token, root: offlineLibraryRoot)
  }
  func saveOfflineLibrary(immediately: Bool = false) {
    guard !sessionExpired, offlineSavedAt == nil, let bootstrap, let url = offlineURL else { return }
    // An assistant an unconfirmed roster left out keeps its saved chat, and its row for the next launch.
    let allowed = Set(knownBots.map(\.id))
    let ids = Array(recentChats.filter { allowed.contains($0) }.suffix(OfflineLibrary.maximumChats))
    let chats = conversationCache.filter { ids.contains($0.key) }
    let recent = ids.filter { chats[$0] != nil }
    let snapshot = OfflineLibrary(savedAt: Date(), bootstrap: bootstrap, conversations: chats,
      selected: selectedBotId, capturedAt: conversationCapturedAt,
      departed: unconfirmedDepartures.isEmpty ? nil : unconfirmedDepartures,
      recent: recent)
    offlineWriter.replace(snapshot, at: url, immediately: immediately)
  }
  /// A scroll view on screen began or stopped being dragged or decelerating; see `OfflineWritesWaitForScroll`.
  func scrollActivityChanged(_ active: Bool) {
    offlineWriter.scrollChanged(active)
  }
  func clearOfflineLibrary(includingVoice: Bool = true) {
    if let url = offlineURL { offlineWriter.remove(at: url, includingVoice: includingVoice) }
    MarkdownCache.shared.clear()
    ReplyCards.clearCache()
    AuthenticatedImage.clearCaches()
    offlineSavedAt = nil
    restoredRosterAt = nil
  }
  /// Where the composer records for this assistant. A change ends the recording, so it stays the same for
  /// one an unconfirmed roster left out, and goes when a connected roster says it left.
  func voiceRecordingURL(botId: String) -> URL? {
    guard !sessionExpired, knownBot(botId) != nil else { return nil }
    let key = "\(scope ?? ""):\(api?.baseURL.absoluteString ?? ""):\(botId)"
    let token = api?.token
    if let cached = voiceRecordingURLs[key], cached.token == token { return cached.url }
    guard let url = voiceClipURL(botId: botId) else { return nil }
    voiceRecordingURLs[key] = (token, url)
    return url
  }
  /// Where an assistant's recording is kept, listed or not, so one an unconfirmed roster left out is still
  /// deleted when a connected roster says it left.
  func voiceClipURL(botId: String) -> URL? {
    let name = SHA256.hash(data: Data(botId.utf8)).map { String(format: "%02x", $0) }.joined()
    return offlineURL.map { $0.deletingPathExtension().appendingPathExtension(name + ".m4a") }
  }
  // MARK: Chats opened ahead of the tap
  /// Chats read ahead per pass. Reads go one at a time, because the server serializes some of them.
  static let prefetchChats = 3
  /// A chat read or refreshed this recently is not read ahead again.
  static let prefetchFreshness: TimeInterval = 15
  private var canPrefetch: Bool {
    api?.token != nil && bootstrap != nil && !suspended && !sessionExpired && offlineSavedAt == nil
      && !NetworkReachability.shared.offline
  }
  var isPrefetching: Bool { prefetchTask != nil }
  /// The chat is kept in the offline library, so a new one needs room under the same cap.
  private func canCache(_ id: String) -> Bool {
    bootstrap?.bots.contains { $0.id == id } == true
      && (recentChats.contains(id) || recentChats.count < OfflineLibrary.maximumChats)
  }
  /// The chats the person is most likely to tap from home: unread ones, then the latest opened.
  /// The one on screen is read by its own polls.
  var likelyChatIds: [String] {
    let unread = (bootstrap?.bots ?? []).filter { self.unread($0) }.map(\.id)
    var ids: [String] = []
    for id in unread + recentChats.reversed() where id != followedBotId && !ids.contains(id) && canCache(id) {
      ids.append(id)
      if ids.count == Self.prefetchChats { break }
    }
    return ids
  }
  /// Refreshes the saved copy of the likely chats, so opening one shows its latest messages at once.
  /// This only fills the cache `select` reads: it applies no draft, echo, reply or selection.
  func prefetchLikelyChats() {
    guard canPrefetch else { return }
    if prefetchTask != nil { prefetchAgain = true; return }
    let run = UUID(), account = generation
    prefetchRun = run
    prefetchTask = Task { [weak self] in
      repeat {
        guard let self else { return }
        self.prefetchAgain = false
        for id in self.likelyChatIds where self.prefetchDue(id) {
          guard !Task.isCancelled, self.generation == account, self.canPrefetch else { break }
          await self.prefetchConversation(id)
        }
      } while self?.prefetchAgain == true && !Task.isCancelled
      if self?.prefetchRun == run { self?.prefetchTask = nil; self?.prefetchRun = nil }
    }
  }
  func cancelPrefetch() {
    prefetchTask?.cancel(); prefetchTask = nil; prefetchRun = nil; prefetchAgain = false
  }
  /// Another account's chats are not this one's to read ahead.
  func resetPrefetch() {
    cancelPrefetch()
    chatReadAt.removeAll()
  }
  private func prefetchDue(_ id: String) -> Bool {
    chatReadAt[id].map { now() - $0 >= .seconds(Self.prefetchFreshness) } ?? true
  }
  /// Pre-parses a cached conversation's Markdown and reply cards off the main thread so tapping
  /// its row on Home opens with warm caches on Frame 0.
  func prewarmConversation(_ conversation: Conversation) {
    guard Self.shouldHydrateBootSnapshotOnInit else { return }
    let items = MarkdownCache.prewarmItems(for: conversation.messages)
    guard !items.isEmpty else { return }
    Task.detached(priority: .utility) {
      MarkdownCache.shared.prewarm(items: items)
    }
  }

  private func prefetchConversation(_ id: String) async {
    guard let api else { return }
    let account = generation, started = Date()
    // Stamped before the read, so a failing chat is not asked again at once.
    chatReadAt[id] = now()
    // The copy cached for this chat names the body it came from, so an unchanged chat decodes nothing.
    let tag = conversationCache[id] == nil ? nil : appliedConversationTags[id]
    // A failure says nothing the open chat's own reads would not: opening reads again and reports.
    guard let response: (value: Conversation?, etag: String?) = try? await api.changed(
        conversationPath(id, query: "turns=\(Self.historyPageTurns)"), since: tag),
      generation == account, canPrefetch, canCache(id), id != followedBotId, openingBotId != id,
      // Opening or polling it while this read ran left a copy at least as new.
      conversationCapturedAt[id].map({ $0 < started }) ?? true
    else { return }
    if cachedChats.contains(id) { cachedChats.remove(id) }
    conversationCapturedAt[id] = Date()
    if !recentChats.contains(id) { recentChats.insert(id, at: 0) }
    // The body the tagged copy was cached from: nothing to decode, store or warm.
    guard let value = response.value else { return }
    if conversationCache[id] != value {
      conversationCache[id] = value
      saveOfflineLibrary()
    }
    // The cache now holds this body exactly, so opening the chat can skip decoding it again.
    appliedConversationTags[id] = response.etag
    prewarmConversation(value)
  }

  // MARK: Notification service extension prefetch

  /// Keeps the App Group's prefetch config in step with the signed-in server and account.
  func syncNotificationPrefetch(_ bootstrap: Bootstrap?) {
    guard let root = prefetchRoot else { return }
    guard let bootstrap, let api, api.token != nil, !sessionExpired else {
      publishedSurfaces.prefetch = nil
      NotificationPrefetchStore.clear(root: root)
      return
    }
    let config = NotificationPrefetchConfig(
      origin: api.baseURL.absoluteString,
      account: NotificationActions.accountMarker(bootstrap.user.id)
    )
    // Unchanged on nearly every poll; rewriting it would be an App Group file write each time.
    // A cold session expiry clears the folder without this store, so a missing file writes again.
    if config == publishedSurfaces.prefetch,
      let file = NotificationPrefetchStore.configURL(root: root), FileManager.default.fileExists(atPath: file.path) {
      return
    }
    NotificationPrefetchStore.writeConfig(config, root: root)
    publishedSurfaces.prefetch = config
  }

  func clearNotificationPrefetch() {
    guard let root = prefetchRoot else { return }
    publishedSurfaces.prefetch = nil
    NotificationPrefetchStore.clear(root: root)
  }

  /// Drops staged prefetch data only when it belongs to another account, so restoring this
  /// account's disconnected offline library never wipes conversations prefetched while closed.
  func clearOtherAccountPrefetch(_ bootstrap: Bootstrap) {
    guard let root = prefetchRoot else { return }
    let account = NotificationActions.accountMarker(bootstrap.user.id)
    if let existing = NotificationPrefetchStore.readConfig(root: root), existing.account != account {
      publishedSurfaces.prefetch = nil
      NotificationPrefetchStore.clear(root: root)
    }
  }

  func removePrefetchedConversation(_ botId: String) {
    guard let root = prefetchRoot, let bootstrap else { return }
    NotificationPrefetchStore.remove(
      account: NotificationActions.accountMarker(bootstrap.user.id),
      botId: botId,
      root: root
    )
  }

  /// Merges conversations prefetched by the notification service extension into memory so
  /// opening or resuming a chat renders the new message immediately before the network responds.
  /// Reads and decodes on the calling actor; launch, resume and opening a chat use
  /// `absorbPrefetchedConversationsInBackground`, which keeps both off the main actor.
  @discardableResult
  func absorbPrefetchedConversations(only targetBotId: String? = nil) -> Bool {
    guard let target = prefetchAbsorbTarget() else { return false }
    let account = target.account, root = target.root
    let staged = Self.readStagedConversations(
      account: account, root: root, only: targetBotId, knownBots: Set(knownBots.map(\.id)), capturedAt: conversationCapturedAt)
    return absorbStaged(staged, account: account, root: root)
  }
  /// `absorbPrefetchedConversations` with the App Group read and the JSON decode away from the main
  /// actor. What each staged copy is checked against, such as the roster and when each chat was last
  /// read, is checked again on the main actor before anything is applied, since a read may land meanwhile.
  @discardableResult
  func absorbPrefetchedConversationsInBackground(only targetBotId: String? = nil) async -> Bool {
    guard let target = prefetchAbsorbTarget() else { return false }
    let account = target.account, root = target.root, session = generation
    let staged = await Self.readStagedConversationsOffMain(
      account: account, root: root, only: targetBotId, knownBots: Set(knownBots.map(\.id)), capturedAt: conversationCapturedAt)
    guard generation == session, let current = prefetchAbsorbTarget(), current.account == account, current.root == root else { return false }
    return absorbStaged(staged, account: account, root: root)
  }
  private func prefetchAbsorbTarget() -> (account: String, root: URL)? {
    guard !sessionExpired, let root = prefetchRoot, let bootstrap else { return nil }
    return (NotificationActions.accountMarker(bootstrap.user.id), root)
  }
  /// Outcome of reading one staged prefetch off the main actor, keeping "skipped before decoding"
  /// distinct from corrupt JSON so a bot that joins the roster concurrently is never dropped.
  enum StagedDecode: Sendable {
    case decoded(Conversation)
    case skipped
    case invalid
  }
  /// A staged copy and its decode state.
  struct StagedConversation: Sendable {
    var entry: PrefetchedConversation
    var state: StagedDecode
  }
  /// Reads the staged copies and decodes those the roster lists and that are newer than the copy
  /// held, so a stale or departed chat's page is never parsed.
  nonisolated static func readStagedConversations(
    account: String, root: URL, only botId: String?, knownBots: Set<String>, capturedAt: [String: Date]
  ) -> [StagedConversation] {
    let entries = botId.map { NotificationPrefetchStore.read(account: account, botId: $0, root: root).map { [$0] } ?? [] }
      ?? NotificationPrefetchStore.readAll(account: account, root: root)
    return entries.map { entry in
      guard knownBots.contains(entry.botId), entry.fetchedAt > (capturedAt[entry.botId] ?? .distantPast) else {
        return StagedConversation(entry: entry, state: .skipped)
      }
      guard let decoded = try? JSONDecoder().decode(Conversation.self, from: entry.payload) else {
        return StagedConversation(entry: entry, state: .invalid)
      }
      return StagedConversation(entry: entry, state: .decoded(decoded))
    }
  }
  @concurrent nonisolated private static func readStagedConversationsOffMain(
    account: String, root: URL, only botId: String?, knownBots: Set<String>, capturedAt: [String: Date]
  ) async -> sending [StagedConversation] {
    readStagedConversations(account: account, root: root, only: botId, knownBots: knownBots, capturedAt: capturedAt)
  }
  func absorbStaged(_ staged: [StagedConversation], account: String, root: URL) -> Bool {
    guard !staged.isEmpty else { return false }
    var changed = false
    for item in staged {
      let entry = item.entry
      let removeAfter = offlineSavedAt == nil
      guard knownBot(entry.botId) != nil else {
        NotificationPrefetchStore.remove(account: account, botId: entry.botId, root: root)
        continue
      }
      guard entry.fetchedAt > (conversationCapturedAt[entry.botId] ?? .distantPast) else {
        if removeAfter { NotificationPrefetchStore.remove(account: account, botId: entry.botId, root: root) }
        continue
      }
      let decoded: Conversation
      switch item.state {
      case .decoded(let value):
        decoded = value
      case .skipped:
        // The bot joined the roster or its captured time moved back while the read ran off-main;
        // decode it now rather than discarding a valid staged message.
        guard let value = try? JSONDecoder().decode(Conversation.self, from: entry.payload) else {
          NotificationPrefetchStore.remove(account: account, botId: entry.botId, root: root)
          continue
        }
        decoded = value
      case .invalid:
        NotificationPrefetchStore.remove(account: account, botId: entry.botId, root: root)
        continue
      }
      guard decoded.botId == entry.botId else {
        NotificationPrefetchStore.remove(account: account, botId: entry.botId, root: root)
        continue
      }
      let mergedInflight = latestInflight?.botId == entry.botId
      let next = mergedInflight ? (latestInflight?.applying(to: decoded) ?? decoded) : decoded
      conversationCapturedAt[entry.botId] = entry.fetchedAt
      if conversationCache[entry.botId] != next {
        conversationCache[entry.botId] = next
        changed = true
        prewarmConversation(next)
      }
      touchRecentChat(entry.botId)
      var widenedWindow = false
      if selectedBotId == entry.botId {
        widenedWindow = {
          guard let current = conversation, current.botId == entry.botId,
            let currentFirst = current.messages.first?.id,
            !next.messages.contains(where: { $0.id == currentFirst }),
            let currentEarlier = current.earlier, let nextEarlier = next.earlier
          else { return false }
          return currentEarlier < nextEarlier
        }()
        if !widenedWindow {
          if conversation != next {
            conversationChangeChecked = true
            conversation = next
          }
          historyStarts[entry.botId] = next.messages.first?.id
        }
        if cachedChats.contains(entry.botId) { offlineSavedAt = entry.fetchedAt }
      }
      let openingPath = conversationPath(entry.botId, query: "turns=\(Self.historyPageTurns)")
      if !mergedInflight, !widenedWindow, let etag = entry.etag, !etag.isEmpty {
        // The stored copy matches the exact page the notification extension fetched, so the opening
        // read can send If-None-Match and skip re-downloading and decoding on a 304.
        appliedConversationTags[entry.botId] = etag
        api?.seedValidated(path: "/api" + openingPath, etag: etag, data: entry.payload)
      } else {
        invalidateConversationTag(entry.botId)
        api?.clearValidated(path: "/api" + openingPath)
      }
      if removeAfter {
        NotificationPrefetchStore.remove(account: account, botId: entry.botId, root: root)
      }
    }
    if changed { saveOfflineLibrary() }
    return changed
  }
}

/// Tells the store while the scroll view it modifies is dragged or decelerating, so a debounced
/// offline-library write waits for the scroll to settle. A view that leaves mid-scroll still reports
/// the end. Scroll phases arrived in iOS 18; on iOS 17 writes simply keep their debounce.
struct OfflineWritesWaitForScroll: ViewModifier {
  @Environment(AppStore.self) private var store
  @State private var scrolling = false
  func body(content: Content) -> some View {
    if #available(iOS 18.0, *) {
      content
        .onScrollPhaseChange { _, phase in
          let active = phase == .interacting || phase == .decelerating
          guard active != scrolling else { return }
          scrolling = active
          store.scrollActivityChanged(active)
        }
        .onDisappear {
          guard scrolling else { return }
          scrolling = false
          store.scrollActivityChanged(false)
        }
    } else {
      content
    }
  }
}
