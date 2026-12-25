import XCTest

@testable import WildBotsMacCore

/// A server-side socket stand-in. It refuses anything a test did not script: a send after
/// close throws, as a real socket would.
final class FakeSocket: LinkSocket, @unchecked Sendable {
  private let lock = NSLock()
  private var inbox: [Result<String, LinkClosed>] = []
  private var waiter: CheckedContinuation<String, Error>?
  private var _sent: [String] = []
  private var _closedByClient: Int?
  private var held: CheckedContinuation<Void, Never>?
  private var holdNext = false
  private var releasedHold = false
  var pingSucceeds = true
  /// When set, every ping and send throws, as a socket the network dropped does.
  var failsIO: Bool {
    get { lock.withLock { _failsIO } }
    set { lock.withLock { _failsIO = newValue } }
  }
  private var _failsIO = false
  /// When set, only sends throw.
  var sendsFail: Bool {
    get { lock.withLock { _sendsFail } }
    set { lock.withLock { _sendsFail = newValue } }
  }
  private var _sendsFail = false
  private var _lastDelivered: String?
  private var _onFrameProcessed: ((String) -> Void)?

  func onFrameProcessed(_ handler: @escaping (String) -> Void) { lock.withLock { _onFrameProcessed = handler } }

  /// The next send goes out and then does not return until `releaseHold()`, like a send whose
  /// completion arrives late, so a test can stop and restart the client in between.
  func holdNextSend() { lock.withLock { holdNext = true } }
  func releaseHold() {
    let waiting = lock.withLock { () -> CheckedContinuation<Void, Never>? in
      releasedHold = true
      defer { held = nil }
      return held
    }
    waiting?.resume()
  }

  var sent: [JSONValue] { lock.withLock { _sent.compactMap { try? JSONValue.parse($0) } } }
  var closedByClient: Int? { lock.withLock { _closedByClient } }

  func send(_ text: String) async throws {
    let hold = try lock.withLock { () -> Bool in
      if _closedByClient != nil || _failsIO || _sendsFail { throw LinkClosed(code: nil) }
      _sent.append(text)
      defer { holdNext = false }
      return holdNext
    }
    guard hold else { return }
    await withCheckedContinuation { continuation in
      let resumeNow = lock.withLock { () -> Bool in
        if releasedHold { return true }
        held = continuation
        return false
      }
      if resumeNow { continuation.resume() }
    }
  }

  func receive() async throws -> String {
    let (previous, handler) = lock.withLock { () -> (String?, ((String) -> Void)?) in
      let prev = _lastDelivered
      _lastDelivered = nil
      return (prev, _onFrameProcessed)
    }
    if let previous { handler?(previous) }
    return try await withCheckedThrowingContinuation { continuation in
      lock.lock()
      if !inbox.isEmpty {
        let next = inbox.removeFirst()
        if case .success(let text) = next { _lastDelivered = text }
        lock.unlock()
        continuation.resume(with: next.mapError { $0 as Error })
      } else {
        waiter = continuation
        lock.unlock()
      }
    }
  }

  func ping() async throws {
    if failsIO { throw LinkClosed(code: nil) }
    if !pingSucceeds { try await Task.sleep(nanoseconds: 3_600_000_000_000) }
  }

  func close(code: Int) {
    lock.withLock { if _closedByClient == nil { _closedByClient = code } }
    deliver(.failure(LinkClosed(code: nil)))
  }

  func push(_ frame: String) { deliver(.success(frame)) }
  func serverClose(_ code: Int) { deliver(.failure(LinkClosed(code: code))) }

  private func deliver(_ item: Result<String, LinkClosed>) {
    lock.lock()
    if let waiter {
      self.waiter = nil
      if case .success(let text) = item { _lastDelivered = text }
      lock.unlock()
      waiter.resume(with: item.mapError { $0 as Error })
    } else {
      inbox.append(item)
      lock.unlock()
    }
  }
}

final class FakeConnector: LinkConnector, @unchecked Sendable {
  private let lock = NSLock()
  private var _sockets: [FakeSocket] = []
  private var failures: Int
  var pingSucceeds = true
  private(set) var authorizations: [String] = []
  private let holdFirstHello: Bool
  init(failFirst: Int = 0, holdFirstHello: Bool = false) {
    failures = failFirst
    self.holdFirstHello = holdFirstHello
  }
  var sockets: [FakeSocket] { lock.withLock { _sockets } }

  func connect(url: URL, authorization: String) async throws -> LinkSocket {
    try lock.withLock {
      authorizations.append(authorization)
      if failures > 0 {
        failures -= 1
        throw LinkClosed(code: nil)
      }
      let socket = FakeSocket()
      socket.pingSucceeds = pingSucceeds
      if holdFirstHello && _sockets.isEmpty { socket.holdNextSend() }
      _sockets.append(socket)
      return socket
    }
  }
}

final class HangingFirstConnector: LinkConnector, @unchecked Sendable {
  private let lock = NSLock()
  private var _attempts = 0
  private var _cancelledCount = 0
  var attempts: Int { lock.withLock { _attempts } }
  var cancelledCount: Int { lock.withLock { _cancelledCount } }

  func connect(url: URL, authorization: String) async throws -> LinkSocket {
    lock.withLock { _attempts += 1 }
    do {
      try await Task.sleep(nanoseconds: 3_600_000_000_000)
      return FakeSocket()
    } catch {
      lock.withLock { _cancelledCount += 1 }
      throw error
    }
  }
}

final class MemoryCredentials: CredentialStore, @unchecked Sendable {
  private let lock = NSLock()
  private var value: DeviceCredential?
  private var loadFailuresRemaining = 0
  init(_ value: DeviceCredential?, failLoads: Int = 0) {
    self.value = value
    self.loadFailuresRemaining = failLoads
  }
  func load() throws -> DeviceCredential? {
    try lock.withLock {
      if loadFailuresRemaining > 0 {
        loadFailuresRemaining -= 1
        throw HouseholdError(message: "Keychain locked", status: 0)
      }
      return value
    }
  }
  func setFailLoads(_ count: Int) { lock.withLock { loadFailuresRemaining = count } }
  func save(_ credential: DeviceCredential) throws { lock.withLock { value = credential } }
  func delete() { lock.withLock { value = nil } }
}

final class Notices: @unchecked Sendable {
  private let lock = NSLock()
  private var _lists: [[KnownAssistant]] = []
  private var _versions: [String?] = []
  func listed(_ list: [KnownAssistant]) { lock.withLock { _lists.append(list) } }
  func version(_ version: String?) { lock.withLock { _versions.append(version) } }
  var lists: [[KnownAssistant]] { lock.withLock { _lists } }
  var versions: [String?] { lock.withLock { _versions } }
}

final class StatusLog: @unchecked Sendable {
  private let lock = NSLock()
  private var items: [LinkStatus] = []
  private var revoked = 0
  func record(_ status: LinkStatus) { lock.withLock { items.append(status) } }
  func revoke() { lock.withLock { revoked += 1 } }
  var last: LinkStatus? { lock.withLock { items.last } }
  var revocations: Int { lock.withLock { revoked } }
}

final class LinkClientTests: XCTestCase {
  var box: Sandbox!
  var journal: InvocationJournal!
  var credentials: MemoryCredentials!
  var statuses: StatusLog!

  override func setUpWithError() throws {
    box = try Sandbox()
    journal = try InvocationJournal(url: URL(fileURLWithPath: box.appData + "/journal.jsonl"))
    credentials = MemoryCredentials(
      DeviceCredential(server: "https://agentui.example", deviceId: "mac_1", credential: "secret", name: "Test Mac"))
    statuses = StatusLog()
  }

  func client(
    _ connector: LinkConnector, timing: LinkClient.Timing? = nil, screenshots: HeldScreenshots? = nil,
    abilities: Set<Ability> = [.filesRead, .screenshot], onSnapshot: @escaping @Sendable () -> Void = {},
    dispatcherRef: LateDispatcher? = nil, notices: Notices = Notices(), activity: ActivityLog? = nil
  ) throws -> LinkClient {
    var policy = PolicyDocument()
    policy.folders = [FolderGrant(name: "dev", path: box.granted)]
    policy.grants = [Grant(assistantId: "patch", assistantName: "Patch", abilities: abilities)]
    let snapshot = LiveSnapshot(policy: policy, folders: [try box.folder()], screenPermission: .granted)
    let dispatcher = Dispatcher(
      journal: journal, activity: activity ?? ActivityLog(url: URL(fileURLWithPath: box.appData + "/activity.jsonl")),
      environment: box.environment, screenshots: screenshots,
      snapshot: {
        onSnapshot()
        return snapshot
      })
    dispatcherRef?.value = dispatcher
    var defaults = LinkClient.Timing()
    defaults.backoffScale = 0.001
    let statuses = self.statuses!
    return LinkClient(
      connector: connector, credentials: credentials, dispatcher: dispatcher, journal: journal, appVersion: "1.0",
      timing: timing ?? defaults, state: { snapshot.macState }, onStatus: { statuses.record($0) },
      onRevoked: { statuses.revoke() }, onAssistants: { notices.listed($0) }, onLatestVersion: { notices.version($0) })
  }

  func testPassesOnTheAssistantsAndLatestVersionTheServerNames() async throws {
    let connector = FakeConnector()
    let notices = Notices()
    let link = try client(connector, notices: notices)
    await link.start()
    try await waitUntil { connector.sockets.count == 1 }
    let socket = connector.sockets[0]
    socket.push(#"{"type":"welcome","protocol":1,"latestVersion":"1.1","assistants":[{"id":"patch","name":"Patch"}]}"#)
    socket.push(#"{"type":"assistants","assistants":[{"id":"patch","name":"Patch"},{"id":"kit","name":"Kit"}]}"#)
    try await waitUntil { notices.lists.count == 2 }
    XCTAssertEqual(notices.lists.map { $0.map(\.id) }, [["patch"], ["patch", "kit"]])
    XCTAssertEqual(notices.versions, ["1.1"])
    // An older server's welcome says nothing, which leaves the list as it is.
    socket.serverClose(1006)
    try await waitUntil { connector.sockets.count == 2 }
    connector.sockets[1].push(#"{"type":"welcome","protocol":1}"#)
    try await waitUntil { notices.versions.count == 2 }
    XCTAssertEqual(notices.versions, ["1.1", nil])
    XCTAssertEqual(notices.lists.count, 2)
    await link.stop()
  }

  func testAnAccessRequestShowsOneAllowableEntryAndRunsNothing() async throws {
    let connector = FakeConnector()
    let activity = ActivityLog(url: URL(fileURLWithPath: box.appData + "/activity.jsonl"))
    let link = try client(connector, abilities: [.filesRead], activity: activity)
    await link.start()
    try await waitUntil { connector.sockets.count == 1 }
    let socket = connector.sockets[0]
    socket.push(#"{"type":"welcome","protocol":1}"#)
    let request = #"{"type":"access_requested","assistantId":"patch","assistantName":"Patch","action":"run","scheduled":false}"#
    socket.push(request)
    socket.push(request)
    // Already allowed, so there is nothing to ask.
    socket.push(#"{"type":"access_requested","assistantId":"patch","action":"read_file","scheduled":false}"#)
    socket.push(#"{"type":"access_requested","assistantId":"kit","action":"screenshot","scheduled":false}"#)
    try await waitUntil { activity.entries.count == 2 }
    XCTAssertEqual(activity.entries.map(\.allowSuggestion), [.screenshot, .run])
    XCTAssertEqual(activity.entries.map(\.assistantId), ["kit", "patch"])
    XCTAssertEqual(socket.sent.count, 1, "only hello: a request for access is not answered")
    XCTAssertEqual(journal.unacknowledged().count, 0)
    // It survives a restart of the app.
    let reread = ActivityLog(url: URL(fileURLWithPath: box.appData + "/activity.jsonl"))
    XCTAssertEqual(reread.entries.map(\.allowSuggestion), [.screenshot, .run])
    await link.stop()
  }

  func testSleepClosesTheLinkAndOnlyWakingReconnects() async throws {
    let connector = FakeConnector()
    let link = try client(connector)
    await link.start()
    try await waitUntil { connector.sockets.count == 1 && connector.sockets[0].sent.count == 1 }
    connector.sockets[0].push(#"{"type":"welcome","protocol":1}"#)
    try await waitUntil { self.statuses.last == .linked }
    await link.suspendForSleep()
    XCTAssertEqual(connector.sockets[0].closedByClient, 1000, "closed before suspend returns")
    await link.nudge()
    try await Task.sleep(nanoseconds: 100_000_000)
    XCTAssertEqual(connector.sockets.count, 1, "a network change must not reconnect a sleeping Mac")
    XCTAssertEqual(statuses.last, .sleeping)
    await link.resumeAfterSleep()
    try await waitUntil { connector.sockets.count == 2 }
    await link.stop()
  }

  func testScreenWakeWhileLinkedLeavesSameSocketOpen() async throws {
    let connector = FakeConnector()
    let link = try client(connector)
    await link.start()
    try await waitUntil { connector.sockets.count == 1 && connector.sockets[0].sent.count == 1 }
    connector.sockets[0].push(#"{"type":"welcome","protocol":1}"#)
    try await waitUntil { self.statuses.last == .linked }
    await link.wakeIfAsleep()
    try await Task.sleep(nanoseconds: 100_000_000)
    XCTAssertEqual(connector.sockets.count, 1)
    XCTAssertNil(connector.sockets[0].closedByClient)
    await link.suspendForSleep()
    await link.wakeIfAsleep()
    try await waitUntil { connector.sockets.count == 2 }
    await link.stop()
  }

  func testALinkSuspendedForASleepThatNeverCameReconnects() async throws {
    let connector = FakeConnector()
    var timing = LinkClient.Timing()
    timing.backoffScale = 0.001
    timing.sleepLimit = 0.05
    let link = try client(connector, timing: timing)
    await link.start()
    try await waitUntil { connector.sockets.count == 1 }
    await link.suspendForSleep()
    try await waitUntil { connector.sockets.count == 2 }
    await link.stop()
  }

  func types(_ socket: FakeSocket) -> [String] { socket.sent.compactMap { $0["type"]?.stringValue } }

  func testSaysHelloResendsUnacknowledgedResultsThenAnswersAndAcknowledges() async throws {
    _ = try journal.begin(id: "old", fingerprint: "f")
    try journal.finish(id: "old", outcome: .success("earlier"))
    let connector = FakeConnector()
    let link = try client(connector)
    await link.start()
    try await waitUntil { connector.sockets.count == 1 && connector.sockets[0].sent.count == 2 }
    let socket = connector.sockets[0]
    XCTAssertEqual(connector.authorizations, ["Device mac_1.secret"])
    XCTAssertEqual(socket.sent[0]["type"], "hello")
    XCTAssertEqual(socket.sent[0]["state"]?["folders"]?.arrayValue?.count, 1)
    XCTAssertEqual(socket.sent[1], ["type": "result", "id": "old", "ok": true, "value": "earlier"])

    socket.push(#"{"type":"welcome","protocol":1}"#)
    try await waitUntil { self.statuses.last == .linked }
    socket.push(#"{"type":"invoke","id":"n1","assistantId":"patch","scheduled":false,"action":"list_dir","args":{}}"#)
    try await waitUntil { socket.sent.count == 3 }
    XCTAssertEqual(socket.sent[2]["id"], "n1")
    XCTAssertEqual(socket.sent[2]["ok"], true)
    socket.push(#"{"type":"ack","id":"old"}"#)
    socket.push(#"{"type":"ack","id":"n1"}"#)
    try await waitUntil { self.journal.unacknowledged().isEmpty }
    await link.stop()
  }

  func testADroppedSocketReconnectsAndResendsWhatWasNotAcknowledged() async throws {
    let connector = FakeConnector()
    let link = try client(connector)
    await link.start()
    try await waitUntil { connector.sockets.count == 1 }
    let first = connector.sockets[0]
    first.push(#"{"type":"invoke","id":"n1","assistantId":"patch","scheduled":false,"action":"list_dir","args":{}}"#)
    try await waitUntil { first.sent.count == 2 }
    first.serverClose(1006)
    try await waitUntil { connector.sockets.count == 2 && connector.sockets[1].sent.count == 2 }
    let second = connector.sockets[1]
    XCTAssertEqual(types(second), ["hello", "result"])
    XCTAssertEqual(second.sent[1], first.sent[1])
    await link.stop()
  }

  static let screenshotInvoke = #"{"type":"invoke","id":"s1","assistantId":"patch","scheduled":false,"action":"screenshot","args":{}}"#

  /// The server's call is still waiting after a reconnect; a result that finishes then goes out
  /// on the new socket, not on the one after it.
  func testAResultThatFinishesAfterAReconnectGoesOutOnTheNewSocket() async throws {
    let shots = HeldScreenshots()
    let connector = FakeConnector()
    let link = try client(connector, screenshots: shots)
    await link.start()
    try await waitUntil { connector.sockets.count == 1 }
    let first = connector.sockets[0]
    first.push(Self.screenshotInvoke)
    try await waitUntil { shots.count == 1 }
    first.serverClose(1006)
    try await waitUntil { connector.sockets.count == 2 && connector.sockets[1].sent.count == 1 }
    let second = connector.sockets[1]
    shots.release()
    try await waitUntil { second.sent.count == 2 }
    XCTAssertEqual(types(second), ["hello", "result"])
    XCTAssertEqual(second.sent[1]["id"], "s1")
    XCTAssertEqual(second.sent[1]["ok"], true)
    await link.stop()
  }

  /// After wake or a network change an open socket may be dead. It is replaced at once, with no
  /// backoff, and an action still running answers on the replacement.
  func testANudgeReplacesAnOpenSocketAndKeepsRunningResults() async throws {
    let shots = HeldScreenshots()
    let connector = FakeConnector()
    var timing = LinkClient.Timing()
    timing.backoffScale = 1000
    let link = try client(connector, timing: timing, screenshots: shots)
    await link.start()
    try await waitUntil { connector.sockets.count == 1 }
    let first = connector.sockets[0]
    first.push(#"{"type":"welcome","protocol":1}"#)
    try await waitUntil { self.statuses.last == .linked }
    first.push(Self.screenshotInvoke)
    try await waitUntil { shots.count == 1 }
    await link.nudge()
    try await waitUntil(timeout: 5) { connector.sockets.count == 2 }
    XCTAssertEqual(first.closedByClient, 1000)
    let second = connector.sockets[1]
    shots.release()
    try await waitUntil { second.sent.contains { $0["id"] == "s1" } }
    XCTAssertEqual(types(second).first, "hello")
    await link.stop()
  }

  /// Stop and start while the first socket's hello is still being sent. When that send finally
  /// returns, the stale socket must not become the one results go out on: before the fix it did,
  /// and its own cleanup then left the new socket connected with nowhere to send results.
  func testASocketStoppedDuringItsHelloNeverTakesOverFromTheNewOne() async throws {
    let connector = FakeConnector(holdFirstHello: true)
    let link = try client(connector)
    await link.start()
    try await waitUntil { connector.sockets.count == 1 && connector.sockets[0].sent.count == 1 }
    let first = connector.sockets[0]
    await link.stop()
    XCTAssertEqual(first.closedByClient, 1000, "Stop closes a socket that is still saying hello")
    await link.start()
    try await waitUntil { connector.sockets.count == 2 && connector.sockets[1].sent.count == 1 }
    let second = connector.sockets[1]
    first.releaseHold()
    try await Task.sleep(nanoseconds: 200_000_000)
    second.push(#"{"type":"welcome","protocol":1}"#)
    try await waitUntil { self.statuses.last == .linked }
    second.push(#"{"type":"invoke","id":"n1","assistantId":"patch","scheduled":false,"action":"list_dir","args":{}}"#)
    try await waitUntil { second.sent.contains { $0["id"] == "n1" } }
    XCTAssertFalse(first.sent.contains { $0["id"] == "n1" })
    await link.stop()
  }

  func testRevokedDeletesTheCredentialStopsWorkAndDoesNotReconnect() async throws {
    for ending in ["message", "close"] {
      credentials = MemoryCredentials(DeviceCredential(server: "https://a.example", deviceId: "mac_1", credential: "c", name: "M"))
      statuses = StatusLog()
      let connector = FakeConnector()
      let link = try client(connector)
      await link.start()
      try await waitUntil { connector.sockets.count == 1 }
      if ending == "message" {
        connector.sockets[0].push(#"{"type":"revoked"}"#)
      } else {
        connector.sockets[0].serverClose(LinkCloseCode.unauthorized)
      }
      try await waitUntil { self.statuses.revocations == 1 }
      XCTAssertNil(try credentials.load(), ending)
      XCTAssertEqual(statuses.last, .unlinked(reason: "This Mac was unlinked from WildBots."), ending)
      try await Task.sleep(nanoseconds: 100_000_000)
      XCTAssertEqual(connector.sockets.count, 1, "\(ending): reconnected after revocation")
    }
  }

  func testRefusalsThatRetryingCannotFixStopWithoutDeletingTheCredential() async throws {
    let cases = [
      (LinkCloseCode.unsupportedProtocol, "Update WildBots for Mac to connect to this server."),
      (LinkCloseCode.notMember, "no longer in the household"),
      (LinkCloseCode.replaced, "Another copy"),
    ]
    for (code, reason) in cases {
      statuses = StatusLog()
      let connector = FakeConnector()
      let link = try client(connector)
      await link.start()
      try await waitUntil { connector.sockets.count == 1 }
      connector.sockets[0].serverClose(code)
      try await waitUntil {
        if case .stopped = self.statuses.last { return true }
        return false
      }
      guard case .stopped(let message) = statuses.last else { return XCTFail("\(code) did not stop") }
      XCTAssertTrue(message.contains(reason), message)
      XCTAssertNotNil(try credentials.load())
      try await Task.sleep(nanoseconds: 100_000_000)
      XCTAssertEqual(connector.sockets.count, 1)
    }
  }

  func testLinksTurnedOffOnTheServerKeepRetrying() async throws {
    let connector = FakeConnector()
    let link = try client(connector)
    await link.start()
    try await waitUntil { connector.sockets.count == 1 }
    connector.sockets[0].serverClose(LinkCloseCode.unavailable)
    try await waitUntil { connector.sockets.count == 2 }
    XCTAssertNotNil(try credentials.load())
    await link.stop()
  }

  func testASilentSocketIsDroppedAfterTheHeartbeatTimeout() async throws {
    let connector = FakeConnector()
    connector.pingSucceeds = false
    var timing = LinkClient.Timing()
    timing.heartbeatInterval = 0.05
    timing.heartbeatTimeout = 0.3
    timing.backoffScale = 0.001
    let link = try client(connector, timing: timing)
    await link.start()
    try await waitUntil { connector.sockets.count == 2 }
    XCTAssertEqual(connector.sockets[0].closedByClient, LinkCloseCode.heartbeatTimeout)
    await link.stop()
  }

  func testAPingThatFailsToSendClosesTheSocketAtOnce() async throws {
    let connector = FakeConnector()
    var timing = LinkClient.Timing()
    timing.heartbeatInterval = 0.05
    timing.heartbeatTimeout = 60
    timing.backoffScale = 0.001
    let link = try client(connector, timing: timing)
    await link.start()
    try await waitUntil { connector.sockets.count == 1 }
    connector.sockets[0].failsIO = true
    try await waitUntil { connector.sockets.count == 2 }
    XCTAssertEqual(connector.sockets[0].closedByClient, LinkCloseCode.sendFailed)
    await link.stop()
  }

  func testAResultThatFailsToSendClosesTheSocketAndStaysForTheNextHello() async throws {
    let shots = HeldScreenshots()
    let connector = FakeConnector()
    let link = try client(connector, screenshots: shots)
    await link.start()
    try await waitUntil { connector.sockets.count == 1 }
    let first = connector.sockets[0]
    first.push(Self.screenshotInvoke)
    try await waitUntil { shots.count == 1 }
    first.sendsFail = true
    shots.release()
    try await waitUntil { connector.sockets.count == 2 && connector.sockets[1].sent.count == 2 }
    XCTAssertEqual(first.closedByClient, LinkCloseCode.sendFailed)
    XCTAssertEqual(types(connector.sockets[1]), ["hello", "result"])
    await link.stop()
  }

  func testAnsweredPingsKeepTheSocketOpen() async throws {
    let connector = FakeConnector()
    var timing = LinkClient.Timing()
    timing.heartbeatInterval = 0.05
    timing.heartbeatTimeout = 0.3
    let link = try client(connector, timing: timing)
    await link.start()
    try await Task.sleep(nanoseconds: 800_000_000)
    XCTAssertEqual(connector.sockets.count, 1)
    XCTAssertNil(connector.sockets[0].closedByClient)
    await link.stop()
  }

  func testANudgeEndsTheBackoffWait() async throws {
    let connector = FakeConnector(failFirst: 1)
    var timing = LinkClient.Timing()
    timing.backoffScale = 1000
    let link = try client(connector, timing: timing)
    await link.start()
    try await waitUntil {
      if case .retrying = self.statuses.last { return true }
      return false
    }
    XCTAssertTrue(connector.sockets.isEmpty)
    await link.nudge()
    try await waitUntil(timeout: 5) { connector.sockets.count == 1 }
    await link.stop()
  }

  func testStateChangesAreSentWhileLinked() async throws {
    let connector = FakeConnector()
    let link = try client(connector)
    await link.start()
    try await waitUntil { connector.sockets.count == 1 }
    await link.sendState()
    XCTAssertEqual(types(connector.sockets[0]), ["hello"], "no state before welcome")
    connector.sockets[0].push(#"{"type":"welcome","protocol":1}"#)
    try await waitUntil { self.statuses.last == .linked }
    XCTAssertEqual(types(connector.sockets[0]), ["hello", "state"], "pending state flushes on welcome")
    await link.sendState()
    XCTAssertEqual(types(connector.sockets[0]), ["hello", "state", "state"])
    await link.stop()
  }

  func testStateSendFailureClosesTheDeadSocket() async throws {
    let connector = FakeConnector()
    let link = try client(connector)
    await link.start()
    try await waitUntil { connector.sockets.count == 1 }
    let first = connector.sockets[0]
    first.push(#"{"type":"welcome","protocol":1}"#)
    try await waitUntil { self.statuses.last == .linked }
    first.sendsFail = true
    await link.sendState()
    try await waitUntil { connector.sockets.count == 2 }
    XCTAssertEqual(first.closedByClient, LinkCloseCode.sendFailed)
    await link.stop()
  }

  func testCancelFrameStopsOnlyTheMatchingInFlightAction() async throws {
    let shots = HeldScreenshots()
    let connector = FakeConnector()
    let link = try client(connector, screenshots: shots)
    await link.start()
    try await waitUntil { connector.sockets.count == 1 }
    let socket = connector.sockets[0]
    socket.push(#"{"type":"welcome","protocol":1}"#)
    try await waitUntil { self.statuses.last == .linked }
    socket.push(#"{"type":"invoke","id":"s1","assistantId":"patch","scheduled":false,"action":"screenshot","args":{}}"#)
    socket.push(#"{"type":"invoke","id":"s2","assistantId":"patch","scheduled":false,"action":"screenshot","args":{}}"#)
    try await waitUntil { shots.count == 2 }
    socket.push(#"{"type":"cancel","id":"s1"}"#)
    try await Task.sleep(nanoseconds: 50_000_000)
    shots.release()
    try await waitUntil { socket.sent.filter { $0["type"] == "result" }.count == 2 }
    let results = socket.sent.filter { $0["type"] == "result" }
    let first = results.first { $0["id"] == "s1" }
    let second = results.first { $0["id"] == "s2" }
    XCTAssertEqual(first?["ok"], false)
    XCTAssertEqual(first?["error"]?["code"], "cancelled")
    XCTAssertEqual(second?["ok"], true)
    await link.stop()
  }

  /// Regression test for cancel arriving on the socket immediately after invoke, before the
  /// invocation task reaches admission in Dispatcher.
  func testCancelArrivingBeforeAdmissionNeverStartsTheCommand() async throws {
    let cancelProcessed = DispatchSemaphore(value: 0)
    let marker = box.granted + "/should-not-exist"
    let dispatcherRef = LateDispatcher()
    let connector = FakeConnector()
    let link = try client(
      connector, abilities: [.run],
      onSnapshot: {
        XCTAssertEqual(cancelProcessed.wait(timeout: .now() + 2), .success, "cancel frame was not processed before timeout")
      },
      dispatcherRef: dispatcherRef)
    await link.start()
    try await waitUntil { connector.sockets.count == 1 }
    let socket = connector.sockets[0]
    socket.push(#"{"type":"welcome","protocol":1}"#)
    try await waitUntil { self.statuses.last == .linked }
    socket.onFrameProcessed { frame in
      if frame.contains(#""type":"cancel""#) && frame.contains(#""id":"r1""#) {
        cancelProcessed.signal()
      }
    }
    socket.push(#"{"type":"invoke","id":"r1","assistantId":"patch","scheduled":false,"action":"run","args":{"command":"touch '\#(marker)'"}}"#)
    socket.push(#"{"type":"cancel","id":"r1"}"#)
    try await waitUntil { socket.sent.contains { $0["type"] == "result" && $0["id"] == "r1" } }
    let result = socket.sent.first { $0["type"] == "result" && $0["id"] == "r1" }
    XCTAssertEqual(result?["ok"], false)
    XCTAssertEqual(result?["error"]?["code"], "cancelled")
    XCTAssertFalse(FileManager.default.fileExists(atPath: marker), "cancelled command must never spawn")
    XCTAssertEqual(dispatcherRef.value?.pendingCount, 0)
    XCTAssertEqual(dispatcherRef.value?.activeCount, 0)
    await link.stop()
  }

  func testNudgeAndStopCancelAnInFlightConnect() async throws {
    let connector = HangingFirstConnector()
    var timing = LinkClient.Timing()
    timing.backoffScale = 1000
    let link = try client(connector, timing: timing)
    await link.start()
    try await waitUntil { connector.attempts == 1 }
    await link.nudge()
    try await waitUntil(timeout: 5) { connector.cancelledCount == 1 && connector.attempts == 2 }
    await link.stop()
    try await waitUntil(timeout: 5) { connector.cancelledCount == 2 }
  }

  func testWithoutACredentialItStaysUnlinked() async throws {
    credentials = MemoryCredentials(nil)
    let connector = FakeConnector()
    let link = try client(connector)
    await link.start()
    try await waitUntil { self.statuses.last == .unlinked(reason: nil) }
    XCTAssertTrue(connector.authorizations.isEmpty)
  }

  func testKeychainLoadErrorRetriesAndEventuallyLinksWithoutRevoking() async throws {
    credentials = MemoryCredentials(
      DeviceCredential(server: "https://agentui.example", deviceId: "mac_1", credential: "secret", name: "Test Mac"),
      failLoads: 2)
    let connector = FakeConnector()
    let link = try client(connector)
    await link.start()
    try await waitUntil { connector.sockets.count == 1 }
    connector.sockets[0].push(#"{"type":"welcome","protocol":1}"#)
    try await waitUntil { self.statuses.last == .linked }
    XCTAssertEqual(statuses.revocations, 0)
    XCTAssertNotNil(try credentials.load())
    await link.stop()
  }

  func testKeychainLoadErrorDuringOfflineDeliveryKeepsResultUnacknowledged() async throws {
    let shots = HeldScreenshots()
    let connector = FakeConnector()
    let link = try client(connector, screenshots: shots)
    await link.start()
    try await waitUntil { connector.sockets.count == 1 }
    let first = connector.sockets[0]
    first.push(#"{"type":"welcome","protocol":1}"#)
    try await waitUntil { self.statuses.last == .linked }
    first.push(Self.screenshotInvoke)
    try await waitUntil { shots.count == 1 }
    credentials.setFailLoads(10)
    first.serverClose(1006)
    try await waitUntil {
      if case .retrying(_, let reason) = self.statuses.last {
        return reason.contains("Keychain")
      }
      return false
    }
    shots.release()
    try await Task.sleep(nanoseconds: 100_000_000)
    XCTAssertEqual(journal.unacknowledged().map(\.id), ["s1"])
    credentials.setFailLoads(0)
    await link.nudge()
    try await waitUntil { connector.sockets.count == 2 && connector.sockets[1].sent.count == 2 }
    XCTAssertEqual(connector.sockets[1].sent[1]["id"], "s1")
    await link.stop()
  }

  func testBackoffDoublesFromOneSecondUpToSixty() {
    XCTAssertEqual((1...9).map { Backoff.delay(afterFailures: $0) }, [1, 2, 4, 8, 16, 32, 60, 60, 60])
    XCTAssertEqual(Backoff.delay(afterFailures: 0), 0)
  }
}
