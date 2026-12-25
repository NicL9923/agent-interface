// ActivityKit's Activity predates Sendable annotations; its update and end are safe from any task.
@preconcurrency import ActivityKit
import Foundation
import UIKit

struct LiveActivityStatus: Decodable {
  var available: Bool
  var state: AssistantActivityState
}
struct LiveActivityRegistration: Encodable {
  var deviceId: String
  var token: String
  var botIds: [String]
  /// Sent only from a background launch, before the account has loaded; the server checks it is this sign-in's.
  var scope: String?
}
struct LiveActivityStartRegistration: Encodable {
  var deviceId: String
  var token: String
  var scope: String
}

/// Injectable handle over `ActivityKit.Activity` so unit tests exercise Live Activity updates,
/// token deduplication, and background refreshes without system ActivityKit entitlements.
@MainActor protocol LiveActivityHandle: AnyObject {
  var id: String { get }
  var scope: String { get }
  var isLive: Bool { get }
  var pushTokenData: Data? { get }
  func update(content: ActivityContent<AssistantActivityState>) async
  func end(content: ActivityContent<AssistantActivityState>?, dismissalPolicy: ActivityUIDismissalPolicy) async
}

@MainActor private final class SystemLiveActivityHandle: LiveActivityHandle {
  let activity: ActivityKit.Activity<AssistantsActivityAttributes>
  init(_ activity: ActivityKit.Activity<AssistantsActivityAttributes>) { self.activity = activity }
  var id: String { activity.id }
  var scope: String { activity.attributes.scope }
  var isLive: Bool { activity.activityState == .active || activity.activityState == .stale }
  var pushTokenData: Data? { activity.pushToken }
  func update(content: ActivityContent<AssistantActivityState>) async {
    await activity.update(content)
  }
  func end(content: ActivityContent<AssistantActivityState>?, dismissalPolicy: ActivityUIDismissalPolicy) async {
    await activity.end(content, dismissalPolicy: dismissalPolicy)
  }
}

/// Starts, feeds and ends the one aggregate Live Activity. Everything here is best effort: a
/// failure never interrupts the conversation, it only leaves the activity to its stale date.
@MainActor final class LiveActivityController {
  static let shared = LiveActivityController()
  typealias Live = ActivityKit.Activity<AssistantsActivityAttributes>
  weak var store: AppStore?
  var now: @MainActor () -> Date = Date.init
  var liveActivities: @MainActor () -> [LiveActivityHandle] = { Live.activities.map(SystemLiveActivityHandle.init) }
  var systemAllowedOverride: Bool?
  var beginBackgroundTask: @MainActor (String, @escaping @MainActor () -> Void) -> UIBackgroundTaskIdentifier = { name, onExpire in
    UIApplication.shared.beginBackgroundTask(withName: name) {
      Task { @MainActor in onExpire() }
    }
  }
  var endBackgroundTask: @MainActor (UIBackgroundTaskIdentifier) -> Void = {
    UIApplication.shared.endBackgroundTask($0)
  }
  /// Assistants just sent to, and when, whose `starting` grace the server has not been asked
  /// for yet, because the push token can arrive after the send. Like the server's grace, a
  /// send counts for two minutes.
  private var unregisteredSends: [String: Date] = [:]
  private var unregisteredBotIds: [String] {
    unregisteredSends.filter { now().timeIntervalSince($0.value) < 120 }.sorted { $0.value < $1.value }.suffix(10).map(\.key)
  }
  /// The server's state plus local `starting` rows for sends it has not heard about yet.
  private func seeded(_ state: AssistantActivityState) -> AssistantActivityState {
    unregisteredBotIds.reduce(state) { state, botId in
      let bot = store?.bootstrap?.bots.first { $0.id == botId }
      return state.seeded(
        botId: botId, name: bot?.name ?? botId, color: bot?.avatar?.mode == .portrait ? nil : bot?.avatar?.color,
        at: unregisteredSends[botId] ?? now())
    }
  }
  /// The activity whose token the server holds, so ending an extra one does not unregister it.
  private var registeredActivityId: String?
  private var registeredToken: String?
  private var observed: Set<String> = []
  private var lastRosterActivities: (scope: String, activities: [String: ActivityState])?
  private var lastStatusReadAt: Date?
  private var scheduledStatusRead: Task<Void, Never>?
  private var backgroundReadTask: Task<Void, Never>?
  private var watchingSystem = false
  /// The device's push-to-start token, which lets the server start the activity when work begins
  /// somewhere else, and the account it was last registered for.
  private var startToken: String?
  private var registeredStart: (scope: String, token: String)?
  /// Minimum interval between event-driven status reads while the app stays in the foreground.
  static let statusReadThrottle: TimeInterval = 15
  static let staleAfter: TimeInterval = 15 * 60

  /// An offline sign-out cannot revoke the old server session. A separate installation ID
  /// per account lets the next account register without taking over that old registration.
  static func deviceId(for scope: String) -> String { installId("liveActivity.deviceId.\(scope)") }
  private func statePath(scope: String) -> String {
    "/native/live-activity?deviceId=\(Self.deviceId(for: scope))"
  }

  /// The operating system owns the device preference, as it does notification permission.
  var enabled: Bool { store?.scope != nil }
  var systemAllowed: Bool { systemAllowedOverride ?? ActivityAuthorizationInfo().areActivitiesEnabled }
  private var running: [Live] { Live.activities.filter { $0.activityState == .active || $0.activityState == .stale } }
  private var runningHandles: [LiveActivityHandle] { liveActivities().filter(\.isLive) }
  private func content(_ state: AssistantActivityState) -> ActivityContent<AssistantActivityState> {
    ActivityContent(state: state, staleDate: now().addingTimeInterval(Self.staleAfter))
  }

  /// From launch, including a background launch for an activity the server started: adopts every
  /// activity iOS creates and follows the push-to-start token. Push-to-start needs iOS 18, which
  /// wakes the app with the new activity's update token.
  func watchSystem() {
    guard !watchingSystem else { return }
    watchingSystem = true
    Task { [weak self] in
      for await activity in Live.activityUpdates {
        guard let self else { return }
        // A pushed start can land just after the app started its own, or for an account that has
        // since signed out here; either goes at once.
        _ = await self.adopt(activity, among: self.running.filter { $0.id != activity.id })
      }
    }
    // A launch before the first unlock can neither judge nor register what it finds.
    NotificationCenter.default.addObserver(
      forName: UIApplication.protectedDataDidBecomeAvailableNotification, object: nil, queue: .main
    ) { [weak self] _ in
      Task { @MainActor [weak self] in await self?.settle() }
    }
    if #available(iOS 18.0, *) {
      Task { [weak self] in
        for await data in Live.pushToStartTokenUpdates {
          guard let self else { return }
          self.startToken = data.map { String(format: "%02x", $0) }.joined()
          await self.registerStartToken()
        }
      }
    }
  }

  /// One activity per device, for the signed-in account: a new one ends when nobody or another
  /// account is signed in, or when this account already has one.
  nonisolated static func shouldEnd(scope: String, signedIn: String?, among running: [(id: String, scope: String)]) -> Bool {
    signedIn != scope || running.contains { $0.scope == scope }
  }
  var signInAccess = SavedSignInAccess()
  var serverHost: () -> String = { ServerAddressStore().read() }
  /// Whether an activity of `scope` goes at once. While the sign-in cannot be read yet, only a
  /// second one for the same account does.
  func ends(scope: String, among others: [(id: String, scope: String)]) -> Bool {
    if store?.scope == nil, signInAccess.unreadable(host: serverHost()) { return others.contains { $0.scope == scope } }
    return Self.shouldEnd(scope: scope, signedIn: signedInScope(), among: others)
  }
  /// Ends an activity that does not belong here, and otherwise follows and registers it.
  private func adopt(_ activity: Live, among others: [Live]) async -> Bool {
    if ends(scope: activity.attributes.scope, among: others.map { (id: $0.id, scope: $0.attributes.scope) }) {
      await activity.end(nil, dismissalPolicy: .immediate)
      return false
    }
    observe(activity)
    await register(SystemLiveActivityHandle(activity))
    return true
  }
  private func settle() async {
    var kept: [Live] = []
    for activity in running {
      if await adopt(activity, among: kept) { kept.append(activity) }
    }
  }
  /// The loaded account, or before it loads, the account the saved sign-in belongs to. Nil when
  /// nobody is signed in, when signing in, or when the session has expired (either reported or past
  /// its saved expiry deadline while suspended) so delayed push-to-start activities dismiss immediately.
  func signedInScope(defaults: UserDefaults = .standard, now: Date = Date()) -> String? {
    if let store {
      if store.sessionExpired || store.signingIn { return nil }
      if let scope = store.scope {
        return WatchBridge.scopeMatchesCredential(scope, client: store.api, defaults: defaults, now: now) ? scope : nil
      }
    }
    guard let bg = backgroundClient(), let scope = savedScope() else { return nil }
    return WatchBridge.scopeMatchesCredential(scope, client: bg, defaults: defaults, now: now) ? scope : nil
  }
  var savedScope: () -> String? = { UserDefaults.standard.string(forKey: DeviceDefaults.signedInScope) }

  /// After a send the server accepted: show the assistant as starting right away.
  func sent(to botId: String) async {
    guard let store, !store.sessionExpired, let api = store.api, api.token != nil, let scope = store.scope, enabled, systemAllowed else { return }
    unregisteredSends[botId] = now()
    if let bots = store.bootstrap?.bots {
      lastRosterActivities = (scope, Dictionary(uniqueKeysWithValues: bots.map { ($0.id, $0.activity) }))
    }
    let token = api.token
    // A server that can start activities by push holds off while this app starts its own.
    let path = statePath(scope: scope) + (registeredStart?.scope == scope ? "&local=1" : "")
    lastStatusReadAt = now()
    guard let status: LiveActivityStatus = try? await api.get(path),
      token == api.token, scope == store.scope, !store.suspended, status.available
    else { return }
    await show(seeded(status.state), scope: scope)
  }
  /// On every foreground: end what no longer belongs, refresh or start from the server's
  /// state, and re-register the push-to-start token. Subsequent updates are driven by roster
  /// activity changes instead of a background timer.
  func foreground() async {
    backgroundReadTask?.cancel()
    backgroundReadTask = nil
    guard let store, let api = store.api, let scope = store.scope else { return }
    // Before any request, which can fail: another account's activity never stays on this Lock Screen.
    for activity in runningHandles where activity.scope != scope {
      Task { await activity.end(content: nil, dismissalPolicy: .immediate) }
    }
    guard enabled, systemAllowed else {
      if !enabled { await endAll(unregister: false) } else { await unregisterStartToken() }
      return
    }
    if let bots = store.bootstrap?.bots {
      lastRosterActivities = (scope, Dictionary(uniqueKeysWithValues: bots.map { ($0.id, $0.activity) }))
    }
    let token = api.token
    lastStatusReadAt = now()
    guard let status: LiveActivityStatus = try? await api.get(statePath(scope: scope)),
      token == api.token, scope == store.scope, !store.suspended
    else { return }
    guard status.available else { await endAll(unregister: false); return }
    let state = seeded(status.state)
    if state.activeCount > 0 {
      await show(state, scope: scope)
    } else if let activity = keepOne(scope: scope) {
      // Finished while the app was away and the end push did not arrive.
      await activity.end(
        content: ActivityContent(state: status.state, staleDate: nil),
        dismissalPolicy: .after(now().addingTimeInterval(5 * 60))
      )
    }
    // Last, so its request never sits between checking the account and using its state.
    await registerStartToken()
  }
  /// Refreshes a running activity once before leaving the foreground so the Lock Screen is current
  /// when the activity becomes visible.
  func background() {
    scheduledStatusRead?.cancel()
    scheduledStatusRead = nil
    backgroundReadTask?.cancel()
    backgroundReadTask = nil
    guard let store, !store.sessionExpired, let scope = store.scope,
      store.api?.token != nil,
      runningHandles.contains(where: { $0.scope == scope })
    else { return }
    @MainActor final class TaskBox {
      var id: UIBackgroundTaskIdentifier = .invalid
    }
    let box = TaskBox()
    let work = Task { [weak self] in
      defer {
        if box.id != .invalid {
          self?.endBackgroundTask(box.id)
          box.id = .invalid
        }
      }
      await self?.refreshRunningActivity(scope: scope, allowBackground: true)
    }
    backgroundReadTask = work
    box.id = beginBackgroundTask("Live Activity refresh") { [weak self] in
      work.cancel()
      if box.id != .invalid {
        self?.endBackgroundTask(box.id)
        box.id = .invalid
      }
    }
  }
  /// Runs one throttled status read when an applied bootstrap changes any assistant's activity.
  func rosterDidUpdate(_ bots: [Bot], scope: String) {
    let activities = Dictionary(uniqueKeysWithValues: bots.map { ($0.id, $0.activity) })
    guard let previous = lastRosterActivities, previous.scope == scope else {
      lastRosterActivities = (scope, activities)
      return
    }
    guard previous.activities != activities else { return }
    lastRosterActivities = (scope, activities)
    scheduleStatusRead(for: scope)
  }
  func clearRosterActivities() {
    lastRosterActivities = nil
  }
  func waitForScheduledUpdates() async {
    await scheduledStatusRead?.value
    await backgroundReadTask?.value
  }
  /// Sign-out and account changes. The server already drops the registration with the session.
  func endAll(unregister: Bool) async {
    scheduledStatusRead?.cancel()
    scheduledStatusRead = nil
    backgroundReadTask?.cancel()
    backgroundReadTask = nil
    lastRosterActivities = nil
    lastStatusReadAt = nil
    unregisteredSends = [:]
    // The server drops the old account's start token with its session, or when the next account registers it.
    registeredStart = nil
    let activities = liveActivities()
    let token = registeredToken
    registeredActivityId = nil
    registeredToken = nil
    if unregister, let token, let api = store?.api, let scope = store?.scope, api.token != nil {
      let _: EmptyResponse? = try? await api.write(
        "/native/live-activity", ["deviceId": Self.deviceId(for: scope), "token": token], method: "DELETE")
    }
    for activity in activities { await activity.end(content: nil, dismissalPolicy: .immediate) }
  }
  private func scheduleStatusRead(for scope: String) {
    guard let store, !store.suspended, !store.sessionExpired, store.scope == scope,
      let api = store.api, api.token != nil,
      runningHandles.contains(where: { $0.scope == scope })
    else { return }
    let elapsed = lastStatusReadAt.map { now().timeIntervalSince($0) } ?? Self.statusReadThrottle
    if elapsed >= Self.statusReadThrottle {
      scheduledStatusRead?.cancel()
      scheduledStatusRead = Task { [weak self] in
        await self?.refreshRunningActivity(scope: scope, allowBackground: false)
        self?.scheduledStatusRead = nil
      }
    } else if scheduledStatusRead == nil {
      let remaining = Self.statusReadThrottle - elapsed
      scheduledStatusRead = Task { [weak self] in
        try? await Task.sleep(for: .seconds(remaining))
        guard let self, !Task.isCancelled else { return }
        await self.refreshRunningActivity(scope: scope, allowBackground: false)
        self.scheduledStatusRead = nil
      }
    }
  }
  private func refreshRunningActivity(scope: String, allowBackground: Bool) async {
    guard let store, !store.sessionExpired,
      allowBackground || !store.suspended,
      let api = store.api, let token = api.token, store.scope == scope,
      let activity = runningHandles.first(where: { $0.scope == scope })
    else { return }
    lastStatusReadAt = now()
    guard let status: LiveActivityStatus = try? await api.get(statePath(scope: scope)),
      !store.sessionExpired, token == api.token, scope == store.scope,
      allowBackground || !store.suspended,
      status.available, activity.isLive
    else { return }
    let state = seeded(status.state)
    if state.activeCount > 0 {
      await activity.update(content: content(state))
    } else {
      // Ends the same way the server's end push does, in case that push never arrives.
      await activity.end(
        content: ActivityContent(state: state, staleDate: nil),
        dismissalPolicy: .after(now().addingTimeInterval(5 * 60))
      )
    }
  }
  /// One activity per device, for the signed-in account. Others end now.
  private func keepOne(scope: String) -> LiveActivityHandle? {
    let candidates = runningHandles
    let kept = candidates.first { $0.scope == scope }
    for activity in candidates where activity.id != kept?.id {
      Task { await activity.end(content: nil, dismissalPolicy: .immediate) }
    }
    if let system = kept as? SystemLiveActivityHandle { observe(system.activity) }
    return kept
  }
  /// Updates the account's activity, or starts one. The check and the request run without a
  /// suspension point between them, so overlapping calls cannot start two.
  func show(_ state: AssistantActivityState, scope: String) async {
    if let activity = keepOne(scope: scope) {
      await activity.update(content: content(state))
      await register(activity)
    } else {
      start(state, scope: scope)
    }
  }
  private func start(_ state: AssistantActivityState, scope: String) {
    let attributes = AssistantsActivityAttributes(scope: scope)
    let activity: Live
    do {
      activity = try Live.request(attributes: attributes, content: content(state), pushType: .token)
    } catch {
      // Without a push entitlement (unsigned simulator builds) the activity still follows the
      // foreground app and then goes stale honestly.
      guard let local = try? Live.request(attributes: attributes, content: content(state), pushType: nil) else { return }
      activity = local
    }
    observe(activity)
  }
  /// Registers each token as iOS provides it, and unregisters when the activity goes away.
  private func observe(_ activity: Live) {
    guard observed.insert(activity.id).inserted else { return }
    Task { [weak self] in
      for await data in activity.pushTokenUpdates {
        guard let self else { return }
        await self.register(SystemLiveActivityHandle(activity), token: data)
      }
    }
    Task { [weak self] in
      for await state in activity.activityStateUpdates where state == .ended || state == .dismissed {
        guard let self else { return }
        self.observed.remove(activity.id)
        if self.registeredActivityId == activity.id {
          let token = self.registeredToken
          self.registeredActivityId = nil
          self.registeredToken = nil
          if let token, let api = self.store?.api, self.store?.scope == activity.attributes.scope, api.token != nil {
            let _: EmptyResponse? = try? await api.write(
              "/native/live-activity", ["deviceId": Self.deviceId(for: activity.attributes.scope), "token": token], method: "DELETE")
          }
        }
        return
      }
    }
  }
  /// The sign-in that registers an activity of `scope`. Woken in the background for an activity
  /// the server started, the store has no account yet, so the saved Keychain sign-in registers it
  /// and names the activity's scope for the server to check.
  private func client(for scope: String) -> (api: APIClient, background: Bool)? {
    if let store, let current = store.scope {
      guard current == scope, let api = store.api, api.token != nil else { return nil }
      return (api, false)
    }
    guard savedScope() == scope else { return nil }
    return backgroundClient().map { ($0, true) }
  }
  /// The same saved sign-in a notification action uses after a background launch.
  var backgroundClient: @MainActor () -> APIClient? = { NotificationController.shared.actionClient() }
  private func register(_ activity: LiveActivityHandle, token: Data? = nil) async {
    let scope = activity.scope
    guard let data = token ?? activity.pushTokenData, let client = client(for: scope),
      activity.isLive
    else { return }
    let (api, background) = client
    let botIds = background ? [] : unregisteredBotIds
    let hexToken = data.map { String(format: "%02x", $0) }.joined()
    if registeredActivityId == activity.id, registeredToken == hexToken, botIds.isEmpty {
      return
    }
    let body = LiveActivityRegistration(
      deviceId: Self.deviceId(for: scope), token: hexToken, botIds: botIds,
      scope: background ? scope : nil)
    do {
      let _: EmptyResponse = try await api.write("/native/live-activity", body, method: "PUT")
      guard store?.scope == nil || store?.scope == scope, activity.isLive else {
        let _: EmptyResponse? = try? await api.write(
          "/native/live-activity", ["deviceId": body.deviceId, "token": body.token], method: "DELETE")
        return
      }
      registeredActivityId = activity.id
      registeredToken = body.token
      for botId in botIds { unregisteredSends[botId] = nil }
    } catch let error as APIError where background && error.status == 400 {
      // The server started this activity for an account other than the one signed in here now.
      await activity.end(content: nil, dismissalPolicy: .immediate)
    } catch {}
  }
  /// Lets the server start this device's activity. Sent once per launch, account and token, so a
  /// server that lost the token learns it again the next time the app opens.
  private func registerStartToken() async {
    guard #available(iOS 18.0, *) else { return }
    // The stream may not repeat a token it already gave an earlier launch; ActivityKit keeps the current one.
    if startToken == nil, let current = Live.pushToStartToken { startToken = current.map { String(format: "%02x", $0) }.joined() }
    guard let token = startToken, let store, let api = store.api, api.token != nil, let scope = store.scope, systemAllowed
    else { return }
    if let registeredStart, registeredStart.scope == scope, registeredStart.token == token { return }
    let body = LiveActivityStartRegistration(deviceId: Self.deviceId(for: scope), token: token, scope: scope)
    do {
      let _: EmptyResponse = try await api.write("/native/live-activity/start", body, method: "PUT")
      if store.scope == scope, startToken == token { registeredStart = (scope, token) }
    } catch {}
  }
  /// Live Activities turned off in iOS Settings: the server stops trying to start them here.
  private func unregisterStartToken() async {
    guard let registered = registeredStart, let store, let api = store.api, api.token != nil, store.scope == registered.scope else { return }
    registeredStart = nil
    let _: EmptyResponse? = try? await api.write(
      "/native/live-activity/start", ["deviceId": Self.deviceId(for: registered.scope)], method: "DELETE")
  }
}
