import SwiftUI

struct RoutineResultDestination: Identifiable {
  var botId: String; var routineId: String; var resultId: String?
  var id: String { "\(botId):\(routineId)" }
}
struct RoutineResultRow: Decodable, Identifiable {
  var id: String; var title: String; var startedAt: String?; var preview: String?; var previewOnly: Bool
  var status: String?; var skipReason: String?; var nextRunAt: String?; var failedRooms: [FailedRoom]?
}
struct RoutineOutput: Decodable { var messages: [Message]; var previewOnly: Bool }
struct RoutineResultsView: View {
  var botId: String; var routineId: String; var resultId: String?
  @Environment(AppStore.self) private var store
  @Environment(\.dismiss) private var dismiss
  @State private var rows: [RoutineResultRow] = []
  @State private var selected: String
  @State private var output: RoutineOutput?
  @State private var error: String?
  /// A success to confirm, kept apart from errors so it never reads as one.
  @State private var notice: String?
  @State private var busy = false
  /// Bumped by Refresh, so both reads run again together, as the web's revision does.
  @State private var revision = 0
  init(botId: String, routineId: String, resultId: String? = nil) {
    self.botId = botId; self.routineId = routineId; self.resultId = resultId
    _selected = State(initialValue: resultId ?? "")
  }
  private var path: String { "/bots/\(APIClient.component(botId))/routines/\(APIClient.component(routineId))/results" }
  var body: some View {
    List {
      Section {
        Text("Recent scheduled and manual runs saved by WildBots.").foregroundStyle(Palette.secondaryText)
        Button("Refresh results") { revision += 1 }.disabled(busy)
        if busy { ProgressView("Loading routine history…") }
        if let notice { NoticeBanner(message: notice) { self.notice = nil } }
        if let error { ErrorBanner(message: error) }
        if !busy && rows.isEmpty && error == nil { Text("No saved runs yet. Run the routine or return after its next scheduled run.") }
        if !rows.isEmpty {
          Picker("Run", selection: $selected) {
            if !selected.isEmpty && !rows.contains(where: { $0.id == selected }) {
              Text("Saved run").tag(selected)
            }
            ForEach(rows) { row in Text(row.startedAt.map { When.format($0) }.flatMap { $0.isEmpty ? nil : $0 } ?? row.title).tag(row.id) }
          }
        }
      }
      if let rooms = RoutineRunRules.failedRoomsText(rows.first(where: { $0.id == selected })?.failedRooms) {
        Section { Text(rooms) }
      }
      if let row = rows.first(where: { $0.id == selected }), row.status == "skipped" || row.status == "missed" {
        Section(row.status == "missed" ? "Didn't run" : "Skipped") {
          if let reason = row.skipReason { Text(reason) }
          if let next = row.nextRunAt { Text("Next run \(When.format(next, inline: true, relative: false))") }
        }
      }
      if !selected.isEmpty && output == nil && error == nil { Section { ProgressView("Loading output…") } }
      if let output {
        Section("Output") {
          Button("Save output") { Task { await saveOutput() } }
          if output.previewOnly { Text("The server exposes a preview for this script run. Full output is available in the native cron output files.").font(.footnote).foregroundStyle(Palette.secondaryText) }
          if output.messages.isEmpty { Text("No assistant output was saved for this run.") }
          ForEach(output.messages) { message in
            MarkdownView(text: message.text)
            ForEach(message.files ?? []) { FileAttachmentView(file: $0) }
          }
        }
      }
    }.navigationTitle("Routine results").toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
      // The output read starts with the opened result and does not wait for the list.
      .task(id: "\(store.scope ?? ""):\(botId):\(routineId):\(revision)") { await load() }
      .task(id: "\(store.scope ?? ""):\(selected):\(revision)") { await loadOutput() }
      .readsAgainOnReconnect(after: rows.isEmpty || output == nil ? error : nil) {
        let opened = selected
        if rows.isEmpty { await load() }
        // A list that opens its first result reads that result by itself.
        if output == nil && selected == opened { await loadOutput() }
      }
  }
  private func saveOutput() async {
    let pointer = SavedPointer(botId: botId, kind: "routine", routineId: routineId, resultId: selected, title: Utf16Limit.clip(rows.first { $0.id == selected }?.title ?? "Routine output", to: 120))
    notice = nil
    let saved: SavedItem? = await store.run(error: $error) { try await $0.api.write("/saved", pointer) }
    if saved != nil { error = nil; notice = "Saved to your saved items." }
  }
  /// Keeps an explicitly opened `initialResultId` even when it is older than the recent page.
  static func resolvedSelection(current: String, initialResultId: String?, rows: [RoutineResultRow]) -> String {
    if !current.isEmpty && rows.contains(where: { $0.id == current }) { return current }
    if !current.isEmpty && current == initialResultId { return current }
    return rows.first?.id ?? ""
  }
  private func load() async {
    error = nil
    let result: [RoutineResultRow]? = await store.run(busy: $busy, error: $error) { try await $0.api.get(path) }
    guard let result else { return }
    rows = result
    selected = Self.resolvedSelection(current: selected, initialResultId: resultId, rows: rows)
  }
  private func loadOutput() async {
    output = nil
    guard !selected.isEmpty else { return }
    let id = selected
    let result: RoutineOutput? = await store.run(error: $error, current: { selected == id }) {
      try await $0.api.get("\(path)/\(APIClient.component(id))")
    }
    if let result { output = result; error = nil }
  }
}

struct GroupMember: Codable, Hashable { var member_id: String; var profile: String; var handle: String; var display_name: String? }
struct GroupRoom: Decodable, Identifiable, Hashable {
  var room_id: String; var name: String; var members: [GroupMember]
  /// The newest message, which the catalog adds for home. Older servers and room reads omit it.
  var latest: GroupLatest? = nil
  var id: String { room_id }
}
struct GroupCatalog: Decodable, Equatable {
  var supported: Bool; var canSend: Bool; var reason: String?; var rooms: [GroupRoom]
  /// Whether rooms keep a purpose, shared notes and a lead. The server always sends true.
  var settings: Bool? = nil
  /// Routines can post their results in a group chat. Older servers omit it.
  var routineDelivery: Bool? = nil
}
struct GroupCreated: Decodable { var room: GroupRoom }
struct GroupCreate: Codable { var requestId: String; var name: String; var botIds: [String] }
struct GroupSend: Codable, Equatable { var requestId: String; var threadId: String; var text: String }
struct GroupAccepted: Decodable { var accepted: Bool }
private struct LossyFileRef: Decodable {
  let value: FileRef?
  init(from decoder: Decoder) {
    if let file = try? FileRef(from: decoder), !file.id.isEmpty, !file.name.isEmpty {
      value = file
    } else {
      value = nil
    }
  }
}

struct GroupEventPayload: Decodable {
  var text: String?; var thread_id: String?; var member_id: String?
  /// Files attached to or produced by a group message. Read leniently per item, so an unexpected entry never drops valid files or fails the page.
  var files: [FileRef]? = nil
  /// A lead's hand-off (`room.assignment`). Read leniently, so an unexpected shape never fails the page.
  var lead_member_id: String? = nil; var member_ids: [String]? = nil
  private enum CodingKeys: String, CodingKey { case text, thread_id, member_id, files, lead_member_id, member_ids }
  init(text: String? = nil, thread_id: String? = nil, member_id: String? = nil, files: [FileRef]? = nil) {
    self.text = text; self.thread_id = thread_id; self.member_id = member_id; self.files = files
  }
  init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    text = try container.decodeIfPresent(String.self, forKey: .text)
    thread_id = try container.decodeIfPresent(String.self, forKey: .thread_id)
    member_id = try container.decodeIfPresent(String.self, forKey: .member_id)
    if let decoded = try? container.decodeIfPresent([LossyFileRef].self, forKey: .files) {
      let valid = decoded.compactMap(\.value)
      files = valid.isEmpty ? nil : valid
    } else {
      files = nil
    }
    lead_member_id = try? container.decodeIfPresent(String.self, forKey: .lead_member_id)
    member_ids = try? container.decodeIfPresent([String].self, forKey: .member_ids)
  }
}
/// `display_name` names a member or, on a routine's post, the routine. Read leniently, so it never fails the page.
struct GroupActor: Decodable {
  var kind: String?; var id: String?; var display_name: String? = nil
  private enum CodingKeys: String, CodingKey { case kind, id, display_name }
  init(kind: String? = nil, id: String? = nil, display_name: String? = nil) { self.kind = kind; self.id = id; self.display_name = display_name }
  init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    kind = try container.decodeIfPresent(String.self, forKey: .kind)
    id = try container.decodeIfPresent(String.self, forKey: .id)
    display_name = try? container.decodeIfPresent(String.self, forKey: .display_name)
  }
}
/// The household member who sent a `message.user` event through this app. Older servers omit it.
struct GroupSender: Decodable, Equatable { var id: String; var name: String }
struct GroupEvent: Decodable, Identifiable {
  var event_id: String; var seq: Int; var kind: String; var created_at: Double; var actor: GroupActor?; var payload: GroupEventPayload
  var sender: GroupSender? = nil
  var id: String { event_id }
  private enum CodingKeys: String, CodingKey { case event_id, seq, kind, created_at, actor, payload, sender }
  init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    event_id = try container.decode(String.self, forKey: .event_id)
    seq = try container.decode(Int.self, forKey: .seq)
    kind = try container.decode(String.self, forKey: .kind)
    created_at = try container.decode(Double.self, forKey: .created_at)
    actor = try container.decodeIfPresent(GroupActor.self, forKey: .actor)
    payload = try container.decode(GroupEventPayload.self, forKey: .payload)
    // A sender this version cannot read is left out rather than failing the page.
    sender = try? container.decodeIfPresent(GroupSender.self, forKey: .sender)
  }
}
/// The limits the web enforces as input `maxLength`, so what is sent is what was typed.
enum GroupLimits {
  static let name = 100
  static let message = 16000
  static let defaultMaxRounds = 4
  static let maxRounds = 12
  static let maxRoundChoices = [1, 2, 3, 4, 6, 8, 10, 12]
  /// Counted in UTF-16 units, as the browser's `maxLength` and the server's validation count.
  static func clip(_ value: String, to limit: Int) -> String { Utf16Limit.clip(value, to: limit) }
  static func fits(_ value: String, _ limit: Int) -> Bool { Utf16Limit.fits(value, limit) }
}
/// A group creation that may have reached the server. Its request ID is kept until the server answers, so a retry cannot make a second room.
enum GroupCreation {
  static func key(_ scope: String?) -> String { "group.create.\(scope ?? "")" }
  static func pending(scope: String?) -> GroupCreate? {
    UserDefaults.standard.data(forKey: key(scope)).flatMap { try? JSONDecoder().decode(GroupCreate.self, from: $0) }
  }
  static func clear(scope: String?) { UserDefaults.standard.removeObject(forKey: key(scope)) }
  /// Saves the request, sends it, and forgets it once the server confirms the room.
  static func submit(_ input: GroupCreate, api: APIClient, scope: String?) async throws -> GroupRoom {
    UserDefaults.standard.set(try JSONEncoder().encode(input), forKey: key(scope))
    let created: GroupCreated = try await api.write("/groups", input)
    clear(scope: scope)
    return created.room
  }
  static func failure(_ error: Error) -> String { error.localizedDescription + " Retry the saved request to check this room's creation." }
}
/// `state` comes with a log read that asks for it, from servers that support `state=1`.
struct GroupPage: Decodable { var events: [GroupEvent]; var cursor: Int; var has_more: Bool; var state: GroupState? }
struct GroupApproval: Decodable { var request_id: String?; var description: String?; var command: String? }
struct GroupAction: Decodable, Identifiable {
  var kind: String; var task_id: String; var member_id: String?; var execution_generation: Int?; var request_id: String?; var approval: GroupApproval?
  var id: String { task_id }
}
struct GroupDriver: Decodable {
  var working: Bool; var blocked: Bool; var pending_actions: [GroupAction]
  /// Who is working. The server always sends it, with at most the one member whose turn is running.
  var member_activity: [GroupMemberActivity]? = nil
  var max_rounds: Int? = nil
  private enum CodingKeys: String, CodingKey { case working, blocked, pending_actions, member_activity, max_rounds }
  init(working: Bool, blocked: Bool, pending_actions: [GroupAction], member_activity: [GroupMemberActivity]? = nil, max_rounds: Int? = nil) {
    self.working = working; self.blocked = blocked; self.pending_actions = pending_actions; self.member_activity = member_activity; self.max_rounds = max_rounds
  }
  init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    working = try container.decode(Bool.self, forKey: .working)
    blocked = try container.decode(Bool.self, forKey: .blocked)
    pending_actions = try container.decode([GroupAction].self, forKey: .pending_actions)
    // Live detail this version cannot read is left out rather than failing the room.
    member_activity = try? container.decodeIfPresent([GroupMemberActivity].self, forKey: .member_activity)
    max_rounds = try? container.decodeIfPresent(Int.self, forKey: .max_rounds)
  }
}
struct GroupState: Decodable {
  var room: GroupRoom; var driver_status: GroupDriver?
  /// The room's settings. The server always sends them with a room's state.
  var context: GroupContext? = nil
  private enum CodingKeys: String, CodingKey { case room, driver_status, context }
  init(room: GroupRoom, driver_status: GroupDriver?, context: GroupContext? = nil) { self.room = room; self.driver_status = driver_status; self.context = context }
  init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    room = try container.decode(GroupRoom.self, forKey: .room)
    driver_status = try container.decodeIfPresent(GroupDriver.self, forKey: .driver_status)
    context = try? container.decodeIfPresent(GroupContext.self, forKey: .context)
  }
}

struct GroupCreateView: View {
  var onCreated: (GroupRoom) -> Void = { _ in }
  @Environment(AppStore.self) private var store
  @Environment(\.dismiss) private var dismiss
  @State private var name = ""
  /// In the order they were chosen, which is the order the server receives; it makes the first the lead.
  @State private var botIds: [String] = []
  @State private var pending: GroupCreate?
  @State private var error: String?
  @State private var busy = false
  @State private var suggestingName = false
  var body: some View {
    Form {
      if let error { ErrorBanner(message: error) }
      if let pending { Text("\(pending.name) · \(pending.botIds.count) assistants. The saved request will be checked with the server.") }
      else {
        HintField("Group name", text: Binding(get: { name }, set: { name = GroupLimits.clip($0, to: GroupLimits.name) }))
        if botIds.count >= 2 && OnDeviceIntelligence.isAvailable {
          Button {
            suggestName()
          } label: {
            Label(suggestingName ? "Suggesting name…" : "Suggest group name", systemImage: "sparkles")
          }
          .disabled(suggestingName || busy)
          .accessibilityIdentifier("suggestGroupName")
        }
        Section {
          ForEach((store.bootstrap?.bots ?? []).filter { !["all", "everyone"].contains($0.id.lowercased()) }) { bot in
            Toggle(isOn: Binding(get: { botIds.contains(bot.id) }, set: { if $0 { if !botIds.contains(bot.id) { botIds.append(bot.id) } } else { botIds.removeAll { $0 == bot.id } } })) {
              HStack(spacing: 8) {
                AvatarView(avatar: bot.avatar ?? AvatarConfig(), size: 24, name: bot.name, botId: bot.id, forceReducedMotion: true).accessibilityHidden(true)
                Text(bot.name)
              }
            }
              // The hidden avatar's own label ("Ranch hand: Ready") still reached the switch's label on the
              // iOS 27 simulator, so VoiceOver would read the name twice with a status. Name the switch directly.
              .accessibilityLabel(Text(bot.name))
              .disabled(busy || botIds.count >= 6 && !botIds.contains(bot.id))
          }
        } header: { Text("Choose 2–6 assistants · \(botIds.count) chosen") } footer: {
          if botIds.count == 6 { Text("Six assistants selected. Deselect one to choose another.") }
          if (store.bootstrap?.bots ?? []).contains(where: { botIds.contains($0.id) && !$0.shared && $0.ownerId != nil }) {
            Text("Only you will see this group, because it includes your personal assistant.")
          }
        }
      }
      Button(pending == nil ? "Create group" : "Retry saved group request") { Task { await create() } }.accessibilityIdentifier(pending == nil ? "createGroup" : "retryGroupRequest").disabled(busy || !store.householdReachable || pending == nil && (botIds.count < 2 || name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty))
    }.navigationTitle(pending == nil ? "New group" : "Finish creating group").toolbar { ToolbarItem(placement: .cancellationAction) { Button("Close") { dismiss() } } }
      .task { pending = GroupCreation.pending(scope: store.scope) }
  }
  private func create() async {
    let input = pending ?? GroupCreate(requestId: UUID().uuidString.lowercased(), name: name.trimmingCharacters(in: .whitespacesAndNewlines), botIds: botIds)
    error = nil
    let room = await store.run(busy: $busy, error: $error, household: true, failure: GroupCreation.failure) {
      pending = input
      return try await GroupCreation.submit(input, api: $0.api, scope: $0.scope)
    }
    guard let room else { return }
    pending = nil; onCreated(room); dismiss()
  }
  private func suggestName() {
    guard !suggestingName, botIds.count >= 2 else { return }
    let initialName = name
    let initialSelection = botIds
    let memberNames = (store.bootstrap?.bots ?? []).filter { initialSelection.contains($0.id) }.map(\.name)
    suggestingName = true
    Task {
      defer { suggestingName = false }
      if let suggestion = await OnDeviceIntelligence.suggestGroupTitle(members: memberNames),
        name == initialName, botIds == initialSelection
      {
        name = GroupLimits.clip(suggestion, to: GroupLimits.name)
      }
    }
  }
}
extension AppStore {
  /// A group room's Send. The message is saved as pending under `key` before it posts, so Retry sends the
  /// same request again without a duplicate. It needs the household, checked before anything is saved.
  func sendGroupMessage(
    _ input: GroupSend, room path: String, savedAs key: String, busy: Binding<Bool>?, error: Binding<String?>,
    current: @escaping @MainActor () -> Bool = { true },
    saved: (GroupSend) -> Void
  ) async -> GroupAccepted? {
    await run(
      busy: busy, error: error, household: true,
      failure: { $0.localizedDescription + " The message may have arrived. Retry the same saved message to check, without sending a duplicate." },
      current: current
    ) {
      UserDefaults.standard.set(try JSONEncoder().encode(input), forKey: key); saved(input)
      let receipt: GroupAccepted = try await $0.api.write(path + "/messages", input)
      guard receipt.accepted else { throw NSError(domain: "Group chat", code: 1, userInfo: [NSLocalizedDescriptionKey: "The server did not confirm this message."]) }
      return receipt
    }
  }
}

enum RoomLoadPhase {
  case loading
  case loaded(GroupState)
  case missing

  var state: GroupState? {
    if case .loaded(let value) = self { return value }
    return nil
  }

  var isMissing: Bool {
    if case .missing = self { return true }
    return false
  }
}

enum RoomSendPhase: Equatable {
  case idle
  case sending(GroupSend)
  case stopping
}

/// The room's messages read once per update, so rows look up thread counts and roots instead of each
/// scanning every event while the transcript draws.
struct GroupTranscriptIndex {
  var messages: [GroupEvent] = []
  var transcript: [GroupConversationView.TranscriptEntry] = []
  /// Each thread's first message.
  var roots: [String: GroupEvent] = [:]
  /// Messages in each thread.
  var threadCounts: [String: Int] = [:]
  init(_ events: [GroupEvent] = []) {
    messages = events.filter { Self.isMessage($0) }
    transcript = GroupConversationView.transcript(events)
    for event in messages {
      guard let thread = event.payload.thread_id else { continue }
      threadCounts[thread, default: 0] += 1
      if roots[thread] == nil { roots[thread] = event }
    }
  }
  static func isMessage(_ event: GroupEvent) -> Bool { event.kind == "message.user" || event.kind == "message.member" }
}

/// The group composer's text. Only the composer reads it, so typing redraws the box and never the transcript.
/// Saving waits for typing to pause; a send, leaving the room, or the app leaving the foreground saves at once.
@MainActor @Observable final class GroupDraftStore {
  private(set) var text = ""
  @ObservationIgnored private var key: String?
  @ObservationIgnored private var dirty = false
  private let defaults: UserDefaults
  private let delay: Duration
  /// The save waiting for typing to pause. Tests await it.
  @ObservationIgnored private(set) var saveTask: Task<Void, Never>?
  init(defaults: UserDefaults = .standard, delay: Duration = .milliseconds(300)) {
    self.defaults = defaults; self.delay = delay
  }
  /// Switches to another room's draft, saving the one being left first.
  func open(key: String) {
    flush()
    self.key = key
    text = defaults.string(forKey: key) ?? ""
  }
  func edit(_ value: String) {
    guard value != text else { return }
    text = value
    dirty = true
    saveTask?.cancel()
    let delay = delay
    saveTask = Task { [weak self] in
      // Timer: waits for typing to pause before writing the draft.
      try? await Task.sleep(for: delay)
      guard !Task.isCancelled else { return }
      self?.flush()
    }
  }
  /// Writes an unsaved edit now.
  func flush() {
    saveTask?.cancel(); saveTask = nil
    guard dirty, let key else { return }
    dirty = false
    if text.isEmpty { defaults.removeObject(forKey: key) } else { defaults.set(text, forKey: key) }
  }
  /// Empties the box and its saved copy, as a send does.
  func clear() {
    saveTask?.cancel(); saveTask = nil
    dirty = false
    text = ""
    if let key { defaults.removeObject(forKey: key) }
  }
  /// A message that never left goes back in the box, ahead of anything typed since.
  static func restoring(_ failed: String, into current: String) -> String {
    let typed = current.trimmingCharacters(in: .whitespacesAndNewlines)
    return GroupLimits.clip(typed.isEmpty ? failed : failed + "\n\n" + current, to: GroupLimits.message)
  }
}

/// Per-room state for `GroupConversationView`. Re-initialized fresh on every `(scope, roomId)` change
/// so pending sends, missing status, errors, and busy flags never leak across rooms or accounts.
/// The draft and the find field's typing live in their own views, so a keystroke never redraws the transcript.
struct RoomSessionState {
  /// Pages the room reads when it opens, so a long room opens at its latest messages. The log pages
  /// forward from the oldest event, 200 events a page.
  static let openingPageLimit = 5

  var scope: String?
  var roomId: String
  var generation: Int
  var loadPhase: RoomLoadPhase = .loading
  var sendPhase: RoomSendPhase = .idle
  /// Each change rebuilds `index` once, so rows never rescan the events.
  var events: [GroupEvent] = [] { didSet { index = GroupTranscriptIndex(events) } }
  var index = GroupTranscriptIndex()
  var cursor = 0
  var more = false
  var threadId = ""
  var replyToId = ""
  var filterThreadId: String?
  var unseenCount = 0
  var findOpen = false
  /// The find field's text once typing pauses. The field itself holds what is being typed.
  var findQuery = ""
  var findTarget: String?
  var highlightedEventId: String?
  var sentScrollRequest: UUID?
  /// The room is reading its first pages. Its transcript appears once they land, at the latest message.
  /// The view sets it for each room it opens; a state made elsewhere is already open.
  var opening = false
  var followingLatest = false
  /// The transcript's end is on screen.
  var atLatestEdge = false
  /// The reader's finger is on the transcript (iOS 18+).
  var readerDragging = false
  /// Grace window while an explicit jump or send scroll takes over from lingering deceleration ticks.
  var jumpingUntil: Date = .distantPast
  var suppressPageFollow = false
  var pending: GroupSend?
  /// A fresh message on its way, shown at the end of the transcript until the server's copy arrives.
  var echo: GroupSend?
  var error: String?
  /// The ETag of the log page applied last, so an unchanged poll skips decoding it again.
  var applied: String?
  /// Cleared once an older server refuses a log read that asks for the room state too.
  var combined = true
  var settingsOpen = false

  var isBusy: Bool { sendPhase != .idle }
  var state: GroupState? { loadPhase.state }
  /// Another member made one of its assistants personal, so this group is gone for this person.
  var isMissing: Bool { loadPhase.isMissing }

  func matches(scope: String?, roomId: String, generation: Int) -> Bool {
    self.scope == scope && self.roomId == roomId && self.generation == generation
  }

  mutating func beginSend(_ input: GroupSend, now: Date = Date()) -> Bool {
    guard sendPhase == .idle else { return false }
    sendPhase = .sending(input)
    // A retry already shows its saved message on the retry card and requests no initial scroll,
    // so preserve following and unseen state until the retry actually succeeds.
    if pending == nil {
      echo = input
      followingLatest = true
      unseenCount = 0
      jumpingUntil = now.addingTimeInterval(0.25)
    } else {
      echo = nil
    }
    error = nil
    return true
  }

  /// A send that failed. Returns the text to put back in the box: a fresh message that was never saved
  /// for retry. A saved one stays on the retry card, which resends it without a duplicate.
  mutating func failSend() -> String? {
    defer { echo = nil }
    guard let echo, pending == nil else { return nil }
    return echo.text
  }

  /// The server took the message: the retry card goes and the box leaves the thread.
  mutating func acceptSend() {
    pending = nil
    threadId = ""
    replyToId = ""
  }

  mutating func beginStop() -> Bool {
    guard sendPhase == .idle else { return false }
    sendPhase = .stopping
    error = nil
    return true
  }

  mutating func endAction(scope: String?, roomId: String, generation: Int) {
    guard matches(scope: scope, roomId: roomId, generation: generation) else { return }
    sendPhase = .idle
  }

  /// Returns the events that arrived while the room was open, which are news to its reader.
  @discardableResult
  mutating func applyLoaded(_ value: GroupState, _ page: GroupPage) -> [GroupEvent] {
    let previousCursor = cursor
    // Paging through a long backlog never pulls the reader to its end; opening the room does, at the end.
    suppressPageFollow = !opening && (more || page.has_more)
    loadPhase = .loaded(value)
    error = nil
    let known = Set(events.map(\.id))
    let added = page.events.filter { !known.contains($0.id) }
    if !opening && previousCursor > 0 && !followingLatest {
      unseenCount += added.filter { $0.seq > previousCursor && GroupTranscriptIndex.isMessage($0) }.count
    }
    if let sent = echo, added.contains(where: { Self.carries($0, sent) }) { echo = nil }
    events = (events + added).sorted { $0.seq < $1.seq }
    cursor = page.cursor
    more = page.has_more
    return opening || suppressPageFollow || previousCursor == 0 ? [] : added
  }

  /// Whether `event` is the server's copy of `send`.
  static func carries(_ event: GroupEvent, _ send: GroupSend) -> Bool {
    event.kind == "message.user" && event.payload.thread_id == send.threadId
      && (event.payload.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines) == send.text
  }

  /// Whether the opening room reads another page before it shows: more remain, within the limit.
  func wantsOpeningPage(read pages: Int) -> Bool {
    opening && more && error == nil && !isMissing && state != nil && pages < Self.openingPageLimit
  }

  /// The first pages landed: the transcript shows, following its latest message.
  mutating func finishOpening() {
    opening = false
    followingLatest = true
    unseenCount = 0
  }

  /// The transcript's end came on screen or left it. New messages arriving below a follower keep it
  /// following; only the reader's own drag, or a jump to a message, leaves the end.
  mutating func reachedLatestEdge(_ atEnd: Bool) {
    atLatestEdge = atEnd
    if atEnd { followingLatest = true; unseenCount = 0 }
    else if readerDragging { followingLatest = false }
  }

  mutating func readerDragChanged(_ dragging: Bool) {
    readerDragging = dragging
    if dragging && !atLatestEdge { followingLatest = false }
  }

  /// Starts an explicit jump to the latest message, holding a brief grace window so lingering
  /// upward deceleration ticks from a prior flick cannot cancel the jump before it scrolls.
  mutating func beginJumpToLatest(animated: Bool, now: Date = Date()) {
    unseenCount = 0
    followingLatest = true
    jumpingUntil = now.addingTimeInterval(animated ? 0.5 : 0.25)
  }

  /// An active user drag immediately ends any jump grace window and stops following once away from the end.
  mutating func userDragged() {
    jumpingUntil = .distantPast
    if !atLatestEdge { followingLatest = false }
  }

  /// Updates edge and following state from `List` scroll geometry. Returns `true` when the reader
  /// moved upward away from the latest edge (so any in-flight programmatic jump should cancel).
  /// Content growing below a follower keeps `offsetY` unchanged, so `followingLatest` stays `true`.
  @discardableResult
  mutating func scrollGeometryChanged(
    from previous: GroupScrollMetrics?,
    to next: GroupScrollMetrics,
    now: Date = Date()
  ) -> Bool {
    atLatestEdge = next.atEnd
    if next.atEnd {
      followingLatest = true
      unseenCount = 0
      jumpingUntil = .distantPast
      return false
    }
    if now < jumpingUntil { return false }
    let scrolledUp = previous.map { next.offsetY < $0.offsetY - 1 } ?? false
    if scrolledUp || readerDragging {
      followingLatest = false
      return true
    }
    return false
  }

  /// A scroll that came to rest away from the latest edge without an active jump (such as tapping
  /// the status bar to scroll to the top) stops following so "Jump to latest" appears.
  mutating func scrollSettledIdle(jumping: Bool) {
    if !opening && !jumping && !atLatestEdge && followingLatest {
      followingLatest = false
    }
  }

  /// Next step for `GroupConversationView.settleAtLatest`, ensuring fresh geometry confirms the
  /// end after scrolling to `"group-end"` rather than trusting stale `atLatestEdge`.
  enum SettleAction: Equatable, Sendable {
    case done, lastEvent, end
  }

  static func nextSettleAction(
    step: Int,
    scrolledToEnd: Bool,
    atLatestEdge: Bool,
    hasLastEvent: Bool
  ) -> SettleAction {
    if scrolledToEnd && atLatestEdge { return .done }
    if !scrolledToEnd && step == 0 && !atLatestEdge && hasLastEvent { return .lastEvent }
    return .end
  }

  /// Whether the scroll position shows the transcript's end, allowing `slack` points short of it.
  static func showsLatestEdge(offsetY: CGFloat, visibleHeight: CGFloat, contentHeight: CGFloat, slack: CGFloat = 40) -> Bool {
    offsetY + visibleHeight >= contentHeight - slack
  }

  mutating func markMissing() {
    loadPhase = .missing
    events = []
    echo = nil
    error = nil
  }
}

/// Quantized scroll geometry for `GroupConversationView`'s `List` (whole points avoid sub-pixel churn).
struct GroupScrollMetrics: Equatable, Sendable {
  var offsetY: CGFloat
  var visibleHeight: CGFloat
  var contentHeight: CGFloat
  var atEnd: Bool
  init(offsetY: CGFloat, visibleHeight: CGFloat, contentHeight: CGFloat) {
    let y = offsetY.rounded()
    let visible = visibleHeight.rounded()
    let height = contentHeight.rounded()
    self.offsetY = y
    self.visibleHeight = visible
    self.contentHeight = height
    self.atEnd = RoomSessionState.showsLatestEdge(offsetY: y, visibleHeight: visible, contentHeight: height)
  }
}

/// Follows whether the transcript's end is on screen from the scroll geometry (iOS 18+). iOS 17 has no
/// scroll geometry; there the end row's appearance decides.
private struct GroupEdgeTracking: ViewModifier {
  var changed: (GroupScrollMetrics, GroupScrollMetrics) -> Void
  func body(content: Content) -> some View {
    if #available(iOS 18, *) {
      content.onScrollGeometryChange(for: GroupScrollMetrics.self) { geometry in
        GroupScrollMetrics(
          offsetY: geometry.contentOffset.y,
          visibleHeight: geometry.containerSize.height - geometry.contentInsets.bottom,
          contentHeight: geometry.contentSize.height)
      } action: { old, new in changed(old, new) }
    } else { content }
  }
}

struct GroupConversationView: View {
  var room: GroupRoom; var canSend: Bool
  var onArchived: (() -> Void)? = nil
  @Environment(AppStore.self) private var store
  @Environment(\.colorScheme) private var scheme
  @Environment(\.dynamicTypeSize) private var typeSize
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.scenePhase) private var scenePhase
  @State private var session = RoomSessionState(scope: nil, roomId: "", generation: 0, opening: true)
  @State private var nextGeneration = 0
  /// The box's text. Only the composer reads it, so typing never redraws the transcript.
  @State private var draft = GroupDraftStore()
  /// Clears the jump or find highlight. A newer jump replaces it.
  @State private var highlightTask: Task<Void, Never>?
  /// Settles a jump-to-latest across lazy List rows; cancelled immediately if the reader drags.
  @State private var jumpTask: Task<Void, Never>?
  @State private var jumpToken = UUID()
  /// True only while a finger is touching/dragging the list (not during coasting deceleration),
  /// so an explicit Jump to latest interrupts deceleration while a real touch still yields to the user.
  @State private var readerTouching = false
  @FocusState private var findFocused: Bool
  @State private var visible = false
  @FocusState private var composerFocused: Bool
  /// Loads run one at a time; a reset for another account or room makes one still running stale.
  @State private var loads = SerialRefresh()
  private var path: String { "/groups/\(APIClient.component(room.id))" }
  private var key: String { "group.send.\(store.scope ?? ""):\(room.id)" }
  /// The room's members as the server last reported them, or as home listed them before the first read.
  private var members: [GroupMember] { Self.members(session.state, room: room) }
  static func members(_ state: GroupState?, room: GroupRoom) -> [GroupMember] { state?.room.members ?? room.members }
  private var advanced: Bool { store.bootstrap?.preferences.presentation == "advanced" }
  private var status: String { GroupActivity.status(session.state?.driver_status, context: session.state?.context, members: members) }
  /// Who is working right now. Advanced adds each one's tool and round.
  private var working: [GroupActivity.Line] { GroupActivity.lines(session.state?.driver_status, members: members, advanced: advanced) }
  /// A group that disappeared keeps none of its name, members or messages on screen.
  static func identity(_ room: GroupRoom, missing: Bool) -> (title: String, members: String?) {
    missing ? ("Group chat", nil) : (room.name, room.members.map { "\($0.display_name ?? $0.profile) (@\($0.handle))" }.joined(separator: " · "))
  }
  private var findMatches: [GroupEvent] { Self.findMatches(messages, query: session.findQuery) }
  static func findMatches(_ messages: [GroupEvent], query: String) -> [GroupEvent] {
    let needle = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard !needle.isEmpty else { return [] }
    return messages.filter { event in
      if (event.payload.text ?? "").lowercased().contains(needle) { return true }
      return (event.payload.files ?? []).contains { $0.name.lowercased().contains(needle) }
    }
  }
  private var filteredTranscript: [TranscriptEntry] {
    guard let filterThreadId = session.filterThreadId else { return transcript }
    return transcript.filter { $0.event.payload.thread_id == filterThreadId }
  }
  /// The message on its way, in the thread being shown.
  private var visibleEcho: GroupSend? {
    guard let echo = session.echo, session.filterThreadId == nil || session.filterThreadId == echo.threadId else { return nil }
    return echo
  }
  private var showJumpButton: Bool {
    session.state != nil && !session.isMissing && !session.opening && !session.followingLatest && !session.atLatestEdge && !messages.isEmpty
  }
  var body: some View {
    let identity = Self.identity(session.state?.room ?? room, missing: session.isMissing)
    let index = session.index
    let shown = !session.opening
    let jump = showJumpButton
    ScrollViewReader { proxy in
    VStack(spacing: 0) {
      if let activeFilter = session.filterThreadId, shown && session.state != nil && !session.isMissing {
        threadFilterBanner(activeFilter, root: index.roots[activeFilter])
      }
      List {
        if session.isMissing || session.error != nil || session.state == nil || !shown {
          Section {
            if session.isMissing { Text("That group chat is no longer available to you.").font(.footnote) }
            else if let error = session.error { ErrorBanner(message: error) }
            if (session.state == nil || !shown) && session.error == nil && !session.isMissing && !store.sessionExpired { ProgressView("Opening group…") }
          }
        }
        if shown {
          Section {
            ForEach(filteredTranscript) { entry in
              if let line = GroupActivity.assignment(entry.event, members: members) ?? GroupActivity.notice(entry.event) {
                Text(line).font(.footnote).foregroundStyle(Palette.muted).listRowBackground(Color.clear).id(entry.id)
              } else {
                let startsThreadRun = entry.event.payload.thread_id != entry.previousThread
                messageRow(entry.event, root: startsThreadRun ? entry.event.payload.thread_id.flatMap { index.roots[$0] } : nil,
                  threadCounts: index.threadCounts, proxy: proxy).id(entry.id)
              }
            }
            if let echo = visibleEcho { echoRow(echo) }
            if session.more { Button("Load more messages") { Task { await load() } }.listRowBackground(Color.clear) }
            if session.state != nil && !session.isMissing && messages.isEmpty && visibleEcho == nil {
              Text("Start a discussion. Use @handle to address an assistant.").font(.footnote).foregroundStyle(Palette.muted).listRowBackground(Color.clear)
            }
          } header: {
            if let members = identity.members {
              VStack(alignment: .leading, spacing: 4) {
                Text(GroupRosterReview.audience(self.members.map(\.profile), bots: store.knownBots)?.label ?? "Check group access")
                  .font(.footnote.weight(.semibold))
                Text(members).font(.footnote).foregroundStyle(Palette.muted)
                if let purpose = session.state?.context?.purpose, !purpose.isEmpty { Text(purpose).font(.footnote).foregroundStyle(.primary) }
              }.textCase(nil)
            }
          }
          if session.state?.driver_status?.working == true || !(session.state?.driver_status?.pending_actions.isEmpty ?? true) {
            Section {
              if session.state?.driver_status?.working == true { Button(danger: "Stop discussion") { Task { await stop() } }.disabled(session.isBusy || !canSend || !store.householdReachable) }
              ForEach(session.state?.driver_status?.pending_actions ?? []) { action in
                Text("The last turn from \(Self.requesterName(action, members: members)) is unconfirmed. Open this group again to review it before retrying.").font(.footnote)
              }
            }
          }
          if !working.isEmpty && !session.isMissing {
            Section {
              ForEach(working) { line in
                HStack(spacing: 8) {
                  assistantAvatar(line.memberId)
                  VStack(alignment: .leading, spacing: 2) {
                    Text(line.sentence).font(.subheadline).foregroundStyle(Palette.muted)
                    if let round = line.round { Text(round).font(.caption).foregroundStyle(Palette.muted) }
                  }
                }.accessibilityElement(children: .combine).accessibilityIdentifier("groupActivity.\(line.memberId)")
              }
            }
          }
          if session.state != nil {
            // The scroll target for the latest message. On iOS 17 its appearance also tells whether the end is on screen;
            // iOS 18+ reads the scroll geometry, since the list builds rows ahead of the screen.
            Color.clear.frame(height: 1).id("group-end").accessibilityHidden(true).listRowInsets(EdgeInsets()).listRowSeparator(.hidden).listRowBackground(Color.clear)
              .onAppear { if #unavailable(iOS 18) { session.reachedLatestEdge(true) } }
              .onDisappear { if #unavailable(iOS 18) { session.atLatestEdge = false; session.followingLatest = false } }
          }
        }
      }
      // A fresh list once the first pages land, so `.initialOffset` puts Frame 0 at the latest message.
      .id(shown)
      .transcriptInitialBottomAnchor()
      .modifier(GroupEdgeTracking { old, new in
        let needsUpdate = session.atLatestEdge != new.atEnd
          || (session.followingLatest && !new.atEnd && new.offsetY < old.offsetY - 1)
        if needsUpdate, session.scrollGeometryChanged(from: old, to: new) {
          jumpTask?.cancel(); jumpTask = nil
        }
      })
      .modifier(OnDrag(action: {
        session.userDragged()
        jumpTask?.cancel(); jumpTask = nil
      }, interactingChanged: { touching in
        readerTouching = touching
      }, readerScrollingChanged: { scrolling in
        if session.readerDragging != scrolling { session.readerDragChanged(scrolling) }
      }, idleChanged: { idle in
        if idle { session.scrollSettledIdle(jumping: jumpTask != nil) }
      }))
      .scrollDismissesKeyboard(.interactively)
      // A short room cannot be dragged, so a tap on the transcript puts the keyboard away too. It runs
      // beside the rows' own buttons rather than instead of them.
      .simultaneousGesture(TapGesture().onEnded { if composerFocused { composerFocused = false } })
      .householdListBackground()
      .environment(\.ownBubbleFill, ownBubbleFill)
      .overlay(alignment: .bottom) {
        ZStack { if jump { jumpToLatestButton(proxy) } }
          .animation(reduceMotion ? nil : .easeOut(duration: 0.15), value: jump)
      }
      .safeAreaInset(edge: .top, spacing: 0) {
        if session.findOpen && session.state != nil && !session.isMissing { findBar(proxy) }
      }
      .safeAreaInset(edge: .bottom, spacing: 0) { composer }
    }
    .navigationTitle(identity.title).refreshable { await load() }
    .toolbar {
      if session.state != nil && !session.isMissing {
        ToolbarItemGroup(placement: .primaryAction) {
          Button { openFind() } label: { Label("Find in group", systemImage: "magnifyingglass") }
            .accessibilityIdentifier("groupFind")
          if session.state?.context != nil {
            Button { session.settingsOpen = true } label: { Label("Group settings", systemImage: "gearshape") }
              .accessibilityIdentifier("groupSettings")
          }
        }
      }
    }
    .sheet(isPresented: $session.settingsOpen) {
      if let state = session.state, let context = state.context {
        NavigationStack {
          GroupSettingsView(
            roomId: room.id,
            name: state.room.name,
            members: state.room.members,
            context: context,
            maxRounds: state.driver_status?.max_rounds ?? GroupLimits.defaultMaxRounds,
            onSaved: { Task { await load() } },
            onArchived: onArchived.map { callback in
              {
                session.settingsOpen = false
                callback()
              }
            }
          )
        }
      }
    }
    .onAppear { visible = true }
    .onDisappear { visible = false; jumpTask?.cancel(); jumpTask = nil; draft.flush() }
    .onChange(of: scenePhase) { _, phase in if phase != .active { draft.flush() } }
    .onChange(of: store.keyboardCommand) { _, command in
      guard visible, !session.isMissing, let command else { return }
      switch command.kind {
      case .find: openFind()
      case .focusComposer: composerFocused = true
      case .jumpLatest: jumpToLatest(proxy)
      default: break
      }
    }
    // The committed query changes once typing pauses, so the room is scanned once per pause, not per key.
    .onChange(of: session.findQuery) { _, _ in
      session.findTarget = nil
      if let newest = findMatches.last {
        session.findTarget = newest.id
        jumpToEvent(newest.id, proxy: proxy)
      }
    }
    .task(id: "\(store.scope ?? ""):\(room.id)") {
      nextGeneration += 1
      let currentKey = key
      var fresh = RoomSessionState(scope: store.scope, roomId: room.id, generation: nextGeneration)
      fresh.opening = true
      if let data = UserDefaults.standard.data(forKey: currentKey) {
        fresh.pending = try? JSONDecoder().decode(GroupSend.self, from: data)
      }
      highlightTask?.cancel(); highlightTask = nil
      jumpTask?.cancel(); jumpTask = nil
      readerTouching = false
      draft.open(key: currentKey + ":draft")
      session = fresh
      // The log pages forward from the oldest event, so a long room reads its newer pages before it
      // shows, and opens at its latest messages.
      await load()
      var pages = 1
      while !Task.isCancelled && session.wantsOpeningPage(read: pages) { await load(); pages += 1 }
      guard !Task.isCancelled else { return }
      session.finishOpening()
      scrollToLatest(proxy)
    }
    // The server announces new events on the app event stream; this slow poll only covers a
    // stream that failed unnoticed, and the room's state.
    .watchingGroup(room.id) { if !session.isMissing { await load() } }
    .pollWhileActive(id: "\(store.scope ?? ""):\(room.id)", every: Self.fallbackInterval) { if !session.isMissing { await load() } }
    .onChange(of: messages.last?.id) { _, _ in
      if !session.opening && session.followingLatest && !session.suppressPageFollow { scrollToLatest(proxy) }
    }
    .onChange(of: session.sentScrollRequest) { _, request in
      if request != nil && session.followingLatest { scrollToLatest(proxy) }
    }
    // The keyboard rising shortens the transcript; a reader at the latest message stays there.
    .onChange(of: composerFocused) { _, focused in if focused && session.followingLatest && !session.opening { scrollToLatest(proxy) } }
    }
  }
  private func openFind() {
    session.findOpen = true
    Task { @MainActor in findFocused = true }
  }
  private func closeFind() {
    session.findOpen = false
    session.findQuery = ""
    session.findTarget = nil
  }
  private func stepFind(_ delta: Int, proxy: ScrollViewProxy) {
    let list = findMatches
    guard !list.isEmpty else { session.findTarget = nil; return }
    let current = session.findTarget.flatMap { id in list.firstIndex { $0.id == id } }
    let index: Int
    if let current { index = (current + delta + list.count) % list.count }
    else { index = delta < 0 ? list.count - 1 : 0 }
    let target = list[index]
    session.findTarget = target.id
    jumpToEvent(target.id, proxy: proxy)
  }
  private func findBar(_ proxy: ScrollViewProxy) -> some View {
    let list = findMatches
    let position = session.findTarget.flatMap { id in list.firstIndex { $0.id == id } }
    let needle = session.findQuery.trimmingCharacters(in: .whitespacesAndNewlines)
    let status = needle.isEmpty ? "" : list.isEmpty ? "No matches" : "\((position ?? list.count - 1) + 1) of \(list.count)"
    return GroupFindBar(
      committed: session.findQuery, status: status, hasMatches: !list.isEmpty, focused: $findFocused,
      commit: { session.findQuery = $0 }, step: { stepFind($0, proxy: proxy) }, close: { closeFind() }
    )
    .padding(.horizontal, 12).padding(.top, 6).padding(.bottom, 4)
  }
  private func threadFilterBanner(_ activeThreadId: String, root: GroupEvent?) -> some View {
    HStack(spacing: 8) {
      Image(systemName: "line.3.horizontal.decrease.circle.fill").foregroundStyle(Palette.accent).accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 2) {
        Text("Showing thread").font(.footnote.weight(.semibold))
        if let root {
          Text(context(root)).font(.caption).foregroundStyle(Palette.muted).lineLimit(1)
        }
      }.frame(maxWidth: .infinity, alignment: .leading)
      Button(touch: "Show all") { session.filterThreadId = nil }
        .font(.footnote.weight(.semibold))
        .accessibilityIdentifier("groupShowAllMessages")
    }
    .padding(.horizontal, 14).padding(.vertical, 4)
    .background(Palette.accentSoft)
    .accessibilityIdentifier("groupThreadFilterBanner")
  }
  private func jumpToLatestButton(_ proxy: ScrollViewProxy) -> some View {
    let label = session.unseenCount == 0 ? "Jump to latest" : "\(session.unseenCount) new \(session.unseenCount == 1 ? "message" : "messages")"
    return Button { jumpToLatest(proxy) } label: {
      Label(label, systemImage: "arrow.down").font(.subheadline).padding(.horizontal, 16).padding(.vertical, 10)
        .glassSurface(Capsule(), interactive: true)
    }
    .buttonStyle(.plain)
    .accessibilityLabel(session.unseenCount == 0 ? label : label + ", jump to latest")
    .accessibilityIdentifier("groupJumpToLatest")
    .padding(.bottom, 12)
    .transition(.opacity)
  }
  private func jumpToLatest(_ proxy: ScrollViewProxy) {
    let animated = !reduceMotion
    session.beginJumpToLatest(animated: animated)
    highlightTask?.cancel(); highlightTask = nil
    settleAtLatest(proxy, animated: animated)
  }
  private func settleAtLatest(_ proxy: ScrollViewProxy, animated: Bool) {
    jumpTask?.cancel()
    jumpTask = nil
    let gen = session.generation
    let token = UUID()
    jumpToken = token
    jumpTask = Task { @MainActor in
      defer { if jumpToken == token { jumpTask = nil } }
      await Task.yield()
      guard !Task.isCancelled, session.generation == gen, session.followingLatest, !readerTouching else { return }
      var scrolledToEnd = false
      if animated {
        withAnimation(.easeOut(duration: 0.3)) { proxy.scrollTo("group-end", anchor: .bottom) }
        scrolledToEnd = true
        // Timer: waits for the 0.3s glide animation before verifying the list reached the end.
        try? await Task.sleep(for: .milliseconds(340))
      }
      for step in 0..<8 {
        if step > 0 {
          // Timer: waits roughly two display frames for List row measurement and geometry to settle.
          try? await Task.sleep(for: .milliseconds(32))
        }
        guard !Task.isCancelled, session.generation == gen, session.followingLatest, !readerTouching else { return }
        switch RoomSessionState.nextSettleAction(
          step: step,
          scrolledToEnd: scrolledToEnd,
          atLatestEdge: session.atLatestEdge,
          hasLastEvent: filteredTranscript.last != nil)
        {
        case .done:
          return
        case .lastEvent:
          if let lastId = filteredTranscript.last?.id {
            proxy.scrollTo(lastId, anchor: .bottom)
          }
        case .end:
          proxy.scrollTo("group-end", anchor: .bottom)
          scrolledToEnd = true
        }
      }
    }
  }
  private func jumpToEvent(_ eventId: String, proxy: ScrollViewProxy) {
    jumpTask?.cancel(); jumpTask = nil
    if session.filterThreadId != nil && !filteredTranscript.contains(where: { $0.id == eventId }) {
      session.filterThreadId = nil
    }
    let gen = session.generation
    session.highlightedEventId = eventId
    // The reader went to a message, so one arriving meanwhile never pulls them away from it.
    session.followingLatest = false
    highlightTask?.cancel()
    highlightTask = Task { @MainActor in
      if reduceMotion { proxy.scrollTo(eventId, anchor: .center) }
      else { withAnimation(.easeOut(duration: 0.3)) { proxy.scrollTo(eventId, anchor: .center) } }
      // Timer: clears the jump/find highlight after 2.4 seconds, matching web.
      try? await Task.sleep(for: .seconds(2.4))
      guard !Task.isCancelled else { return }
      if session.generation == gen && session.highlightedEventId == eventId { session.highlightedEventId = nil }
    }
  }
  private func copyMessage(_ text: String) {
    UIPasteboard.general.string = text
    AccessibilityNotification.Announcement("Copied").post()
  }
  /// Focuses the box after the transcript's tap, which puts the keyboard away, has run.
  private func focusComposer() {
    Task { @MainActor in composerFocused = true }
  }
  private func quoteMessage(_ text: String) {
    guard !session.isBusy, session.pending == nil, canSend else { return }
    let block = ReplyQuote.block(text)
    let trimmed = draft.text.trimmingCharacters(in: .whitespacesAndNewlines)
    let combined = trimmed.isEmpty ? block : trimmed + "\n\n" + block
    draft.edit(GroupLimits.clip(combined, to: GroupLimits.message))
    focusComposer()
    AccessibilityNotification.Announcement("Quoted in your message.").post()
  }
  private func scrollToLatest(_ proxy: ScrollViewProxy) {
    settleAtLatest(proxy, animated: false)
  }
  private var composer: some View {
    GroupComposerView(
      draft: draft, members: members, canSend: canSend, busy: session.isBusy,
      // While a fresh message is on its way the transcript shows it, so the box stays free for the next one.
      retry: session.echo == nil ? session.pending : nil,
      replyContext: session.threadId.isEmpty ? nil : (replyingTo.map(context) ?? "Earlier messages in this thread"),
      status: status, focused: $composerFocused,
      send: { Task { await send() } },
      newTopic: { session.threadId = ""; session.replyToId = ""; composerFocused = true }
    )
  }
  /// A message on its way, at the end of the transcript until the server's copy arrives.
  private func echoRow(_ echo: GroupSend) -> some View {
    let own = style == .bubbles
    return VStack(alignment: own ? .trailing : .leading, spacing: 4) {
      Text(echo.text).font(.body).multilineTextAlignment(.leading)
        .padding(.horizontal, 14).padding(.vertical, 10)
        .background(Palette.accentSoft, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
      Text("Sending…").font(.caption).foregroundStyle(Palette.muted)
    }
    .frame(maxWidth: .infinity, alignment: own ? .trailing : .leading)
    .opacity(0.6)
    .accessibilityElement(children: .combine)
    .accessibilityLabel("Sending: \(echo.text)")
    .accessibilityIdentifier("groupPendingEcho")
    .listRowBackground(Color.clear)
    .listRowSeparator(.hidden)
    .listRowInsets(EdgeInsets(top: 10, leading: 12, bottom: 10, trailing: 12))
  }
  private var messages: [GroupEvent] { session.index.messages }
  /// One row of the room: a message, knowing the thread of the message before it, the lead's hand-off or a notice.
  struct TranscriptEntry: Identifiable { var event: GroupEvent; var previousThread: String?; var id: String { event.id } }
  /// Messages, with the lead's hand-offs and the room's notices between them.
  private var transcript: [TranscriptEntry] { session.index.transcript }
  nonisolated static func transcript(_ events: [GroupEvent]) -> [TranscriptEntry] {
    var previous: String?
    var entries: [TranscriptEntry] = []
    for event in events {
      if event.kind == "room.assignment" || GroupActivity.notice(event) != nil { entries.append(TranscriptEntry(event: event, previousThread: nil)) }
      else if GroupTranscriptIndex.isMessage(event) {
        entries.append(TranscriptEntry(event: event, previousThread: previous)); previous = event.payload.thread_id
      }
    }
    return entries
  }
  private var replyingTo: GroupEvent? { messages.first { $0.id == session.replyToId } ?? session.index.roots[session.threadId] }
  private func context(_ event: GroupEvent) -> String {
    let text = (event.payload.text ?? "")
      .replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
      .trimmingCharacters(in: .whitespacesAndNewlines)
    let summary: String
    if !text.isEmpty {
      summary = String(text.prefix(100))
    } else if let files = event.payload.files, !files.isEmpty {
      summary = files.count == 1 ? files[0].name : "\(files[0].name) (+\(files.count - 1) more)"
    } else {
      summary = "Message"
    }
    return "\(author(event)): \(summary)"
  }
  @ViewBuilder private func assistantAvatar(_ id: String?) -> some View {
    if let bot = store.bootstrap?.bots.first(where: { $0.id == id }) {
      AvatarView(avatar: bot.avatar ?? AvatarConfig(), size: 24, name: bot.name, botId: bot.id, forceReducedMotion: true).accessibilityHidden(true)
    }
  }
  /// Names the assistant whose turn is unconfirmed from the room's current members.
  static func requesterName(_ action: GroupAction, members: [GroupMember]) -> String {
    let member = members.first { $0.member_id == action.member_id }
    return member?.display_name ?? member?.profile ?? "Assistant"
  }
  /// The person's chat style: Bubbles unless they chose Classic, as in a conversation.
  private var style: ChatStyle { (store.bootstrap?.preferences ?? Preferences()).chatStyleChoice }
  /// The person's solid bubbles take the app's green in a group, which has no one assistant's color.
  private var ownBubbleFill: Color? {
    guard style == .bubbles, store.bootstrap?.preferences.ownBubbleChoice == .solid, let fill = SolidBubble.fill(GroupBubbles.solidColor) else { return nil }
    return Color(hex: fill)
  }
  @ViewBuilder private func messageRow(_ event: GroupEvent, root: GroupEvent?, threadCounts: [String: Int], proxy: ScrollViewProxy) -> some View {
    switch GroupBubbles.row(event, userId: store.bootstrap?.user.id, style: style) {
    case .classic(let own): classicRow(event, root: root, own: own, threadCounts: threadCounts, proxy: proxy)
    case .bubbles(let own, let segments): bubbleRow(event, root: root, own: own, segments: segments, threadCounts: threadCounts, proxy: proxy)
    }
  }
  private func isHighlighted(_ event: GroupEvent) -> Bool {
    session.highlightedEventId == event.id || session.findTarget == event.id
  }
  @ViewBuilder private func messageContextMenu(_ event: GroupEvent) -> some View {
    let text = event.payload.text ?? ""
    if !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      Button("Copy message", systemImage: "doc.on.doc") { copyMessage(text) }
      Button("Quote in reply", systemImage: "text.quote") { quoteMessage(text) }
        .disabled(session.isBusy || session.pending != nil || !canSend)
    }
    if let thread = event.payload.thread_id {
      Button("Reply in thread", systemImage: "arrowshape.turn.up.left") {
        session.threadId = thread; session.replyToId = event.id; focusComposer()
      }.disabled(session.isBusy || session.pending != nil || !canSend)
      Button(session.filterThreadId == thread ? "Show all messages" : "Show thread", systemImage: "line.3.horizontal.decrease.circle") {
        session.filterThreadId = session.filterThreadId == thread ? nil : thread
      }
    }
  }
  /// Bubbles: the speaker line, then the message laid out as a reply, with the person's own at the trailing edge and
  /// everyone else's at the leading edge. The bubbles separate the rows, so the rows lose their cards.
  private func bubbleRow(_ event: GroupEvent, root: GroupEvent?, own: Bool, segments: [ReplySegment], threadCounts: [String: Int], proxy: ScrollViewProxy) -> some View {
    // At an accessibility size the time goes under the name, which otherwise wraps a word to a line beside it.
    let speakerLine = typeSize.isAccessibilitySize
      ? AnyLayout(VStackLayout(alignment: own ? .trailing : .leading, spacing: 2)) : AnyLayout(HStackLayout(alignment: .center, spacing: 12))
    let highlighted = isHighlighted(event)
    let files = event.payload.files ?? []
    return VStack(alignment: own ? .trailing : .leading, spacing: 0) {
      speakerLine {
        HStack(alignment: .center, spacing: 8) {
          if event.kind == "message.member" { assistantAvatar(event.payload.member_id ?? event.actor?.id) }
          Text(author(event)).font(.subheadline.bold())
          if let routine = GroupActivity.scheduledPost(event) { routineTag(routine.failed) }
        }
        WhenText(date: Date(timeIntervalSince1970: event.created_at)).font(.caption).foregroundStyle(Palette.muted)
      }
      // One stop for VoiceOver, so the speaker is read right before what they said.
      .accessibilityElement(children: .combine).accessibilityIdentifier("groupSpeaker-\(event.id)")
      .padding(.bottom, 6)
      if let root, root.id != event.id { threadContext(root, thread: event.payload.thread_id, proxy: proxy).padding(.bottom, 6) }
      if !segments.isEmpty {
        BubbledReplyView(segments: segments, messageId: event.id, endsReply: true, own: own)
      }
      if !files.isEmpty {
        VStack(alignment: own ? .trailing : .leading, spacing: 8) {
          ForEach(files) { FileAttachmentView(file: $0) }
        }
        .padding(.top, segments.isEmpty ? 0 : 8)
      }
      if let thread = event.payload.thread_id {
        HStack(spacing: 12) {
          replyInThread(event, thread: thread)
          if (threadCounts[thread] ?? 0) > 1 || session.filterThreadId == thread {
            threadFilterButton(thread)
          }
        }.padding(.top, 4)
      }
    }.frame(maxWidth: .infinity, alignment: own ? .trailing : .leading)
      .overlay(alignment: .leading) { if session.replyToId == event.id { selectionBar } }
      .overlay { if highlighted { RoundedRectangle(cornerRadius: 12).stroke(Palette.accent, lineWidth: 2).padding(-4) } }
      .contextMenu { messageContextMenu(event) }
      .listRowBackground(session.replyToId == event.id || highlighted ? Palette.accentSoft : Color.clear)
      .listRowSeparator(.hidden)
      .listRowInsets(EdgeInsets(top: 10, leading: 12, bottom: 10, trailing: 12))
  }
  private func routineTag(_ failed: Bool) -> some View {
    Text(failed ? "Routine failed" : "Routine").font(.caption.weight(.semibold)).foregroundStyle(Palette.muted)
      .padding(.horizontal, 8).padding(.vertical, 2).overlay(Capsule().strokeBorder(Palette.line))
  }
  private func threadContext(_ root: GroupEvent, thread: String?, proxy: ScrollViewProxy) -> some View {
    _ = thread
    return Button { jumpToEvent(root.id, proxy: proxy) } label: {
      Text("In thread with \(context(root))").font(.footnote).foregroundStyle(Palette.muted)
        .multilineTextAlignment(.leading)
        .padding(.leading, 8).overlay(alignment: .leading) { Rectangle().fill(Palette.accent).frame(width: 2) }
    }
    .buttonStyle(.plain)
    .accessibilityHint("Scrolls to the start of this thread")
  }
  /// A small capsule with a full 44-point target, as the row's other controls have.
  private func threadFilterButton(_ thread: String) -> some View {
    let active = session.filterThreadId == thread
    return Button { session.filterThreadId = active ? nil : thread } label: {
      Text(active ? "Show all" : "Show thread").font(.caption.weight(.medium)).foregroundStyle(Palette.accent)
        .padding(.horizontal, 10).padding(.vertical, 4)
        .background(Palette.accentSoft, in: Capsule())
        .frame(minHeight: 44).contentShape(Rectangle())
    }
    // Borderless keeps each of the row's buttons its own target in a list row.
    .buttonStyle(.borderless)
  }
  private func replyInThread(_ event: GroupEvent, thread: String) -> some View {
    Button(touch: "Reply in thread") { session.threadId = thread; session.replyToId = event.id; focusComposer() }
      .font(.subheadline).buttonStyle(.borderless).disabled(session.isBusy || session.pending != nil || !canSend)
      .accessibilityLabel("Reply in thread to \(context(event))")
  }
  private var selectionBar: some View { Rectangle().fill(Palette.accent).frame(width: 3).padding(.vertical, 6).offset(x: -8) }
  /// Classic: the group's log, each message a card at the column's width with the person's own in the rail wash.
  private func classicRow(_ event: GroupEvent, root: GroupEvent?, own: Bool, threadCounts: [String: Int], proxy: ScrollViewProxy) -> some View {
    let highlighted = isHighlighted(event)
    let isMember = event.kind == "message.member"
    let text = event.payload.text ?? ""
    let hasText = !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    let parts = hasText ? GroupBubbles.parts(text, isMember: isMember) : []
    let files = event.payload.files ?? []
    return VStack(alignment: .leading, spacing: 8) {
      HStack(alignment: .center, spacing: 8) {
        if isMember { assistantAvatar(event.payload.member_id ?? event.actor?.id) }
        Text(author(event)).font(.subheadline.bold())
        if let routine = GroupActivity.scheduledPost(event) { routineTag(routine.failed) }
        Spacer()
        WhenText(date: Date(timeIntervalSince1970: event.created_at)).font(.caption).foregroundStyle(Palette.muted)
      }
      if let root, root.id != event.id { threadContext(root, thread: event.payload.thread_id, proxy: proxy) }
      ForEach(parts) { part in
        if let markdown = part.markdown { MarkdownView(text: markdown) }
        if let inline = part.inline { InlineUiView(document: inline) }
        if let cards = part.cards { ForEach(cards) { card in InteractiveReplyCard(card: card, messageId: event.id) } }
      }
      ForEach(files) { FileAttachmentView(file: $0) }
      if let thread = event.payload.thread_id {
        HStack(spacing: 12) {
          replyInThread(event, thread: thread)
          if (threadCounts[thread] ?? 0) > 1 || session.filterThreadId == thread {
            threadFilterButton(thread)
          }
        }
      }
    }.overlay(alignment: .leading) {
      if session.replyToId == event.id { selectionBar }
    }.overlay {
      if highlighted { RoundedRectangle(cornerRadius: 10).stroke(Palette.accent, lineWidth: 2) }
    }.contextMenu { messageContextMenu(event) }
      .listRowBackground(session.replyToId == event.id || highlighted ? Palette.accentSoft : own ? Palette.rail(scheme) : Palette.raised(scheme))
  }
  private func author(_ event: GroupEvent) -> String {
    if let routine = GroupActivity.scheduledPost(event) { return routine.name }
    if event.kind == "message.user" { return (event.sender?.id ?? event.actor?.id) == store.bootstrap?.user.id ? "You" : Self.memberName(event) }
    return Self.assistantName(event, members: members)
  }
  /// While the room is watched, new events arrive by notice; this poll is the fallback.
  static let fallbackInterval: Duration = .seconds(30)
  /// The household member who wrote a message, when the server recorded it.
  static func memberName(_ event: GroupEvent) -> String {
    let name = event.sender?.name.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    return name.isEmpty ? "Household member" : name
  }
  /// Matches the author by the event's actor as well as its payload, like the web.
  static func assistantName(_ event: GroupEvent, in room: GroupRoom) -> String { assistantName(event, members: room.members) }
  static func assistantName(_ event: GroupEvent, members: [GroupMember]) -> String {
    let member = members.first { $0.member_id == event.actor?.id || $0.member_id == event.payload.member_id }
    return member?.display_name ?? member?.profile ?? event.actor?.id ?? event.payload.member_id ?? "Assistant"
  }
  private enum Fetched {
    case unchanged
    case gone
    case combined(GroupState, GroupPage, etag: String?)
    /// `downgraded` when this server cannot send the room state with the log.
    case separate(GroupState, GroupPage, downgraded: Bool)
  }
  /// Reloads the room. The stream, the fallback poll and actions all ask; their loads run one at a
  /// time, so a slow response never lands over a newer snapshot.
  private func load() async { await loads.run { await loadOnce() } }
  /// One request a poll: the log brings the room state along, so the server reads it from the runtime once.
  private func loadOnce() async {
    let since = session.cursor, tag = session.applied, wantsCombined = session.combined
    let generation = session.generation, loadScope = store.scope, loadRoomId = room.id, loadPath = path
    let isCurrent: @MainActor () -> Bool = {
      session.matches(scope: loadScope, roomId: loadRoomId, generation: generation)
        && store.scope == loadScope && room.id == loadRoomId
    }
    let errorBinding = Binding<String?>(
      get: { isCurrent() ? session.error : nil },
      set: { if isCurrent() { session.error = $0 } }
    )
    let fetched: Fetched? = await store.run(error: errorBinding, current: isCurrent) { context in
      var downgraded = false
      do {
        if wantsCombined {
          do {
            let response: (value: GroupPage?, etag: String?) = try await context.api.changed("\(loadPath)/log?since=\(since)&state=1", since: tag)
            // The page applied last time, unchanged: nothing to decode or redraw.
            guard let page = response.value else { return .unchanged }
            if let value = page.state { return .combined(value, page, etag: response.etag) }
            downgraded = true
          } catch let failure as APIError where failure.status == 400 { downgraded = true }
        }
        let value: GroupState = try await context.api.get(loadPath)
        let page: GroupPage = try await context.api.get("\(loadPath)/log?since=\(since)")
        return .separate(value, page, downgraded: downgraded)
      } catch let failure as APIError where failure.status == 404 { return .gone }
    }
    // The room was reset for another account or room meanwhile: this snapshot is for the old one.
    guard isCurrent() else { return }
    switch fetched {
    case nil: return
    case .unchanged?: if session.error != nil { session.error = nil }
    case .gone?: session.markMissing()
    case .combined(let value, let page, let etag)?: announce(session.applyLoaded(value, page)); session.applied = etag
    case .separate(let value, let page, let downgraded)?:
      if downgraded { session.combined = false }
      announce(session.applyLoaded(value, page))
    }
  }
  private func announce(_ arrived: [GroupEvent]) {
    guard visible, let text = GroupActivity.announcement(arrived, userId: store.bootstrap?.user.id, author: { author($0) }) else { return }
    AccessibilityNotification.Announcement(text).post()
  }
  /// Sends the box, or retries the saved message. A fresh message leaves the box at once and shows at the end
  /// of the transcript until the server's copy arrives; one that never left goes back in the box.
  private func send() async {
    guard !session.isBusy else { return }
    let fresh = session.pending == nil
    let text = draft.text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !fresh || (!text.isEmpty && GroupLimits.fits(text, GroupLimits.message)) else { return }
    let targetThread = !session.threadId.isEmpty ? session.threadId : (session.filterThreadId ?? UUID().uuidString.lowercased())
    let input = session.pending ?? GroupSend(requestId: UUID().uuidString.lowercased(), threadId: targetThread, text: text)
    let sendScope = store.scope, sendRoomId = room.id, sendGen = session.generation
    let sendKey = key, sendPath = path
    guard session.beginSend(input) else { return }
    defer { session.endAction(scope: sendScope, roomId: sendRoomId, generation: sendGen) }
    if fresh {
      draft.clear()
      session.sentScrollRequest = UUID()
    }
    let isCurrent: @MainActor () -> Bool = {
      session.matches(scope: sendScope, roomId: sendRoomId, generation: sendGen)
        && store.scope == sendScope && room.id == sendRoomId
    }
    let errorBinding = Binding<String?>(
      get: { isCurrent() ? session.error : nil },
      set: { if isCurrent() { session.error = $0 } }
    )
    let receipt = await store.sendGroupMessage(
      input, room: sendPath, savedAs: sendKey, busy: nil, error: errorBinding, current: isCurrent
    ) { saved in
      if isCurrent() { session.pending = saved }
    }
    guard receipt != nil else {
      if isCurrent() {
        store.buzz(.failed)
        if let restored = session.failSend() { draft.edit(GroupDraftStore.restoring(restored, into: draft.text)) }
      } else if fresh, UserDefaults.standard.data(forKey: sendKey) == nil {
        // The room changed meanwhile and the message never left: it goes back in that room's saved draft.
        if store.scope == sendScope && room.id == sendRoomId {
          // If the person already returned to this room under a new session generation, keep the live box in sync too.
          draft.edit(GroupDraftStore.restoring(input.text, into: draft.text))
          draft.flush()
        } else {
          let draftKey = sendKey + ":draft"
          UserDefaults.standard.set(GroupDraftStore.restoring(input.text, into: UserDefaults.standard.string(forKey: draftKey) ?? ""), forKey: draftKey)
        }
      }
      return
    }
    // The box emptied when the message left, and may hold the next one by now, so its draft stays.
    UserDefaults.standard.removeObject(forKey: sendKey)
    guard isCurrent() else { return }
    store.buzz(.sent)
    session.acceptSend()
    await load()
    guard isCurrent() else { return }
    session.echo = nil
    if !fresh { session.beginJumpToLatest(animated: false) }
    session.sentScrollRequest = UUID()
  }
  private func stop() async {
    guard !session.isBusy else { return }
    let stopScope = store.scope, stopRoomId = room.id, stopGen = session.generation, stopPath = path
    guard session.beginStop() else { return }
    defer { session.endAction(scope: stopScope, roomId: stopRoomId, generation: stopGen) }
    let isCurrent: @MainActor () -> Bool = {
      session.matches(scope: stopScope, roomId: stopRoomId, generation: stopGen)
        && store.scope == stopScope && room.id == stopRoomId
    }
    let errorBinding = Binding<String?>(
      get: { isCurrent() ? session.error : nil },
      set: { if isCurrent() { session.error = $0 } }
    )
    let stopped: [String: Int]? = await store.run(busy: nil, error: errorBinding, household: true, current: isCurrent) {
      try await $0.api.write(stopPath + "/stop", ["requestId": UUID().uuidString.lowercased()])
    }
    guard isCurrent() else { return }
    if stopped != nil { store.buzz(.stopped); await load() } else { store.buzz(.failed) }
  }
}

/// The group's message box, floating on Liquid Glass as a conversation's does. It alone reads the draft, so a
/// keystroke redraws the box and never the room's transcript.
private struct GroupComposerView: View {
  var draft: GroupDraftStore
  /// The room's current members, for `@` suggestions.
  var members: [GroupMember]
  var canSend: Bool
  var busy: Bool
  /// A saved message that may have arrived, offered for retry in place of the box.
  var retry: GroupSend?
  /// What the reply continues, while replying in a thread.
  var replyContext: String?
  var status: String
  var focused: FocusState<Bool>.Binding
  var send: () -> Void
  var newTopic: () -> Void
  @Environment(AppStore.self) private var store
  @Environment(\.colorScheme) private var scheme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  /// A draft saved before the input limit existed can be longer; it stays editable but cannot send.
  private var ready: Bool {
    !busy && canSend && store.householdReachable && retry == nil
      && !draft.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && GroupLimits.fits(draft.text, GroupLimits.message)
  }
  private var suggestions: [GroupMember] {
    guard canSend, retry == nil, let query = GroupMentions.query(in: draft.text) else { return [] }
    return GroupMentions.suggestions(for: query, members: members)
  }
  var body: some View {
    let suggestions = suggestions
    let typing = focused.wrappedValue
    VStack(alignment: .leading, spacing: 8) {
      if let replyContext {
        HStack(alignment: .top, spacing: 12) {
          VStack(alignment: .leading, spacing: 4) {
            Text("Replying in thread").font(.subheadline.bold())
            Text(replyContext).font(.footnote).foregroundStyle(Palette.muted).lineLimit(2)
          }.frame(maxWidth: .infinity, alignment: .leading)
          Button(touch: "New topic") { newTopic() }.font(.subheadline)
        }
      }
      if let retry {
        Text(retry.text).font(.footnote).textSelection(.enabled)
        Text("This message may have arrived. Retry the same saved message to check without sending a duplicate.").font(.caption).foregroundStyle(Palette.secondaryText)
        Button(action: send) {
          HStack(spacing: 8) {
            if busy { ProgressView() }
            Text("Retry same saved message")
          }
        }.buttonStyle(.accentProminent).disabled(busy || !canSend || !store.householdReachable)
      } else {
        if !suggestions.isEmpty {
          MentionSuggestions(members: suggestions) { member in
            draft.edit(GroupLimits.clip(GroupMentions.insert(member, into: draft.text), to: GroupLimits.message))
            AccessibilityNotification.Announcement("Mentioned \(member.display_name ?? member.profile)").post()
          }
          .transition(MentionSuggestions.transition(reduceMotion: reduceMotion))
        }
        HStack(alignment: .bottom, spacing: 4) {
          HintField("Message the group", text: Binding(get: { draft.text }, set: { draft.edit(GroupLimits.clip($0, to: GroupLimits.message)) }), axis: .vertical)
            .lineLimit(1...6)
            .padding(.horizontal, 12).padding(.vertical, 11)
            .accessibilityLabel("Message the group").focused(focused).accessibilityIdentifier("groupComposer")
            // Return on a hardware keyboard sends, as in a conversation; Shift-Return starts a line. The on-screen
            // keyboard's Return makes no key press, so it still starts a line.
            .onKeyPress(keys: [.return], phases: .down) { press in
              guard press.modifiers.isDisjoint(with: [.shift, .option, .command, .control]), ready else { return .ignored }
              send()
              return .handled
            }
          // Always there while typing, so the keyboard can be put away without finding a spot to drag.
          if typing {
            Button { focused.wrappedValue = false } label: {
              Image(systemName: "keyboard.chevron.compact.down").font(.system(size: 20)).frame(width: 44, height: 44)
            }.foregroundStyle(Palette.muted).accessibilityLabel("Hide keyboard").accessibilityIdentifier("groupHideKeyboard")
              .transition(.opacity)
          }
          Button(action: send) {
            Group {
              if busy { ProgressView().tint(Palette.muted) }
              else { Image(systemName: "arrow.up").font(.headline) }
            }.frame(width: 44, height: 44)
              .foregroundStyle(ready ? Palette.surface(scheme) : Palette.muted)
              .background(ready ? Palette.accent : Palette.line, in: Circle()).contentShape(Circle())
          }.buttonStyle(TactilePressButtonStyle()).disabled(!ready).accessibilityLabel("Send to group")
        }
      }
      if !GroupLimits.fits(draft.text, GroupLimits.message) { Text("Messages can contain up to 16,000 characters.").font(.caption).foregroundStyle(Palette.danger) }
      Text(status).font(.footnote).foregroundStyle(Palette.muted).padding(.horizontal, 8)
    }
    .padding(8)
    .glassSurface(RoundedRectangle(cornerRadius: 26, style: .continuous))
    .animation(reduceMotion ? nil : .easeOut(duration: 0.15), value: suggestions.isEmpty)
    .animation(reduceMotion ? nil : .easeOut(duration: 0.15), value: typing)
    .padding(.horizontal, 12).padding(.top, 6).padding(.bottom, 8)
  }
}

/// Find in a group, floating on Liquid Glass above the transcript. It holds what is typed and hands the
/// query on once typing pauses, so the room is scanned once per pause rather than on every key.
private struct GroupFindBar: View {
  /// The query the room last scanned for.
  var committed: String
  var status: String
  var hasMatches: Bool
  var focused: FocusState<Bool>.Binding
  var commit: (String) -> Void
  var step: (Int) -> Void
  var close: () -> Void
  @State private var text = ""
  static let pause: Duration = .milliseconds(250)
  var body: some View {
    HStack(spacing: 0) {
      Image(systemName: "magnifyingglass").foregroundStyle(Palette.muted).padding(.leading, 14).accessibilityHidden(true)
      HintField("Find in group", text: $text)
        .textFieldStyle(.plain)
        .submitLabel(.search)
        // Return scans at once when typing hasn't paused yet; after that it steps to the next older match.
        .onSubmit { if text != committed { commit(text) } else { step(-1) } }
        .accessibilityIdentifier("findGroup")
        .focused(focused)
        .padding(.horizontal, 8)
      Text(status).font(.caption).monospacedDigit().foregroundStyle(Palette.muted)
        .accessibilityIdentifier("findGroupStatus")
      control("chevron.up", label: "Older match") { step(-1) }.disabled(!hasMatches)
      control("chevron.down", label: "Newer match") { step(1) }.disabled(!hasMatches)
      control("xmark", label: "Close find", action: close)
    }
    .frame(minHeight: 48)
    .glassSurface(RoundedRectangle(cornerRadius: 24, style: .continuous))
    .task(id: text) {
      guard text != committed else { return }
      // Timer: waits for typing to pause before scanning the room.
      try? await Task.sleep(for: Self.pause)
      guard !Task.isCancelled else { return }
      commit(text)
    }
  }
  private func control(_ symbol: String, label: String, action: @escaping () -> Void) -> some View {
    Button(action: action) {
      Image(systemName: symbol).frame(width: 44, height: 44).contentShape(Rectangle())
    }.accessibilityLabel(label)
  }
}

// MARK: Group chats on home

/// The newest message in a room, which the server words for this viewer ("You", an assistant's name).
struct GroupLatest: Decodable, Hashable { var text: String; var at: String; var author: String }

/// One face in a room's cluster on home: a member, with the assistant it stands for when this person can see it.
struct GroupFace: Identifiable {
  var member: GroupMember; var bot: Bot?
  var id: String { member.member_id }
}

/// How group chats appear in the home list. Pure, so ordering and wording are tested without a screen.
enum GroupRows {
  /// Rooms follow the assistants, newest message first. Assistant rows keep the roster's order and
  /// never jump while a reply arrives, so rooms do the same inside their run: a room with no message
  /// yet keeps the catalog's order after those that have one.
  static func ordered(_ rooms: [GroupRoom]) -> [GroupRoom] {
    rooms.enumerated().map { (offset: $0.offset, room: $0.element, date: $0.element.latest.flatMap { ServerDate.parse($0.at) }) }
      .sorted { a, b in
        switch (a.date, b.date) {
        case let (l?, r?): return l != r ? l > r : a.offset < b.offset
        case (_?, nil): return true
        case (nil, _?): return false
        case (nil, nil): return a.offset < b.offset
        }
      }.map(\.room)
  }
  /// The row's second line: who spoke last and what they said, or a plain note.
  static func preview(_ room: GroupRoom) -> String {
    guard let latest = room.latest, !latest.text.isEmpty else { return "No messages yet" }
    return "\(latest.author): \(latest.text)"
  }
  /// At most three members shown as faces, in the room's order.
  static func faces(_ room: GroupRoom, bots: [Bot]) -> [GroupFace] {
    room.members.prefix(3).map { member in GroupFace(member: member, bot: bots.first { $0.id == member.member_id }) }
  }
  /// The members in words, such as "Ranch hand, Planner and Kitchen companion".
  static func memberNames(_ room: GroupRoom) -> String {
    let names = room.members.map { $0.display_name ?? $0.profile }
    guard let last = names.last, names.count > 1 else { return names.joined() }
    return names.dropLast().joined(separator: ", ") + " and " + last
  }
  /// Whether home offers to make a group: the server hosts them and two assistants exist to put in one,
  /// or a saved request is waiting to be finished.
  static func canCreate(_ catalog: GroupCatalog?, bots: [Bot], pending: Bool) -> Bool {
    if pending { return true }
    guard let catalog, catalog.supported else { return false }
    return bots.filter { !["all", "everyone"].contains($0.id.lowercased()) }.count >= 2
  }
  /// Why a group cannot be made right now, or nil when one can.
  static func creationHint(_ catalog: GroupCatalog?, connected: Bool) -> String? {
    if catalog?.canSend != true { return catalog?.reason ?? "The group coordinator must be running to make a group chat." }
    return connected ? nil : "Reconnect to the server to make a group chat."
  }
}

/// A group's members as overlapping faces in the square one assistant's avatar takes, so rows line up.
/// Two faces sit on a diagonal, three in a triangle; a member this person cannot see shows an initial.
struct RoomFacesView: View {
  var room: GroupRoom; var bots: [Bot]; var cluster: CGFloat; var ring: Color
  var body: some View {
    let faces = GroupRows.faces(room, bots: bots)
    let size = (cluster * (faces.count == 2 ? 0.68 : 0.56)).rounded()
    ZStack {
      ForEach(Array(faces.enumerated()), id: \.element.id) { index, face in
        faceView(face, size: size).offset(offset(index, count: faces.count, size: size))
      }
    }.frame(width: cluster, height: cluster).accessibilityHidden(true)
  }
  private func offset(_ index: Int, count: Int, size: CGFloat) -> CGSize {
    let reach = (cluster - size) / 2
    switch (count, index) {
    case (2, 0): return CGSize(width: -reach, height: -reach)
    case (2, _): return CGSize(width: reach, height: reach)
    case (_, 0): return CGSize(width: 0, height: -reach)
    case (_, 1): return CGSize(width: -reach, height: reach)
    default: return CGSize(width: reach, height: reach)
    }
  }
  @ViewBuilder private func faceView(_ face: GroupFace, size: CGFloat) -> some View {
    Group {
      if let bot = face.bot {
        AvatarView(avatar: bot.avatar ?? AvatarConfig(), size: size, name: bot.name, forceReducedMotion: true)
      } else {
        Text(String((face.member.display_name ?? face.member.profile).prefix(1)).uppercased())
          .font(.system(size: size * 0.42, weight: .semibold)).foregroundStyle(Palette.accent)
          .frame(width: size, height: size).background(Palette.accentSoft, in: Circle())
      }
    }.frame(width: size, height: size).clipShape(Circle()).overlay(Circle().strokeBorder(ring, lineWidth: 2))
  }
}

/// One group chat in the home list, shaped like an assistant row: faces, name, time, and the last message.
struct GroupRoomRow: View {
  var room: GroupRoom; var selected: Bool; var ring: Color; var action: () -> Void
  @Environment(AppStore.self) private var store
  @Environment(\.dynamicTypeSize) private var typeSize
  var body: some View {
    Button(action: action) {
      HStack(spacing: 12) {
        RoomFacesView(room: room, bots: store.bootstrap?.bots ?? [], cluster: 52, ring: ring)
        VStack(alignment: .leading, spacing: 5) {
          if typeSize.isAccessibilitySize {
            Text(room.name).font(.body.weight(.semibold)).foregroundStyle(.primary)
            if let at = room.latest?.at, let date = ServerDate.parse(at) { AssistantListDate(date: date) }
          } else {
            HStack(alignment: .firstTextBaseline) {
              Text(room.name).font(.body.weight(.semibold)).foregroundStyle(.primary).lineLimit(2)
              Spacer(minLength: 8)
              if let at = room.latest?.at, let date = ServerDate.parse(at) { AssistantListDate(date: date) }
            }
          }
          Text(GroupRows.preview(room)).font(.subheadline).foregroundStyle(Palette.secondaryText).lineLimit(typeSize.isAccessibilitySize ? 3 : 2)
        }.frame(maxWidth: .infinity, alignment: .leading)
      }.padding(.horizontal, 10).padding(.vertical, 12).contentShape(Rectangle())
    }.buttonStyle(TactilePressButtonStyle())
      .background(selected ? Palette.accentSoft : Color.clear, in: RoundedRectangle(cornerRadius: 16))
      .accessibilityHint("Group chat with \(GroupRows.memberNames(room))")
      .accessibilityAddTraits(selected ? .isSelected : [])
      .accessibilityIdentifier("room.\(room.id)")
  }
}

/// A saved request to make a group, which may already have reached the server. Opening it finishes the request.
struct PendingGroupRow: View {
  var request: GroupCreate; var action: () -> Void
  var body: some View {
    Button(action: action) {
      HStack(spacing: 12) {
        Image(systemName: "bubble.left.and.bubble.right").font(.title3).foregroundStyle(Palette.accent)
          .frame(width: 52, height: 52).background(Palette.accentSoft, in: Circle()).accessibilityHidden(true)
        VStack(alignment: .leading, spacing: 5) {
          Text("Finish creating group").font(.body.weight(.semibold)).foregroundStyle(Palette.accent)
          Text("\(request.name) · \(request.botIds.count) assistants. The saved request will be checked with the server.")
            .font(.subheadline).foregroundStyle(Palette.secondaryText).lineLimit(3)
        }.frame(maxWidth: .infinity, alignment: .leading)
      }.padding(.horizontal, 10).padding(.vertical, 12).contentShape(Rectangle())
    }.buttonStyle(TactilePressButtonStyle()).accessibilityIdentifier("finishGroup")
  }
}
