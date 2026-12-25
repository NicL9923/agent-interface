import XCTest
@testable import AgentInterface

/// Face ID gating of the Vault and of approvals, including a result that lands after a relock.
@MainActor final class BiometricGateTests: DeviceTestCase {
  private final class FakeBiometrics: BiometricAuthenticating, @unchecked Sendable {
    let lock = NSLock()
    var nextOutcome: BiometricOutcome = .authenticated
    var prompts: [String] = []
    var holdNext = false
    private var continuation: CheckedContinuation<BiometricOutcome, Never>?
    var biometryLabel: String { "Face ID" }
    var biometrySymbol: String { "faceid" }
    var isAvailable: Bool { true }
    func authenticate(reason: String) async -> BiometricOutcome {
      let shouldHold = lock.withLock { () -> Bool in
        prompts.append(reason)
        if holdNext {
          holdNext = false
          return true
        }
        return false
      }
      if shouldHold {
        return await withCheckedContinuation { cont in
          lock.withLock { continuation = cont }
        }
      }
      return lock.withLock { nextOutcome }
    }
    func resumeHeld(with outcome: BiometricOutcome) {
      let cont = lock.withLock { () -> CheckedContinuation<BiometricOutcome, Never>? in
        let c = continuation
        continuation = nil
        return c
      }
      cont?.resume(returning: outcome)
    }
    var isHolding: Bool { lock.withLock { continuation != nil } }
  }

  func testBiometricGateDefaultsOffRequiresAuthToToggleAndRelocksOnBackgroundOrAccountSwitch() async {
    let defaults = isolatedDefaults()
    let auth = FakeBiometrics()
    let gate = BiometricGate(authenticator: auth, defaults: defaults)

    // Default is off per account scope.
    XCTAssertFalse(gate.isEnabled(for: "scope-a"))
    XCTAssertTrue(gate.isVaultUnlocked(for: "scope-a"))

    // Cancelled enable leaves protection off.
    auth.nextOutcome = .cancelled
    let cancelledEnable = await gate.setEnabled(true, for: "scope-a")
    XCTAssertEqual(cancelledEnable, .cancelled)
    XCTAssertFalse(gate.isEnabled(for: "scope-a"))

    // Successful enable turns it on for scope-a only (shared-iPad isolation).
    auth.nextOutcome = .authenticated
    let enabled = await gate.setEnabled(true, for: "scope-a")
    XCTAssertEqual(enabled, .authenticated)
    XCTAssertTrue(gate.isEnabled(for: "scope-a"))
    XCTAssertFalse(gate.isEnabled(for: "scope-b"))
    XCTAssertFalse(gate.isVaultUnlocked(for: "scope-a"))

    // Unlocking Vault succeeds and caches for scope-a while foregrounded.
    let promptsBefore = auth.lock.withLock { auth.prompts.count }
    let firstUnlock = await gate.verify(reason: "Unlock vault", scope: "scope-a")
    XCTAssertEqual(firstUnlock, .authenticated)
    XCTAssertTrue(gate.isVaultUnlocked(for: "scope-a"))
    XCTAssertEqual(auth.lock.withLock { auth.prompts.count }, promptsBefore + 1)

    // Re-verifying non-fresh reuses foreground grant for the same scope.
    let reused = await gate.verify(reason: "Unlock vault", scope: "scope-a", requireFresh: false)
    XCTAssertEqual(reused, .authenticated)
    XCTAssertEqual(auth.lock.withLock { auth.prompts.count }, promptsBefore + 1)

    // Fresh verification prompts even while the vault is already unlocked.
    let fresh = await gate.verify(reason: "Confirm sensitive action", scope: "scope-a", requireFresh: true)
    XCTAssertEqual(fresh, .authenticated)
    XCTAssertEqual(auth.lock.withLock { auth.prompts.count }, promptsBefore + 2)

    // Backgrounding or switching accounts immediately locks the vault.
    gate.lock()
    XCTAssertFalse(gate.isVaultUnlocked(for: "scope-a"))

    // Turning protection OFF requires authentication (prevents shared-iPad bypass).
    auth.nextOutcome = .failed("Face not recognized")
    let failedDisable = await gate.setEnabled(false, for: "scope-a")
    XCTAssertEqual(failedDisable, .failed("Face not recognized"))
    XCTAssertTrue(gate.isEnabled(for: "scope-a"))

    auth.nextOutcome = .authenticated
    let disabled = await gate.setEnabled(false, for: "scope-a")
    XCTAssertEqual(disabled, .authenticated)
    XCTAssertFalse(gate.isEnabled(for: "scope-a"))
  }

  func testPendingBiometricResultCannotUndoRelockForVaultOrFreshVerification() async throws {
    let defaults = isolatedDefaults()
    let auth = FakeBiometrics()
    let gate = BiometricGate(authenticator: auth, defaults: defaults)
    _ = await gate.setEnabled(true, for: "scope-a")

    // Start Vault unlock, then lock() while Face ID is still pending.
    auth.holdNext = true
    let pendingVault = Task { await gate.verify(reason: "Unlock vault", scope: "scope-a", requireFresh: false) }
    try await until { auth.isHolding }
    gate.lock()
    auth.resumeHeld(with: .authenticated)
    let vaultOutcome = await pendingVault.value
    XCTAssertEqual(vaultOutcome, .cancelled)
    XCTAssertFalse(gate.isVaultUnlocked(for: "scope-a"), "A late auth success must never undo relock")

    // Same for fresh verification.
    auth.holdNext = true
    let pendingFresh = Task { await gate.verify(reason: "Confirm sensitive action", scope: "scope-a", requireFresh: true) }
    try await until { auth.isHolding }
    gate.lock()
    auth.resumeHeld(with: .authenticated)
    let freshOutcome = await pendingFresh.value
    XCTAssertEqual(freshOutcome, .cancelled)
  }

  func testConfirmationChecksAgainAfterVaultUnlockAndOnlyApprovalRequiresAuthentication() async throws {
    let auth = FakeBiometrics()
    let gate = BiometricGate(authenticator: auth, defaults: isolatedDefaults())
    let item = ActionConfirmation(id: "c", botId: "ranch", kind: "payment", title: "Pay", summary: "$25", status: "pending")
    let server = FakeServer { request in
      if request.url?.path == "/api/confirmations" {
        return .init(body: #"{"confirmations":[{"id":"c","botId":"ranch","botName":"Ranch","kind":"payment","title":"Pay","summary":"$25","status":"pending"}]}"#)
      }
      return .init()
    }
    let context = RequestContext(api: server.api(), scope: "one", isCurrent: { true })
    _ = await gate.setEnabled(true, for: "one")
    _ = await gate.verify(reason: "Vault", scope: "one")
    let prompts = auth.prompts.count
    auth.nextOutcome = .cancelled
    do {
      try await context.decideConfirmation(item, decision: .approved, gate: gate)
      XCTFail("Cancelled authentication must leave the payment pending")
    } catch is StaleRequest {}
    XCTAssertTrue(server.requests.isEmpty)
    XCTAssertEqual(auth.prompts.count, prompts + 1)
    try await context.decideConfirmation(item, decision: .declined, note: " Wait ", gate: gate)
    XCTAssertEqual(auth.prompts.count, prompts + 1)
    XCTAssertEqual(try server.lastJSON() as? [String: String], ["decision": "declined", "note": "Wait"])
    auth.nextOutcome = .authenticated
    try await context.decideConfirmation(item, decision: .approved, gate: gate)
    XCTAssertEqual(auth.prompts.count, prompts + 2)
    XCTAssertEqual(server.requests.map { $0.httpMethod }, ["POST", "GET", "POST"])
    XCTAssertEqual(server.requests.first { $0.httpMethod == "GET" }?.url?.query, "confirmationId=c")
    XCTAssertEqual(try server.lastJSON()["decision"] as? String, "approved")
  }

  func testApprovalCannotSurviveClientReplacementOrAChangedPendingRequest() async throws {
    let auth = FakeBiometrics()
    let gate = BiometricGate(authenticator: auth, defaults: isolatedDefaults())
    let server = FakeServer()
    let store = AppStore()
    store.widgetSnapshotURL = nil
    store.api = server.api()
    store.bootstrap = try sampleBootstrap()
    defer { store.suspend() }
    let item = ActionConfirmation(id: "c", botId: "ranch", kind: "send_email", title: "Email", summary: "A", status: "pending")
    _ = await gate.setEnabled(true, for: store.scope)
    auth.holdNext = true
    let task = Task {
      await store.attempt { try await $0.decideConfirmation(item, decision: .approved, gate: gate) }
    }
    try await until { auth.isHolding }
    store.api = server.api(token: "replacement")
    auth.resumeHeld(with: .authenticated)
    let result = await task.value
    XCTAssertNil(result)
    XCTAssertTrue(server.requests.isEmpty)
    let context = RequestContext(api: server.api(), scope: try XCTUnwrap(store.scope), isCurrent: { true })
    for body in [#"{"confirmations":[]}"#, #"{"confirmations":[{"id":"c","botId":"ranch","kind":"send_email","title":"Email","summary":"B","status":"pending"}]}"#] {
      server.reply = .init(body: body)
      do {
        try await context.decideConfirmation(item, decision: .approved, gate: gate)
        XCTFail("An expired or changed request must not be approved")
      } catch let error as APIError { XCTAssertEqual(error.status, 409) }
    }
    XCTAssertEqual(server.requests.map { $0.httpMethod }, ["GET", "GET"])
  }
}
