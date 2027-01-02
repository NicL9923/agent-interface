import SwiftUI
import UniformTypeIdentifiers

/// The five parts of an assistant's settings, in the order the sheet lists them.
enum SettingsSection: String, CaseIterable, Identifiable, Hashable {
  case profile, behavior, access, automation, memory
  var id: String { rawValue }
  var label: String {
    switch self {
    case .profile: "Profile"
    case .behavior: "Behavior"
    case .access: "Access"
    case .automation: "Automation"
    case .memory: "Memory & learning"
    }
  }
  var systemImage: String {
    switch self {
    case .profile: "person.crop.circle"
    case .behavior: "slider.horizontal.3"
    case .access: "key"
    case .automation: "clock.arrow.circlepath"
    case .memory: "brain"
    }
  }
  /// The one-line summary under each section in the settings list.
  func summary(shared: Bool, modelName: String) -> String {
    switch self {
    case .profile: shared ? "Shared with your household" : "Personal"
    case .behavior: modelName
    case .access: "Logins and MCP servers"
    case .automation: "Scheduled routines"
    case .memory: "What it remembers and learns"
    }
  }
}

/// A page in the settings stack: one section, or a full list that a section opens.
enum SettingsRoute: Hashable {
  case section(SettingsSection)
  case logins, memory, learning
  var title: String {
    switch self {
    case .section(let section): section.label
    case .logins: "Logins"
    case .memory: "Memory"
    case .learning: "Learning"
    }
  }
  /// The pages that show `name`, a section or the name of a former tab, for direct captures.
  static func path(for name: String) -> [SettingsRoute]? {
    switch name.lowercased() {
    case "profile", "details", "avatar": [.section(.profile)]
    case "behavior", "skills": [.section(.behavior)]
    case "access": [.section(.access)]
    case "logins": [.section(.access), .logins]
    case "automation", "routines": [.section(.automation)]
    case "memory & learning", "memoryandlearning": [.section(.memory)]
    case "memory": [.section(.memory), .memory]
    case "learning": [.section(.memory), .learning]
    default: nil
    }
  }
}

/// Keyed by `ObjectIdentifier(api)` so switching clients reloads settings cleanly while coalescing
/// duplicate loads for the active client.
enum DetailLoadState: Equatable {
  case idle
  case loading(ObjectIdentifier)
  case loaded(ObjectIdentifier)
  case failed(ObjectIdentifier, String)

  func isLoaded(for clientId: ObjectIdentifier?) -> Bool {
    guard let clientId, case .loaded(let loadedId) = self else { return false }
    return loadedId == clientId
  }

  func error(for clientId: ObjectIdentifier?) -> String? {
    guard let clientId, case .failed(let failedId, let message) = self, failedId == clientId else {
      return nil
    }
    return message
  }

  func shouldStartLoad(for clientId: ObjectIdentifier) -> Bool {
    switch self {
    case .loading(let id), .loaded(let id):
      return id != clientId
    case .idle, .failed:
      return true
    }
  }
}

struct HarnessSheetTarget: Identifiable { let id: String }

struct BotSettingsView: View {
  let initialBot: Bot?
  var close: (() -> Void)?
  let onPersonalCreated: ((String) -> Void)?
  init(bot: Bot?, close: (() -> Void)? = nil, onPersonalCreated: ((String) -> Void)? = nil) {
    self.onPersonalCreated = onPersonalCreated
    initialBot = bot
    self.close = close
    #if DEBUG
    if let tab = DebugFixtures.captureSettingsTab, let route = SettingsRoute.path(for: tab) { _path = State(initialValue: route) }
    #endif
  }
  /// Set when creation succeeded but the avatar did not save, turning the sheet into that
  /// assistant's settings so the chosen look can be retried instead of lost.
  @State var createdBot: Bot?
  /// The assistant being edited: the one opened, or the one this sheet just created.
  var bot: Bot? { initialBot ?? createdBot }
  var savedName: String { savedForm.name.isEmpty ? bot?.name ?? "New assistant" : savedForm.name }
  @State var creationStep = CreationStep.look
  /// Creation's avatar editor, opened on request.
  @State var showLook = false
  /// Whether the person opened or closed Advanced; nil follows what needs attention.
  @State var showAdvanced: Bool?
  @State var avatarFailure: String?
  @Environment(AppStore.self) var store
  @Environment(\.dismiss) var dismiss
  @Environment(\.colorScheme) var scheme
  @State var form = BotInput()
  @State var savedForm = BotInput()
  @State var fallbackDefault: ReportedFallback?
  @State var fallbackCount: Int?
  @State var editingFallback: FallbackEdit?
  @State var savedAvatar = AvatarConfig()
  @State var savedCapabilities: [CatalogKind: Set<String>] = [:]
  @State var confirmation: SettingsConfirmation?
  @State var acceptedConfirmation: SettingsConfirmation?
  @State var initialized = false
  @State var detailState: DetailLoadState = .idle
  @State var avatar = AvatarConfig()
  @State var lastGeometric = AvatarConfig()
  @State var lastWisp = AvatarConfig.wisp(
    variant: .loop, color: "#D97757", strokeStyle: .smooth, coreStyle: .solid,
    seed: 12, eyes: .plain, vibe: .lively)
  @State var lastPortrait: AvatarConfig?
  @State var previewState: ActivityState = .idle
  @State var previewProp: AvatarProp? = nil
  @State var selectedShapeGroup: String = AvatarCatalog.groups.first?.id ?? "classic"
  @State var path: [SettingsRoute] = []
  /// A page change normally clears the last message; creation's avatar failure keeps its own.
  @State var keepMessages = false
  @State var memoryDirty = false
  @State var memorySaving = false
  @State var skills: [CapabilityItem] = []
  @State var routines: [Routine] = []
  @State var busy = false
  @State var error: String?
  @State var notice: String?
  @State var personalConfirmed = false
  @State var portraitImport = false
  @FocusState var nameFocused: Bool
  /// Raised when a save needs the name, so the Name field takes focus once Profile shows it.
  @State var focusNameRequest = 0
  @State var portraitOperation: String?
  @State var editingRoutine: Routine?
  @State var addingRoutine = false
  @State var availableMcpServers: [String] = []
  @State var templates: [RoutineTemplate] = []
  @State var deletingRoutine: Routine?
  @State var catalogReady: Set<CatalogKind> = []
  @State var catalogLoading: Set<CatalogKind> = []
  /// Installed skills metadata, for the Read skill action on Behavior's skill rows.
  @State var skillControl: LearningControls?
  @State var readingSkill: LearningSkill?
  @State var connectHarness: String?
  @State var progress = SaveProgress()
  var advanced: Bool { store.bootstrap?.preferences.presentation == "advanced" }
  var currentClientId: ObjectIdentifier? { store.api.map(ObjectIdentifier.init) }
  var detailLoaded: Bool { detailState.isLoaded(for: currentClientId) }
  var detailError: String? { detailState.error(for: currentClientId) }

  enum CreationStep { case look, role }

  var body: some View {
    routinePresentations(NavigationStack(path: $path) {
      editor.navigationDestination(for: SettingsRoute.self) { destination($0) }
    })
    // A sign-in ends a load with its client, so the next one starts over, as for the tabs below.
    .task(id: currentClientId) { await loadDetail() }
    .readsAgainOnReconnect(after: detailError) { await loadDetail() }
    .onChange(of: path) { _, _ in
      // A message belongs to the screen that produced it, so it does not follow you to another page.
      if keepMessages { keepMessages = false } else { error = nil; notice = nil }
    }
    .interactiveDismissDisabled(dirty || busy || memorySaving)
    .onChange(of: avatar) { oldValue, value in
      if value.mode == .geometric {
        lastGeometric = value
        if oldValue.mode != .geometric || oldValue.shape != value.shape {
          selectedShapeGroup = Self.shapeGroupId(for: value.shape ?? .blob)
        }
      } else if value.mode == .wisp {
        lastWisp = value
      } else if value.mode == .portrait && !(value.src ?? "").isEmpty {
        lastPortrait = value
      }
    }
    .sheet(item: $editingFallback) { FallbackEditor(edit: $0) }
    .sheet(item: $confirmation, onDismiss: performConfirmation) { item in
      AssistantConfirmationSheet(title: item.title, message: item.message,
        acceptLabel: item.acceptLabel, keepLabel: item.keepLabel, destructive: item.destructive,
        accept: { acceptedConfirmation = item; confirmation = nil },
        keep: { confirmation = nil })
    }
    .sheet(item: Binding(
      get: { connectHarness.map { HarnessSheetTarget(id: $0) } },
      set: { connectHarness = $0?.id }
    )) { target in
      ProviderConnectSheet(harness: target.id) {
        connectHarness = nil
        notice = "Connected \(Harness.label(target.id)). Save changes to finish."
      }
    }
    .fileImporter(
      isPresented: $portraitImport, allowedContentTypes: [.png, .jpeg, .webP],
      allowsMultipleSelection: false
    ) { result in
      switch result {
      case .success(let urls): if let url = urls.first { uploadPortrait(url) }
      case .failure(let error): self.error = error.localizedDescription
      }
    }
  }

  var closeButton: some View {
    Button("Close") { if dirty { confirmation = .discard } else { closeSheet() } }.disabled(busy || memorySaving)
  }

  @ToolbarContentBuilder var editorToolbar: some ToolbarContent {
    ToolbarItem(placement: .cancellationAction) {
      if bot == nil && creationStep == .role {
        Button { creationStep = .look } label: { Label("Back", systemImage: "chevron.backward").labelStyle(.titleAndIcon) }
          .disabled(busy).accessibilityIdentifier("creationBack")
      } else {
        closeButton
      }
    }
    if bot == nil {
      ToolbarItem(placement: .confirmationAction) {
        if creationStep == .look {
          Button("Next") { creationStep = .role }.disabled(!nameReady).accessibilityIdentifier("creationNext")
        } else {
          Button(progress.label("details", idle: "Create")) { saveBot() }.disabled(busy || !canSave)
            .accessibilityIdentifier("creationCreate")
        }
      }
    } else {
      // The list's own title reads "All settings" so each page's back button does; the bar shows the name.
      ToolbarItem(placement: .principal) {
        Text(savedName).font(.headline).lineLimit(1).accessibilityAddTraits(.isHeader)
      }
    }
  }

  var editor: some View {
    Group {
      if bot == nil {
        VStack(spacing: 0) { creationContent }
      } else {
        sectionList
      }
    }.navigationTitle(bot == nil ? "New assistant" : "All settings").navigationBarTitleDisplayMode(.inline)
      .toolbar { editorToolbar }
      .safeAreaInset(edge: .bottom, spacing: 0) { if bot != nil && configDirty { saveBar } }
      .onAppear {
        guard !initialized else { return }
        initialized = true
        form = loadedForm(bot)
        savedForm = form
        avatar = bot?.avatar ?? AvatarConfig()
        savedAvatar = avatar
        if avatar.mode == .geometric {
          lastGeometric = avatar
          selectedShapeGroup = Self.shapeGroupId(for: avatar.shape ?? .blob)
        } else if avatar.mode == .wisp {
          lastWisp = avatar
        } else if avatar.mode == .portrait && !(avatar.src ?? "").isEmpty {
          lastPortrait = avatar
        }
      }
  }

  // MARK: Sections

  var sectionList: some View {
    List {
      if !detailLoaded {
        Section {
          if let detailError {
            VStack(alignment: .leading, spacing: 12) {
              ErrorBanner(message: detailError)
              Button(action: retryDetail) {
                Text("Retry settings").frame(minHeight: 44).contentShape(Rectangle())
              }.buttonStyle(.accentProminent)
            }
          } else { ProgressView("Loading assistant settings…") }
        }
      } else if error != nil || notice != nil {
        Section { messageRows }
      }
      Section {
        ForEach(SettingsSection.allCases) { section in
          NavigationLink(value: SettingsRoute.section(section)) {
            Label {
              VStack(alignment: .leading, spacing: 2) {
                Text(section.label).foregroundStyle(Color.primary)
                Text(section.summary(shared: form.shared, modelName: behaviorSummary))
                  .font(.subheadline).foregroundStyle(Palette.muted).lineLimit(1)
              }
            } icon: { Image(systemName: section.systemImage).foregroundStyle(Palette.accent) }
              .padding(.vertical, 2)
          }.accessibilityIdentifier("settingsSection.\(section.rawValue)")
        }
      }
    }.householdListBackground().accessibilityIdentifier("settingsSections")
      .disabled(busy)
  }

  @ViewBuilder var messageRows: some View {
    if let error { ErrorBanner(message: error, dismiss: { self.error = nil }) }
    if let notice { Text(notice).font(.footnote).foregroundStyle(Palette.accent).accessibilityIdentifier("settingsNotice") }
  }

  @ViewBuilder var messages: some View {
    if let error { ErrorBanner(message: error, dismiss: { self.error = nil }).padding(.horizontal).padding(.top, 8) }
    if let notice {
      Text(notice).font(.footnote).foregroundStyle(Palette.accent).padding(10)
        .accessibilityIdentifier("settingsNotice")
    }
  }

  @ViewBuilder func destination(_ route: SettingsRoute) -> some View {
    if let bot {
      page(route) {
        switch route {
        case .section(.profile): profilePage
        case .section(.behavior): behaviorPage
        case .section(.access): accessPage
        case .section(.automation): automationPage
        case .section(.memory): memoryAndLearningPage
        case .logins: VaultView(botId: bot.id)
        case .memory:
          MemoryDrawer(botId: bot.id, onDirtyChange: { memoryDirty = $0 }, onSavingChange: { memorySaving = $0 })
            .onDisappear { memoryDirty = false; memorySaving = false }
        case .learning:
          LearningView(botId: bot.id).id("learning|\(store.scope ?? "")|\(bot.id)").id(currentClientId)
        }
      }
    }
  }

  /// Every page shares the sheet's messages, its Close button and, when needed, Save changes.
  func page(_ route: SettingsRoute, @ViewBuilder _ content: () -> some View) -> some View {
    let guarded = route == .memory && (memoryDirty || memorySaving)
    return VStack(spacing: 0) {
      messages
      content()
    }.navigationTitle(route.title).navigationBarTitleDisplayMode(.inline)
      .navigationBarBackButtonHidden(guarded)
      .toolbar {
        if guarded {
          ToolbarItem(placement: .topBarLeading) {
            Button { confirmation = .leaveMemory } label: {
              Label(path.dropLast().last?.title ?? "All settings", systemImage: "chevron.backward").labelStyle(.titleAndIcon)
            }.disabled(memorySaving).accessibilityIdentifier("memoryBack")
          }
        }
        ToolbarItem(placement: .topBarTrailing) { closeButton }
      }
      .safeAreaInset(edge: .bottom, spacing: 0) { if showsSaveBar(route) { saveBar } }
  }

  /// Profile and Behavior always offer Save changes; other pages only while those edits are unsaved.
  func showsSaveBar(_ route: SettingsRoute) -> Bool {
    route == .section(.profile) || route == .section(.behavior) || configDirty
  }

  func settingsHeader(_ title: String) -> some View {
    Text(title).font(.subheadline.weight(.semibold)).foregroundStyle(Palette.muted)
  }

  @ViewBuilder func unavailable(_ key: CapabilityKey) -> some View {
    if !store.supports(key) { Text(store.reason(key)).font(.footnote).foregroundStyle(Palette.muted) }
  }

  func closeSheet() { if let close { close() } else { dismiss() } }

  // MARK: Action runner and detail loading

  func action(progressKey: String? = nil, _ operation: @escaping () async throws -> Void) {
    guard !busy else { return }
    let startedScope = store.scope
    let startedApi = store.api
    busy = true
    error = nil
    notice = nil
    if let progressKey { progress.begin(progressKey) }
    Task {
      defer { busy = false }
      do {
        try await operation()
        guard store.scope == startedScope, store.api === startedApi else { return }
        if let progressKey { confirmSaved(progressKey) }
      } catch {
        guard store.scope == startedScope, store.api === startedApi else { return }
        if let progressKey { progress.fail(progressKey) }
        self.error = error.localizedDescription
        if let e = error as? APIError {
          if e.code == "private_confirmation_required" {
            self.error = nil
            confirmation = .personal(name: savedName)
          } else if e.code == "main_share_confirmation_required" {
            self.error = nil
            // The server also asks when the assistant is no longer main but a check-in is still on it.
            confirmation = store.bootstrap?.preferences.mainBotId == bot?.id
              ? .shareMain(
                  name: savedName,
                  checkIns: store.bootstrap?.preferences.checkIns?.enabled == true,
                  morningBrief: store.bootstrap?.preferences.morningBrief?.enabled == true)
              : .shareLeftover(name: savedName)
          } else if e.code == "credential_required" {
            self.error = nil
            connectHarness = form.harness ?? bot?.harness ?? "codex"
          } else if e.confirmRequired {
            self.error = nil
            confirmation = .model(warning: e.localizedDescription)
          }
        }
      }
    }
  }

  func confirmSaved(_ key: String) {
    progress.succeed(key)
    Task {
      try? await Task.sleep(for: .seconds(2.5))
      progress.expire(key)
    }
  }

  /// Every explicit retry dismisses the previous failure before starting the next load.
  func retryDetail() {
    detailState = .idle
    Task { await loadDetail() }
  }

  /// The form for `bot`, or for a new assistant, with the harness it runs on or would start on.
  func loadedForm(_ bot: Bot?) -> BotInput {
    var loaded = BotInput(bot: bot, fallback: store.bootstrap?.bots.first, newPersonal: onPersonalCreated != nil)
    loaded.harness = bot.map(Harness.of) ?? Harness.defaultChoice(store.bootstrap?.harnesses)
    loaded.fallbacks = bot?.fallbacks ?? (bot?.fallbackDefault == nil ? .serverDefault : nil)
    return loaded
  }

  func loadDetail() async {
    guard let bot, let api = store.api else { return }
    let clientId = ObjectIdentifier(api)
    guard detailState.shouldStartLoad(for: clientId) else { return }
    detailState = .loading(clientId)
    do {
      let detail: Bot = try await api.get("/bots/\(APIClient.component(bot.id))")
      guard !Task.isCancelled, currentClientId == clientId else { return }
      // A reload, such as after the client changes, keeps whatever the person has already edited.
      let merged = SettingsDetailMerge.apply(loaded: loadedForm(detail), form: form, saved: savedForm)
      fallbackDefault = detail.fallbackDefault
      fallbackCount = detail.fallbackCount
      form = merged.form
      savedForm = merged.saved
      availableMcpServers = detail.availableMcpServers ?? []
      detailState = .loaded(clientId)
    } catch is CancellationError {
      if detailState == .loading(clientId) { detailState = .idle }
    } catch {
      if !Task.isCancelled, currentClientId == clientId {
        detailState = .failed(clientId, error.localizedDescription)
      }
    }
  }
}

/// How a freshly read assistant meets the form on screen. Untouched, the form becomes what was read.
/// Edited, the read becomes the saved copy and each field the person changed keeps their value, so
/// a late or repeated read never wipes an edit and saving still sends only what they changed.
enum SettingsDetailMerge {
  static func apply(loaded: BotInput, form: BotInput, saved: BotInput) -> (form: BotInput, saved: BotInput) {
    guard form != saved else { return (loaded, loaded) }
    return (form.rebased(from: saved, onto: loaded), loaded)
  }
}

extension BotInput {
  /// `loaded`, with every field that differs between `self` and `base` taken from `self`.
  /// `AssistantSettingsMergeTests` counts BotInput's fields, so a new one cannot be left out here.
  func rebased(from base: BotInput, onto loaded: BotInput) -> BotInput {
    var result = loaded
    if confirmModel != base.confirmModel { result.confirmModel = confirmModel }
    if name != base.name { result.name = name }
    if description != base.description { result.description = description }
    if instructions != base.instructions { result.instructions = instructions }
    if model != base.model { result.model = model }
    if provider != base.provider { result.provider = provider }
    if enabledMcpServers != base.enabledMcpServers { result.enabledMcpServers = enabledMcpServers }
    if shared != base.shared { result.shared = shared }
    if confirmPrivate != base.confirmPrivate { result.confirmPrivate = confirmPrivate }
    if confirmMainCleared != base.confirmMainCleared { result.confirmMainCleared = confirmMainCleared }
    if harness != base.harness { result.harness = harness }
    if credentialId != base.credentialId { result.credentialId = credentialId }
    if fallbacks != base.fallbacks { result.fallbacks = fallbacks }
    return result
  }
  /// The fields `rebased(from:onto:)` carries over.
  static let rebasedFieldCount = 13
}

enum SettingsConfirmation: Identifiable {
  case model(warning: String), personal(name: String), delete(name: String), discard, leaveMemory
  case shareMain(name: String, checkIns: Bool, morningBrief: Bool), shareLeftover(name: String)
  var id: String {
    switch self {
    case .model: "model"
    case .shareMain: "share-main"
    case .shareLeftover: "share-leftover"
    case .personal: "personal"
    case .delete: "delete"
    case .discard: "discard"
    case .leaveMemory: "leave-memory"
    }
  }
  var title: String {
    switch self {
    case .model: "Use this model?"
    case .personal(let name): "Make \(name) your personal assistant?"
    case .shareMain(let name, _, _), .shareLeftover(let name): "Share \(name) with the household?"
    case .delete(let name): "Delete \(name)?"
    case .discard: "Discard your unsaved changes?"
    case .leaveMemory: "Leave memory without saving?"
    }
  }
  var message: String {
    switch self {
    case .model(let warning): warning
    case .personal: "It will disappear for the rest of the household, along with its conversation, routines and group chats."
    case .shareMain(let name, let checkIns, let morningBrief):
      Self.shareMainMessage(name: name, checkIns: checkIns, morningBrief: morningBrief)
    case .shareLeftover(let name): "\(name) still has check-ins or a morning brief from when it was your main assistant. Sharing it turns that off, and everyone in the household will see its chat."
    case .delete: "This deletes the assistant and its settings from WildBots."
    case .discard: "Your unsaved changes will be lost."
    case .leaveMemory: "Your unsaved memory edits will be lost. Save them before leaving if you want to keep them."
    }
  }
  private static func shareMainMessage(name: String, checkIns: Bool, morningBrief: Bool) -> String {
    let turnedOff = [checkIns ? "check-ins" : nil, morningBrief ? "morning brief" : nil].compactMap { $0 }
    let suffix = turnedOff.isEmpty ? "" : " and turns off its \(turnedOff.joined(separator: " and "))"
    return "\(name) is your main assistant. Sharing it ends that\(suffix), and everyone in the household will see its chat."
  }
  var acceptLabel: String {
    switch self {
    case .model: "Confirm this model"
    case .personal: "Make it personal"
    case .shareMain, .shareLeftover: "Share it"
    case .delete: "Yes, delete"
    case .discard: "Discard changes"
    case .leaveMemory: "Discard edits and leave"
    }
  }
  var keepLabel: String { if case .delete = self { "Keep assistant" } else { "Keep editing" } }
  var destructive: Bool { if case .model = self { false } else { true } }
}

/// A native modal sheet with explicit colors. System alert glass cannot style warning text.
struct AssistantConfirmationSheet: View {
  let title: String
  let message: String
  let acceptLabel: String
  let keepLabel: String
  let destructive: Bool
  let accept: () -> Void
  let keep: () -> Void
  @Environment(\.colorScheme) private var scheme
  @Environment(\.horizontalSizeClass) private var horizontalSizeClass
  @State private var height: CGFloat = 340
  @AccessibilityFocusState private var titleFocused: Bool
  private var content: some View {
    VStack(alignment: .leading, spacing: 20) {
      Text(title).font(.title3.weight(.semibold)).foregroundStyle(Color.primary)
        .fixedSize(horizontal: false, vertical: true).accessibilityAddTraits(.isHeader)
        .accessibilityFocused($titleFocused)
      Text(message).font(.body).foregroundStyle(Palette.messageMetadata)
        .fixedSize(horizontal: false, vertical: true)
      VStack(spacing: 12) {
        Button(role: destructive ? .destructive : nil, action: accept) {
          Text(acceptLabel).font(.body.weight(.semibold))
            .frame(maxWidth: .infinity, minHeight: 44).padding(.vertical, 6).contentShape(Capsule())
        }.buttonStyle(.plain).foregroundStyle(destructive ? Palette.danger : Palette.accent)
          .background(Palette.raised(scheme), in: Capsule())
          .overlay(Capsule().strokeBorder(Palette.line))
          .accessibilityIdentifier("confirmationAccept")
        Button(role: .cancel, action: keep) {
          Text(keepLabel).font(.body.weight(.semibold))
            .frame(maxWidth: .infinity, minHeight: 44)
        }.buttonStyle(.accentProminent).keyboardShortcut(.cancelAction)
          .accessibilityIdentifier("confirmationKeep")
      }
    }.padding(24).padding(.top, 8).frame(maxWidth: .infinity, alignment: .leading)
      .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height = $0 }
  }
  private var sheet: some View {
    ScrollView { content }.scrollBounceBehavior(.basedOnSize).frame(idealHeight: height)
      .background(Palette.raised(scheme)).presentationBackground(Palette.raised(scheme))
      .presentationDragIndicator(.visible).interactiveDismissDisabled(false)
      .accessibilityIdentifier("settingsConfirmation")
      .accessibilityAction(.escape, keep).onAppear { titleFocused = true }
  }
  @ViewBuilder var body: some View {
    if horizontalSizeClass == .compact {
      sheet.presentationDetents([.height((height + 20).rounded(.up))])
    } else if #available(iOS 18, *) {
      sheet.presentationSizing(.form.fitted(horizontal: false, vertical: true))
    } else { sheet }
  }
}

/// Which save button is working or just finished, like the web's per-button Saving… and Saved.
struct SaveProgress: Equatable {
  enum Phase { case saving, saved }
  private var key: String?
  private var phase: Phase?
  mutating func begin(_ key: String) { self.key = key; phase = .saving }
  mutating func succeed(_ key: String) { if self.key == key { phase = .saved } }
  /// A failed save returns the button to its normal label so the error can speak.
  mutating func fail(_ key: String) { if self.key == key { self.key = nil; phase = nil } }
  /// The Saved confirmation fades on its own, unless a newer save has already replaced it.
  mutating func expire(_ key: String) { if self.key == key && phase == .saved { self.key = nil; phase = nil } }
  func label(_ key: String, idle: String) -> String {
    guard self.key == key else { return idle }
    switch phase {
    case .saving: return "Saving…"
    case .saved: return "Saved"
    case nil: return idle
    }
  }
}

enum SettingsLimits {
  static let name = 100
  static let description = 1_000
  static let instructions = 50_000
  /// Quiet until a field nears its limit, then a counter, then a plain instruction once it is over.
  static func message(_ subject: String, count: Int, limit: Int, action: String = "save") -> String? {
    if count > limit { return "\(subject) \((count - limit).formatted()) character\(count - limit == 1 ? "" : "s") over the \(limit.formatted()) limit. Shorten the text to \(action)." }
    if count * 10 >= limit * 9 { return "\(count.formatted()) of \(limit.formatted()) characters" }
    return nil
  }
}

enum RoutineLimits {
  static let name = 100
  static let prompt = 50_000
  static let schedule = 500
  static let script = 2_000
}
