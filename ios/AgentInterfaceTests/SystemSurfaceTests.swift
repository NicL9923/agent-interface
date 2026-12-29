import ActivityKit
import os
import SwiftUI
import WidgetKit
import XCTest

@testable import AgentInterface

/// Live Activity content, widget snapshots, deep links and the app update offer.
@MainActor final class SystemSurfaceTests: XCTestCase {
  private func state(_ json: String) throws -> AssistantActivityState {
    try JSONDecoder().decode(AssistantActivityState.self, from: Data(json.utf8))
  }
  private func row(_ id: String, _ phase: ActivityPhase) -> AssistantActivityState.Row {
    .init(botId: id, name: id.capitalized, phase: phase, status: phase.rawValue)
  }

  func testContentStateDecodesDocumentedJSONWithEpochSecondsAndUnknownPhase() throws {
    let value = try state("""
      {"title":"Kitchen needs you","activeCount":2,"attentionCount":1,"updatedAt":1760000000,
       "rows":[{"botId":"kitchen","name":"Kitchen","phase":"waiting","status":"Needs approval",
                "detail":"Order groceries","since":1759999900,"color":"#1084FE"},
               {"botId":"garden","name":"Garden","phase":"composting","status":"Composting"}]}
      """)
    XCTAssertEqual(value.updatedDate, Date(timeIntervalSince1970: 1_760_000_000))
    XCTAssertEqual(value.rows[0].sinceDate, Date(timeIntervalSince1970: 1_759_999_900))
    XCTAssertEqual(value.rows[0].detail, "Order groceries"); XCTAssertEqual(value.rows[0].color, "#1084FE")
    XCTAssertEqual(value.rows[1].phase, .unknown); XCTAssertNil(value.rows[1].since)
    XCTAssertEqual(value.rows[1].statusText(stale: false), "Status unknown")
    // ActivityKit stores the state with its own coder; it must survive the round trip.
    XCTAssertEqual(try JSONDecoder().decode(AssistantActivityState.self, from: JSONEncoder().encode(value)), value)
  }
  func testHeroDrivesLabelsAndStaleRowsStopClaimingWork() {
    var value = AssistantActivityState(title: "Kitchen needs you", activeCount: 3, attentionCount: 2, updatedAt: 0,
      rows: [row("kitchen", .waiting), row("garden", .working), row("ranch", .done)])
    XCTAssertEqual(value.hero?.botId, "kitchen")
    XCTAssertEqual(value.compactLabel(stale: false), "Approval")
    XCTAssertEqual(value.header(stale: false).text, "3 active"); XCTAssertEqual(value.header(stale: false).attention, " · 2 need you")
    XCTAssertEqual(value.header(stale: true).text, "Assistant status out of date"); XCTAssertNil(value.header(stale: true).attention)
    XCTAssertEqual(value.rows.map { $0.statusText(stale: true) }, ["Out of date", "Out of date", "done"])
    XCTAssertFalse(value.rows[1].showsTimer(stale: false), "No start time, no timer")
    value.rows[0].phase = .blocked
    XCTAssertEqual(value.compactLabel(stale: false), "Input")
    value.rows = [row("garden", .working)]; value.attentionCount = 0; value.activeCount = 1
    XCTAssertEqual(value.compactLabel(stale: false), "1 active")
    value.rows = [row("garden", .failed)]; value.activeCount = 0
    XCTAssertEqual(value.compactLabel(stale: false), "Failed")
    XCTAssertEqual(value.header(stale: false).text, "Kitchen needs you")
    value.rows = [row("garden", .done)]
    XCTAssertEqual(value.compactLabel(stale: false), "Done"); XCTAssertEqual(value.compactLabel(stale: true), "Out of date")
    XCTAssertTrue(ActivityPhase.done.showsSymbolWhenMinimal); XCTAssertFalse(ActivityPhase.working.showsSymbolWhenMinimal)
  }
  func testSeedAddsStartingRowInServerOrderWithoutDuplicatingActiveWork() {
    let now = Date(timeIntervalSince1970: 1_800_000_000)
    let base = AssistantActivityState(title: "", activeCount: 1, attentionCount: 1, updatedAt: 0,
      rows: [row("kitchen", .waiting), row("ranch", .done)])
    let seeded = base.seeded(botId: "garden", name: "Garden", color: "#00BCA6", at: now)
    XCTAssertEqual(seeded.rows.map(\.botId), ["kitchen", "garden", "ranch"])
    XCTAssertEqual(seeded.rows[1].phase, .starting); XCTAssertEqual(seeded.rows[1].since, now.timeIntervalSince1970)
    XCTAssertEqual(seeded.activeCount, 2); XCTAssertEqual(seeded.updatedAt, now.timeIntervalSince1970)
    XCTAssertEqual(seeded.seeded(botId: "garden", name: "Garden", color: nil, at: now), seeded)
    // A finished assistant sent to again starts over.
    let restarted = base.seeded(botId: "ranch", name: "Ranch", color: nil, at: now)
    XCTAssertEqual(restarted.rows.map(\.phase), [.waiting, .starting]); XCTAssertEqual(restarted.activeCount, 2)
    let fresh = AssistantActivityState.empty(at: now).seeded(botId: "garden", name: "Garden", color: nil, at: now)
    XCTAssertEqual(fresh.title, "Garden is starting"); XCTAssertEqual(fresh.compactLabel(stale: false), "1 active")
  }

  private func assistant(_ id: String, _ activity: String, pinned: Bool = false, at: TimeInterval? = nil) -> WidgetSnapshot.Assistant {
    .init(id: id, name: id, activity: activity, lastMessage: nil, lastMessageAt: at.map(Date.init(timeIntervalSince1970:)), color: nil, pinned: pinned)
  }
  func testWidgetOrderPutsAttentionThenWorkThenPinnedThenRecent() {
    let snapshot = WidgetSnapshot(scope: "a", generatedAt: Date(), assistants: [
      assistant("old", "idle", at: 10), assistant("recent", "done", at: 30), assistant("pinned", "idle", pinned: true, at: 1),
      assistant("working", "working"), assistant("blocked", "blocked"), assistant("never", "idle"), assistant("thinking", "thinking", at: 5),
    ])
    XCTAssertEqual(snapshot.ordered.map(\.id), ["blocked", "thinking", "working", "pinned", "recent", "old", "never"])
    XCTAssertEqual(snapshot.summary, "1 needs you · 2 working")
    XCTAssertEqual(WidgetSnapshot(scope: "a", generatedAt: Date(), assistants: [assistant("a", "idle")]).summary, "All caught up")
    XCTAssertEqual(snapshot.assistants.map(\.status), [nil, "Done", nil, "Working", "Needs your input", nil, "Thinking"])
    XCTAssertNil(assistant("a", "disconnected").phase); XCTAssertEqual(assistant("a", "napping").status, "Status unknown")
  }
  func testWidgetSnapshotGoesStaleAfterThirtyMinutesOnItsOwnTimeline() {
    let generated = Date(timeIntervalSince1970: 1_800_000_000)
    let snapshot = WidgetSnapshot(scope: "a", generatedAt: generated, assistants: [])
    XCTAssertFalse(snapshot.isStale(at: generated.addingTimeInterval(30 * 60 - 1)))
    XCTAssertTrue(snapshot.isStale(at: generated.addingTimeInterval(30 * 60)))
    let now = generated.addingTimeInterval(60)
    XCTAssertEqual(snapshot.timelineDates(now: now), [now, generated.addingTimeInterval(30 * 60)])
    XCTAssertEqual(snapshot.timelineDates(now: generated.addingTimeInterval(31 * 60)).count, 1)
  }
  private func temporarySnapshotURL() -> URL {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
    addTeardownBlock { try? FileManager.default.removeItem(at: directory) }
    return directory.appendingPathComponent("snapshot.json")
  }
  func testSnapshotStoreReloadsOnlyForChangesOrAge() {
    let url = temporarySnapshotURL()
    let start = Date(timeIntervalSince1970: 1_800_000_000)
    var value = WidgetSnapshot(scope: "a", generatedAt: start, assistants: [assistant("kitchen", "idle")])
    XCTAssertTrue(WidgetSnapshotStore.write(value, to: url))
    value.generatedAt = start.addingTimeInterval(60)
    XCTAssertFalse(WidgetSnapshotStore.write(value, to: url), "Same content a minute later")
    XCTAssertEqual(WidgetSnapshotStore.read(from: url)?.generatedAt, start)
    value.assistants[0].activity = "working"
    XCTAssertTrue(WidgetSnapshotStore.write(value, to: url))
    value.generatedAt = start.addingTimeInterval(11 * 60)
    XCTAssertTrue(WidgetSnapshotStore.write(value, to: url), "Unchanged but old enough to refresh its time")
    XCTAssertTrue(WidgetSnapshotStore.write(nil, to: url)); XCTAssertNil(WidgetSnapshotStore.read(from: url))
    XCTAssertFalse(WidgetSnapshotStore.write(nil, to: url))
  }
  private func bootstrap(connected: Bool = true) throws -> Bootstrap {
    func avatar(_ json: String) throws -> AvatarConfig { try JSONDecoder().decode(AvatarConfig.self, from: Data(json.utf8)) }
    let milk = LastMessage(text: "Milk is low", at: "2026-10-16T12:00:00Z")
    var kitchen = fixtureBot("kitchen", activity: .waiting, lastMessage: milk)
    kitchen.avatar = try avatar(##"{"mode":"geometric","color":"#FF9800"}"##)
    var garden = fixtureBot("garden", shared: false)
    garden.avatar = try avatar(#"{"mode":"portrait"}"#)
    return try minimalBootstrap(bots: [kitchen, garden], connected: connected) { $0.preferences.favorites = ["garden"] }
  }
  func testAppWritesSnapshotForTheAccountAndRemovesItOnSignOut() async throws {
    let url = temporarySnapshotURL()
    let store = AppStore()
    store.widgetSnapshotURL = url
    store.api = APIClient(baseURL: URL(string: "https://one.example.test")!)
    store.bootstrap = try bootstrap()
    let written = try XCTUnwrap(WidgetSnapshotStore.read(from: url))
    XCTAssertEqual(written.scope, store.scope)
    XCTAssertEqual(written.assistants.map(\.pinned), [false, true])
    XCTAssertEqual(written.assistants[0].lastMessage, "Milk is low")
    XCTAssertEqual(written.assistants[0].lastMessageAt, ServerDate.parse("2026-10-16T12:00:00Z"))
    XCTAssertEqual(written.assistants.map(\.color), ["#FF9800", nil])
    // An outage keeps the last good snapshot instead of refreshing its time, saying it could not check.
    store.bootstrap = try bootstrap(connected: false)
    XCTAssertEqual(WidgetSnapshotStore.read(from: url), written.marking(unchecked: nil))
    var other = try bootstrap(connected: false)
    other.user.id = "two"
    store.bootstrap = other
    XCTAssertNil(WidgetSnapshotStore.read(from: url), "A disconnected account switch removes the previous person's previews")
    await store.signOut(localOnly: true)
    XCTAssertNil(WidgetSnapshotStore.read(from: url))
  }

  func testWidgetSnapshotPopulatesApprovalIdAndRunIdFromOpenConversationAndConfirmations() throws {
    let url = temporarySnapshotURL()
    let boot = try bootstrap()
    var workingBoot = boot
    workingBoot.bots[1].activity = .working
    let direct = WidgetSnapshot(
      bootstrap: workingBoot,
      scope: "s1",
      at: Date(timeIntervalSince1970: 1_800_000_000),
      activeRuns: ["kitchen": "ignore-not-working", "garden": "run-garden"],
      pendingApprovals: ["kitchen": "cf-kitchen", "garden": "cf-working"]
    )
    XCTAssertEqual(direct.assistants.first { $0.id == "kitchen" }?.approvalId, "cf-kitchen")
    XCTAssertNil(direct.assistants.first { $0.id == "kitchen" }?.runId)
    XCTAssertEqual(direct.assistants.first { $0.id == "garden" }?.runId, "run-garden")
    XCTAssertEqual(direct.assistants.first { $0.id == "garden" }?.approvalId, "cf-working")

    let store = AppStore()
    store.widgetSnapshotURL = url
    store.api = APIClient(baseURL: URL(string: "https://one.example.test")!)
    store.conversation = Conversation(
      botId: "kitchen",
      messages: [],
      activity: Activity(state: .waiting),
      files: [],
      confirmations: [ActionConfirmation(id: "cf-open", botId: "kitchen", title: "Approve", summary: "Email", status: "pending")]
    )
    store.bootstrap = boot
    XCTAssertEqual(WidgetSnapshotStore.read(from: url)?.assistants.first { $0.id == "kitchen" }?.approvalId, "cf-open")

    // Resolved confirmation clears approvalId immediately.
    store.conversation?.confirmations = []
    store.publishWidgetSnapshot()
    XCTAssertNil(WidgetSnapshotStore.read(from: url)?.assistants.first { $0.id == "kitchen" }?.approvalId)
  }

  func testWidgetSyncCacheInvalidatesRunIdOnIdleAndRevalidatesAfterCooldown() throws {
    let url = temporarySnapshotURL()
    let store = AppStore()
    store.widgetSnapshotURL = url
    store.api = APIClient(baseURL: URL(string: "https://one.example.test")!)
    defer { WidgetSyncCache.clear() }

    var workingBoot = try bootstrap()
    workingBoot.bots[1].activity = .working
    store.bootstrap = workingBoot
    let scope = try XCTUnwrap(store.scope)
    let t0 = Date(timeIntervalSince1970: 1_800_000_000)

    WidgetSyncCache.store(
      WidgetLiveMetadata(activeRuns: ["garden": "run-a"], pendingApprovals: [:]),
      for: scope,
      at: t0
    )
    store.publishWidgetSnapshot(at: t0)
    XCTAssertEqual(WidgetSnapshotStore.read(from: url)?.assistants.first { $0.id == "garden" }?.runId, "run-a")
    XCTAssertFalse(WidgetSyncCache.isCooldownElapsed(for: scope, at: t0.addingTimeInterval(5)))
    XCTAssertTrue(WidgetSyncCache.isCooldownElapsed(for: scope, at: t0.addingTimeInterval(10)))

    // Transition to idle drops cached `run-a` immediately.
    var idleBoot = workingBoot
    idleBoot.bots[1].activity = .idle
    store.bootstrap = idleBoot
    store.publishWidgetSnapshot(at: t0.addingTimeInterval(1))
    XCTAssertNil(WidgetSyncCache.value(for: scope)?.activeRuns["garden"])
    XCTAssertNil(WidgetSnapshotStore.read(from: url)?.assistants.first { $0.id == "garden" }?.runId)

    // Next working session does not inherit stale `run-a`.
    store.bootstrap = workingBoot
    store.publishWidgetSnapshot(at: t0.addingTimeInterval(2))
    XCTAssertNil(WidgetSnapshotStore.read(from: url)?.assistants.first { $0.id == "garden" }?.runId)
  }

  func testFreshWidgetSyncCacheOverridesStaleConversationCacheAfterIdleTransition() throws {
    let url = temporarySnapshotURL()
    let store = AppStore()
    store.widgetSnapshotURL = url
    store.api = APIClient(baseURL: URL(string: "https://one.example.test")!)
    defer { WidgetSyncCache.clear() }

    var workingBoot = try bootstrap()
    workingBoot.bots[1].activity = .working
    store.conversationCache["garden"] = Conversation(
      botId: "garden",
      messages: [],
      activity: Activity(state: .working, runId: "run-a"),
      files: [],
      confirmations: [
        ActionConfirmation(id: "cf-a", botId: "garden", title: "Old", summary: "Old", status: "pending")
      ]
    )
    store.conversation = nil
    store.bootstrap = workingBoot
    let scope = try XCTUnwrap(store.scope)
    let t0 = Date(timeIntervalSince1970: 1_800_000_000)

    // Transition through idle drops stale cached run-a before a new run starts.
    var idleBoot = workingBoot
    idleBoot.bots[1].activity = .idle
    store.bootstrap = idleBoot
    store.publishWidgetSnapshot(at: t0)
    // The chat's own copy keeps the ID, which Retry needs. Widgets ignore it once the next run starts.
    XCTAssertEqual(store.conversationCache["garden"]?.activity.runId, "run-a")
    store.bootstrap = workingBoot
    store.publishWidgetSnapshot(at: t0)
    XCTAssertNil(WidgetSnapshotStore.read(from: url)?.assistants.first { $0.id == "garden" }?.runId)

    // Run B starts and background metadata refresh populates fresh run-b / cf-b.
    store.bootstrap = workingBoot
    WidgetSyncCache.store(
      WidgetLiveMetadata(activeRuns: ["garden": "run-b"], pendingApprovals: ["garden": "cf-b"]),
      for: scope,
      at: t0.addingTimeInterval(1)
    )
    store.publishWidgetSnapshot(at: t0.addingTimeInterval(1))
    let assistant = WidgetSnapshotStore.read(from: url)?.assistants.first { $0.id == "garden" }
    XCTAssertEqual(assistant?.runId, "run-b")
    XCTAssertEqual(assistant?.approvalId, "cf-b")
    XCTAssertTrue(assistant?.needsAttention == true)
  }

  /// A roster from the server's cache can be stale either way, so an assistant it leaves out stays on the
  /// widgets, in Spotlight and Siri and among the notification pictures, and the snapshot keeps its age. A
  /// connected roster prunes them with a new snapshot, whose age a background read that began earlier never
  /// overwrites (`testAReadThatFinishesAfterANewerSnapshotLeavesItAlone`).
  func testACachedRosterLeavesTheSystemSurfacesWholeAndAConnectedOnePrunesThem() throws {
    let url = temporarySnapshotURL()
    let store = AppStore()
    store.widgetSnapshotURL = url
    let suite = "spotlight-test-" + UUID().uuidString
    let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
    addTeardownBlock { defaults.removePersistentDomain(forName: suite) }
    let index = RecordingSpotlight()
    store.spotlight = AssistantSpotlight(index: index, defaults: defaults)
    let root = url.deletingLastPathComponent().appendingPathComponent("senders", isDirectory: true)
    var avatars = SenderAvatars(root: root) { avatar, _ in Data((avatar.color ?? "").utf8) }
    avatars.forget = { _ in }
    store.senderAvatars = avatars
    store.api = APIClient(baseURL: URL(string: "https://one.example.test")!)
    store.bootstrap = try bootstrap()
    let written = try XCTUnwrap(WidgetSnapshotStore.read(from: url))
    let account = NotificationActions.accountMarker("one")
    let picture = try XCTUnwrap(NotificationSenders.avatarURL(account: account, botId: "kitchen", root: root))
    XCTAssertTrue(FileManager.default.fileExists(atPath: picture.path))
    // The runtime is not connected and the roster lists only Garden.
    var down = try bootstrap(connected: false)
    down.bots = down.bots.filter { $0.id == "garden" }
    down.bots[0].activity = .disconnected
    index.clear()
    store.bootstrap = down
    XCTAssertEqual(WidgetSnapshotStore.read(from: url), written.marking(unchecked: nil),
      "The widgets keep Kitchen, with the snapshot's real age, and say neither was checked")
    XCTAssertEqual(index.calls, [], "Spotlight and Siri's names keep it")
    XCTAssertTrue(FileManager.default.fileExists(atPath: picture.path), "Its notification picture stays")
    // A connected roster without Kitchen: that is the word.
    var up = try bootstrap()
    up.bots = up.bots.filter { $0.id == "garden" }
    store.bootstrap = up
    let pruned = try XCTUnwrap(WidgetSnapshotStore.read(from: url))
    XCTAssertEqual(pruned.assistants.map(\.id), ["garden"])
    XCTAssertEqual(index.calls, ["delete kitchen", "index "])
    XCTAssertFalse(FileManager.default.fileExists(atPath: picture.path))
  }

  func testLiveActivityInstallationIdsStayStableWithinAnAccountAndSeparateAccounts() {
    let first = "test-one-\(UUID().uuidString)", second = "test-two-\(UUID().uuidString)"
    defer {
      UserDefaults.standard.removeObject(forKey: "liveActivity.deviceId.\(first)")
      UserDefaults.standard.removeObject(forKey: "liveActivity.deviceId.\(second)")
    }
    let one = LiveActivityController.deviceId(for: first)
    XCTAssertNotNil(UUID(uuidString: one))
    XCTAssertEqual(LiveActivityController.deviceId(for: first), one)
    XCTAssertNotEqual(LiveActivityController.deviceId(for: second), one)
  }

  @MainActor private final class FakeLiveActivity: LiveActivityHandle {
    let id: String
    let scope: String
    var isLive = true
    var pushTokenData: Data?
    var updates: [AssistantActivityState] = []
    var ended = false

    init(id: String = "act-1", scope: String, token: Data? = Data([0xaa, 0xbb])) {
      self.id = id
      self.scope = scope
      self.pushTokenData = token
    }

    func update(content: ActivityContent<AssistantActivityState>) async {
      updates.append(content.state)
    }

    func end(content: ActivityContent<AssistantActivityState>?, dismissalPolicy: ActivityUIDismissalPolicy) async {
      ended = true
      isLive = false
    }
  }

  func testLiveActivityUpdatesOnlyOnRosterActivityChangeAndDeduplicatesTokenRegistration() async throws {
    let statusJSON = OSAllocatedUnfairLock(initialState: """
      {"available":true,"state":{"title":"Kitchen working","activeCount":1,"attentionCount":0,"updatedAt":1760000000,
       "rows":[{"botId":"kitchen","name":"Kitchen","phase":"working","status":"Working"}]}}
      """)
    let server = FakeServer { request in
      if request.httpMethod == "PUT" { return .init(body: "{}") }
      return .init(body: statusJSON.withLock { $0 })
    }
    defer { FakeExchange.remove(host: server.origin.host!) }

    let store = AppStore()
    store.widgetSnapshotURL = nil
    store.api = server.api(token: "tok")
    let boot = try bootstrap()
    store.bootstrap = boot
    let scope = try XCTUnwrap(store.scope)
    defer { store.suspend() }

    let activity = FakeLiveActivity(id: "act-1", scope: scope, token: Data([0x01, 0x02]))
    var clock = Date(timeIntervalSince1970: 1_800_000_000)
    let controller = LiveActivityController()
    controller.store = store
    controller.now = { clock }
    controller.systemAllowedOverride = true
    controller.liveActivities = { [activity] }
    var bgStarted = 0, bgEnded = 0
    controller.beginBackgroundTask = { _, _ in bgStarted += 1; return UIBackgroundTaskIdentifier(rawValue: 42) }
    controller.endBackgroundTask = { _ in bgEnded += 1 }

    // Showing twice with one unchanged token registers only once.
    let activeState = AssistantActivityState(
      title: "Kitchen working", activeCount: 1, attentionCount: 0, updatedAt: 1_800_000_000,
      rows: [row("kitchen", .working)]
    )
    await controller.show(activeState, scope: scope)
    await controller.show(activeState, scope: scope)
    let puts = { server.requests.filter { $0.httpMethod == "PUT" && $0.url?.path == "/api/native/live-activity" }.count }
    let gets = { server.requests.filter { $0.httpMethod == "GET" && $0.url?.path == "/api/native/live-activity" }.count }
    XCTAssertEqual(puts(), 1, "Unchanged activity ID and push token must not PUT twice")

    // Running activity with an unchanged roster across a simulated minute sends no GET requests.
    controller.rosterDidUpdate(boot.bots, scope: scope)
    for _ in 0..<4 {
      clock = clock.addingTimeInterval(15)
      controller.rosterDidUpdate(boot.bots, scope: scope)
    }
    await controller.waitForScheduledUpdates()
    XCTAssertEqual(gets(), 0, "Unchanged roster over a simulated minute must not poll /native/live-activity")

    // Changing an assistant's activity triggers one status read.
    var changed = boot
    changed.bots[0].activity = .working
    controller.rosterDidUpdate(changed.bots, scope: scope)
    await controller.waitForScheduledUpdates()
    XCTAssertEqual(gets(), 1, "An activity change must trigger one /native/live-activity read")

    // Leaving for background runs one status read inside a background task and ends when activeCount hits zero.
    statusJSON.withLock {
      $0 = """
      {"available":true,"state":{"title":"All done","activeCount":0,"attentionCount":0,"updatedAt":1760000100,"rows":[]}}
      """
    }
    store.suspend(forBackground: true)
    controller.background()
    await controller.waitForScheduledUpdates()
    XCTAssertEqual(gets(), 2)
    XCTAssertEqual(bgStarted, 1)
    XCTAssertEqual(bgEnded, 1)
    XCTAssertTrue(activity.ended, "Reaching activeCount == 0 must end the activity")
  }

  func testUpdateOfferComparesBuildsAndRequiresHTTPS() {
    let url = "https://testflight.apple.com/join/CODE"
    XCTAssertEqual(AppUpdate.evaluate(NativeAppInfo(latestBuild: 12, updateUrl: url), installedBuild: 11), .available(URL(string: url)!))
    XCTAssertEqual(AppUpdate.evaluate(NativeAppInfo(latestBuild: 12, updateUrl: url), installedBuild: 12), .upToDate)
    XCTAssertEqual(AppUpdate.evaluate(NativeAppInfo(latestBuild: 12, updateUrl: url), installedBuild: 13), .upToDate)
    XCTAssertNil(AppUpdate.evaluate(nil, installedBuild: 11))
    XCTAssertNil(AppUpdate.evaluate(NativeAppInfo(latestBuild: 12, updateUrl: url), installedBuild: nil))
    for unsafe in ["http://testflight.apple.com/join/CODE", "itms-services://?action=download", "javascript:alert(1)", "https:///nohost"] {
      XCTAssertNil(AppUpdate.evaluate(NativeAppInfo(latestBuild: 12, updateUrl: unsafe), installedBuild: 11), unsafe)
    }
  }

  func testDeepLinksMapToNotificationPathsAndRejectEverythingElse() throws {
    XCTAssertEqual(DeepLink.relativePath(for: URL(string: "agentinterface://open?bot=kitchen")!), "/?bot=kitchen")
    XCTAssertEqual(DeepLink.relativePath(for: DeepLink.bot("a b&c")), "/?bot=a%20b%26c")
    XCTAssertEqual(DeepLink.relativePath(for: DeepLink.today), "/?view=today")
    XCTAssertEqual(DeepLink.relativePath(for: DeepLink.search), "/?view=search")
    XCTAssertEqual(DeepLink.relativePath(for: DeepLink.saved), "/?view=saved")
    XCTAssertEqual(DeepLink.relativePath(for: DeepLink.group("room-1")), "/?group=room-1")
    XCTAssertEqual(DeepLink.relativePath(for: DeepLink.routine(botId: "kitchen", routineId: "morning")), "/?bot=kitchen&routine=morning")
    let origin = URL(string: "https://app.example.test")!
    XCTAssertEqual(NotificationController.botId(from: try XCTUnwrap(DeepLink.relativePath(for: DeepLink.bot("a b&c"))), origin: origin), "a b&c")
    for rejected in ["agentinterface://auth/callback?code=x&bot=kitchen", "agentinterface://open/other?bot=kitchen",
      "https://open?bot=kitchen", "agentinterface://open?bot=", "agentinterface://open?group=", "agentinterface://open?view=settings", "other://open?bot=kitchen"] {
      XCTAssertNil(DeepLink.relativePath(for: URL(string: rejected)!), rejected)
    }
  }

  func testNotificationDestinationParsesAllSupportedURLFormsAndResetsPendingListenOnToday() async throws {
    let origin = URL(string: "https://app.example.test")!
    let table: [(String, NotificationController.Destination?)] = [
      (try XCTUnwrap(DeepLink.relativePath(for: DeepLink.home)), .home),
      (try XCTUnwrap(DeepLink.relativePath(for: DeepLink.today)), .today),
      (try XCTUnwrap(DeepLink.relativePath(for: DeepLink.search)), .search),
      ("/?view=find", .search),
      (try XCTUnwrap(DeepLink.relativePath(for: DeepLink.saved)), .saved),
      ("/?view=search&tab=saved", .saved),
      ("/?view=search&tab=automations", .automations),
      ("/?view=outputs", .outputs),
      ("/?view=lists", .lists),
      ("/?view=accounts", .accounts),
      (try XCTUnwrap(DeepLink.relativePath(for: DeepLink.group("room-1"))), .group("room-1")),
      ("/?view=group&room=family", .group("family")),
      (try XCTUnwrap(DeepLink.relativePath(for: DeepLink.bot("a b&c"))), .chat(botId: "a b&c", routineId: nil, listen: false)),
      (try XCTUnwrap(DeepLink.relativePath(for: DeepLink.bot("kitchen", listen: true), allowListen: true)), .chat(botId: "kitchen", routineId: nil, listen: true)),
      (try XCTUnwrap(DeepLink.relativePath(for: DeepLink.routine(botId: "kitchen", routineId: "morning"))), .chat(botId: "kitchen", routineId: "morning", listen: false)),
      // Rejected forms: wrong origin, protocol-relative, non-root path, unknown view, empty IDs.
      ("https://other.example.test/?view=today", nil),
      ("http://app.example.test/?bot=kitchen", nil),
      ("//other.example.test/?bot=kitchen", nil),
      ("/api/files/1?bot=kitchen", nil),
      ("/?view=settings", nil),
      ("/?group=", nil),
      ("/?view=group&room=", nil),
      ("/?bot=", nil),
    ]
    for (path, expected) in table {
      XCTAssertEqual(NotificationController.destination(for: path, origin: origin), expected, path)
    }

    // Navigating to Today resets pendingListen just like every other destination branch.
    let store = AppStore()
    store.widgetSnapshotURL = nil
    store.api = APIClient(baseURL: origin)
    store.bootstrap = try bootstrap()
    defer { store.suspend() }
    let controller = NotificationController()
    controller.store = store
    controller.pendingListen = true
    controller.pendingURL = "/?view=today"
    await controller.openPendingConversation()
    XCTAssertNotNil(store.todayRequest)
    XCTAssertFalse(controller.pendingListen)
    XCTAssertNil(controller.pendingURL)
  }
  /// iOS ends the app when a feature asks for a device permission without a purpose string, and
  /// the simulator hides the camera, so only this check catches a missing one.
  func testEveryRequestedDevicePermissionHasAPurposeString() {
    for key in [
      "NSCameraUsageDescription", "NSMicrophoneUsageDescription",
      "NSCalendarsFullAccessUsageDescription", "NSRemindersFullAccessUsageDescription",
      "NSFaceIDUsageDescription", "NSAlarmKitUsageDescription", "NSPhotoLibraryAddUsageDescription",
    ] {
      let purpose = Bundle.main.object(forInfoDictionaryKey: key) as? String
      XCTAssertFalse(purpose?.isEmpty ?? true, key)
    }
  }

  func testAPushedActivityEndsBesideTheAppsOwnOrForAnotherAccount() {
    XCTAssertTrue(LiveActivityController.shouldEnd(scope: "one", signedIn: "one", among: [(id: "local", scope: "one")]))
    XCTAssertFalse(LiveActivityController.shouldEnd(scope: "one", signedIn: "one", among: []), "The first activity is kept")
    XCTAssertTrue(LiveActivityController.shouldEnd(scope: "one", signedIn: "two", among: []), "A start that arrived after sign-out goes")
    XCTAssertTrue(LiveActivityController.shouldEnd(scope: "one", signedIn: nil, among: []),
      "Nobody signed in here, as after an offline sign-out")
    XCTAssertFalse(LiveActivityController.shouldEnd(scope: "one", signedIn: "one", among: [(id: "old", scope: "two")]),
      "Another account's leftover is ended by the foreground check, not by keeping this one out")
  }

  func testWidgetSnapshotStoreDistinguishesChangedUnchangedAndFailedWrites() throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("snap-write-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    addTeardownBlock { try? FileManager.default.removeItem(at: dir) }

    // Parent path is a regular file -> writeResult returns .failed and write returns false.
    let blocker = dir.appendingPathComponent("not-a-dir")
    try Data("x".utf8).write(to: blocker)
    let badURL = blocker.appendingPathComponent("snapshot.json")
    let start = Date(timeIntervalSince1970: 1_800_000_000)
    let snap = WidgetSnapshot(scope: "a", generatedAt: start, assistants: [assistant("kitchen", "idle")])
    XCTAssertEqual(WidgetSnapshotStore.writeResult(snap, to: badURL), .failed)
    XCTAssertFalse(WidgetSnapshotStore.write(snap, to: badURL))
    XCTAssertNil(WidgetSnapshotStore.read(from: badURL))

    // Valid target: changed -> unchanged -> changed on update -> changed on remove.
    let goodURL = dir.appendingPathComponent("widgets").appendingPathComponent("snapshot.json")
    XCTAssertEqual(WidgetSnapshotStore.writeResult(snap, to: goodURL), .changed)
    XCTAssertEqual(WidgetSnapshotStore.writeResult(snap, to: goodURL), .unchanged)
    var next = snap
    next.assistants[0].activity = "working"
    XCTAssertEqual(WidgetSnapshotStore.writeResult(next, to: goodURL), .changed)
    XCTAssertEqual(WidgetSnapshotStore.writeResult(nil, to: goodURL), .changed)
    XCTAssertEqual(WidgetSnapshotStore.writeResult(nil, to: goodURL), .unchanged)
  }

  func testWorkingAssistantWithPendingApprovalIsCountedOnceUnderHighestStanding() {
    let start = Date(timeIntervalSince1970: 1_800_000_000)
    let workingWithApproval = WidgetSnapshot.Assistant(
      id: "kitchen", name: "Kitchen", activity: "working", lastMessage: nil, lastMessageAt: start,
      color: nil, pinned: true, approvalId: "ap-1", runId: "run-1", approvalTitle: "Send email")
    let snap = WidgetSnapshot(scope: "a", generatedAt: start, assistants: [workingWithApproval])
    XCTAssertEqual(workingWithApproval.standing, .needsYou)
    XCTAssertEqual(snap.attentionCount, 1)
    XCTAssertEqual(snap.workingCount, 0)
    XCTAssertEqual(snap.summary, "1 needs you")
    XCTAssertEqual(snap.glance(at: start).label, "1 needs you")

    // After approval resolves, assistant counts as working.
    var resolved = workingWithApproval
    resolved.approvalId = nil
    resolved.approvalTitle = nil
    let after = WidgetSnapshot(scope: "a", generatedAt: start, assistants: [resolved])
    XCTAssertEqual(resolved.standing, .working)
    XCTAssertEqual(after.attentionCount, 0)
    XCTAssertEqual(after.workingCount, 1)
    XCTAssertEqual(after.summary, "1 working")
  }
}
