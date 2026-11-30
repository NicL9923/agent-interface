import Foundation
import UIKit
import XCTest
@testable import AgentInterface

/// Holds a response without blocking URLSession's protocol queue. Tests release it only after
/// changing the account, client or view, so they do not depend on scheduling or fixed sleeps.
private final class AutomationResponseGate: @unchecked Sendable {
  private let lock = NSLock()
  private var delivery: (@Sendable () -> Void)?
  private var released = false
  func hold(_ delivery: @escaping @Sendable () -> Void) {
    let deliverNow = lock.withLock {
      if released { return true }
      self.delivery = delivery; return false
    }
    if deliverNow { delivery() }
  }
  func release() {
    let delivery = lock.withLock {
      released = true
      let pending = self.delivery; self.delivery = nil
      return pending
    }
    delivery?()
  }
}

private final class AutomationFixtureProtocol: URLProtocol, @unchecked Sendable {
  private static let lock = NSLock()
  nonisolated(unsafe) private static var servers: [String: AutomationFixtureServer] = [:]
  static func register(_ server: AutomationFixtureServer) {
    lock.withLock { servers[server.origin.host!] = server }
  }
  static func remove(_ server: AutomationFixtureServer) {
    _ = lock.withLock { servers.removeValue(forKey: server.origin.host!) }
  }
  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
  private let stateLock = NSLock()
  private var stopped = false
  override func startLoading() {
    guard let host = request.url?.host, let server = Self.lock.withLock({ Self.servers[host] }) else {
      client?.urlProtocol(self, didFailWithError: URLError(.badURL)); return
    }
    let reply = server.receive(request)
    let deliver: @Sendable () -> Void = { [self] in
      guard !stateLock.withLock({ stopped }) else { return }
      let response = HTTPURLResponse(url: request.url!, statusCode: reply.status,
        httpVersion: nil, headerFields: ["Content-Type": "application/json", "Cache-Control": "no-store"])!
      client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
      client?.urlProtocol(self, didLoad: reply.data)
      client?.urlProtocolDidFinishLoading(self)
    }
    if let gate = reply.gate { gate.hold(deliver) } else { deliver() }
  }
  override func stopLoading() { stateLock.withLock { stopped = true } }
}

private final class AutomationFixtureServer: @unchecked Sendable {
  struct Reply: Sendable { var status: Int; var data: Data; var gate: AutomationResponseGate? = nil }
  let origin = URL(string: "https://automation-\(UUID().uuidString.lowercased()).example.test")!
  private let lock = NSLock()
  private var replies: [String: [Reply]] = [:]
  private var recorded: [URLRequest] = []
  var requests: [URLRequest] { lock.withLock { recorded } }
  func enqueue(_ method: String, _ path: String, _ data: Data, status: Int = 200, gate: AutomationResponseGate? = nil) {
    lock.withLock { replies[method + " " + path, default: []].append(Reply(status: status, data: data, gate: gate)) }
  }
  func receive(_ request: URLRequest) -> Reply {
    lock.withLock {
      recorded.append(request)
      let key = (request.httpMethod ?? "GET") + " " + (request.url?.path ?? "")
      guard var queue = replies[key], !queue.isEmpty else {
        return Reply(status: 500, data: Data(#"{"error":"No fixture for request"}"#.utf8))
      }
      let reply = queue.removeFirst(); replies[key] = queue
      return reply
    }
  }
}

@MainActor final class AutomationTests: XCTestCase {
  private let path = "/api/bots/ranch/automation"

  private func overview(approvalRequired: Bool = true, canManageLearningPolicy: Bool? = true) throws -> Data {
    var value: [String: Any] = [
      "botId": "ranch",
      "owner": "WildBots",
      "skills": [
        "supported": true,
        "installed": [["name": "ranch/fences", "description": "Fence inspection"]],
        "pending": [["id": "deadbeef", "summary": "Add gate check", "origin": "agent", "revision": String(repeating: "a", count: 64)]],
        "approvalRequired": approvalRequired,
      ],
    ]
    if let canManageLearningPolicy { value["canManageLearningPolicy"] = canManageLearningPolicy }
    return try JSONSerialization.data(withJSONObject: value)
  }

  private func client(_ server: AutomationFixtureServer) -> APIClient {
    AutomationFixtureProtocol.register(server)
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [AutomationFixtureProtocol.self]
    let api = APIClient(baseURL: server.origin, session: URLSession(configuration: config))
    api.token = "automation-fixture-token"
    return api
  }

  private struct BootstrapFixture: Decodable { var response: Bootstrap }
  private func makeStore(_ api: APIClient) throws -> AppStore {
    let store = AppStore()
    store.widgetSnapshotURL = nil
    store.api = api
    let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("Contract/bootstrap.json")
    store.bootstrap = try JSONDecoder().decode(BootstrapFixture.self, from: Data(contentsOf: url)).response
    return store
  }

  private enum Invalidation: CaseIterable { case account, client, dismissal, cancellation }
  private func invalidate(
    _ reason: Invalidation, store: AppStore, server: AutomationFixtureServer,
    control: HermesAutomationControls, lifetime: HermesAutomationLifetime? = nil
  ) {
    switch reason {
    case .account:
      var bootstrap = store.bootstrap!; bootstrap.user.id = UUID().uuidString; store.bootstrap = bootstrap
    case .client: store.api = client(server)
    case .dismissal:
      if let lifetime { lifetime.disappear() } else { control.disappear() }
    case .cancellation: break
    }
  }

  private func object<V: Encodable>(_ value: V) throws -> [String: Any] {
    try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(value)) as? [String: Any])
  }

  func testOverviewDecodesSkillsContractsAndOptionalFields() throws {
    let value: HermesAutomationOverview = try APIClient.decode(overview(), from: path)
    XCTAssertEqual(value.botId, "ranch")
    XCTAssertTrue(value.skills.approvalRequired)
    XCTAssertEqual(value.skills.installed.first?.name, "ranch/fences")
    XCTAssertEqual(value.canManageLearningPolicy, true)
    let denied: HermesAutomationOverview = try APIClient.decode(overview(canManageLearningPolicy: false), from: path)
    XCTAssertEqual(denied.canManageLearningPolicy, false)
    let unsupported = Data(#"{"botId":"ranch","owner":"WildBots","skills":{"supported":false,"reason":"Learning unavailable","installed":[],"pending":[],"approvalRequired":true}}"#.utf8)
    let absent: HermesAutomationOverview = try APIClient.decode(unsupported, from: path)
    XCTAssertFalse(absent.skills.supported)
    XCTAssertEqual(absent.skills.reason, "Learning unavailable")
  }

  func testDetailRevisionDrivesDecisionsAndTruncatedDiffCannotBeApproved() throws {
    let list: HermesAutomationOverview = try APIClient.decode(overview(), from: path)
    let detailRevision = String(repeating: "c", count: 64)
    let data = try JSONSerialization.data(withJSONObject: [
      "id": "deadbeef", "diff": "+ Check the north gate", "revision": detailRevision, "truncated": false])
    var detail: HermesSkillDiff = try APIClient.decode(data, from: path + "/skills/pending/deadbeef")
    XCTAssertNotEqual(detail.revision, list.skills.pending.first?.revision)
    let decision = try XCTUnwrap(detail.decision(.approve))
    XCTAssertEqual(try object(decision)["revision"] as? String, detailRevision)
    XCTAssertEqual(try object(decision)["decision"] as? String, "approve")
    detail.truncated = true
    XCTAssertNil(detail.decision(.approve))
    XCTAssertEqual(detail.decision(.reject)?.revision, detailRevision)
    let content: HermesSkillContent = try APIClient.decode(Data(##"{"name":"ranch/fences","content":"# Fence inspection","truncated":true}"##.utf8), from: path)
    XCTAssertTrue(content.truncated); XCTAssertEqual(content.content, "# Fence inspection")
  }

  func testUnconfirmedMutationRequiresSuccessfulRefreshAndNeverReplays() async throws {
    let server = AutomationFixtureServer(), store = try makeStore(client(server))
    defer { AutomationFixtureProtocol.remove(server) }
    server.enqueue("GET", path, try overview())
    server.enqueue("PUT", path + "/skills/policy", Data(#"{"error":"Native response lost"}"#.utf8), status: 502)
    server.enqueue("GET", path, Data(#"{"error":"Still unavailable"}"#.utf8), status: 503)
    server.enqueue("GET", path, try overview())
    let control = HermesAutomationControls(botId: "ranch")
    let initial = await control.refresh(store); XCTAssertTrue(initial)
    let input = HermesPolicyInput(approvalRequired: false)
    let result = await control.changeOK(store, "/skills/policy", input, method: "PUT")
    XCTAssertFalse(result); XCTAssertTrue(control.needsRefresh); XCTAssertTrue(control.disabled)
    XCTAssertTrue(control.error?.contains("Nothing will be sent again automatically") == true)
    let blocked = await control.changeOK(store, "/skills/policy", input, method: "PUT")
    XCTAssertFalse(blocked)
    let failedRefresh = await control.refresh(store); XCTAssertFalse(failedRefresh)
    XCTAssertTrue(control.needsRefresh)
    let refreshed = await control.refresh(store); XCTAssertTrue(refreshed)
    XCTAssertFalse(control.disabled)
    XCTAssertEqual(server.requests.filter { $0.httpMethod == "PUT" }.count, 1)
  }

  func testDelayedOverviewReadsDiscardStaleSuccessesAndErrors() async throws {
    for reason in Invalidation.allCases {
      for failing in [false, true] {
        let server = AutomationFixtureServer(), store = try makeStore(client(server))
        defer { AutomationFixtureProtocol.remove(server) }
        let control = HermesAutomationControls(botId: "ranch"), gate = AutomationResponseGate()
        server.enqueue("GET", path, try overview(approvalRequired: true))
        _ = await control.refresh(store)
        let data = failing ? Data(#"{"error":"Earlier session failed"}"#.utf8) : try overview(approvalRequired: false)
        server.enqueue("GET", path, data, status: failing ? 503 : 200, gate: gate)
        let previousCount = server.requests.count
        control.error = "Keep current overview error"
        let task = Task { _ = await control.refresh(store) }
        try await until { server.requests.count == previousCount + 1 }
        invalidate(reason, store: store, server: server, control: control)
        if reason == .cancellation { task.cancel() }
        gate.release()
        await task.value
        XCTAssertEqual(control.value?.skills.approvalRequired, true, "\(reason), failure=\(failing)")
        XCTAssertEqual(control.error, "Keep current overview error")
        XCTAssertFalse(control.loading)
      }
    }
  }

  func testClosingAndReopeningChildSheetDuringFollowUpDoesNotReviveMutation() async throws {
    let server = AutomationFixtureServer(), store = try makeStore(client(server))
    defer { AutomationFixtureProtocol.remove(server) }
    let control = HermesAutomationControls(botId: "ranch"), gate = AutomationResponseGate()
    let lifetime = HermesAutomationLifetime()
    server.enqueue("GET", path, try overview(approvalRequired: true))
    _ = await control.refresh(store)
    server.enqueue("PUT", path + "/skills/policy", Data(#"{"ok":true}"#.utf8))
    server.enqueue("GET", path, try overview(approvalRequired: false), gate: gate)
    let current = lifetime.current
    let task = Task {
      await control.changeOK(store, "/skills/policy", HermesPolicyInput(approvalRequired: false), method: "PUT", current: current)
    }
    try await until { server.requests.count == 3 }
    lifetime.disappear(); lifetime.appear()
    gate.release()
    let changed = await task.value
    XCTAssertFalse(changed); XCTAssertNil(control.notice); XCTAssertNil(control.error)
    XCTAssertEqual(control.value?.skills.approvalRequired, true)
    XCTAssertTrue(control.needsRefresh)
    server.enqueue("GET", path, try overview())
    let refreshed = await control.refresh(store)
    XCTAssertTrue(refreshed, "The parent remains usable after its child closes")
    XCTAssertFalse(control.disabled)
  }

  func testControlsWithOldDisplayedValuesCannotWriteThroughReplacementSession() async throws {
    for reason in [Invalidation.account, .client] {
      let server = AutomationFixtureServer(), store = try makeStore(client(server))
      defer { AutomationFixtureProtocol.remove(server) }
      let control = HermesAutomationControls(botId: "ranch")
      server.enqueue("GET", path, try overview())
      _ = await control.refresh(store)
      let originalScope = store.scope
      invalidate(reason, store: store, server: server, control: control)
      if reason == .client { XCTAssertEqual(originalScope, store.scope) }
      let changed = await control.changeOK(store, "/skills/policy", HermesPolicyInput(approvalRequired: false), method: "PUT")
      XCTAssertFalse(changed)
      XCTAssertEqual(server.requests.count, 1)
      let replacement = HermesAutomationControls(botId: "ranch")
      server.enqueue("GET", path, try overview())
      let refreshed = await replacement.refresh(store)
      XCTAssertTrue(refreshed)
    }
  }

  func testLearningContentAndDiffIgnoreDelayedResponsesAfterInvalidation() async throws {
    for reason in Invalidation.allCases {
      for failing in [false, true] {
        let server = AutomationFixtureServer(), store = try makeStore(client(server))
        defer { AutomationFixtureProtocol.remove(server) }
        let control = HermesAutomationControls(botId: "ranch")
        server.enqueue("GET", path, try overview())
        _ = await control.refresh(store)
        let content = HermesLearningLoader<HermesSkillContent>(), diff = HermesLearningLoader<HermesSkillDiff>()
        let contentGate = AutomationResponseGate(), diffGate = AutomationResponseGate()
        let failure = Data(#"{"error":"Old learning session failed"}"#.utf8)
        server.enqueue("GET", path + "/skills/content", failing ? failure : Data(#"{"name":"ranch/fences","content":"Old skill","truncated":false}"#.utf8),
          status: failing ? 503 : 200, gate: contentGate)
        server.enqueue("GET", path + "/skills/pending/deadbeef", failing ? failure : Data(#"{"id":"deadbeef","diff":"Old diff","revision":"old-revision","truncated":false}"#.utf8),
          status: failing ? 503 : 200, gate: diffGate)
        let contentTask = Task { await content.load(store, control: control, suffix: "/skills/content") { _ in } }
        let diffTask = Task { await diff.load(store, control: control, suffix: "/skills/pending/deadbeef") { _ in } }
        try await until { server.requests.count == 3 }
        if reason == .dismissal {
          content.lifetime.disappear(); diff.lifetime.disappear()
          content.lifetime.appear(); diff.lifetime.appear()
        } else { invalidate(reason, store: store, server: server, control: control) }
        if reason == .cancellation { contentTask.cancel(); diffTask.cancel() }
        contentGate.release(); diffGate.release()
        await contentTask.value; await diffTask.value
        XCTAssertNil(content.value); XCTAssertNil(diff.value)
        XCTAssertNil(content.error); XCTAssertNil(diff.error)
        XCTAssertFalse(content.loading); XCTAssertFalse(diff.loading)
        XCTAssertTrue(content.needsReload); XCTAssertTrue(diff.needsReload)
      }
    }
  }

  func testLearningLoadValidatesCurrentDetailAndCanReloadAfterDismissal() async throws {
    let server = AutomationFixtureServer(), store = try makeStore(client(server))
    defer { AutomationFixtureProtocol.remove(server) }
    let control = HermesAutomationControls(botId: "ranch"), loader = HermesLearningLoader<HermesSkillDiff>()
    server.enqueue("GET", path, try overview())
    _ = await control.refresh(store)
    server.enqueue("GET", path + "/skills/pending/deadbeef", Data(#"{"id":"wrong","diff":"Different diff","revision":"revision","truncated":false}"#.utf8))
    await loader.load(store, control: control, suffix: "/skills/pending/deadbeef") { next in
      guard next.id == "deadbeef" else { throw APIError(message: "Mismatched diff", status: 502) }
    }
    XCTAssertNil(loader.value); XCTAssertEqual(loader.error, "Mismatched diff"); XCTAssertTrue(loader.needsReload)
    loader.lifetime.disappear(); loader.lifetime.appear()
    server.enqueue("GET", path + "/skills/pending/deadbeef", Data(#"{"id":"deadbeef","diff":"Reviewed diff","revision":"reviewed-revision","truncated":false}"#.utf8))
    await loader.load(store, control: control, suffix: "/skills/pending/deadbeef") { _ in }
    XCTAssertEqual(loader.value?.decision(.approve)?.revision, "reviewed-revision")
    XCTAssertNil(loader.error); XCTAssertFalse(loader.needsReload)
  }
}
