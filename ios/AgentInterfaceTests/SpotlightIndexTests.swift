import XCTest
@testable import AgentInterface

/// What Core Spotlight holds: what is indexed, and that sign-out and expiry clear it for good.
@MainActor final class SpotlightIndexTests: DeviceTestCase {
  private final class RecordingSpotlight: SpotlightIndexing {
    var indexed: [[SpotlightRecord]] = []
    var deleted: [[String]] = []
    var deleteAllCount = 0
    var failDeletes = false
    func index(_ records: [SpotlightRecord]) { indexed.append(records) }
    func delete(ids: [String]) { deleted.append(ids) }
    func deleteAll() { deleteAllCount += 1 }
    func delete(ids: [String], completion: @escaping @Sendable (Bool) -> Void) {
      deleted.append(ids)
      completion(!failDeletes)
    }
    func deleteAll(completion: @escaping @Sendable (Bool) -> Void) {
      deleteAllCount += 1
      completion(!failDeletes)
    }
  }

  /// Custom `UserDefaults` that lets tests run a callback right after reading a key to prove
  /// Spotlight's idle check and state read happen atomically under the queue lock.
  private final class RacingDefaults: UserDefaults, @unchecked Sendable {
    private let hookLock = NSLock()
    private var hook: (@Sendable () -> Void)?
    func armOnNextRead(_ action: @escaping @Sendable () -> Void) {
      hookLock.withLock { hook = action }
    }
    override func data(forKey defaultName: String) -> Data? {
      let result = super.data(forKey: defaultName)
      let fired = hookLock.withLock { () -> (@Sendable () -> Void)? in
        guard defaultName == "spotlight.groups", let h = hook else { return nil }
        hook = nil
        return h
      }
      fired?()
      return result
    }
  }

  private final class HeldGroupsHost: FakeHost, @unchecked Sendable {
    let origin = URL(string: "https://held-\(UUID().uuidString.lowercased()).example.test")!
    private let lock = NSLock()
    private var heldGroups: FakeExchange?
    var holdFirstGroups = true

    func receive(_ exchange: FakeExchange) {
      let path = exchange.request.url?.path ?? ""
      if path == "/api/saved" || path == "/api/search" || path == "/api/events" {
        exchange.respond(status: 401, data: Data(#"{"error":"Session expired","code":"session_expired"}"#.utf8))
        return
      }
      if path == "/api/groups" {
        let shouldHold = lock.withLock { () -> Bool in
          guard holdFirstGroups else { return false }
          holdFirstGroups = false
          heldGroups = exchange
          return true
        }
        if shouldHold { return }
        exchange.respond(
          status: 200,
          data: Data(#"{"supported":true,"canSend":true,"rooms":[{"room_id":"same-1","name":"Family Room","members":[]}]}"#.utf8)
        )
        return
      }
      exchange.respond(status: 200, data: Data("{}".utf8))
    }

    var isHoldingGroups: Bool { lock.withLock { heldGroups != nil } }

    func releaseGroups() {
      let ex = lock.withLock { () -> FakeExchange? in
        let value = heldGroups
        heldGroups = nil
        return value
      }
      ex?.respond(
        status: 200,
        data: Data(#"{"supported":true,"canSend":true,"rooms":[{"room_id":"secret-1","name":"Private Room","members":[]}]}"#.utf8)
      )
    }
  }

  func testSpotlightIndexesGroupsRoutinesAndSavedTitlesOnlyAndRetriesFailedDeletes() {
    let defaults = isolatedDefaults()
    let index = RecordingSpotlight()
    let spotlight = AssistantSpotlight(index: index, defaults: defaults)

    let room = GroupRoom(room_id: "room-1", name: "Family Planning", members: [])
    let routine = Routine.empty(botId: "kitchen").with(id: "rt-1", name: "Morning Brief")
    let saved = SavedItem(id: "sv-1", botId: "kitchen", kind: "session", sessionId: "s1", routineId: nil, resultId: nil, messageId: "m1", offset: 0, title: "Chili Recipe", createdAt: "2026-11-27T00:00:00Z")

    XCTAssertTrue(spotlight.syncGroups([room], scope: "scope-1"))
    XCTAssertTrue(spotlight.syncRoutines([routine], scope: "scope-1"))
    XCTAssertTrue(spotlight.syncSaved([saved], scope: "scope-1"))
    XCTAssertEqual(index.indexed.flatMap { $0 }, [
      SpotlightRecord(id: "group:room-1", title: "Family Planning", kind: .group),
      SpotlightRecord(id: "routine:kitchen:rt-1", title: "Morning Brief", kind: .routine),
      SpotlightRecord(id: "saved:sv-1", title: "Chili Recipe", kind: .saved),
    ])

    // Deep link mapping works for every category.
    XCTAssertEqual(AssistantSpotlight.deepLink(for: "kitchen"), DeepLink.bot("kitchen"))
    XCTAssertEqual(AssistantSpotlight.deepLink(for: "group:room-1"), DeepLink.group("room-1"))
    XCTAssertEqual(AssistantSpotlight.deepLink(for: "routine:kitchen:rt-1"), DeepLink.routine(botId: "kitchen", routineId: "rt-1"))
    XCTAssertEqual(AssistantSpotlight.deepLink(for: "saved:sv-1"), DeepLink.saved)

    // A failed deletion keeps local bookkeeping intact so the next sync retries!
    index.failDeletes = true
    XCTAssertTrue(spotlight.syncSaved([], scope: "scope-1"))
    XCTAssertEqual(index.deleted.last, ["saved:sv-1"])
    index.failDeletes = false
    XCTAssertTrue(spotlight.syncSaved([], scope: "scope-1"), "Must retry deletion after prior failure")
    XCTAssertEqual(index.deleted.count, 2)

    // Sign-out clears the entire domain; failed deleteAll also retains bookkeeping for retry.
    index.failDeletes = true
    XCTAssertTrue(spotlight.sync(nil))
    index.failDeletes = false
    XCTAssertTrue(spotlight.sync(nil))
    XCTAssertEqual(index.deleteAllCount, 2)
    XCTAssertFalse(spotlight.sync(nil))
  }

  func testSpotlightSerializesSignOutBehindInFlightFirstIndex() async throws {
    let defaults = isolatedDefaults()
    let index = DeferredSpotlight()
    let spotlight = AssistantSpotlight(index: index, defaults: defaults)
    let room = GroupRoom(room_id: "r1", name: "Private Room", members: [])

    // 1. Sign-out with failed deleteAll records pendingClear; signed-out launch `restore()` retries it!
    XCTAssertTrue(spotlight.syncGroups([room], scope: "scope-1"))
    XCTAssertTrue(index.isHolding)
    index.nextDeleteAllOk = false
    XCTAssertTrue(spotlight.sync(nil))
    XCTAssertEqual(index.events, ["index:group:r1"])
    index.finishHeldIndex(ok: true)
    XCTAssertEqual(index.events, ["index:group:r1", "deleteAll:false"])
    XCTAssertNil(defaults.data(forKey: "spotlight.groups"))

    // Signed-out relaunch via AppStore.restore() with a saved host and no Keychain token
    // (the `else` branch that only fetches `/auth/config` and leaves `bootstrap == nil`) must
    // retry the failed deleteAll.
    index.nextDeleteAllOk = true
    let authServer = FakeServer { _ in .init(body: #"{"nativeAuthVersion":1,"providers":[]}"#) }
    let noTokenAPI = authServer.api(token: "unused")
    noTokenAPI.token = nil
    let relaunchedStore = AppStore()
    relaunchedStore.widgetSnapshotURL = nil
    relaunchedStore.host = noTokenAPI.baseURL.absoluteString
    relaunchedStore.api = noTokenAPI
    relaunchedStore.spotlight = spotlight
    await relaunchedStore.restore()
    XCTAssertEqual(index.events, ["index:group:r1", "deleteAll:false", "deleteAll:true"])
    relaunchedStore.suspend()

    // 2. Deterministic TOCTOU proof: starting from a stored empty catalog, arm `RacingDefaults` so
    //    if `syncGroups([])` read `defaults` before acquiring the queue lock, the held index write
    //    would finish and drain the queue mid-read. With `enqueueIfNeeded` holding `lock`, the
    //    removal is never dropped and always deletes `group:r1`.
    let raceSuite = "test.spotlight.race.\(UUID().uuidString)"
    let raceDefaults = try XCTUnwrap(RacingDefaults(suiteName: raceSuite))
    addTeardownBlock { raceDefaults.removePersistentDomain(forName: raceSuite) }
    let raceIndex = DeferredSpotlight()
    let raceSpotlight = AssistantSpotlight(index: raceIndex, defaults: raceDefaults)
    XCTAssertTrue(raceSpotlight.syncGroups([], scope: "scope-1"))
    XCTAssertTrue(raceSpotlight.syncGroups([room], scope: "scope-1"))
    XCTAssertTrue(raceIndex.isHolding)
    // Arm hook: in the old buggy code, `data(forKey:)` ran BEFORE `hasPendingWork`, triggering
    // `finishHeldIndex` and causing the fast-path to return `false` and skip `delete:group:r1`!
    raceDefaults.armOnNextRead { raceIndex.finishHeldIndex(ok: true) }
    XCTAssertTrue(raceSpotlight.syncGroups([], scope: "scope-1"))
    if raceIndex.isHolding { raceIndex.finishHeldIndex(ok: true) }
    XCTAssertEqual(raceIndex.events, ["index:group:r1", "delete:group:r1"])

    // 3. Real concurrent hammer: finish index on a background thread simultaneously with `syncGroups([])`
    //    across 40 iterations to verify no thread interleaving ever leaves `group:r1` undeleted.
    let concDefaults = isolatedDefaults()
    let concIndex = DeferredSpotlight()
    let concSpotlight = AssistantSpotlight(index: concIndex, defaults: concDefaults)
    XCTAssertTrue(concSpotlight.syncGroups([], scope: "scope-1"))
    for i in 0..<40 {
      let r = GroupRoom(room_id: "r-\(i)", name: "Room \(i)", members: [])
      XCTAssertTrue(concSpotlight.syncGroups([r], scope: "scope-1"))
      let start = DispatchSemaphore(value: 0)
      await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
        DispatchQueue.global(qos: .userInteractive).async {
          start.wait()
          concIndex.finishHeldIndex(ok: true)
          cont.resume()
        }
        start.signal()
        _ = concSpotlight.syncGroups([], scope: "scope-1")
      }
      XCTAssertTrue(
        concIndex.events.contains("delete:group:r-\(i)"),
        "Concurrent completion must never drop deletion for r-\(i)"
      )
    }
  }

  func testLateResponsesAfterSessionExpiryNeverReindexSpotlight() async throws {
    let host = HeldGroupsHost()
    let defaults = isolatedDefaults()
    let index = DeferredSpotlight()
    let spotlight = AssistantSpotlight(index: index, defaults: defaults)
    let widgetURL = FileManager.default.temporaryDirectory.appendingPathComponent("fg-expiry-\(UUID().uuidString).json")
    addTeardownBlock { try? FileManager.default.removeItem(at: widgetURL) }
    let store = AppStore()
    store.widgetSnapshotURL = widgetURL
    store.spotlight = spotlight
    let api = FakeExchange.client(for: host, token: "tok")
    store.api = api
    store.bootstrap = try sampleBootstrap()
    let startedScope = try XCTUnwrap(store.scope)
    if index.isHolding { index.finishHeldIndex(ok: true) }
    XCTAssertNotNil(WidgetSnapshotStore.read(from: widgetURL), "Connected bootstrap writes a widget snapshot")
    // Seed an initial room catalog before expiry to also verify re-sign-in reindexing below.
    store.groupCatalog = GroupCatalog(supported: true, canSend: true, reason: nil, rooms: [GroupRoom(room_id: "same-1", name: "Family Room", members: [])])
    index.events.removeAll()

    // Start Home group refresh in flight; while it awaits the server, a Discovery `/search` request
    // receives HTTP 401 `session_expired`. Notice the test does NOT call `handleSessionExpiryIfCurrent`
    // manually — `APIClient.onSessionExpired` wired by `AppStore` invalidates the session automatically!
    let refreshTask = Task { await store.refreshGroups() }
    try await until { host.isHoldingGroups }
    do {
      let _: SearchResponse = try await api.get("/search?q=test")
      XCTFail("Expected HTTP 401 session_expired from /api/search")
    } catch {
      // Production `APIClient.onSessionExpired` already routed the 401 through `AppStore`.
    }
    XCTAssertTrue(store.sessionExpired)
    XCTAssertNil(store.api?.token)
    XCTAssertNil(
      WidgetSnapshotStore.read(from: widgetURL),
      "Foreground session expiry must clear the persisted widget snapshot as well as Spotlight and Watch"
    )
    XCTAssertTrue(index.events.contains("deleteAll:true"))
    // A delayed push-to-start Live Activity for the expired scope must be rejected and dismissed!
    let liveController = LiveActivityController()
    liveController.store = store
    XCTAssertNil(liveController.signedInScope(), "Expired foreground store must not report a signed-in scope to LiveActivityController")
    XCTAssertTrue(
      LiveActivityController.shouldEnd(scope: startedScope, signedIn: liveController.signedInScope(), among: []),
      "Delayed push-to-start Live Activity after session expiry must end immediately"
    )
    // Also verify suspended-app expiry: even when `store.sessionExpired == false` and `api.token`
    // is still in memory, passing the saved `DeviceDefaults.expiry` deadline must reject adoption!
    let suspendedStore = AppStore()
    suspendedStore.widgetSnapshotURL = nil
    suspendedStore.api = FakeExchange.client(for: host, token: "still-in-memory")
    suspendedStore.bootstrap = try sampleBootstrap()
    let suspendedScope = try XCTUnwrap(suspendedStore.scope)
    let pastExpiryDefaults = isolatedDefaults()
    let checkNow = Date()
    pastExpiryDefaults.set(ServerDate.string(checkNow.addingTimeInterval(-60)), forKey: DeviceDefaults.expiry(host.origin))
    let suspendedController = LiveActivityController()
    suspendedController.store = suspendedStore
    XCTAssertNil(
      suspendedController.signedInScope(defaults: pastExpiryDefaults, now: checkNow),
      "Mounted store past its saved expiry deadline must not adopt a pushed Live Activity"
    )
    XCTAssertTrue(
      LiveActivityController.shouldEnd(
        scope: suspendedScope,
        signedIn: suspendedController.signedInScope(defaults: pastExpiryDefaults, now: checkNow),
        among: []
      )
    )
    suspendedStore.suspend()

    // Deliver the late successful `/api/groups` response after session expiry.
    host.releaseGroups()
    await refreshTask.value
    XCTAssertEqual(store.groupCatalog?.rooms.map(\.id), ["same-1"], "Late group catalog after session expiry must be ignored")
    XCTAssertFalse(index.events.contains(where: { $0.contains("secret-1") }), "Late group response must never reindex Spotlight")

    // Assistants, routines, and saved-item publishers must also refuse to reindex while expired.
    let countAfterExpiry = index.events.count
    store.publishWidgetSnapshot()
    store.publishRoutinesSnapshot([Routine.empty(botId: "kitchen").with(id: "rt-exp", name: "Secret Routine")])
    let saved = SavedItem(
      id: "s-exp", botId: "kitchen", kind: "session", sessionId: "sess-1", routineId: nil,
      resultId: nil, messageId: nil, offset: nil, title: "Secret Saved", createdAt: "2026-11-27T00:00:00Z"
    )
    store.publishSavedSpotlight([saved], expectedScope: startedScope, expectedToken: "tok")
    let postExpiryEvents = index.events.dropFirst(countAfterExpiry)
    XCTAssertFalse(postExpiryEvents.contains(where: { $0.hasPrefix("index:") }), "Expired session must never reindex Spotlight")

    // Same-account re-sign-in after expiry: `groupCatalog` still equals `["same-1"]`, yet
    // `refreshGroups()` must still pass the unchanged rooms through to Spotlight so they reindex!
    store.sessionExpired = false
    api.token = "tok-2"
    index.events.removeAll()
    await store.refreshGroups()
    if index.isHolding { index.finishHeldIndex(ok: true) }
    XCTAssertTrue(
      index.events.contains("index:group:same-1"),
      "Re-signing in as the same member must reindex unchanged rooms into Spotlight"
    )

    // Event streams (`/api/events`) receiving HTTP 401 `session_expired` must ALSO decode the 401
    // body and trigger `onSessionExpired` instead of discarding it and retrying.
    index.events.removeAll()
    do {
      _ = try await api.events("/api/events")
      XCTFail("Expected HTTP 401 session_expired from /api/events")
    } catch let apiError as APIError {
      XCTAssertTrue(apiError.isSessionExpired)
    }
    XCTAssertTrue(store.sessionExpired, "Event stream 401 session_expired must invalidate the session")
    XCTAssertNil(store.api?.token)
    XCTAssertTrue(index.events.contains("deleteAll:true"))
    store.suspend()
  }
}
