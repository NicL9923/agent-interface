import PDFKit
import SwiftUI
import UIKit
import XCTest
import os

@testable import AgentInterface

/// Unit tests for the iOS 26/27 UI & ecosystem upgrades: biometric gating (including suspended
/// auth races), Apple Watch bridge (dedup, late-refresh rejection, honest outcomes, runId Stop),
/// VisionKit PDF scanning, scoped automation App Intents, completion-driven Core Spotlight,
/// Home Screen Quick Actions, word-preserving FoundationModels helpers, secondary chat idempotency,
/// and durable opt-in AlarmKit escalations.
@MainActor final class EcosystemUpgradeTests: XCTestCase {

  // MARK: Helpers

  private func isolatedDefaults() -> UserDefaults {
    let suite = "ecosystem-upgrade-" + UUID().uuidString
    let defaults = UserDefaults(suiteName: suite)!
    addTeardownBlock { defaults.removePersistentDomain(forName: suite) }
    return defaults
  }

  private func temporaryDirectory() -> URL {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("ecosystem-" + UUID().uuidString, isDirectory: true)
    try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    addTeardownBlock { try? FileManager.default.removeItem(at: url) }
    return url
  }

  private func sampleBootstrap(user: String = "one", pinned: [String] = ["kitchen"], main: String? = nil) throws -> Bootstrap {
    let mainJSON = main.map { #""mainBotId":"\#($0)","# } ?? ""
    let favJSON = pinned.map { #""\#($0)""# }.joined(separator: ",")
    return try JSONDecoder().decode(Bootstrap.self, from: Data("""
      {"user":{"id":"\(user)","name":"One","email":"one@example.test"},"household":[],
       "preferences":{"presentation":"simple","theme":"system",\(mainJSON)"favorites":[\(favJSON)],"sections":[],"followBots":[]},
       "bots":[{"id":"kitchen","name":"Kitchen","model":"m","shared":true,"activity":"waiting"},
               {"id":"ranch","name":"Ranch","model":"m","shared":false,"ownerId":"one","activity":"working"},
               {"id":"garden","name":"Garden","model":"m","shared":true,"activity":"idle"}],
       "capabilities":{},"connection":{"connected":true}}
      """.utf8))
  }

  // MARK: 1. Biometric gating, suspended relock race & fail-closed approvals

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

  // MARK: 2. Apple Watch Companion Bridge

  @MainActor private final class FakeWatchTransport: WatchTransport {
    var isSupported = true
    var contexts: [[String: Any]] = []
    var handler: (@MainActor ([String: Any]) async -> [String: Any])?
    func activate(delegate: @escaping @MainActor ([String: Any]) async -> [String: Any]) { handler = delegate }
    func updateApplicationContext(_ context: [String: Any]) { contexts.append(context) }
  }

  func testWatchBridgeSyncsNonSecretSnapshotDeduplicatesActionsReportsHonestOutcomesAndRejectsLateRefresh() async throws {
    let defaults = isolatedDefaults()
    let transport = FakeWatchTransport()
    let bridge = WatchBridge(transport: transport, defaults: defaults)
    let store = AppStore()
    store.widgetSnapshotURL = nil
    let api = APIClient(baseURL: URL(string: "https://watch.invalid")!)
    api.token = "tok"
    store.api = api
    store.bootstrap = try sampleBootstrap()
    let scope = try XCTUnwrap(store.scope)
    bridge.store = store

    var performedActions: [ActivityAction] = []
    var openedURLs: [URL] = []
    var reviewNotified: [String] = []
    var nextActionResult = ActivityActionResult(ok: true, message: "Done.")
    bridge.actHandler = { action in
      performedActions.append(action)
      return nextActionResult
    }
    bridge.openHandler = { openedURLs.append($0) }
    bridge.notifyReview = { reviewNotified.append($0) }
    bridge.isForegroundActive = { false }
    bridge.start()

    // Snapshot sync carries only WidgetSnapshot data (never tokens).
    let snap = WidgetSnapshot(scope: scope, generatedAt: Date(), assistants: [
      .init(id: "kitchen", name: "Kitchen", activity: "waiting", lastMessage: nil, lastMessageAt: nil, color: nil, pinned: true, approvalId: "ap-1"),
      .init(id: "ranch", name: "Ranch", activity: "working", lastMessage: nil, lastMessageAt: nil, color: nil, pinned: false, runId: "run-42"),
    ])
    bridge.sync(snap)
    XCTAssertEqual(transport.contexts.last?[WatchPayload.signedOutKey] as? Bool, false)
    let encodedSnap = try XCTUnwrap(transport.contexts.last?[WatchPayload.snapshotKey] as? Data)
    XCTAssertEqual(try JSONDecoder().decode(WidgetSnapshot.self, from: encodedSnap), snap)

    // Action for wrong account scope is rejected and clears Watch state.
    let wrongAction = WatchAction(scope: "other-account", kind: .stop(botId: "ranch", name: "Ranch", runId: "run-42"))
    let rejected = await bridge.handle(rawMessage: [WatchPayload.actionKey: try JSONEncoder().encode(wrongAction)])
    XCTAssertEqual(rejected["ok"] as? Bool, false)
    XCTAssertEqual(transport.contexts.last?[WatchPayload.signedOutKey] as? Bool, true)
    XCTAssertTrue(performedActions.isEmpty)

    // Stop without a runId is refused so Watch can never abort a newer run.
    let emptyRunStop = WatchAction(scope: scope, kind: .stop(botId: "ranch", name: "Ranch", runId: ""))
    let emptyRunReply = await bridge.handle(rawMessage: [WatchPayload.actionKey: try JSONEncoder().encode(emptyRunStop)])
    XCTAssertEqual(emptyRunReply["ok"] as? Bool, false)
    XCTAssertTrue(performedActions.isEmpty)

    // Watch decline sends the confirmation decline decision when approvalId is present.
    var declinedConfirmations: [(String, String, String, String)] = []
    var nextDeclineResult = ActivityActionResult(ok: true, message: "Declined for Kitchen.")
    bridge.declineHandler = { botId, name, confirmationId, scope in
      declinedConfirmations.append((botId, name, confirmationId, scope))
      return nextDeclineResult
    }
    let declineAction = WatchAction(scope: scope, kind: .decline(botId: "kitchen", name: "Kitchen", approvalId: "ap-1"))
    let declined = await bridge.handle(rawMessage: [WatchPayload.actionKey: try JSONEncoder().encode(declineAction)])
    XCTAssertEqual(declined["ok"] as? Bool, true)
    XCTAssertEqual(declined["message"] as? String, "Declined for Kitchen.")
    XCTAssertEqual(declinedConfirmations.count, 1)
    XCTAssertEqual(declinedConfirmations.first?.0, "kitchen")
    XCTAssertEqual(declinedConfirmations.first?.2, "ap-1")
    XCTAssertTrue(openedURLs.isEmpty)

    // Failed Watch decline while backgrounded posts a local review notification instead of silently failing.
    nextDeclineResult = ActivityActionResult(ok: false, message: "Already resolved.")
    let failedDecline = WatchAction(scope: scope, kind: .decline(botId: "kitchen", name: "Kitchen", approvalId: "ap-2"))
    let failedDeclineReply = await bridge.handle(rawMessage: [WatchPayload.actionKey: try JSONEncoder().encode(failedDecline)])
    XCTAssertEqual(failedDeclineReply["ok"] as? Bool, false)
    XCTAssertEqual(failedDeclineReply["error"] as? String, "Already resolved.")
    XCTAssertEqual(openedURLs, [DeepLink.bot("kitchen")])
    XCTAssertEqual(reviewNotified, ["kitchen"])
    openedURLs.removeAll()
    reviewNotified.removeAll()

    // Empty approvalId falls back to opening chat + local notification when backgrounded.
    let emptyDecline = WatchAction(scope: scope, kind: .decline(botId: "kitchen", name: "Kitchen", approvalId: ""))
    let emptyDeclineReply = await bridge.handle(rawMessage: [WatchPayload.actionKey: try JSONEncoder().encode(emptyDecline)])
    XCTAssertEqual(emptyDeclineReply["ok"] as? Bool, false)
    XCTAssertEqual(openedURLs, [DeepLink.bot("kitchen")])
    XCTAssertEqual(reviewNotified, ["kitchen"])
    openedURLs.removeAll()
    reviewNotified.removeAll()

    // Stop forwards runId and reports success.
    nextActionResult = ActivityActionResult(ok: true, message: "Stop requested for Ranch.")
    let stopAction = WatchAction(scope: scope, kind: .stop(botId: "ranch", name: "Ranch", runId: "run-42"))
    let stopped = await bridge.handle(rawMessage: [WatchPayload.actionKey: try JSONEncoder().encode(stopAction)])
    XCTAssertEqual(stopped["ok"] as? Bool, true)
    XCTAssertEqual(performedActions.last, ActivityAction(kind: .stop, botId: "ranch", scope: scope, name: "Ranch", runId: "run-42"))

    // Background Review does not claim iPhone opened on screen; it posts a local notification instead.
    let reviewAction = WatchAction(scope: scope, kind: .review(botId: "kitchen"))
    let reviewed = await bridge.handle(rawMessage: [WatchPayload.actionKey: try JSONEncoder().encode(reviewAction)])
    XCTAssertEqual(reviewed["ok"] as? Bool, true)
    XCTAssertEqual(reviewed["message"] as? String, "Open WildBots on iPhone to review.")
    XCTAssertEqual(openedURLs, [DeepLink.bot("kitchen")])
    XCTAssertEqual(reviewNotified, ["kitchen"])

    // Wrist dictation queues a draft once; a retried transferUserInfo with the SAME WatchAction.id deduplicates!
    store.selectedBotId = "kitchen"
    store.draft = Draft(text: "Milk", attachments: [], dirty: true)
    store.draftReady = true
    let dictate = WatchAction(scope: scope, kind: .queueDraft(botId: "kitchen", text: "Pick up eggs too"))
    let encodedDictate = try JSONEncoder().encode(dictate)
    let firstQueue = await bridge.handle(rawMessage: [WatchPayload.actionKey: encodedDictate])
    let retryQueue = await bridge.handle(rawMessage: [WatchPayload.actionKey: encodedDictate])
    XCTAssertEqual(firstQueue["ok"] as? Bool, true)
    XCTAssertEqual(retryQueue["ok"] as? Bool, true)
    await store.deliverAdditions()
    XCTAssertEqual(store.draft.text, "Milk\n\nPick up eggs too", "Duplicate WatchAction.id must not append twice")
    XCTAssertFalse(store.sending)

    // Empty draft and unknown bot are rejected.
    let emptyDictate = WatchAction(scope: scope, kind: .queueDraft(botId: "kitchen", text: "   "))
    let emptyReply = await bridge.handle(rawMessage: [WatchPayload.actionKey: try JSONEncoder().encode(emptyDictate)])
    XCTAssertEqual(emptyReply["ok"] as? Bool, false)
    let unknownBot = WatchAction(scope: scope, kind: .queueDraft(botId: "ghost", text: "Hi"))
    let unknownReply = await bridge.handle(rawMessage: [WatchPayload.actionKey: try JSONEncoder().encode(unknownBot)])
    XCTAssertEqual(unknownReply["ok"] as? Bool, false)

    // Late refresh reply after sign-out is rejected and never repopulates Watch.
    var refreshContinuation: CheckedContinuation<WidgetSnapshot?, Never>?
    bridge.refreshHandler = {
      await withCheckedContinuation { refreshContinuation = $0 }
    }
    let refreshAction = WatchAction(scope: scope, kind: .refresh)
    let encodedRefresh = try JSONEncoder().encode(refreshAction)
    let refreshTask = Task { () -> (Bool, Bool) in
      let reply = await bridge.handle(rawMessage: [WatchPayload.actionKey: encodedRefresh])
      return (reply["ok"] as? Bool ?? false, reply[WatchPayload.snapshotKey] != nil)
    }
    try await until { refreshContinuation != nil }
    bridge.sync(nil)
    XCTAssertEqual(transport.contexts.last?[WatchPayload.signedOutKey] as? Bool, true)
    refreshContinuation?.resume(returning: snap)
    let (refreshOK, refreshHasSnap) = await refreshTask.value
    XCTAssertFalse(refreshOK)
    XCTAssertFalse(refreshHasSnap)
    XCTAssertEqual(transport.contexts.last?[WatchPayload.signedOutKey] as? Bool, true)
    store.suspend()
  }

  func testStopActionForwardsRunIdToServer() async throws {
    let server = FakeServer { _ in .init(body: #"{"ok":true}"#) }
    let store = AppStore()
    store.widgetSnapshotURL = nil
    store.api = server.api(token: "tok")
    store.bootstrap = try sampleBootstrap()
    let scope = try XCTUnwrap(store.scope)
    let controller = NotificationController()
    controller.store = store
    let result = await controller.performAction(ActivityAction(kind: .stop, botId: "ranch", scope: scope, name: "Ranch", runId: "run-99"))
    XCTAssertTrue(result.ok)
    let decoded = try server.lastJSON()
    XCTAssertEqual(decoded["runId"] as? String, "run-99")
    XCTAssertNotNil(decoded["account"] as? String)
    store.suspend()
  }

  func testWatchBridgeDeclineCallsConfirmationsEndpointWithDeclinedDecision() async throws {
    let server = FakeServer { _ in .init(body: #"{"confirmation":{"id":"ap-1","botId":"kitchen","title":"Pay","summary":"$10","status":"declined"}}"#) }
    let store = AppStore()
    store.widgetSnapshotURL = nil
    store.api = server.api(token: "tok")
    store.bootstrap = try sampleBootstrap()
    let scope = try XCTUnwrap(store.scope)
    let bridge = WatchBridge(transport: FakeWatchTransport(), defaults: isolatedDefaults())
    bridge.store = store
    let action = WatchAction(scope: scope, kind: .decline(botId: "kitchen", name: "Kitchen", approvalId: "ap-1"))
    let reply = await bridge.handle(rawMessage: [WatchPayload.actionKey: try JSONEncoder().encode(action)])
    XCTAssertEqual(reply["ok"] as? Bool, true)
    XCTAssertEqual(server.lastRequest?.httpMethod, "POST")
    XCTAssertEqual(server.lastRequest?.url?.path, "/api/bots/kitchen/confirmations/ap-1")
    XCTAssertEqual(try server.lastJSON() as? [String: String], ["decision": "declined"])
    store.suspend()
  }

  func testWatchDictationPersistsWithoutStoreAcrossDelayAndBeforeBootstrap() async throws {
    let baseURL = URL(string: "https://watch-dictate-\(UUID().uuidString.lowercased()).invalid")!
    let scope = AppStore.scope(server: baseURL, userId: "one")
    let additionsKey = "native.\(scope).draftAdditions"
    let draftKey = "native.\(scope).draft.kitchen"
    addTeardownBlock {
      UserDefaults.standard.removeObject(forKey: additionsKey)
      UserDefaults.standard.removeObject(forKey: draftKey)
    }

    // 1. Two dictated drafts with store == nil persist in order and survive into a fresh store.
    let bridge = WatchBridge(transport: FakeWatchTransport(), defaults: isolatedDefaults())
    bridge.savedScope = { scope }
    let first = WatchAction(scope: scope, kind: .queueDraft(botId: "kitchen", text: "First note"))
    let second = WatchAction(scope: scope, kind: .queueDraft(botId: "kitchen", text: "Second note"))
    let firstReply = await bridge.handle(rawMessage: [WatchPayload.actionKey: try JSONEncoder().encode(first)])
    let secondReply = await bridge.handle(rawMessage: [WatchPayload.actionKey: try JSONEncoder().encode(second)])
    XCTAssertEqual(firstReply["ok"] as? Bool, true)
    XCTAssertEqual(secondReply["ok"] as? Bool, true)

    let freshStore = AppStore()
    freshStore.widgetSnapshotURL = nil
    let api = APIClient(baseURL: baseURL)
    api.token = "tok"
    freshStore.api = api
    freshStore.bootstrap = try sampleBootstrap()
    freshStore.selectedBotId = "kitchen"
    freshStore.draft = Draft(text: "", attachments: [], dirty: false)
    freshStore.draftReady = true
    await freshStore.deliverAdditions()
    XCTAssertEqual(freshStore.draft.text, "First note\n\nSecond note")
    XCTAssertFalse(freshStore.sending)
    freshStore.suspend()

    // 2. A Watch draft dictated ten minutes earlier does not lapse like an Ask.
    UserDefaults.standard.removeObject(forKey: additionsKey)
    UserDefaults.standard.removeObject(forKey: draftKey)
    let delayedBridge = WatchBridge(transport: FakeWatchTransport(), defaults: isolatedDefaults())
    delayedBridge.savedScope = { scope }
    let tenMinutesAgo = Date().addingTimeInterval(-10 * 60)
    let delayed = WatchAction(scope: scope, kind: .queueDraft(botId: "kitchen", text: "Late note"))
    let delayedReply = await delayedBridge.handle(
      rawMessage: [WatchPayload.actionKey: try JSONEncoder().encode(delayed)],
      now: tenMinutesAgo
    )
    XCTAssertEqual(delayedReply["ok"] as? Bool, true)

    let laterStore = AppStore()
    laterStore.widgetSnapshotURL = nil
    laterStore.api = api
    laterStore.bootstrap = try sampleBootstrap()
    laterStore.selectedBotId = "kitchen"
    laterStore.draft = Draft(text: "", attachments: [], dirty: false)
    laterStore.draftReady = true
    await laterStore.deliverAdditions()
    XCTAssertEqual(laterStore.draft.text, "Late note")
    XCTAssertFalse(laterStore.sending)
    laterStore.suspend()

    // 3. A mounted store whose bootstrap has not loaded yet keeps the draft instead of rejecting it.
    UserDefaults.standard.removeObject(forKey: additionsKey)
    UserDefaults.standard.removeObject(forKey: draftKey)
    let unbootedStore = AppStore()
    unbootedStore.widgetSnapshotURL = nil
    unbootedStore.api = api
    let unbootedBridge = WatchBridge(transport: FakeWatchTransport(), defaults: isolatedDefaults())
    unbootedBridge.store = unbootedStore
    unbootedBridge.savedScope = { scope }
    let early = WatchAction(scope: scope, kind: .queueDraft(botId: "kitchen", text: "Before roster"))
    let earlyReply = await unbootedBridge.handle(rawMessage: [WatchPayload.actionKey: try JSONEncoder().encode(early)])
    XCTAssertEqual(earlyReply["ok"] as? Bool, true)
    unbootedStore.bootstrap = try sampleBootstrap()
    unbootedStore.selectedBotId = "kitchen"
    unbootedStore.draft = Draft(text: "", attachments: [], dirty: false)
    unbootedStore.draftReady = true
    await unbootedStore.deliverAdditions()
    XCTAssertEqual(unbootedStore.draft.text, "Before roster")
    XCTAssertFalse(unbootedStore.sending)
    unbootedStore.suspend()
  }

  func testWatchBridgePreservesContextBeforeUnlockDuringSignInAndResyncsMismatchedScope() async throws {
    // 1. Unreadable sign-in (before first unlock) must not queue a signed-out clear.
    let lockedDefaults = isolatedDefaults()
    let lockedTransport = SystemWatchTransport(
      defaults: lockedDefaults,
      savedScope: { nil },
      signInUnreadable: { true }
    )
    let lockedBridge = WatchBridge(transport: lockedTransport, defaults: lockedDefaults)
    lockedBridge.savedScope = { nil }
    let lockedAction = WatchAction(scope: "any-scope", kind: .refresh)
    let lockedReply = await lockedBridge.handle(rawMessage: [WatchPayload.actionKey: try JSONEncoder().encode(lockedAction)])
    XCTAssertEqual(lockedReply["ok"] as? Bool, false)
    XCTAssertEqual(lockedReply["error"] as? String, "Unlock your iPhone and try again.")
    XCTAssertNil(lockedTransport.authoritativeContextToFlush(), "Unreadable sign-in must leave Watch context alone")

    // 2. While signingIn is true, Watch must not be cleared.
    let signingInTransport = FakeWatchTransport()
    let signingInStore = AppStore()
    signingInStore.widgetSnapshotURL = nil
    signingInStore.signingIn = true
    let signingInBridge = WatchBridge(transport: signingInTransport, defaults: isolatedDefaults())
    signingInBridge.store = signingInStore
    signingInBridge.savedScope = { nil }
    let signingInReply = await signingInBridge.handle(rawMessage: [WatchPayload.actionKey: try JSONEncoder().encode(lockedAction)])
    XCTAssertEqual(signingInReply["ok"] as? Bool, false)
    XCTAssertEqual(signingInReply["error"] as? String, "Finish signing in on iPhone.")
    XCTAssertTrue(signingInTransport.contexts.isEmpty, "Sign-in in progress must not send a context")
    signingInStore.suspend()

    // 3. Stale scope with a live sign-in syncs the current account's saved snapshot instead of wiping Watch.
    let dir = temporaryDirectory()
    let snapURL = dir.appendingPathComponent("widget-snapshot.json")
    let staleTransport = FakeWatchTransport()
    let store = AppStore()
    store.widgetSnapshotURL = snapURL
    let api = APIClient(baseURL: URL(string: "https://watch-stale.invalid")!)
    api.token = "tok"
    store.api = api
    store.bootstrap = try sampleBootstrap()
    let activeScope = try XCTUnwrap(store.scope)
    let currentSnap = WidgetSnapshot(scope: activeScope, generatedAt: Date(), assistants: [
      .init(id: "kitchen", name: "Kitchen", activity: "waiting", lastMessage: "Ready", lastMessageAt: nil, color: nil, pinned: true),
    ])
    XCTAssertTrue(WidgetSnapshotStore.write(currentSnap, to: snapURL))
    let staleBridge = WatchBridge(transport: staleTransport, defaults: isolatedDefaults())
    staleBridge.store = store
    staleBridge.sync(currentSnap)
    let sentBefore = staleTransport.contexts.count
    let staleAction = WatchAction(scope: "old-account", kind: .stop(botId: "ranch", name: "Ranch", runId: "run-1"))
    let staleReply = await staleBridge.handle(rawMessage: [WatchPayload.actionKey: try JSONEncoder().encode(staleAction)])
    XCTAssertEqual(staleReply["ok"] as? Bool, false)
    XCTAssertEqual(staleTransport.contexts.count, sentBefore + 1)
    XCTAssertEqual(staleTransport.contexts.last?[WatchPayload.signedOutKey] as? Bool, false)
    let pushedData = try XCTUnwrap(staleTransport.contexts.last?[WatchPayload.snapshotKey] as? Data)
    XCTAssertEqual(try JSONDecoder().decode(WidgetSnapshot.self, from: pushedData), currentSnap)
    store.suspend()
  }

  func testWatchContextFreshnessAndBackgroundDeliveryCoordination() async throws {
    let t1 = Date(timeIntervalSince1970: 1_800_000_001)
    let t2 = Date(timeIntervalSince1970: 1_800_000_002)
    let newer = WidgetSnapshot(scope: "scope-a", generatedAt: t2, assistants: [
      .init(id: "kitchen", name: "Kitchen", activity: "idle", lastMessage: "Done", lastMessageAt: t2, color: nil, pinned: true),
    ])
    let olderSameScope = WidgetSnapshot(scope: "scope-a", generatedAt: t1, assistants: [
      .init(id: "kitchen", name: "Kitchen", activity: "waiting", lastMessage: "Old", lastMessageAt: t1, color: nil, pinned: true),
    ])
    let olderOtherScope = WidgetSnapshot(scope: "scope-b", generatedAt: t1, assistants: [
      .init(id: "ranch", name: "Ranch", activity: "idle", lastMessage: nil, lastMessageAt: nil, color: nil, pinned: false),
    ])

    // Empty context is ignored.
    XCTAssertEqual(WatchPayload.resolveContext(current: newer, signedOut: false, snapshotData: nil), .ignore)
    // Older snapshot for the same scope is ignored so a stale context never overwrites a newer refresh.
    let olderSameData = try JSONEncoder().encode(olderSameScope)
    XCTAssertEqual(WatchPayload.resolveContext(current: newer, signedOut: false, snapshotData: olderSameData), .ignore)
    // Different scope always replaces even with an earlier timestamp.
    let olderOtherData = try JSONEncoder().encode(olderOtherScope)
    XCTAssertEqual(WatchPayload.resolveContext(current: newer, signedOut: false, snapshotData: olderOtherData), .replace(olderOtherScope))
    // Sign-out always clears.
    XCTAssertEqual(WatchPayload.resolveContext(current: newer, signedOut: true, snapshotData: olderSameData), .clear)

    // Background delivery activates the session immediately and waits until activation + pending content settle.
    let coordinator = WatchBackgroundDeliveryCoordinator()
    var activations = 0
    var activated = false
    var hasContentPending = true
    let deliveryTask = Task {
      await coordinator.waitUntilSettled(
        isSupported: true,
        activate: { activations += 1 },
        isReady: { activated && !hasContentPending }
      )
    }
    try await until { activations == 1 }
    var settled = false
    let observeTask = Task {
      await deliveryTask.value
      settled = true
    }
    // Activation completes while content is still pending -> must stay open.
    activated = true
    coordinator.noteStateChanged(isReady: activated && !hasContentPending)
    await Task.yield()
    XCTAssertFalse(settled, "Background task must stay open while WatchConnectivity content is pending")
    // Pending content finishes -> background task completes cleanly.
    hasContentPending = false
    coordinator.noteStateChanged(isReady: activated && !hasContentPending)
    await observeTask.value
    XCTAssertTrue(settled)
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

  // MARK: 3. VisionKit Document Scanner PDF builder

  func testScannedDocumentPDFBuildsValidMultiPagePDFAndEnforcesBounds() throws {
    XCTAssertThrowsError(try ScannedDocumentPDF.build(images: [])) { error in
      XCTAssertEqual(error as? ScannedDocumentPDF.BuildError, .empty)
    }

    func solidImage(_ color: UIColor) -> UIImage {
      UIGraphicsImageRenderer(size: CGSize(width: 200, height: 260)).image { ctx in
        color.setFill()
        ctx.fill(CGRect(x: 0, y: 0, width: 200, height: 260))
      }
    }
    let pdfData = try ScannedDocumentPDF.build(images: [solidImage(.white), solidImage(.systemTeal)])
    let document = try XCTUnwrap(PDFDocument(data: pdfData))
    XCTAssertEqual(document.pageCount, 2)

    // Rejects scans that exceed max page count or byte limit.
    XCTAssertThrowsError(try ScannedDocumentPDF.build(pageCount: ScannedDocumentPDF.maxPages + 1) { _ in solidImage(.white) }) { error in
      XCTAssertEqual(error as? ScannedDocumentPDF.BuildError, .tooLarge)
    }
    XCTAssertThrowsError(try ScannedDocumentPDF.build(images: [solidImage(.white)], maxBytes: 10)) { error in
      XCTAssertEqual(error as? ScannedDocumentPDF.BuildError, .tooLarge)
    }

    let filename = ScannedDocumentPDF.filename(at: Date(timeIntervalSince1970: 1_800_000_000))
    XCTAssertTrue(filename.hasPrefix("Scan "))
    XCTAssertTrue(filename.hasSuffix(".pdf"))
  }

  // MARK: 4. Scoped Automation App Intents (TryOnceIntent & SendAssistantMessageIntent)

  func testTryOnceIntentUsesScopedEntityIdAndRejectsCrossAccountOrUnscopedParameters() async throws {
    let dir = temporaryDirectory()
    let routinesURL = dir.appendingPathComponent("routines.json")
    RoutineEntityQuery.snapshotURL = routinesURL
    addTeardownBlock { RoutineEntityQuery.snapshotURL = RoutineSnapshotStore.defaultURL }

    let routineSnap = RoutineSnapshot(scope: "scope-1", updatedAt: Date(), routines: [
      .init(id: "r-morning", botId: "kitchen", botName: "Kitchen", name: "Morning brief", enabled: true),
    ])
    RoutineSnapshotStore.write(routineSnap, to: routinesURL)
    let queried = try await RoutineEntityQuery().suggestedEntities()
    XCTAssertEqual(queried.map(\.id), ["scope-1|r-morning"])

    let server = FakeServer { _ in
      .init(body: #"{"requestId":"req-1","routineId":"r-morning","botId":"kitchen","status":"accepted","message":"Started","startedAt":"2026-11-27T08:00:00Z"}"#)
    }
    let client = server.api(token: "tok")

    // Rejects unscoped legacy bare ID, cross-account persisted ID, and missing routine.
    for badId in ["r-morning", "scope-2|r-morning"] {
      do {
        _ = try await TryOnceIntent.execute(scopedRoutineId: badId, routineName: "Morning brief", snapshot: routineSnap, signedInScope: "scope-1", client: client)
        XCTFail("Expected signedOut for \(badId)")
      } catch let error as AssistantIntentError {
        XCTAssertEqual(String(describing: error), String(describing: AssistantIntentError.signedOut))
      }
    }
    do {
      _ = try await TryOnceIntent.execute(scopedRoutineId: "scope-1|missing", routineName: "Missing", snapshot: routineSnap, signedInScope: "scope-1", client: client)
      XCTFail("Expected missing")
    } catch let error as AssistantIntentError {
      XCTAssertEqual(String(describing: error), String(describing: AssistantIntentError.missing))
    }
    XCTAssertNil(server.lastRequest)

    // Valid scoped run posts to /api/routines/r-morning/run with a requestId.
    let dialog = try await TryOnceIntent.execute(scopedRoutineId: "scope-1|r-morning", routineName: "Morning brief", snapshot: routineSnap, signedInScope: "scope-1", client: client)
    XCTAssertEqual(dialog, "Started Morning brief.")
    XCTAssertEqual(server.lastRequest?.url?.path, "/api/routines/r-morning/run")

    // Sign-out clears RoutineSnapshotStore.
    RoutineSnapshotStore.write(nil, to: routinesURL)
    let afterSignOut = try await RoutineEntityQuery().suggestedEntities()
    XCTAssertEqual(afterSignOut, [])
  }

  func testSendAssistantMessageIntentEnforcesOptInScopeLengthAndPersistentRateLimit() async throws {
    let defaults = isolatedDefaults()
    let snap = WidgetSnapshot(scope: "scope-1", generatedAt: Date(), assistants: [
      .init(id: "kitchen", name: "Kitchen", activity: "idle", lastMessage: nil, lastMessageAt: nil, color: nil, pinned: true),
    ])
    let server = FakeServer { _ in
      .init(body: #"{"requestId":"r1","status":"accepted","turn":"started"}"#)
    }
    let client = server.api(token: "tok")
    let scopedKitchen = ScopedAssistantEntity.scopedId(scope: "scope-1", botId: "kitchen")

    // Disabled by default.
    do {
      _ = try await SendAssistantMessageIntent.execute(
        scopedAssistantId: scopedKitchen, assistantName: "Kitchen", message: "Start coffee",
        snapshot: snap, signedInScope: "scope-1", client: client, defaults: defaults
      )
      XCTFail("Expected sendDisabled by default")
    } catch let error as AssistantIntentError {
      XCTAssertEqual(String(describing: error), String(describing: AssistantIntentError.sendDisabled))
    }
    XCTAssertNil(server.lastRequest)

    // Enable opt-in for scope-1.
    ShortcutSendPolicy.setEnabled(true, for: "scope-1", defaults: defaults)

    // Cross-account persisted entity (account A saved "scope-A|kitchen") and unscoped "kitchen" are rejected!
    for badId in ["kitchen", "scope-A|kitchen"] {
      do {
        _ = try await SendAssistantMessageIntent.execute(
          scopedAssistantId: badId, assistantName: "Kitchen", message: "Hijack",
          snapshot: snap, signedInScope: "scope-1", client: client, defaults: defaults
        )
        XCTFail("Expected signedOut for \(badId)")
      } catch let error as AssistantIntentError {
        XCTAssertEqual(String(describing: error), String(describing: AssistantIntentError.signedOut))
      }
    }

    // Missing client fails BEFORE consuming a cooldown slot.
    let t0 = Date(timeIntervalSince1970: 1_800_000_000)
    do {
      _ = try await SendAssistantMessageIntent.execute(
        scopedAssistantId: scopedKitchen, assistantName: "Kitchen", message: "No client",
        snapshot: snap, signedInScope: "scope-1", client: nil, defaults: defaults, now: t0
      )
      XCTFail("Expected signedOut when client is nil")
    } catch let error as AssistantIntentError {
      XCTAssertEqual(String(describing: error), String(describing: AssistantIntentError.signedOut))
    }

    // Rejects overly long messages (> 4,000 chars).
    let longText = String(repeating: "a", count: ShortcutSendPolicy.maxMessageLength + 1)
    do {
      _ = try await SendAssistantMessageIntent.execute(
        scopedAssistantId: scopedKitchen, assistantName: "Kitchen", message: longText,
        snapshot: snap, signedInScope: "scope-1", client: client, defaults: defaults, now: t0
      )
      XCTFail("Expected sendTooLong")
    } catch let error as AssistantIntentError {
      XCTAssertEqual(String(describing: error), String(describing: AssistantIntentError.sendTooLong))
    }

    // Valid send succeeds at t0 (proving nil-client attempt did not consume the slot).
    let ok = try await SendAssistantMessageIntent.execute(
      scopedAssistantId: scopedKitchen, assistantName: "Kitchen", message: "Check grocery list",
      snapshot: snap, signedInScope: "scope-1", client: client, defaults: defaults, now: t0
    )
    XCTAssertEqual(ok, "Sent to Kitchen.")
    XCTAssertEqual(server.lastRequest?.url?.path, "/api/bots/kitchen/messages")

    // Immediate second send hits persisted cooldown in UserDefaults (survives process restart).
    XCTAssertGreaterThan(defaults.double(forKey: ShortcutSendPolicy.cooldownKey(scope: "scope-1", botId: "kitchen")), 0)
    do {
      _ = try await SendAssistantMessageIntent.execute(
        scopedAssistantId: scopedKitchen, assistantName: "Kitchen", message: "Again",
        snapshot: snap, signedInScope: "scope-1", client: client, defaults: defaults, now: t0.addingTimeInterval(2)
      )
      XCTFail("Expected rateLimited")
    } catch let error as AssistantIntentError {
      XCTAssertEqual(String(describing: error), String(describing: AssistantIntentError.rateLimited))
    }

    // After cooldown passes, send works again.
    let okAfter = try await SendAssistantMessageIntent.execute(
      scopedAssistantId: scopedKitchen, assistantName: "Kitchen", message: "After cooldown",
      snapshot: snap, signedInScope: "scope-1", client: client, defaults: defaults, now: t0.addingTimeInterval(6)
    )
    XCTAssertEqual(okAfter, "Sent to Kitchen.")
  }

  // MARK: 5. Deeper Spotlight Indexing (including failed-delete retry bookkeeping)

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

  // MARK: 6. Home Screen Quick Actions

  func testQuickActionsPreferMainThenPinnedAndMapToDeepLinks() throws {
    let signedOut = QuickActions.items(for: nil)
    XCTAssertEqual(signedOut.map(\.type), [QuickActions.todayType, QuickActions.searchType])

    let pinnedOnly = try sampleBootstrap(pinned: ["kitchen"], main: nil)
    let pinnedItems = QuickActions.items(for: pinnedOnly)
    XCTAssertEqual(pinnedItems.count, 3)
    XCTAssertEqual(pinnedItems[2].localizedTitle, "Talk to Kitchen")
    XCTAssertEqual(QuickActions.url(for: pinnedItems[0]), DeepLink.today)
    XCTAssertEqual(QuickActions.url(for: pinnedItems[1]), DeepLink.search)
    XCTAssertEqual(QuickActions.url(for: pinnedItems[2]), DeepLink.bot("kitchen", listen: true))

    let withMain = try sampleBootstrap(pinned: ["kitchen"], main: "ranch")
    let mainItems = QuickActions.items(for: withMain)
    XCTAssertEqual(mainItems[2].localizedTitle, "Talk to Ranch")
    XCTAssertEqual(QuickActions.url(for: mainItems[2]), DeepLink.bot("ranch", listen: true))

    let unknown = UIApplicationShortcutItem(type: "dev.agentinterface.ios.quick.unknown", localizedTitle: "Other")
    XCTAssertNil(QuickActions.url(for: unknown))
  }

  // MARK: 7. On-Device FoundationModels Helpers (word-preserving dictation cleanup)

  func testOnDeviceIntelligenceHelpersPolishSuggestSummarizeAndPreserveWords() async {
    // Pure punctuation/capitalization cleanup succeeds.
    let polished = await OnDeviceIntelligence.polishTranscript("check the north gate tomorrow") { _, _ in
      "Check the north gate tomorrow."
    }
    XCTAssertEqual(polished, "Check the north gate tomorrow.")

    // Dropping a negation or altering any word falls back to the exact raw transcript!
    let droppedNegation = await OnDeviceIntelligence.polishTranscript("do not delete the invoice") { _, _ in
      "Delete the invoice."
    }
    XCTAssertEqual(droppedNegation, "do not delete the invoice")

    let runaway = await OnDeviceIntelligence.polishTranscript("hi") { _, _ in
      String(repeating: "very long hallucination ", count: 20)
    }
    XCTAssertEqual(runaway, "hi")

    let unavailable = await OnDeviceIntelligence.polishTranscript("raw words") { _, _ in nil }
    XCTAssertEqual(unavailable, "raw words")

    // Reference title strips quotes and respects 80-char limit; skips short text.
    let shortRef = await OnDeviceIntelligence.suggestReferenceTitle(for: "Too short") { _, _ in "Should not run" }
    XCTAssertNil(shortRef)

    let refTitle = await OnDeviceIntelligence.suggestReferenceTitle(for: "Here is a detailed comparison of ranch solar inverter battery backups for winter.") { _, _ in
      "\"Winter Solar Inverter Comparison\""
    }
    XCTAssertEqual(refTitle, "Winter Solar Inverter Comparison")

    // Group title requires 2+ members.
    let singleMember = await OnDeviceIntelligence.suggestGroupTitle(members: ["Kitchen"]) { _, _ in "Solo" }
    XCTAssertNil(singleMember)
    let groupTitle = await OnDeviceIntelligence.suggestGroupTitle(members: ["Kitchen", "Ranch"]) { _, _ in "Household Ops" }
    XCTAssertEqual(groupTitle, "Household Ops")

    // Share snippet summarization requires >=240 chars and rejects expansions.
    let longShare = String(repeating: "This is a long article paragraph about pasture irrigation schedules. ", count: 6)
    let summary = await OnDeviceIntelligence.summarizeSharedSnippet(longShare) { _, _ in
      "Summary of pasture irrigation schedules."
    }
    XCTAssertEqual(summary, "Summary of pasture irrigation schedules.")

    let expanded = await OnDeviceIntelligence.summarizeSharedSnippet(longShare) { _, _ in
      longShare + " extra"
    }
    XCTAssertNil(expanded)
  }

  // MARK: 8. Opt-In AlarmKit Escalation (suspended schedule race & durable relaunch cleanup)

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

  // MARK: 9. Secondary iPad Window (bounded turns=20 & idempotent retry)

  func testSecondaryChatFollowsQuestionsSecurePromptsAndDecisionsUntilResolved() async throws {
    let responses = OSAllocatedUnfairLock(initialState: [
      #""attention":[{"id":"q","kind":"clarify","title":"When?","detail":"Pick a time"}]"#,
      #""attention":[{"id":"s","kind":"secure","title":"Sign in","detail":"Use the vault"}]"#,
      #""confirmations":[{"id":"c","botId":"kitchen","status":"pending","title":"Send?","summary":"Email"}]"#,
      #""attention":[],"confirmations":[]"#
    ])
    let server = FakeServer { _ in
      let payload = responses.withLock { $0.removeFirst() }
      return .init(body: #"{"botId":"kitchen","messages":[],"activity":{"state":"idle"},"files":[],"approvals":[],\#(payload)}"#)
    }
    let store = AppStore()
    store.widgetSnapshotURL = nil
    store.api = server.api(token: "tok")
    store.bootstrap = try sampleBootstrap()
    let model = SecondaryChatModel(botId: "kitchen")
    for expected in ["clarify", "secure"] {
      await model.load(using: store)
      XCTAssertTrue(model.needsReview, model.error ?? "Missing attention")
      XCTAssertEqual(model.conversation?.attention?.first?.kind, expected)
    }
    await model.load(using: store)
    XCTAssertTrue(model.needsReview)
    XCTAssertEqual(model.conversation?.confirmations?.first?.id, "c")
    await model.load(using: store)
    XCTAssertFalse(model.needsReview)
  }

  func testSecondaryChatUsesBoundedTurnsAndReusesRequestIdOnRetry() async throws {
    let failNextPost = OSAllocatedUnfairLock(initialState: true)
    let server = FakeServer { request in
      if request.httpMethod == "POST" {
        let shouldFail = failNextPost.withLock { value -> Bool in
          let current = value
          value = false
          return current
        }
        if shouldFail {
          return .init(status: 503, body: #"{"error":"temporarily unavailable"}"#)
        }
        return .init(body: #"{"requestId":"ok","status":"accepted","turn":"started"}"#)
      }
      return .init(body: #"{"botId":"kitchen","messages":[],"activity":{"state":"idle"},"approvals":[],"attention":[]}"#)
    }
    let store = AppStore()
    store.widgetSnapshotURL = nil
    store.api = server.api(token: "tok")
    store.bootstrap = try sampleBootstrap()
    let model = SecondaryChatModel(botId: "kitchen")

    await model.load(using: store)
    XCTAssertEqual(server.lastRequest?.url?.path, "/api/bots/kitchen/conversation")
    XCTAssertEqual(server.lastRequest?.url?.query, "turns=20&compactTools=1&livePreviews=1")

    // First send fails -> pending is retained with its original requestId.
    model.draft = "Check oven timer"
    await model.send(using: store)
    let firstId = try XCTUnwrap(model.pending?.requestId)
    let firstBody = try server.lastJSON()
    XCTAssertEqual(firstBody["requestId"] as? String, firstId)

    // Retry reuses the exact same requestId and clears pending + draft on admission.
    await model.retryPending(requestId: firstId, using: store)
    let postRequestIds = server.bodies.compactMap { data -> String? in
      (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["requestId"] as? String
    }
    XCTAssertEqual(postRequestIds, [firstId, firstId])
    XCTAssertNil(model.pending)
    XCTAssertEqual(model.draft, "")
    store.suspend()
  }

  func testSecondaryChatPreservesPendingOnUncertain200ReceiptAndReconcilesViaSubmissions() async throws {
    let postCount = OSAllocatedUnfairLock(initialState: 0)
    let server = FakeServer { request in
      if request.httpMethod == "POST" {
        postCount.withLock { $0 += 1 }
        return .init(body: #"{"requestId":"u1","status":"uncertain","message":"Still checking"}"#)
      }
      if request.url?.path.hasPrefix("/api/submissions/") == true {
        return .init(body: #"{"requestId":"u1","status":"accepted","turn":"started"}"#)
      }
      return .init(body: #"{"botId":"kitchen","messages":[],"activity":{"state":"idle"},"approvals":[],"attention":[],"files":[]}"#)
    }
    let store = AppStore()
    store.widgetSnapshotURL = nil
    store.api = server.api(token: "tok")
    store.bootstrap = try sampleBootstrap()
    let model = SecondaryChatModel(botId: "kitchen")

    // Include trailing whitespace to verify reconciliation compares against the original draft.
    model.draft = "Check water pump   "
    await model.send(using: store)
    let pending = try XCTUnwrap(model.pending, "HTTP 200 status=uncertain must keep pending requestId")
    let requestId = pending.requestId

    // Explicit Retry sets reviewedUncertain = true while reusing the exact same requestId.
    await model.retryPending(requestId: requestId, using: store)
    XCTAssertEqual(model.pending?.requestId, requestId)
    XCTAssertEqual(model.pending?.reviewedUncertain, true)
    XCTAssertEqual(postCount.withLock { $0 }, 2)

    // Reconcile via GET /submissions/:requestId clears pending and the untrimmed draft without resending.
    await model.reconcilePending(using: store)
    XCTAssertNil(model.pending)
    XCTAssertEqual(model.draft, "")
    let requestsAfterReconcile = server.bodies.count

    // A stale Retry tap queued before reconciliation cleared `pending` must NEVER fall through to a new send.
    model.draft = "New unsent follow-up"
    await model.retryPending(requestId: requestId, using: store)
    XCTAssertEqual(postCount.withLock { $0 }, 2, "Stale retryPending must not send a new message")
    XCTAssertEqual(server.bodies.count, requestsAfterReconcile)
    XCTAssertEqual(model.draft, "New unsent follow-up")
    store.suspend()
  }

  func testSecondaryChatPollingAndPerWindowConnectionHealth() async throws {
    XCTAssertTrue(SecondaryChatModel.shouldPoll(sceneActive: true, deviceOffline: false, sessionExpired: false))
    XCTAssertFalse(SecondaryChatModel.shouldPoll(sceneActive: false, deviceOffline: false, sessionExpired: false))
    XCTAssertFalse(SecondaryChatModel.shouldPoll(sceneActive: true, deviceOffline: true, sessionExpired: false))
    XCTAssertFalse(SecondaryChatModel.shouldPoll(sceneActive: true, deviceOffline: false, sessionExpired: true))

    let activeKey = SecondaryChatModel.pollKey(scope: "s1", botId: "kitchen", sceneActive: true, deviceOffline: false, sessionExpired: false)
    XCTAssertNotEqual(activeKey, SecondaryChatModel.pollKey(scope: "s1", botId: "kitchen", sceneActive: true, deviceOffline: true, sessionExpired: false))
    XCTAssertNotEqual(activeKey, SecondaryChatModel.pollKey(scope: "s1", botId: "kitchen", sceneActive: true, deviceOffline: false, sessionExpired: true))
    XCTAssertNotEqual(activeKey, SecondaryChatModel.pollKey(scope: "s1", botId: "kitchen", sceneActive: false, deviceOffline: false, sessionExpired: false))

    let failKitchen = OSAllocatedUnfairLock(initialState: false)
    let server = FakeServer { _ in
      if failKitchen.withLock({ $0 }) {
        return .init(status: 503, body: #"{"error":"kitchen unavailable"}"#)
      }
      return .init(body: #"{"botId":"kitchen","messages":[],"activity":{"state":"idle"},"approvals":[],"attention":[],"files":[]}"#)
    }
    let store = AppStore()
    store.widgetSnapshotURL = nil
    store.api = server.api(token: "tok")
    store.bootstrap = try sampleBootstrap()
    store.selectedBotId = "ranch"
    let model = SecondaryChatModel(botId: "kitchen")

    // Main window's selected bot fails, but household is still reachable and kitchen loads cleanly.
    store.readFailedFor = "ranch"
    XCTAssertFalse(store.connected)
    XCTAssertTrue(store.householdReachable)
    await model.load(using: store)
    XCTAssertFalse(model.readFailed)
    XCTAssertTrue(model.connected)

    // Kitchen's own load fails while the main window is healthy -> secondary window reports disconnected.
    store.readFailedFor = nil
    XCTAssertTrue(store.connected)
    failKitchen.withLock { $0 = true }
    await model.load(using: store)
    XCTAssertTrue(model.readFailed)
    XCTAssertFalse(model.connected)

    // Recovery on next successful load restores secondary window health.
    failKitchen.withLock { $0 = false }
    await model.load(using: store)
    XCTAssertFalse(model.readFailed)
    XCTAssertTrue(model.connected)

    // Device offline and session expiry immediately turn per-window health off.
    store.deviceOffline = true
    XCTAssertFalse(model.connected)
    store.deviceOffline = false
    XCTAssertTrue(model.connected)
    store.sessionExpired = true
    XCTAssertFalse(model.connected)
    store.sessionExpired = false
    XCTAssertTrue(model.connected)

    // Reset clears any prior load failure.
    failKitchen.withLock { $0 = true }
    await model.load(using: store)
    XCTAssertTrue(model.readFailed)
    model.reset()
    XCTAssertFalse(model.readFailed)
    XCTAssertTrue(model.connected)
    store.suspend()
  }

  func testSecondaryChatPersistsDraftAndPendingAcrossRebuild() async throws {
    let submissionState = OSAllocatedUnfairLock(initialState: (admitted: false, checks: 0))
    let server = FakeServer { request in
      if request.httpMethod == "POST" {
        return .init(status: 503, body: #"{"error":"unavailable"}"#)
      }
      if request.url?.path.hasPrefix("/api/submissions/") == true {
        let reqId = request.url?.lastPathComponent ?? ""
        let admitted = submissionState.withLock { state -> Bool in
          state.checks += 1
          return state.admitted
        }
        if admitted {
          return .init(body: #"{"requestId":"\#(reqId)","status":"accepted","turn":"started"}"#)
        }
        return .init(body: #"{"requestId":"\#(reqId)","status":"uncertain"}"#)
      }
      return .init(body: #"{"botId":"kitchen","messages":[],"activity":{"state":"idle"},"approvals":[],"attention":[],"files":[]}"#)
    }
    let store = AppStore()
    store.widgetSnapshotURL = nil
    store.api = server.api(token: "tok")
    store.bootstrap = try sampleBootstrap()
    let scope = try XCTUnwrap(store.scope)
    defer {
      store.suspend()
      SecondaryChatModel.clearAll(forScope: scope)
      FakeExchange.remove(host: server.origin.host!)
    }

    let first = SecondaryChatModel(botId: "kitchen")
    first.draftSaveDelay = .milliseconds(20)
    await first.load(using: store)
    first.draft = "Unsent secondary note"
    try await Task.sleep(for: .milliseconds(100))

    // Main window draft key stays untouched; secondary uses its own scoped key.
    XCTAssertNil(UserDefaults.standard.data(forKey: try XCTUnwrap(store.key(.draft, "kitchen"))))
    XCTAssertTrue(store.hasLocalSignOutWork())

    let rebuilt = SecondaryChatModel(botId: "kitchen")
    await rebuilt.load(using: store)
    XCTAssertEqual(rebuilt.draft, "Unsent secondary note")

    // Drop a send response and rebuild: the original pending request ID survives and reconciles.
    await rebuilt.send(using: store)
    let requestId = try XCTUnwrap(rebuilt.pending?.requestId)
    let afterCrash = SecondaryChatModel(botId: "kitchen")
    await afterCrash.load(using: store)
    XCTAssertEqual(afterCrash.pending?.requestId, requestId)

    // Discard checks the server first: when the server already admitted it, no draft text returns.
    submissionState.withLock { $0.admitted = true }
    await afterCrash.discardPending(using: store)
    XCTAssertNil(afterCrash.pending)
    XCTAssertEqual(afterCrash.draft, "")
    XCTAssertNil(UserDefaults.standard.data(forKey: SecondaryChatModel.storageKey(scope: scope, botId: "kitchen")))
    XCTAssertGreaterThanOrEqual(submissionState.withLock { $0.checks }, 1)

    // A send the server never confirmed goes back to the draft box, and stays there after a crash.
    submissionState.withLock { $0.admitted = false }
    afterCrash.draft = "Never arrived"
    await afterCrash.send(using: store)
    XCTAssertNotNil(afterCrash.pending)
    await afterCrash.discardPending(using: store)
    XCTAssertEqual(afterCrash.draft, "Never arrived")
    let afterDiscard = SecondaryChatModel(botId: "kitchen")
    await afterDiscard.load(using: store)
    XCTAssertEqual(afterDiscard.draft, "Never arrived")
    XCTAssertNil(afterDiscard.pending)

    // Another member's sign-in keeps the draft on this device under this member's name, as the main window's is.
    afterCrash.draft = "Another note"
    afterCrash.flushDraftSave()
    let key = SecondaryChatModel.storageKey(scope: scope, botId: "kitchen")
    let kept = try XCTUnwrap(UserDefaults.standard.data(forKey: key))
    store.leaveAccount(nextToken: "tok2")
    XCTAssertEqual(UserDefaults.standard.data(forKey: key), kept)
    // That member's own window for the same assistant opens empty.
    store.bootstrap = try sampleBootstrap(user: "two")
    let theirs = SecondaryChatModel(botId: "kitchen")
    theirs.attach(store)
    XCTAssertEqual(theirs.draft, "")
    XCTAssertNil(theirs.pending)
    // Back on this account, the draft is there until signing out clears it. The window closes after that, and must not
    // write the draft back.
    store.bootstrap = try sampleBootstrap()
    let returned = SecondaryChatModel(botId: "kitchen")
    returned.attach(store)
    XCTAssertEqual(returned.draft, "Another note")
    let signedOut = await store.signOut(localOnly: true)
    XCTAssertTrue(signedOut)
    XCTAssertEqual(afterCrash.draft, "Another note")
    afterCrash.flushDraftSave()
    XCTAssertNil(UserDefaults.standard.data(forKey: SecondaryChatModel.storageKey(scope: scope, botId: "kitchen")))
  }

  func testSecondaryChatStreamsChangesAndAvoidsPollingDuringIdleMinute() async throws {
    let server = NativeMockServer()
    server.addFamilyBot()
    server.serveEventStreams()
    let store = AppStore(host: server.origin.absoluteString, widgetSnapshotURL: nil, hydrateBootSnapshot: false)
    store.api = FakeExchange.client(for: server, token: "synthetic-native-session")
    store.bootstrap = try JSONDecoder().decode(Bootstrap.self, from: server.bootstrapData())
    defer {
      store.suspend()
      FakeExchange.remove(host: server.origin.host!)
    }

    var time = ContinuousClock.now
    let model = SecondaryChatModel(botId: "bot")
    model.now = { time }
    let pauses = HeldPauses()
    model.sleep = { delay in
      try await pauses.pause(delay)
    }

    let loop = Task { await model.runLoop(using: store) { true } }
    defer { loop.cancel() }

    // Wait for initial load and live conversation stream to connect.
    try await until { server.conversationStreams.count == 1 && server.conversationQueries.count == 1 && pauses.waiting == 1 }
    server.sendLive("ping", raw: "10")
    try await until { model.streamingChanges }
    let readsAfterOpen = server.conversationQueries.count

    // Advance across an idle minute while stream stays alive with pings: zero extra conversation reads.
    for _ in 0..<6 {
      time += .seconds(10)
      server.sendLive("ping", raw: "10")
      try await until { model.streamHeardAt == time }
    }
    XCTAssertEqual(server.conversationQueries.count, readsAfterOpen, "Idle minute over a live stream must not poll conversation")
    XCTAssertEqual(model.nextPollInterval, .seconds(120), "Live stream uses 2-minute fallback interval")
    model.pending = PendingSubmission(
      requestId: "r1", botId: "bot", text: "hi", attachments: [], reviewedInterruption: false)
    XCTAssertEqual(model.nextPollInterval, .seconds(5), "An unconfirmed send is checked soon even over a live stream")
    model.pending = nil

    // A stream change notice triggers an immediate refresh; more within its spacing share one read.
    server.notifyChange()
    try await until { server.conversationQueries.count == readsAfterOpen + 1 && pauses.waits.last == .seconds(3) }
    server.notifyChange()
    server.notifyChange()
    time += .seconds(1)
    server.sendLive("ping", raw: "10")
    try await until { model.streamHeardAt == time }
    XCTAssertEqual(server.conversationQueries.count, readsAfterOpen + 1, "Notices inside the spacing wait")
    pauses.release()
    try await until { server.conversationQueries.count == readsAfterOpen + 2 }

    // Without a live stream, idle conversations fall back to 30 seconds rather than 5 seconds.
    server.conversationStreams.last?.endStream()
    try await until { !model.streamingChanges }
    XCTAssertEqual(model.nextPollInterval, .seconds(30))

    // Nothing says what changed while the stream was down, so a reconnect reads once more.
    pauses.release()
    let readsBeforeReconnect = server.conversationQueries.count
    try await until { server.conversationStreams.count == 2 && server.conversationQueries.count > readsBeforeReconnect }

    loop.cancel()
    pauses.release()
    await loop.value
  }

  func testSecondaryFileOpenRelayPreservesIdentityAndForwardsAfterRefill() {
    let relay = SecondaryFileOpenRelay()
    let copy = relay
    XCTAssertEqual(relay, copy)
    XCTAssertNotEqual(relay, SecondaryFileOpenRelay())

    let file = FileRef(id: "f1", name: "notes.pdf", mime: "application/pdf")
    // Empty relay is a safe no-op.
    relay.open(file, "source-0")

    let handedOut = relay.open
    var events: [String] = []
    relay.box.open = { f, source in events.append("first:\(f.id):\(source)") }
    handedOut(file, "source-1")
    relay.box.open = { f, source in events.append("second:\(f.id):\(source)") }
    XCTAssertEqual(relay, copy)
    handedOut(file, "source-2")
    XCTAssertEqual(events, ["first:f1:source-1", "second:f1:source-2"])
  }

  func testWatchRefreshSucceedsWhenHandlerSyncsSameScopeAndDeduplicatesInFlightAction() async throws {
    let defaults = isolatedDefaults()
    let transport = FakeWatchTransport()
    let bridge = WatchBridge(transport: transport, defaults: defaults)
    let origin = URL(string: "https://watch.invalid")!
    // Use the real base64url-encoded scope produced by `AppStore.scope(server:userId:)`.
    let scope = AppStore.scope(server: origin, userId: "u1")
    let validClient = APIClient(baseURL: origin)
    validClient.token = "tok"
    let otherHostClient = APIClient(baseURL: URL(string: "https://other.invalid")!)
    otherHostClient.token = "tok"
    let expiredClient = APIClient(baseURL: origin)
    expiredClient.token = nil

    // Exercise the production base64url credential matcher (including saved expiry timestamp) directly!
    let expiryDefaults = isolatedDefaults()
    let now = Date()
    expiryDefaults.set(ServerDate.string(now.addingTimeInterval(600)), forKey: DeviceDefaults.expiry(origin))
    XCTAssertTrue(WatchBridge.scopeMatchesCredential(scope, client: validClient, defaults: expiryDefaults, now: now))
    XCTAssertFalse(WatchBridge.scopeMatchesCredential(scope, client: otherHostClient, defaults: expiryDefaults, now: now))
    XCTAssertFalse(WatchBridge.scopeMatchesCredential(scope, client: expiredClient, defaults: expiryDefaults, now: now))
    XCTAssertFalse(WatchBridge.scopeMatchesCredential(scope, client: nil, defaults: expiryDefaults, now: now))
    // Once saved token expiry has passed, pending replay and cold refresh must both be rejected!
    let pastExpiryDefaults = isolatedDefaults()
    pastExpiryDefaults.set(ServerDate.string(now.addingTimeInterval(-60)), forKey: DeviceDefaults.expiry(origin))
    XCTAssertFalse(WatchBridge.scopeMatchesCredential(scope, client: validClient, defaults: pastExpiryDefaults, now: now))

    let validScopeDefaults = isolatedDefaults()
    validScopeDefaults.set(scope, forKey: DeviceDefaults.signedInScope)
    let validScopeResolver: @MainActor () -> String? = {
      WatchBridge.credentialBackedSavedScope(
        defaults: validScopeDefaults,
        hasCredential: { WatchBridge.scopeMatchesCredential($0, client: validClient) }
      )
    }
    XCTAssertEqual(validScopeResolver(), scope)
    bridge.savedScope = validScopeResolver

    let snap = WidgetSnapshot(scope: scope, generatedAt: Date(), assistants: [
      .init(id: "ranch", name: "Ranch", activity: "working", lastMessage: nil, lastMessageAt: nil, color: nil, pinned: true, runId: "run-7"),
    ])
    // Cold background launch (bridge.sync has never been called yet; store is nil):
    // Production BackgroundRefresh calls bridge.sync(latest) internally before returning!
    bridge.refreshHandler = {
      bridge.sync(snap)
      return snap
    }
    let refreshAction = WatchAction(scope: scope, kind: .refresh)
    let refreshReply = await bridge.handle(rawMessage: [WatchPayload.actionKey: try JSONEncoder().encode(refreshAction)])
    XCTAssertEqual(refreshReply["ok"] as? Bool, true)
    XCTAssertNotNil(refreshReply[WatchPayload.snapshotKey])

    // Duplicate delivery arriving while the first WatchAction is still suspended joins the in-flight task.
    var calls = 0
    var gate: CheckedContinuation<ActivityActionResult, Never>?
    bridge.actHandler = { _ in
      calls += 1
      return await withCheckedContinuation { gate = $0 }
    }
    let stopAction = WatchAction(scope: scope, kind: .stop(botId: "ranch", name: "Ranch", runId: "run-7"))
    let encodedStop = try JSONEncoder().encode(stopAction)
    let first = Task { () -> Bool in (await bridge.handle(rawMessage: [WatchPayload.actionKey: encodedStop]))["ok"] as? Bool ?? false }
    try await until { gate != nil }
    let second = Task { () -> Bool in (await bridge.handle(rawMessage: [WatchPayload.actionKey: encodedStop]))["ok"] as? Bool ?? false }
    gate?.resume(returning: ActivityActionResult(ok: true, message: "Stopped."))
    let firstOK = await first.value
    let secondOK = await second.value
    XCTAssertTrue(firstOK)
    XCTAssertTrue(secondOK)
    XCTAssertEqual(calls, 1, "Concurrent duplicate delivery must not execute twice")

    // SystemWatchTransport never replays a signed-out or other-account persisted snapshot after relaunch,
    // and replays a valid base64url-scoped snapshot when credentials match.
    let snapData = try JSONEncoder().encode(snap)
    let staleSnapDefaults = isolatedDefaults()
    let inactiveTransport = SystemWatchTransport(defaults: staleSnapDefaults, savedScope: validScopeResolver)
    inactiveTransport.updateApplicationContext([WatchPayload.snapshotKey: snapData, WatchPayload.signedOutKey: false])
    let afterSignOutCrash = SystemWatchTransport(defaults: staleSnapDefaults, savedScope: { nil })
    XCTAssertEqual(afterSignOutCrash.authoritativeContextToFlush(), .signedOut)

    let switchDefaults = isolatedDefaults()
    let preSwitch = SystemWatchTransport(defaults: switchDefaults, savedScope: validScopeResolver)
    preSwitch.updateApplicationContext([WatchPayload.snapshotKey: snapData, WatchPayload.signedOutKey: false])
    let otherAccountScope = AppStore.scope(server: origin, userId: "u2")
    let afterAccountSwitch = SystemWatchTransport(defaults: switchDefaults, savedScope: { otherAccountScope })
    XCTAssertEqual(afterAccountSwitch.authoritativeContextToFlush(), .signedOut)

    let sameAccountDefaults = isolatedDefaults()
    let sameBefore = SystemWatchTransport(defaults: sameAccountDefaults, savedScope: validScopeResolver)
    sameBefore.updateApplicationContext([WatchPayload.snapshotKey: snapData, WatchPayload.signedOutKey: false])
    let sameAfter = SystemWatchTransport(defaults: sameAccountDefaults, savedScope: validScopeResolver)
    XCTAssertEqual(sameAfter.authoritativeContextToFlush(), .snapshot(snapData))

    // Expired session: `DeviceDefaults.signedInScope` is still set, but Keychain token is gone.
    // Both pending snapshot replay AND cold refresh must reject and emit `.signedOut`.
    let expiredScopeResolver: @MainActor () -> String? = {
      WatchBridge.credentialBackedSavedScope(
        defaults: validScopeDefaults,
        hasCredential: { WatchBridge.scopeMatchesCredential($0, client: expiredClient) }
      )
    }
    XCTAssertNil(expiredScopeResolver())
    let expiredTransportDefaults = isolatedDefaults()
    let beforeExpiry = SystemWatchTransport(defaults: expiredTransportDefaults, savedScope: validScopeResolver)
    beforeExpiry.updateApplicationContext([WatchPayload.snapshotKey: snapData, WatchPayload.signedOutKey: false])
    let afterExpiryRelaunch = SystemWatchTransport(defaults: expiredTransportDefaults, savedScope: expiredScopeResolver)
    XCTAssertEqual(afterExpiryRelaunch.authoritativeContextToFlush(), .signedOut)

    let expiredTransport = FakeWatchTransport()
    let expiredBridge = WatchBridge(transport: expiredTransport, defaults: isolatedDefaults())
    expiredBridge.savedScope = expiredScopeResolver
    let expiredRefreshReply = await expiredBridge.handle(
      rawMessage: [WatchPayload.actionKey: try JSONEncoder().encode(refreshAction)]
    )
    XCTAssertEqual(expiredRefreshReply["ok"] as? Bool, false)
    XCTAssertEqual(expiredTransport.contexts.last?[WatchPayload.signedOutKey] as? Bool, true)

    // Cold Watch refresh when `/bootstrap` returns HTTP 401 `session_expired`:
    // `BackgroundRefresh` must wipe the cached snapshot and token so Watch NEVER receives stale previews.
    let rejectServer = FakeServer { _ in
      .init(status: 401, body: #"{"error":"Session expired","code":"session_expired"}"#)
    }
    let rejectedClient = rejectServer.api(token: "live-but-revoked")
    let rejectedScope = AppStore.scope(server: rejectedClient.baseURL, userId: "u1")
    let tempSnapshotURL = FileManager.default.temporaryDirectory.appendingPathComponent("watch-expiry-\(UUID().uuidString).json")
    addTeardownBlock { try? FileManager.default.removeItem(at: tempSnapshotURL) }
    let cachedSnap = WidgetSnapshot(scope: rejectedScope, generatedAt: Date(), assistants: [
      .init(id: "kitchen", name: "Private Kitchen", activity: "waiting", lastMessage: "Secret preview", lastMessageAt: nil, color: nil, pinned: true),
    ])
    XCTAssertTrue(WidgetSnapshotStore.write(cachedSnap, to: tempSnapshotURL))

    let prevBGClient = BackgroundRefresh.client
    let prevBGURL = BackgroundRefresh.snapshotURL
    let prevBGSpotlight = BackgroundRefresh.spotlight
    let prevBGAvatars = BackgroundRefresh.senderAvatars
    let prevBGPrefetch = BackgroundRefresh.prefetchRoot
    let prevBGWatch = BackgroundRefresh.watchBridge

    let coldSpotlightDefaults = isolatedDefaults()
    let coldSpotlightIndex = DeferredSpotlight()
    let coldSpotlight = AssistantSpotlight(index: coldSpotlightIndex, defaults: coldSpotlightDefaults)
    XCTAssertTrue(coldSpotlight.syncGroups([GroupRoom(room_id: "r-cold", name: "Cold Secret", members: [])], scope: rejectedScope))
    coldSpotlightIndex.finishHeldIndex(ok: true)
    coldSpotlightIndex.events.removeAll()

    let tempSendersRoot = FileManager.default.temporaryDirectory.appendingPathComponent("cold-senders-\(UUID().uuidString)", isDirectory: true)
    let accountMarker = NotificationActions.accountMarker("u1")
    let accountDir = try XCTUnwrap(NotificationSenders.directory(account: accountMarker, root: tempSendersRoot))
    try FileManager.default.createDirectory(at: accountDir, withIntermediateDirectories: true)
    let tempPrefetchRoot = FileManager.default.temporaryDirectory.appendingPathComponent("cold-prefetch-\(UUID().uuidString)", isDirectory: true)
    let prefetchConfig = NotificationPrefetchConfig(
      origin: rejectedClient.baseURL.absoluteString,
      account: accountMarker
    )
    NotificationPrefetchStore.writeConfig(prefetchConfig, root: tempPrefetchRoot)
    XCTAssertEqual(NotificationPrefetchStore.readConfig(root: tempPrefetchRoot), prefetchConfig)
    addTeardownBlock {
      try? FileManager.default.removeItem(at: tempSendersRoot)
      try? FileManager.default.removeItem(at: tempPrefetchRoot)
    }

    let coldScopeDefaults = isolatedDefaults()
    coldScopeDefaults.set(rejectedScope, forKey: DeviceDefaults.signedInScope)
    let coldTransport = FakeWatchTransport()
    let coldBridge = WatchBridge(transport: coldTransport, defaults: isolatedDefaults())
    let coldResolver: @MainActor () -> String? = {
      WatchBridge.credentialBackedSavedScope(
        defaults: coldScopeDefaults,
        hasCredential: { WatchBridge.scopeMatchesCredential($0, client: rejectedClient.token == nil ? nil : rejectedClient) }
      )
    }
    coldBridge.savedScope = coldResolver

    BackgroundRefresh.client = { rejectedClient.token == nil ? nil : rejectedClient }
    BackgroundRefresh.snapshotURL = tempSnapshotURL
    BackgroundRefresh.spotlight = coldSpotlight
    BackgroundRefresh.senderAvatars = SenderAvatars(root: tempSendersRoot)
    BackgroundRefresh.prefetchRoot = tempPrefetchRoot
    BackgroundRefresh.watchBridge = coldBridge
    defer {
      BackgroundRefresh.client = prevBGClient
      BackgroundRefresh.snapshotURL = prevBGURL
      BackgroundRefresh.spotlight = prevBGSpotlight
      BackgroundRefresh.senderAvatars = prevBGAvatars
      BackgroundRefresh.prefetchRoot = prevBGPrefetch
      BackgroundRefresh.watchBridge = prevBGWatch
    }

    // Call BackgroundRefresh directly FIRST to prove its production teardown clears Watch, Spotlight,
    // Widget snapshot, NotificationSenders, and NotificationPrefetchStore without relying on WatchBridge.handle!
    let refreshed = await BackgroundRefresh.refreshWidgets()
    XCTAssertFalse(refreshed)
    XCTAssertNil(rejectedClient.token)
    XCTAssertNil(WidgetSnapshotStore.read(from: tempSnapshotURL))
    XCTAssertEqual(coldTransport.contexts.last?[WatchPayload.signedOutKey] as? Bool, true, "BackgroundRefresh itself must sync .signedOut to Watch")
    XCTAssertEqual(coldSpotlightIndex.events, ["deleteAll:true"], "Cold /bootstrap 401 with no AppStore mounted must clear Spotlight directly")
    XCTAssertFalse(FileManager.default.fileExists(atPath: accountDir.path), "Cold expiry must remove NotificationSenders account folder")
    XCTAssertNil(NotificationPrefetchStore.readConfig(root: tempPrefetchRoot), "Cold expiry must clear NotificationPrefetchStore config")

    // Default `NotificationController.makeActionClient(baseURL:token:)` (with `session == nil`)
    // must keep `APIClient`'s guarded ephemeral session and never fall back to `URLSession.shared`.
    let defaultColdClient = try XCTUnwrap(
      NotificationController.makeActionClient(baseURL: origin, token: "default-session-tok")
    )
    XCTAssertTrue(defaultColdClient.watchesNetwork, "Production cold client must use APIClient's default guarded session")
    XCTAssertTrue(defaultColdClient.session !== URLSession.shared, "Production cold client must not use URLSession.shared")
    XCTAssertTrue(
      defaultColdClient.session.configuration.httpCookieStorage !== HTTPCookieStorage.shared,
      "Production cold client must isolate cookies from shared storage"
    )
    XCTAssertNotNil(defaultColdClient.session.delegate, "Production cold client must keep APISessionDelegate")

    // Mounted store past its saved expiry deadline (while still holding a token in memory and
    // `sessionExpired == false`) must be rejected by `WatchBridge.handle(.refresh)`.
    let suspendedWatchOrigin = URL(string: "https://suspended-watch-\(UUID().uuidString.lowercased()).invalid")!
    let suspendedWatchStore = AppStore()
    suspendedWatchStore.widgetSnapshotURL = nil
    let suspendedWatchAPI = APIClient(baseURL: suspendedWatchOrigin)
    suspendedWatchAPI.token = "in-memory-expired-tok"
    suspendedWatchStore.api = suspendedWatchAPI
    suspendedWatchStore.bootstrap = try sampleBootstrap()
    let suspendedWatchScope = try XCTUnwrap(suspendedWatchStore.scope)
    let expiryKey = DeviceDefaults.expiry(suspendedWatchOrigin)
    UserDefaults.standard.set(ServerDate.string(Date().addingTimeInterval(-60)), forKey: expiryKey)
    defer { UserDefaults.standard.removeObject(forKey: expiryKey) }
    let suspendedWatchTransport = FakeWatchTransport()
    let suspendedWatchBridge = WatchBridge(transport: suspendedWatchTransport, defaults: isolatedDefaults())
    suspendedWatchBridge.store = suspendedWatchStore
    let suspendedWatchRefresh = WatchAction(scope: suspendedWatchScope, kind: .refresh)
    let suspendedWatchReply = await suspendedWatchBridge.handle(
      rawMessage: [WatchPayload.actionKey: try JSONEncoder().encode(suspendedWatchRefresh)]
    )
    XCTAssertEqual(suspendedWatchReply["ok"] as? Bool, false, "WatchBridge must reject mounted store past saved expiry")
    XCTAssertEqual(suspendedWatchTransport.contexts.last?[WatchPayload.signedOutKey] as? Bool, true)
    suspendedWatchStore.suspend()

    // Cold action client built via the production `NotificationController.makeActionClient` factory
    // (NOT manually wiring `onSessionExpired`) receiving 401 session_expired must trigger full teardown.
    FakeExchange.register(rejectServer)
    let fakeSessionConfig = URLSessionConfiguration.ephemeral
    fakeSessionConfig.protocolClasses = [FakeExchange.self]
    let fakeSession = URLSession(configuration: fakeSessionConfig)
    let coldActionClient = try XCTUnwrap(
      NotificationController.makeActionClient(baseURL: rejectServer.origin, session: fakeSession, token: "cold-action-tok")
    )
    BackgroundRefresh.client = { coldActionClient.token == nil ? nil : coldActionClient }
    XCTAssertTrue(WidgetSnapshotStore.write(cachedSnap, to: tempSnapshotURL))
    NotificationPrefetchStore.writeConfig(prefetchConfig, root: tempPrefetchRoot)
    coldTransport.contexts.removeAll()
    do {
      let _: EmptyResponse = try await coldActionClient.write("/routines/rt-1/run", [String: String]())
      XCTFail("Expected HTTP 401 session_expired from cold action")
    } catch {
      // Production `NotificationController.makeActionClient` wired `onSessionExpired`.
    }
    XCTAssertNil(coldActionClient.token)
    XCTAssertNil(WidgetSnapshotStore.read(from: tempSnapshotURL))
    XCTAssertEqual(coldTransport.contexts.last?[WatchPayload.signedOutKey] as? Bool, true)
    XCTAssertNil(NotificationPrefetchStore.readConfig(root: tempPrefetchRoot))

    // Late cold 401 from old server A after switching to server B must NOT wipe server B's shared state!
    let serverBClient = APIClient(baseURL: URL(string: "https://server-b.invalid")!)
    serverBClient.token = "server-b-tok"
    let serverBScope = AppStore.scope(server: serverBClient.baseURL, userId: "u2")
    let serverBSnap = WidgetSnapshot(scope: serverBScope, generatedAt: Date(), assistants: [])
    XCTAssertTrue(WidgetSnapshotStore.write(serverBSnap, to: tempSnapshotURL))
    let serverBPrefetch = NotificationPrefetchConfig(origin: serverBClient.baseURL.absoluteString, account: NotificationActions.accountMarker("u2"))
    NotificationPrefetchStore.writeConfig(serverBPrefetch, root: tempPrefetchRoot)
    coldTransport.contexts.removeAll()
    BackgroundRefresh.client = { serverBClient }

    let staleServerAClient = try XCTUnwrap(
      NotificationController.makeActionClient(baseURL: rejectServer.origin, session: fakeSession, token: "stale-a-tok")
    )
    do {
      let _: EmptyResponse = try await staleServerAClient.write("/routines/rt-1/run", [String: String]())
      XCTFail("Expected HTTP 401 session_expired from stale server A")
    } catch let apiError as APIError {
      XCTAssertTrue(apiError.isSessionExpired, "Stale server A test must exercise HTTP 401 session_expired")
    }
    XCTAssertEqual(serverBClient.token, "server-b-tok", "Late 401 from server A must not clear server B's token")
    XCTAssertEqual(WidgetSnapshotStore.read(from: tempSnapshotURL)?.scope, serverBScope, "Late 401 from server A must not clear server B's widget snapshot")
    XCTAssertTrue(coldTransport.contexts.isEmpty, "Late 401 from server A must not sign Watch out of server B")
    XCTAssertEqual(NotificationPrefetchStore.readConfig(root: tempPrefetchRoot), serverBPrefetch, "Late 401 from server A must not clear server B's prefetch")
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
      return .init(body: """
        {"user":{"id":"one","name":"One","email":"one@example.test"},"household":[],
         "preferences":{"presentation":"simple","theme":"system","favorites":[],"sections":[],"followBots":[]},
         "bots":[{"id":"kitchen","name":"Kitchen","model":"m","shared":true,"activity":"idle"}],
         "capabilities":{"routines":{"supported":true}},"connection":{"connected":true}}
        """)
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

  private final class DeferredSpotlight: SpotlightIndexing, @unchecked Sendable {
    private let lock = NSLock()
    var events: [String] = []
    var nextDeleteAllOk = true
    private var heldIndex: (@Sendable (Bool) -> Void)?
    func index(_ records: [SpotlightRecord]) {}
    func delete(ids: [String]) {}
    func deleteAll() {}
    func index(_ records: [SpotlightRecord], completion: @escaping @Sendable (Bool) -> Void) {
      lock.withLock {
        events.append("index:\(records.map(\.id).joined(separator: ","))")
        heldIndex = completion
      }
    }
    func delete(ids: [String], completion: @escaping @Sendable (Bool) -> Void) {
      lock.withLock { events.append("delete:\(ids.joined(separator: ","))") }
      completion(true)
    }
    func deleteAll(completion: @escaping @Sendable (Bool) -> Void) {
      let ok = lock.withLock { () -> Bool in
        events.append("deleteAll:\(nextDeleteAllOk)")
        return nextDeleteAllOk
      }
      completion(ok)
    }
    func finishHeldIndex(ok: Bool = true) {
      let cb = lock.withLock { () -> (@Sendable (Bool) -> Void)? in
        let c = heldIndex
        heldIndex = nil
        return c
      }
      cb?(ok)
    }
    var isHolding: Bool { lock.withLock { heldIndex != nil } }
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

  // MARK: 10. Interactive Widget Refresh, Approval ID & Run ID Backwards Compatibility

  func testWidgetSnapshotDecodesWithAndWithoutApprovalAndRunIdsAndRefreshIntentCallsHandler() async throws {
    let legacyJSON = #"{"scope":"a","generatedAt":0,"assistants":[{"id":"k","name":"Kitchen","activity":"waiting","pinned":true}]}"#
    let legacy = try JSONDecoder().decode(WidgetSnapshot.self, from: Data(legacyJSON.utf8))
    XCTAssertNil(legacy.assistants[0].approvalId)
    XCTAssertNil(legacy.assistants[0].runId)

    let withIds = WidgetSnapshot(scope: "a", generatedAt: Date(), assistants: [
      .init(id: "k", name: "Kitchen", activity: "waiting", lastMessage: nil, lastMessageAt: nil, color: nil, pinned: true, approvalId: "ap-9", runId: "run-7"),
    ])
    let roundTrip = try JSONDecoder().decode(WidgetSnapshot.self, from: JSONEncoder().encode(withIds))
    XCTAssertEqual(roundTrip.assistants[0].approvalId, "ap-9")
    XCTAssertEqual(roundTrip.assistants[0].runId, "run-7")

    let previous = ActivityActions.refreshHandler
    defer { ActivityActions.refreshHandler = previous }
    var refreshed = false
    ActivityActions.refreshHandler = { refreshed = true }
    _ = try await RefreshWidgetsIntent().perform()
    XCTAssertTrue(refreshed)
  }
}

private extension Routine {
  func with(id: String, name: String) -> Routine {
    var copy = self
    copy.id = id
    copy.name = name
    return copy
  }
}
