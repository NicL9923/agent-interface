import XCTest
@testable import AgentInterface

/// Widgets kept current while the app is not open.
@MainActor final class BackgroundWidgetRefreshTests: XCTestCase {
  private func temporarySnapshotURL() -> URL {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
    addTeardownBlock { try? FileManager.default.removeItem(at: directory) }
    return directory.appendingPathComponent("snapshot.json")
  }

  private func refreshing(with fake: FakeServer, client: @escaping @MainActor () -> APIClient?) -> URL {
    let url = temporarySnapshotURL()
    let (oldClient, oldURL) = (BackgroundRefresh.client, BackgroundRefresh.snapshotURL)
    BackgroundRefresh.client = client
    BackgroundRefresh.snapshotURL = url
    addTeardownBlock { @MainActor in BackgroundRefresh.client = oldClient; BackgroundRefresh.snapshotURL = oldURL }
    return url
  }

  func testABackgroundPushOrRefreshRewritesTheSnapshotForTheSignedInAccount() async throws {
    let fake = FakeServer()
    fake.reply = .init(body: bootstrapJSON())
    let api = fake.api()
    let url = refreshing(with: fake) { api }
    let refreshed = await BackgroundRefresh.refreshWidgets()
    XCTAssertTrue(refreshed)
    XCTAssertEqual(fake.requests.first?.url?.path, "/api/bootstrap")
    let written = try XCTUnwrap(WidgetSnapshotStore.read(from: url))
    XCTAssertEqual(written.scope, AppStore.scope(server: fake.origin, userId: "one"), "The same scope the open app writes")
    XCTAssertEqual(written.assistants.map(\.activity), ["waiting"])
  }

  func testWidgetActivityArrivesWithTheRosterInOneRead() async throws {
    let fake = FakeServer()
    var bootstrap = try minimalBootstrap(bots: (0...6).map { fixtureBot("bot-\($0)", activity: .working) })
    bootstrap.widgetActivity = WidgetLiveMetadata(activeRuns: ["bot-6": "seventh"], pendingApprovals: ["bot-6": "question"], approvalTitles: ["question": "Send?"])
    fake.reply = .init(body: String(decoding: try JSONEncoder().encode(bootstrap), as: UTF8.self))
    let api = fake.api()
    let url = refreshing(with: fake) { api }
    let refreshed = await BackgroundRefresh.refreshWidgets()
    XCTAssertTrue(refreshed)
    XCTAssertEqual(fake.requests.count, 1)
    XCTAssertTrue(fake.requests.first?.url?.query?.contains("activity=1") == true)
    let seventh = try XCTUnwrap(WidgetSnapshotStore.read(from: url)?.assistants.first { $0.id == "bot-6" })
    XCTAssertEqual(seventh.runId, "seventh")
    XCTAssertEqual(seventh.approvalTitle, "Send?")
  }

  func testAnOutageOrAChangedSignInLeavesTheSnapshotAlone() async {
    let fake = FakeServer()
    fake.reply = .init(body: bootstrapJSON(connected: false))
    let api = fake.api()
    var current: APIClient? = api
    let url = refreshing(with: fake) { current }
    let outage = await BackgroundRefresh.refreshWidgets()
    XCTAssertFalse(outage)
    XCTAssertNil(WidgetSnapshotStore.read(from: url), "An outage never refreshes the snapshot's time")
    // Signed out while the read was out: the previous person's names must not come back.
    let body = bootstrapJSON(), signOut = SignOutDuringRead()
    let late = FakeServer(answer: { _ in signOut.happened = true; return .init(body: body) })
    let lateAPI = late.api()
    current = lateAPI
    BackgroundRefresh.client = { signOut.happened ? nil : current }
    let signedOut = await BackgroundRefresh.refreshWidgets()
    XCTAssertFalse(signedOut)
    XCTAssertNil(WidgetSnapshotStore.read(from: url))
    current = nil
    let nobody = await BackgroundRefresh.refreshWidgets()
    XCTAssertFalse(nobody)
  }

  /// A roster from the server's cache, whose rows say so, can be stale either way, so the background read
  /// writes nothing from it: that could drop an assistant the open app still lists, or bring one back.
  func testABackgroundReadOfACachedRosterLeavesTheSnapshotAlone() async {
    let fake = FakeServer()
    fake.reply = .init(body: bootstrapJSON(activity: .disconnected))
    let api = fake.api()
    let url = refreshing(with: fake) { api }
    let refreshed = await BackgroundRefresh.refreshWidgets()
    XCTAssertFalse(refreshed)
    XCTAssertNil(WidgetSnapshotStore.read(from: url), "A cached roster never replaces the snapshot")
  }

  func testAReadThatFinishesAfterANewerSnapshotLeavesItAlone() async throws {
    let fake = FakeServer()
    fake.reply = .init(body: bootstrapJSON(activity: .working))
    let api = fake.api()
    let url = refreshing(with: fake) { api }
    let started = Date(timeIntervalSince1970: 1_800_000_000)
    // The app opened during the read and wrote what it showed, a minute later.
    let newer = WidgetSnapshot(scope: "one", generatedAt: started.addingTimeInterval(60), assistants: [])
    XCTAssertTrue(WidgetSnapshotStore.write(newer, to: url))
    let late = await BackgroundRefresh.refreshWidgets(at: { started })
    XCTAssertFalse(late)
    XCTAssertEqual(WidgetSnapshotStore.read(from: url), newer)
    // A read that began after it replaces it, dated when the read began.
    let current = await BackgroundRefresh.refreshWidgets(at: { started.addingTimeInterval(120) })
    XCTAssertTrue(current)
    XCTAssertEqual(WidgetSnapshotStore.read(from: url)?.generatedAt, started.addingTimeInterval(120))
  }

  func testBackgroundRefreshPopulatesActiveRunIdsAndPendingApprovalsFromExistingEndpoints() async throws {
    let stub = BackgroundMetadataStub(
      activity: "working",
      runId: "run-7",
      confirmationsJSON: #"{"confirmations":[{"id":"cf-1","botId":"kitchen","botName":"Kitchen","kind":"send_email","title":"Send?","summary":"Email","status":"pending"}]}"#,
      conversationStatus: 200,
      conversationJSON: #"{"botId":"ranch","messages":[],"activity":{"state":"working","runId":"run-7"},"files":[]}"#
    )
    let fake = FakeServer { request in
      let path = request.url?.path ?? ""
      if path == "/api/bootstrap" {
        return .init(body: minimalBootstrapJSON(bots: [fixtureBot("kitchen", activity: .waiting), fixtureBot("ranch", activity: .working)]))
      }
      if path == "/api/confirmations" {
        return .init(body: stub.confirmations())
      }
      if path == "/api/bots/ranch/conversation" {
        return stub.conversationReply()
      }
      return .init(body: "{}")
    }
    let api = fake.api()
    let url = refreshing(with: fake) { api }
    let t0 = Date(timeIntervalSince1970: 1_800_000_000)

    let firstRefreshed = await BackgroundRefresh.refreshWidgets(at: { t0 })
    XCTAssertTrue(firstRefreshed)
    let first = try XCTUnwrap(WidgetSnapshotStore.read(from: url))
    XCTAssertEqual(first.assistants.first { $0.id == "kitchen" }?.approvalId, "cf-1")
    XCTAssertEqual(first.assistants.first { $0.id == "ranch" }?.runId, "run-7")
    XCTAssertEqual(fake.requests.first { $0.url?.path == "/api/bots/ranch/conversation" }?.url?.query, "turns=0&compactTools=1&livePreviews=1")

    // Transient conversation failure preserves the prior same-scope runId.
    stub.setConversation(status: 500, json: #"{"error":"boom"}"#)
    let fallbackRefreshed = await BackgroundRefresh.refreshWidgets(at: { t0.addingTimeInterval(60) })
    XCTAssertTrue(fallbackRefreshed)
    let fallback = try XCTUnwrap(WidgetSnapshotStore.read(from: url))
    XCTAssertEqual(fallback.assistants.first { $0.id == "ranch" }?.runId, "run-7")

    // Successful empty server responses clear stale runId and approvalId.
    stub.setConversation(
      status: 200,
      json: #"{"botId":"ranch","messages":[],"activity":{"state":"working"},"files":[]}"#
    )
    stub.setConfirmations(#"{"confirmations":[]}"#)
    let clearedRefreshed = await BackgroundRefresh.refreshWidgets(at: { t0.addingTimeInterval(120) })
    XCTAssertTrue(clearedRefreshed)
    let cleared = try XCTUnwrap(WidgetSnapshotStore.read(from: url))
    XCTAssertNil(cleared.assistants.first { $0.id == "kitchen" }?.approvalId)
    XCTAssertNil(cleared.assistants.first { $0.id == "ranch" }?.runId)
  }

  func testWorkingBotGetsPendingApprovalAndClearsStaleRunAcrossIdleTransition() async throws {
    let stub = BackgroundMetadataStub(
      activity: "working",
      runId: "run-a",
      confirmationsJSON: #"{"confirmations":[{"id":"cf-work","botId":"ranch","botName":"Ranch","kind":"send_email","title":"Send?","summary":"Email","status":"pending"}]}"#,
      conversationStatus: 200,
      conversationJSON: ""
    )
    let fake = FakeServer { request in
      let path = request.url?.path ?? ""
      if path == "/api/bootstrap" {
        let currentActivity = stub.activityValue()
        let ranch = fixtureBot("ranch", activity: ActivityState(rawValue: currentActivity) ?? .unknown)
        return .init(body: minimalBootstrapJSON(bots: [ranch]))
      }
      if path == "/api/confirmations" {
        return .init(body: stub.confirmations())
      }
      if path == "/api/bots/ranch/conversation" {
        let currentRunId = stub.runIdValue()
        return .init(body: #"{"botId":"ranch","messages":[],"activity":{"state":"working","runId":"\#(currentRunId)"},"files":[]}"#)
      }
      return .init(body: "{}")
    }
    let api = fake.api()
    let url = refreshing(with: fake) { api }
    let t0 = Date(timeIntervalSince1970: 1_800_000_000)

    // Working-only bot still fetches /confirmations and gets both run-a and cf-work.
    let firstRefreshed = await BackgroundRefresh.refreshWidgets(at: { t0 })
    XCTAssertTrue(firstRefreshed)
    let first = try XCTUnwrap(WidgetSnapshotStore.read(from: url))
    XCTAssertEqual(first.assistants.first { $0.id == "ranch" }?.runId, "run-a")
    XCTAssertEqual(first.assistants.first { $0.id == "ranch" }?.approvalId, "cf-work")
    XCTAssertTrue(fake.requests.contains { $0.url?.path == "/api/confirmations" })

    // Going idle clears run-a.
    stub.setState(activity: "idle", confirmationsJSON: #"{"confirmations":[]}"#)
    let idleRefreshed = await BackgroundRefresh.refreshWidgets(at: { t0.addingTimeInterval(30) })
    XCTAssertTrue(idleRefreshed)
    let idle = try XCTUnwrap(WidgetSnapshotStore.read(from: url))
    XCTAssertNil(idle.assistants.first { $0.id == "ranch" }?.runId)
    XCTAssertNil(idle.assistants.first { $0.id == "ranch" }?.approvalId)

    // Next working session fetches fresh run-b instead of stale run-a.
    stub.setState(activity: "working", runId: "run-b")
    let secondRefreshed = await BackgroundRefresh.refreshWidgets(at: { t0.addingTimeInterval(60) })
    XCTAssertTrue(secondRefreshed)
    let second = try XCTUnwrap(WidgetSnapshotStore.read(from: url))
    XCTAssertEqual(second.assistants.first { $0.id == "ranch" }?.runId, "run-b")
  }

  func testOnlyAWidgetRefreshPushAsksForIt() {
    XCTAssertTrue(BackgroundRefresh.requested(by: ["aps": ["content-available": 1], "refresh": ["widgets"]]))
    XCTAssertFalse(BackgroundRefresh.requested(by: ["aps": ["content-available": 1], "clear": ["tags": ["a"]]]))
    XCTAssertFalse(BackgroundRefresh.requested(by: ["refresh": "widgets"]))
  }

  func testTheAppMayRunItsRefreshTaskAndPlayAudioInTheBackground() throws {
    let info = try XCTUnwrap(Bundle.main.infoDictionary)
    let modes = try XCTUnwrap(info["UIBackgroundModes"] as? [String])
    XCTAssertTrue(Set(modes).isSuperset(of: ["audio", "fetch", "remote-notification"]))
    XCTAssertEqual(info["BGTaskSchedulerPermittedIdentifiers"] as? [String], [BackgroundRefresh.taskIdentifier])
    XCTAssertTrue((info["NSUserActivityTypes"] as? [String])?.contains(ChatHandoff.activityType) == true)
  }
}

/// Thread-safe mutable reply holder used from `FakeServer`'s URLProtocol thread without
/// capturing `@MainActor`-isolated local variables in Swift 6.
private final class BackgroundMetadataStub: @unchecked Sendable {
  private let lock = NSLock()
  private var activity: String
  private var runId: String
  private var confirmationsJSON: String
  private var conversationStatus: Int
  private var conversationJSON: String

  init(
    activity: String,
    runId: String,
    confirmationsJSON: String,
    conversationStatus: Int,
    conversationJSON: String
  ) {
    self.activity = activity
    self.runId = runId
    self.confirmationsJSON = confirmationsJSON
    self.conversationStatus = conversationStatus
    self.conversationJSON = conversationJSON
  }

  func activityValue() -> String { lock.withLock { activity } }
  func runIdValue() -> String { lock.withLock { runId } }
  func confirmations() -> String { lock.withLock { confirmationsJSON } }
  func conversationReply() -> FakeServer.Reply {
    lock.withLock { .init(status: conversationStatus, body: conversationJSON) }
  }
  func setConversation(status: Int, json: String) {
    lock.withLock {
      conversationStatus = status
      conversationJSON = json
    }
  }
  func setConfirmations(_ json: String) {
    lock.withLock { confirmationsJSON = json }
  }
  func setState(activity: String, runId: String? = nil, confirmationsJSON: String? = nil) {
    lock.withLock {
      self.activity = activity
      if let runId { self.runId = runId }
      if let confirmationsJSON { self.confirmationsJSON = confirmationsJSON }
    }
  }
}

/// Set from the fake server's thread when a read arrives, to sign out while it is out.
private final class SignOutDuringRead: @unchecked Sendable {
  private let lock = NSLock()
  private var value = false
  var happened: Bool {
    get { lock.withLock { value } }
    set { lock.withLock { value = newValue } }
  }
}
