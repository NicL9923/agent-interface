import BackgroundTasks
import UIKit
import WatchConnectivity
import WidgetKit

/// Active run IDs and pending approval/confirmation IDs fetched from existing server endpoints
/// to enrich lean bootstrap snapshots without altering server schemas.
struct WidgetLiveMetadata: Equatable, Sendable {
  var activeRuns: [String: String] = [:]
  var pendingApprovals: [String: String] = [:]
}

/// Keeps the widgets' snapshot current while the app is closed. The server wakes the app with a
/// background push when what the widgets show changes, and iOS runs a refresh task now and then.
/// Either way the app reads the household with its own sign-in and rewrites the snapshot; the
/// widget extension still never holds a token. iOS decides when, and may skip both, so widgets keep
/// saying "Open WildBots to refresh" once the snapshot is 30 minutes old.
@MainActor enum BackgroundRefresh {
  nonisolated static let taskIdentifier = "dev.agentinterface.ios.widgets"
  /// The earliest iOS may run the next refresh task. It usually waits longer.
  static let interval: TimeInterval = 15 * 60
  /// The saved server and Keychain sign-in, as a notification action uses after a background launch.
  static var client: @MainActor () -> APIClient? = { NotificationController.shared.actionClient() }
  static var snapshotURL: URL? = WidgetSnapshotStore.defaultURL
  /// System surfaces cleared directly when a cold background refresh or cold action receives
  /// `401 session_expired` with no `AppStore` window mounted. Unit tests leave real system/App
  /// Group stores untouched unless explicitly injected.
  static var spotlight: AssistantSpotlight? = ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] == nil ? .system : nil
  static var senderAvatars: SenderAvatars? = ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] == nil ? SenderAvatars(root: NotificationSenders.root) : nil
  static var prefetchRoot: URL? = ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] == nil ? NotificationPrefetchStore.root : nil
  static var watchBridge: WatchBridge = .shared
  /// Whether a paired Apple Watch may run the app, which a background read keeps current too. Before
  /// the session finishes activating nothing is known, so it counts as yes.
  static var watchMayListen: @MainActor () -> Bool = {
    guard WCSession.isSupported() else { return false }
    let session = WCSession.default
    guard session.activationState == .activated else { return true }
    return session.isPaired && session.isWatchAppInstalled
  }
  /// Whether Critical Alarms escalate waiting assistants for the saved account, which a background read does.
  static var alarmsOn: @MainActor () -> Bool = {
    CriticalAlarmManager.shared.isEnabled(for: UserDefaults.standard.string(forKey: DeviceDefaults.signedInScope))
  }
  /// Whether a read while the app is closed serves anyone: a widget on screen, a Watch, or Critical
  /// Alarms. Without any of them the refresh task is not asked for and a widget push is not read, so
  /// the app is not woken to write news nobody sees. Spotlight, Quick Actions and sender pictures
  /// follow the open app's bootstrap and are not affected.
  static var wanted: Bool { InstalledWidgets.present || watchMayListen() || alarmsOn() }

  /// Authoritative cold/background session-expiry teardown shared by `BackgroundRefresh` and
  /// cold `actionClient()` actions (Shortcuts, Watch, Widgets) when no window is mounted.
  static func handleColdSessionExpiry(_ error: APIError, client: APIClient, token: String?) {
    guard error.isSessionExpired, let token else { return }
    // Require an authoritative match against the CURRENT active origin and credential (from an
    // attached `AppStore` or `Self.client()`), never falling back to a detached client from an
    // earlier server so a late 401 from server A can never wipe server B's shared state.
    if let store = watchBridge.store, let activeAPI = store.api {
      guard activeAPI.baseURL == client.baseURL, activeAPI.token == token else { return }
    } else if let current = Self.client() {
      guard current.baseURL == client.baseURL, current.token == token else { return }
      current.token = nil
    } else {
      return
    }
    try? SecureToken.save(nil, host: client.baseURL.absoluteString)
    OfflineLibrary.removeOriginDirectory(origin: client.baseURL.absoluteString)
    client.token = nil
    if WidgetSnapshotStore.write(nil, to: snapshotURL) { WidgetCenter.shared.reloadAllTimelines() }
    RoutineSnapshotStore.write(nil)
    watchBridge.sync(nil)
    QuickActions.sync(nil)
    CriticalAlarmManager.shared.cancelAll()
    BiometricGate.shared.lock()
    spotlight?.sync(nil)
    senderAvatars?.sync(account: nil, bots: [])
    if let prefetchRoot { NotificationPrefetchStore.clear(root: prefetchRoot) }
    AuthenticatedImage.clearCaches()
    Task { await LiveActivityController.shared.endAll(unregister: false) }
    if let store = watchBridge.store, store.api?.baseURL == client.baseURL, store.api?.token == token {
      store.report(error)
    }
  }
  /// One read at a time: a push and the refresh task can arrive together.
  private static var running: Task<Bool, Never>?

  /// Whether a background push asks for this.
  nonisolated static func requested(by userInfo: [AnyHashable: Any]) -> Bool {
    (userInfo["refresh"] as? [String])?.contains("widgets") == true
  }

  /// Reads the household and rewrites the snapshot. Returns whether it read anything new enough to write.
  @discardableResult static func refreshWidgets(at now: @escaping @MainActor () -> Date = Date.init) async -> Bool {
    if let running { return await running.value }
    let task = Task { await read(at: now) }
    running = task
    defer { running = nil }
    return await task.value
  }
  /// Refreshes, waiting no longer than `patience`. A slower read carries on and writes when it finishes.
  static func refreshWidgets(waitingAtMost patience: Duration) async {
    await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
      let first = FirstFinish(continuation)
      Task { @MainActor in await refreshWidgets(); first.finish() }
      Task { @MainActor in try? await Task.sleep(for: patience); first.finish() }
    }
  }
  /// Stops a read in flight, as when iOS ends the refresh task's time.
  static func cancel() { running?.cancel() }
  private static func read(at now: @MainActor () -> Date) async -> Bool {
    guard let api = client(), let token = api.token else { return false }
    // The roster is at least this old. A snapshot written since, such as by the app opening meanwhile,
    // is newer and stays.
    let started = now()
    let startEpoch = CriticalAlarmManager.shared.currentEpoch
    do {
      let bootstrap: Bootstrap = try await api.get("/bootstrap?roster=lean")
      // An outage, or an unconfirmed roster (`servedFromCache`), keeps the last good snapshot, as the open
      // app does.
      guard !Task.isCancelled, !bootstrap.servedFromCache else { return false }
      // Signed out or into another account while this read was out: it is not theirs to show.
      guard let current = client(), current.baseURL == api.baseURL, current.token == token else { return false }
      let scope = AppStore.scope(server: api.baseURL, userId: bootstrap.user.id)
      let stored = WidgetSnapshotStore.read(from: snapshotURL)
      if let stored, stored.generatedAt > started { return false }
      // Fetch active runIds (`GET /bots/:id/conversation?turns=0&compactTools=1`) for working bots
      // and pending confirmation IDs (`GET /confirmations`) for waiting/blocked bots.
      // `GET /native/live-activity` omits both fields, so we read the existing endpoints that carry them.
      let priorForScope = stored?.scope == scope ? stored : nil
      let fetched = await fetchLiveMetadata(for: bootstrap, using: api, prior: priorForScope, scope: scope)
      guard !Task.isCancelled else { return false }
      if let expired = fetched.sessionExpired {
        handleColdSessionExpiry(expired, client: api, token: token)
        return false
      }
      // Re-verify sign-in and freshness after auxiliary reads so a sign-out or newer open-app snapshot wins.
      guard let current = client(), current.baseURL == api.baseURL, current.token == token else { return false }
      if let latestStored = WidgetSnapshotStore.read(from: snapshotURL), latestStored.generatedAt > started {
        return false
      }
      let snapshot = WidgetSnapshot(
        bootstrap: bootstrap,
        scope: scope,
        at: started,
        activeRuns: fetched.metadata.activeRuns,
        pendingApprovals: fetched.metadata.pendingApprovals
      )
      if WidgetSnapshotStore.write(snapshot, to: snapshotURL) { InstalledWidgets.reloadTimelines() }
      watchBridge.sync(snapshot)
      await CriticalAlarmManager.shared.escalateWaitingBatch(
        snapshot.assistants,
        scope: snapshot.scope,
        expectedEpoch: startEpoch
      )
      return true
    } catch {
      if let apiError = error as? APIError, apiError.isSessionExpired {
        handleColdSessionExpiry(apiError, client: api, token: token)
      }
      return false
    }
  }

  /// Fetches active `runId` values for working bots and pending `action_confirmations` IDs for
  /// waiting/blocked bots using existing server endpoints (no schema changes).
  /// Falls back to same-scope `prior` snapshot IDs ONLY on transient fetch failures — a successful
  /// response with no runId/confirmation clears any stale ID.
  static func fetchLiveMetadata(
    for bootstrap: Bootstrap,
    using api: APIClient,
    prior: WidgetSnapshot?,
    scope: String,
    maxWorkingFetches: Int = 6
  ) async -> (metadata: WidgetLiveMetadata, sessionExpired: APIError?) {
    let pinnedIds = Set(bootstrap.preferences.pinnedAssistants(bootstrap.bots).map(\.id))
    let workingBots = bootstrap.bots
      .filter { $0.activity == .thinking || $0.activity == .working }
      .sorted { lhs, rhs in
        let lp = pinnedIds.contains(lhs.id), rp = pinnedIds.contains(rhs.id)
        if lp != rp { return lp }
        let lt = lhs.lastMessage?.at.flatMap(ServerDate.parse) ?? .distantPast
        let rt = rhs.lastMessage?.at.flatMap(ServerDate.parse) ?? .distantPast
        return lt > rt
      }
      .prefix(maxWorkingFetches)
    let waitingBots = bootstrap.bots.filter { $0.activity == .waiting || $0.activity == .blocked }
    let attentionOrWorkingBots = bootstrap.bots.filter {
      $0.activity == .waiting || $0.activity == .blocked || $0.activity == .thinking || $0.activity == .working
    }
    guard !workingBots.isEmpty || !waitingBots.isEmpty else {
      return (WidgetLiveMetadata(), nil)
    }
    var priorRuns: [String: String] = [:]
    var priorApprovals: [String: String] = [:]
    if let prior, prior.scope == scope {
      for assistant in prior.assistants {
        if assistant.isWorking, let runId = assistant.runId, !runId.isEmpty {
          priorRuns[assistant.id] = runId
        }
        if (assistant.needsAttention || assistant.isWorking), let approvalId = assistant.approvalId, !approvalId.isEmpty {
          priorApprovals[assistant.id] = approvalId
        }
      }
    }
    var metadata = WidgetLiveMetadata()
    var expiredError: APIError?
    if !attentionOrWorkingBots.isEmpty {
      do {
        let response: ConfirmationsResponse = try await api.get("/confirmations")
        for item in response.confirmations where item.status == "pending" && !item.id.isEmpty {
          if metadata.pendingApprovals[item.botId] == nil {
            metadata.pendingApprovals[item.botId] = item.id
          }
        }
      } catch let apiError as APIError where apiError.isSessionExpired {
        return (WidgetLiveMetadata(), apiError)
      } catch is CancellationError {
        return (WidgetLiveMetadata(), nil)
      } catch {
        for bot in attentionOrWorkingBots {
          if let existing = priorApprovals[bot.id] {
            metadata.pendingApprovals[bot.id] = existing
          }
        }
      }
    }
    guard !Task.isCancelled else { return (WidgetLiveMetadata(), nil) }
    if !workingBots.isEmpty {
      struct WorkingResult: Sendable {
        var botId: String
        var runId: String?
        var approvalId: String?
        var succeeded: Bool
        var expired: APIError?
      }
      let workingIds = workingBots.map(\.id)
      let tasks = workingIds.map { botId in
        Task { @MainActor () -> WorkingResult in
          do {
            let conv: Conversation = try await api.get(
              "/bots/\(APIClient.component(botId))/conversation?turns=0&compactTools=1"
            )
            let runId = conv.activity.runId.flatMap { $0.isEmpty ? nil : $0 }
            let approvalId = conv.confirmations?.first(where: { $0.status == "pending" && !$0.id.isEmpty })?.id
            return WorkingResult(botId: botId, runId: runId, approvalId: approvalId, succeeded: true, expired: nil)
          } catch let apiError as APIError where apiError.isSessionExpired {
            return WorkingResult(botId: botId, runId: nil, approvalId: nil, succeeded: false, expired: apiError)
          } catch {
            return WorkingResult(botId: botId, runId: nil, approvalId: nil, succeeded: false, expired: nil)
          }
        }
      }
      var results: [WorkingResult] = []
      results.reserveCapacity(tasks.count)
      for task in tasks {
        results.append(await task.value)
      }
      for result in results {
        if let expired = result.expired {
          expiredError = expired
          break
        }
        if result.succeeded {
          if let runId = result.runId {
            metadata.activeRuns[result.botId] = runId
          }
          if metadata.pendingApprovals[result.botId] == nil, let approvalId = result.approvalId {
            metadata.pendingApprovals[result.botId] = approvalId
          }
        } else if let existing = priorRuns[result.botId] {
          metadata.activeRuns[result.botId] = existing
        }
      }
    }
    if let expiredError {
      return (WidgetLiveMetadata(), expiredError)
    }
    return (metadata, nil)
  }

  /// Registers the refresh task. iOS requires this before launch finishes.
  nonisolated static func register() {
    BGTaskScheduler.shared.register(forTaskWithIdentifier: taskIdentifier, using: .main) { task in
      let box = SentTask(task)
      MainActor.assumeIsolated {
        let work = Task { @MainActor in
          // A cold background launch has not asked WidgetKit yet.
          await InstalledWidgets.refresh()
          schedule()
          // Nobody to serve: the task ends without a read, and is not asked for again until something needs it.
          guard wanted else { box.complete(true); return }
          box.complete(await refreshWidgets())
        }
        // Out of time: the read stops and the task ends unsuccessfully, once, right away.
        box.task.expirationHandler = { @Sendable in
          Task { @MainActor in work.cancel(); cancel(); box.complete(false) }
        }
      }
    }
  }
  /// Asks for the next refresh, as the app leaves the screen and after each run, while it serves
  /// anyone; otherwise withdraws one asked for earlier.
  static func schedule() {
    guard wanted else {
      BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: taskIdentifier)
      return
    }
    let request = BGAppRefreshTaskRequest(identifier: taskIdentifier)
    request.earliestBeginDate = Date(timeIntervalSinceNow: interval)
    // Refused in the simulator and when Background App Refresh is off; the push still works.
    try? BGTaskScheduler.shared.submit(request)
  }
}

/// A refresh task handed to the main actor; iOS calls the launch handler on the main queue asked for.
/// It is completed once, by whichever of the read and the expiration comes first.
private final class SentTask: @unchecked Sendable {
  let task: BGTask
  @MainActor private var completed = false
  init(_ task: BGTask) { self.task = task }
  @MainActor func complete(_ success: Bool) {
    guard !completed else { return }
    completed = true
    task.setTaskCompleted(success: success)
  }
}

/// Resumes a wait once, for whichever of two tasks finishes first.
@MainActor private final class FirstFinish {
  private var continuation: CheckedContinuation<Void, Never>?
  init(_ continuation: CheckedContinuation<Void, Never>) { self.continuation = continuation }
  func finish() { continuation?.resume(); continuation = nil }
}
