import SwiftUI

struct RoutineResultDestination: Identifiable {
  var botId: String; var routineId: String; var resultId: String?
  var id: String { "\(botId):\(routineId)" }
}
struct RoutineResultRow: Decodable, Identifiable {
  var id: String; var title: String; var startedAt: String?; var preview: String?; var previewOnly: Bool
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
        Text("Recent runs saved by the server, including scheduled runs and trials.").foregroundStyle(.secondary)
        Button("Refresh results") { revision += 1 }.disabled(busy)
        if busy { ProgressView("Loading routine history…") }
        if let error { ErrorBanner(message: error) }
        if !busy && rows.isEmpty && error == nil { Text("No saved runs yet. Run the routine or return after its next scheduled run.") }
        if !rows.isEmpty {
          Picker("Run", selection: $selected) {
            ForEach(rows) { row in Text(row.startedAt.map { When.format($0) }.flatMap { $0.isEmpty ? nil : $0 } ?? row.title).tag(row.id) }
          }
        }
      }
      if !selected.isEmpty && output == nil && error == nil { Section { ProgressView("Loading output…") } }
      if let output {
        Section("Output") {
          Button("Save output") { Task { await saveOutput() } }
          if output.previewOnly { Text("The server exposes a preview for this script run. Full output is available in the native cron output files.").font(.footnote).foregroundStyle(.secondary) }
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
  }
  private func saveOutput() async {
    let pointer = SavedPointer(botId: botId, kind: "routine", routineId: routineId, resultId: selected, title: String((rows.first { $0.id == selected }?.title ?? "Routine output").prefix(120)))
    let saved: SavedItem? = await store.run(error: $error) { try await $0.api.write("/saved", pointer) }
    if saved != nil { error = "Saved to your saved items." }
  }
  private func load() async {
    error = nil
    let result: [RoutineResultRow]? = await store.run(busy: $busy, error: $error) { try await $0.api.get(path) }
    guard let result else { return }
    rows = result
    if !rows.contains(where: { $0.id == selected }) { selected = rows.first?.id ?? "" }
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
  /// Hermes saves a room's purpose, shared notes and lead. Older servers omit it.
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
  /// Counted in UTF-16 units, as the browser's `maxLength` and the server's validation count.
  static func clip(_ value: String, to limit: Int) -> String {
    guard value.utf16.count > limit else { return value }
    var used = 0
    var end = value.startIndex
    // Whole characters only, so an emoji is never split.
    for index in value.indices {
      let size = value[index].utf16.count
      if used + size > limit { break }
      used += size
      end = value.index(after: index)
    }
    return String(value[..<end])
  }
  static func fits(_ value: String, _ limit: Int) -> Bool { value.utf16.count <= limit }
}
/// A group creation that may have reached Hermes. Its request ID is kept until Hermes answers, so a retry cannot make a second room.
enum GroupCreation {
  static func key(_ scope: String?) -> String { "group.create.\(scope ?? "")" }
  static func pending(scope: String?) -> GroupCreate? {
    UserDefaults.standard.data(forKey: key(scope)).flatMap { try? JSONDecoder().decode(GroupCreate.self, from: $0) }
  }
  static func clear(scope: String?) { UserDefaults.standard.removeObject(forKey: key(scope)) }
  /// Saves the request, sends it, and forgets it once Hermes confirms the room.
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
  /// Who is working, from Hermes versions that report it.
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
  /// Absent from Hermes versions without room settings, and for a disbanded room.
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
  /// In the order they were chosen, which is the order Hermes receives.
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
        TextField("Group name", text: Binding(get: { name }, set: { name = GroupLimits.clip($0, to: GroupLimits.name) }))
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

/// Per-room state for `GroupConversationView`. Re-initialized fresh on every `(scope, roomId)` change
/// so pending sends, missing status, errors, and busy flags never leak across rooms or accounts.
struct RoomSessionState {
  var scope: String?
  var roomId: String
  var generation: Int
  var loadPhase: RoomLoadPhase = .loading
  var sendPhase: RoomSendPhase = .idle
  var events: [GroupEvent] = []
  var cursor = 0
  var more = false
  var draft = ""
  var threadId = ""
  var replyToId = ""
  var filterThreadId: String?
  var unseenCount = 0
  var findOpen = false
  var findQuery = ""
  var findTarget: String?
  var highlightedEventId: String?
  var sentScrollRequest: UUID?
  var followingLatest = false
  var suppressPageFollow = false
  var pending: GroupSend?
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

  mutating func beginSend(_ input: GroupSend) -> Bool {
    guard sendPhase == .idle else { return false }
    sendPhase = .sending(input)
    error = nil
    return true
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

  mutating func applyLoaded(_ value: GroupState, _ page: GroupPage) {
    let previousCursor = cursor
    suppressPageFollow = more || page.has_more
    loadPhase = .loaded(value)
    error = nil
    let known = Set(events.map(\.id))
    let added = page.events.filter { !known.contains($0.id) }
    if previousCursor > 0 && !followingLatest {
      let incoming = added.filter { $0.seq > previousCursor && ["message.user", "message.member"].contains($0.kind) }
      unseenCount += incoming.count
    }
    events += added
    events.sort { $0.seq < $1.seq }
    cursor = page.cursor
    more = page.has_more
  }

  mutating func markMissing() {
    loadPhase = .missing
    events = []
    error = nil
  }
}

struct GroupConversationView: View {
  var room: GroupRoom; var canSend: Bool
  @Environment(AppStore.self) private var store
  @Environment(\.colorScheme) private var scheme
  @Environment(\.dynamicTypeSize) private var typeSize
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var session = RoomSessionState(scope: nil, roomId: "", generation: 0)
  @State private var nextGeneration = 0
  @FocusState private var findFocused: Bool
  @State private var visible = false
  @FocusState private var composerFocused: Bool
  /// Loads run one at a time; a reset for another account or room makes one still running stale.
  @State private var loads = SerialRefresh()
  private var path: String { "/groups/\(APIClient.component(room.id))" }
  private var key: String { "group.send.\(store.scope ?? ""):\(room.id)" }
  /// The room's members as Hermes last reported them, or as home listed them before the first read.
  private var members: [GroupMember] { session.state?.room.members ?? room.members }
  private var advanced: Bool { store.bootstrap?.preferences.presentation == "advanced" }
  private var status: String { GroupActivity.status(session.state?.driver_status, context: session.state?.context, members: members) }
  /// Who is working right now. Advanced adds each one's tool and round.
  private var working: [GroupActivity.Line] { GroupActivity.lines(session.state?.driver_status, members: members, advanced: advanced) }
  /// A group that disappeared keeps none of its name, members or messages on screen.
  static func identity(_ room: GroupRoom, missing: Bool) -> (title: String, members: String?) {
    missing ? ("Group chat", nil) : (room.name, room.members.map { "\($0.display_name ?? $0.profile) (@\($0.handle))" }.joined(separator: " · "))
  }
  private var findMatches: [GroupEvent] {
    let needle = session.findQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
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
  private var threadCounts: [String: Int] {
    var counts: [String: Int] = [:]
    for event in messages {
      if let tid = event.payload.thread_id { counts[tid, default: 0] += 1 }
    }
    return counts
  }
  var body: some View {
    let identity = Self.identity(room, missing: session.isMissing)
    let roots = threadRoots
    ScrollViewReader { proxy in
    VStack(spacing: 0) {
      if session.findOpen && session.state != nil && !session.isMissing { findBar(proxy) }
      if let activeFilter = session.filterThreadId, session.state != nil && !session.isMissing {
        threadFilterBanner(activeFilter, root: roots[activeFilter])
      }
      List {
        if session.isMissing || session.error != nil || session.state == nil {
          Section {
            if session.isMissing { Text("That group chat is no longer available to you.").font(.footnote) }
            else if let error = session.error { ErrorBanner(message: error) }
            if session.state == nil && session.error == nil && !session.isMissing { ProgressView("Opening group…") }
          }
        }
        Section {
          ForEach(filteredTranscript) { entry in
            if let handoff = GroupActivity.assignment(entry.event, members: members) {
              Text(handoff).font(.footnote).foregroundStyle(Palette.muted).listRowBackground(Color.clear).id(entry.id)
            } else {
              let startsThreadRun = entry.event.payload.thread_id != entry.previousThread
              messageRow(entry.event, root: startsThreadRun ? entry.event.payload.thread_id.flatMap { roots[$0] } : nil, proxy: proxy).id(entry.id)
            }
          }
          if session.more { Button("Load more messages") { Task { await load() } }.listRowBackground(Color.clear) }
          if session.state != nil && !session.isMissing && messages.isEmpty {
            Text("Start a discussion. Use @handle to address an assistant.").font(.footnote).foregroundStyle(Palette.muted).listRowBackground(Color.clear)
          }
        } header: {
          if let members = identity.members {
            VStack(alignment: .leading, spacing: 4) {
              Text(members).font(.footnote).foregroundStyle(Palette.muted)
              if let purpose = session.state?.context?.purpose, !purpose.isEmpty { Text(purpose).font(.footnote).foregroundStyle(.primary) }
            }.textCase(nil)
          }
        }
        if session.state?.driver_status?.working == true || !(session.state?.driver_status?.pending_actions.isEmpty ?? true) {
          Section {
            if session.state?.driver_status?.working == true { Button("Stop discussion", role: .destructive) { Task { await stop() } }.disabled(session.isBusy || !canSend || !store.householdReachable) }
            ForEach(session.state?.driver_status?.pending_actions ?? []) { action in
              Text("The last turn from \(requester(action)) is unconfirmed. Open this group again to review it before retrying.").font(.footnote)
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
          Color.clear.frame(height: 1).id("group-end").listRowInsets(EdgeInsets()).listRowSeparator(.hidden).listRowBackground(Color.clear)
            .onAppear { session.followingLatest = true; session.unseenCount = 0 }.onDisappear { session.followingLatest = false }
        }
      }
      .householdListBackground()
      .environment(\.ownBubbleFill, ownBubbleFill)
      .overlay(alignment: .bottom) {
        if session.state != nil && !session.isMissing && !session.followingLatest && !messages.isEmpty {
          jumpToLatestButton(proxy)
        }
      }
      .safeAreaInset(edge: .bottom) { composer }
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
        NavigationStack { GroupSettingsView(roomId: room.id, name: state.room.name, members: state.room.members, context: context) { Task { await load() } } }
      }
    }
    .onAppear { visible = true }
    .onDisappear { visible = false }
    .onChange(of: store.keyboardCommand) { _, command in
      guard visible, !session.isMissing, let command else { return }
      switch command.kind {
      case .find: openFind()
      case .focusComposer: composerFocused = true
      case .jumpLatest: jumpToLatest(proxy)
      default: break
      }
    }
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
      fresh.draft = UserDefaults.standard.string(forKey: currentKey + ":draft") ?? ""
      if let data = UserDefaults.standard.data(forKey: currentKey) {
        fresh.pending = try? JSONDecoder().decode(GroupSend.self, from: data)
      }
      session = fresh
      await load()
      if !Task.isCancelled && !session.more { scrollToLatest(proxy) }
    }
    // The server announces new events on the app event stream; this slow poll only covers a
    // stream that failed unnoticed, and the room's state.
    .watchingGroup(room.id) { if !session.isMissing { await load() } }
    .pollWhileActive(id: "\(store.scope ?? ""):\(room.id)", every: Self.fallbackInterval) { if !session.isMissing { await load() } }
    .onChange(of: messages.last?.id) { _, _ in if session.followingLatest && !session.suppressPageFollow { scrollToLatest(proxy) } }
    .onChange(of: session.sentScrollRequest) { _, request in if request != nil { scrollToLatest(proxy) } }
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
    return HStack {
      TextField("Find in group", text: $session.findQuery)
        .textFieldStyle(.roundedBorder)
        .submitLabel(.search)
        .onSubmit { stepFind(-1, proxy: proxy) }
        .accessibilityIdentifier("findGroup")
        .focused($findFocused)
      Text(status).font(.caption).monospacedDigit().foregroundStyle(Palette.muted)
        .accessibilityIdentifier("findGroupStatus")
      Button { stepFind(-1, proxy: proxy) } label: { Image(systemName: "chevron.up") }
        .accessibilityLabel("Older match").disabled(list.isEmpty)
      Button { stepFind(1, proxy: proxy) } label: { Image(systemName: "chevron.down") }
        .accessibilityLabel("Newer match").disabled(list.isEmpty)
      Button { closeFind() } label: { Image(systemName: "xmark") }
        .accessibilityLabel("Close find")
    }.padding(.horizontal).padding(.vertical, 8).background(.regularMaterial)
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
      Button("Show all") { session.filterThreadId = nil }
        .font(.footnote.weight(.semibold))
        .accessibilityIdentifier("groupShowAllMessages")
    }
    .padding(.horizontal, 14).padding(.vertical, 8)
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
    session.unseenCount = 0
    Task { @MainActor in
      if reduceMotion { proxy.scrollTo("group-end", anchor: .bottom) }
      else { withAnimation(.easeOut(duration: 0.3)) { proxy.scrollTo("group-end", anchor: .bottom) } }
    }
  }
  private func jumpToEvent(_ eventId: String, proxy: ScrollViewProxy) {
    if session.filterThreadId != nil && !filteredTranscript.contains(where: { $0.id == eventId }) {
      session.filterThreadId = nil
    }
    let gen = session.generation
    session.highlightedEventId = eventId
    Task { @MainActor in
      if reduceMotion { proxy.scrollTo(eventId, anchor: .center) }
      else { withAnimation(.easeOut(duration: 0.3)) { proxy.scrollTo(eventId, anchor: .center) } }
      // Timer: clears the jump/find highlight after 2.4 seconds, matching web.
      try? await Task.sleep(for: .seconds(2.4))
      if session.generation == gen && session.highlightedEventId == eventId { session.highlightedEventId = nil }
    }
  }
  private func copyMessage(_ text: String) {
    UIPasteboard.general.string = text
    AccessibilityNotification.Announcement("Copied").post()
  }
  private func quoteMessage(_ text: String) {
    guard !session.isBusy, session.pending == nil, canSend else { return }
    let block = ReplyQuote.block(text)
    let trimmed = session.draft.trimmingCharacters(in: .whitespacesAndNewlines)
    let combined = trimmed.isEmpty ? block : trimmed + "\n\n" + block
    session.draft = GroupLimits.clip(combined, to: GroupLimits.message)
    UserDefaults.standard.set(session.draft, forKey: key + ":draft")
    composerFocused = true
    AccessibilityNotification.Announcement("Quoted in your message.").post()
  }
  private func scrollToLatest(_ proxy: ScrollViewProxy) {
    Task { @MainActor in proxy.scrollTo("group-end", anchor: .bottom) }
  }
  private var composer: some View {
    VStack(alignment: .leading, spacing: 8) {
      if !session.threadId.isEmpty {
        HStack(alignment: .top, spacing: 12) {
          VStack(alignment: .leading, spacing: 4) {
            Text("Replying in thread").font(.subheadline.bold())
            Text(replyingTo.map(context) ?? "Earlier messages in this thread").font(.footnote).foregroundStyle(Palette.muted).lineLimit(2)
          }.frame(maxWidth: .infinity, alignment: .leading)
          Button("New topic") { session.threadId = ""; session.replyToId = ""; composerFocused = true }.font(.subheadline)
        }

      }
      if let pending = session.pending {
        Text(pending.text).font(.footnote).textSelection(.enabled)
        Text("This message may have arrived. Retry the same saved message to check without sending a duplicate.").font(.caption).foregroundStyle(.secondary)
        Button("Retry same saved message") { Task { await send() } }.buttonStyle(.accentProminent).disabled(session.isBusy || !canSend || !store.householdReachable)
      } else {
        if let query = GroupMentions.query(in: session.draft), canSend {
          let members = GroupMentions.suggestions(for: query, members: room.members)
          if !members.isEmpty {
            MentionSuggestions(members: members) { member in
              session.draft = GroupLimits.clip(GroupMentions.insert(member, into: session.draft), to: GroupLimits.message)
              AccessibilityNotification.Announcement("Mentioned \(member.display_name ?? member.profile)").post()
            }
          }
        }
        HStack(alignment: .bottom, spacing: 10) {
          TextField("Message the group", text: Binding(get: { session.draft }, set: { session.draft = GroupLimits.clip($0, to: GroupLimits.message) }), axis: .vertical).lineLimit(1...6)
            .padding(12).background(Palette.raised(scheme), in: RoundedRectangle(cornerRadius: 14))
            .accessibilityLabel("Message the group").focused($composerFocused).accessibilityIdentifier("groupComposer").onChange(of: session.draft) { _, value in UserDefaults.standard.set(value, forKey: key + ":draft") }
          // A draft saved before the input limit existed can be longer; it stays editable but cannot send.
          let ready = !session.isBusy && canSend && store.householdReachable && !session.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && GroupLimits.fits(session.draft, GroupLimits.message)
          Button { Task { await send() } } label: {
            Image(systemName: session.isBusy ? "hourglass" : "arrow.up").font(.headline).frame(width: 44, height: 44)
              .foregroundStyle(ready ? Palette.surface(scheme) : Palette.muted)
              .background(ready ? Palette.accent : Palette.line, in: Circle()).contentShape(Circle())
          }.buttonStyle(.plain).disabled(!ready).accessibilityLabel("Send to group")
        }
      }
      if !GroupLimits.fits(session.draft, GroupLimits.message) { Text("Messages can contain up to 16,000 characters.").font(.caption).foregroundStyle(Palette.danger) }
      Text(status).font(.footnote).foregroundStyle(Palette.muted)
    }.padding(12).background(.regularMaterial)
  }
  private var messages: [GroupEvent] { session.events.filter { ["message.user", "message.member"].contains($0.kind) } }
  /// One row of the room: a message, knowing the thread of the message before it, or the lead's hand-off.
  struct TranscriptEntry: Identifiable { var event: GroupEvent; var previousThread: String?; var id: String { event.id } }
  /// Messages, with the lead's hand-offs between them.
  private var transcript: [TranscriptEntry] { Self.transcript(session.events) }
  static func transcript(_ events: [GroupEvent]) -> [TranscriptEntry] {
    var previous: String?
    var entries: [TranscriptEntry] = []
    for event in events {
      if event.kind == "room.assignment" { entries.append(TranscriptEntry(event: event, previousThread: nil)) }
      else if ["message.user", "message.member"].contains(event.kind) {
        entries.append(TranscriptEntry(event: event, previousThread: previous)); previous = event.payload.thread_id
      }
    }
    return entries
  }
  private var threadRoots: [String: GroupEvent] {
    var roots: [String: GroupEvent] = [:]
    for event in messages { if let thread = event.payload.thread_id, roots[thread] == nil { roots[thread] = event } }
    return roots
  }
  private var replyingTo: GroupEvent? { messages.first { $0.id == session.replyToId } ?? threadRoots[session.threadId] }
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
  private func requester(_ action: GroupAction) -> String {
    let member = room.members.first { $0.member_id == action.member_id }
    return member?.display_name ?? member?.profile ?? "Assistant"
  }
  /// The person's chat style: Bubbles unless they chose Classic, as in a conversation.
  private var style: ChatStyle { (store.bootstrap?.preferences ?? Preferences()).chatStyleChoice }
  /// The person's solid bubbles take the app's green in a group, which has no one assistant's color.
  private var ownBubbleFill: Color? {
    guard style == .bubbles, store.bootstrap?.preferences.ownBubbleChoice == .solid, let fill = SolidBubble.fill(GroupBubbles.solidColor) else { return nil }
    return Color(hex: fill)
  }
  @ViewBuilder private func messageRow(_ event: GroupEvent, root: GroupEvent?, proxy: ScrollViewProxy) -> some View {
    switch GroupBubbles.row(event, userId: store.bootstrap?.user.id, style: style) {
    case .classic(let own): classicRow(event, root: root, own: own, proxy: proxy)
    case .bubbles(let own, let segments): bubbleRow(event, root: root, own: own, segments: segments, proxy: proxy)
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
        session.threadId = thread; session.replyToId = event.id; composerFocused = true
      }.disabled(session.isBusy || session.pending != nil || !canSend)
      Button(session.filterThreadId == thread ? "Show all messages" : "Show thread", systemImage: "line.3.horizontal.decrease.circle") {
        session.filterThreadId = session.filterThreadId == thread ? nil : thread
      }
    }
  }
  /// Bubbles: the speaker line, then the message laid out as a reply, with the person's own at the trailing edge and
  /// everyone else's at the leading edge. The bubbles separate the rows, so the rows lose their cards.
  private func bubbleRow(_ event: GroupEvent, root: GroupEvent?, own: Bool, segments: [ReplySegment], proxy: ScrollViewProxy) -> some View {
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
        Text(When.format(Date(timeIntervalSince1970: event.created_at))).font(.caption).foregroundStyle(Palette.muted)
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
    let _ = thread
    return Button { jumpToEvent(root.id, proxy: proxy) } label: {
      Text("In thread with \(context(root))").font(.footnote).foregroundStyle(Palette.muted)
        .multilineTextAlignment(.leading)
        .padding(.leading, 8).overlay(alignment: .leading) { Rectangle().fill(Palette.accent).frame(width: 2) }
    }
    .buttonStyle(.plain)
    .accessibilityHint("Scrolls to the start of this thread")
  }
  private func threadFilterButton(_ thread: String) -> some View {
    let active = session.filterThreadId == thread
    return Button(active ? "Show all" : "Show thread") {
      session.filterThreadId = active ? nil : thread
    }
    .font(.caption.weight(.medium))
    .buttonStyle(.bordered)
    .controlSize(.mini)
  }
  private func replyInThread(_ event: GroupEvent, thread: String) -> some View {
    Button("Reply in thread") { session.threadId = thread; session.replyToId = event.id; composerFocused = true }
      .font(.subheadline).buttonStyle(.borderless).frame(minHeight: 44).disabled(session.isBusy || session.pending != nil || !canSend)
      .accessibilityLabel("Reply in thread to \(context(event))")
  }
  private var selectionBar: some View { Rectangle().fill(Palette.accent).frame(width: 3).padding(.vertical, 6).offset(x: -8) }
  /// Classic: the group's log, each message a card at the column's width with the person's own in the rail wash.
  private func classicRow(_ event: GroupEvent, root: GroupEvent?, own: Bool, proxy: ScrollViewProxy) -> some View {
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
        Text(When.format(Date(timeIntervalSince1970: event.created_at))).font(.caption).foregroundStyle(Palette.muted)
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
    return Self.assistantName(event, in: room)
  }
  /// While the room is watched, new events arrive by notice; this poll is the fallback.
  static let fallbackInterval: Duration = .seconds(30)
  /// The household member who wrote a message, when the server recorded it.
  static func memberName(_ event: GroupEvent) -> String {
    let name = event.sender?.name.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    return name.isEmpty ? "Household member" : name
  }
  /// Matches the author by the event's actor as well as its payload, like the web.
  static func assistantName(_ event: GroupEvent, in room: GroupRoom) -> String {
    let member = room.members.first { $0.member_id == event.actor?.id || $0.member_id == event.payload.member_id }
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
    case .combined(let value, let page, let etag)?: session.applyLoaded(value, page); session.applied = etag
    case .separate(let value, let page, let downgraded)?:
      if downgraded { session.combined = false }
      session.applyLoaded(value, page)
    }
  }
  private func send() async {
    guard !session.isBusy else { return }
    let targetThread = !session.threadId.isEmpty ? session.threadId : (session.filterThreadId ?? UUID().uuidString.lowercased())
    let input = session.pending ?? GroupSend(requestId: UUID().uuidString.lowercased(), threadId: targetThread, text: session.draft.trimmingCharacters(in: .whitespacesAndNewlines))
    let sendScope = store.scope, sendRoomId = room.id, sendGen = session.generation
    let sendKey = key, sendPath = path
    guard session.beginSend(input) else { return }
    defer { session.endAction(scope: sendScope, roomId: sendRoomId, generation: sendGen) }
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
    guard receipt != nil else { return }
    UserDefaults.standard.removeObject(forKey: sendKey)
    UserDefaults.standard.removeObject(forKey: sendKey + ":draft")
    guard isCurrent() else { return }
    session.pending = nil
    session.draft = ""
    session.threadId = ""
    session.replyToId = ""
    await load()
    if isCurrent() { session.sentScrollRequest = UUID() }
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
    if stopped != nil && isCurrent() { await load() }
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
    rooms.enumerated().sorted { a, b in
      let left = a.element.latest.flatMap { ServerDate.parse($0.at) }, right = b.element.latest.flatMap { ServerDate.parse($0.at) }
      switch (left, right) {
      case let (l?, r?): return l != r ? l > r : a.offset < b.offset
      case (_?, nil): return true
      case (nil, _?): return false
      case (nil, nil): return a.offset < b.offset
      }
    }.map(\.element)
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
  /// Whether home offers to make a group: Hermes hosts them and two assistants exist to put in one,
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
          Text(GroupRows.preview(room)).font(.subheadline).foregroundStyle(.secondary).lineLimit(typeSize.isAccessibilitySize ? 3 : 2)
        }.frame(maxWidth: .infinity, alignment: .leading)
      }.padding(.horizontal, 10).padding(.vertical, 12).contentShape(Rectangle())
    }.buttonStyle(.plain)
      .background(selected ? Palette.accentSoft : Color.clear, in: RoundedRectangle(cornerRadius: 16))
      .accessibilityHint("Group chat with \(GroupRows.memberNames(room))")
      .accessibilityAddTraits(selected ? .isSelected : [])
      .accessibilityIdentifier("room.\(room.id)")
  }
}

/// A saved request to make a group, which may already have reached Hermes. Opening it finishes the request.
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
            .font(.subheadline).foregroundStyle(.secondary).lineLimit(3)
        }.frame(maxWidth: .infinity, alignment: .leading)
      }.padding(.horizontal, 10).padding(.vertical, 12).contentShape(Rectangle())
    }.buttonStyle(.plain).accessibilityIdentifier("finishGroup")
  }
}
