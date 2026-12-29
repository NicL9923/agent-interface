import SwiftUI
import UniformTypeIdentifiers

/// Identifiers and payloads for secondary iPadOS windows (`openWindow`).
enum WindowID {
  static let computer = "computer"
  static let conversation = "conversation"
}

struct ComputerWindowRequest: Codable, Hashable {
  var take = false
}

/// Secondary window hosting the household Computer screen side-by-side with a chat on iPadOS.
struct ComputerWindowView: View {
  var request: ComputerWindowRequest
  @Environment(AppStore.self) private var store
  @Environment(\.colorScheme) private var scheme
  var body: some View {
    NavigationStack {
      if store.bootstrap != nil && !store.sessionExpired {
        ComputerView(take: request.take)
      } else {
        ContentUnavailableView(
          "Sign in to view Computer",
          systemImage: "desktopcomputer",
          description: Text("Sign in to your household in the main WildBots window to access the shared computer.")
        )
        .navigationTitle("Computer")
        .navigationBarTitleDisplayMode(.inline)
      }
    }
    .background(Palette.surface(scheme))
  }
}

/// Persisted per-scope draft and unconfirmed send state for a secondary iPad conversation window,
/// stored apart from the main window's draft key so two windows on the same assistant never clash.
struct SecondaryChatDraftState: Codable, Equatable {
  var draft: String
  var pending: PendingSubmission?
  var pendingDraftText: String?
}

/// Lightweight, independent state for a secondary iPad conversation window so it can show and
/// reply to another assistant side-by-side without clobbering the main window's selected chat.
/// Reuses the original `PendingSubmission.requestId` across retries and preserves edits made while
/// a send is in flight.
@MainActor @Observable final class SecondaryChatModel {
  let botId: String
  var conversation: Conversation?
  var needsReview: Bool {
    conversation?.attention?.isEmpty == false || conversation?.confirmations?.isEmpty == false
  }
  var draft = "" {
    didSet {
      guard !restoringState, draft != oldValue else { return }
      scheduleDraftSave()
    }
  }
  var pending: PendingSubmission?
  /// Original untrimmed draft text captured at send time so reconciliation clears the draft cleanly
  /// even when it had leading/trailing whitespace, while preserving any later user edit.
  private(set) var pendingDraftText: String?
  var loading = false
  var sending = false
  /// Send/receipt feedback kept separate from `loadError` so a successful poll never clears a refusal reason.
  var sendError: String?
  /// Latest conversation refresh failure.
  var loadError: String?
  /// Combined display error for callers that check whether either channel has a message.
  var error: String? { sendError ?? loadError }
  /// Whether the user has reviewed the last actions of an interrupted turn in this window.
  var interruptionReviewed = false
  /// Whether this window's latest conversation load failed, independent of the main window's selected bot.
  private(set) var readFailed = false
  /// Weak reference to the household store so `connected` reflects live `householdReachable` changes.
  @ObservationIgnored weak var store: AppStore?
  /// Per-window connection health combining the household's reachability with this window's latest load result.
  var connected: Bool { (store?.householdReachable ?? false) && !readFailed }
  var activity: ActivityState { !connected ? .disconnected : (conversation?.activity.state ?? .idle) }
  var sendAwaitsReview: Bool { activity == .interrupted && !interruptionReviewed }
  var canSend: Bool {
    !sending && pending == nil && connected && !sendAwaitsReview
      && !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }
  /// The window's own haptics for its sends: the main window's store haptics would buzz for both.
  private(set) var haptic: HapticEvent?
  @ObservationIgnored private var hapticCount = 0
  /// The ETag of the conversation shown, so an unchanged poll is neither decoded nor redrawn.
  @ObservationIgnored private var applied: String?
  @ObservationIgnored private var loadGeneration = 0
  @ObservationIgnored var defaults: UserDefaults = .standard
  @ObservationIgnored var draftSaveDelay: Duration = .milliseconds(200)
  @ObservationIgnored var now: () -> ContinuousClock.Instant = { .now }
  @ObservationIgnored var sleep: (Duration) async throws -> Void = { try await Task.sleep(for: $0) }
  @ObservationIgnored private var persistedScope: String?
  @ObservationIgnored private var restoringState = false
  @ObservationIgnored private var draftSaveTask: Task<Void, Never>?
  @ObservationIgnored private(set) var streamHeardAt: ContinuousClock.Instant?
  @ObservationIgnored private var streamPingInterval: Duration = SSESupport.legacyPingInterval
  @ObservationIgnored private var lastLoadedAt: ContinuousClock.Instant?
  @ObservationIgnored private var refreshing = false
  @ObservationIgnored private var refreshAgain = false
  @ObservationIgnored private var pauseTask: Task<Void, Error>?

  static let fallbackActiveInterval: Duration = .seconds(5)
  static let fallbackIdleInterval: Duration = .seconds(30)
  /// The least time between reads that change notices ask for. The server sends a notice every
  /// second while a reply is written, and each read brings the whole page.
  static let noticeSpacing: Duration = .seconds(3)

  init(botId: String) { self.botId = botId }

  static func storageKey(scope: String, botId: String) -> String {
    "native.\(scope).\(AppStore.StorageKind.secondaryDraft.rawValue).\(botId)"
  }

  static func clearAll(forScope scope: String?, defaults: UserDefaults = .standard) {
    guard let scope, !scope.isEmpty else { return }
    let prefix = "native.\(scope).\(AppStore.StorageKind.secondaryDraft.rawValue)."
    for key in defaults.dictionaryRepresentation().keys where key.hasPrefix(prefix) {
      defaults.removeObject(forKey: key)
    }
  }

  var effectiveStreamSilence: Duration {
    SSESupport.silenceTimeout(pingInterval: streamPingInterval)
  }

  var streamingChanges: Bool {
    guard let heard = streamHeardAt else { return false }
    return now() - heard < effectiveStreamSilence
  }

  var nextPollInterval: Duration {
    // The stream says nothing about a send the server may never have received.
    if pending != nil { return Self.fallbackActiveInterval }
    if streamingChanges { return AppStore.streamFallbackInterval }
    if conversation?.activity.state.active == true { return Self.fallbackActiveInterval }
    return Self.fallbackIdleInterval
  }

  func attach(_ store: AppStore) {
    self.store = store
    restoreStateIfNeeded(for: store)
  }

  private func restoreStateIfNeeded(for store: AppStore) {
    guard let scope = store.scope else { return }
    guard persistedScope != scope else { return }
    // Another account signed in: nothing typed under the last one carries over.
    if persistedScope != nil { reset() }
    persistedScope = scope
    let key = Self.storageKey(scope: scope, botId: botId)
    guard let data = defaults.data(forKey: key),
      let saved = try? JSONDecoder().decode(SecondaryChatDraftState.self, from: data)
    else { return }
    restoringState = true
    defer { restoringState = false }
    if draft.isEmpty { draft = saved.draft }
    if pending == nil {
      pending = saved.pending
      pendingDraftText = saved.pendingDraftText
    }
  }

  private func scheduleDraftSave() {
    draftSaveTask?.cancel()
    let delay = draftSaveDelay
    draftSaveTask = Task { [weak self] in
      if delay > .zero {
        try? await Task.sleep(for: delay)
      }
      guard !Task.isCancelled, let self else { return }
      self.draftSaveTask = nil
      self.persistState()
    }
  }

  func flushDraftSave() {
    draftSaveTask?.cancel()
    draftSaveTask = nil
    persistState()
  }

  private func persistState() {
    // A window closing after sign-out must not write back the draft that sign-out cleared.
    guard let scope = store?.scope, persistedScope == nil || persistedScope == scope else { return }
    let key = Self.storageKey(scope: scope, botId: botId)
    if draft.isEmpty && pending == nil && pendingDraftText == nil {
      defaults.removeObject(forKey: key)
      return
    }
    let state = SecondaryChatDraftState(draft: draft, pending: pending, pendingDraftText: pendingDraftText)
    if let data = try? JSONEncoder().encode(state) {
      defaults.set(data, forKey: key)
    }
  }

  static func shouldPoll(sceneActive: Bool, deviceOffline: Bool, sessionExpired: Bool) -> Bool {
    sceneActive && !deviceOffline && !sessionExpired
  }

  static func pollKey(scope: String?, botId: String, sceneActive: Bool, deviceOffline: Bool, sessionExpired: Bool) -> String {
    "\(scope ?? ""):\(botId):\(sceneActive):\(!deviceOffline):\(!sessionExpired)"
  }

  private func buzz(_ kind: Haptic) {
    hapticCount += 1
    haptic = HapticEvent(number: hapticCount, kind: kind)
  }

  func reset() {
    draftSaveTask?.cancel()
    draftSaveTask = nil
    restoringState = true
    conversation = nil
    draft = ""
    pending = nil
    pendingDraftText = nil
    restoringState = false
    persistedScope = nil
    sendError = nil
    loadError = nil
    interruptionReviewed = false
    readFailed = false
    sending = false
    loading = false
    applied = nil
    loadGeneration += 1
    streamHeardAt = nil
    streamPingInterval = SSESupport.legacyPingInterval
    lastLoadedAt = nil
  }

  func load(using store: AppStore) async {
    self.store = store
    restoreStateIfNeeded(for: store)
    loadGeneration += 1
    let gen = loadGeneration
    guard let api = store.api, store.scope != nil, !store.sessionExpired else {
      conversation = nil
      loading = false
      return
    }
    let scope = store.scope
    let startedToken = api.token
    loading = conversation == nil
    defer { if gen == loadGeneration { loading = false } }
    do {
      let since = conversation == nil ? nil : applied
      let response: (value: Conversation?, etag: String?) = try await api.changed(ConversationQuery.openingPath(botId: botId), since: since)
      guard gen == loadGeneration, store.scope == scope, store.api === api, !store.sessionExpired else { return }
      // A 304 or an identical copy leaves the shown conversation alone, so the poll redraws nothing.
      if let fetched = response.value, fetched != conversation {
        conversation = fetched
        if fetched.activity.state != .interrupted { interruptionReviewed = false }
      }
      applied = response.etag
      lastLoadedAt = now()
      if readFailed { readFailed = false }
      if loadError != nil { loadError = nil }
    } catch {
      store.handleSessionExpiryIfCurrent(error, client: api, token: startedToken)
      guard gen == loadGeneration, store.scope == scope, !(error is CancellationError) else { return }
      if !readFailed { readFailed = true }
      loadError = error.localizedDescription
    }
  }

  /// Coalesced refresh triggered by bot stream notices.
  func requestRefresh(using store: AppStore) {
    if refreshing {
      refreshAgain = true
      return
    }
    refreshing = true
    Task { [weak self] in
      guard let self else { return }
      defer { self.refreshing = false }
      repeat {
        self.refreshAgain = false
        _ = await self.reconcilePending(using: store, reloadIfSettled: false)
        await self.load(using: store)
        try? await self.sleep(Self.noticeSpacing)
      } while self.refreshAgain && !Task.isCancelled
    }
  }

  /// Waits out `interval`. False when `wakeLoop` or a cancelled loop ended the wait early.
  private func pause(_ interval: Duration) async -> Bool {
    let sleep = sleep
    let task = Task { try await sleep(interval) }
    pauseTask = task
    defer { pauseTask = nil }
    return await withTaskCancellationHandler {
      (try? await task.value) != nil && !task.isCancelled
    } onCancel: {
      task.cancel()
    }
  }

  /// Ends the loop's wait so it picks its interval again, once a long one no longer fits.
  private func wakeLoop() { pauseTask?.cancel() }

  /// Follows the assistant's SSE event stream while active and falls back to a 2-minute poll while
  /// streaming (or 5 s while running / 30 s while idle if the stream is unavailable).
  func runLoop(using store: AppStore, active: @escaping @MainActor () -> Bool) async {
    attach(store)
    guard active() else { return }
    await reconcilePending(using: store, reloadIfSettled: false)
    await load(using: store)
    let streamTask = Task { [weak self] in
      await self?.watchStream(using: store, active: active)
    }
    defer {
      streamTask.cancel()
      streamHeardAt = nil
      streamPingInterval = SSESupport.legacyPingInterval
    }
    while !Task.isCancelled && active() {
      let waited = await pause(nextPollInterval)
      guard !Task.isCancelled && active() else { return }
      guard waited else { continue }
      if pending == nil, streamingChanges, let last = lastLoadedAt, now() - last < AppStore.streamFallbackInterval {
        continue
      }
      await reconcilePending(using: store, reloadIfSettled: false)
      await load(using: store)
    }
  }

  private func watchStream(using store: AppStore, active: @escaping @MainActor () -> Bool) async {
    var failures = 0
    var opened = false
    while !Task.isCancelled && active() {
      guard let api = store.api, let scope = store.scope, !store.sessionExpired else { return }
      var live = false
      do {
        let stream = try await api.events("/api/bots/\(APIClient.component(botId))/events?ping=10&state=1")
        guard !Task.isCancelled, store.scope == scope, store.api === api, active() else {
          stream.task.cancel()
          return
        }
        let openedAt = now()
        streamHeardAt = openedAt
        // Opening says nothing about what changed before it, so a reconnect reads once.
        let justLoaded = lastLoadedAt.map { openedAt - $0 < AppStore.connectRefreshDedupeWindow } ?? false
        if opened || !justLoaded { requestRefresh(using: store) }
        opened = true
        live = true
        var recovered = false
        let watchdog = SSESilenceWatchdog(
          timeout: effectiveStreamSilence,
          clock: now
        ) { [weak self] in
          stream.task.cancel()
          self?.streamHeardAt = nil
        }
        defer { watchdog.stop() }
        var parser = SSEFrameParser()
        for try await line in stream.lines {
          guard !Task.isCancelled, store.scope == scope, store.api === api, active() else {
            stream.task.cancel()
            return
          }
          let heardAt = now()
          streamHeardAt = heardAt
          watchdog.heard()
          guard let frame = parser.feed(line) else { continue }
          switch frame {
          case .ping(let seconds):
            if let seconds {
              streamPingInterval = .seconds(seconds)
              watchdog.updateTimeout(effectiveStreamSilence)
            }
          case .data(let event, _, _):
            if event != "state" && event != "queue" {
              requestRefresh(using: store)
            }
          }
          if !recovered, SSESupport.shouldResetFailures(
            openedAt: openedAt,
            now: heardAt,
            pingInterval: streamPingInterval
          ) {
            recovered = true
            failures = 0
          }
        }
      } catch {}
      streamHeardAt = nil
      streamPingInterval = SSESupport.legacyPingInterval
      guard !Task.isCancelled, !store.sessionExpired, active() else { return }
      // Only a stream that was live left a long wait behind. Waking for every failed attempt would
      // restart the wait each time and the fallback read would never come.
      if live { wakeLoop() }
      failures += 1
      try? await SSESupport.sleep(failures: failures)
    }
  }

  /// Retries one specific uncertain submission by its original `requestId`. Never falls through
  /// to the new-send path if reconciliation already confirmed and cleared `pending`.
  func retryPending(requestId: String, using store: AppStore) async {
    await send(using: store, retryRequestId: requestId)
  }

  func send(using store: AppStore, retryRequestId: String? = nil) async {
    self.store = store
    restoreStateIfNeeded(for: store)
    guard !sending, let api = store.api, connected, !store.sessionExpired else { return }
    let scope = store.scope
    let startedToken = api.token
    let submission: PendingSubmission
    let submittedText: String
    if let retryRequestId {
      guard var existing = pending, existing.requestId == retryRequestId else { return }
      existing.reviewedUncertain = true
      submission = existing
      submittedText = pendingDraftText ?? existing.text
      pending = existing
    } else {
      guard canSend else { return }
      let trimmed = draft.trimmingCharacters(in: .whitespacesAndNewlines)
      submittedText = draft
      pendingDraftText = draft
      submission = PendingSubmission(
        requestId: UUID().uuidString.lowercased(),
        botId: botId,
        text: trimmed,
        attachments: [],
        reviewedInterruption: interruptionReviewed,
        draftBaseRevision: 0
      )
      pending = submission
    }
    flushDraftSave()
    sending = true
    sendError = nil
    defer { sending = false }
    do {
      let receipt: Receipt = try await api.write("/bots/\(APIClient.component(botId))/messages", submission)
      guard store.scope == scope, store.api === api else { return }
      applyReceipt(receipt, submittedText: submittedText)
      // A stop phrase is accepted without a turn; only a refusal is a failure.
      if receipt.admitted {
        interruptionReviewed = false
        buzz(.sent)
      } else if !["accepted", "uncertain"].contains(receipt.status) {
        buzz(.failed)
      }
      await load(using: store)
    } catch {
      store.handleSessionExpiryIfCurrent(error, client: api, token: startedToken)
      guard store.scope == scope, store.api === api else { return }
      if SubmissionWriteOutcome.isDefinitiveRefusal(error), let failure = error as? APIError {
        let originalDraft = pendingDraftText ?? submission.text
        restoringState = true
        pending = nil
        pendingDraftText = nil
        if draft.isEmpty { draft = originalDraft }
        restoringState = false
        flushDraftSave()
        sendError = failure.message
        buzz(.failed)
      } else {
        // Keep `pending` with its original `requestId` so Retry / status check never delivers twice.
        flushDraftSave()
        wakeLoop()
        sendError = "Checking whether the assistant accepted this message. The original request ID is preserved."
      }
    }
  }

  /// Checks the server receipt for an uncertain submission without resending.
  /// Returns `true` when the pending submission settled.
  @discardableResult func reconcilePending(using store: AppStore, reloadIfSettled: Bool = true) async -> Bool {
    self.store = store
    restoreStateIfNeeded(for: store)
    guard !sending, let existing = pending, let api = store.api, !store.sessionExpired else { return false }
    let scope = store.scope
    let originalDraft = pendingDraftText ?? existing.text
    do {
      let receipt: Receipt = try await api.get("/submissions/\(APIClient.component(existing.requestId))")
      guard store.scope == scope, store.api === api, pending?.requestId == existing.requestId else { return false }
      applyReceipt(receipt, submittedText: originalDraft)
      let settled = pending == nil
      if settled && reloadIfSettled { await load(using: store) }
      return settled
    } catch {
      // Leave `pending` intact so the next poll or explicit Retry keeps the original requestId.
      return false
    }
  }

  private func applyReceipt(_ receipt: Receipt, submittedText: String) {
    if receipt.status == "uncertain" {
      // Non-terminal: keep `pending` with its original `requestId` until confirmed or explicitly retried.
      flushDraftSave()
      wakeLoop()
      sendError = receipt.message ?? "Checking whether the assistant accepted this message. The original request ID is preserved."
      return
    }
    let originalDraft = pendingDraftText ?? submittedText
    restoringState = true
    pending = nil
    pendingDraftText = nil
    if receipt.admitted {
      if draft == originalDraft { draft = "" }
      sendError = nil
    } else {
      let fallback = receipt.status == "interrupted"
        ? "This submission was interrupted. Review its last actions before trying again."
        : "The assistant did not accept this message."
      sendError = receipt.message.flatMap { $0.isEmpty ? nil : $0 } ?? fallback
      if draft.isEmpty { draft = originalDraft }
    }
    restoringState = false
    flushDraftSave()
  }

  /// Reconciles with the server once before discarding an unconfirmed send, so a message the
  /// server already admitted clears cleanly without putting its text back in the draft box.
  func discardPending(using store: AppStore) async {
    self.store = store
    restoreStateIfNeeded(for: store)
    await reconcilePending(using: store)
    guard pending != nil else { return }
    discardPending()
  }

  func discardPending() {
    restoringState = true
    if let text = pendingDraftText ?? pending?.text, draft.isEmpty { draft = text }
    pending = nil
    pendingDraftText = nil
    sendError = nil
    restoringState = false
    // The text went back to the draft box, so it is saved as a draft.
    flushDraftSave()
  }
}

/// Identity-equatable relay for opening managed files inside a secondary iPadOS window.
/// Holding one closure for the window's lifetime avoids invalidating every `FileAttachmentView`
/// whenever `SecondaryConversationWindow.body` re-evaluates.
struct SecondaryFileOpenRelay: Equatable, Sendable {
  final class Box: @unchecked Sendable {
    @MainActor var open: (@MainActor (FileRef, String) -> Void)?
    nonisolated init() {}
  }
  let box: Box
  let open: @MainActor @Sendable (FileRef, String) -> Void
  nonisolated init() {
    let box = Box()
    self.box = box
    open = { [weak box] file, sourceId in box?.open?(file, sourceId) }
  }
  nonisolated static func == (lhs: Self, rhs: Self) -> Bool { lhs.box === rhs.box }
}

/// Secondary iPadOS window showing an assistant's conversation side-by-side in Stage Manager / Split View.
struct SecondaryConversationWindow: View {
  var botId: String
  @Environment(AppStore.self) private var store
  @Environment(\.colorScheme) private var scheme
  @Environment(\.scenePhase) private var scenePhase
  @State private var model: SecondaryChatModel
  @State private var previewFile: PreviewFile?
  @State private var fileOpenRelay = SecondaryFileOpenRelay()

  init(botId: String) {
    self.botId = botId
    _model = State(initialValue: SecondaryChatModel(botId: botId))
  }

  private var bot: Bot? { store.knownBot(botId) }

  var body: some View {
    NavigationStack {
      if let bot, store.bootstrap != nil, !store.sessionExpired {
        VStack(spacing: 0) {
          if let sendError = model.sendError {
            ErrorBanner(message: sendError, dismiss: { model.sendError = nil })
              .padding(.horizontal).padding(.top, 8)
              .accessibilityIdentifier("secondarySendError")
          }
          if let loadError = model.loadError {
            HStack(spacing: 8) {
              ErrorBanner(message: loadError, dismiss: { model.loadError = nil })
              Button("Refresh") { Task { await model.load(using: store) } }
                .font(.footnote.weight(.semibold))
                .buttonStyle(.bordered)
                .accessibilityIdentifier("secondaryRefreshRetry")
            }
            .padding(.horizontal).padding(.top, 8)
            .accessibilityIdentifier("secondaryLoadError")
          }
          if model.activity == .interrupted {
            Toggle("I've reviewed the task's last actions.", isOn: $model.interruptionReviewed)
              .toggleStyle(CheckboxStyle())
              .font(.subheadline)
              .padding(10)
              .background(Palette.raised(scheme), in: RoundedRectangle(cornerRadius: 10))
              .overlay(RoundedRectangle(cornerRadius: 10).stroke(Palette.line, lineWidth: 1))
              .padding(.horizontal).padding(.top, 8)
              .accessibilityIdentifier("secondaryInterruptionReview")
          }
          if let pending = model.pending, !model.sending {
            HStack(spacing: 10) {
              Text("Last message not confirmed yet.")
                .font(.caption).foregroundStyle(Palette.attention)
              Spacer()
              Button { Task { await model.reconcilePending(using: store) } } label: {
                Text("Check").font(.caption).frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
              }
              Button {
                let requestId = pending.requestId
                Task { await model.retryPending(requestId: requestId, using: store) }
              } label: {
                Text("Retry").font(.caption.weight(.semibold)).frame(minWidth: 44, minHeight: 44)
                  .contentShape(Rectangle())
              }
              Button(role: .destructive) { Task { await model.discardPending(using: store) } } label: {
                Text("Discard").font(.caption).modifier(DangerInk()).frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
              }
            }
            .padding(.horizontal, 16)
          }
          ScrollViewReader { proxy in
            conversationScroll(bot: bot, proxy: proxy)
          }
          composer(bot: bot)
        }
        .background(Palette.surface(scheme))
        .navigationTitle(bot.name)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
          ToolbarItem(placement: .topBarTrailing) {
            Button { Task { await model.load(using: store) } } label: { Image(systemName: "arrow.clockwise") }
              .accessibilityLabel("Refresh")
          }
        }
        .storeHaptics(model.haptic)
        .sheet(item: $previewFile, onDismiss: { previewFile = nil }) { file in
          FilePreview(file: file).ignoresSafeArea()
        }
        .onAppear {
          model.attach(store)
          configureFileOpenRelay()
        }
        .onDisappear {
          model.flushDraftSave()
          fileOpenRelay.box.open = nil
        }
        .task(id: SecondaryChatModel.pollKey(
          scope: store.scope,
          botId: botId,
          sceneActive: scenePhase == .active,
          deviceOffline: store.deviceOffline,
          sessionExpired: store.sessionExpired
        )) {
          await model.runLoop(using: store) {
            SecondaryChatModel.shouldPoll(
              sceneActive: scenePhase == .active,
              deviceOffline: store.deviceOffline,
              sessionExpired: store.sessionExpired
            )
          }
        }
      } else {
        ContentUnavailableView(
          store.bootstrap == nil ? "Sign in to WildBots" : "Assistant unavailable",
          systemImage: "bubble.left.and.bubble.right",
          description: Text(store.bootstrap == nil
            ? "Sign in in the main WildBots window to view this conversation."
            : "This assistant is no longer available in your household.")
        )
        .navigationTitle("Assistant")
        .navigationBarTitleDisplayMode(.inline)
      }
    }
    .onChange(of: store.scope) { _, _ in
      model.reset()
      previewFile = nil
    }
  }

  private func configureFileOpenRelay() {
    // Capture only file-opening dependencies so the relay never retains this window or itself.
    let relay = fileOpenRelay.box
    let store = store
    let model = model
    let previewBinding = $previewFile
    relay.open = { [weak model] file, sourceId in
      guard let model else { return }
      Self.openLocalFile(file, sourceId: sourceId, store: store, model: model) { previewBinding.wrappedValue = $0 }
    }
  }

  private func conversationScroll(bot: Bot, proxy: ScrollViewProxy) -> some View {
    configureFileOpenRelay()
    return ScrollView {
      LazyVStack(alignment: .leading, spacing: 14) {
        if model.loading && model.conversation == nil {
          ProgressView("Opening \(bot.name)…").frame(maxWidth: .infinity).padding(32)
        } else {
          let messages = (model.conversation?.messages ?? []).filter(\.isConversationVisible)
          if messages.isEmpty && !model.needsReview {
            Text("No messages yet.").font(.footnote).foregroundStyle(Palette.muted).frame(maxWidth: .infinity).padding(24)
          }
          ForEach(messages) { messageRow($0) }
          pendingActions(bot: bot)
        }
        Color.clear.frame(height: 1).id("secondary-end")
      }
      .padding(16)
      .frame(maxWidth: 752).frame(maxWidth: .infinity)
    }
    .environment(\.openManagedFile, fileOpenRelay.open)
    .environment(\.transcriptConnected, model.connected)
    .onChange(of: model.conversation?.messages.last?.id) { _, _ in
      proxy.scrollTo("secondary-end", anchor: .bottom)
    }
    .safeAreaInset(edge: .bottom) {
      if model.needsReview {
        Button("Needs your help. Review", systemImage: "arrow.down.circle") {
          proxy.scrollTo("secondary-end", anchor: .bottom)
        }
        .frame(maxWidth: .infinity, minHeight: 44).background(.regularMaterial)
      }
    }
  }

  @ViewBuilder private func pendingActions(bot: Bot) -> some View {
    ForEach(model.conversation?.attention ?? []) { request in
      AttentionView(
        request: request,
        botId: bot.id,
        isConnected: model.connected,
        refresh: { await model.load(using: store) },
        reportError: { model.sendError = $0.localizedDescription },
        clearError: { model.sendError = nil }
      )
    }
    ForEach(model.conversation?.confirmations ?? []) { confirmation in
      ActionConfirmationCardView(
        confirmation: confirmation, pending: { model.conversation?.confirmations?.contains(confirmation) == true },
        disabled: !model.connected,
        onDone: { Task { await model.load(using: store) } }
      )
      .padding(14)
      .background(Palette.raised(scheme), in: RoundedRectangle(cornerRadius: 16))
    }
  }

  private func messageRow(_ message: Message) -> some View {
    VStack(alignment: message.role == "user" ? .trailing : .leading, spacing: 4) {
      if message.isReply {
        let source = OutputSource(scope: store.publishableScope ?? "", botId: botId)
        ReplyContentView(message: message, outputSource: source)
          .padding(12)
          .background(Palette.raised(scheme), in: RoundedRectangle(cornerRadius: 14))
          .draggable(message.text)
      } else {
        Text(message.text)
          .padding(.horizontal, 14).padding(.vertical, 10)
          .background(Palette.accentSoft, in: RoundedRectangle(cornerRadius: 16))
      }
      ForEach(message.files ?? []) { FileAttachmentView(file: $0) }
    }
    .frame(maxWidth: .infinity, alignment: message.role == "user" ? .trailing : .leading)
    .id(message.id)
  }

  private static func openLocalFile(
    _ file: FileRef,
    sourceId: String,
    store: AppStore,
    model: SecondaryChatModel,
    setPreview: @escaping @MainActor (PreviewFile) -> Void
  ) {
    guard let api = store.api, let scope = store.scope, !store.sessionExpired else { return }
    Task { [weak model] in
      do {
        let data = try await api.file("/api/files/\(APIClient.component(file.id))")
        guard store.scope == scope, store.api === api, !store.sessionExpired else { return }
        // The file can be large; it is written away from the main actor.
        let url = try await AppStore.writePreview(data, named: file.name)
        guard store.scope == scope, store.api === api, !store.sessionExpired else {
          try? FileManager.default.removeItem(at: url.deletingLastPathComponent())
          return
        }
        setPreview(PreviewFile(url: url, sourceId: sourceId))
      } catch {
        if store.scope == scope { model?.loadError = error.localizedDescription }
      }
    }
  }

  private func composer(bot: Bot) -> some View {
    HStack(alignment: .bottom, spacing: 8) {
      HintField("Message \(bot.name)…", text: $model.draft, axis: .vertical)
        .lineLimit(1...4)
        .padding(.horizontal, 12).padding(.vertical, 10)
        .disabled(model.sending || model.pending != nil)
        .onSubmit { Task { await model.send(using: store) } }
      let canSend = model.canSend
      Button { Task { await model.send(using: store) } } label: {
        Group {
          if model.sending { ProgressView().tint(Palette.muted) }
          else { Image(systemName: "arrow.up").font(.body.weight(.semibold)) }
        }
        .frame(width: 44, height: 44)
        .foregroundStyle(canSend ? Palette.raised(scheme) : Palette.muted)
        .background(canSend ? Palette.accent : Palette.line, in: Circle())
      }
      .buttonStyle(.plain)
      .disabled(!canSend)
      .accessibilityLabel("Send message")
    }
    .padding(6)
    .glassSurface(RoundedRectangle(cornerRadius: 24, style: .continuous))
    .padding(.horizontal, 12).padding(.vertical, 8)
    .frame(maxWidth: 752).frame(maxWidth: .infinity)
  }
}

/// Transferable wrapper enabling iPadOS Drag-Out (`.draggable`) for authenticated managed files.
/// Fetches file bytes on demand through the signed-in `APIClient` only while the initiating account
/// scope and API client still match, advertises concrete UTTypes, and expires staged temporary copies.
struct DraggableManagedFile: Transferable, Sendable {
  let fileId: String
  let name: String
  let contentType: UTType
  let fetch: @Sendable () async throws -> Data
  let isStillAuthorized: @Sendable () async -> Bool

  @MainActor static func make(file: FileRef, store: AppStore?) -> DraggableManagedFile? {
    guard let store, let api = store.api, let scope = store.scope, !store.sessionExpired else { return nil }
    let type = UTType(mimeType: file.mime)
      ?? UTType(filenameExtension: URL(fileURLWithPath: file.name).pathExtension)
      ?? .data
    let fileId = file.id
    let checkAuthorized: @Sendable () async -> Bool = {
      await MainActor.run { store.scope == scope && store.api === api && !store.sessionExpired }
    }
    return DraggableManagedFile(
      fileId: fileId,
      name: file.name,
      contentType: type,
      fetch: {
        try await Task { @MainActor in
          guard store.scope == scope, store.api === api, !store.sessionExpired else {
            throw APIError(message: "Sign in to drag this file.", status: 401)
          }
          return try await api.file("/api/files/\(APIClient.component(fileId))")
        }.value
      },
      isStillAuthorized: checkAuthorized
    )
  }

  /// Removes staged `drag-*` temporary directories older than `maxAge` seconds (or all when `maxAge == 0`).
  nonisolated static func cleanupTemporaryFiles(maxAge: TimeInterval = 600, now: Date = Date()) {
    let tmp = FileManager.default.temporaryDirectory
    guard let entries = try? FileManager.default.contentsOfDirectory(
      at: tmp,
      includingPropertiesForKeys: [.creationDateKey],
      options: [.skipsHiddenFiles]
    ) else { return }
    for url in entries where url.lastPathComponent.hasPrefix("drag-") {
      if maxAge <= 0 {
        try? FileManager.default.removeItem(at: url)
        continue
      }
      let created = (try? url.resourceValues(forKeys: [.creationDateKey]).creationDate) ?? .distantPast
      if now.timeIntervalSince(created) >= maxAge {
        try? FileManager.default.removeItem(at: url)
      }
    }
  }

  private nonisolated static func stageFile(for item: DraggableManagedFile) async throws -> SentTransferredFile {
    cleanupTemporaryFiles()
    let data = try await item.fetch()
    guard await item.isStillAuthorized() else {
      throw APIError(message: "Account changed before drag completed.", status: 401)
    }
    let directory = FileManager.default.temporaryDirectory
      .appendingPathComponent("drag-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    let safeName = URL(fileURLWithPath: item.name).lastPathComponent
    let url = directory.appendingPathComponent(safeName.isEmpty ? "Attachment" : safeName)
    try data.write(to: url, options: [.atomic, .completeFileProtection])
    return SentTransferredFile(url)
  }

  static var transferRepresentation: some TransferRepresentation {
    FileRepresentation(exportedContentType: .pdf) { try await stageFile(for: $0) }
      .exportingCondition { $0.contentType.conforms(to: .pdf) }
    FileRepresentation(exportedContentType: .png) { try await stageFile(for: $0) }
      .exportingCondition { $0.contentType.conforms(to: .png) }
    FileRepresentation(exportedContentType: .jpeg) { try await stageFile(for: $0) }
      .exportingCondition { $0.contentType.conforms(to: .jpeg) }
    FileRepresentation(exportedContentType: .plainText) { try await stageFile(for: $0) }
      .exportingCondition { $0.contentType.conforms(to: .plainText) && !$0.contentType.conforms(to: .json) }
    FileRepresentation(exportedContentType: .json) { try await stageFile(for: $0) }
      .exportingCondition { $0.contentType.conforms(to: .json) }
    FileRepresentation(exportedContentType: .data) { try await stageFile(for: $0) }
  }
}
