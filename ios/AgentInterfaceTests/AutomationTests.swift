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
  private let path = "/api/bots/ranch/learning"

  private func settingsPayload(autoApply: Bool = false, sharePersonalMemory: Bool? = nil) -> [String: Any] {
    var payload: [String: Any] = [
      "autoApply": autoApply,
      "memoryCharBudget": 12000,
      "skillCountBudget": 20,
      "lastPrunedAt": NSNull(),
    ]
    if let sharePersonalMemory { payload["sharePersonalMemory"] = sharePersonalMemory }
    return payload
  }

  private func revisionPayload(
    id: String = "rev-1",
    target: String = "skill",
    name: String = "ranch/fences",
    action: String = "update",
    status: String = "pending",
    previousText: String? = "# Fence inspection",
    nextText: String = "# Fence inspection\nCheck the north gate.",
    undoneBy: String? = nil
  ) -> [String: Any] {
    let previous: Any = previousText.map { ["status": "active", "text": $0] as [String: Any] } ?? NSNull()
    let next: [String: Any] = ["status": nextText.isEmpty ? "retired" : "active", "text": nextText]
    let decidedAt: Any = status == "pending" ? NSNull() : "2026-10-01T12:05:00.000Z"
    let decidedBy: Any = status == "pending" ? NSNull() : "user:local-one"
    let undone: Any = undoneBy ?? NSNull()
    return [
      "id": id,
      "target": target,
      "itemId": "skill-1",
      "name": name,
      "version": 2,
      "action": action,
      "status": status,
      "previous": previous,
      "next": next,
      "reason": "Add gate check",
      "sourceTaskId": NSNull(),
      "actor": "learning",
      "createdAt": "2026-10-01T12:00:00.000Z",
      "decidedAt": decidedAt,
      "decidedBy": decidedBy,
      "undoes": NSNull(),
      "undoneBy": undone,
    ]
  }

  private func overview(
    autoApply: Bool = false,
    sharePersonalMemory: Bool? = nil,
    includePending: Bool = true
  ) throws -> Data {
    let value: [String: Any] = [
      "settings": settingsPayload(autoApply: autoApply, sharePersonalMemory: sharePersonalMemory),
      "entries": [],
      "skills": [
        [
          "id": "skill-1",
          "slug": "ranch/fences",
          "title": "Fence inspection",
          "description": "Pasture checks",
          "bodyMarkdown": "# Fence inspection\nCheck all posts.",
          "status": "active",
          "version": 1,
          "createdAt": "2026-10-01T10:00:00.000Z",
          "updatedAt": "2026-10-01T10:00:00.000Z",
        ],
        [
          "id": "skill-retired",
          "slug": "ranch/old",
          "title": "Old",
          "description": "",
          "bodyMarkdown": "# Old",
          "status": "retired",
          "version": 1,
          "createdAt": "2026-10-01T10:00:00.000Z",
          "updatedAt": "2026-10-01T10:00:00.000Z",
        ],
      ],
      "pending": includePending ? [revisionPayload()] : [],
    ]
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
    control: LearningControls, lifetime: LearningLifetime? = nil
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

  func testOverviewDecodesNativeLearningContractAndMatchesActiveSkills() throws {
    let value: LearningOverview = try APIClient.decode(overview(autoApply: false, sharePersonalMemory: true), from: path)
    XCTAssertFalse(value.settings.autoApply)
    XCTAssertEqual(value.settings.sharePersonalMemory, true)
    XCTAssertEqual(value.skills.first?.slug, "ranch/fences")
    XCTAssertEqual(value.skills.first?.displayTitle, "Fence inspection")
    XCTAssertEqual(value.pending.first?.previous?.reviewText, "# Fence inspection")
    XCTAssertEqual(value.pending.first?.next.reviewText, "# Fence inspection\nCheck the north gate.")

    let control = LearningControls(botId: "ranch")
    control.value = value
    XCTAssertEqual(control.activeSkill(slug: "ranch/fences")?.id, "skill-1")
    XCTAssertNil(control.activeSkill(slug: "ranch/old"), "Retired skills must not surface as active readable skills")

    let retireData = try JSONSerialization.data(withJSONObject: revisionPayload(action: "retire", nextText: ""))
    let retireRev: LearningRevision = try APIClient.decode(retireData, from: path)
    XCTAssertEqual(retireRev.previous?.reviewText, "# Fence inspection")
    XCTAssertEqual(retireRev.next.reviewText, "Retired")

    let encodedWithoutShare = try object(LearningSettingsUpdate(autoApply: true, sharePersonalMemory: nil))
    XCTAssertEqual(encodedWithoutShare["autoApply"] as? Bool, true)
    XCTAssertNil(encodedWithoutShare["sharePersonalMemory"])
  }

  func testApproveRejectAndUndoHitNativeLearningEndpoints() async throws {
    let server = AutomationFixtureServer(), store = try makeStore(client(server))
    defer { AutomationFixtureProtocol.remove(server) }
    server.enqueue("GET", path, try overview(includePending: true))
    server.enqueue("POST", path + "/proposals/rev-1/approve", try JSONSerialization.data(withJSONObject: ["revision": revisionPayload(status: "applied")]))
    server.enqueue("GET", path, try overview(includePending: false))
    server.enqueue("GET", path + "/revisions", try JSONSerialization.data(withJSONObject: ["revisions": [revisionPayload(status: "applied")]]))
    server.enqueue("POST", path + "/revisions/rev-1/undo", try JSONSerialization.data(withJSONObject: ["revision": revisionPayload(id: "rev-2", action: "undo", status: "applied")]))
    server.enqueue("GET", path, try overview(includePending: false))
    server.enqueue("GET", path + "/revisions", try JSONSerialization.data(withJSONObject: ["revisions": [revisionPayload(status: "applied", undoneBy: "rev-2")]]))

    let control = LearningControls(botId: "ranch")
    let loaded = await control.refresh(store); XCTAssertTrue(loaded)
    let approved = await control.decideProposal(store, revisionId: "rev-1", approve: true); XCTAssertTrue(approved)
    XCTAssertEqual(control.value?.pending.count, 0)
    let revisionsLoaded = await control.loadRevisions(store); XCTAssertTrue(revisionsLoaded)
    XCTAssertEqual(control.revisions?.count, 1)
    let undone = await control.undoRevision(store, revisionId: "rev-1"); XCTAssertTrue(undone)
    XCTAssertEqual(control.revisions?.first?.undoneBy, "rev-2")
  }

  func testUnconfirmedMutationRequiresSuccessfulRefreshAndNeverReplays() async throws {
    let server = AutomationFixtureServer(), store = try makeStore(client(server))
    defer { AutomationFixtureProtocol.remove(server) }
    server.enqueue("GET", path, try overview())
    server.enqueue("PUT", path + "/settings", Data(#"{"error":"Response lost"}"#.utf8), status: 502)
    server.enqueue("GET", path, Data(#"{"error":"Still unavailable"}"#.utf8), status: 503)
    server.enqueue("GET", path, try overview())
    let control = LearningControls(botId: "ranch")
    let initial = await control.refresh(store); XCTAssertTrue(initial)
    let result = await control.updateSettings(store, autoApply: true)
    XCTAssertFalse(result); XCTAssertTrue(control.needsRefresh); XCTAssertTrue(control.disabled)
    XCTAssertTrue(control.error?.contains("Nothing will be sent again automatically") == true)
    let blocked = await control.updateSettings(store, autoApply: true)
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
        let control = LearningControls(botId: "ranch"), gate = AutomationResponseGate()
        server.enqueue("GET", path, try overview(autoApply: false))
        _ = await control.refresh(store)
        let data = failing ? Data(#"{"error":"Earlier session failed"}"#.utf8) : try overview(autoApply: true)
        server.enqueue("GET", path, data, status: failing ? 503 : 200, gate: gate)
        let previousCount = server.requests.count
        control.error = "Keep current overview error"
        let task = Task { _ = await control.refresh(store) }
        try await until { server.requests.count == previousCount + 1 }
        invalidate(reason, store: store, server: server, control: control)
        if reason == .cancellation { task.cancel() }
        gate.release()
        await task.value
        XCTAssertEqual(control.value?.settings.autoApply, false, "\(reason), failure=\(failing)")
        XCTAssertEqual(control.error, "Keep current overview error")
        XCTAssertFalse(control.loading)
      }
    }
  }

  func testClosingAndReopeningChildSheetDuringFollowUpDoesNotReviveMutation() async throws {
    let server = AutomationFixtureServer(), store = try makeStore(client(server))
    defer { AutomationFixtureProtocol.remove(server) }
    let control = LearningControls(botId: "ranch"), gate = AutomationResponseGate()
    let lifetime = LearningLifetime()
    server.enqueue("GET", path, try overview(autoApply: false))
    _ = await control.refresh(store)
    server.enqueue("PUT", path + "/settings", try JSONSerialization.data(withJSONObject: settingsPayload(autoApply: true)))
    server.enqueue("GET", path, try overview(autoApply: true), gate: gate)
    let current = lifetime.current
    let task = Task {
      await control.updateSettings(store, autoApply: true, current: current)
    }
    try await until { server.requests.count == 3 }
    lifetime.disappear(); lifetime.appear()
    gate.release()
    let changed = await task.value
    XCTAssertFalse(changed); XCTAssertNil(control.notice); XCTAssertNil(control.error)
    XCTAssertEqual(control.value?.settings.autoApply, false)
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
      let control = LearningControls(botId: "ranch")
      server.enqueue("GET", path, try overview())
      _ = await control.refresh(store)
      let originalScope = store.scope
      invalidate(reason, store: store, server: server, control: control)
      if reason == .client { XCTAssertEqual(originalScope, store.scope) }
      let changed = await control.updateSettings(store, autoApply: true)
      XCTAssertFalse(changed)
      XCTAssertEqual(server.requests.count, 1)
      let replacement = LearningControls(botId: "ranch")
      server.enqueue("GET", path, try overview())
      let refreshed = await replacement.refresh(store)
      XCTAssertTrue(refreshed)
    }
  }
}
