import SwiftUI

struct TopicChannel: Codable, Identifiable, Equatable {
  var botId: String
  var parentBotId: String
  var ownerId: String
  var topic: String
  var name: String
  var description: String
  var createdAt: String
  var id: String { botId }
}

struct ChannelCreated: Decodable {
  var channel: TopicChannel
  var bot: Bot
}

extension Bootstrap {
  /// A Focus can hide the parent while keeping a topic. That topic stays in the ordinary roster.
  func topics(in visible: [Bot]) -> [TopicChannel] {
    guard let main = preferences.mainAssistant(visible), MainAssistant.eligible(main, userId: user.id) else { return [] }
    let ids = Set(visible.map(\.id))
    var seen: Set<String> = [main.id]
    return (channels ?? []).filter {
      $0.parentBotId == main.id && $0.ownerId == user.id && ids.contains($0.botId) && seen.insert($0.botId).inserted
    }
  }
  /// Only top-level assistants are candidates for home pins and sections.
  func homeRows(in visible: [Bot]) -> (topics: [TopicChannel], roster: [Bot]) {
    let nested = topics(in: visible)
    let topicIds = Set(nested.map(\.botId))
    return (nested, visible.filter { !topicIds.contains($0.id) })
  }
}

struct ChannelInput: Encodable, Equatable {
  var requestId: String?
  var topic: String
  var description: String?

  init?(topic: String, focus: String, requestId: String? = nil) {
    let name = JS.trim(String(JS.trim(topic).drop(while: { $0 == "#" })))
    let detail = JS.trim(focus)
    guard !name.isEmpty, JS.length(name) <= 60, JS.length(detail) <= 400 else { return nil }
    self.requestId = requestId
    self.topic = name
    description = detail.isEmpty ? nil : detail
  }

  /// Retries without `requestId` when an older strict server rejects the unknown field with 400.
  @MainActor static func create(_ body: Self, api: APIClient) async throws -> ChannelCreated {
    do {
      return try await api.write("/channels", body)
    } catch let failure as APIError where failure.status == 400 && failure.code == nil && body.requestId != nil {
      var legacy = body
      legacy.requestId = nil
      return try await api.write("/channels", legacy)
    }
  }
}

struct BrainDumpRequest: Encodable {
  let requestId: String
  let text: String
  let attachments: [FileRef] = []
  init?(notes: String, requestId: String) {
    let trimmed = JS.trim(notes)
    guard !trimmed.isEmpty, JS.length(notes) <= 20_000 else { return nil }
    self.requestId = requestId
    // Keep this identical to buildBrainDumpPrompt. The real server's receipt verifies it.
    text = """
      [Brain dump triage]
      Please triage this brain dump into a calm, concrete action plan:
      1. Create tracked tasks (`task_create`) for multi-step items you should work on in the background.
      2. Identify any specialist assistants to hand work to (`message_bot` for my personal assistants; ask before messaging any shared household assistant).
      3. Attach ready-to-review `agent-ui` cards (`email`, `event`, or `checklist`) for replies, calendar items, or action lists mentioned below.
      4. Summarize what you created, what you drafted, and ask one concise confirmation question before any external side effect.

      Brain dump:
      \(trimmed)
      """
  }
}

/// A failed or interrupted send keeps its request ID across dismissal and retry. Editing the
/// notes starts a different request. This draft never replaces the assistant's chat draft.
struct BrainDumpDraft {
  var notes = "" {
    didSet {
      if !JS.same(oldValue, notes) { startNewRequest() }
    }
  }
  private(set) var requestId = UUID().uuidString.lowercased()
  var checkingDelivery = false
  var request: BrainDumpRequest? { BrainDumpRequest(notes: notes, requestId: requestId) }
  mutating func startNewRequest() {
    requestId = UUID().uuidString.lowercased()
    checkingDelivery = false
  }
  mutating func appendTranscript(_ text: String) {
    let transcript = JS.trim(text)
    guard !transcript.isEmpty else { return }
    notes = [JS.trim(notes), transcript].filter { !$0.isEmpty }.joined(separator: "\n\n")
  }
}

struct MainAssistantTarget: Hashable {
  let scope: String
  let botId: String
  @MainActor func isCurrent(_ store: AppStore) -> Bool {
    guard store.publishableScope == scope, let user = store.bootstrap?.user, let main = store.mainAssistant else { return false }
    return main.id == botId && MainAssistant.eligible(main, userId: user.id)
  }
}

enum MainAction: String, Identifiable {
  case capture, channel
  var id: Self { self }
}

/// A single presentation host keeps the same unsent notes across Home, Today and Quick Switch.
struct MainActionPresenter: View {
  let main: Bot
  let target: MainAssistantTarget
  @Binding var action: MainAction?
  @Environment(AppStore.self) private var store
  private var draft: Binding<BrainDumpDraft> {
    Binding(get: { store.brainDumpDrafts[target.botId] ?? BrainDumpDraft() }, set: { value in
      guard target.isCurrent(store) else { return }
      store.brainDumpDrafts[target.botId] = value.notes.isEmpty ? nil : value
    })
  }
  @State private var pendingOpen: String?

  var body: some View {
    Color.clear.sheet(item: $action, onDismiss: openResult) { choice in
      MainActionEditor(action: choice, main: main, target: target, draft: draft) { id in
        pendingOpen = id
        action = nil
      }.appStore(store).coveringChat(store)
    }
  }

  private func openResult() {
    defer { pendingOpen = nil }
    guard let pendingOpen, target.isCurrent(store), store.bootstrap?.bots.contains(where: { $0.id == pendingOpen }) == true else { return }
    let selection = store.prepareSelection(pendingOpen)
    Task { await store.completeSelection(selection) }
  }
}

struct MainAssistantActions: View {
  @Binding var action: MainAction?

  var body: some View {
    ViewThatFits(in: .horizontal) {
      HStack(spacing: 10) { actions }
      VStack(alignment: .leading, spacing: 4) { actions }
    }.buttonStyle(.borderless).font(.subheadline.weight(.medium))
  }

  @ViewBuilder private var actions: some View {
    Button { action = .capture } label: {
      Label("Brain dump", systemImage: "sparkles").padding(.horizontal, 8).frame(minHeight: 44).contentShape(Rectangle())
    }.accessibilityIdentifier("brainDump")
    Button { action = .channel } label: {
      Label("Channel", systemImage: "plus").padding(.horizontal, 8).frame(minHeight: 44).contentShape(Rectangle())
    }.accessibilityLabel("New topic channel").accessibilityIdentifier("newTopicChannel")
  }
}

private struct MainActionEditor: View {
  let action: MainAction
  let main: Bot
  let target: MainAssistantTarget
  @Binding var draft: BrainDumpDraft
  var completed: (String) -> Void
  @Environment(AppStore.self) private var store
  @Environment(\.dismiss) private var dismiss
  @Environment(\.scenePhase) private var scenePhase
  @State private var voice = VoiceController()
  @State private var topic = ""
  @State private var focus = ""
  @State private var busy = false
  @State private var error: String?
  @State private var pendingChannel = PendingRequestId<ChannelInput>()
  @FocusState private var focused: Bool
  private var channel: ChannelInput? { ChannelInput(topic: topic, focus: focus) }
  private var available: Bool { store.householdReachable && target.isCurrent(store) }
  private var submitLabel: String {
    if action == .channel { return "Create channel" }
    return draft.checkingDelivery ? "Check delivery" : "Triage with \(main.name)"
  }
  private var voicePending: Bool { voice.state != .idle || voice.recording != nil }
  private var unsavedChannel: Bool {
    action == .channel && (!JS.trim(topic).isEmpty || !JS.trim(focus).isEmpty)
  }
  @State private var confirmDiscard = false
  private var canSubmit: Bool {
    guard available, !busy else { return false }
    if action == .channel { return channel != nil }
    return draft.request != nil && !voicePending
  }

  var body: some View {
    NavigationStack {
      Form {
        if action == .capture { captureFields } else { channelFields }
        if !available { Text("Reconnect to your household to continue.").foregroundStyle(Palette.secondaryText) }
        if let error { ErrorBanner(message: error) }
        Button {
          guard canSubmit else { return }
          busy = true
          error = nil
          focused = false
          Task { await submit() }
        } label: {
          if busy { ProgressView(action == .channel ? "Creating…" : draft.checkingDelivery ? "Checking…" : "Sending…") }
          else { Text(submitLabel).frame(maxWidth: .infinity, minHeight: 44) }
        }.disabled(!canSubmit).keyboardShortcut(.defaultAction).accessibilityIdentifier("submitMainAction")
      }
      .householdListBackground().scrollDismissesKeyboard(.interactively)
      .navigationTitle(action == .capture ? "Brain dump" : "New topic channel").navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button("Cancel") {
            if unsavedChannel { confirmDiscard = true } else { dismiss() }
          }.disabled(busy || voicePending).accessibilityIdentifier("cancelMainAction")
        }
      }
    }
    .interactiveDismissDisabled(busy || voicePending || unsavedChannel)
    .confirmationDialog("Discard your unsaved changes?", isPresented: $confirmDiscard, titleVisibility: .visible) {
      Button("Discard changes", role: .destructive) { dismiss() }
      Button("Keep editing", role: .cancel) {}
    }
    .onAppear { [store] in
      focused = true
      guard action == .capture else { return }
      voice.api = store.api
      voice.botId = target.botId
      let notes = $draft
      let destination = target
      voice.onTranscript = { [weak store] text in
        guard let store, destination.isCurrent(store) else { return }
        notes.wrappedValue.appendTranscript(text)
      }
    }
    .onChange(of: scenePhase) { _, phase in if phase != .active { voice.preserveRecording() } }
    .onDisappear { voice.reset() }
  }

  @ViewBuilder private var captureFields: some View {
    Section {
      Text("\(main.name) can turn your notes into tasks, hand off work and prepare drafts for review.").foregroundStyle(Palette.secondaryText)
      TextField(hint: "Brain dump notes", text: $draft.notes, axis: .vertical)
        .lineLimit(5...12).focused($focused).disabled(busy).accessibilityIdentifier("brainDumpNotes")
      if JS.length(draft.notes) > 20_000 { Text("Shorten your notes to 20,000 characters.").foregroundStyle(Palette.danger) }
      if draft.checkingDelivery {
        Text("Delivery is uncertain. Check the chat first. Editing these notes starts a new request.").foregroundStyle(Palette.secondaryText)
      }
      if voice.state == .recording {
        Button { voice.stopRecording() } label: {
          Label("Stop recording · \(voice.elapsed)s", systemImage: "stop.fill").foregroundStyle(Palette.danger)
        }
      } else if voice.state == .idle && voice.recording == nil {
        Button {
          focused = false
          Task { if target.isCurrent(store) { await voice.startRecording() } }
        } label: { Label("Dictate notes", systemImage: "mic") }.disabled(busy || !available)
      }
      VoicePanel(voice: voice, disabled: busy || !available).buttonStyle(.borderless)
    } header: { Text("Notes for \(main.name)") }
  }

  @ViewBuilder private var channelFields: some View {
    Section {
      TextField(hint: "Topic", text: $topic).focused($focused).accessibilityIdentifier("channelTopic")
      if JS.length(JS.trim(topic)) > 60 { Text("Use up to 60 characters for the topic.").foregroundStyle(Palette.danger) }
    } header: { Text("Topic") } footer: {
      Text("This private channel under \(main.name) uses the same model, integrations and shared personal memory.")
    }.disabled(busy)
    Section("Focus (optional)") {
      TextField(hint: "What belongs in this channel?", text: $focus, axis: .vertical)
        .lineLimit(3...8).accessibilityIdentifier("channelFocus")
      if JS.length(JS.trim(focus)) > 400 { Text("Use up to 400 characters for the focus.").foregroundStyle(Palette.danger) }
    }.disabled(busy)
  }

  private func submit() async {
    defer { busy = false }
    let current: @MainActor @Sendable () -> Bool = { target.isCurrent(store) }
    guard current() else { return }
    if action == .capture, let request = draft.request {
      let receipt: Receipt? = await store.run(error: $error, household: true, current: current) {
        if draft.checkingDelivery { return try await $0.api.get("/submissions/\(request.requestId)") }
        return try await $0.api.write("/bots/\(APIClient.component(target.botId))/messages", request)
      }
      guard let receipt, current() else { return }
      guard receipt.requestId == request.requestId, receipt.admitted else {
        error = receipt.message ?? "Could not confirm delivery. Check the chat before editing your notes."
        if receipt.status == "rejected" { draft.startNewRequest() }
        else { draft.checkingDelivery = true }
        return
      }
      draft = BrainDumpDraft()
      completed(target.botId)
    } else if action == .channel, var channel {
      let requestId = pendingChannel.id(for: channel)
      channel.requestId = requestId
      let payload = channel
      let created: ChannelCreated? = await store.run(error: $error, household: true, current: current) {
        try await ChannelInput.create(payload, api: $0.api)
      }
      guard let created, current() else { return }
      pendingChannel.reset()
      // Refresh the lean roster before opening. The creation response includes private bot settings.
      await store.refreshBootstrap()
      guard current() else { return }
      guard created.channel.ownerId == store.bootstrap?.user.id, created.channel.parentBotId == target.botId,
        created.channel.botId == created.bot.id,
        let boot = store.bootstrap, boot.topics(in: boot.bots).contains(where: { $0.botId == created.bot.id }) else {
        store.notice = "Channel created. Refresh home to see your latest topics."
        dismiss()
        return
      }
      completed(created.bot.id)
    }
  }
}
