import SwiftUI

/// A group chat's name, turn limit, purpose, shared notes, lead, assistants, and archive action,
/// matching the web's Group settings. Anyone who can open the room may change them, as anyone may
/// message it. The server gives them to every assistant from the next message on.
struct GroupSettingsView: View {
  var roomId: String; var name: String; var members: [GroupMember]; var context: GroupContext
  var onSaved: () -> Void
  var onArchived: (() -> Void)?
  @Environment(AppStore.self) private var store
  @Environment(\.dismiss) private var dismiss
  @State private var savedName: String
  @State private var roomName: String
  @State private var savedMaxRounds: Int
  @State private var maxRounds: Int
  @State private var purpose: String
  @State private var notes: String
  /// The lead's member ID, or empty for no lead.
  @State private var lead: String
  @State private var editingBots: [Bot]?
  @State private var currentIds: [String]
  @State private var selectedIds: [String]
  @State private var sharing: GroupRosterReview?
  @State private var confirmArchive = false
  @State private var confirmDiscard = false
  @State private var busy = false
  @State private var error: String?
  init(
    roomId: String,
    name: String,
    members: [GroupMember],
    context: GroupContext,
    maxRounds: Int = GroupLimits.defaultMaxRounds,
    onSaved: @escaping () -> Void,
    onArchived: (() -> Void)? = nil
  ) {
    self.roomId = roomId; self.name = name; self.members = members; self.context = context
    self.onSaved = onSaved; self.onArchived = onArchived
    _savedName = State(initialValue: name)
    _roomName = State(initialValue: name)
    let resolvedRounds = maxRounds > 0 ? maxRounds : GroupLimits.defaultMaxRounds
    _savedMaxRounds = State(initialValue: resolvedRounds)
    _maxRounds = State(initialValue: resolvedRounds)
    _currentIds = State(initialValue: members.map(\.profile))
    _selectedIds = State(initialValue: members.map(\.profile))
    _purpose = State(initialValue: context.purpose)
    _notes = State(initialValue: context.notes)
    _lead = State(initialValue: Self.initialLead(context, members: members))
  }
  /// A lead who has left the room is no choice at all.
  static func initialLead(_ context: GroupContext, members: [GroupMember]) -> String {
    context.routing == "lead" && members.contains { $0.member_id == context.lead_member_id } ? context.lead_member_id : ""
  }
  /// How far the notes are over the server's limit, in bytes, or 0.
  static func notesOver(_ notes: String) -> Int { max(0, GroupActivity.notesBytes(notes) - GroupActivity.notesByteLimit) }
  /// Turn limit choices matching the web picker, plus the room's current server value if outside that list.
  static func roundChoices(current: Int) -> [Int] {
    var choices = GroupLimits.maxRoundChoices.filter { $0 <= GroupLimits.maxRounds }
    if current > 0 && !choices.contains(current) {
      choices.append(current)
      choices.sort()
    }
    return choices
  }
  private var trimmedName: String { roomName.trimmingCharacters(in: .whitespacesAndNewlines) }
  private var displayName: String { trimmedName.isEmpty ? savedName : trimmedName }
  private var nameChanged: Bool { trimmedName != savedName.trimmingCharacters(in: .whitespacesAndNewlines) }
  private var roundsChanged: Bool { maxRounds != savedMaxRounds }
  private var bots: [Bot] {
    (editingBots ?? store.bootstrap?.bots ?? []).filter { !["all", "everyone"].contains($0.id.lowercased()) }
  }
  private var review: GroupRosterReview? {
    GroupRosterReview(current: currentIds, proposed: selectedIds, bots: bots)
  }
  private var rosterChanged: Bool { Set(currentIds) != Set(selectedIds) }
  private var dirty: Bool {
    nameChanged || roundsChanged || rosterChanged
      || purpose != context.purpose
      || notes != context.notes
      || lead != Self.initialLead(context, members: members)
  }
  private func memberID(_ id: String) -> String {
    members.first { $0.profile == id }?.member_id ?? id
  }
  private var roster: some View {
    Section {
      ForEach(bots) { bot in
        Toggle(bot.name, isOn: Binding(
          get: { selectedIds.contains(bot.id) },
          set: { selected in
            if selected {
              if selectedIds.count < 6 && !selectedIds.contains(bot.id) { selectedIds.append(bot.id) }
            } else {
              selectedIds.removeAll { $0 == bot.id }
              if lead == memberID(bot.id) { lead = "" }
            }
          }
        ))
        .disabled(!store.householdReachable || selectedIds.count >= 6 && !selectedIds.contains(bot.id))
        .accessibilityIdentifier("groupMember.\(bot.id)")
      }
    } header: { Text("Choose 2–6 assistants · \(selectedIds.count) chosen") } footer: {
      if let review {
        Text("Now: \(review.currentAudience.label). After saving: \(review.proposedAudience.label).")
      } else if selectedIds.count < 2 {
        Text("Choose at least two assistants.")
      } else {
        Text("Reopen group settings to check who can see this group.")
      }
    }
  }

  var body: some View {
    let over = Self.notesOver(notes)
    Form {
      if let error { Section { ErrorBanner(message: error, dismiss: { self.error = nil }) } }
      Section {
        TextField(hint: "What this group is for", text: Binding(get: { purpose }, set: { purpose = GroupLimits.clip($0, to: GroupActivity.purposeLimit) }), axis: .vertical)
          .lineLimit(1...4).accessibilityLabel("Purpose").accessibilityIdentifier("groupPurpose")
      } header: { Text("Purpose") } footer: { Text("Every assistant in \(displayName) reads these settings from the next message on.") }
      Section {
        TextField(hint: "Facts every assistant should keep in mind", text: $notes, axis: .vertical)
          .lineLimit(4...12).accessibilityLabel("Shared notes").accessibilityIdentifier("groupNotes")
      } header: { Text("Shared notes") } footer: {
        if over > 0 { Text("These notes are too long. Remove about \(over.formatted()) characters.").foregroundStyle(Palette.danger) }
      }
      Section {
        Picker("Lead assistant", selection: $lead) {
          Text("No lead, every assistant answers").tag("")
          ForEach(selectedIds, id: \.self) { id in
            Text(bots.first { $0.id == id }?.name ?? id).tag(memberID(id))
          }
        }.accessibilityIdentifier("groupLead")
      } footer: { Text("A lead picks who answers a message that names no one. Messages with an @mention always reach the assistants named.") }
      Section {
        TextField(hint: "Group name", text: Binding(get: { roomName }, set: { roomName = GroupLimits.clip($0, to: GroupLimits.name) }))
          .accessibilityLabel("Group name").accessibilityIdentifier("groupName")
      } header: { Text("Group name") } footer: {
        if trimmedName.isEmpty { Text("Enter a group name.").foregroundStyle(Palette.danger) }
      }
      Section {
        Picker("Max turns per message", selection: $maxRounds) {
          ForEach(Self.roundChoices(current: savedMaxRounds), id: \.self) { count in
            Text("\(count) \(count == 1 ? "turn" : "turns")").tag(count)
          }
        }.accessibilityIdentifier("groupMaxRounds")
      }
      roster
      if onArchived != nil {
        Section {
          Button(danger: "Archive group") { confirmArchive = true }
            .disabled(busy || !store.householdReachable)
            .accessibilityIdentifier("archiveGroup")
        }
      }
      if !store.householdReachable { Section { Text("Reconnect to the server to change these settings.").font(.footnote) } }
    }
    .disabled(busy)
    // Bind both the roster and draft notes to the audience shown when editing began.
    .onAppear { if editingBots == nil { editingBots = bots } }
    .interactiveDismissDisabled(dirty || busy)
    .confirmationDialog("Discard your unsaved changes?", isPresented: $confirmDiscard, titleVisibility: .visible) {
      Button("Discard changes", role: .destructive) { dismiss() }
      Button("Keep editing", role: .cancel) {}
    }
    .alert("Share \(displayName)?", isPresented: Binding(get: { sharing != nil }, set: { if !$0 { sharing = nil } }), presenting: sharing) { reviewed in
      Button("Keep private", role: .cancel) {}.keyboardShortcut(.defaultAction)
      Button("Share conversation", role: .destructive) { Task { await save(confirmed: reviewed) } }
    } message: { _ in
      Text("Only you can see this group now. Everyone in your household will be able to read earlier messages, shared notes and new messages, including attachment details.")
    }
    .confirmationDialog("Archive \(displayName)?", isPresented: $confirmArchive, titleVisibility: .visible) {
      Button("Archive group", role: .destructive) { Task { await archive() } }
      Button("Cancel", role: .cancel) {}
    } message: {
      Text("This hides the group from everyone in your household. You won't be able to send new messages here.")
    }
    .navigationTitle("Group settings").navigationBarTitleDisplayMode(.inline)
    .toolbar {
      ToolbarItem(placement: .cancellationAction) {
        Button("Cancel") {
          if dirty { confirmDiscard = true } else { dismiss() }
        }.disabled(busy)
      }
      ToolbarItem(placement: .confirmationAction) {
        Button(busy ? "Saving…" : "Save") {
          if let review, review.widensAccess { sharing = review }
          else { Task { await save() } }
        }.disabled(busy || !store.householdReachable || over > 0 || trimmedName.isEmpty || review == nil).accessibilityIdentifier("saveGroupSettings")
      }
    }
  }
  private func save(confirmed: GroupRosterReview? = nil) async {
    guard !busy else { return }
    guard !trimmedName.isEmpty else {
      error = "Enter a group name."
      return
    }
    guard let review, var update = review.update(confirmed: confirmed) else {
      error = "This group changed. Review the assistants and try again."
      return
    }
    error = nil
    let input = GroupContextSave(
      requestId: UUID().uuidString.lowercased(), purpose: purpose, notes: notes, leadMemberId: lead.isEmpty ? nil : lead,
      expectedRoster: .init(botIds: selectedIds, audience: review.proposedAudience)
    )
    let changingMembers = rosterChanged
    let changingName = nameChanged
    let changingRounds = roundsChanged
    let changingMeta = changingMembers || changingName || changingRounds
    if changingName { update.name = trimmedName }
    if changingRounds { update.maxRounds = maxRounds }
    var patchSucceeded = false
    let saved = await store.saveGroupContext(input, roomId: roomId, busy: $busy, error: $error,
      roster: changingMeta ? update : nil, rosterSaved: { currentIds = $0 },
      metaSaved: { room in
        patchSucceeded = true
        savedName = room.name
        roomName = room.name
        if changingRounds { savedMaxRounds = maxRounds }
      })
    guard saved != nil else {
      if patchSucceeded, let error {
        let result: String
        if changingMembers {
          result = review.widensAccess ? "Conversation shared with your household." : "Assistants updated."
        } else {
          result = "Group details updated."
        }
        self.error = "\(result) Could not confirm the notes and lead. \(error)"
      }
      return
    }
    onSaved(); dismiss()
  }
  private func archive() async {
    guard !busy else { return }
    error = nil
    let archived = await store.archiveGroup(roomId: roomId, busy: $busy, error: $error)
    guard archived == true else { return }
    onArchived?(); dismiss()
  }
}

extension AppStore {
  /// A room's settings Save. It needs the household, checked before it posts.
  func saveGroupContext(
    _ input: GroupContextSave, roomId: String, busy: Binding<Bool>?, error: Binding<String?>,
    roster: GroupRosterUpdate? = nil, rosterSaved: ([String]) -> Void = { _ in },
    metaSaved: (GroupRoom) -> Void = { _ in }
  ) async -> GroupContextSaved? {
    await run(busy: busy, error: error, household: true) { context in
      let path = "/groups/\(APIClient.component(roomId))"
      if let roster {
        let result: GroupCreated = try await context.api.write(path, roster, method: "PATCH")
        try context.checkCurrent()
        rosterSaved(result.room.members.map(\.profile))
        metaSaved(result.room)
      }
      return try await context.api.write(path + "/context", input)
    }
  }
  /// Archives a room. It needs the household, checked before it deletes.
  func archiveGroup(roomId: String, busy: Binding<Bool>?, error: Binding<String?>) async -> Bool? {
    await run(busy: busy, error: error, household: true) { context in
      let path = "/api/groups/\(APIClient.component(roomId))"
      let data = try await context.api.data(path: path, method: "DELETE")
      let result: GroupArchiveResponse = try await APIClient.decoded(data, from: path)
      try context.checkCurrent()
      guard result.archived else {
        throw APIError(message: "Could not archive this group. Try again.", status: 502)
      }
      return result.archived
    }
  }
}
