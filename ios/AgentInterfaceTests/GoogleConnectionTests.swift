import AuthenticationServices
import XCTest
@testable import AgentInterface

/// The Connect Google card against a server the test owns. The sign-in window is stood in for by a
/// closure, so nothing here reaches Google.
@MainActor final class GoogleConnectionTests: XCTestCase {
  private nonisolated static let signIn = "https://accounts.google.com/o/oauth2/v2/auth?state=abc"
  private nonisolated static func status(gmail: String, message: String = "") -> String {
    #"{"configured":true,"hasPersonalAssistant":true,"message":"\#(message)","services":[{"service":"gmail","name":"Gmail","status":"\#(gmail)","access":"Reads your email.","account":"one@gmail.example"}]}"#
  }
  private nonisolated static func signingIn(_ request: URLRequest) -> FakeServer.Reply {
    switch request.url?.path {
    case "/api/google/gmail/connect": FakeServer.Reply(body: #"{"url":"\#(signIn)"}"#)
    case "/api/google/finish": FakeServer.Reply(body: status(gmail: "connected", message: "Gmail is connected."))
    default: FakeServer.Reply(body: status(gmail: "not_connected"))
    }
  }
  private func server() -> FakeServer { FakeServer(answer: Self.signingIn) }

  func testOnlyTheAppsOwnGoogleReturnAddressFinishesASignIn() throws {
    func read(_ text: String) throws -> GoogleReturn? { GoogleReturn(try XCTUnwrap(URL(string: text))) }
    XCTAssertEqual(try read("agentinterface://google/callback?flow=f1&key=k1"), .finish(GoogleFinishInput(flowId: "f1", key: "k1")))
    XCTAssertEqual(try read("agentinterface://google/callback?error=access_denied"), .refused)
    XCTAssertNil(try read("agentinterface://google/callback?flow=f1"))
    XCTAssertNil(try read("agentinterface://google/callback"))
    XCTAssertNil(try read("agentinterface://auth/callback?flow=f1&key=k1"))
    XCTAssertNil(try read("https://google/callback?flow=f1&key=k1"))
  }

  func testConnectingOpensGoogleThenFinishesWithWhatCameBack() async throws {
    let server = server(), model = GoogleConnectionModel()
    var opened: URL?
    await model.connect("gmail", api: server.api()) { url in
      opened = url
      return URL(string: "agentinterface://google/callback?flow=flow-1&key=key-1")!
    }
    XCTAssertEqual(opened?.absoluteString, Self.signIn)
    XCTAssertEqual(server.requests.map { $0.url?.path }, ["/api/google/gmail/connect", "/api/google/finish"])
    XCTAssertEqual(try server.lastJSON() as? [String: String], ["flowId": "flow-1", "key": "key-1"])
    XCTAssertEqual(model.status?.services.first?.statusLabel, "Connected as one@gmail.example")
    XCTAssertEqual(model.notice, "Gmail is connected.")
    XCTAssertFalse(model.busy)
  }

  func testRefusingOrClosingTheSignInFinishesNothing() async {
    let server = server(), model = GoogleConnectionModel()
    await model.connect("gmail", api: server.api()) { _ in URL(string: "agentinterface://google/callback?error=access_denied")! }
    XCTAssertEqual(model.notice, GoogleCopy.refused)
    await model.connect("gmail", api: server.api()) { _ in throw ASWebAuthenticationSessionError(.canceledLogin) }
    XCTAssertNil(model.error)
    XCTAssertFalse(server.requests.contains { $0.url?.path == "/api/google/finish" })
  }

  func testAnAddressThatIsNotGooglesIsNeverOpened() async {
    let server = FakeServer { _ in FakeServer.Reply(body: #"{"url":"https://evil.example.test/sign-in"}"#) }
    let model = GoogleConnectionModel()
    var opened = false
    await model.connect("gmail", api: server.api()) { url in opened = true; return url }
    XCTAssertFalse(opened)
    XCTAssertEqual(model.error, "WildBots sent an unexpected sign-in address.")
  }

  func testAServerWithoutTheCardHidesItAndOtherFailuresSaySo() async {
    let older = FakeServer { _ in FakeServer.Reply(status: 404, body: #"{"error":"Not found"}"#) }
    let model = GoogleConnectionModel()
    await model.load(api: older.api())
    XCTAssertTrue(model.unsupported)

    let failing = FakeServer { _ in FakeServer.Reply(status: 409, body: #"{"error":"This sign-in expired. Connect again."}"#) }
    let other = GoogleConnectionModel()
    await other.load(api: failing.api())
    XCTAssertFalse(other.unsupported)
    XCTAssertEqual(other.error, "This sign-in expired. Connect again.")
  }

  func testTheAdministratorsClientIsSentOnceAndRemovedWithADelete() async throws {
    let server = server(), model = GoogleConnectionModel()
    let saved = await model.saveClient(GoogleClientInput(clientId: "id-1", clientSecret: "secret-1"), api: server.api())
    XCTAssertTrue(saved)
    XCTAssertEqual(server.lastRequest?.httpMethod, "PUT")
    XCTAssertEqual(try server.lastJSON() as? [String: String], ["clientId": "id-1", "clientSecret": "secret-1"])
    await model.removeClient(api: server.api())
    XCTAssertEqual(server.lastRequest?.httpMethod, "DELETE")
    XCTAssertEqual(server.lastRequest?.url?.path, "/api/google/client")
  }

  func testACustomServersClientIsSentOnlyByAnAdministratorForBrowserSignIn() {
    func sent(_ auth: String, admin: Bool, id: String, secret: String) -> [String?] {
      let client = IntegrationInput.oauthClient(auth: auth, canManageHousehold: admin, id: id, secret: secret)
      return [client.id, client.secret]
    }
    XCTAssertEqual(sent("oauth", admin: true, id: " id ", secret: "s"), ["id", "s"])
    XCTAssertEqual(sent("oauth", admin: true, id: "id", secret: ""), ["id", nil])
    XCTAssertEqual(sent("oauth", admin: true, id: "  ", secret: "s"), [nil, nil])
    XCTAssertEqual(sent("oauth", admin: false, id: "id", secret: "s"), [nil, nil])
    XCTAssertEqual(sent("bearer", admin: true, id: "id", secret: "s"), [nil, nil])
  }

  func testTheAllowanceIsSentOnlyWhenTheMemberChoosesIt() async throws {
    let server = FakeServer()
    server.reply = FakeServer.Reply(body: #"{"presentation":"simple","theme":"system","favorites":[],"sections":[],"followBots":[]}"#)
    let store = AppStore(); store.widgetSnapshotURL = nil; store.api = server.api()
    try await store.setCheckIns(enabled: true)
    XCTAssertNil(try server.lastJSON()["allowUnattendedActions"])
    try await store.setCheckIns(enabled: true, allowUnattendedActions: true)
    XCTAssertEqual(try server.lastJSON()["allowUnattendedActions"] as? Bool, true)
    try await store.setMorningBrief(enabled: true, allowUnattendedActions: false)
    XCTAssertEqual(try server.lastJSON()["allowUnattendedActions"] as? Bool, false)
  }

  private nonisolated static func integrationsCatalog(_ request: URLRequest) -> FakeServer.Reply {
    let query = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?.queryItems ?? []
    var profile = ""
    for item in query where item.name == "profile" { profile = item.value ?? "" }
    return FakeServer.Reply(body: #"{"profile":"\#(profile)","canManage":true,"connections":[]}"#)
  }

  func testSwitchingIntegrationsProfileIgnoresCancellationAndLoadsImmediately() async throws {
    let server = FakeServer(answer: Self.integrationsCatalog)
    defer { FakeExchange.remove(host: server.origin.host!) }
    let api = server.api()
    let model = IntegrationsModel()
    let releaseFirst = server.hold(path: "/api/integrations")
    var released = false
    let releaseOnce = {
      guard !released else { return }
      released = true
      releaseFirst()
    }
    defer { releaseOnce() }

    model.selectProfile("first")
    let firstTask = Task { await model.refresh(api: api) }
    try await until { server.requests.contains { $0.url?.query?.contains("profile=first") == true } }
    XCTAssertTrue(model.busy)
    XCTAssertTrue(model.loading)

    // Switch assistants while the first request is still held.
    model.selectProfile("second")
    XCTAssertFalse(model.busy)
    XCTAssertFalse(model.loading)

    let loaded = await model.refresh(api: api)
    XCTAssertEqual(loaded?.profile, "second")
    XCTAssertEqual(model.catalog?.profile, "second")
    XCTAssertNil(model.loadError)
    XCTAssertNil(model.error)

    releaseOnce()
    _ = await firstTask.value
    XCTAssertEqual(model.catalog?.profile, "second", "Late first response does not replace the active profile")
    XCTAssertNil(model.loadError)
    XCTAssertNil(model.error)
    XCTAssertFalse(model.busy)
    XCTAssertFalse(model.loading)

    // A cancelled transport request never stores a cancellation error or leaves the model busy.
    server.failing = URLError(.cancelled)
    let cancelled = await model.refresh(api: api)
    XCTAssertNil(cancelled)
    XCTAssertNil(model.loadError, "Cancelling a refresh never stores a cancellation error")
    XCTAssertNil(model.error)
    XCTAssertFalse(model.busy)
    XCTAssertFalse(model.loading)
  }

  /// A sign-in answer can come back while the list is loading, and it can be used only once.
  func testAnActionTakesOverFromARunningLoad() async throws {
    let server = FakeServer(answer: Self.integrationsCatalog)
    defer { FakeExchange.remove(host: server.origin.host!) }
    let api = server.api()
    let model = IntegrationsModel()
    model.selectProfile("ranch")
    let release = server.hold(path: "/api/integrations")
    let load = Task { await model.refresh(api: api) }
    try await until { server.requests.count == 1 }
    XCTAssertTrue(model.loading)

    let finished: String? = await model.performAction(api: api) {
      XCTAssertTrue(model.busy)
      XCTAssertFalse(model.loading)
      let second: String? = await model.performAction(api: api) { "second" }
      XCTAssertNil(second, "one action at a time")
      return "first"
    }
    XCTAssertEqual(finished, "first")
    XCTAssertFalse(model.busy)

    release()
    let late = await load.value
    XCTAssertNil(late, "the load it replaced reports nothing")
    XCTAssertNil(model.catalog)
    await model.refresh(api: api)
    XCTAssertEqual(model.catalog?.profile, "ranch")
  }

  private nonisolated static func failingDisconnect(_ request: URLRequest) -> FakeServer.Reply {
    if request.url?.path.hasSuffix("/disconnect") == true {
      return FakeServer.Reply(status: 500, body: #"{"error":"Upstream error"}"#)
    }
    return FakeServer.Reply(body: #"{"profile":"ranch","canManage":true,"connections":[]}"#)
  }

  func testIntegrationActionErrorSurvivesPollUntilCleared() async throws {
    let server = FakeServer(answer: Self.failingDisconnect)
    defer { FakeExchange.remove(host: server.origin.host!) }
    let api = server.api()
    let model = IntegrationsModel()
    model.selectProfile("ranch")
    await model.refresh(api: api)
    XCTAssertEqual(model.catalog?.profile, "ranch")

    let failed: IntegrationDisconnectResponse? = await model.performAction(api: api) {
      try await api.write("/integrations/github/disconnect", IntegrationActionInput(profile: "ranch"))
    }
    XCTAssertNil(failed)
    let expectedWarning = "We couldn't confirm this connection change. Refresh status before trying again. The request won't be sent again automatically."
    XCTAssertEqual(model.actionError, expectedWarning)
    XCTAssertEqual(model.error, expectedWarning)

    // A regular background poll clears loadError but keeps actionError visible.
    await model.refresh(api: api)
    XCTAssertNil(model.loadError)
    XCTAssertEqual(model.actionError, expectedWarning)
    XCTAssertEqual(model.error, expectedWarning)

    // Explicit Refresh status clears actionError.
    await model.refresh(api: api, force: true)
    XCTAssertNil(model.actionError)
    XCTAssertNil(model.error)

    // Starting another action or switching profile also clears a prior actionError.
    _ = await model.performAction(api: api) {
      let _: IntegrationDisconnectResponse = try await api.write("/integrations/github/disconnect", IntegrationActionInput(profile: "ranch"))
    }
    XCTAssertEqual(model.actionError, expectedWarning)
    let nextResult: String? = await model.performAction(api: api) { "ok" }
    XCTAssertEqual(nextResult, "ok")
    XCTAssertNil(model.actionError)

    _ = await model.performAction(api: api) {
      let _: IntegrationDisconnectResponse = try await api.write("/integrations/github/disconnect", IntegrationActionInput(profile: "ranch"))
    }
    XCTAssertEqual(model.actionError, expectedWarning)
    model.selectProfile("other")
    XCTAssertNil(model.actionError)
  }
}
