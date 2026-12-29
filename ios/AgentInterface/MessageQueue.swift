import SwiftUI

/// One message waiting for the next turn, mirroring `QueuedMessage` in src/shared/queue.ts. Once the
/// runtime claims it for a turn it leaves the queue, and a change aimed at it is refused with 409.
struct QueuedMessage: Codable, Identifiable, Equatable {
  var id: String
  var text: String
  var attachments: [FileRef]?
  var senderId: String?
  var createdAt: String?
  var priority: String? = nil
  /// Content edit revision, incremented when text changes. Older servers omit it.
  var editRevision: Int? = nil
  /// Another member's private message: its words are withheld and this person may not change it.
  var restricted: Bool? = nil
}

/// Latest server copy returned on a `queue_item_conflict` (409) during an edit.
struct QueuedEditConflict: Equatable {
  var latestText: String
  var latestRevision: Int?
}

/// Active inline edit for one queued message, tracking its original text and revision so typed
/// changes survive if the message starts running or changes before Save completes.
struct QueuedEditState: Identifiable, Equatable {
  var id: String
  var original: String
  var draft: String
  var baseRevision: Int? = nil
  var conflict: QueuedEditConflict? = nil

  var isDirty: Bool { draft != original }
}

/// Snapshot of a changeable queued item captured when opening Clear all confirmation.
struct QueueClearTarget: Equatable {
  var id: String
  var editRevision: Int?
  var text: String
}

/// Body decoded from a 409 `queue_item_conflict` response.
struct QueueEditConflictBody: Decodable {
  var error: String?
  var code: String?
  var item: QueuedMessage?
  var items: [QueuedMessage]?
  var paused: String?
}

/// Pure formatting helpers for queued messages, mirroring `src/components/QueuePanel.tsx`.
enum MessageQueueRules {
  static let longTextCharacters = 140
  static let lostEditNotice = "That message already started. Your edit was not sent."
  static let editConflictCode = "queue_item_conflict"
  static let editConflictNotice =
    "This queued message was edited by someone else. Compare both versions before saving."

  /// Reconciles an open edit against the latest queue items. If the edited item left the queue
  /// with unsaved changes, those changes are returned as `unsaved` instead of being discarded.
  static func reconcileEdit(
    _ editing: QueuedEditState?,
    items: [QueuedMessage]
  ) -> (editing: QueuedEditState?, unsaved: QueuedEditState?) {
    guard let editing else { return (nil, nil) }
    if items.contains(where: { $0.id == editing.id }) {
      return (editing, nil)
    }
    return editing.isDirty ? (nil, editing) : (nil, nil)
  }

  /// Reconciles per-row drafts against the latest queue items. Clean drafts for removed items are
  /// dropped; dirty drafts for removed items are moved into `unsaved` instead of being discarded.
  static func reconcileDrafts(
    _ drafts: [String: QueuedEditState],
    activeId: String?,
    items: [QueuedMessage]
  ) -> (drafts: [String: QueuedEditState], activeId: String?, unsaved: [QueuedEditState]) {
    let liveIds = Set(items.map(\.id))
    var remaining = drafts
    var unsaved: [QueuedEditState] = []
    for (id, state) in drafts where !liveIds.contains(id) {
      remaining.removeValue(forKey: id)
      if state.isDirty { unsaved.append(state) }
    }
    let nextActive = activeId.flatMap { remaining[$0] != nil ? $0 : nil }
    return (remaining, nextActive, unsaved)
  }

  /// Applies a completed Save without discarding text typed while the request was in flight.
  /// Returns nil only when the live draft still matches what was submitted.
  static func finishSave(
    _ current: QueuedEditState,
    submittedDraft: String,
    savedText: String,
    savedRevision: Int?
  ) -> QueuedEditState? {
    guard current.draft != submittedDraft else { return nil }
    return QueuedEditState(
      id: current.id,
      original: savedText,
      draft: current.draft,
      baseRevision: savedRevision ?? current.baseRevision,
      conflict: nil
    )
  }

  static func clearTargets(_ items: [QueuedMessage]) -> [QueueClearTarget] {
    changeable(items).map { QueueClearTarget(id: $0.id, editRevision: $0.editRevision, text: $0.text) }
  }

  /// Why the next message waits for a person, in the web's words. A reason from a newer server
  /// still reads as paused.
  static func pausedText(_ reason: String?) -> String? {
    switch reason {
    case nil: nil
    case "failures": "Paused because the last two replies failed."
    case "interrupted": "Paused because the last reply was interrupted."
    default: "Paused."
    }
  }

  /// The send button's words. `alreadyNext` only matters while a reply runs.
  static func sendLabel(active: Bool, alreadyNext: Bool) -> String {
    !active ? "Send now" : alreadyNext ? "Next up" : "Send next"
  }

  /// The messages this person may change. Another member's private one stays theirs.
  static func changeable(_ items: [QueuedMessage]) -> [QueuedMessage] {
    items.filter { $0.restricted != true }
  }

  static func clearTitle(_ items: [QueuedMessage]) -> String {
    let count = changeable(items).count
    let all = count == items.count ? "all " : ""
    return "Clear \(all)\(count) queued \(count == 1 ? "message" : "messages")?"
  }

  static func isLongText(_ text: String) -> Bool {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.count > longTextCharacters || trimmed.split(separator: "\n", omittingEmptySubsequences: false).count > 2
  }

  static func attachmentSymbol(for mime: String) -> String {
    if mime.hasPrefix("image/") { return "photo" }
    if mime.hasPrefix("video/") { return "film" }
    if mime.hasPrefix("audio/") { return "waveform" }
    if mime == "application/pdf" || mime.hasPrefix("text/") { return "doc.text" }
    return "paperclip"
  }

  static func attachmentKind(for mime: String) -> String {
    if mime.hasPrefix("image/") { return "Image" }
    if mime.hasPrefix("video/") { return "Video" }
    if mime.hasPrefix("audio/") { return "Audio" }
    if mime == "application/pdf" { return "PDF" }
    if mime.hasPrefix("text/") { return "Text" }
    return "File"
  }
}
/// A bot's queued messages, in the order they will run.
struct BotQueue: Codable, Equatable {
  var items: [QueuedMessage]
  /// Set while the next message waits for a person. See `QueuePauseReason` in src/shared/queue.ts.
  var paused: String? = nil
}
/// `beforeItemId` is always sent: null moves the message to the end.
struct QueueReorder: Encodable {
  var beforeItemId: String?
  private enum CodingKeys: String, CodingKey { case beforeItemId }
  func encode(to encoder: Encoder) throws {
    var container = encoder.container(keyedBy: CodingKeys.self)
    try container.encode(beforeItemId, forKey: .beforeItemId)
  }
}

/// Payload for `PATCH /bots/:id/queue/:itemId`. `expectedRevision` is omitted only for older servers.
struct QueueEditPayload: Encodable {
  var text: String
  var expectedRevision: Int?
}

/// The queue routes. Each change answers with the queue as it now stands.
extension APIClient {
  private func queuePath(_ botId: String, _ itemId: String? = nil) -> String {
    "/bots/\(Self.component(botId))/queue" + (itemId.map { "/\(Self.component($0))" } ?? "")
  }
  func queue(_ botId: String) async throws -> BotQueue { try await get(queuePath(botId)) }
  func editQueued(
    _ botId: String,
    _ itemId: String,
    text: String,
    expectedRevision: Int? = nil
  ) async throws -> BotQueue {
    try await write(
      queuePath(botId, itemId),
      QueueEditPayload(text: text, expectedRevision: expectedRevision),
      method: "PATCH"
    )
  }
  /// Moves the message in front of `before`, or to the end for nil.
  func reorderQueued(_ botId: String, _ itemId: String, before: String?) async throws -> BotQueue {
    try await write(queuePath(botId, itemId) + "/reorder", QueueReorder(beforeItemId: before))
  }
  func sendQueuedNow(_ botId: String, _ itemId: String) async throws -> BotQueue {
    try await write(queuePath(botId, itemId) + "/send-now", [String: String]())
  }
  func cancelQueued(_ botId: String, _ itemId: String) async throws -> BotQueue {
    let path = "/api" + queuePath(botId, itemId)
    return try await Self.decoded(await data(path: path, method: "DELETE"), from: path)
  }
}

@MainActor @Observable final class MessageQueueController {
  static let pollInterval = Duration.seconds(3)
  /// While the chat's stream is live it says when the queue changes, so this is only the safety net.
  static let livePollInterval = Duration.seconds(120)
  static func readDue(since read: ContinuousClock.Instant, now: ContinuousClock.Instant, streaming: Bool) -> Bool {
    !streaming || now - read >= livePollInterval
  }
  static let started = "That message already started, so it can't be changed. The queue now shows what is still waiting."
  var items: [QueuedMessage] = []
  var paused: String?
  var busy = false
  var error: String?
  @ObservationIgnored private(set) var scope: String?
  @ObservationIgnored private(set) var botId: String?
  @ObservationIgnored private(set) var generation = 0
  @ObservationIgnored private var mutationVersion = 0
  @ObservationIgnored private var nextReadTicket = 0
  @ObservationIgnored private var appliedReadTicket = 0

  /// Binds the controller to `(scope, botId)`, bumping `generation` and clearing transient state
  /// whenever either changes so in-flight requests from another chat or account cannot land here.
  func bind(scope: String?, botId: String) {
    guard self.scope != scope || self.botId != botId else { return }
    generation += 1
    mutationVersion = 0
    nextReadTicket = 0
    appliedReadTicket = 0
    self.scope = scope
    self.botId = botId
    items = []
    paused = nil
    error = nil
    busy = false
  }

  private func isCurrent(scope: String?, botId: String, generation: Int) -> Bool {
    !Task.isCancelled && self.generation == generation && self.scope == scope
      && (self.botId == nil || self.botId == botId)
  }

  /// Reads the queue quietly. Older reads or reads that started before a completed mutation are
  /// dropped so a slow poll can never revert newer queue state.
  func load(_ api: APIClient, botId: String, scope: String? = nil) async {
    let targetScope = scope ?? self.scope
    let gen = generation
    let startMutation = mutationVersion
    nextReadTicket += 1
    let ticket = nextReadTicket
    guard isCurrent(scope: targetScope, botId: botId, generation: gen) else { return }
    guard let queue = try? await api.queue(botId) else { return }
    guard isCurrent(scope: targetScope, botId: botId, generation: gen) else { return }
    guard mutationVersion == startMutation, ticket > appliedReadTicket else { return }
    appliedReadTicket = ticket
    // Read repeatedly: an unchanged queue writes nothing, so the composer above it never renders again.
    show(queue)
  }

  private func show(_ queue: BotQueue) {
    if items != queue.items { items = queue.items }
    if paused != queue.paused { paused = queue.paused }
  }

  private func applyMutation(_ queue: BotQueue) {
    mutationVersion += 1
    show(queue)
  }

  /// Runs one change at a time. A 409 `queue_item_conflict` preserves the edit for comparison; any
  /// other 409 means the message already started, so the queue is read again.
  @discardableResult func change(
    _ api: APIClient,
    botId: String,
    scope: String? = nil,
    done: String,
    onConflict: ((QueueEditConflictBody?) -> Void)? = nil,
    _ work: () async throws -> BotQueue
  ) async -> Bool {
    let targetScope = scope ?? self.scope
    let gen = generation
    guard !busy, isCurrent(scope: targetScope, botId: botId, generation: gen) else { return false }
    busy = true; error = nil
    defer { if generation == gen { busy = false } }
    do {
      let next = try await work()
      guard isCurrent(scope: targetScope, botId: botId, generation: gen) else { return false }
      applyMutation(next)
      AccessibilityNotification.Announcement(done).post()
      return true
    } catch let failure as APIError where failure.status == 409 {
      guard isCurrent(scope: targetScope, botId: botId, generation: gen) else { return false }
      if failure.code == MessageQueueRules.editConflictCode {
        let body = failure.body.flatMap { try? JSONDecoder().decode(QueueEditConflictBody.self, from: $0) }
        error = MessageQueueRules.editConflictNotice
        if let latestItems = body?.items {
          applyMutation(BotQueue(items: latestItems, paused: body?.paused))
        } else {
          await load(api, botId: botId, scope: targetScope)
        }
        guard isCurrent(scope: targetScope, botId: botId, generation: gen) else { return false }
        onConflict?(body)
        return false
      }
      error = Self.started
      await load(api, botId: botId, scope: targetScope)
    } catch {
      guard isCurrent(scope: targetScope, botId: botId, generation: gen) else { return false }
      self.error = error.localizedDescription
    }
    return false
  }

  /// The message to move in front of, or nil for the end, when `index` moves one place.
  func before(moving index: Int, up: Bool) -> String? {
    up ? items[index - 1].id : (index + 2 < items.count ? items[index + 2].id : nil)
  }

  /// Cancels every waiting queued message sequentially from back to front. When `expectedTargets`
  /// is given, cancels only those confirmed targets and aborts if the queue changed first.
  /// Items that already started (409) are skipped gracefully so the remaining queue stays accurate.
  @discardableResult func clearAll(
    _ api: APIClient,
    botId: String,
    scope: String? = nil,
    expectedTargets: [QueueClearTarget]? = nil,
    onCancelled: ((Set<String>) -> Void)? = nil
  ) async -> Bool {
    let targetScope = scope ?? self.scope
    let gen = generation
    let currentTargets = MessageQueueRules.clearTargets(items)
    guard !busy, !currentTargets.isEmpty, isCurrent(scope: targetScope, botId: botId, generation: gen) else { return false }
    let targets: [QueueClearTarget]
    if let expectedTargets {
      guard expectedTargets == currentTargets else {
        error = "The queue changed. Clear all was cancelled."
        return false
      }
      targets = expectedTargets
    } else {
      targets = currentTargets
    }
    busy = true; error = nil
    defer { if generation == gen { busy = false } }
    let ids = targets.reversed().map(\.id)
    let all = targets.count == items.count
    var latest: BotQueue?
    var cancelledIds: Set<String> = []
    var skippedStarted = 0
    for id in ids {
      guard isCurrent(scope: targetScope, botId: botId, generation: gen) else { return false }
      do {
        latest = try await api.cancelQueued(botId, id)
        cancelledIds.insert(id)
      } catch let failure as APIError where failure.status == 409 {
        skippedStarted += 1
        continue
      } catch {
        guard isCurrent(scope: targetScope, botId: botId, generation: gen) else { return false }
        onCancelled?(cancelledIds)
        if let latest { applyMutation(latest) } else { await load(api, botId: botId, scope: targetScope) }
        guard isCurrent(scope: targetScope, botId: botId, generation: gen) else { return false }
        self.error = error.localizedDescription
        return false
      }
    }
    guard isCurrent(scope: targetScope, botId: botId, generation: gen) else { return false }
    onCancelled?(cancelledIds)
    if let latest { applyMutation(latest) } else { await load(api, botId: botId, scope: targetScope) }
    guard isCurrent(scope: targetScope, botId: botId, generation: gen) else { return false }
    let cancelled = cancelledIds.count
    let announcement = skippedStarted > 0
      ? "Cleared \(cancelled) queued \(cancelled == 1 ? "message" : "messages"). \(skippedStarted) already started."
      : "Cleared \(all ? "all " : "")\(cancelled) queued \(all || cancelled != 1 ? "messages" : "message")."
    AccessibilityNotification.Announcement(announcement).post()
    return true
  }
}

/// Messages sent during a turn on a harness without native steering wait here for the next turn. It
/// shows above the message box only while at least one waits, and only when the bot's runtime reports queue management.
struct MessageQueuePanel: View {
  var bot: Bot
  /// Called after moving a queued item into the composer draft so the composer can take focus.
  /// Offers Undo for a message just cancelled.
  var cancelled: (UndoToast) -> Void = { _ in }
  var onMoveToDraft: (() -> Void)? = nil
  @Environment(AppStore.self) private var store
  @Environment(\.colorScheme) private var scheme
  @State private var control = MessageQueueController()
  @State private var drafts: [String: QueuedEditState] = [:]
  @State private var activeEditId: String?
  @State private var unsavedEdits: [QueuedEditState] = []
  @State private var expandedIds: Set<String> = []
  @State private var clearTargets: [QueueClearTarget]?
  @FocusState private var editorFocused: Bool
  private var supported: Bool { store.bootstrap?.supportsQueue(bot) == true }
  private var canMoveToDraft: Bool { store.draftReady && !store.sending && !store.sendingDraft }
  private var showPanel: Bool {
    supported && (!control.items.isEmpty || !unsavedEdits.isEmpty || control.error != nil)
  }
  private var confirmClearAllBinding: Binding<Bool> {
    Binding(
      get: {
        guard let clearTargets else { return false }
        return control.items.count > 1
          && clearTargets == MessageQueueRules.clearTargets(control.items)
      },
      set: { shown in
        if !shown { clearTargets = nil }
      }
    )
  }
  var body: some View {
    Group {
      if showPanel { panel }
    }
    .onChange(of: "\(store.scope ?? "")|\(bot.id)", initial: true) { _, _ in
      control.bind(scope: store.scope, botId: bot.id)
      drafts = [:]
      activeEditId = nil
      unsavedEdits = []
      expandedIds = []
      clearTargets = nil
    }
    // A turn that starts or ends changes the queue, so the read starts over then, as it does when the stream says so.
    .task(id: "\(bot.id)|\(store.active)|\(store.scope ?? "")|\(supported)|\(store.queueNotices)") { await poll() }
    .onChange(of: control.items) { _, items in
      if let targets = clearTargets,
        items.count <= 1 || targets != MessageQueueRules.clearTargets(items)
      {
        clearTargets = nil
        AccessibilityNotification.Announcement("The queue changed. Clear all was cancelled.").post()
      }
      let next = MessageQueueRules.reconcileDrafts(drafts, activeId: activeEditId, items: items)
      drafts = next.drafts
      activeEditId = next.activeId
      for lost in next.unsaved where !unsavedEdits.contains(where: { $0.id == lost.id }) {
        unsavedEdits.append(lost)
      }
    }
  }
  private func poll() async {
    control.bind(scope: store.scope, botId: bot.id)
    guard supported, let api = store.api else { control.items = []; control.paused = nil; return }
    let scope = store.scope
    while !Task.isCancelled {
      let read = store.now()
      await control.load(api, botId: bot.id, scope: scope)
      guard store.active || !control.items.isEmpty else { return }
      // Looks every few seconds whether the stream dropped, and reads only when a read is due.
      repeat {
        try? await Task.sleep(for: MessageQueueController.pollInterval)
      } while !Task.isCancelled
        && !MessageQueueController.readDue(since: read, now: store.now(), streaming: store.streamingChanges(of: bot.id))
    }
  }
  private var panel: some View {
    VStack(alignment: .leading, spacing: 6) {
      if !control.items.isEmpty {
        HStack(spacing: 6) {
          HStack(spacing: 6) {
            Image(systemName: "text.line.first.and.arrowtriangle.forward").foregroundStyle(Palette.accent).accessibilityHidden(true)
            Text(control.items.count == 1 ? "1 message queued" : "\(control.items.count) messages queued").font(.footnote.weight(.semibold))
            if control.paused == nil {
              Text("· sends after the current reply").font(.footnote).foregroundStyle(Palette.muted).lineLimit(1)
            }
          }.accessibilityElement(children: .combine).accessibilityAddTraits(.isHeader)
          Spacer(minLength: 4)
          if control.items.count > 1 && !MessageQueueRules.changeable(control.items).isEmpty {
            Button { clearTargets = MessageQueueRules.clearTargets(control.items) } label: {
              // A 44pt target that keeps the header's compact line.
              Text("Clear all").padding(.horizontal, 6).frame(minHeight: 44).contentShape(Rectangle())
            }
              .font(.footnote.weight(.medium))
              .foregroundStyle(Palette.muted)
              // Borderless keeps the system's dimmed look while a change runs or the connection is down.
              .buttonStyle(.borderless)
              .padding(.vertical, -12).padding(.trailing, -6)
              .disabled(control.busy || !store.connected)
              .accessibilityIdentifier("queue.clearAll")
          }
        }
        if let reason = MessageQueueRules.pausedText(control.paused) {
          WrapLayout(spacing: 8, lineSpacing: 2) {
            Text(reason).font(.footnote).foregroundStyle(Palette.attention).accessibilityIdentifier("queue.paused")
            if let first = MessageQueueRules.changeable(control.items).first {
              Button { sendNow(first) } label: {
                Text("Resume queue").font(.footnote.weight(.semibold)).frame(minHeight: 44).contentShape(Rectangle())
              }
              .buttonStyle(.borderless)
              .disabled(control.busy || !store.connected)
              .accessibilityIdentifier("queue.resume")
            }
          }
        }
        ForEach(Array(control.items.enumerated()), id: \.element.id) { index, item in
          if index > 0 { Divider() }
          if activeEditId == item.id, drafts[item.id] != nil { editor(item) } else { row(item, index) }
        }
      }
      ForEach(unsavedEdits) { lost in
        if !control.items.isEmpty || lost.id != unsavedEdits.first?.id { Divider() }
        VStack(alignment: .leading, spacing: 6) {
          Text(MessageQueueRules.lostEditNotice).font(.footnote.weight(.medium)).foregroundStyle(Palette.attention)
          Text(lost.draft).font(.subheadline).frame(maxWidth: .infinity, alignment: .leading)
          HStack(spacing: 12) {
            Spacer(minLength: 0)
            Button("Discard") {
              unsavedEdits.removeAll { $0.id == lost.id }
            }.buttonStyle(.borderless)
            Button("Move to message box") {
              let recovered = QueuedMessage(id: lost.id, text: lost.draft)
              guard store.moveQueuedMessageToDraft(recovered, botId: bot.id, scope: store.scope) != nil else { return }
              unsavedEdits.removeAll { $0.id == lost.id }
              onMoveToDraft?()
            }.buttonStyle(.accentProminent).disabled(!canMoveToDraft)
          }
        }.accessibilityIdentifier("queue.unsavedEdit")
      }
      if let error = control.error {
        Text(error).font(.footnote).foregroundStyle(Palette.danger).accessibilityIdentifier("queueError")
      }
    }.padding(.horizontal, 12).padding(.vertical, 8)
      // Glass like the message box and status dock beside it, in the composer's one glass container.
      .glassSurface(RoundedRectangle(cornerRadius: 16, style: .continuous))
      .confirmationDialog(
        clearTargets.map { targets in
          let count = targets.count
          let all = count == control.items.count ? "all " : ""
          return "Clear \(all)\(count) queued \(count == 1 ? "message" : "messages")?"
        } ?? MessageQueueRules.clearTitle(control.items),
        isPresented: confirmClearAllBinding,
        titleVisibility: .visible,
        presenting: clearTargets
      ) { targets in
        Button("Clear all", role: .destructive) {
          clearTargets = nil
          guard let api = store.api else { return }
          let targetScope = store.scope, targetBotId = bot.id
          Task {
            _ = await control.clearAll(
              api,
              botId: targetBotId,
              scope: targetScope,
              expectedTargets: targets,
              onCancelled: { cancelledIds in
                for id in cancelledIds { drafts.removeValue(forKey: id) }
                if let open = activeEditId, cancelledIds.contains(open) { activeEditId = nil }
              }
            )
          }
        }
      }
      .accessibilityElement(children: .contain).accessibilityIdentifier("messageQueue")
  }
  private func row(_ item: QueuedMessage, _ index: Int) -> some View {
    let number = index + 1
    let trimmed = item.text.trimmingCharacters(in: .whitespacesAndNewlines)
    let attachments = item.attachments ?? []
    let preview = trimmed.isEmpty && !attachments.isEmpty ? "Attachments only" : item.text
    let expanded = expandedIds.contains(item.id)
    let longText = MessageQueueRules.isLongText(preview)
    let alreadyNext = store.active && index == 0 && item.priority == "send_now"
    let hasUnsavedDraft = drafts[item.id]?.isDirty == true
    return HStack(alignment: .top, spacing: 8) {
      VStack(alignment: .leading, spacing: 4) {
        Group {
          if item.priority == "send_now" && hasUnsavedDraft {
            Text(preview)
              + Text(" · Next up").foregroundStyle(Palette.muted)
              + Text(" · Unsaved edit").foregroundStyle(Palette.attention)
          } else if item.priority == "send_now" {
            Text(preview) + Text(" · Next up").foregroundStyle(Palette.muted)
          } else if hasUnsavedDraft {
            Text(preview) + Text(" · Unsaved edit").foregroundStyle(Palette.attention)
          } else {
            Text(preview)
          }
        }
        .font(.subheadline)
        .lineLimit(expanded ? nil : 2)
        .frame(maxWidth: .infinity, alignment: .leading)
        if longText {
          Button {
            if expanded { expandedIds.remove(item.id) } else { expandedIds.insert(item.id) }
          } label: {
            Text(expanded ? "Show less" : "Show more").frame(minHeight: 44).contentShape(Rectangle())
          }
          .font(.caption.weight(.medium))
          .foregroundStyle(Palette.accent)
          .buttonStyle(TactilePressButtonStyle())
          .padding(.vertical, -12)
          .accessibilityIdentifier("queue.expand.\(item.id)")
        }
        if !attachments.isEmpty {
          WrapLayout(spacing: 4, lineSpacing: 4) {
            ForEach(attachments) { file in
              HStack(spacing: 4) {
                Image(systemName: MessageQueueRules.attachmentSymbol(for: file.mime))
                  .font(.caption2)
                  .accessibilityHidden(true)
                Text(file.name)
                  .font(.caption)
                  .lineLimit(1)
                  .truncationMode(.middle)
              }
              .foregroundStyle(Palette.muted)
              .padding(.horizontal, 8)
              .padding(.vertical, 3)
              .background(Palette.rail(scheme), in: Capsule())
              .overlay(Capsule().strokeBorder(Palette.line, lineWidth: 1))
              .accessibilityLabel("\(file.name), \(MessageQueueRules.attachmentKind(for: file.mime))")
              .accessibilityIdentifier("queue.attachment.\(file.id)")
            }
          }
        }
      }
      if item.restricted != true {
        Button { sendNow(item) } label: {
          Label(MessageQueueRules.sendLabel(active: store.active, alreadyNext: alreadyNext), systemImage: "arrow.up").font(.footnote.weight(.semibold)).labelStyle(.titleAndIcon)
            .frame(minHeight: 44).contentShape(Rectangle())
        }.buttonStyle(.borderless).disabled(control.busy || !store.connected || alreadyNext)
          .accessibilityLabel("Send queued message \(number) now")
          .accessibilityIdentifier("queue.sendNow.\(item.id)")
        Menu {
          Button {
            if drafts[item.id] == nil {
              drafts[item.id] = QueuedEditState(
                id: item.id,
                original: item.text,
                draft: item.text,
                baseRevision: item.editRevision
              )
            }
            activeEditId = item.id
            editorFocused = true
          } label: { Label(hasUnsavedDraft ? "Resume editing" : "Edit", systemImage: "pencil") }
          Button { move(index, up: true) } label: { Label("Move up", systemImage: "arrow.up.to.line") }.disabled(index == 0)
          Button { move(index, up: false) } label: { Label("Move down", systemImage: "arrow.down.to.line") }
            .disabled(index == control.items.count - 1)
          Button { moveToDraft(item) } label: {
            Label("Move to draft", systemImage: "arrow.uturn.backward")
          }.disabled(!canMoveToDraft)
          Button(role: .destructive) { cancel(item) } label: {
            Label("Cancel message", systemImage: "xmark")
          }
        } label: {
          Image(systemName: "ellipsis.circle").font(.body).frame(width: 44, height: 44).contentShape(Rectangle())
        }.disabled(control.busy || !store.connected)
          .accessibilityLabel("More for queued message \(number)").accessibilityIdentifier("queue.more.\(item.id)")
      }
    }
  }
  private func editor(_ item: QueuedMessage) -> some View {
    let state = drafts[item.id] ?? QueuedEditState(
      id: item.id,
      original: item.text,
      draft: item.text,
      baseRevision: item.editRevision
    )
    let draftBinding = Binding<String>(
      get: { drafts[item.id]?.draft ?? item.text },
      set: { next in
        var current = drafts[item.id] ?? state
        current.draft = next
        drafts[item.id] = current
      }
    )
    let currentDraft = draftBinding.wrappedValue
    let hasAttachments = !(item.attachments?.isEmpty ?? true)
    let unchanged = currentDraft == state.original
      || (currentDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !hasAttachments)
    return VStack(alignment: .trailing, spacing: 6) {
      HintField("Queued message", text: draftBinding, axis: .vertical).lineLimit(1...6).focused($editorFocused)
        .textFieldStyle(.roundedBorder).accessibilityIdentifier("queue.editor")
      if let conflict = state.conflict {
        VStack(alignment: .leading, spacing: 6) {
          Text("This message changed while you were editing.")
            .font(.footnote.weight(.medium))
            .foregroundStyle(Palette.attention)
          Text("Latest saved version: \(conflict.latestText)")
            .font(.caption)
            .foregroundStyle(Palette.muted)
            .frame(maxWidth: .infinity, alignment: .leading)
          HStack(spacing: 12) {
            Spacer(minLength: 0)
            Button("Use latest") {
              drafts.removeValue(forKey: item.id)
              if activeEditId == item.id { activeEditId = nil }
            }.disabled(control.busy)
            Button("Overwrite with mine") {
              saveDraft(item, expectedRevisionOverride: conflict.latestRevision)
            }
            .buttonStyle(.accentProminent)
            .disabled(
              control.busy || !store.connected
                || (currentDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !hasAttachments)
            )
          }
        }
        .padding(8)
        .background(Palette.rail(scheme), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .accessibilityIdentifier("queue.conflict")
      }
      HStack(spacing: 12) {
        Button("Keep original") {
          drafts.removeValue(forKey: item.id)
          if activeEditId == item.id { activeEditId = nil }
        }.disabled(control.busy)
        Button("Save") {
          saveDraft(item)
        }.buttonStyle(.accentProminent).disabled(
          control.busy || !store.connected || state.conflict != nil || unchanged
        ).accessibilityIdentifier("queue.save")
      }
    }
  }
  private func saveDraft(_ item: QueuedMessage, expectedRevisionOverride: Int? = nil) {
    let state = drafts[item.id] ?? QueuedEditState(
      id: item.id,
      original: item.text,
      draft: item.text,
      baseRevision: item.editRevision
    )
    let submittedText = state.draft
    let expectedRevision = expectedRevisionOverride ?? state.baseRevision
    let targetScope = store.scope, targetBotId = bot.id
    Task {
      guard let api = store.api else { return }
      let ok = await control.change(
        api,
        botId: targetBotId,
        scope: targetScope,
        done: "Saved the queued message.",
        onConflict: { body in
          let latestItem = body?.item ?? control.items.first(where: { $0.id == item.id })
          var updated = drafts[item.id] ?? state
          updated.conflict = QueuedEditConflict(
            latestText: latestItem?.text ?? item.text,
            latestRevision: latestItem?.editRevision ?? item.editRevision
          )
          drafts[item.id] = updated
          activeEditId = item.id
        }
      ) {
        try await api.editQueued(
          targetBotId,
          item.id,
          text: submittedText,
          expectedRevision: expectedRevision
        )
      }
      guard ok, let current = drafts[item.id] else { return }
      let savedItem = control.items.first(where: { $0.id == item.id })
      if let remaining = MessageQueueRules.finishSave(
        current,
        submittedDraft: submittedText,
        savedText: savedItem?.text ?? submittedText,
        savedRevision: savedItem?.editRevision
      ) {
        drafts[item.id] = remaining
      } else {
        drafts.removeValue(forKey: item.id)
        if activeEditId == item.id { activeEditId = nil }
      }
    }
  }
  private func cancel(_ item: QueuedMessage) {
    guard let api = store.api, let scope = store.scope else { return }
    let botId = bot.id
    Task {
      let ok = await control.change(api, botId: botId, scope: scope, done: "Cancelled the message.") {
        try await api.cancelQueued(botId, item.id)
      }
      if ok {
        drafts.removeValue(forKey: item.id)
        if activeEditId == item.id { activeEditId = nil }
        cancelled(.cancelledQueued(item, botId: botId, scope: scope))
      }
    }
  }
  private func moveToDraft(_ item: QueuedMessage) {
    guard let api = store.api, canMoveToDraft, store.selectedBotId == bot.id else { return }
    if let problem = store.moveProblem(files: item.attachments ?? [], botId: bot.id) {
      control.error = problem
      return
    }
    let targetBotId = bot.id
    let targetScope = store.scope
    Task {
      var serverCancelled = false
      let ok = await control.change(api, botId: targetBotId, scope: targetScope, done: "Message kept for your draft.") {
        let updated = try await api.cancelQueued(targetBotId, item.id)
        serverCancelled = true
        return updated
      }
      // Once DELETE succeeded on the server, hand off durably even if selection changed or sending started mid-flight.
      guard ok || serverCancelled else { return }
      if store.selectedBotId == targetBotId && store.scope == targetScope {
        drafts.removeValue(forKey: item.id)
        if activeEditId == item.id { activeEditId = nil }
      }
      guard store.moveQueuedMessageToDraft(item, botId: targetBotId, scope: targetScope) != nil else { return }
      if store.selectedBotId == targetBotId && store.scope == targetScope {
        onMoveToDraft?()
      }
    }
  }
  /// An idle assistant sends at once; a running reply only lets the message jump the line.
  private func sendNow(_ item: QueuedMessage) {
    run(store.active ? "Moved to the front of the queue." : "Sending the message now.") {
      try await $0.sendQueuedNow(bot.id, item.id)
    }
  }
  private func move(_ index: Int, up: Bool) {
    let item = control.items[index], before = control.before(moving: index, up: up)
    run(up ? "Moved up." : "Moved down.") { try await $0.reorderQueued(bot.id, item.id, before: before) }
  }
  private func run(_ done: String, _ work: @escaping (APIClient) async throws -> BotQueue) {
    guard let api = store.api else { return }
    let targetBotId = bot.id
    let targetScope = store.scope
    Task { await control.change(api, botId: targetBotId, scope: targetScope, done: done) { try await work(api) } }
  }
}
