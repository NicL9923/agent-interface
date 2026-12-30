import CoreSpotlight
import SwiftUI
import UserNotifications

@main struct AgentInterfaceApp: App {
  @UIApplicationDelegateAdaptor(AppDelegate.self) private var delegate
  @State private var store = AppStore()
  @State private var sceneLifecycle = ScenePhaseController()
  @Environment(\.scenePhase) private var scenePhase
  @Namespace private var zoomNamespace
  var body: some Scene {
    WindowGroup {
      RootView().appStore(store)
        .environment(\.zoomNamespace, zoomNamespace)
        .background(DeviceInputWatcher().allowsHitTesting(false))
        .fontDesign(.rounded).tint(Palette.accent)
        .preferredColorScheme(store.colorScheme)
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
          let appStore = store
          CrashReporter.shared.api = { [weak appStore] in appStore?.api }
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
        .onChange(of: scenePhase) { oldPhase, phase in
          sceneLifecycle.handle(from: oldPhase, to: phase, store: store)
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
          let signedIn = new == nil ? nil : store.bootstrap?.user.id
          Task { await NotificationController.shared.removeDelivered(exceptFor: signedIn, leaving: old != nil) }
          Task {
            if old != nil { await LiveActivityController.shared.endAll() }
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
        .onOpenURL { url in Task { await NotificationController.shared.openFromOutside(url) } }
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
        .preferredColorScheme(store.colorScheme)
    }

    // iPadOS Multi-Window: independent second assistant conversation side-by-side.
    WindowGroup("Assistant", id: WindowID.conversation, for: String.self) { $botId in
      if let botId {
        SecondaryConversationWindow(botId: botId)
          .appStore(store)
          .environment(\.zoomNamespace, zoomNamespace)
          .fontDesign(.rounded).tint(Palette.accent)
          .preferredColorScheme(store.colorScheme)
      }
    }
  }
}

/// Coordinates foreground and background work across `scenePhase` transitions so brief `.inactive`
/// interruptions (Control Center, notification banners, app switcher) leave live connections warm.
@MainActor final class ScenePhaseController {
  private(set) var reachedBackground = false
  var tickMinuteClock: () -> Void = { MinuteClock.shared.tick() }
  var deviceForegrounded: () -> Void = { DeviceActivity.shared.foregrounded() }
  var deviceBackgrounded: () -> Void = { DeviceActivity.shared.backgrounded() }
  var refreshWidgets: () async -> Void = { await InstalledWidgets.refresh() }
  var takePendingIntentLink: () -> IntentLinks.Pending? = { IntentLinks.takePending() }
  var openIntentLink: (URL, Date) async -> Void = { await NotificationController.shared.open($0, at: $1) }
  var synchronizeNotifications: () async -> Void = { await NotificationController.shared.synchronizeSoon() }
  var liveActivityForeground: () async -> Void = { await LiveActivityController.shared.foreground() }
  var liveActivityBackground: () -> Void = { LiveActivityController.shared.background() }
  var refreshFocus: (AppStore) async -> Void = { await $0.refreshFocus() }
  var refreshSavedRoutines: (AppStore) async -> Void = { await $0.refreshSavedRoutines() }
  var lockBiometricGate: () -> Void = { BiometricGate.shared.lock() }
  var scheduleBackgroundRefresh: () -> Void = { BackgroundRefresh.schedule() }

  @discardableResult
  func handle(from oldPhase: ScenePhase, to phase: ScenePhase, store: AppStore) -> Task<Void, Never>? {
    // A scene the system launched in the background never moves to it, so leaving it counts as well.
    if oldPhase == .background { reachedBackground = true }
    if phase == .active {
      let fullResume = reachedBackground || store.leftForBackground || store.suspended || store.awaitingUnlock
      reachedBackground = false
      if fullResume {
        tickMinuteClock()
        deviceForegrounded()
        let refreshWidgets = refreshWidgets
        // A widget may have been placed or removed while the app was away.
        Task { await refreshWidgets() }
        return Task {
          // A control that ran in the widget extension left its link for the app.
          if let link = self.takePendingIntentLink() { await self.openIntentLink(link.url, link.at) }
          await store.resume()
          await self.refreshFocus(store)
          await self.synchronizeNotifications()
          await self.liveActivityForeground()
          await self.refreshSavedRoutines(store)
        }
      }
      return Task {
        // Controls can run from Control Center while the app only went inactive.
        if let link = self.takePendingIntentLink() { await self.openIntentLink(link.url, link.at) }
      }
    }
    if phase == .background {
      reachedBackground = true
      deviceBackgrounded()
      store.suspend(forBackground: true)
      liveActivityBackground()
      lockBiometricGate()
      scheduleBackgroundRefresh()
      return nil
    }
    if oldPhase == .active {
      store.suspend(forBackground: false)
    }
    return nil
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
    #if DEBUG
      if let botId = DebugFixtures.talkControl { Task { await IntentLinks.open(DeepLink.bot(botId, listen: true)) } }
    #endif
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
