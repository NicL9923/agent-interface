import CoreSpotlight
import SwiftUI
import UserNotifications

@main struct AgentInterfaceApp: App {
  @UIApplicationDelegateAdaptor(AppDelegate.self) private var delegate
  @State private var store = AppStore()
  @Environment(\.scenePhase) private var scenePhase
  @Namespace private var zoomNamespace
  var body: some Scene {
    WindowGroup {
      RootView().appStore(store)
        .environment(\.zoomNamespace, zoomNamespace)
        .background(DeviceInputWatcher().allowsHitTesting(false))
        .fontDesign(.rounded).tint(Palette.accent)
        .preferredColorScheme(
          store.bootstrap?.preferences.theme == "dark"
            ? .dark : store.bootstrap?.preferences.theme == "light" ? .light : nil
        )
        .task {
          // Whether a widget is placed decides if snapshot changes reload timelines; asked off the launch path.
          Task { await InstalledWidgets.refresh() }
          NotificationController.shared.store = store
          store.onBootstrapReady = {
            guard NotificationController.shared.hasPendingNavigation else { return nil }
            return Task { await NotificationController.shared.openPendingConversation() }
          }
          LiveActivityController.shared.store = store
          DeviceActivity.shared.store = store
          WatchBridge.shared.store = store
          CrashReporter.shared.api = { [weak store] in store?.api }
          CrashDiagnosticsSubscriber.shared.start()
          #if DEBUG
            if await DebugFixtures.configure(store) { return }
          #endif
          await store.restore()
          await store.refreshFocus()
          // A locked launch knows no account yet, which must not read as signed out and cancel alarms.
          if !store.awaitingUnlock { CriticalAlarmManager.shared.reconcileOnLaunch(activeScope: store.scope) }
          await store.refreshSavedRoutines()
        }
        .onChange(of: scenePhase) { _, phase in
          if phase == .active {
            MinuteClock.shared.tick()
            DeviceActivity.shared.foregrounded()
            // A widget may have been placed or removed while the app was away.
            Task { await InstalledWidgets.refresh() }
            Task {
              // A control that ran in the widget extension left its link for the app.
              if let link = IntentLinks.takePending() { await NotificationController.shared.open(link.url, at: link.at) }
              await store.resume()
              await store.refreshFocus()
              await NotificationController.shared.synchronizeSoon()
              await LiveActivityController.shared.foreground()
              await store.refreshSavedRoutines()
            }
          } else {
            DeviceActivity.shared.backgrounded()
            store.suspend(forBackground: phase == .background)
            LiveActivityController.shared.background()
            if phase == .background {
              BiometricGate.shared.lock()
              BackgroundRefresh.schedule()
            }
          }
        }
        // The store times a lost connection from this, so every screen shows it the same way.
        .onChange(of: NetworkReachability.shared.offline, initial: true) { _, offline in store.deviceOffline = offline }
        .onChange(of: store.householdReachable) { _, reachable in
          if reachable {
            Task { await NotificationController.shared.synchronizeSoon() }
            Task { await CrashReporter.shared.flush() }
          }
        }
        // Sign-out, another account or another server: the old account's activity ends, and
        // the new one starts from its own state.
        .onChange(of: store.scope) { old, new in
          BiometricGate.shared.lock()
          CriticalAlarmManager.shared.handleScopeChange(from: old, to: new)
          NotificationController.shared.clearAcknowledgedRegistration()
          DraggableManagedFile.cleanupTemporaryFiles(maxAge: 0)
          if new == nil {
            RoutineSnapshotStore.write(nil)
            WatchBridge.shared.sync(nil)
            QuickActions.sync(nil)
          }
          store.deviceNotifications = DeviceNotificationState()
          store.listenRequest = nil
          DeviceActivity.shared.accountChanged()
          Task {
            if old != nil { await LiveActivityController.shared.endAll(unregister: false) }
            if new != nil {
              await CrashReporter.shared.flush()
              await NotificationController.shared.synchronizeSoon()
              await LiveActivityController.shared.foreground()
              await store.refreshSavedRoutines()
            }
          }
        }
        // Widget and Live Activity taps. The sign-in callback never arrives here: the
        // authentication session receives it directly, and `DeepLink` ignores it anyway.
        .onOpenURL { url in Task { await NotificationController.shared.open(url) } }
        // Spotlight results for assistants, group chats, routines, and saved items.
        .onContinueUserActivity(CSSearchableItemActionType) { activity in
          guard let id = activity.userInfo?[CSSearchableItemActivityIdentifier] as? String,
            let url = AssistantSpotlight.deepLink(for: id)
          else { return }
          Task { await NotificationController.shared.open(url) }
        }
        // A chat handed off from another device's app, and universal links or Safari pages for a chat or Today.
        .onContinueUserActivity(ChatHandoff.activityType) { activity in Task { await NotificationController.shared.continueActivity(activity) } }
        .onContinueUserActivity(NSUserActivityTypeBrowsingWeb) { activity in Task { await NotificationController.shared.continueActivity(activity) } }
    }
    .commands { AssistantCommands(store: store) }

    // iPadOS Multi-Window: side-by-side shared Computer window in Stage Manager / Split View.
    WindowGroup("Computer", id: WindowID.computer, for: ComputerWindowRequest.self) { $request in
      ComputerWindowView(request: request ?? ComputerWindowRequest())
        .appStore(store)
        .fontDesign(.rounded).tint(Palette.accent)
        .preferredColorScheme(
          store.bootstrap?.preferences.theme == "dark"
            ? .dark : store.bootstrap?.preferences.theme == "light" ? .light : nil
        )
    }

    // iPadOS Multi-Window: independent second assistant conversation side-by-side.
    WindowGroup("Assistant", id: WindowID.conversation, for: String.self) { $botId in
      if let botId {
        SecondaryConversationWindow(botId: botId)
          .appStore(store)
          .environment(\.zoomNamespace, zoomNamespace)
          .fontDesign(.rounded).tint(Palette.accent)
          .preferredColorScheme(
            store.bootstrap?.preferences.theme == "dark"
              ? .dark : store.bootstrap?.preferences.theme == "light" ? .light : nil
          )
      }
    }
  }
}
class AppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
  func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    // Font and SF Symbol caches fill off the main thread while the first frame is built.
    RenderWarmup.start()
    UNUserNotificationCenter.current().delegate = self
    // Before any notification can be shown, so its actions are always there.
    UNUserNotificationCenter.current().setNotificationCategories(NotificationActions.categories)
    // A launch in the background for an activity the server started registers it before any window exists.
    LiveActivityController.shared.watchSystem()
    // Controls and other intents that run in the app open their link here.
    IntentLinks.handler = { await NotificationController.shared.open($0) }
    // The Live Activity's and interactive widget's Stop, Decline, and Refresh run in the app, which holds the sign-in.
    ActivityActions.handler = { await NotificationController.shared.act($0) }
    ActivityActions.refreshHandler = { await BackgroundRefresh.refreshWidgets() }
    CheckAssistantsRefresh.handler = { await BackgroundRefresh.refreshWidgets(waitingAtMost: $0) }
    WatchBridge.shared.start()
    BackgroundRefresh.register()
    return true
  }
  func application(
    _ application: UIApplication,
    configurationForConnecting connectingSceneSession: UISceneSession,
    options: UIScene.ConnectionOptions
  ) -> UISceneConfiguration {
    let config = UISceneConfiguration(name: nil, sessionRole: connectingSceneSession.role)
    config.delegateClass = QuickActionSceneDelegate.self
    return config
  }
  func application(
    _ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data
  ) {
    let token = deviceToken.map { String(format: "%02x", $0) }.joined()
    Task { @MainActor in
      NotificationController.shared.token = token
      await NotificationController.shared.synchronizeSoon()
    }
  }
  func application(
    _ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error
  ) {
    Task { @MainActor in
      NotificationController.shared.store?.deviceNotifications =
        .failed("Device registration failed: \(error.localizedDescription)")
    }
  }
  /// iOS may call the notification delegate off the main thread, so its methods are nonisolated
  /// and read the payload before moving to the main actor.
  nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
    let info = notification.request.content.userInfo
    let botId = NotificationController.chatBotId(info["url"] as? String), notice = info["decisionNotice"] != nil
    // The chat on screen already shows this news. A decision that did not go through is not news it shows.
    let reading = await MainActor.run { !notice && botId != nil && botId == NotificationController.shared.store?.viewingBotId }
    return reading ? [] : [.banner, .sound, .badge]
  }
  /// A silent push after the person read chats on another device or in the browser, or when what
  /// the widgets show changed.
  func application(
    _ application: UIApplication, didReceiveRemoteNotification userInfo: [AnyHashable: Any],
    fetchCompletionHandler completionHandler: @escaping (UIBackgroundFetchResult) -> Void
  ) {
    let tags = (userInfo["clear"] as? [String: Any])?["tags"] as? [String] ?? []
    let badge = AppBadge.cleared(userInfo)
    // The open app keeps the snapshot current from what it shows.
    // Read only while a widget, a Watch or Critical Alarms can use what it brings.
    let widgets = BackgroundRefresh.requested(by: userInfo) && application.applicationState != .active && BackgroundRefresh.wanted
    guard !tags.isEmpty || badge != nil || widgets else { completionHandler(.noData); return }
    Task { @MainActor in
      if !tags.isEmpty { await NotificationController.shared.removeDelivered(tags: Set(tags)) }
      // The server's count, which also holds decisions only it knows about. While the app is open
      // it shows its own count, which `AppBadgeSync` keeps.
      if let badge, UIApplication.shared.applicationState != .active { try? await UNUserNotificationCenter.current().setBadgeCount(badge) }
      let refreshed = widgets ? await BackgroundRefresh.refreshWidgets() : false
      completionHandler(tags.isEmpty && badge == nil && !refreshed ? .noData : .newData)
    }
  }
  nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
    let route = NotificationActions.route(action: response.actionIdentifier, userInfo: response.notification.request.content.userInfo,
      text: (response as? UNTextInputNotificationResponse)?.userText)
    await Self.handle(route)
  }
  /// Approve and Deny can run with the app in the background; this keeps it awake for the server's answer.
  @MainActor private static func handle(_ route: NotificationRoute) async {
    let background = UIApplication.shared.beginBackgroundTask(withName: "Notification action")
    await NotificationController.shared.handle(route)
    if background != .invalid { UIApplication.shared.endBackgroundTask(background) }
  }
}
@MainActor final class NotificationController {
  static let shared = NotificationController()
  weak var store: AppStore? { didSet { if let store, let earlyAsk { self.earlyAsk = nil; store.queueAsk(earlyAsk) } } }
  /// A Siri or Shortcuts question that arrived before the store was ready.
  var earlyAsk: AskRequest?
  var token: String? { didSet { if token != oldValue { lastAcknowledged = nil } } }
  static let registrationRefreshAge: TimeInterval = 24 * 60 * 60
  var now: @MainActor () -> Date = Date.init
  private struct AcknowledgedRegistration: Equatable {
    var scope: String
    var token: String
    var intent: NotificationIntent?
    var status: UNAuthorizationStatus
    var at: Date
  }
  private var lastAcknowledged: AcknowledgedRegistration?
  func clearAcknowledgedRegistration() { lastAcknowledged = nil }
  var navigationAt: Date?
  var navigationScope: String?
  var pendingBotId: String? { didSet { if pendingBotId != nil { navigationAt = Date(); navigationScope = store?.scope } } }
  var pendingRoutineId: String?
  /// The pending chat should start a voice message once open, as the Talk to assistant control asks.
  var pendingListen = false
  /// When the last link asking to listen arrived. A link that waited for sign-in is not fresh.
  var listenLinkAt: Date?
  var pendingURL: String? { didSet { if pendingURL != nil { navigationAt = Date(); navigationScope = store?.scope } } }
  /// Text typed into notifications' Reply, in arrival order, until a signed-in store can hold it for its draft.
  var pendingReplies: [NotificationReply] = []
  /// Builds a Keychain-backed `APIClient` for cold actions (Shortcuts, Watch, Widgets, notification
  /// actions) and wires its `onSessionExpired` handler to cold session teardown. Leaving `session`
  /// nil preserves `APIClient`'s guarded `APISessionDelegate` and isolated cookie store in production.
  static func makeActionClient(
    baseURL: URL,
    session: URLSession? = nil,
    token: String? = nil
  ) -> APIClient? {
    let api = session.map { APIClient(baseURL: baseURL, session: $0) } ?? APIClient(baseURL: baseURL)
    if let token { api.token = token }
    guard api.token != nil else {
      if session == nil { api.retire() }
      return nil
    }
    api.onSessionExpired = { error, client, token in
      BackgroundRefresh.handleColdSessionExpiry(error, client: client, token: token)
    }
    return api
  }
  /// The sign-in a notification action uses. After a launch in the background just for the action, the
  /// store has not restored, so this falls back to the saved server address and the Keychain sign-in.
  var actionClient: @MainActor () -> APIClient? = { NotificationController.coldActionClient() }
  /// The client `coldActionClient` hands out while its server and sign-in stay the same.
  private static var coldClient: APIClient?
  /// One cold client per saved server and Keychain sign-in. Each `APIClient` owns a `URLSession`,
  /// which lives with its connections until it is invalidated, so a client built per Watch, widget,
  /// Live Activity or Shortcuts action kept one more session alive each time. Another sign-in or
  /// server retires the old client, whose token no longer answers, and builds the next.
  static func coldActionClient() -> APIClient? {
    guard let url = try? ConnectionAddress.parse(ServerAddressStore().read()) else {
      retireColdClient()
      return nil
    }
    guard let savedToken = SecureToken.read(host: url.absoluteString) else {
      retireColdClient()
      return nil
    }
    if let cached = coldClient, !cached.retired, cached.baseURL == url, cached.token == savedToken {
      return cached
    }
    retireColdClient()
    let next = makeActionClient(baseURL: url, token: savedToken)
    coldClient = next
    return next
  }
  private static func retireColdClient() {
    coldClient?.retire()
    coldClient = nil
  }
  var deliverNotice: @MainActor (UNNotificationRequest) async -> Void = { try? await UNUserNotificationCenter.current().add($0) }
  /// The account the saved sign-in belongs to, before the store loads it.
  var savedScope: @MainActor () -> String? = { UserDefaults.standard.string(forKey: DeviceDefaults.signedInScope) }
  private(set) var permissions: NotificationPermissions
  private(set) var register: @MainActor () -> Void
  private(set) var unregister: @MainActor () -> Void
  private var busy = false
  /// A sync asked for while Enable or Disable ran, such as after an account switch. It runs when they finish.
  private var syncAfterBusy = false
  private var synchronizing = false
  private var synchronizeAgain = false
  init(permissions: NotificationPermissions = .system,
    register: @escaping @MainActor () -> Void = { UIApplication.shared.registerForRemoteNotifications() },
    unregister: @escaping @MainActor () -> Void = { UIApplication.shared.unregisterForRemoteNotifications() }) {
    self.permissions = permissions; self.register = register; self.unregister = unregister
  }
  #if DEBUG
    /// UI tests stand in for iOS permission and APNs, which a simulator cannot grant.
    func useFixtureSystem(permissions: NotificationPermissions) {
      self.permissions = permissions
      register = {}
      unregister = {}
      token = String(repeating: "ab", count: 32)
    }
  #endif
  static func botId(from value: String, origin: URL) -> String? {
    guard value.hasPrefix("/"), !value.hasPrefix("//"),
      let url = URL(string: value, relativeTo: origin)?.absoluteURL, url.scheme == origin.scheme,
      url.host == origin.host, url.port == origin.port, url.path == "/",
      let components = URLComponents(url: url, resolvingAgainstBaseURL: false)
    else { return nil }
    return components.queryItems?.first { $0.name == "bot" }?.value
  }
  /// The chat a notification belongs to. Digests and routine results open elsewhere, so they have none.
  nonisolated static func chatBotId(_ url: String?) -> String? {
    guard let url, let components = URLComponents(string: url), components.path == "/",
      components.queryItems?.contains(where: { $0.name == "routine" }) != true
    else { return nil }
    return components.queryItems?.first { $0.name == "bot" }?.value
  }
  /// Removes every delivered notification for chats opened here.
  func removeDelivered(bots: Set<String>) async {
    await removeDelivered { Self.chatBotId($0["url"] as? String).map(bots.contains) == true }
  }
  /// Removes one account's delivered notifications for these chats, as when their assistants leave its
  /// roster. On a shared iPad another member's for the same assistant stay.
  func removeDelivered(bots: Set<String>, account: String) async {
    await removeDelivered { Self.isChat($0, of: bots, account: account) }
  }
  /// A delivered notification is one of this account's chats: its link names one of `bots`, and it names
  /// the account it went to. One that names no account, as an oversized one may not, could be anyone's.
  nonisolated static func isChat(_ userInfo: [AnyHashable: Any], of bots: Set<String>, account: String) -> Bool {
    userInfo["account"] as? String == account && chatBotId(userInfo["url"] as? String).map(bots.contains) == true
  }
  /// Removes the delivered notifications another device read. Newer ones for the same chat stay.
  func removeDelivered(tags: Set<String>) async {
    await removeDelivered { ($0["tag"] as? String).map(tags.contains) == true }
  }
  private func removeDelivered(where matches: ([AnyHashable: Any]) -> Bool) async {
    let center = UNUserNotificationCenter.current()
    let ids = await center.deliveredNotifications()
      .filter { matches($0.request.content.userInfo) }
      .map(\.request.identifier)
    if !ids.isEmpty { center.removeDeliveredNotifications(withIdentifiers: ids) }
  }
  var deviceId: String { installId(DeviceDefaults.pushDeviceId) }
  var hasPendingNavigation: Bool {
    pendingURL != nil || pendingBotId != nil || !pendingReplies.isEmpty
  }
  /// How long app events gather before `synchronizeSoon` runs one pass for all of them.
  var synchronizeGathering: Duration = .milliseconds(250)
  private var queuedSync: Task<Void, Never>?
  /// For app events that fire together: launch, returning to the foreground, the first connection,
  /// an account loading and the APNs token. Asks that arrive before the pass starts share it, where
  /// each would otherwise run `/native/push/config` and the registration again. A pending
  /// notification still opens at once.
  func synchronizeSoon() async {
    let task: Task<Void, Never>
    if let existing = queuedSync {
      task = existing
    } else {
      let gathering = synchronizeGathering
      let created = Task { [weak self] in
        try? await Task.sleep(for: gathering)
        guard let self else { return }
        self.queuedSync = nil
        await self.synchronize()
      }
      queuedSync = created
      task = created
    }
    await openPendingConversation()
    await task.value
  }
  /// Brings this device's registration in line with what the person chose and what iOS allows.
  /// It never asks iOS for permission: that happens only after Enable, from the in-app card or Settings.
  func synchronize() async {
    await openPendingConversation()
    guard !synchronizing else { synchronizeAgain = true; return }
    synchronizing = true
    defer { synchronizing = false }
    repeat {
      synchronizeAgain = false
      await synchronizeDevice()
    } while synchronizeAgain
    await openPendingConversation()
  }
  /// Asks the person's account to act on this device only while the sign-in and account are the ones that began the work.
  @MainActor private struct Session {
    let store: AppStore, api: APIClient, scope: String, token: String?
    var current: Bool { store.api === api && api.token == token && store.scope == scope }
  }
  private func session() -> Session? {
    guard let store, let api = store.api, let scope = store.scope, api.token != nil, store.bootstrap != nil, !store.sessionExpired else { return nil }
    return Session(store: store, api: api, scope: scope, token: api.token)
  }
  private func isGranted(_ status: UNAuthorizationStatus) -> Bool { status == .authorized || status == .provisional || status == .ephemeral }
  private func synchronizeDevice() async {
    if busy { syncAfterBusy = true; return }
    guard let session = session() else { lastAcknowledged = nil; return }
    let store = session.store, api = session.api
    if lastAcknowledged?.scope != session.scope { lastAcknowledged = nil }
    do {
      let status = await permissions.status()
      guard session.current else { return }
      if status == .denied {
        lastAcknowledged = nil
        unregister()
        token = nil
        let _: EmptyResponse = try await api.write("/native/push/device", ["deviceId": deviceId], method: "DELETE")
        if session.current && !busy { store.deviceNotifications = .blocked }
        return
      }
      let intent = NotificationIntent.read(store)
      if let acknowledged = lastAcknowledged,
        let token,
        acknowledged.scope == session.scope,
        acknowledged.token == token,
        acknowledged.intent == intent,
        acknowledged.status == status,
        now().timeIntervalSince(acknowledged.at) < Self.registrationRefreshAge
      {
        if session.current && !busy { store.deviceNotifications = .enabledState }
        return
      }
      let config: PushConfig = try await api.get("/native/push/config")
      guard session.current, !busy else { return }
      guard config.available else { lastAcknowledged = nil; store.deviceNotifications = .unconfigured; return }
      if status == .notDetermined {
        lastAcknowledged = nil
        store.deviceNotifications = .ready(prompt: intent == nil && !NotificationIntent.prompted(store))
        return
      }
      // Someone who allowed notifications before the switch existed keeps them until they turn them off.
      if intent == .off {
        lastAcknowledged = nil
        // Removing again is harmless and clears a registration a failed cleanup left behind.
        let _: EmptyResponse = try await api.write("/native/push/device", ["deviceId": deviceId], method: "DELETE")
        guard session.current else { return }
        // Enable may have run while this removal was in flight; check again so its registration stands.
        if busy { syncAfterBusy = true } else if NotificationIntent.read(store) != .off { synchronizeAgain = true } else { store.deviceNotifications = .disabledByChoice }
        return
      }
      try await sendRegistration(with: session, status: status, intent: intent)
    } catch {
      lastAcknowledged = nil
      if session.current && !busy { store.deviceNotifications = .failed(error.localizedDescription) }
      retryAfterConflict(error, session)
    }
  }
  /// How long a registration refused because this device belongs to another member waits to ask again.
  /// That member's session ends within the minute the app gives them to sign in again, or at once when
  /// the next member's sign-in ends it, so the second ask usually succeeds.
  var conflictRetryDelay: Duration = .seconds(65)
  private var conflictRetry: Task<Void, Never>?
  /// A 409 means another member's live session still holds this device. Nothing else asks again while the
  /// app stays open, so this does, once that session can have ended, for as long as this account is signed in.
  private func retryAfterConflict(_ error: Error, _ session: Session) {
    guard (error as? APIError)?.status == 409, session.current else { return }
    lastAcknowledged = nil
    conflictRetry?.cancel()
    let delay = conflictRetryDelay
    conflictRetry = Task { [weak self] in
      try? await Task.sleep(for: delay)
      guard !Task.isCancelled, session.current else { return }
      await self?.synchronize()
    }
  }
  /// Sends this device's token to the server, or asks iOS for one first.
  private func sendRegistration(
    with session: Session,
    status: UNAuthorizationStatus,
    intent: NotificationIntent?
  ) async throws {
    if let token {
      let _: EmptyResponse = try await session.api.write("/native/push/device", PushDevice(deviceId: deviceId, token: token), method: "PUT")
      guard session.current else { return }
      // Turned off while this registration was in flight: the server must end without it.
      if NotificationIntent.read(session.store) == .off {
        lastAcknowledged = nil
        let _: EmptyResponse = try await session.api.write("/native/push/device", ["deviceId": deviceId], method: "DELETE")
        if session.current { session.store.deviceNotifications = .disabledByChoice }
        return
      }
      lastAcknowledged = AcknowledgedRegistration(
        scope: session.scope,
        token: token,
        intent: NotificationIntent.read(session.store) ?? intent,
        status: status,
        at: now()
      )
      session.store.deviceNotifications = .enabledState
    } else {
      lastAcknowledged = nil
      register()
      session.store.deviceNotifications = .registering
    }
  }
  /// The person tapped Enable, on the in-app card or the Settings switch. This is the only place iOS is asked for permission.
  func enable() async {
    guard !busy, let session = session(), session.store.deviceNotifications.canEnable else { return }
    let store = session.store
    lastAcknowledged = nil
    busy = true
    NotificationIntent.rememberPrompt(store)
    store.deviceNotifications.busy = true
    store.deviceNotifications.error = nil
    defer { finishBusy(session) }
    do {
      var status = await permissions.status()
      guard session.current else { return }
      if status == .notDetermined {
        let allowed = try await permissions.request()
        guard session.current else { return }
        status = allowed ? .authorized : .denied
      }
      guard isGranted(status) else { store.deviceNotifications = .blocked; return }
      NotificationIntent.write(.on, store)
      try await sendRegistration(with: session, status: status, intent: .on)
      if session.current { store.deviceNotifications.prompt = false }
    } catch {
      lastAcknowledged = nil
      if session.current { store.deviceNotifications.enabled = false; store.deviceNotifications.error = error.localizedDescription }
      retryAfterConflict(error, session)
    }
  }
  /// Turns notifications off for this account on this device and removes the registration from the server.
  func disable() async {
    guard !busy, let session = session() else { return }
    let store = session.store
    lastAcknowledged = nil
    busy = true
    store.deviceNotifications.busy = true
    store.deviceNotifications.error = nil
    defer { finishBusy(session) }
    let intent = NotificationIntent.key(store)
    NotificationIntent.write(.off, key: intent)
    do {
      let _: EmptyResponse = try await session.api.write("/native/push/device", ["deviceId": deviceId], method: "DELETE")
      guard session.current else { return }
      unregister()
      token = nil
      store.deviceNotifications = .disabledByChoice
    } catch {
      lastAcknowledged = nil
      // The server may still deliver here, so the switch stays on and the check can be retried.
      NotificationIntent.write(.on, key: intent)
      if session.current { store.deviceNotifications.error = error.localizedDescription }
    }
  }
  private func finishBusy(_ session: Session) {
    busy = false
    if session.current { session.store.deviceNotifications.busy = false }
    if syncAfterBusy || !session.current {
      syncAfterBusy = false
      Task { await synchronize() }
    }
  }
  /// The person answered "Not now". The card does not return for this account on this device.
  func dismissPrompt() {
    guard let store else { return }
    NotificationIntent.rememberPrompt(store)
    store.deviceNotifications.prompt = false
  }
  func retry() async {
    guard let store, !busy else { return }
    lastAcknowledged = nil
    store.deviceNotifications.checking = true
    store.deviceNotifications.error = nil
    await synchronize()
  }
  /// A notification tap or one of its actions.
  func handle(_ route: NotificationRoute) async {
    switch route {
    case .open(let url):
      guard let url else { return }
      pendingURL = url
      await openPendingConversation()
    case .reply(let reply):
      pendingReplies.append(reply)
      pendingURL = reply.url
      await openPendingConversation()
    case .none: return
    }
  }
  func clearPendingNavigation() {
    pendingURL = nil; pendingBotId = nil; pendingRoutineId = nil; pendingListen = false
    navigationAt = nil; navigationScope = nil; listenLinkAt = nil
  }
  func openPendingConversation() async {
    if let at = navigationAt, Date().timeIntervalSince(at) > 120 || navigationScope != nil && navigationScope != store?.scope {
      clearPendingNavigation()
    }
    // Held by the store before anything awaits, so a second reply arriving meanwhile queues behind this one.
    if let store, store.bootstrap != nil, !pendingReplies.isEmpty {
      let replies = pendingReplies
      pendingReplies = []
      for reply in replies { store.addNotificationReply(reply.text, botId: reply.botId, account: reply.account) }
    }
    if let pendingURL, let origin = store?.api?.baseURL, store?.bootstrap != nil {
      if let url = URL(string: pendingURL, relativeTo: origin)?.absoluteURL,
        url.scheme == origin.scheme, url.host == origin.host, url.port == origin.port, url.path == "/",
        URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first(where: { $0.name == "view" })?.value == "home" {
        store?.homeRequest = UUID(); self.pendingURL = nil; pendingBotId = nil; pendingRoutineId = nil; pendingListen = false
        return
      }
      if let url=URL(string:pendingURL,relativeTo:origin)?.absoluteURL,url.scheme==origin.scheme,url.host==origin.host,url.port==origin.port,url.path=="/",URLComponents(url:url,resolvingAgainstBaseURL:false)?.queryItems?.first(where:{$0.name=="view"})?.value=="today" {
        guard let store,store.bootstrap != nil else { return }
        store.todayRequest=UUID();self.pendingURL=nil;pendingBotId=nil;pendingRoutineId=nil;return
      }
      if let url = URL(string: pendingURL, relativeTo: origin)?.absoluteURL,
        url.scheme == origin.scheme, url.host == origin.host, url.port == origin.port, url.path == "/",
        let view = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first(where: { $0.name == "view" })?.value,
        ["search", "find", "saved", "outputs", "lists", "accounts"].contains(view)
      {
        guard let store, store.bootstrap != nil else { return }
        let tab = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first(where: { $0.name == "tab" })?.value
        if view == "accounts" { store.modelAccountsRequested = true }
        else if view == "outputs" { store.outputsRequest = UUID() }
        else if view == "lists" { store.listsRequest = UUID() }
        else if view == "saved" || tab == "saved" { store.savedRequest = UUID() }
        else if tab == "automations" { store.automationsRequest = UUID() }
        else { store.searchRequest = UUID() }
        self.pendingURL = nil; pendingBotId = nil; pendingRoutineId = nil; pendingListen = false
        return
      }
      if let url = URL(string: pendingURL, relativeTo: origin)?.absoluteURL,
        url.scheme == origin.scheme, url.host == origin.host, url.port == origin.port, url.path == "/",
        let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems,
        // A notification's `?group=`, or the web's own `?view=group&room=`.
        let groupId = query.first(where: { $0.name == "group" })?.value
          ?? (query.contains { $0.name == "view" && $0.value == "group" } ? query.first(where: { $0.name == "room" })?.value : nil),
        !groupId.isEmpty
      {
        guard let store, store.bootstrap != nil else { return }
        store.openGroupRoomId = groupId
        self.pendingURL = nil; pendingBotId = nil; pendingRoutineId = nil; pendingListen = false
        return
      }
      pendingBotId = Self.botId(from: pendingURL, origin: origin)
      pendingRoutineId = nil
      pendingListen = false
      if pendingBotId != nil, let url = URL(string: pendingURL, relativeTo: origin), let components = URLComponents(url: url, resolvingAgainstBaseURL: true) {
        pendingRoutineId = components.queryItems?.first { $0.name == "routine" }?.value
        pendingListen = components.queryItems?.contains { $0.name == "listen" && $0.value == "1" } == true
      }
      self.pendingURL = nil
    }
    guard let store, let botId = pendingBotId,
      store.bootstrap?.bots.contains(where: { $0.id == botId }) == true
    else { return }
    pendingBotId = nil
    // Taken before opening the chat waits, so an account change meanwhile cannot inherit the request.
    let listen = pendingListen ? store.scope.map { ListenRequest(botId: botId, scope: $0, at: listenLinkAt ?? .distantPast) } : nil
    pendingListen = false
    let routineId = pendingRoutineId
    pendingRoutineId = nil
    let generation = store.generation
    await store.select(botId)
    guard generation == store.generation, store.selectedBotId == botId else { return }
    if let routineId { store.routineResult = RoutineResultDestination(botId: botId, routineId: routineId) }
    if let listen, listen.scope == store.scope { store.listenRequest = listen }
  }
}

/// Injectable system boundary lets tests exercise grant, denial, and account changes without
/// displaying an OS alert. Production always uses UNUserNotificationCenter.
struct NotificationPermissions {
  var status: () async -> UNAuthorizationStatus
  var request: () async throws -> Bool
  @MainActor static let system = NotificationPermissions(
    status: { await UNUserNotificationCenter.current().notificationSettings().authorizationStatus },
    request: { try await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) })
}
