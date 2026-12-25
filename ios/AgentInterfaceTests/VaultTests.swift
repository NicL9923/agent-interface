import XCTest
import SwiftUI
@testable import AgentInterface

@MainActor final class VaultTests: XCTestCase {
  /// Each test gets its own server, so none inherits another's status or payload.
  private let server = FakeServer()
  override func setUp() { server.reply = .init(body: #"{"status":"ok","ok":true,"id":"new","removed":true}"#) }
  private func api() -> APIClient { server.api(token: "fixture-session-token") }
  private func body() throws -> [String: Any] {
    _ = try XCTUnwrap(server.lastRequest)
    return try XCTUnwrap(JSONSerialization.jsonObject(with: XCTUnwrap(server.lastBody ?? Data())) as? [String: Any])
  }
  private func request(_ method: String = "vault.save_login") -> SecureRequest {
    SecureRequest(epoch: "native-epoch", sessionId: "native-session", method: method, origin: "https://school.example.test", site: "School")
  }
  func testSecureLoginUsesDedicatedAuthenticatedEndpointAndExactBinding() async throws {
    let client = api(); let result = try await client.answerSecureRequest(botId: "ranch/bot", requestId: "request/1", answer: SecureRequestAnswer(request: request(), identifier: "fixture-parent", value: "fixture-password", cancel: false))
    XCTAssertEqual(result.status, "ok")
    let observed = try XCTUnwrap(server.lastRequest)
    XCTAssertEqual(observed.url?.absoluteString, server.origin.absoluteString + "/api/bots/ranch%2Fbot/secure-requests/request%2F1")
    XCTAssertEqual(observed.value(forHTTPHeaderField: "Authorization"), "Bearer fixture-session-token")
    XCTAssertEqual(observed.value(forHTTPHeaderField: "Cache-Control"), "no-store")
    let payload = try body()
    XCTAssertEqual(Set(payload.keys), ["epoch", "sessionId", "method", "identifier", "password"])
    XCTAssertEqual(payload["epoch"] as? String, "native-epoch"); XCTAssertEqual(payload["password"] as? String, "fixture-password")
  }
  func testExplicitLoginRepeatsTheAddressItShowedAndCancelsWithoutIt() async throws {
    var explicit = request(); explicit.origin = "https://kvm.example.test"
    explicit.explicit = ExplicitLoginRequest(label: "Comet KVM", purpose: "Check the console.", profile: "patch", requestedBy: .init(id: "one", name: "One"))
    _ = try await api().answerSecureRequest(botId: "patch", requestId: "request", answer: SecureRequestAnswer(request: explicit, identifier: "kvm-admin", value: "fixture-password", cancel: false))
    var payload = try body()
    XCTAssertEqual(Set(payload.keys), ["epoch", "sessionId", "method", "identifier", "password", "origin"])
    XCTAssertEqual(payload["origin"] as? String, "https://kvm.example.test")
    _ = try await api().answerSecureRequest(botId: "patch", requestId: "request", answer: SecureRequestAnswer(request: explicit, identifier: "kvm-admin", value: "fixture-password", cancel: true))
    payload = try body(); XCTAssertEqual(Set(payload.keys), ["epoch", "sessionId", "method", "cancel"])
  }
  private func waiting(_ attention: String, state: String = "blocked") throws -> Conversation {
    let json = #"{"botId":"kitchen","messages":[],"activity":{"state":"\#(state)"},"approvals":[],"files":[],"attention":[\#(attention)]}"#
    return try JSONDecoder().decode(Conversation.self, from: Data(json.utf8))
  }
  func testComposerSaysAMessageReplacesTheRequestUnlessAnotherMembersLoginHoldsIt() throws {
    let plain = #"{"id":"a","kind":"secure","title":"t","detail":"d","secure":{"epoch":"e","sessionId":"s","method":"vault.code"}}"#
    let owned = #"{"id":"b","kind":"secure","title":"t","detail":"d","secure":{"epoch":"e","sessionId":"s","method":"vault.save_login","origin":"https://kvm.example.test","site":"kvm","explicit":{"label":"KVM","purpose":"Why","profile":"patch","requestedBy":{"id":"two","name":"Jordan"}}}}"#
    let handoff = #"{"id":"c","kind":"computer","title":"t","detail":"d","computer":{"epoch":"e","sessionId":"s","reason":"Code needed","whatToDo":"Enter it"}}"#
    XCTAssertEqual(WaitingInput.placeholder(try waiting(plain), userId: "one"), "Or reply here instead…")
    XCTAssertEqual(WaitingInput.placeholder(try waiting(handoff), userId: "one"), "Or reply here instead…")
    XCTAssertEqual(WaitingInput.placeholder(try waiting(owned), userId: "one"), "Your message waits for Jordan…")
    XCTAssertEqual(WaitingInput.placeholder(try waiting(owned), userId: "two"), "Or reply here instead…")
    XCTAssertNil(WaitingInput.placeholder(try waiting(plain, state: "working"), userId: "one"))
    XCTAssertNil(WaitingInput.placeholder(try waiting(#"{"id":"d","kind":"official","title":"t","detail":"d"}"#), userId: "one"))
    let decoded = try XCTUnwrap(try waiting(handoff).attention?.first?.computer)
    XCTAssertEqual(decoded, ComputerHandoff(epoch: "e", sessionId: "s", reason: "Code needed", whatToDo: "Enter it"))
  }
  func testOnlyComputerToolsOfferWatchAndTheSendRoomShrinksToNothing() {
    XCTAssertTrue(ComputerHandoff.usesComputer("browser_navigate")); XCTAssertTrue(ComputerHandoff.usesComputer("computer_use"))
    XCTAssertFalse(ComputerHandoff.usesComputer("web_search")); XCTAssertFalse(ComputerHandoff.usesComputer(nil))
    XCTAssertEqual(SendAnchor.room(viewport: 600, contentEnd: 1900, anchorTop: 1800), 484)
    XCTAssertEqual(SendAnchor.room(viewport: 600, contentEnd: 2700, anchorTop: 1800), 0)
  }
  func testComputerPreviewShowsOnlyForAComputerToolInTheLiveTurnUntilDismissed() {
    func shows(selected: Bool = true, open: Bool = false, active: Bool = true, tools: [String] = ["web_search", "browser_click"],
      turn: String? = "t2", dismissed: String? = nil) -> Bool {
      ComputerPeekRules.shows(selected: selected, computerOpen: open, active: active, toolNames: tools, turn: turn, dismissedTurn: dismissed)
    }
    XCTAssertTrue(shows())
    XCTAssertTrue(shows(tools: ["computer_use"]))
    XCTAssertFalse(shows(tools: ["web_search"]), "Other tools never dock the preview")
    XCTAssertFalse(shows(tools: []))
    XCTAssertFalse(shows(open: true), "The full computer view replaces it")
    XCTAssertFalse(shows(selected: false), "No selected assistant")
    XCTAssertFalse(shows(active: false), "Only while the turn runs")
    XCTAssertFalse(shows(dismissed: "t2"), "Dismissed for this turn")
    XCTAssertTrue(shows(dismissed: "t1"), "A new turn shows it again")
    XCTAssertTrue(
      ComputerPeekRules.available(selected: true, computerOpen: false, active: true, toolNames: ["browser_click"]),
      "A dismissed turn still keeps the restore pill available"
    )
    XCTAssertFalse(
      ComputerPeekRules.available(selected: true, computerOpen: true, active: true, toolNames: ["browser_click"]),
      "Full computer view hides the restore pill too"
    )
    XCTAssertFalse(
      ComputerPeekRules.available(selected: true, computerOpen: false, active: false, toolNames: ["browser_click"]),
      "Finished turns hide the restore pill"
    )
  }
  func testExplicitLoginDecodesAndOnlyItsRequesterMayAnswer() throws {
    let json = #"{"epoch":"e","sessionId":"s","method":"vault.save_login","origin":"https://kvm.example.test","site":"kvm.example.test","explicit":{"label":"Comet KVM","purpose":"Why","profile":"patch","requestedBy":{"id":"one","name":"One"}}}"#
    let decoded = try JSONDecoder().decode(SecureRequest.self, from: Data(json.utf8))
    let explicit = try XCTUnwrap(decoded.explicit)
    XCTAssertTrue(decoded.supported); XCTAssertEqual(explicit.label, "Comet KVM")
    XCTAssertTrue(explicit.answerable(by: "one")); XCTAssertFalse(explicit.answerable(by: "two")); XCTAssertFalse(explicit.answerable(by: nil))
    XCTAssertTrue(ExplicitLoginRequest(label: "KVM", purpose: "Why", profile: "patch").answerable(by: "two"))
    XCTAssertNil(try JSONDecoder().decode(SecureRequest.self, from: Data(#"{"epoch":"e","sessionId":"s","method":"vault.save_login","origin":"https://a.test","site":"a.test"}"#.utf8)).explicit)
  }
  func testCodeRequestKeepsTheServerHostApartFromTheAssistantsWordsAndBelongsToItsRequester() throws {
    let json = #"{"epoch":"e","sessionId":"s","method":"vault.code","origin":"https://login.bank.test","site":"login.bank.test","description":"Grocery pickup","requestedBy":{"id":"one","name":"One"}}"#
    let code = try JSONDecoder().decode(SecureRequest.self, from: Data(json.utf8))
    XCTAssertEqual(code.site, "login.bank.test"); XCTAssertEqual(code.description, "Grocery pickup")
    XCTAssertEqual(code.requester?.name, "One")
    XCTAssertTrue(code.answerable(by: "one")); XCTAssertFalse(code.answerable(by: "two"))
    let older = try JSONDecoder().decode(SecureRequest.self, from: Data(#"{"epoch":"e","sessionId":"s","method":"vault.code","site":"Grocer"}"#.utf8))
    XCTAssertNil(older.requester); XCTAssertTrue(older.answerable(by: "anyone"))
  }
  func testSecretRequestBelongsToTheMemberWhoseTaskAskedForIt() throws {
    let json = #"{"epoch":"e","sessionId":"s","method":"secret","envVar":"WEATHER_KEY","prompt":"Weather API key","requestedBy":{"id":"one","name":"One"}}"#
    let secret = try JSONDecoder().decode(SecureRequest.self, from: Data(json.utf8))
    XCTAssertEqual(secret.requester?.name, "One")
    XCTAssertTrue(secret.answerable(by: "one")); XCTAssertFalse(secret.answerable(by: "two"))
    XCTAssertEqual(secret.waitingNotice, "Waiting for One. Only they can enter or cancel this secret.")
    let older = try JSONDecoder().decode(SecureRequest.self, from: Data(#"{"epoch":"e","sessionId":"s","method":"secret","envVar":"WEATHER_KEY","prompt":"Weather API key"}"#.utf8))
    XCTAssertNil(older.requester); XCTAssertTrue(older.answerable(by: "anyone"))
  }
  func testCancellationOmitsAllEnteredCredentialFields() async throws {
    let client = api(); _ = try await client.answerSecureRequest(botId: "bot", requestId: "request", answer: SecureRequestAnswer(request: request(), identifier: "fixture-parent", value: "fixture-password", cancel: true))
    let payload = try body(); XCTAssertEqual(Set(payload.keys), ["epoch", "sessionId", "method", "cancel"]); XCTAssertEqual(payload["cancel"] as? Bool, true)
  }
  func testOtherSecureMethodsSendValueWithoutLoginFields() async throws {
    for method in ["vault.code", "secret"] {
      _ = try await api().answerSecureRequest(botId: "bot", requestId: "request", answer: SecureRequestAnswer(request: request(method), identifier: "not-sent", value: "fixture-value", cancel: false))
      let payload = try body(); XCTAssertEqual(Set(payload.keys), ["epoch", "sessionId", "method", "value"]); XCTAssertEqual(payload["method"] as? String, method)
    }
  }
  func testVaultManagementRoutesNativeOperationsWithoutChat() async throws {
    let client = api()
    try await client.addVaultLogin(botId: "bot", login: AddVaultLogin(label: "Fixture", origin: "https://example.test", identifierType: "email", identifier: "fixture@example.test", password: "fixture-password"))
    XCTAssertEqual(server.lastRequest?.url?.path, "/api/bots/bot/vault/logins"); XCTAssertEqual(try body()["identifierType"] as? String, "email")
    try await client.removeVaultLogin(botId: "bot", itemId: "login/1"); XCTAssertEqual(server.lastRequest?.httpMethod, "DELETE"); XCTAssertTrue(server.lastRequest?.url?.absoluteString.hasSuffix("login%2F1") == true)
  }
  func testVaultSecretDecodesCanonicalIdAndAlwaysSendsExplicitScopeAndIdOnDelete() async throws {
    let withId = try JSONDecoder().decode(
      VaultSecret.self,
      from: Data(#"{"id":"550e8400-e29b-41d4-a716-446655440000","name":"API_TOKEN","createdAt":"2026-11-27T12:00:00Z","updatedAt":"2026-11-27T12:00:00Z","scope":"bot","canRemove":true}"#.utf8)
    )
    XCTAssertEqual(withId.serverId, "550e8400-e29b-41d4-a716-446655440000")
    XCTAssertEqual(withId.id, "550e8400-e29b-41d4-a716-446655440000")

    let legacy = try JSONDecoder().decode(
      VaultSecret.self,
      from: Data(#"{"name":"LEGACY_TOKEN","createdAt":"2026-11-27T12:00:00Z","updatedAt":"2026-11-27T12:00:00Z","canRemove":true}"#.utf8)
    )
    XCTAssertNil(legacy.serverId)
    XCTAssertEqual(legacy.id, "local:bot:LEGACY_TOKEN")

    let client = api()
    try await client.removeVaultSecret(botId: "bot", name: "API_TOKEN", scope: "bot", id: withId.serverId)
    XCTAssertEqual(server.lastRequest?.httpMethod, "DELETE")
    XCTAssertEqual(
      server.lastRequest?.url?.absoluteString,
      server.origin.absoluteString + "/api/bots/bot/vault/secrets/API_TOKEN?scope=bot&id=550e8400-e29b-41d4-a716-446655440000"
    )

    try await client.removeVaultSecret(botId: "bot", name: "LEGACY_TOKEN")
    XCTAssertEqual(
      server.lastRequest?.url?.absoluteString,
      server.origin.absoluteString + "/api/bots/bot/vault/secrets/LEGACY_TOKEN?scope=bot"
    )
  }
  func testUpstreamCredentialEchoIsSanitizedAndUncertain() async {
    server.reply = .init(status: 502, body: #"{"error":"fixture-password echoed by upstream"}"#)
    do { _ = try await api().answerSecureRequest(botId: "bot", requestId: "request", answer: SecureRequestAnswer(request: request(), identifier: "fixture-parent", value: "fixture-password", cancel: false)); XCTFail("Expected upstream failure") }
    catch { XCTAssertFalse(error.localizedDescription.contains("fixture-password")); XCTAssertTrue(VaultSafety.uncertain(error)) }
  }
  func testInputClearsOnSubmissionAndUncertainBindingCannotReplay() async throws {
    let input = SecureRequestInput(), client = api(), key = UUID().uuidString
    server.reply = .init(status: 502, body: #"{"error":"fixture-password"}"#)
    input.bind(key); input.identifier = "fixture-parent"; input.value = "fixture-password"
    input.submit(api: client, botId: "bot", requestId: "request", request: request(), key: key, cancel: false, current: { true }, refresh: {})
    XCTAssertEqual(input.identifier, ""); XCTAssertEqual(input.value, "")
    try await until { !input.busy }
    XCTAssertTrue(input.blocked); XCTAssertTrue(SecureRequestOutcomes.uncertain.contains(key)); XCTAssertFalse(input.message?.contains("fixture-password") == true)
    let reopened = SecureRequestInput(); reopened.bind(key); XCTAssertTrue(reopened.blocked)
    reopened.bind(key + "new-epoch"); XCTAssertFalse(reopened.blocked)
    input.value = "fixture-password"; input.teardown(); XCTAssertEqual(input.value, "")
  }
  func testAcceptedAnswerConfirmsAndLeavesOnlyItsLine() async throws {
    let input = SecureRequestInput(), key = UUID().uuidString, requestId = "accepted-" + key
    input.bind(key); input.identifier = " fixture-parent "; input.value = "fixture-password"
    input.submit(api: api(), botId: "bot", requestId: requestId, request: request(), key: key, cancel: false, assistant: "Ranch hand",
      current: { true }, refresh: {})
    // While sending, only the visible identifier stands in the locked field.
    XCTAssertEqual(input.sendingIdentifier, "fixture-parent"); XCTAssertEqual(input.value, "")
    try await until { !input.busy }
    XCTAssertEqual(input.accepted, "Login saved. Ranch hand is continuing.")
    XCTAssertNil(input.sendingIdentifier)
    XCTAssertEqual(SettledRequests.shared.item(botId: "bot", requestId: requestId)?.text, "Login saved. Ranch hand is continuing.")
    XCTAssertEqual(SettledRequests.shared.lingering(botId: "bot", listed: []).map(\.requestId).contains(requestId), true)
    XCTAssertTrue(SettledRequests.shared.lingering(botId: "bot", listed: [requestId]).allSatisfy { $0.requestId != requestId })
  }
  func testTemporaryInactivityPreservesSecureEntryUntilBackground() {
    XCTAssertFalse(VaultSafety.clearsForScenePhase(.active))
    XCTAssertFalse(VaultSafety.clearsForScenePhase(.inactive))
    XCTAssertTrue(VaultSafety.clearsForScenePhase(.background))
    let input = SecureRequestInput()
    input.identifier = "fixture-parent"; input.value = "fixture-password"
    for phase in [ScenePhase.inactive, .active] {
      input.sceneChanged(to: phase)
      XCTAssertEqual(input.identifier, "fixture-parent"); XCTAssertEqual(input.value, "fixture-password")
    }
    input.sceneChanged(to: .background)
    XCTAssertEqual(input.identifier, ""); XCTAssertEqual(input.value, "")
  }
  func testExpiredAndChangedRequestsRefreshWithoutReusingTheAnswer() async throws {
    for status in [200, 404, 409] {
      server.reply = .init(status: status, body: status == 200 ? #"{"status":"expired"}"# : #"{"error":"Request changed"}"#)
      let input = SecureRequestInput(), key = UUID().uuidString
      var refreshes = 0
      input.bind(key); input.identifier = "fixture-parent"; input.value = "fixture-password"
      input.submit(api: api(), botId: "bot", requestId: "request", request: request(), key: key, cancel: false, current: { true }, refresh: { refreshes += 1 })
      try await until { refreshes > 0 }
      XCTAssertEqual(refreshes, 1); XCTAssertTrue(input.blocked)
      XCTAssertEqual(input.identifier, ""); XCTAssertEqual(input.value, "")
      input.submit(api: api(), botId: "bot", requestId: "request", request: request(), key: key, cancel: false, current: { true }, refresh: { refreshes += 1 })
      XCTAssertEqual(refreshes, 1)
    }
  }
  func testDefiniteBadFieldsAllowReentryWhileExpiredRequestRequiresRefresh() async throws {
    for status in [400, 409] {
      let input = SecureRequestInput(), key = UUID().uuidString
      server.reply = .init(status: status, body: #"{"error":"fixture-password"}"#)
      input.bind(key); input.value = "fixture-password"; input.identifier = "fixture-parent"
      input.submit(api: api(), botId: "bot", requestId: "request", request: request(), key: key, cancel: false, current: { true }, refresh: {})
      try await until { !input.busy }
      XCTAssertEqual(input.blocked, status == 409); XCTAssertEqual(SecureRequestOutcomes.uncertain.contains(key), status == 409); XCTAssertEqual(input.value, "")
    }
  }
  func testCurrentRequestTransportCancellationStopsBusyAndRequiresRefresh() async throws {
    server.failing = URLError(.cancelled)
    let input = SecureRequestInput(), key = UUID().uuidString
    input.bind(key); input.identifier = "fixture-parent"; input.value = "fixture-password"
    input.submit(api: api(), botId: "bot", requestId: "request", request: request(), key: key, cancel: false, current: { true }, refresh: {})
    try await until { !input.busy }
    XCTAssertFalse(input.busy); XCTAssertTrue(input.blocked); XCTAssertTrue(SecureRequestOutcomes.uncertain.contains(key))
    XCTAssertEqual(input.value, ""); XCTAssertTrue(input.message?.contains("Refresh") == true)
  }
  func testLateResponseCannotReplaceInputAfterIdentityTeardown() async throws {
    let input = SecureRequestInput(), key = UUID().uuidString
    input.bind(key); input.identifier = "fixture-parent"; input.value = "fixture-password"
    input.submit(api: api(), botId: "bot", requestId: "request", request: request(), key: key, cancel: false, current: { false }, refresh: {})
    input.teardown(); input.value = "new-identity-input"
    try await until { !SecureRequestOutcomes.uncertain.contains(key) }
    XCTAssertFalse(SecureRequestOutcomes.uncertain.contains(key)); XCTAssertNil(input.message)
    XCTAssertEqual(input.value, "new-identity-input"); XCTAssertFalse(input.busy); XCTAssertFalse(input.blocked)
  }
  func testAnEditKnowsWhenTheAddressNamesAnotherWebsite() {
    for same in ["https://portal.example.test/", " https://PORTAL.example.test ", "https://portal.example.test:443"] {
      XCTAssertTrue(VaultSafety.sameOrigin(same, "https://portal.example.test"), same)
    }
    for other in ["http://portal.example.test", "https://portal.example.test:8443", "https://portal.example.test.other.test", "https://other.test"] {
      XCTAssertFalse(VaultSafety.sameOrigin(other, "https://portal.example.test"), other)
    }
  }
  func testUnsupportedSecureMetadataStaysOfficialAndCredentialOriginsRejectEmbeddedPasswords() {
    XCTAssertTrue(request().supported); XCTAssertFalse(request("sudo").supported)
    var invalid = request(); invalid.origin = nil; XCTAssertFalse(invalid.supported)
    XCTAssertTrue(VaultSafety.validOrigin("https://school.example.test"))
    XCTAssertFalse(VaultSafety.validOrigin("https://school.example.test/login")); XCTAssertFalse(VaultSafety.validOrigin("https://school.example.test?token=secret"))
    XCTAssertFalse(VaultSafety.validOrigin("https://username:password@school.example.test")); XCTAssertFalse(VaultSafety.validOrigin("file:///tmp/secret"))
  }
}
