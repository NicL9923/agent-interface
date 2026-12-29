import BackgroundTasks
import UIKit
import WatchConnectivity
import WidgetKit

/// Active run IDs and pending approval/confirmation IDs fetched from existing server endpoints
/// to enrich lean bootstrap snapshots without altering server schemas.
struct WidgetLiveMetadata: Equatable, Sendable {
  var activeRuns: [String: String] = [:]
  var pendingApprovals: [String: String] = [:]
  /// What each pending approval asks for, by approval ID.
  var approvalTitles: [String: String] = [:]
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
  /// Removes every notification this device still shows. They name chats and quote replies, and a
  /// device whose sign-in ended may go to someone else.
  static var clearDelivered: @MainActor () -> Void = {
    Task { await NotificationController.shared.removeDelivered(exceptFor: nil, leaving: true) }
  }
  static var alarmManager: CriticalAlarmManager = .shared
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
    alarmManager.isEnabled(for: UserDefaults.standard.string(forKey: DeviceDefaults.signedInScope))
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
    alarmManager.cancelAll()
    BiometricGate.shared.lock()
    spotlight?.sync(nil)
    senderAvatars?.sync(account: nil, bots: [])
    if let prefetchRoot { NotificationPrefetchStore.clear(root: prefetchRoot) }
    AuthenticatedImage.clearCaches()
    Task { await LiveActivityController.shared.endAll() }
    clearDelivered()
    if let store = watchBridge.store, store.api?.baseURL == client.baseURL, store.api?.token == token {
      store.report(error)
    }
  }
  /// One read at a time: a push and the refresh task can arrive together.
  private static var running: Task<Bool, Never>?
  /// Records whether the latest widget snapshot write failed, separate from Watch and alarm work.
  private(set) static var lastSnapshotWriteFailed = false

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
  /// Returns whether the household was read in time.
  @discardableResult static func refreshWidgets(waitingAtMost patience: Duration) async -> Bool {
    await withCheckedContinuation { (continuation: CheckedContinuation<Bool, Never>) in
      let first = FirstFinish(continuation)
      Task { @MainActor in first.finish(await refreshWidgets()) }
      Task { @MainActor in try? await Task.sleep(for: patience); first.finish(false) }
    }
  }
  /// Stops a read in flight, as when iOS ends the refresh task's time.
  static func cancel() { running?.cancel() }
  private static func read(at now: @MainActor () -> Date) async -> Bool {
    guard let api = client(), let token = api.token else { return false }
    // The roster is at least this old. A snapshot written since, such as by the app opening meanwhile,
    // is newer and stays.
    let started = now()
    let startEpoch = alarmManager.currentEpoch
    do {
      let bootstrap: Bootstrap = try await api.get("/bootstrap?roster=lean")
      guard !Task.isCancelled else { return false }
      // Signed out or into another account while this read was out: it is not theirs to show.
      guard let current = client(), current.baseURL == api.baseURL, current.token == token else { return false }
      let scope = AppStore.scope(server: api.baseURL, userId: bootstrap.user.id)
      let stored = WidgetSnapshotStore.read(from: snapshotURL)
      if let stored, stored.generatedAt > started { return false }
      // An outage, or an unconfirmed roster (`servedFromCache`), keeps the last good snapshot, as the open
      // app does, marked as not checked.
      if bootstrap.servedFromCache {
        if stored?.scope == scope, let marked = WidgetSnapshotStore.markUnchecked(by: bootstrap, at: snapshotURL) {
          InstalledWidgets.reloadTimelines()
          watchBridge.sync(marked)
        }
        return false
      }
      // Fetch active runIds (`GET /bots/:id/conversation?turns=0&compactTools=1&livePreviews=1`) for working bots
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
        pendingApprovals: fetched.metadata.pendingApprovals,
        approvalTitles: fetched.metadata.approvalTitles
      )
      let writeOutcome = WidgetSnapshotStore.writeResult(snapshot, to: snapshotURL)
      lastSnapshotWriteFailed = writeOutcome == .failed
      if writeOutcome == .changed { InstalledWidgets.reloadTimelines() }
      watchBridge.sync(snapshot)
      await alarmManager.escalateWaitingBatch(
        snapshot.assistants,
        scope: snapshot.scope,
        expectedEpoch: startEpoch
      )
      if alarmManager.isEnabled(for: scope),
        bootstrap[capability: .routines]?.supported == true
      {
        do {
          let routines: [Routine] = try await api.get("/routines")
          guard !Task.isCancelled,
            let current = client(), current.baseURL == api.baseURL, current.token == token
          else { return writeOutcome != .failed }
          await alarmManager.reconcile(
            routines: routines,
            scope: scope,
            now: started,
            expectedEpoch: startEpoch
          )
        } catch let apiError as APIError where apiError.isSessionExpired {
          handleColdSessionExpiry(apiError, client: api, token: token)
          return false
        } catch {
          // Best effort: keep already-scheduled alarms when `/routines` is transiently unreachable.
        }
      }
      return writeOutcome != .failed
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
  /// response with no runId/confirmation clears any stale ID. `runKnown` names the assistant whose run
  /// ID the caller already has, so its conversation is not read.
  static func fetchLiveMetadata(
    for bootstrap: Bootstrap,
    using api: APIClient,
    prior: WidgetSnapshot?,
    scope: String,
    maxWorkingFetches: Int = 6,
    runKnown: String? = nil
  ) async -> (metadata: WidgetLiveMetadata, sessionExpired: APIError?) {
    let pinnedIds = Set(bootstrap.preferences.pinnedAssistants(bootstrap.bots).map(\.id))
    let workingBots = bootstrap.bots
      .filter { ($0.activity == .thinking || $0.activity == .working) && $0.id != runKnown }
      .sorted { lhs, rhs in
        let lp = pinnedIds.contains(lhs.id), rp = pinnedIds.contains(rhs.id)
        if lp != rp { return lp }
        let lt = lhs.lastMessage?.at.flatMap(ServerDate.parse) ?? .distantPast
        let rt = rhs.lastMessage?.at.flatMap(ServerDate.parse) ?? .distantPast
        return lt > rt
      }
      .prefix(maxWorkingFetches)
    let attentionOrWorkingBots = bootstrap.bots.filter {
      $0.activity == .waiting || $0.activity == .blocked || $0.activity == .thinking || $0.activity == .working
    }
    guard !attentionOrWorkingBots.isEmpty else {
      return (WidgetLiveMetadata(), nil)
    }
    var priorRuns: [String: String] = [:]
    var priorApprovals: [String: String] = [:]
    var metadata = WidgetLiveMetadata()
    if let prior, prior.scope == scope {
      for assistant in prior.assistants {
        if assistant.isWorking, let runId = assistant.runId, !runId.isEmpty {
          priorRuns[assistant.id] = runId
        }
        if (assistant.needsAttention || assistant.isWorking), let approvalId = assistant.approvalId, !approvalId.isEmpty {
          priorApprovals[assistant.id] = approvalId
          metadata.approvalTitles[approvalId] = assistant.approvalTitle
        }
      }
    }
    var expiredError: APIError?
    do {
      let response: ConfirmationsResponse = try await api.get("/confirmations")
      for item in response.confirmations where item.status == "pending" && !item.id.isEmpty {
        metadata.approvalTitles[item.id] = item.title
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
    guard !Task.isCancelled else { return (WidgetLiveMetadata(), nil) }
    if !workingBots.isEmpty {
      struct WorkingResult: Sendable {
        var botId: String
        var runId: String?
        var approvalId: String?
        var approvalTitle: String?
        var succeeded: Bool
        var expired: APIError?
      }
      let workingIds = workingBots.map(\.id)
      let tasks = workingIds.map { botId in
        Task { @MainActor () -> WorkingResult in
          do {
            let conv: Conversation = try await api.get(
              "/bots/\(APIClient.component(botId))/conversation?turns=0&compactTools=1&livePreviews=1"
            )
            let runId = conv.activity.runId.flatMap { $0.isEmpty ? nil : $0 }
            let pending = conv.confirmations?.first(where: { $0.status == "pending" && !$0.id.isEmpty })
            return WorkingResult(
              botId: botId, runId: runId, approvalId: pending?.id, approvalTitle: pending?.title,
              succeeded: true, expired: nil)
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
            metadata.approvalTitles[approvalId] = result.approvalTitle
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
  private var continuation: CheckedContinuation<Bool, Never>?
  init(_ continuation: CheckedContinuation<Bool, Never>) { self.continuation = continuation }
  func finish(_ value: Bool) { continuation?.resume(returning: value); continuation = nil }
}
