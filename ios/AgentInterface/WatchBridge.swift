import Foundation
import UIKit
import UserNotifications
import WatchConnectivity

/// Authoritative context queued for delivery to Apple Watch. Codable + `Sendable` so a pending
/// sign-out clear survives app termination before `WCSession` activates.
enum WatchContext: Codable, Equatable, Sendable {
  case signedOut
  case snapshot(Data)

  var dictionary: [String: Any] {
    switch self {
    case .signedOut:
      [WatchPayload.signedOutKey: true]
    case .snapshot(let data):
      [WatchPayload.snapshotKey: data, WatchPayload.signedOutKey: false]
    }
  }
}

/// Injectable `WCSession` transport so unit tests verify Watch snapshot sync, inactive-session
/// replay, sign-out clearing, scope enforcement, and action deduplication without a paired Watch.
@MainActor protocol WatchTransport: AnyObject {
  var isSupported: Bool { get }
  var isSignInUnreadable: Bool { get }
  func activate(delegate: @escaping @MainActor ([String: Any]) async -> [String: Any])
  func updateApplicationContext(_ context: [String: Any])
}

extension WatchTransport {
  var isSignInUnreadable: Bool { false }
}

@MainActor final class SystemWatchTransport: NSObject, WatchTransport, WCSessionDelegate {
  private static let pendingKey = "native.watch.pendingContext"
  private var onMessage: (@MainActor ([String: Any]) async -> [String: Any])?
  private let defaults: UserDefaults
  private let savedScope: @MainActor () -> String?
  private let signInUnreadable: @MainActor () -> Bool
  private var pendingContext: WatchContext? {
    didSet { persistPendingContext() }
  }

  init(
    defaults: UserDefaults = .standard,
    savedScope: @escaping @MainActor () -> String? = { WatchBridge.credentialBackedSavedScope() },
    signInUnreadable: @escaping @MainActor () -> Bool = { SavedSignInAccess().unreadable(host: ServerAddressStore().read()) }
  ) {
    self.defaults = defaults
    self.savedScope = savedScope
    self.signInUnreadable = signInUnreadable
    super.init()
    if let data = defaults.data(forKey: Self.pendingKey),
      let decoded = try? JSONDecoder().decode(WatchContext.self, from: data)
    {
      self.pendingContext = decoded
    }
  }

  private func persistPendingContext() {
    if let pendingContext, let encoded = try? JSONEncoder().encode(pendingContext) {
      defaults.set(encoded, forKey: Self.pendingKey)
    } else {
      defaults.removeObject(forKey: Self.pendingKey)
    }
  }

  var isSupported: Bool { WCSession.isSupported() }
  var isSignInUnreadable: Bool { signInUnreadable() }

  func activate(delegate: @escaping @MainActor ([String: Any]) async -> [String: Any]) {
    onMessage = delegate
    guard WCSession.isSupported() else { return }
    let session = WCSession.default
    session.delegate = self
    session.activate()
    flushPendingContext(on: session)
  }

  func updateApplicationContext(_ context: [String: Any]) {
    if context[WatchPayload.signedOutKey] as? Bool == true {
      pendingContext = .signedOut
    } else if let data = context[WatchPayload.snapshotKey] as? Data {
      pendingContext = .snapshot(data)
    }
    guard WCSession.isSupported() else { return }
    flushPendingContext(on: WCSession.default)
  }

  /// Resolves the context that should be pushed when `WCSession` activates: a persisted snapshot
  /// is replayed ONLY when its account scope still matches the current signed-in scope; otherwise
  /// any stale snapshot is replaced by an authoritative `.signedOut` clear.
  func authoritativeContextToFlush() -> WatchContext? {
    // A sign-out asked for goes as it is. Before the first unlock nothing else can be judged, and
    // reading it as signed out would clear the Watch.
    if pendingContext == .signedOut { return .signedOut }
    if signInUnreadable() { return nil }
    let currentScope = savedScope()
    if let pendingContext {
      switch pendingContext {
      case .signedOut:
        return .signedOut
      case .snapshot(let data):
        guard let currentScope,
          let snapshot = try? JSONDecoder().decode(WidgetSnapshot.self, from: data),
          snapshot.scope == currentScope
        else {
          self.pendingContext = .signedOut
          return .signedOut
        }
        return .snapshot(data)
      }
    }
    if currentScope == nil { return .signedOut }
    return nil
  }

  private func flushPendingContext(on session: WCSession) {
    // The session first: without a paired Watch running the app there is nothing to deliver, so the
    // saved sign-in is not looked up on every publish. A snapshot kept meanwhile is checked when it can go.
    guard session.activationState == .activated,
      session.isPaired,
      session.isWatchAppInstalled,
      let pending = authoritativeContextToFlush()
    else { return }
    do {
      try session.updateApplicationContext(pending.dictionary)
      pendingContext = nil
    } catch {
      // Retain pendingContext on disk so the next activation/watch-state change retries.
      pendingContext = pending
    }
  }

  nonisolated func session(_ session: WCSession, activationDidCompleteWith activationState: WCSessionActivationState, error: Error?) {
    Task { @MainActor [weak self] in
      self?.flushPendingContext(on: WCSession.default)
    }
  }
  nonisolated func sessionWatchStateDidChange(_ session: WCSession) {
    Task { @MainActor [weak self] in
      self?.flushPendingContext(on: WCSession.default)
    }
  }
  nonisolated func sessionDidBecomeInactive(_ session: WCSession) {}
  nonisolated func sessionDidDeactivate(_ session: WCSession) { session.activate() }

  nonisolated func session(_ session: WCSession, didReceiveMessage message: [String: Any], replyHandler: @escaping ([String: Any]) -> Void) {
    let actionData = message[WatchPayload.actionKey] as? Data
    let reply = SentReply(replyHandler)
    Task { @MainActor [weak self] in
      let payload: [String: Any] = actionData.map { [WatchPayload.actionKey: $0] } ?? [:]
      let response = await self?.onMessage?(payload) ?? ["ok": false, "error": "WildBots is unavailable."]
      reply.send(response)
    }
  }

  nonisolated func session(_ session: WCSession, didReceiveUserInfo userInfo: [String: Any]) {
    let actionData = userInfo[WatchPayload.actionKey] as? Data
    Task { @MainActor [weak self] in
      let payload: [String: Any] = actionData.map { [WatchPayload.actionKey: $0] } ?? [:]
      _ = await self?.onMessage?(payload)
    }
  }
}

/// Wraps WatchConnectivity's reply callback so it crosses safely to the main actor in Swift 6.
private final class SentReply: @unchecked Sendable {
  private let handler: ([String: Any]) -> Void
  init(_ handler: @escaping ([String: Any]) -> Void) { self.handler = handler }
  func send(_ response: [String: Any]) { handler(response) }
}

/// Bridges the iPhone app to the Apple Watch companion over `WatchConnectivity`.
/// Strict security boundaries:
/// - Never transmits sign-in tokens, Keychain credentials, or vault secrets to Watch.
/// - Sends only the non-secret `WidgetSnapshot` scoped to the active account.
/// - Immediately clears Watch state on sign-out or account change (and replays if session activates later).
/// - Verifies `action.scope == signedInScope` on every incoming Watch command.
/// - Deduplicates `WatchAction.id` across `sendMessage` and `transferUserInfo` fallbacks.
@MainActor final class WatchBridge {
  static let shared = WatchBridge()

  weak var store: AppStore?
  var transport: WatchTransport
  var defaults: UserDefaults
  /// Monotonic counter bumped ONLY on account boundaries (sign-out or switching to a different scope),
  /// NOT on same-scope refreshes, so `BackgroundRefresh.refreshWidgets()` calling `sync(latest)`
  /// never makes a Watch `.refresh` fail with "Account changed".
  private var accountEpoch: UInt64 = 0
  private var lastSyncedScope: String?
  /// The snapshot last handed to the transport, or nil after a sign-out clear.
  private var lastSent: WidgetSnapshot?
  /// In-flight non-refresh Watch actions keyed by `WatchAction.id`, so a `transferUserInfo` fallback
  /// arriving while the original `sendMessage` is still suspended joins the same result without running twice.
  private var inFlightActions: [UUID: Task<WatchActionReply, Never>] = [:]

  private struct WatchActionReply: Sendable {
    var ok: Bool
    var message: String
    var dictionary: [String: Any] {
      ok ? ["ok": true, "message": message] : ["ok": false, "error": message]
    }
  }

  /// Injectable handlers for unit testing without hitting real system services.
  var actHandler: @MainActor (ActivityAction) async -> ActivityActionResult = {
    await NotificationController.shared.performAction($0)
  }
  var declineHandler: (@MainActor (String, String, String, String) async -> ActivityActionResult)?
  var openHandler: @MainActor (URL) async -> Void = { await NotificationController.shared.open($0) }
  var isForegroundActive: @MainActor () -> Bool = { UIApplication.shared.applicationState == .active }
  var notifyReview: @MainActor (String) async -> Void = { botId in
    let content = UNMutableNotificationContent()
    content.title = "Review in WildBots"
    content.body = "Tap to open the assistant chat on iPhone."
    content.sound = .default
    content.userInfo = ["url": "/?bot=\(APIClient.component(botId))"]
    let request = UNNotificationRequest(identifier: "watch-review-\(botId)", content: content, trigger: nil)
    try? await UNUserNotificationCenter.current().add(request)
  }
  var refreshHandler: @MainActor () async -> WidgetSnapshot? = {
    _ = await BackgroundRefresh.refreshWidgets()
    guard WatchBridge.credentialBackedSavedScope() != nil else { return nil }
    return WidgetSnapshotStore.read(from: BackgroundRefresh.snapshotURL)
  }
  /// Production credential matcher: verifies `client` holds a live token, that the base64url
  /// encoded `scope` decodes to `<client.baseURL>|...`, and that any saved token expiry timestamp
  /// for that server has not passed.
  static func scopeMatchesCredential(
    _ scope: String,
    client: APIClient?,
    defaults: UserDefaults = .standard,
    now: Date = Date()
  ) -> Bool {
    guard let client else { return false }
    return scopeMatchesCredential(scope, server: client.baseURL, hasToken: client.token != nil, defaults: defaults, now: now)
  }
  /// The same rule without a client: a token held for `server`, a scope naming that server, and no
  /// saved expiry already past.
  static func scopeMatchesCredential(
    _ scope: String,
    server: URL,
    hasToken: Bool,
    defaults: UserDefaults = .standard,
    now: Date = Date()
  ) -> Bool {
    guard hasToken, AppStore.scope(scope, matchesServer: server) else { return false }
    if let expiryRaw = defaults.string(forKey: DeviceDefaults.expiry(server)),
      let expiresAt = ServerDate.parse(expiryRaw),
      expiresAt <= now
    {
      return false
    }
    return true
  }
  /// Whether the saved server's Keychain sign-in backs `scope`, as `scopeMatchesCredential` judges an
  /// action client for it, read straight from the Keychain: building a client to ask would open a
  /// `URLSession` on every Watch publish and never close it.
  static func savedCredentialMatches(
    _ scope: String,
    defaults: UserDefaults = .standard,
    now: Date = Date(),
    token: (String) -> String? = { SecureToken.read(host: $0) }
  ) -> Bool {
    guard let server = try? ConnectionAddress.parse(ServerAddressStore(defaults: defaults).read()),
      // Another server's scope never matches, so its Keychain item is not read.
      AppStore.scope(scope, matchesServer: server)
    else { return false }
    return scopeMatchesCredential(scope, server: server, hasToken: token(server.absoluteString) != nil, defaults: defaults, now: now)
  }

  /// Resolves `DeviceDefaults.signedInScope` ONLY when a live Keychain credential still exists for
  /// that scope's server, preventing expired sessions (which delete the Keychain token while
  /// retaining `signedInScope`) from replaying snapshots or serving cold Watch refreshes.
  static func credentialBackedSavedScope(
    defaults: UserDefaults = .standard,
    hasCredential: (@MainActor (String) -> Bool)? = nil
  ) -> String? {
    guard let scope = defaults.string(forKey: DeviceDefaults.signedInScope), !scope.isEmpty else { return nil }
    let check = hasCredential ?? { candidate in WatchBridge.savedCredentialMatches(candidate, defaults: defaults) }
    return check(scope) ? scope : nil
  }

  var savedScope: @MainActor () -> String? = { WatchBridge.credentialBackedSavedScope() }

  private func activeAuthenticatedScope() -> String? {
    if let store {
      if store.signingIn || store.sessionExpired { return nil }
      if let scope = store.scope {
        return WatchBridge.scopeMatchesCredential(scope, client: store.api) ? scope : nil
      }
    }
    return savedScope()
  }

  private static let dedupKey = "native.watch.handledActions"
  private static let dedupTTL: TimeInterval = 15 * 60
  private static let dedupLimit = 128

  private struct HandledAction: Codable {
    var id: UUID
    var ok: Bool
    var message: String
    var at: Date
  }

  init(transport: WatchTransport = SystemWatchTransport(), defaults: UserDefaults = .standard) {
    self.transport = transport
    self.defaults = defaults
  }

  func start() {
    guard transport.isSupported else { return }
    transport.activate { [weak self] message in
      guard let self else { return ["ok": false, "error": "WildBots is unavailable."] }
      return await self.handle(rawMessage: message)
    }
  }

  /// Pushes the latest non-secret snapshot to Watch, or wipes Watch state when `snapshot` is nil.
  func sync(_ snapshot: WidgetSnapshot?) {
    if let snapshot {
      if let previous = lastSyncedScope, previous != snapshot.scope {
        accountEpoch &+= 1
      }
      lastSyncedScope = snapshot.scope
    } else {
      accountEpoch &+= 1
      lastSyncedScope = nil
    }
    guard transport.isSupported else { return }
    guard let snapshot else {
      // A sign-out always goes out, however often it repeats.
      lastSent = nil
      transport.updateApplicationContext([WatchPayload.signedOutKey: true])
      return
    }
    // The same assistants as last sent, newer only in time: the widgets' own rewrite rule, so an
    // unchanged roster is not encoded, persisted and handed to WatchConnectivity on every poll.
    if var previous = lastSent, snapshot.generatedAt.timeIntervalSince(previous.generatedAt) < WidgetSnapshotStore.rewriteAge {
      previous.generatedAt = snapshot.generatedAt
      if previous == snapshot { return }
    }
    guard let data = try? JSONEncoder().encode(snapshot) else {
      lastSent = nil
      transport.updateApplicationContext([WatchPayload.signedOutKey: true])
      return
    }
    lastSent = snapshot
    transport.updateApplicationContext([WatchPayload.snapshotKey: data, WatchPayload.signedOutKey: false])
  }

  private func previousOutcome(for actionId: UUID, now: Date) -> HandledAction? {
    guard let data = defaults.data(forKey: Self.dedupKey),
      let list = try? JSONDecoder().decode([HandledAction].self, from: data)
    else { return nil }
    return list.first { $0.id == actionId && now.timeIntervalSince($0.at) <= Self.dedupTTL }
  }

  private func recordOutcome(id: UUID, ok: Bool, message: String, now: Date) {
    var list: [HandledAction] = []
    if let data = defaults.data(forKey: Self.dedupKey),
      let decoded = try? JSONDecoder().decode([HandledAction].self, from: data)
    {
      list = decoded.filter { now.timeIntervalSince($0.at) <= Self.dedupTTL && $0.id != id }
    }
    list.append(HandledAction(id: id, ok: ok, message: message, at: now))
    if list.count > Self.dedupLimit {
      list = Array(list.suffix(Self.dedupLimit))
    }
    if let encoded = try? JSONEncoder().encode(list) {
      defaults.set(encoded, forKey: Self.dedupKey)
    }
  }

  private func currentSavedSnapshot() -> WidgetSnapshot? {
    let url = store != nil ? store?.widgetSnapshotURL : BackgroundRefresh.snapshotURL
    return WidgetSnapshotStore.read(from: url)
  }

  func handle(rawMessage: [String: Any], now: Date = Date()) async -> [String: Any] {
    guard let data = rawMessage[WatchPayload.actionKey] as? Data,
      let action = try? JSONDecoder().decode(WatchAction.self, from: data)
    else {
      return ["ok": false, "error": "Unrecognized Watch request."]
    }
    if store?.signingIn == true {
      return ["ok": false, "error": "Finish signing in on iPhone."]
    }
    let activeScope = activeAuthenticatedScope()
    guard let activeScope else {
      if store?.awaitingUnlock == true || transport.isSignInUnreadable {
        return ["ok": false, "error": "Unlock your iPhone and try again."]
      }
      sync(nil)
      return ["ok": false, "error": "Sign in to this account on iPhone first."]
    }
    guard activeScope == action.scope else {
      if let current = currentSavedSnapshot(), current.scope == activeScope {
        lastSent = nil
        sync(current)
      } else {
        sync(nil)
      }
      return ["ok": false, "error": "Sign in to this account on iPhone first."]
    }
    if case .refresh = action.kind {
      // Seed `lastSyncedScope` on cold background launch so the refresh handler's own same-scope
      // `sync(latest)` does not bump `accountEpoch`, while any sign-out or switch to another scope
      // still bumps `accountEpoch` and invalidates this reply.
      if lastSyncedScope != activeScope {
        lastSyncedScope = activeScope
      }
      let startEpoch = accountEpoch
      let latest = await refreshHandler()
      // Reject stale refresh replies if sign-out or account change occurred while awaiting.
      let currentScope = activeAuthenticatedScope()
      guard accountEpoch == startEpoch, currentScope == activeScope else {
        if currentScope == nil { sync(nil) }
        return ["ok": false, "error": "Account changed while refreshing."]
      }
      guard let latest, latest.scope == activeScope else {
        sync(nil)
        return ["ok": false, "error": "Sign in to this account on iPhone first."]
      }
      sync(latest)
      if let encoded = try? JSONEncoder().encode(latest) {
        return ["ok": true, WatchPayload.snapshotKey: encoded]
      }
      return ["ok": true]
    }
    if let prior = previousOutcome(for: action.id, now: now) {
      return prior.ok
        ? ["ok": true, "message": prior.message]
        : ["ok": false, "error": prior.message]
    }
    if let running = inFlightActions[action.id] {
      return (await running.value).dictionary
    }
    let task = Task<WatchActionReply, Never> { @MainActor in
      await self.executeAction(action, activeScope: activeScope, now: now)
    }
    inFlightActions[action.id] = task
    let reply = await task.value
    inFlightActions.removeValue(forKey: action.id)
    return reply.dictionary
  }

  private func executeAction(_ action: WatchAction, activeScope: String, now: Date) async -> WatchActionReply {
    switch action.kind {
    case .stop(let botId, let name, let runId):
      guard !runId.isEmpty else {
        return WatchActionReply(ok: false, message: "Run details are unavailable. Refresh on Watch first.")
      }
      let result = await actHandler(ActivityAction(kind: .stop, botId: botId, scope: activeScope, name: name, runId: runId))
      recordOutcome(id: action.id, ok: result.ok, message: result.message, now: now)
      return WatchActionReply(ok: result.ok, message: result.message)

    case .decline(let botId, let name, let approvalId):
      if !approvalId.isEmpty {
        let result: ActivityActionResult
        if let declineHandler {
          result = await declineHandler(botId, name, approvalId, activeScope)
        } else {
          result = await declineConfirmation(botId: botId, name: name, confirmationId: approvalId, scope: activeScope)
        }
        if result.ok {
          recordOutcome(id: action.id, ok: true, message: result.message, now: now)
          return WatchActionReply(ok: true, message: result.message)
        }
        await openHandler(DeepLink.bot(botId))
        if !isForegroundActive() {
          await notifyReview(botId)
        }
        recordOutcome(id: action.id, ok: false, message: result.message, now: now)
        return WatchActionReply(ok: false, message: result.message)
      }
      await openHandler(DeepLink.bot(botId))
      let msg: String
      if isForegroundActive() {
        msg = "Opened on iPhone."
      } else {
        await notifyReview(botId)
        msg = "Open WildBots on iPhone to review."
      }
      recordOutcome(id: action.id, ok: false, message: msg, now: now)
      return WatchActionReply(ok: false, message: msg)

    case .review(let botId):
      await openHandler(DeepLink.bot(botId))
      let msg: String
      if isForegroundActive() {
        msg = "Opened on iPhone."
      } else {
        await notifyReview(botId)
        msg = "Open WildBots on iPhone to review."
      }
      recordOutcome(id: action.id, ok: true, message: msg, now: now)
      return WatchActionReply(ok: true, message: msg)

    case .queueDraft(let botId, let text):
      let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !trimmed.isEmpty else { return WatchActionReply(ok: false, message: "Draft text is empty.") }
      guard trimmed.utf16.count <= AppStore.maxMessageLength else {
        return WatchActionReply(ok: false, message: "Draft exceeds the 50,000 character limit.")
      }
      let addition = DraftAddition(
        id: action.id,
        source: .watch,
        botId: botId,
        text: trimmed,
        scope: activeScope,
        at: now,
        opens: false
      )
      guard let store, store.scope != nil else {
        let saved = AppStore.appendSavedAddition(addition)
        let msg = saved ? "Draft queued for review on iPhone." : "Could not save draft on iPhone."
        if saved { recordOutcome(id: action.id, ok: true, message: msg, now: now) }
        return WatchActionReply(ok: saved, message: msg)
      }
      if store.bootstrap != nil, store.knownBot(botId) == nil {
        return WatchActionReply(ok: false, message: "That assistant is no longer available.")
      }
      let held = store.hold(addition)
      let msg = held ? "Draft queued for review on iPhone." : "Account changed before the draft could be queued."
      if held { recordOutcome(id: action.id, ok: true, message: msg, now: now) }
      return WatchActionReply(ok: held, message: msg)

    case .refresh:
      return WatchActionReply(ok: false, message: "Refresh is handled directly.")
    }
  }

  /// Declines a pending action confirmation via `POST /api/bots/:id/confirmations/:confirmationId`.
  /// Declining never requires biometric unlock.
  func declineConfirmation(
    botId: String,
    name: String,
    confirmationId: String,
    scope: String
  ) async -> ActivityActionResult {
    struct DeclineBody: Encodable { var decision = "declined" }
    guard activeAuthenticatedScope() == scope else {
      return ActivityActionResult(ok: false, message: "Sign in to this account on iPhone first.")
    }
    let client: APIClient?
    let mounted: Bool
    if let store, store.scope == scope, let api = store.api, api.token != nil {
      client = api
      mounted = true
    } else if let cold = NotificationController.shared.actionClient(),
      WatchBridge.scopeMatchesCredential(scope, client: cold, defaults: defaults)
    {
      client = cold
      mounted = false
    } else {
      client = nil
      mounted = false
    }
    guard let api = client, let token = api.token else {
      return ActivityActionResult(ok: false, message: "Sign in to this account on iPhone first.")
    }
    do {
      let _: EmptyResponse = try await api.write(
        "/bots/\(APIClient.component(botId))/confirmations/\(APIClient.component(confirmationId))",
        DeclineBody()
      )
      return ActivityActionResult(ok: true, message: "Declined for \(name).")
    } catch let error as APIError where error.isSessionExpired {
      if mounted, let store {
        store.handleSessionExpiryIfCurrent(error, client: api, token: token)
      } else {
        BackgroundRefresh.handleColdSessionExpiry(error, client: api, token: token)
      }
      return ActivityActionResult(ok: false, message: error.message)
    } catch {
      let message = error.localizedDescription.isEmpty
        ? "Could not decline for \(name). Open WildBots on iPhone to review."
        : error.localizedDescription
      return ActivityActionResult(ok: false, message: message)
    }
  }
}
