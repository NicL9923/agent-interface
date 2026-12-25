import Network
import SwiftUI

enum HomeDestination { case conversation, today, outputs, lists, room, find }
/// The iPhone stack starts at home. On iPad its first list is the detail column's root.
enum HomeRoute: Hashable { case chat, today, outputs, lists, room, search }

/// Keeps the system prominent control while pairing its label with the app's accent color.
struct AccentProminentButtonStyle: PrimitiveButtonStyle {
  func makeBody(configuration: Configuration) -> some View { AccentProminentButton(configuration: configuration) }
}
private struct AccentProminentButton: View {
  let configuration: PrimitiveButtonStyleConfiguration
  @Environment(\.isEnabled) private var enabled
  var body: some View {
    Button(role: configuration.role, action: configuration.trigger) {
      if enabled { configuration.label.foregroundStyle(Palette.onAccent) } else { configuration.label }
    }.buttonStyle(.borderedProminent)
  }
}
extension PrimitiveButtonStyle where Self == AccentProminentButtonStyle {
  static var accentProminent: AccentProminentButtonStyle { AccentProminentButtonStyle() }
}

extension ButtonStyle where Self == TactilePressButtonStyle {
  /// Home's assistant tiles and rows: an immediate dim on touch-down and a slight press-in that eases back on release.
  static var homeRow: TactilePressButtonStyle { TactilePressButtonStyle(scale: 0.98, pressedOpacity: 0.65) }
}

/// Observes `store.chatCovers` alone so opening a sheet pauses hidden main-window animations
/// without invalidating `RootView.body`.
private struct MotionPauseObserver: ViewModifier {
  @Environment(AppStore.self) private var store
  func body(content: Content) -> some View {
    content.environment(\.motionPaused, store.chatCovers > 0)
  }
}

struct RootView: View {
  @Environment(AppStore.self) private var store
  @Environment(\.colorScheme) private var scheme
  @State private var settingsBot: Bot?
  @State private var creatingBot = false
  @State private var creatingGroup = false
  /// The group chat open beside or over home. Kept whole, so a room that leaves the catalog still shows its own notice.
  @State private var openedRoom: GroupRoom?
  /// The room just made, opened once its sheet is gone.
  @State private var createdRoom: GroupRoom?
  @State private var preferencesOpen = false
  @State private var usageOpen = false
  #if DEBUG
    @State private var captureConnectionOpen = false
    @State private var captureAppleOpen = false
    @State private var captureSurvivalOpen = false
  #endif
  @State private var destination: HomeDestination = .conversation
  @State private var sharedCapture: SharedCapture?
  @Environment(\.scenePhase) private var scenePhase
  @State private var path: [HomeRoute] = []
  @State private var discovery = DiscoverySession()
  @State private var initialScope: String?
  @State private var columnVisibility: NavigationSplitViewVisibility = .automatic
  @State private var compactColumn: NavigationSplitViewColumn = .sidebar
  @State private var quickSwitcherOpen = false
  #if DEBUG
    @State private var captureRoomWhenListed = false
  #endif
  @State private var quickSettingsRequested = false
  @State private var quickUsageRequested = false
  @State private var quickAction: MainAction?
  @State private var mainAction: MainAction?
  var body: some View {
    Group {
      if store.bootstrap == nil {
        if store.connectingToHousehold || store.awaitingUnlock { LaunchStateView() } else { ConnectionView() }
      } else {
        household
      }
    }
    .modifier(MotionPauseObserver())
    .background(Palette.surface(scheme))
    .background { AppBadgeSync() }
    .background {
      if let main = store.mainAssistant, let scope = store.scope, let user = store.bootstrap?.user,
        MainAssistant.eligible(main, userId: user.id) {
        let target = MainAssistantTarget(scope: scope, botId: main.id)
        MainActionPresenter(main: main, target: target, action: $mainAction).id(target)
      }
    }
    .sheet(isPresented: $quickSwitcherOpen, onDismiss: {
      if quickSettingsRequested { quickSettingsRequested = false; preferencesOpen = true }
      if quickUsageRequested { quickUsageRequested = false; usageOpen = true }
      if let quickAction { self.quickAction = nil; mainAction = quickAction }
    }) {
      QuickSwitcher(choose: go).appStore(store).coveringChat(store)
    }
    .homeSignals(haptic: store.haptic, command: store.keyboardCommand, run: run)
    .modifier(sheets)
    #if DEBUG
    .sheet(isPresented: $captureConnectionOpen) { ConnectionView().appStore(store) }
    .sheet(isPresented: $captureSurvivalOpen) { DebugSurvivalView(mode: DebugFixtures.captureSurvival ?? "").appStore(store) }
    .sheet(isPresented: $captureAppleOpen) { NavigationStack { AppleDeviceConnectionsView(botId: store.bot?.id ?? store.bootstrap?.bots.first?.id ?? "").appStore(store) } }
    #endif
    .onAppear { checkShares() }
    #if DEBUG
    .onChange(of: store.bootstrap?.user.id, initial: true) { _, id in
      if id != nil, DebugFixtures.captureSettingsTab != nil, let bot = store.bootstrap?.bots.first {
        settingsBot = bot
      }
      if id != nil { capturePageIfAsked() }
    }
    #endif
    .onChange(of:store.sessionExpired) { _,_ in checkShares() }
    .onChange(of:scenePhase) { _, phase in if phase == .active { checkShares() } }
    .onChange(of:store.scope) { _, scope in
      mainAction = nil; quickAction = nil; discovery = DiscoverySession(); scopeChanged(scope)
    }
    .onChange(of: store.mainAssistant?.id) { _, _ in mainAction = nil; quickAction = nil; checkShares() }
    // Initial too: a notification or Siri can ask before this view first appears.
    .onChange(of: store.todayRequest, initial: true) { _, request in if request != nil { store.todayRequest = nil; destination = .today; path = [.today]; compactColumn = .detail } }
    .onChange(of: store.searchRequest, initial: true) { _, request in
      if request != nil { store.searchRequest = nil; store.searchFocusPending = true; destination = .find; path = [.search]; compactColumn = .detail }
    }
    .onChange(of: store.savedRequest, initial: true) { _, request in
      if request != nil { destination = .find; path = [.search]; compactColumn = .detail }
    }
    .onChange(of: store.automationsRequest, initial: true) { _, request in
      if request != nil { store.automationsRequest = nil; openDiscovery("automations") }
    }
    .onChange(of: store.outputsRequest, initial: true) { _, request in
      if request != nil { store.outputsRequest = nil; destination = .outputs; path = [.outputs]; compactColumn = .detail }
    }
    .onChange(of: store.listsRequest, initial: true) { _, request in
      if request != nil { store.listsRequest = nil; destination = .lists; path = [.lists]; compactColumn = .detail }
    }
    .onChange(of: store.openGroupRoomId, initial: true) { _, roomId in
      guard let roomId else { return }
      if let room = store.groupCatalog?.rooms.first(where: { $0.id == roomId }) {
        store.openGroupRoomId = nil
        open(room)
      } else {
        Task { await store.refreshGroups() }
      }
    }
    .onChange(of: store.groupCatalog?.rooms) { _, rooms in
      guard let roomId = store.openGroupRoomId, let room = rooms?.first(where: { $0.id == roomId }) else { return }
      store.openGroupRoomId = nil
      open(room)
    }
    .onChange(of: store.leftBotId, initial: true) { _, id in if let id { left(id) } }
    .onChange(of: store.conversationRequest, initial: true) { _, request in
      if request != nil {
        destination = .conversation; openChat(); compactColumn = .detail
        #if DEBUG
        capturePageIfAsked()
        #endif
      }
    }
    .onChange(of: store.homeRequest, initial: true) { _, request in
      if request != nil { store.homeRequest = nil; destination = .conversation; path = []; compactColumn = .sidebar }
    }
    .onChange(of: store.bootstrap?.user.id) { old, new in if let old, old != new { accountChanged() } }
    #if DEBUG
    .onChange(of: store.groupCatalog?.rooms.first?.id) { _, _ in
      if captureRoomWhenListed, let room = store.groupCatalog?.rooms.first { captureRoomWhenListed = false; open(room) }
    }
    #endif
  }
  /// Above the split view, not a safe-area inset: an inset would sit over its navigation bars.
  private var household: some View {
    VStack(spacing: 0) {
      if case .available(let url) = store.appUpdate { AppUpdateBanner(url: url) }
      // Only while the roster itself is the saved copy; a saved chat says so in the chat.
      if let date = store.offlineSavedAt, !store.householdConnected {
        // When the copy was saved, and nothing more: the header says the connection's state once.
        Text("Saved on this device \(date.formatted(date: .abbreviated, time: .shortened)).")
          .font(.caption).foregroundStyle(.secondary).padding(8)
      }
      if UIDevice.current.userInterfaceIdiom == .phone { compactNavigation } else { splitNavigation }
    }
  }
  private var splitNavigation: some View {
    NavigationSplitView(columnVisibility: $columnVisibility, preferredCompactColumn: $compactColumn) {
      BotListView(
        destination: destination, openedRoomId: openedRoom?.id, openPreferences: { preferencesOpen = true }, openUsage: { usageOpen = true }, edit: { settingsBot = $0 }, create: { creatingBot = true },
        openBot: { destination = .conversation; path = [.chat]; compactColumn = .detail },
        openToday: { destination = .today; path = [.today]; compactColumn = .detail },
        openOutputs: { destination = .outputs; path = [.outputs]; compactColumn = .detail },
        openLists: { destination = .lists; path = [.lists]; compactColumn = .detail },
        mainAction: $mainAction,
        openRoom: { open($0) }, newGroup: { creatingGroup = true }, creatingGroup: creatingGroup,
        openDiscovery: openDiscovery)
    } detail: { detail }
  }
  @ViewBuilder private var detail: some View {
    if let root = path.first, root == .search || root == .today || root == .outputs || root == .lists {
      // Keep the list alive while the source conversation is pushed above it.
      NavigationStack(path: Binding(get: { Array(path.dropFirst()) }, set: { steps in
        guard path.first == root else { return }
        path = [root] + steps
        switch path.last {
        case .search: destination = .find
        case .today: destination = .today
        case .outputs: destination = .outputs
        case .lists: destination = .lists
        default: destination = .conversation
        }
      })) {
        pushed(root).navigationDestination(for: HomeRoute.self) { pushed($0) }
      }.id(root)
    } else if destination == .room, let room = openedRoom {
      GroupConversationView(room: room, canSend: store.groupCatalog?.canSend ?? false, onArchived: { archived(room.id) }).id(room.id)
    } else if let bot = store.bot {
      ConversationView(bot: bot, edit: { settingsBot = bot }).id(bot.id)
    } else if store.bootstrap?.bots.isEmpty == true {
      HomeEmptyDetail(create: { creatingBot = true })
    } else {
      ContentUnavailableView(
        "Choose an assistant", systemImage: "bubble.left.and.bubble.right",
        description: Text("Your assistants keep their conversations here."))
    }
  }
  private var today: some View {
    TodayView(openBot: { destination = .conversation; compactColumn = .detail; openChat() })
      .toolbar {
        ToolbarItem(placement: .topBarTrailing) {
          Menu {
            if let main = store.mainAssistant, let user = store.bootstrap?.user, MainAssistant.eligible(main, userId: user.id) {
              Button("Brain dump", systemImage: "sparkles") { mainAction = .capture }
            }
            Button("Outputs", systemImage: "doc.text") {
              destination = .outputs
              path = [.today, .outputs]
              compactColumn = .detail
            }
          } label: { Label("Today actions", systemImage: "ellipsis.circle") }
        }
      }
  }
  private var sheets: RootSheets {
    RootSheets(store: store, sharedCapture: $sharedCapture, settingsBot: $settingsBot, creatingBot: $creatingBot, creatingGroup: $creatingGroup, preferencesOpen: $preferencesOpen, usageOpen: $usageOpen,
      groupCreated: { room in createdRoom = room; store.groupRoomCreated(room) },
      groupDismissed: { if let room = createdRoom { createdRoom = nil; open(room) } })
  }
  private func scopeChanged(_ scope: String?) {
    checkShares()
    guard let scope, scope != initialScope else { return }
    initialScope = scope
    let preferences = store.bootstrap?.preferences
    let today = (preferences?.startPage == "today" || preferences?.startPage != "assistant" && preferences?.defaultBotId == nil) && store.routineResult == nil
    destination = today ? .today : .conversation
    path = today ? [.today] : []
    compactColumn = .sidebar
    #if DEBUG
    capturePageIfAsked()
    #endif
  }
  #if DEBUG
  private func capturePageIfAsked() {
    if DebugFixtures.captureSurvival?.hasPrefix("composer") == true {
      destination = .conversation; path = [.chat]; compactColumn = .detail
      if store.selectedBotId != "ranch" { Task { await store.select("ranch") } }
      return
    }
    if let mode = DebugFixtures.captureSurvival, mode != "empty" { captureSurvivalOpen = true; return }
    if DebugFixtures.captureApplePage { captureAppleOpen = true; return }
    if DebugFixtures.captureUsagePage { usageOpen = true; return }
    if DebugFixtures.captureConnectionPage { captureConnectionOpen = true; return }
    if DebugFixtures.capturePreferencesPage || DebugFixtures.captureComputerPage || DebugFixtures.captureNotificationsPage { preferencesOpen = true; return }
    if DebugFixtures.captureGroupPage {
      if let room = store.groupCatalog?.rooms.first { open(room) } else { captureRoomWhenListed = true }
      return
    }
    guard DebugFixtures.captureDiscoveryTab != nil else { return }
    destination = .find; path = [.search]; compactColumn = .detail
  }
  #endif
  private func left(_ id: String) {
    if settingsBot?.id == id { settingsBot = nil }
    if store.routineResult?.botId == id { store.routineResult = nil }
    // Only a person looking at its conversation is taken home; Today and the other views stay.
    path.removeAll { $0 == .chat }
    if destination == .conversation { compactColumn = .sidebar }
    // Handled: losing the same assistant again later is a new change.
    store.leftBotId = nil
  }
  /// Opens a group chat the way an assistant's chat opens: over home on iPhone, in the detail column on iPad.
  private func open(_ room: GroupRoom) {
    openedRoom = room
    destination = .room
    path = [.room]; compactColumn = .detail
  }
  /// Leaves an archived room and rereads the household catalog so it disappears from home.
  private func archived(_ id: String) {
    if openedRoom?.id == id { openedRoom = nil }
    if store.openGroupRoomId == id { store.openGroupRoomId = nil }
    path.removeAll { $0 == .room }
    if destination == .room {
      destination = .conversation
      compactColumn = .sidebar
    }
    Task { await store.refreshGroups() }
  }
  private func accountChanged() {
    discovery = DiscoverySession()
    openedRoom = nil
    destination = .conversation
    path = []
    preferencesOpen = false
    usageOpen = false
    settingsBot = nil
    creatingBot = false
    store.openedFile = nil
    store.routineResult = nil
  }
  /// iPhone: one stack rooted at home. Home's links replace whatever was pushed, so a double tap
  /// cannot stack the same screen twice.
  private var compactNavigation: some View {
    NavigationStack(path: $path) {
      BotListView(destination: destination, openedRoomId: openedRoom?.id, openPreferences: { preferencesOpen = true }, openUsage: { usageOpen = true },
        edit: { settingsBot = $0 }, create: { creatingBot = true },
        openBot: { destination = .conversation; path = [.chat] },
        openToday: { path = [.today] },
        openOutputs: { path = [.outputs] },
        openLists: { path = [.lists] },
        mainAction: $mainAction,
        openRoom: { open($0) }, newGroup: { creatingGroup = true }, creatingGroup: creatingGroup,
        openDiscovery: openDiscovery)
        .navigationDestination(for: HomeRoute.self) { route in pushed(route) }
    }
  }
  @ViewBuilder private func pushed(_ route: HomeRoute) -> some View {
    switch route {
    case .today: today
    case .outputs: OutputsView().id(store.publishableScope)
    case .lists: HouseholdListsView().id(store.publishableScope)
    case .room: if let room = openedRoom { GroupConversationView(room: room, canSend: store.groupCatalog?.canSend ?? false, onArchived: { archived(room.id) }).id(room.id) }
    case .search: DiscoveryView(session: discovery).id(ObjectIdentifier(discovery))
    case .chat:
      if let bot = store.bot {
        ConversationView(bot: bot, edit: { settingsBot = bot }).id(bot.id)
      }
    }
  }
  private func openDiscovery(_ tab: String) {
    discovery.tab = tab
    destination = .find; path = [.search]; compactColumn = .detail
  }
  /// A chat opens over the screen that asked for it, so Back returns to Today or the search
  /// results. Only one chat is ever in the stack; opening another replaces it.
  private func openChat() {
    var next = path.filter { $0 != .chat }
    next.append(.chat)
    if next != path { path = next }
  }
  /// Hardware keyboard shortcuts that belong to home. An open chat takes Find and Stop itself.
  private func run(_ command: KeyboardCommand) {
    switch command.kind {
    case .pinned(let index):
      guard store.pinnedForShortcuts.indices.contains(index) else { return }
      let id = store.pinnedForShortcuts[index].id
      let selection = store.prepareSelection(id)
      Task { await store.completeSelection(selection) }
    case .find:
      let inGroup = UIDevice.current.userInterfaceIdiom == .phone ? path.last == .room : (destination == .room && openedRoom != nil)
      guard store.viewingBotId == nil, !inGroup else { return }
      store.searchFocusPending = true
      destination = .find; path = [.search]; compactColumn = .detail
    case .stop, .focusComposer, .jumpLatest, .artifacts: break
    case .quickSwitch: if store.bootstrap != nil { quickSwitcherOpen = true }
    }
  }
  /// Where the quick switcher sends the person, the same way home's links and rows do.
  private func go(_ target: QuickSwitchTarget) {
    quickSwitcherOpen = false
    switch target {
    case .bot(let id):
      let selection = store.prepareSelection(id, navigate: false)
      destination = .conversation
      path = [.chat]; compactColumn = .detail
      Task { await store.completeSelection(selection) }
    case .settings: quickSettingsRequested = true
    case .usage: quickUsageRequested = true
    case .today: destination = .today; path = [.today]; compactColumn = .detail
    case .outputs: destination = .outputs; path = [.outputs]; compactColumn = .detail
    case .lists: destination = .lists; path = [.lists]; compactColumn = .detail
    case .mainAction(let action): quickAction = action
    case .room(let id):
      if let room = store.groupCatalog?.rooms.first(where: { $0.id == id }) { open(room) }
    case .search: store.searchFocusPending = true; destination = .find; path = [.search]; compactColumn = .detail
    case .ask(let id, let text):
      // Joins the draft for review like a Siri Ask, never sent for the person.
      if let scope = store.scope { store.hold(DraftAddition(source: .ask, botId: id, text: text, scope: scope, opens: true)) }
      go(.bot(id))
    }
  }
  private func checkShares() {
    // A launch before the first unlock cannot say who is signed in, so the share sheet keeps its list.
    guard !store.awaitingUnlock else { return }
    guard let scope=store.scope,!store.sessionExpired,let bootstrap=store.bootstrap else { ShareInbox.setContext(nil);sharedCapture=nil;return }
    ShareInbox.setContext(ShareContext(scope:scope,bots:bootstrap.bots.map { ShareContext.Assistant(id:$0.id,name:$0.name) },mainBotId:store.mainAssistant?.id))
    if sharedCapture == nil { sharedCapture=ShareInbox.pending(scope:scope).first }
  }
}
/// Home's sheets, in their own modifier so the root body stays quick to type-check.
private struct RootSheets: ViewModifier {
  let store: AppStore
  @Binding var sharedCapture: SharedCapture?
  @Binding var settingsBot: Bot?
  @Binding var creatingBot: Bool
  @Binding var creatingGroup: Bool
  @Binding var preferencesOpen: Bool
  @Binding var usageOpen: Bool
  var groupCreated: (GroupRoom) -> Void
  var groupDismissed: () -> Void
  @Environment(\.zoomNamespace) private var zoomNamespace
  func body(content: Content) -> some View {
    @Bindable var store = store
    content
      .sheet(item: $sharedCapture) { capture in ShareCaptureView(capture: capture).appStore(store).coveringChat(store) }
      .sheet(item: $settingsBot) { bot in BotSettingsView(bot: bot, close: { settingsBot = nil }).appStore(store).coveringChat(store) }
      .sheet(isPresented: $creatingBot) { BotSettingsView(bot: nil, close: { creatingBot = false }).appStore(store).coveringChat(store) }
      .sheet(isPresented: $creatingGroup, onDismiss: groupDismissed) { NavigationStack { GroupCreateView(onCreated: groupCreated) }.appStore(store).coveringChat(store) }
      .sheet(isPresented: $preferencesOpen) { PreferencesView(close: { preferencesOpen = false }).appStore(store).coveringChat(store) }
      .sheet(isPresented: $usageOpen) { UsageView(close: { usageOpen = false }).appStore(store).coveringChat(store) }
      .sheet(isPresented: $store.modelAccountsRequested) {
        NavigationStack {
          ProviderAccountsView().toolbar {
            ToolbarItem(placement: .cancellationAction) { Button("Done") { store.modelAccountsRequested = false } }
          }
        }.appStore(store).coveringChat(store)
      }
      .sheet(item: $store.openedFile) { file in
        FilePreview(file: file).ignoresSafeArea().coveringChat(store)
          .zoomTransition(sourceID: file.sourceId, in: zoomNamespace)
      }
      .sheet(item: $store.routineResult) { target in
        NavigationStack { RoutineResultsView(botId: target.botId, routineId: target.routineId, resultId: target.resultId) }.appStore(store).coveringChat(store)
      }
  }
}
/// The first screen and the sign-in screen. It keeps the launch screen's centered composition, so
/// moving from one to the other does not jump: the household of avatars, one heading, one primary
/// action, and everything else quiet below it.
struct ConnectionView: View {
  @Environment(AppStore.self) private var store
  @Environment(\.colorScheme) private var scheme
  @FocusState private var addressFocused: Bool
  var body: some View {
    GeometryReader { proxy in
      ScrollView {
        VStack(spacing: 0) {
          Spacer(minLength: 24)
          hero
          Spacer(minLength: 32).frame(maxHeight: 48)
          VStack(spacing: 14) {
            if store.api == nil { connectForm } else { signInActions }
            if let error = store.error { ErrorBanner(message: error, dismiss: { store.dismissError() }) }
          }
          Spacer(minLength: 32)
          Text("Your self-hoster keeps provider keys and assistant connections on the server, not on this device.")
            .font(.footnote).foregroundStyle(Palette.muted).multilineTextAlignment(.center)
        }.padding(.horizontal, 28).padding(.vertical, 16).frame(maxWidth: 440)
          .frame(maxWidth: .infinity, minHeight: proxy.size.height)
      }.scrollDismissesKeyboard(.interactively)
    }.background(Palette.surface(scheme)).accessibilityIdentifier("connectionView")
  }
  private var hero: some View {
    VStack(spacing: 18) {
      Text("WildBots").font(.caption.weight(.semibold)).tracking(1.4).textCase(.uppercase).foregroundStyle(Palette.muted)
      AvatarTrio()
      Text(store.api == nil ? WelcomeCopy.heading : WelcomeCopy.signInHeading)
        .font(.largeTitle.bold()).multilineTextAlignment(.center).fixedSize(horizontal: false, vertical: true)
        .accessibilityAddTraits(.isHeader)
      Text(store.api == nil ? WelcomeCopy.connectDetail : WelcomeCopy.signInDetail)
        .foregroundStyle(.secondary).multilineTextAlignment(.center).fixedSize(horizontal: false, vertical: true)
    }
  }
  private var connectForm: some View {
    VStack(spacing: 14) {
      TextField("App server address", text: Bindable(store).host, prompt: Text("assistants.example.com"))
        .textContentType(.URL).keyboardType(.URL).textInputAutocapitalization(.never).autocorrectionDisabled()
        .submitLabel(.go).focused($addressFocused).onSubmit(connect)
        .padding(.horizontal, 16).frame(minHeight: 52)
        .background(Palette.raised(scheme), in: RoundedRectangle(cornerRadius: 14))
        .overlay(RoundedRectangle(cornerRadius: 14).stroke(addressFocused ? Palette.accent : Palette.line, lineWidth: 1))
        .accessibilityLabel("App server address").accessibilityIdentifier("serverAddress")
      primaryButton(store.loading ? "Checking server…" : "Continue", busy: store.loading, action: connect)
        .disabled(store.loading || hostEmpty).accessibilityIdentifier("connectServer")
    }
  }
  @ViewBuilder private var signInActions: some View {
    primaryButton(store.signingIn ? "Signing in…" : "Sign in to your household", busy: store.signingIn) {
      Task { await store.signIn() }
    }.disabled(store.signingIn).accessibilityIdentifier("householdSignIn")
    if store.authConfig == nil && store.error == nil {
      Text(WelcomeCopy.checkingSignIn).font(.footnote).foregroundStyle(.secondary).accessibilityIdentifier("checkingSignIn")
    }
    if store.authConfig?.localDevAuth == true {
      Text("This development server also offers local test accounts in the sign-in browser.")
        .fixedSize(horizontal: false, vertical: true)
        .font(.footnote).foregroundStyle(.secondary).multilineTextAlignment(.center)
    }
    // The server, and the two ways to recover from a wrong or sleeping one, in one quiet line.
    VStack(spacing: 6) {
      Label(store.host, systemImage: "server.rack").font(.footnote).foregroundStyle(.secondary)
        .lineLimit(1).truncationMode(.middle).textSelection(.enabled)
      HStack(spacing: 18) {
        Button { Task { await store.restore() } } label: {
          HStack(spacing: 6) {
            if store.restoring { ProgressView().controlSize(.mini) }
            Text(store.restoring ? "Checking…" : "Retry connection")
              .frame(minHeight: 44).contentShape(Rectangle())
          }
        }.disabled(store.restoring || store.signingIn).accessibilityIdentifier("retryConnection")
        ChangeServerButton()
      }.font(.footnote.weight(.medium)).tint(Palette.accent)
    }.padding(.top, 6)
  }
  private func primaryButton(_ title: String, busy: Bool, action: @escaping () -> Void) -> some View {
    Button(action: action) {
      HStack(spacing: 8) {
        if busy { ProgressView().tint(Palette.onAccent) }
        Text(title).fontWeight(.semibold)
      }.frame(maxWidth: .infinity, minHeight: 30)
    }.buttonStyle(.accentProminent).controlSize(.large).buttonBorderShape(.capsule).tint(Palette.accent)
  }
  private var hostEmpty: Bool { store.host.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
  private func connect() {
    guard !hostEmpty, !store.loading else { return }
    Task { await store.connect() }
  }
}
/// A short message with a dismiss button, as home and Settings show one.
struct NoticeBanner: View {
  var message: String
  var dismiss: () -> Void
  @Environment(\.colorScheme) private var scheme
  var body: some View {
    HStack(alignment: .top) {
      Text(message).font(.footnote).frame(maxWidth: .infinity, alignment: .leading)
      // A 44-point target that reaches into the banner's padding, so the banner keeps its height.
      Button(action: dismiss) { Image(systemName: "xmark").frame(width: 44, height: 44).contentShape(Rectangle()) }
        .padding(.vertical, -12).padding(.trailing, -12).accessibilityLabel("Dismiss")
    }.padding(12).background(Palette.raised(scheme), in: RoundedRectangle(cornerRadius: 12))
  }
}
struct ErrorBanner: View {
  var message: String
  var dismiss: (() -> Void)? = nil
  /// False where the screen says its own errors, as the chat does.
  var announces = true
  @Environment(AppStore.self) private var store: AppStore?
  /// Kept while the banner stays, so a row scrolled back into view says nothing again.
  @State private var said: String?
  private func announce() {
    guard announces, said != message else { return }
    said = message
    if let store { store.announce(message) } else { AccessibilityNotification.Announcement(message).post() }
  }
  var body: some View {
    HStack(alignment: .top, spacing: 10) {
      Image(systemName: "exclamationmark.circle")
      Text(message).font(.footnote).frame(maxWidth: .infinity, alignment: .leading).textSelection(
        .enabled)
      if let dismiss {
        Button(action: dismiss) { Image(systemName: "xmark").frame(width: 44, height: 44).contentShape(Rectangle()) }
          .accessibilityLabel("Dismiss error")
      }
    }.foregroundStyle(Palette.danger).padding(12).background(
      Palette.danger.opacity(0.07), in: RoundedRectangle(cornerRadius: 10)
    ).accessibilityElement(children: .contain)
      .onAppear(perform: announce).onChange(of: message) { _, _ in announce() }
  }
}
/// A small household of assistants, so the first screen shows who is waiting. Distinct names give
/// each its own idle gesture timing.
struct AvatarTrio: View {
  var body: some View {
    HStack(alignment: .bottom, spacing: 6) {
      AvatarView(
        avatar: AvatarConfig(shape: .blob, color: "#1084FE", eyes: .oval), size: 64, name: "Welcome 1"
      ).rotationEffect(.degrees(-6))
      AvatarView(
        avatar: AvatarConfig(shape: .bear, color: "#FF9800", eyes: .round),
        size: 84, name: "Welcome 2")
      AvatarView(
        avatar: AvatarConfig(shape: .triangle, color: "#FF309B", eyes: .oval), size: 64, name: "Welcome 3"
      ).rotationEffect(.degrees(5))
    }.accessibilityHidden(true)
  }
}
struct BotListView: View {
  @Environment(AppStore.self) private var store
  @Environment(\.colorScheme) private var scheme
  @Environment(\.horizontalSizeClass) private var sizeClass
  @Environment(\.dynamicTypeSize) private var typeSize
  @Environment(\.openWindow) private var openWindow
  @ScaledMetric(relativeTo: .subheadline) private var pinColumn: CGFloat = 100
  var destination: HomeDestination
  /// The group chat open now, which its row shows as selected beside home.
  var openedRoomId: String? = nil
  var openPreferences: () -> Void
  var openUsage: () -> Void
  var edit: (Bot) -> Void
  var create: () -> Void
  var openBot: () -> Void
  var openToday: () -> Void
  var openOutputs: () -> Void
  var openLists: () -> Void
  @Binding var mainAction: MainAction?
  var openRoom: (GroupRoom) -> Void
  var newGroup: () -> Void
  /// True while the new-group sheet is up, so a request it leaves saved shows here once it closes.
  var creatingGroup = false
  var openDiscovery: (String) -> Void
  @State private var checkingConnection = false
  /// The assistant a new home section is being named for.
  @State private var sectionFor: Bot?
  /// A saved group creation whose outcome is unknown, offered as "Finish creating group".
  @State private var pendingGroup: GroupCreate?
  /// Undo for the last pin or section move made from a row here.
  @State private var undo = UndoQueue()
  /// Everyone on home despite the Focus, until the Focus changes.
  @State private var ignoringFocus = false
  @State private var signOutConfirm = false
  @State private var choosingMain = false
  /// Why each stopped assistant stopped.
  @State private var reasons = HomeReasons()
  private var pinnedMinimum: CGFloat { sizeClass == .compact ? pinColumn : pinColumn * 0.76 }
  /// The household's loss as home shows it, once it has waited out its grace period. Home never
  /// shows one chat's failed reads.
  private var lost: Bool { store.appOutage.shown }
  private var offlineShown: Bool { store.deviceOffline && lost }
  private var selectionVisible: Bool { sizeClass != .compact }
  private var homeBackground: Color { sizeClass == .compact ? Palette.surface(scheme) : Palette.rail(scheme) }
  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 20) {
        if let notice = store.notice {
          NoticeBanner(message: notice) { store.notice = nil }.accessibilityIdentifier("homeNotice")
        }
        NotificationOnboardingCard()
        if store.sessionExpired {
          VStack(alignment: .leading, spacing: 8) {
            Text("Sign in again to continue").font(.footnote).foregroundStyle(.secondary)
            Button("Sign in again") { Task { await store.signIn() } }
          }
        }
        if let bootstrap = store.bootstrap {
          WrapLayout(spacing: 10, lineSpacing: 8) { householdLinks }
          let focused = store.focus.shown(bootstrap.bots)
          let filtering = focused.count < bootstrap.bots.count
          let bots = filtering && !ignoringFocus ? focused : bootstrap.bots
          if filtering { focusBanner(showing: focused.count, of: bootstrap.bots.count) }
          // The main assistant leads the pinned grid; without one across the full roster, home suggests choosing.
          let rows = bootstrap.homeRows(in: bots)
          let visibleMain = bootstrap.preferences.mainAssistant(bots)
          let hasMain = bootstrap.preferences.mainAssistant(bootstrap.bots) != nil
          if !hasMain && bootstrap.preferences.mainSuggestionDismissed != true && !bootstrap.bots.isEmpty {
            MainSuggestionCard { choosingMain = true }
          }
          let pinned = bootstrap.preferences.pinnedAssistants(rows.roster)
          if !pinned.isEmpty {
            LazyVGrid(columns: [GridItem(.adaptive(minimum: pinnedMinimum), spacing: 8, alignment: .top)], alignment: .center, spacing: 12) {
              ForEach(pinned) { bot in pinnedTile(bot, isMain: bot.id == visibleMain?.id) }
            }.frame(maxWidth: CGFloat(min(pinned.count, sizeClass == .compact ? 3 : 2)) * (pinnedMinimum + 12))
              .frame(maxWidth: .infinity)
              .accessibilityElement(children: .contain).accessibilityLabel("Pinned assistants")
          }
          if let main = visibleMain, MainAssistant.eligible(main, userId: bootstrap.user.id), store.scope != nil {
            MainAssistantActions(action: $mainAction)
            if !rows.topics.isEmpty {
              VStack(alignment: .leading, spacing: 4) {
                sectionTitle("Channels")
                LazyVStack(spacing: 2) {
                  ForEach(rows.topics) { topic in
                    if let bot = bots.first(where: { $0.id == topic.botId }) {
                      topicRow(topic, bot: bot)
                    }
                  }
                }
              }
            }
          }
          let assistantGroups = bootstrap.preferences.assistantGroups(rows.roster)
          let rooms = GroupRows.ordered(store.groupCatalog?.rooms ?? [])
          let hasChats = !rooms.isEmpty || pendingGroup != nil
          ForEach(assistantGroups) { group in
            // Group chats join the assistants outside any section, so that list is named for both.
            let joined = group.id == "remaining" && hasChats
            VStack(alignment: .leading, spacing: 4) {
              if !group.title.isEmpty { sectionTitle(joined ? "More chats" : group.title) }
              LazyVStack(spacing: 2) {
                if joined { pendingRow }
                ForEach(group.bots) { bot in row(bot) }
                if joined { ForEach(rooms) { room in roomRow(room) } }
              }
            }
          }
          if hasChats && assistantGroups.last?.id != "remaining" {
            VStack(alignment: .leading, spacing: 4) {
              if !assistantGroups.isEmpty { sectionTitle("More chats") }
              LazyVStack(spacing: 2) { pendingRow; ForEach(rooms) { room in roomRow(room) } }
            }
          }
          if bootstrap.bots.isEmpty { emptyHome }
        }
      }.padding(16)
    }
    // Saving the offline library waits while home is dragged or decelerating.
    .modifier(OfflineWritesWaitForScroll())
    .background(homeBackground).accessibilityIdentifier("assistantHome")
      .sheet(isPresented: $choosingMain) { MainAssistantPicker().id(store.scope).appStore(store) }
      .navigationTitle("Your assistants").navigationBarTitleDisplayMode(.inline).homeTitleHidden()
      .legacyToolbarBackground(homeBackground)
      .bareToolbarItem(.topBarLeading) { accountButton }
      .toolbar {
        if lost {
          ToolbarItem(placement: .topBarLeading) { syncPill }
        }
        ToolbarItemGroup(placement: .topBarTrailing) {
          Button { openDiscovery("search") } label: { Image(systemName: "magnifyingglass") }
            .accessibilityLabel("Search & saved").accessibilityIdentifier("openDiscovery")
          if canMakeGroup || showsMainActions {
            Menu {
              Button { createOrExplain() } label: { Label("New assistant", systemImage: "plus") }.accessibilityIdentifier("newAssistant")
              if showsMainActions {
                Button { mainAction = .channel } label: { Label("New topic channel", systemImage: "number") }
              }
              if canMakeGroup {
                Button { newGroup() } label: { Label("New group chat", systemImage: "bubble.left.and.bubble.right") }
                  .disabled(groupHint != nil).accessibilityIdentifier("newGroup")
                if let groupHint { Text(groupHint) }
              }
            } label: { Image(systemName: "plus") }.accessibilityLabel("New").accessibilityIdentifier("newMenu")
          } else {
            Button(action: createOrExplain) { Image(systemName: "plus") }.accessibilityLabel("New assistant")
              .opacity(store.assistantSetupBlock == nil ? 1 : 0.4).accessibilityHint(store.assistantSetupBlock ?? "")
              .accessibilityIdentifier("newAssistant")
          }
        }
      }.refreshable { await store.refreshBootstrap(); await store.refreshGroups() }
      // Rooms come with the catalog, read on appearing, on returning to the foreground and on each `groups`
      // notice from the household stream; a slow poll covers a notice lost to a stream that failed unnoticed.
      // Split-view reparenting can cancel a view task during a phone push, so the first read does not depend on one.
      .onAppear {
        pendingGroup = GroupCreation.pending(scope: store.scope); Task { await store.refreshGroups() }; store.prefetchLikelyChats()
        // The profile menu's Usage line reads from this, so it is ready, and no older than a minute, before the menu opens.
        Task { await store.refreshAccountUsageIfStale() }
        // Warm UIKit's TextKit2 / UITextView stack once while idle on Home so the first bot tap
        // doesn't stall waiting for cold UITextView initialization.
        if AppStore.shouldHydrateBootSnapshotOnInit {
          Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(250))
            ComposerTextView.prewarmTextSystemIfNeeded()
          }
        }
      }
      // A reply that makes a chat unread is the likeliest next tap, so it is read ahead too.
      .onChange(of: store.likelyChatIds) { _, _ in store.prefetchLikelyChats() }
      .onChange(of: store.scope) { _, scope in pendingGroup = GroupCreation.pending(scope: scope); Task { await store.refreshGroups() } }
      .onChange(of: creatingGroup) { _, _ in pendingGroup = GroupCreation.pending(scope: store.scope) }
      .pollWhileActive(id: "\(store.scope ?? "")|\(store.groupsPollInterval)", every: store.groupsPollInterval) { await store.refreshGroups() }
      // The profile menu's Usage line: a menu's items need not appear again on each opening, so home keeps it fresh.
      .pollWhileActive(id: "usage|\(store.scope ?? "")", every: .seconds(60)) { await store.refreshAccountUsageIfStale() }
      .newSectionAlert(for: $sectionFor)
      .signOutConfirmation(isPresented: $signOutConfirm, store: store)
      .undoToast($undo) { change in Task { await store.undo(change) } }
      .onChange(of: store.focus) { _, _ in ignoringFocus = false }
      .task(id: wantedReasons) {
        for wanted in wantedReasons where reasons.needsRead(wanted) {
          let page = await store.homeReasonPage(wanted.botId)
          if Task.isCancelled { return }
          if let page { reasons.record(page, for: wanted) }
        }
      }
      .onChange(of: store.scope) { _, _ in reasons = HomeReasons() }
  }
  /// The stopped assistants whose chat is not on screen; that one is already loaded.
  private var wantedReasons: [HomeReasons.Wanted] {
    (store.bootstrap?.bots ?? []).compactMap { bot in
      bot.id == store.followedBotId ? nil : HomeReasons.wanted(bot, state: state(bot))
    }
  }
  private func reason(_ bot: Bot, state activity: ActivityState) -> HomeReason? {
    guard HomeReason.stopped(activity) else { return nil }
    if bot.id == store.followedBotId {
      return store.conversation.flatMap { $0.botId == bot.id ? HomeReason($0) : nil }
    }
    return reasons.reason(HomeReasons.wanted(bot, state: activity))
  }
  /// Says home is narrowed by the Focus, and lets everyone back for now.
  private func focusBanner(showing count: Int, of total: Int) -> some View {
    HStack(spacing: 10) {
      Image(systemName: "moon.fill").foregroundStyle(Palette.accent).accessibilityHidden(true)
      Text(ignoringFocus ? "Showing everyone during this Focus" : "This Focus shows \(count) of \(total) assistants")
        .font(.footnote).frame(maxWidth: .infinity, alignment: .leading)
      Button { ignoringFocus.toggle() } label: {
        Text(ignoringFocus ? "Focus only" : "Show all").frame(minHeight: 44).contentShape(Rectangle())
      }.font(.footnote.weight(.semibold)).accessibilityIdentifier("focusShowAll")
    }.padding(.horizontal, 12).padding(.vertical, 2).background(Palette.raised(scheme), in: RoundedRectangle(cornerRadius: 12))
      .accessibilityElement(children: .contain).accessibilityIdentifier("focusBanner")
  }
  /// The person's own avatar is the button, with the connection dot on it; no capsule around it. It opens the
  /// profile menu: who is signed in, Usage, Settings and Sign out.
  private var accountButton: some View {
    Menu {
      let user = store.bootstrap?.user
      Section {
        Button {} label: { Text(user?.name ?? ""); Text(user?.email ?? "") }.disabled(true)
      }
      Section {
        Button(action: openUsage) {
          Label("Usage", systemImage: "gauge.with.dots.needle.50percent")
          Text(store.accountUsage.flatMap { AccountUsage.summary($0.accounts) } ?? "Plans, limits and credits")
        }
        Button(action: openPreferences) { Label("Settings", systemImage: "gearshape") }
      }
      Section {
        Button(role: .destructive) { signOutConfirm = true } label: { Label("Sign out", systemImage: "rectangle.portrait.and.arrow.right") }
      }
    } label: {
      AccountAvatar(member: store.bootstrap?.user, size: 40)
        .overlay(alignment: .bottomTrailing) {
          Circle().fill(HomeConnectionStatus.of(lost: lost, offline: offlineShown).color)
            .frame(width: 10, height: 10).overlay(Circle().stroke(homeBackground, lineWidth: 2))
        }.contentShape(Circle())
    }.buttonStyle(.plain).accessibilityLabel("Account menu").accessibilityIdentifier("openSettings")
  }
  /// Home while there are no assistants: the setup panel while the connection is lost, else the web's empty list.
  @ViewBuilder private var emptyHome: some View {
    if lost {
      ConnectionPanel(connection: store.bootstrap?.connection, offline: store.deviceOffline,
        appUnavailable: store.appUnavailable, busy: checkingConnection) {
          checkingConnection = true
          Task { await store.reconnect(); checkingConnection = false }
        }
    } else {
      VStack(spacing: 12) {
        Text("No assistants yet").font(.title3.bold())
        Text("Create one to help your household plan, remember and get things done.").foregroundStyle(.secondary).multilineTextAlignment(.center)
        Button("Create an assistant", action: createOrExplain).buttonStyle(.accentProminent)
          .opacity(store.assistantSetupBlock == nil ? 1 : 0.4).accessibilityHint(store.assistantSetupBlock ?? "")
          .accessibilityIdentifier("createAssistant")
        if let reason = store.assistantSetupBlock { Text(reason).font(.footnote).foregroundStyle(.secondary).multilineTextAlignment(.center) }
      }.frame(maxWidth: .infinity)
    }
  }
  /// A disabled button gives no reason on a touch screen, so a blocked tap says why.
  private func createOrExplain() {
    if let reason = store.assistantSetupBlock { store.notice = reason } else { create() }
  }
  /// Web's header status while the connection is down: a spinner while retrying, still when the device is offline.
  private var syncPill: some View {
    Button { Task { await store.reconnect() } } label: {
      HStack(spacing: 7) {
        SyncSpinner(spinning: !offlineShown)
        Text(offlineShown ? "Offline" : "Reconnecting").font(.subheadline).foregroundStyle(Palette.muted)
      }.fixedSize()
    }.buttonStyle(.plain).accessibilityIdentifier("homeSync")
      .accessibilityHint("Loaded conversations and drafts are kept. Tap to reconnect now.")
  }
  @ViewBuilder private var householdLinks: some View {
    Button(action: openToday) { Label("Today", systemImage: "calendar") }.buttonStyle(HomeLinkStyle(selected: destination == .today)).accessibilityIdentifier("openToday")
    Button(action: openOutputs) { Label("Outputs", systemImage: "doc.text") }.buttonStyle(HomeLinkStyle(selected: destination == .outputs)).accessibilityIdentifier("openOutputs")
    Button(action: openLists) { Label("Lists", systemImage: "checklist") }.buttonStyle(HomeLinkStyle(selected: destination == .lists)).accessibilityIdentifier("openLists")
    Button { openDiscovery("automations") } label: { Label("Automations", systemImage: "calendar.badge.clock") }
      .buttonStyle(HomeLinkStyle(selected: false)).accessibilityIdentifier("openAutomations")
  }
  private var showsMainActions: Bool {
    guard let boot = store.bootstrap, let main = store.mainAssistant, store.scope != nil,
      MainAssistant.eligible(main, userId: boot.user.id) else { return false }
    return ignoringFocus || store.focus.shown(boot.bots).contains { $0.id == main.id }
  }
  private func topicRow(_ topic: TopicChannel, bot: Bot) -> some View {
    let unread = store.unread(bot)
    let activity = state(bot)
    let why = reason(bot, state: activity)
    let selected = selectionVisible && destination == .conversation && bot.id == store.selectedBotId
    return Button { open(bot) } label: {
      HStack(spacing: 8) {
        Image(systemName: "number").foregroundStyle(Palette.accent).accessibilityHidden(true)
        if unread { UnreadDot() }
        VStack(alignment: .leading, spacing: 3) {
          Text(topic.topic.isEmpty ? bot.name : topic.topic).font(.subheadline.weight(unread ? .bold : .medium))
          if activity.captioned { ActivityLabel(state: activity, reason: why) }
        }.frame(maxWidth: .infinity, alignment: .leading)
        if !typeSize.isAccessibilitySize, let at = bot.lastMessage?.at, let date = ServerDate.parse(at) {
          AssistantListDate(date: date)
        }
      }.padding(.horizontal, 10).frame(minHeight: 44).contentShape(Rectangle())
    }.buttonStyle(.homeRow).accessibilityLabel("Topic channel, \(topic.topic)")
      .accessibilityValue([unread ? "Unread" : nil, activity.captioned ? ActivityLabel.text(activity, why) : nil].compactMap { $0 }.joined(separator: ". "))
      .background(selected ? Palette.accentSoft : Color.clear, in: RoundedRectangle(cornerRadius: 12))
      .accessibilityAddTraits(selected ? .isSelected : []).accessibilityIdentifier("channel.\(bot.id)")
  }
  private func sectionTitle(_ title: String) -> some View {
    Text(title).font(.caption.weight(.semibold)).tracking(1.1).textCase(.uppercase)
      .foregroundStyle(Palette.muted).padding(.horizontal, 10).padding(.bottom, 8).accessibilityAddTraits(.isHeader)
  }
  private var canMakeGroup: Bool { GroupRows.canCreate(store.groupCatalog, bots: store.bootstrap?.bots ?? [], pending: pendingGroup != nil) }
  private var groupHint: String? { pendingGroup != nil ? nil : GroupRows.creationHint(store.groupCatalog, connected: store.householdReachable) }
  @ViewBuilder private var pendingRow: some View {
    if let pendingGroup { PendingGroupRow(request: pendingGroup, action: newGroup) }
  }
  private func roomRow(_ room: GroupRoom) -> some View {
    GroupRoomRow(room: room, selected: selectionVisible && destination == .room && store.groupCatalog != nil && openedRoomId == room.id, ring: homeBackground) { openRoom(room) }
  }
  private func state(_ bot: Bot) -> ActivityState {
    // The open conversation is read only while on screen; otherwise the roster's state is the current one.
    // The open chat's own loss stays in that chat, so its row shows what the server last said.
    lost ? .disconnected : bot.id == store.followedBotId ? store.listedActivity : bot.activity
  }
  private func open(_ bot: Bot) {
    // Select synchronously before pushing so Frame 0 of the horizontal push already shows this
    // assistant's cached conversation and draft, with no wrong-bot flash or mid-transition rebuild.
    let selection = store.prepareSelection(bot.id, navigate: false)
    openBot()
    Task { await store.completeSelection(selection) }
  }
  private func pinnedTile(_ bot: Bot, isMain: Bool = false) -> some View {
    let activity = state(bot)
    let why = reason(bot, state: activity)
    let unread = store.unread(bot)
    let selected = selectionVisible && destination == .conversation && bot.id == store.selectedBotId
    return Button { open(bot) } label: {
      VStack(spacing: 8) {
        AvatarView(avatar: bot.avatar ?? AvatarConfig(), state: activity == .done || activity == .blocked ? .idle : activity,
          size: sizeClass == .compact ? 92 : 60, name: bot.name, botId: bot.id)
          .accessibilityHidden(true)
        VStack(spacing: 4) {
          HStack(alignment: .firstTextBaseline, spacing: 5) {
            if unread { UnreadDot() }
            let label = Text(bot.name).font(.subheadline.weight(unread ? .bold : .semibold)).foregroundStyle(.primary)
              .multilineTextAlignment(.center)
            if typeSize.isAccessibilitySize { label } else { label.lineLimit(2, reservesSpace: !isMain) }
          }
          if isMain {
            Text("MAIN").font(.caption2.weight(.bold)).tracking(0.4)
              .foregroundStyle(selected ? Palette.onAccent : Palette.accent)
              .padding(.horizontal, 6).padding(.vertical, 2)
              .background(selected ? Palette.accent : Palette.accentSoft, in: Capsule())
              .fixedSize(horizontal: true, vertical: false)
              .accessibilityHidden(true)
          }
          if activity.captioned { ActivityLabel(state: why?.needs == true ? .blocked : activity) }
          if let why {
            Text(why.text).font(.caption).foregroundStyle(.secondary).multilineTextAlignment(.center)
              .lineLimit(typeSize.isAccessibilitySize ? nil : 2)
          }
        }
      }.frame(maxWidth: .infinity).padding(.vertical, 10).padding(.horizontal, 4)
        .contentShape(RoundedRectangle(cornerRadius: 16))
    }.buttonStyle(.homeRow)
      .accessibilityLabel(isMain ? "\(bot.name), main assistant" : bot.name)
      .accessibilityValue([unread ? "Unread" : nil, activity.captioned ? ActivityLabel.text(activity, why) : nil].compactMap { $0 }.joined(separator: ". "))
      .background(selected ? Palette.accentSoft : Color.clear, in: RoundedRectangle(cornerRadius: 16))
      .accessibilityAddTraits(selected ? .isSelected : [])
      .accessibilityIdentifier("bot.\(bot.id)")
      .contextMenu { botMenu(bot) }
  }
  private func row(_ bot: Bot) -> some View {
    let activity = state(bot)
    let why = reason(bot, state: activity)
    let unread = store.unread(bot)
    return Button { open(bot) } label: {
      HStack(spacing: 12) {
        AvatarView(avatar: bot.avatar ?? AvatarConfig(), state: activity == .done || activity == .blocked ? .idle : activity,
          size: 52, name: bot.name, forceReducedMotion: true).accessibilityHidden(true)
        VStack(alignment: .leading, spacing: 5) {
          if typeSize.isAccessibilitySize {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
              if unread { UnreadDot() }
              Text(bot.name).font(.body.weight(unread ? .bold : .semibold)).foregroundStyle(.primary)
            }
            if let at = bot.lastMessage?.at, let date = ServerDate.parse(at) { AssistantListDate(date: date) }
          } else {
            HStack(alignment: .firstTextBaseline) {
              HStack(spacing: 6) {
                if unread { UnreadDot() }
                Text(bot.name).font(.body.weight(unread ? .bold : .semibold)).foregroundStyle(.primary).lineLimit(2)
              }
              Spacer(minLength: 8)
              if let at = bot.lastMessage?.at, let date = ServerDate.parse(at) { AssistantListDate(date: date) }
            }
          }
          if activity.captioned { ActivityLabel(state: activity, reason: why) }
          else {
            Text(bot.lastMessage?.text.isEmpty == false ? bot.lastMessage!.text : bot.shared ? "Shared assistant" : "Personal assistant")
              .font(unread ? .subheadline.weight(.medium) : .subheadline)
              .foregroundStyle(unread ? AnyShapeStyle(.primary) : AnyShapeStyle(.secondary)).lineLimit(typeSize.isAccessibilitySize ? nil : 2)
          }
        }.frame(maxWidth: .infinity, alignment: .leading)
      }.padding(.horizontal, 10).padding(.vertical, 12).contentShape(Rectangle())
    }.buttonStyle(.homeRow).accessibilityValue(unread ? "Unread" : "")
      .background(selectionVisible && destination == .conversation && bot.id == store.selectedBotId ? Palette.accentSoft : Color.clear, in: RoundedRectangle(cornerRadius: 16))
      .accessibilityAddTraits(selectionVisible && destination == .conversation && bot.id == store.selectedBotId ? .isSelected : [])
      .accessibilityIdentifier("bot.\(bot.id)")
      .contextMenu { botMenu(bot) }
      .swipeAction(isPinned(bot) ? "Unpin" : "Pin", symbol: isPinned(bot) ? "pin.slash" : "pin", enabled: canPin) { togglePin(bot) }
  }
  private func isMain(_ bot: Bot) -> Bool { store.bootstrap?.preferences.mainBotId == bot.id }
  private func isPinned(_ bot: Bot) -> Bool { store.homePreferences?.favorites.contains(bot.id) == true }
  private func togglePin(_ bot: Bot) {
    let pinned = !isPinned(bot)
    Task { await store.togglePin(bot.id) }
    undo.show(.pin(bot, pinned: pinned))
  }
  private var canPin: Bool { store.householdConnected }
  @ViewBuilder private func botMenu(_ bot: Bot) -> some View {
    if !isMain(bot) {
      Button(isPinned(bot) ? "Unpin" : "Pin to top", systemImage: "pin") { togglePin(bot) }.disabled(!canPin)
    }
    if UIDevice.current.userInterfaceIdiom == .pad {
      Button("Open in new window", systemImage: "macwindow.badge.plus") {
        openWindow(id: WindowID.conversation, value: bot.id)
      }
    }
    if !isMain(bot) {
      Menu("Move to section", systemImage: "rectangle.stack") {
        HomeSectionPicker(botId: bot.id, newSection: { sectionFor = bot }) { from, to in
          undo.show(.move(bot, from: from, to: store.homeSectionName(to)))
        }
      }.disabled(!canPin)
    }
    Button("Assistant settings", systemImage: "gearshape") { edit(bot) }
  }
}
/// A chat with a reply this person has not read yet. VoiceOver hears "Unread" from its row instead.
private struct UnreadDot: View {
  @ScaledMetric(relativeTo: .body) private var diameter: CGFloat = 8
  var body: some View {
    Circle().fill(Palette.accent).frame(width: min(diameter, 12), height: min(diameter, 12)).accessibilityHidden(true)
  }
}
private struct HomeLinkStyle: ButtonStyle {
  var selected: Bool
  func makeBody(configuration: Configuration) -> some View {
    configuration.label.font(.subheadline).padding(.horizontal, 14).frame(minHeight: 44)
      .foregroundStyle(selected ? Palette.accent : Palette.muted)
      .background(selected || configuration.isPressed ? Palette.accentSoft : Color.clear, in: Capsule())
      .overlay(Capsule().stroke(Palette.line, lineWidth: 1))
  }
}
/// Web's `spinner` icon: an open arc that turns while the app retries.
private struct SyncSpinner: View {
  var spinning: Bool
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.scenePhase) private var scenePhase
  @Environment(\.motionPaused) private var motionPaused
  @State private var turn = false
  var body: some View {
    Circle().trim(from: 0, to: 0.75).stroke(Palette.muted, style: StrokeStyle(lineWidth: 1.8, lineCap: .round))
      .frame(width: 16, height: 16).rotationEffect(.degrees(turn ? 360 : 0))
      .repeatingMotion(spinning && !reduceMotion && scenePhase == .active && !motionPaused, value: $turn,
        animation: .linear(duration: 0.9).repeatForever(autoreverses: false))
      .accessibilityHidden(true)
  }
}
extension View {
  /// Runs one repeating animation that Core Animation drives while `active`, and stops it the moment `active` turns off:
  /// on Reduce Motion, in the background, or when the state no longer moves. Starting from `initial`, so a view that
  /// appears already active moves, and one that becomes active later starts then.
  func repeatingMotion(_ active: Bool, value: Binding<Bool>, animation: Animation) -> some View {
    onChange(of: active, initial: true) { _, on in
      if on {
        withAnimation(animation) { value.wrappedValue = true }
      } else {
        var still = Transaction(animation: nil)
        still.disablesAnimations = true
        withTransaction(still) { value.wrappedValue = false }
      }
    }
  }
}
@MainActor @Observable final class NetworkReachability {
  /// One monitor for every screen that shows the connection.
  static let shared = NetworkReachability()
  private(set) var offline = false
  @ObservationIgnored private let monitor = NWPathMonitor()
  init() {
    #if DEBUG
      // The fixture's lost network: the path follows the cue instead of the simulator's own.
      if ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_LOSE_CONNECTION"] == UIConnectionLoss.offline.rawValue {
        Task { [weak self] in
          while !Task.isCancelled {
            let lost = UIConnectionLoss.now == .offline
            if self?.offline != lost { self?.offline = lost }
            try? await Task.sleep(for: .milliseconds(250))
          }
        }
        return
      }
    #endif
    monitor.pathUpdateHandler = { [weak self] path in Task { @MainActor in self?.offline = path.status != .satisfied } }
    monitor.start(queue: DispatchQueue(label: "dev.agentinterface.reachability"))
  }
  deinit { monitor.cancel() }
}
/// Lays children left to right and wraps to a new line when the row is full, like a flex-wrap container.
struct WrapLayout: Layout {
  var spacing: CGFloat = 8
  var lineSpacing: CGFloat = 8
  private func arrange(_ width: CGFloat, _ subviews: Subviews) -> (frames: [CGRect], size: CGSize) {
    var frames: [CGRect] = []
    var x: CGFloat = 0, y: CGFloat = 0, lineHeight: CGFloat = 0, widest: CGFloat = 0
    for subview in subviews {
      let size = subview.sizeThatFits(ProposedViewSize(width: width.isFinite ? width : nil, height: nil))
      if x > 0 && x + size.width > width { x = 0; y += lineHeight + lineSpacing; lineHeight = 0 }
      frames.append(CGRect(origin: CGPoint(x: x, y: y), size: size))
      x += size.width + spacing; lineHeight = max(lineHeight, size.height); widest = max(widest, x - spacing)
    }
    return (frames, CGSize(width: widest, height: y + lineHeight))
  }
  func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
    arrange(proposal.width ?? .infinity, subviews).size
  }
  func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
    for (subview, frame) in zip(subviews, arrange(bounds.width, subviews).frames) {
      subview.place(at: CGPoint(x: bounds.minX + frame.minX, y: bounds.minY + frame.minY), proposal: ProposedViewSize(frame.size))
    }
  }
}
extension View {
  /// Home has no title in the web app; the string stays as the name of the back button on pushed screens.
  @ViewBuilder func homeTitleHidden() -> some View {
    if #available(iOS 26, *) { toolbar(removing: .title) } else { self }
  }
  /// A toolbar item that draws its own custom silhouette (circular account avatar or centered
  /// assistant avatar+name header) so iOS 26's Liquid Glass bar does not double-wrap it in an
  /// extra shared capsule, while standard action buttons remain inside `ToolbarItemGroup` and
  /// receive native Liquid Glass automatically. The availability check sits here rather than
  /// inside a toolbar builder because toolbar availability branches require iOS 17.5+.
  @ViewBuilder func bareToolbarItem<Content: View>(_ placement: ToolbarItemPlacement, @ViewBuilder _ content: () -> Content) -> some View {
    let item = content()
    if #available(iOS 26, *) {
      toolbar {
        ToolbarItem(placement: placement) {
          item
        }.sharedBackgroundVisibility(.hidden)
      }
    } else {
      toolbar { ToolbarItem(placement: placement) { item } }
    }
  }
  /// The home bar's own fill before iOS 26. Liquid Glass bars blur what scrolls under their edge, which a fill would hide.
  @ViewBuilder func legacyToolbarBackground(_ color: Color) -> some View {
    if #available(iOS 26, *) { self } else { toolbarBackground(color, for: .navigationBar) }
  }
  /// The web's two-line view header: title over a one-line subtitle, with the title kept for navigation and accessibility.
  /// Capped at the largest standard text size, since a bar has a fixed height; the title stays whole in the back button
  /// and for VoiceOver, and the Large Content Viewer shows it at any size.
  func viewHeader(_ title: String, _ subtitle: String) -> some View {
    navigationTitle(title).navigationBarTitleDisplayMode(.inline).toolbar {
      ToolbarItem(placement: .principal) {
        VStack(spacing: 1) {
          Text(title).font(.headline).lineLimit(1)
          Text(subtitle).font(.caption2).foregroundStyle(Palette.muted).lineLimit(1).minimumScaleFactor(0.8)
        }.dynamicTypeSize(...DynamicTypeSize.xLarge)
          .accessibilityElement(children: .ignore).accessibilityLabel(title + ". " + subtitle)
          .accessibilityShowsLargeContentViewer { Text(title) }
      }
    }
  }
}
struct AccountAvatar: View {
  var member: Member?
  var size: CGFloat = 44
  var body: some View {
    let initials = (member?.name ?? "").split(separator: " ").prefix(2).compactMap(\.first).map(String.init).joined().uppercased()
    ZStack {
      Circle().fill(Palette.accentSoft)
      Text(initials).font(.system(size: size * 0.34, weight: .semibold)).foregroundStyle(Palette.accent)
      if let picture = member?.picture, let url = URL(string: picture), url.scheme == "https" {
        AsyncImage(url: url) { image in image.resizable().scaledToFill() } placeholder: { Color.clear }
      }
    }.frame(width: size, height: size).clipShape(Circle()).accessibilityHidden(true)
  }
}
struct AssistantListDate: View {
  var date: Date
  private let clock = MinuteClock.shared
  var body: some View {
    Text(When.listDate(date, now: clock.now)).font(.caption).foregroundStyle(.secondary).fixedSize()
  }
}

/// An assistant's current activity in words, with a dot in the state's color.
struct ActivityLabel: View {
  var state: ActivityState
  var reason: HomeReason? = nil
  /// The state in words, then why the assistant stopped. Something waiting on the person reads as
  /// "Needs your help" whatever the roster calls it.
  static func text(_ state: ActivityState, _ reason: HomeReason?) -> String {
    guard let reason else { return state.label }
    return "\((reason.needs ? .blocked : state).label): \(reason.text)"
  }
  private var shown: ActivityState { reason?.needs == true ? .blocked : state }
  @Environment(\.dynamicTypeSize) private var typeSize
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.scenePhase) private var scenePhase
  @Environment(\.motionPaused) private var motionPaused
  @State private var dim = false
  private var color: Color {
    switch shown {
    case .blocked: Palette.attention
    case .failed: Palette.danger
    case .waiting, .interrupted, .disconnected, .unknown: Palette.muted
    default: Palette.accent
    }
  }
  var body: some View {
    let breathes = !reduceMotion && scenePhase == .active && !motionPaused && (state == .thinking || state == .working)
    HStack(spacing: 6) {
      // One repeating animation that Core Animation drives, not a timeline redrawn 20 times a second.
      Circle().fill(color).frame(width: 6, height: 6).opacity(dim ? 0.35 : 1)
        .repeatingMotion(breathes, value: $dim, animation: .easeInOut(duration: 0.9).repeatForever(autoreverses: true))
      Text(Self.text(state, reason)).fontWeight(.medium).lineLimit(typeSize.isAccessibilitySize ? nil : 2)
        .multilineTextAlignment(.leading)
    }.font(.caption).foregroundStyle(color)
  }
}

extension View {
  /// Lists sit on the app's surface color, like the assistant list.
  func householdListBackground() -> some View { modifier(HouseholdListBackground()) }
}
private struct HouseholdListBackground: ViewModifier {
  @Environment(\.colorScheme) private var scheme
  func body(content: Content) -> some View {
    content.scrollContentBackground(.hidden).background(Palette.surface(scheme))
  }
}
