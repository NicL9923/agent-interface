import SwiftUI

/// A group chat's purpose, shared notes and lead, as on the web's Group settings. Anyone who can open the
/// room may change them, as anyone may message it. The server gives them to every assistant from the next message on.
struct GroupSettingsView: View {
  var roomId: String; var name: String; var members: [GroupMember]; var context: GroupContext
  var onSaved: () -> Void
  @Environment(AppStore.self) private var store
  @Environment(\.dismiss) private var dismiss
  @State private var purpose: String
  @State private var notes: String
  /// The lead's member ID, or empty for no lead.
  @State private var lead: String
  @State private var editingBots: [Bot]?
  @State private var currentIds: [String]
  @State private var selectedIds: [String]
  @State private var sharing: GroupRosterReview?
  @State private var busy = false
  @State private var error: String?
  init(roomId: String, name: String, members: [GroupMember], context: GroupContext, onSaved: @escaping () -> Void) {
    self.roomId = roomId; self.name = name; self.members = members; self.context = context; self.onSaved = onSaved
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
  private var bots: [Bot] {
    (editingBots ?? store.bootstrap?.bots ?? []).filter { !["all", "everyone"].contains($0.id.lowercased()) }
  }
  private var review: GroupRosterReview? {
    GroupRosterReview(current: currentIds, proposed: selectedIds, bots: bots)
  }
  private var rosterChanged: Bool { Set(currentIds) != Set(selectedIds) }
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
        TextField("What this group is for", text: Binding(get: { purpose }, set: { purpose = GroupLimits.clip($0, to: GroupActivity.purposeLimit) }), axis: .vertical)
          .lineLimit(1...4).accessibilityLabel("Purpose").accessibilityIdentifier("groupPurpose")
      } header: { Text("Purpose") } footer: { Text("Every assistant in \(name) reads these settings from the next message on.") }
      Section {
        TextField("Facts every assistant should keep in mind", text: $notes, axis: .vertical)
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
      roster
      if !store.householdReachable { Section { Text("Reconnect to the server to change these settings.").font(.footnote) } }
    }
    .disabled(busy)
    // Bind both the roster and draft notes to the audience shown when editing began.
    .onAppear { if editingBots == nil { editingBots = bots } }
    .interactiveDismissDisabled(busy)
    .alert("Share \(name)?", isPresented: Binding(get: { sharing != nil }, set: { if !$0 { sharing = nil } }), presenting: sharing) { reviewed in
      Button("Keep private", role: .cancel) {}.keyboardShortcut(.defaultAction)
      Button("Share conversation", role: .destructive) { Task { await save(confirmed: reviewed) } }
    } message: { _ in
      Text("Only you can see this group now. Everyone in your household will be able to read earlier messages, shared notes and new messages, including attachment details.")
    }
    .navigationTitle("Group settings").navigationBarTitleDisplayMode(.inline)
    .toolbar {
      ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() }.disabled(busy) }
      ToolbarItem(placement: .confirmationAction) {
        Button(busy ? "Saving…" : "Save") {
          if let review, review.widensAccess { sharing = review }
          else { Task { await save() } }
        }.disabled(busy || !store.householdReachable || over > 0 || review == nil).accessibilityIdentifier("saveGroupSettings")
      }
    }
  }
  private func save(confirmed: GroupRosterReview? = nil) async {
    guard !busy else { return }
    guard let review, let update = review.update(confirmed: confirmed) else {
      error = "This group changed. Review the assistants and try again."
      return
    }
    error = nil
    let input = GroupContextSave(
      requestId: UUID().uuidString.lowercased(), purpose: purpose, notes: notes, leadMemberId: lead.isEmpty ? nil : lead,
      expectedRoster: .init(botIds: selectedIds, audience: review.proposedAudience)
    )
    let changingMembers = rosterChanged
    let saved = await store.saveGroupContext(input, roomId: roomId, busy: $busy, error: $error,
      roster: changingMembers ? update : nil, rosterSaved: { currentIds = $0 })
    guard saved != nil else {
      if changingMembers && !rosterChanged, let error {
        let result = review.widensAccess ? "Conversation shared with your household." : "Assistants updated."
        self.error = "\(result) Could not confirm the notes and lead. \(error)"
      }
      return
    }
    onSaved(); dismiss()
  }
}

extension AppStore {
  /// A room's settings Save. It needs the household, checked before it posts.
  func saveGroupContext(
    _ input: GroupContextSave, roomId: String, busy: Binding<Bool>?, error: Binding<String?>,
    roster: GroupRosterUpdate? = nil, rosterSaved: ([String]) -> Void = { _ in }
  ) async -> GroupContextSaved? {
    await run(busy: busy, error: error, household: true) { context in
      let path = "/groups/\(APIClient.component(roomId))"
      if let roster {
        let result: GroupCreated = try await context.api.write(path, roster, method: "PATCH")
        try context.checkCurrent()
        rosterSaved(result.room.members.map(\.profile))
      }
      return try await context.api.write(path + "/context", input)
    }
  }
}
