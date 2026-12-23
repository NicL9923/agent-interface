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
  var draft = ""
  var pending: PendingSubmission?
  /// Original untrimmed draft text captured at send time so reconciliation clears the draft cleanly
  /// even when it had leading/trailing whitespace, while preserving any later user edit.
  private(set) var pendingDraftText: String?
  var loading = false
  var sending = false
  var error: String?
  /// Whether this window's latest conversation load failed, independent of the main window's selected bot.
  private(set) var readFailed = false
  /// Weak reference to the household store so `connected` reflects live `householdReachable` changes.
  @ObservationIgnored weak var store: AppStore?
  /// Per-window connection health combining the household's reachability with this window's latest load result.
  var connected: Bool { (store?.householdReachable ?? false) && !readFailed }
  /// The window's own haptics for its sends: the main window's store haptics would buzz for both.
  private(set) var haptic: HapticEvent?
  @ObservationIgnored private var hapticCount = 0
  /// The ETag of the conversation shown, so an unchanged poll is neither decoded nor redrawn.
  @ObservationIgnored private var applied: String?

  init(botId: String) { self.botId = botId }

  func attach(_ store: AppStore) { self.store = store }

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
    conversation = nil
    draft = ""
    pending = nil
    pendingDraftText = nil
    error = nil
    readFailed = false
    sending = false
    loading = false
    applied = nil
  }

  func load(using store: AppStore) async {
    self.store = store
    guard let api = store.api, store.scope != nil, !store.sessionExpired else {
      conversation = nil
      return
    }
    let scope = store.scope
    let startedToken = api.token
    loading = conversation == nil
    defer { loading = false }
    do {
      let since = conversation == nil ? nil : applied
      let response: (value: Conversation?, etag: String?) = try await api.changed("/bots/\(APIClient.component(botId))/conversation?turns=20&compactTools=1&livePreviews=1", since: since)
      guard store.scope == scope, store.api === api, !store.sessionExpired else { return }
      // A 304 or an identical copy leaves the shown conversation alone, so the poll redraws nothing.
      if let fetched = response.value, fetched != conversation { conversation = fetched }
      applied = response.etag
      if readFailed { readFailed = false }
      if error != nil { error = nil }
    } catch {
      store.handleSessionExpiryIfCurrent(error, client: api, token: startedToken)
      guard store.scope == scope, !(error is CancellationError) else { return }
      if !readFailed { readFailed = true }
      self.error = error.localizedDescription
    }
  }

  /// Retries one specific uncertain submission by its original `requestId`. Never falls through
  /// to the new-send path if reconciliation already confirmed and cleared `pending`.
  func retryPending(requestId: String, using store: AppStore) async {
    await send(using: store, retryRequestId: requestId)
  }

  func send(using store: AppStore, retryRequestId: String? = nil) async {
    guard !sending, let api = store.api, store.householdReachable, !store.sessionExpired else { return }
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
      guard pending == nil else { return }
      let trimmed = draft.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !trimmed.isEmpty else { return }
      submittedText = draft
      pendingDraftText = draft
      submission = PendingSubmission(
        requestId: UUID().uuidString.lowercased(),
        botId: botId,
        text: trimmed,
        attachments: [],
        reviewedInterruption: false,
        draftBaseRevision: 0
      )
      pending = submission
    }
    sending = true
    error = nil
    defer { sending = false }
    do {
      let receipt: Receipt = try await api.write("/bots/\(APIClient.component(botId))/messages", submission)
      guard store.scope == scope, store.api === api else { return }
      applyReceipt(receipt, submittedText: submittedText)
      // A stop phrase is accepted without a turn; only a refusal is a failure.
      if receipt.admitted { buzz(.sent) } else if !["accepted", "uncertain"].contains(receipt.status) { buzz(.failed) }
      await load(using: store)
    } catch {
      store.handleSessionExpiryIfCurrent(error, client: api, token: startedToken)
      guard store.scope == scope, store.api === api else { return }
      if let failure = error as? APIError, (400..<500).contains(failure.status) {
        let originalDraft = pendingDraftText ?? submission.text
        pending = nil
        pendingDraftText = nil
        if draft.isEmpty { draft = originalDraft }
        self.error = failure.message
        buzz(.failed)
      } else {
        // Keep `pending` with its original `requestId` so Retry / status check never delivers twice.
        self.error = "Checking whether the assistant accepted this message. The original request ID is preserved."
      }
    }
  }

  /// Checks the server receipt for an uncertain submission without resending.
  func reconcilePending(using store: AppStore) async {
    guard !sending, let existing = pending, let api = store.api, !store.sessionExpired else { return }
    let scope = store.scope
    let originalDraft = pendingDraftText ?? existing.text
    do {
      let receipt: Receipt = try await api.get("/submissions/\(APIClient.component(existing.requestId))")
      guard store.scope == scope, store.api === api, pending?.requestId == existing.requestId else { return }
      applyReceipt(receipt, submittedText: originalDraft)
      if pending == nil { await load(using: store) }
    } catch {
      // Leave `pending` intact so the next poll or explicit Retry keeps the original requestId.
    }
  }

  private func applyReceipt(_ receipt: Receipt, submittedText: String) {
    if receipt.status == "uncertain" {
      // Non-terminal: keep `pending` with its original `requestId` until confirmed or explicitly retried.
      error = receipt.message ?? "Checking whether the assistant accepted this message. The original request ID is preserved."
      return
    }
    let originalDraft = pendingDraftText ?? submittedText
    pending = nil
    pendingDraftText = nil
    if receipt.admitted {
      if draft == originalDraft { draft = "" }
      error = nil
    } else {
      if let msg = receipt.message { error = msg }
      if draft.isEmpty { draft = originalDraft }
    }
  }

  func discardPending() {
    if let text = pendingDraftText ?? pending?.text, draft.isEmpty { draft = text }
    pending = nil
    pendingDraftText = nil
    error = nil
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
          if let error = model.error {
            ErrorBanner(message: error, dismiss: { model.error = nil })
              .padding(.horizontal).padding(.top, 8)
          }
          if let pending = model.pending, !model.sending {
            HStack(spacing: 10) {
              Text("Last message not confirmed yet.")
                .font(.caption).foregroundStyle(Palette.attention)
              Spacer()
              Button("Check") { Task { await model.reconcilePending(using: store) } }
                .font(.caption)
              Button("Retry") {
                let requestId = pending.requestId
                Task { await model.retryPending(requestId: requestId, using: store) }
              }
              .font(.caption.weight(.semibold))
              Button("Discard", role: .destructive) { model.discardPending() }
                .font(.caption)
            }
            .padding(.horizontal, 16).padding(.vertical, 8)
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
        .onAppear { model.attach(store) }
        .task(id: SecondaryChatModel.pollKey(
          scope: store.scope,
          botId: botId,
          sceneActive: scenePhase == .active,
          deviceOffline: store.deviceOffline,
          sessionExpired: store.sessionExpired
        )) {
          model.attach(store)
          guard SecondaryChatModel.shouldPoll(
            sceneActive: scenePhase == .active,
            deviceOffline: store.deviceOffline,
            sessionExpired: store.sessionExpired
          ) else { return }
          await model.reconcilePending(using: store)
          await model.load(using: store)
          while !Task.isCancelled && SecondaryChatModel.shouldPoll(
            sceneActive: scenePhase == .active,
            deviceOffline: store.deviceOffline,
            sessionExpired: store.sessionExpired
          ) {
            // Timer: secondary window refresh interval while active.
            try? await Task.sleep(for: .seconds(5))
            if !Task.isCancelled && SecondaryChatModel.shouldPoll(
              sceneActive: scenePhase == .active,
              deviceOffline: store.deviceOffline,
              sessionExpired: store.sessionExpired
            ) {
              await model.reconcilePending(using: store)
              await model.load(using: store)
            }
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

  private func conversationScroll(bot: Bot, proxy: ScrollViewProxy) -> some View {
    // Refilled in place each render: the relay's closure identity never changes, so FileAttachmentView isn't invalidated.
    let relay = fileOpenRelay.box
    relay.open = { file, sourceId in openLocalFile(file, sourceId: sourceId) }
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
      AttentionView(request: request, botId: bot.id)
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
        MarkdownView(text: message.text)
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

  private func openLocalFile(_ file: FileRef, sourceId: String) {
    guard let api = store.api, let scope = store.scope, !store.sessionExpired else { return }
    Task {
      do {
        let data = try await api.file("/api/files/\(APIClient.component(file.id))")
        guard store.scope == scope, store.api === api, !store.sessionExpired else { return }
        // The file can be large; it is written away from the main actor.
        let url = try await AppStore.writePreview(data, named: file.name)
        guard store.scope == scope, store.api === api, !store.sessionExpired else {
          try? FileManager.default.removeItem(at: url.deletingLastPathComponent())
          return
        }
        previewFile = PreviewFile(url: url, sourceId: sourceId)
      } catch {
        if store.scope == scope { model.error = error.localizedDescription }
      }
    }
  }

  private func composer(bot: Bot) -> some View {
    HStack(alignment: .bottom, spacing: 8) {
      TextField("Message \(bot.name)…", text: $model.draft, axis: .vertical)
        .lineLimit(1...4)
        .padding(.horizontal, 12).padding(.vertical, 10)
        .disabled(model.sending || model.pending != nil)
        .onSubmit { Task { await model.send(using: store) } }
      let canSend = !model.sending && model.pending == nil && store.householdReachable
        && !model.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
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
