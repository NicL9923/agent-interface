import XCTest
@testable import AgentInterface

/// Opt-in AlarmKit escalation: who rings, once, and what a sign-out or relaunch cancels.
@MainActor final class CriticalAlarmTests: DeviceTestCase {
  @MainActor private final class FakeAlarmBackend: CriticalAlarmBackend {
    var isSupported = true
    var authState: CriticalAlarmAuthorization = .notDetermined
    var nextAuthResult: CriticalAlarmAuthorization = .authorized
    var scheduled: [CriticalAlarmRequest] = []
    var cancelled: [UUID] = []
    var liveIds: Set<UUID> = []
    var holdNextSchedule = false
    private var scheduleContinuation: CheckedContinuation<Void, Never>?

    func authorizationState() -> CriticalAlarmAuthorization { authState }
    func requestAuthorization() async -> CriticalAlarmAuthorization {
      authState = nextAuthResult
      return authState
    }
    func schedule(_ request: CriticalAlarmRequest) async throws {
      scheduled.append(request)
      liveIds.insert(request.id)
      if holdNextSchedule {
        holdNextSchedule = false
        await withCheckedContinuation { scheduleContinuation = $0 }
      }
    }
    func cancel(id: UUID) {
      cancelled.append(id)
      liveIds.remove(id)
    }
    func currentAlarmIds() -> Set<UUID> { liveIds }
    var isHoldingSchedule: Bool { scheduleContinuation != nil }
    func resumeSchedule() {
      let c = scheduleContinuation
      scheduleContinuation = nil
      c?.resume()
    }
  }

  func testCriticalAlarmsAreOptInCancelLateSuspendedSchedulesAndPersistOwnershipAcrossRelaunch() async throws {
    let defaults = isolatedDefaults()
    let backend = FakeAlarmBackend()
    let manager = CriticalAlarmManager(backend: backend, defaults: defaults)

    // Never enabled by default.
    XCTAssertFalse(manager.isEnabled(for: "scope-1"))
    let skipped = await manager.escalateWaitingIfOptedIn(
      botId: "kitchen", botName: "Kitchen", reason: "Needs approval", dedupKey: "ap-1", scope: "scope-1"
    )
    XCTAssertFalse(skipped)
    XCTAssertTrue(backend.scheduled.isEmpty)

    // Denied authorization keeps master switch off.
    backend.nextAuthResult = .denied
    _ = await manager.setEnabled(true, for: "scope-1")
    XCTAssertFalse(manager.isEnabled(for: "scope-1"))

    // Grant authorization -> master on, but still requires per-assistant opt-in.
    backend.nextAuthResult = .authorized
    _ = await manager.setEnabled(true, for: "scope-1")
    XCTAssertTrue(manager.isEnabled(for: "scope-1"))
    let notOptedBot = await manager.escalateWaitingIfOptedIn(
      botId: "kitchen", botName: "Kitchen", reason: "Needs approval", dedupKey: "ap-1", scope: "scope-1"
    )
    XCTAssertFalse(notOptedBot)

    // Suspended schedule cancelled when sign-out / opt-out runs mid-flight!
    manager.setBotWaitingEnabled(true, botId: "kitchen", for: "scope-1")
    backend.holdNextSchedule = true
    let inflight = Task {
      await manager.escalateWaitingIfOptedIn(
        botId: "kitchen", botName: "Kitchen", reason: "Needs approval", dedupKey: "ap-race", scope: "scope-1"
      )
    }
    try await until { backend.isHoldingSchedule }
    manager.cancelAll()
    backend.resumeSchedule()
    let raceResult = await inflight.value
    XCTAssertFalse(raceResult, "Late schedule after cancelAll must cancel itself")
    XCTAssertTrue(backend.liveIds.isEmpty)

    // Routine reconciliation schedules active routines and cancels paused/deleted routines across relaunch.
    let future = Date().addingTimeInterval(600)
    var routine = Routine.empty(botId: "kitchen").with(id: "rt-1", name: "Water check")
    routine.nextRunAt = ServerDate.string(future)
    manager.setRoutineEnabled(true, routineId: "rt-1", for: "scope-1")
    await manager.reconcile(routines: [routine], scope: "scope-1")
    XCTAssertTrue(backend.liveIds.isEmpty, "A paused recipe must not ring even with a cached next run and an alarm opt-in")
    routine.enabled = true
    await manager.reconcile(routines: [routine], scope: "scope-1")
    XCTAssertEqual(backend.liveIds.count, 1)

    // Simulate app relaunch with a brand-new manager sharing the same defaults and backend.
    let relaunched = CriticalAlarmManager(backend: backend, defaults: defaults)
    // Pausing or removing the routine cancels the persisted alarm!
    await relaunched.reconcile(routines: [], scope: "scope-1")
    XCTAssertTrue(backend.liveIds.isEmpty)

    // Account switch on relaunch cancels prior account's persisted alarms.
    await relaunched.reconcile(routines: [routine], scope: "scope-1")
    XCTAssertEqual(backend.liveIds.count, 1)
    let afterSwitch = CriticalAlarmManager(backend: backend, defaults: defaults)
    afterSwitch.reconcileOnLaunch(activeScope: "scope-2")
    XCTAssertTrue(backend.liveIds.isEmpty)
  }

  func testCriticalAlarmsDedupOnApprovalIdForWaitingAssistants() async throws {
    let defaults = isolatedDefaults()
    let backend = FakeAlarmBackend()
    backend.authState = .authorized
    backend.nextAuthResult = .authorized
    let manager = CriticalAlarmManager(backend: backend, defaults: defaults)
    _ = await manager.setEnabled(true, for: "scope-1")
    manager.setBotWaitingEnabled(true, botId: "kitchen", for: "scope-1")

    let first = WidgetSnapshot.Assistant(id: "kitchen", name: "Kitchen", activity: "waiting", lastMessage: "Msg 1", lastMessageAt: nil, color: nil, pinned: true, approvalId: "cf-1")
    let updatedMessageSameApproval = WidgetSnapshot.Assistant(id: "kitchen", name: "Kitchen", activity: "waiting", lastMessage: "Msg 2", lastMessageAt: nil, color: nil, pinned: true, approvalId: "cf-1")
    let nextApproval = WidgetSnapshot.Assistant(id: "kitchen", name: "Kitchen", activity: "waiting", lastMessage: "Msg 2", lastMessageAt: nil, color: nil, pinned: true, approvalId: "cf-2")

    await manager.escalateWaitingBatch([first], scope: "scope-1")
    await manager.escalateWaitingBatch([updatedMessageSameApproval], scope: "scope-1")
    XCTAssertEqual(backend.scheduled.count, 1, "Same approvalId must dedup even if lastMessage changes")
    await manager.escalateWaitingBatch([nextApproval], scope: "scope-1")
    XCTAssertEqual(backend.scheduled.count, 2, "A new approvalId must escalate again")
  }

  func testCriticalAlarmBatchStopsMidBatchOnSignOutAndReschedulesAfterToggleOffAndOn() async throws {
    let defaults = isolatedDefaults()
    let backend = FakeAlarmBackend()
    let manager = CriticalAlarmManager(backend: backend, defaults: defaults)
    backend.nextAuthResult = .authorized
    _ = await manager.setEnabled(true, for: "scope-1")

    let future = Date().addingTimeInterval(600)
    var r1 = Routine.empty(botId: "kitchen").with(id: "rt-1", name: "First")
    r1.enabled = true
    r1.nextRunAt = ServerDate.string(future)
    var r2 = Routine.empty(botId: "kitchen").with(id: "rt-2", name: "Second")
    r2.enabled = true
    r2.nextRunAt = ServerDate.string(future)
    manager.setRoutineEnabled(true, routineId: "rt-1", for: "scope-1")
    manager.setRoutineEnabled(true, routineId: "rt-2", for: "scope-1")

    // Queued reconcile captured before sign-out (`cancelAll`) must drop before scheduling anything.
    let staleEpoch = manager.currentEpoch
    manager.cancelAll()
    await manager.reconcile(routines: [r1], scope: "scope-1", expectedEpoch: staleEpoch)
    XCTAssertTrue(backend.scheduled.isEmpty, "Queued reconcile from before cancelAll must not schedule")

    // Cancel mid-batch while first routine is suspended -> second routine must NEVER be scheduled!
    backend.holdNextSchedule = true
    let batch = Task { await manager.reconcile(routines: [r1, r2], scope: "scope-1") }
    try await until { backend.isHoldingSchedule }
    manager.cancelAll()
    backend.resumeSchedule()
    await batch.value
    XCTAssertTrue(backend.liveIds.isEmpty)
    XCTAssertEqual(backend.scheduled.map(\.routineId), ["rt-1"], "Second routine must not schedule after cancelAll")

    // Toggle a routine alarm off then back on before nextRunAt changes -> reschedules cleanly!
    await manager.reconcile(routines: [r1], scope: "scope-1")
    XCTAssertEqual(backend.liveIds.count, 1)
    manager.setRoutineEnabled(false, routineId: "rt-1", for: "scope-1")
    XCTAssertTrue(backend.liveIds.isEmpty)
    manager.setRoutineEnabled(true, routineId: "rt-1", for: "scope-1")
    await manager.reconcile(routines: [r1], scope: "scope-1")
    XCTAssertEqual(backend.liveIds.count, 1, "Re-enabling routine must reschedule the same occurrence")
  }

  func testCriticalAlarmFollowsAScheduleThatChangesAndChangesBack() async throws {
    let defaults = isolatedDefaults()
    let backend = FakeAlarmBackend()
    backend.authState = .authorized
    backend.nextAuthResult = .authorized
    let manager = CriticalAlarmManager(backend: backend, defaults: defaults)
    _ = await manager.setEnabled(true, for: "scope-1")
    manager.setRoutineEnabled(true, routineId: "rt-1", for: "scope-1")
    let first = Date().addingTimeInterval(600), second = Date().addingTimeInterval(1_200)
    for next in [first, second, first] {
      var routine = Routine.empty(botId: "kitchen").with(id: "rt-1", name: "Daily check")
      routine.enabled = true
      routine.nextRunAt = ServerDate.string(next)
      // Each change arrives after a relaunch, which reads the kept keys back.
      let relaunched = CriticalAlarmManager(backend: backend, defaults: defaults)
      await relaunched.reconcile(routines: [routine], scope: "scope-1")
      let live = backend.scheduled.filter { backend.liveIds.contains($0.id) }
      XCTAssertEqual(live.map { $0.fireDate.map(ServerDate.string) }, [ServerDate.string(next)])
    }
  }

  func testCriticalAlarmsPersistDedupAcrossRelaunchAndKeepSeparateFailureAndNextRunAlarms() async throws {
    let defaults = isolatedDefaults()
    let backend = FakeAlarmBackend()
    backend.authState = .authorized
    backend.nextAuthResult = .authorized
    let manager1 = CriticalAlarmManager(backend: backend, defaults: defaults)
    _ = await manager1.setEnabled(true, for: "scope-1")
    manager1.setRoutineEnabled(true, routineId: "rt-1", for: "scope-1")
    manager1.setBotWaitingEnabled(true, botId: "kitchen", for: "scope-1")

    // 1. A failed routine with a future nextRunAt schedules BOTH a failure alarm and a next-run alarm.
    let future = Date().addingTimeInterval(600)
    var failedRoutine = Routine.empty(botId: "kitchen").with(id: "rt-1", name: "Nightly backup")
    failedRoutine.enabled = true
    failedRoutine.lastStatus = "failed"
    failedRoutine.lastRunAt = "2026-12-24T23:00:00Z"
    failedRoutine.nextRunAt = ServerDate.string(future)
    await manager1.reconcile(routines: [failedRoutine], scope: "scope-1")
    XCTAssertEqual(backend.scheduled.count, 2, "Failed routine with future nextRunAt must schedule failure and next-run alarms")
    XCTAssertEqual(backend.scheduled.filter { $0.fireDate == nil }.count, 1)
    XCTAssertEqual(backend.scheduled.filter { $0.fireDate != nil }.count, 1)

    // 2. Relaunching a second manager on the same defaults must not re-ring the same failed routine or waiting assistant.
    let waiting = WidgetSnapshot.Assistant(
      id: "kitchen", name: "Kitchen", activity: "waiting", lastMessage: "Approve",
      lastMessageAt: nil, color: nil, pinned: true, approvalId: "cf-1"
    )
    await manager1.escalateWaitingBatch([waiting], scope: "scope-1")
    let scheduledAfterFirstLaunch = backend.scheduled.count
    let waitingId = try XCTUnwrap(backend.scheduled.last?.id)

    let manager2 = CriticalAlarmManager(backend: backend, defaults: defaults)
    await manager2.reconcile(routines: [failedRoutine], scope: "scope-1")
    await manager2.escalateWaitingBatch([waiting], scope: "scope-1")
    XCTAssertEqual(backend.scheduled.count, scheduledAfterFirstLaunch, "Relaunch must not re-ring already escalated events")

    // 3. When the waiting assistant stops needing attention, its waiting alarm ID is cancelled.
    let idle = WidgetSnapshot.Assistant(
      id: "kitchen", name: "Kitchen", activity: "idle", lastMessage: "Done",
      lastMessageAt: nil, color: nil, pinned: true, approvalId: nil
    )
    await manager2.escalateWaitingBatch([idle], scope: "scope-1")
    XCTAssertTrue(backend.cancelled.contains(waitingId), "Resolved waiting assistant must cancel its alarm")
    XCTAssertFalse(backend.liveIds.contains(waitingId))

    // 4. A nil-to-scope launch change keeps scheduled alarms intact; switching away cancels them.
    let liveBeforeLaunch = backend.liveIds
    XCTAssertEqual(liveBeforeLaunch.count, 2)
    manager2.handleScopeChange(from: nil, to: "scope-1")
    XCTAssertEqual(backend.liveIds, liveBeforeLaunch, "Initial nil-to-scope transition must not cancel scheduled alarms")
    manager2.handleScopeChange(from: "scope-1", to: "scope-2")
    XCTAssertTrue(backend.liveIds.isEmpty, "Account switch must cancel prior account's alarms")

    // 5. Legacy persisted `routine:<id>` entry is cancelled on the first reconcile after updating.
    let legacyDefaults = isolatedDefaults()
    let legacyBackend = FakeAlarmBackend()
    legacyBackend.authState = .authorized
    legacyBackend.nextAuthResult = .authorized
    let legacyId = UUID()
    legacyBackend.liveIds.insert(legacyId)
    let legacyOwned = try JSONSerialization.data(withJSONObject: [
      "routine:rt-1": ["scope": "scope-1", "id": legacyId.uuidString],
    ])
    legacyDefaults.set(legacyOwned, forKey: "native.criticalAlarms.owned")
    let migrated = CriticalAlarmManager(backend: legacyBackend, defaults: legacyDefaults)
    _ = await migrated.setEnabled(true, for: "scope-1")
    migrated.setRoutineEnabled(true, routineId: "rt-1", for: "scope-1")
    var healthyRoutine = Routine.empty(botId: "kitchen").with(id: "rt-1", name: "Daily check")
    healthyRoutine.enabled = true
    healthyRoutine.nextRunAt = ServerDate.string(future)
    await migrated.reconcile(routines: [healthyRoutine], scope: "scope-1")
    XCTAssertTrue(legacyBackend.cancelled.contains(legacyId), "Legacy routine:<id> entry must be cancelled on first reconcile")
    XCTAssertEqual(legacyBackend.liveIds.count, 1)

    // 6. BackgroundRefresh reconciles routines and schedules next-run alarms when alarms are enabled.
    let bgDefaults = isolatedDefaults()
    let bgBackend = FakeAlarmBackend()
    bgBackend.authState = .authorized
    bgBackend.nextAuthResult = .authorized
    let bgManager = CriticalAlarmManager(backend: bgBackend, defaults: bgDefaults)
    let routineJSON = String(decoding: try JSONEncoder().encode([healthyRoutine]), as: UTF8.self)
    let bgServer = FakeServer { request in
      if request.url?.path == "/api/routines" {
        return .init(body: routineJSON)
      }
      return .init(body: minimalBootstrapJSON(bots: [fixtureBot("kitchen")], capabilities: ["routines": Capability(supported: true)]))
    }
    defer { FakeExchange.remove(host: bgServer.origin.host!) }
    let bgClient = bgServer.api(token: "bg-tok")
    let bgScope = AppStore.scope(server: bgClient.baseURL, userId: "one")
    _ = await bgManager.setEnabled(true, for: bgScope)
    bgManager.setRoutineEnabled(true, routineId: "rt-1", for: bgScope)
    let bgSnapURL = temporaryDirectory().appendingPathComponent("bg-alarms.json")
    let prevClient = BackgroundRefresh.client
    let prevSnapURL = BackgroundRefresh.snapshotURL
    let prevWatch = BackgroundRefresh.watchBridge
    let prevAlarm = BackgroundRefresh.alarmManager
    BackgroundRefresh.client = { bgClient }
    BackgroundRefresh.snapshotURL = bgSnapURL
    BackgroundRefresh.watchBridge = WatchBridge(transport: FakeWatchTransport(), defaults: isolatedDefaults())
    BackgroundRefresh.alarmManager = bgManager
    defer {
      BackgroundRefresh.client = prevClient
      BackgroundRefresh.snapshotURL = prevSnapURL
      BackgroundRefresh.watchBridge = prevWatch
      BackgroundRefresh.alarmManager = prevAlarm
    }
    let ok = await BackgroundRefresh.refreshWidgets()
    XCTAssertTrue(ok)
    XCTAssertTrue(bgServer.requests.contains { $0.url?.path == "/api/routines" })
    XCTAssertEqual(bgBackend.scheduled.count, 1)
    XCTAssertEqual(bgBackend.scheduled.first?.routineId, "rt-1")
    XCTAssertNotNil(bgBackend.scheduled.first?.fireDate)
  }
}
