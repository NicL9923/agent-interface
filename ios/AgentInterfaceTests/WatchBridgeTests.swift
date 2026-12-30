import XCTest
@testable import AgentInterface

/// The iPhone's half of the Watch companion: what it sends, which actions it takes, and when it signs the Watch out.
@MainActor final class WatchBridgeTests: DeviceTestCase {
  // MARK: Actions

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

    @MainActor final class ResultBox {
      var action = ActivityActionResult(ok: true, message: "Done.")
      var decline = ActivityActionResult(ok: true, message: "Declined for Kitchen.")
    }
    let results = ResultBox()
    var performedActions: [ActivityAction] = []
    var openedURLs: [URL] = []
    var reviewNotified: [String] = []
    bridge.actHandler = { action in
      performedActions.append(action)
      return results.action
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
    bridge.declineHandler = { botId, name, confirmationId, scope in
      declinedConfirmations.append((botId, name, confirmationId, scope))
      return results.decline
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
    results.decline = ActivityActionResult(ok: false, message: "Already resolved.")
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
    results.action = ActivityActionResult(ok: true, message: "Stop requested for Ranch.")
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

  // MARK: Context, sign-in and refresh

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

    // Reply acceptance rejects older same-scope replies, pushed updates, and wrong-scope replies,
    // while accepting a newer same-scope snapshot at the same epoch.
    let t3 = Date(timeIntervalSince1970: 1_800_000_003)
    let newest = WidgetSnapshot(scope: "scope-a", generatedAt: t3, assistants: [
      .init(id: "kitchen", name: "Kitchen", activity: "working", lastMessage: "New", lastMessageAt: t3, color: nil, pinned: true),
    ])
    let newestData = try JSONEncoder().encode(newest)
    XCTAssertEqual(
      WatchPayload.resolveReply(current: newer, expectedScope: "scope-a", startEpoch: 1, currentEpoch: 1, snapshotData: olderSameData),
      .ignore, "Older same-account reply must not replace newer snapshot")
    XCTAssertEqual(
      WatchPayload.resolveReply(current: newer, expectedScope: "scope-a", startEpoch: 1, currentEpoch: 2, snapshotData: newestData),
      .ignore, "Pushed context update while awaiting reply must reject reply")
    XCTAssertEqual(
      WatchPayload.resolveReply(current: newer, expectedScope: "scope-a", startEpoch: 1, currentEpoch: 1, snapshotData: olderOtherData),
      .ignore, "Wrong-scope reply must be ignored")
    XCTAssertEqual(
      WatchPayload.resolveReply(current: newer, expectedScope: "scope-a", startEpoch: 1, currentEpoch: 1, snapshotData: newestData),
      .replace(newest), "Newer same-account reply must update snapshot")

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


  // MARK: Publishes read no sign-in they do not need

  private final class Asked {
    var hosts: [String] = []
  }

  func testTheSavedScopeReadsTheKeychainOnlyForASavedSignInOnItsOwnServer() throws {
    let defaults = isolatedDefaults()
    let asked = Asked()
    let token: (String) -> String? = { host in asked.hosts.append(host); return "saved-token" }
    let server = try XCTUnwrap(URL(string: "https://ranch.example.test"))
    let scope = AppStore.scope(server: server, userId: "one")
    // Signed out: no saved scope, so no credential is looked up at all.
    var checked = 0
    XCTAssertNil(WatchBridge.credentialBackedSavedScope(defaults: defaults, hasCredential: { _ in checked += 1; return true }))
    XCTAssertEqual(checked, 0)
    // No saved server: nothing to read.
    XCTAssertFalse(WatchBridge.savedCredentialMatches(scope, defaults: defaults, token: token))
    XCTAssertEqual(asked.hosts, [])
    defaults.set(server.absoluteString, forKey: DeviceDefaults.host)
    // Another server's scope never matches, and its Keychain item is not read.
    let other = AppStore.scope(server: try XCTUnwrap(URL(string: "https://other.example.test")), userId: "one")
    XCTAssertFalse(WatchBridge.savedCredentialMatches(other, defaults: defaults, token: token))
    XCTAssertEqual(asked.hosts, [])
    // The saved server with a token and no past expiry matches, as an action client for it would.
    XCTAssertTrue(WatchBridge.savedCredentialMatches(scope, defaults: defaults, token: token))
    XCTAssertEqual(asked.hosts, [server.absoluteString])
    XCTAssertFalse(WatchBridge.savedCredentialMatches(scope, defaults: defaults, token: { _ in nil }), "A signed-out Keychain")
    defaults.set(ServerDate.string(Date(timeIntervalSinceNow: -60)), forKey: DeviceDefaults.expiry(server))
    XCTAssertFalse(WatchBridge.savedCredentialMatches(scope, defaults: defaults, token: token), "An expired sign-in")
    defaults.set(scope, forKey: DeviceDefaults.signedInScope)
    XCTAssertNil(WatchBridge.credentialBackedSavedScope(defaults: defaults))
    defaults.set(ServerDate.string(Date(timeIntervalSinceNow: 3600)), forKey: DeviceDefaults.expiry(server))
    XCTAssertEqual(WatchBridge.credentialBackedSavedScope(defaults: defaults, hasCredential: { candidate in
      WatchBridge.savedCredentialMatches(candidate, defaults: defaults, token: { _ in "saved-token" })
    }), scope)
  }

  func testTheWatchIsSentOnlyWhatChangedAndEverySignOut() throws {
    let transport = FakeWatchTransport()
    let bridge = WatchBridge(transport: transport, defaults: isolatedDefaults())
    let now = Date()
    let snapshot = WidgetSnapshot(scope: "scope-one", generatedAt: now, assistants: [
      .init(id: "kitchen", name: "Kitchen", activity: "idle", lastMessage: nil, lastMessageAt: nil, color: nil, pinned: false),
    ])
    bridge.sync(snapshot)
    var later = snapshot
    later.generatedAt = now.addingTimeInterval(30)
    bridge.sync(later)
    XCTAssertEqual(transport.contexts.count, 1, "A poll that changed nothing but the time sends nothing")
    var renewed = snapshot
    renewed.generatedAt = now.addingTimeInterval(WidgetSnapshotStore.rewriteAge + 1)
    bridge.sync(renewed)
    XCTAssertEqual(transport.contexts.count, 2, "Like the widgets, an old copy is renewed")
    var working = renewed
    working.assistants[0].activity = "working"
    bridge.sync(working)
    XCTAssertEqual(transport.contexts.count, 3)
    bridge.sync(nil); bridge.sync(nil)
    XCTAssertEqual(transport.contexts.count, 5, "Every sign-out goes out")
    XCTAssertEqual(transport.contexts.last?[WatchPayload.signedOutKey] as? Bool, true)
    bridge.sync(working)
    XCTAssertEqual(transport.contexts.count, 6, "Signing back in sends the roster again")
    XCTAssertEqual(transport.contexts.last?[WatchPayload.signedOutKey] as? Bool, false)
  }

  // MARK: Saved sign-in, replay and refresh

  private let watchOrigin = URL(string: "https://watch.invalid")!
  /// The base64url scope `AppStore.scope(server:userId:)` produces.
  private var watchScope: String { AppStore.scope(server: watchOrigin, userId: "u1") }

  private func watchClient(token: String?) -> APIClient {
    let client = APIClient(baseURL: watchOrigin)
    client.token = token
    return client
  }

  /// The saved scope as a relaunched app resolves it, backed by `client`'s credential.
  private func savedScope(backedBy client: APIClient) -> @MainActor () -> String? {
    let defaults = isolatedDefaults()
    defaults.set(watchScope, forKey: DeviceDefaults.signedInScope)
    return {
      WatchBridge.credentialBackedSavedScope(
        defaults: defaults,
        hasCredential: { WatchBridge.scopeMatchesCredential($0, client: client) }
      )
    }
  }

  private func workingSnapshot() -> WidgetSnapshot {
    WidgetSnapshot(scope: watchScope, generatedAt: Date(), assistants: [
      .init(id: "ranch", name: "Ranch", activity: "working", lastMessage: nil, lastMessageAt: nil, color: nil, pinned: true, runId: "run-7"),
    ])
  }

  func testAWatchCredentialNeedsItsOwnServerALiveTokenAndAnUnexpiredSignIn() {
    let origin = watchOrigin, scope = watchScope
    let validClient = watchClient(token: "tok")
    let otherHostClient = APIClient(baseURL: URL(string: "https://other.invalid")!)
    otherHostClient.token = "tok"
    let expiredClient = watchClient(token: nil)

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

    let validScopeResolver = savedScope(backedBy: validClient)
    XCTAssertEqual(validScopeResolver(), scope)
  }

  func testAColdWatchRefreshSucceedsWhenTheHandlerSyncsTheSameScope() async throws {
    let scope = watchScope, snap = workingSnapshot()
    let bridge = WatchBridge(transport: FakeWatchTransport(), defaults: isolatedDefaults())
    bridge.savedScope = savedScope(backedBy: watchClient(token: "tok"))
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
  }

  func testADuplicateWatchActionJoinsTheOneStillRunning() async throws {
    let scope = watchScope
    let bridge = WatchBridge(transport: FakeWatchTransport(), defaults: isolatedDefaults())
    bridge.savedScope = savedScope(backedBy: watchClient(token: "tok"))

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
  }

  func testARelaunchedTransportReplaysASavedSnapshotOnlyForItsSignedInAccount() throws {
    let validScopeResolver = savedScope(backedBy: watchClient(token: "tok"))
    // SystemWatchTransport never replays a signed-out or other-account persisted snapshot after relaunch,
    // and replays a valid base64url-scoped snapshot when credentials match.
    let snapData = try JSONEncoder().encode(workingSnapshot())
    let staleSnapDefaults = isolatedDefaults()
    let inactiveTransport = SystemWatchTransport(defaults: staleSnapDefaults, savedScope: validScopeResolver)
    inactiveTransport.updateApplicationContext([WatchPayload.snapshotKey: snapData, WatchPayload.signedOutKey: false])
    let afterSignOutCrash = SystemWatchTransport(defaults: staleSnapDefaults, savedScope: { nil })
    XCTAssertEqual(afterSignOutCrash.authoritativeContextToFlush(), .signedOut)

    let switchDefaults = isolatedDefaults()
    let preSwitch = SystemWatchTransport(defaults: switchDefaults, savedScope: validScopeResolver)
    preSwitch.updateApplicationContext([WatchPayload.snapshotKey: snapData, WatchPayload.signedOutKey: false])
    let otherAccountScope = AppStore.scope(server: watchOrigin, userId: "u2")
    let afterAccountSwitch = SystemWatchTransport(defaults: switchDefaults, savedScope: { otherAccountScope })
    XCTAssertEqual(afterAccountSwitch.authoritativeContextToFlush(), .signedOut)

    let sameAccountDefaults = isolatedDefaults()
    let sameBefore = SystemWatchTransport(defaults: sameAccountDefaults, savedScope: validScopeResolver)
    sameBefore.updateApplicationContext([WatchPayload.snapshotKey: snapData, WatchPayload.signedOutKey: false])
    let sameAfter = SystemWatchTransport(defaults: sameAccountDefaults, savedScope: validScopeResolver)
    XCTAssertEqual(sameAfter.authoritativeContextToFlush(), .snapshot(snapData))
  }

  func testAnExpiredSignInReplaysSignedOutAndRefusesAColdWatchRefresh() async throws {
    let validScopeResolver = savedScope(backedBy: watchClient(token: "tok"))
    // Expired session: `DeviceDefaults.signedInScope` is still set, but Keychain token is gone.
    // Both pending snapshot replay AND cold refresh must reject and emit `.signedOut`.
    let expiredScopeResolver = savedScope(backedBy: watchClient(token: nil))
    XCTAssertNil(expiredScopeResolver())
    let snapData = try JSONEncoder().encode(workingSnapshot())
    let expiredTransportDefaults = isolatedDefaults()
    let beforeExpiry = SystemWatchTransport(defaults: expiredTransportDefaults, savedScope: validScopeResolver)
    beforeExpiry.updateApplicationContext([WatchPayload.snapshotKey: snapData, WatchPayload.signedOutKey: false])
    let afterExpiryRelaunch = SystemWatchTransport(defaults: expiredTransportDefaults, savedScope: expiredScopeResolver)
    XCTAssertEqual(afterExpiryRelaunch.authoritativeContextToFlush(), .signedOut)

    let expiredTransport = FakeWatchTransport()
    let expiredBridge = WatchBridge(transport: expiredTransport, defaults: isolatedDefaults())
    expiredBridge.savedScope = expiredScopeResolver
    let refreshAction = WatchAction(scope: watchScope, kind: .refresh)
    let expiredRefreshReply = await expiredBridge.handle(
      rawMessage: [WatchPayload.actionKey: try JSONEncoder().encode(refreshAction)]
    )
    XCTAssertEqual(expiredRefreshReply["ok"] as? Bool, false)
    XCTAssertEqual(expiredTransport.contexts.last?[WatchPayload.signedOutKey] as? Bool, true)
  }

  func testAMountedStorePastItsSavedExpiryIsRefusedAWatchRefresh() async throws {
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
  }

  // MARK: A server ending the session with no window open

  /// A signed-in phone with no window open: background refresh, Spotlight, sender pictures, the notification
  /// prefetch and the Watch bridge all on throwaway state, for a server that ends the session.
  private struct ColdPhone {
    let server: FakeServer
    let client: APIClient
    let scope: String
    let snapshotURL: URL
    let index: RecordingSpotlight
    let accountFolder: URL
    let prefetchRoot: URL
    let transport: FakeWatchTransport
  }

  private func coldPhone() throws -> ColdPhone {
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
    let prevBGClear = BackgroundRefresh.clearDelivered

    let coldSpotlightDefaults = isolatedDefaults()
    let coldSpotlightIndex = RecordingSpotlight(holdingIndex: true)
    let coldSpotlight = AssistantSpotlight(index: coldSpotlightIndex, defaults: coldSpotlightDefaults)
    XCTAssertTrue(coldSpotlight.syncGroups([GroupRoom(room_id: "r-cold", name: "Cold Secret", members: [])], scope: rejectedScope))
    coldSpotlightIndex.finishHeldIndex(ok: true)
    coldSpotlightIndex.clear()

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
    clearedDelivered = 0
    BackgroundRefresh.clearDelivered = { [weak self] in self?.clearedDelivered += 1 }
    addTeardownBlock { @MainActor in
      BackgroundRefresh.clearDelivered = prevBGClear
      BackgroundRefresh.client = prevBGClient
      BackgroundRefresh.snapshotURL = prevBGURL
      BackgroundRefresh.spotlight = prevBGSpotlight
      BackgroundRefresh.senderAvatars = prevBGAvatars
      BackgroundRefresh.prefetchRoot = prevBGPrefetch
      BackgroundRefresh.watchBridge = prevBGWatch
    }
    return ColdPhone(
      server: rejectServer, client: rejectedClient, scope: rejectedScope, snapshotURL: tempSnapshotURL,
      index: coldSpotlightIndex, accountFolder: accountDir, prefetchRoot: tempPrefetchRoot, transport: coldTransport
    )
  }

  /// How often the notifications still on screen were removed.
  private var clearedDelivered = 0

  /// A URL session that reaches `server`, for the clients the production action factory builds.
  private func session(to server: FakeServer) -> URLSession {
    FakeExchange.register(server)
    let fakeSessionConfig = URLSessionConfiguration.ephemeral
    fakeSessionConfig.protocolClasses = [FakeExchange.self]
    return URLSession(configuration: fakeSessionConfig)
  }

  func testAColdRefreshAnsweredSessionExpiredClearsEverythingTheAccountLeft() async throws {
    let phone = try coldPhone()
    let rejectedClient = phone.client, tempSnapshotURL = phone.snapshotURL, coldTransport = phone.transport
    let coldSpotlightIndex = phone.index, accountDir = phone.accountFolder, tempPrefetchRoot = phone.prefetchRoot

    // Cold Watch refresh when `/bootstrap` returns HTTP 401 `session_expired`:
    // `BackgroundRefresh` must wipe the cached snapshot and token so Watch NEVER receives stale previews.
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
    XCTAssertEqual(clearedDelivered, 1, "Cold expiry must remove the notifications still on screen")
  }

  func testAColdActionClientKeepsTheAppsGuardedSession() throws {
    // Default `NotificationController.makeActionClient(baseURL:token:)` (with `session == nil`)
    // must keep `APIClient`'s guarded ephemeral session and never fall back to `URLSession.shared`.
    let defaultColdClient = try XCTUnwrap(
      NotificationController.makeActionClient(baseURL: watchOrigin, token: "default-session-tok")
    )
    XCTAssertTrue(defaultColdClient.watchesNetwork, "Production cold client must use APIClient's default guarded session")
    XCTAssertTrue(defaultColdClient.session !== URLSession.shared, "Production cold client must not use URLSession.shared")
    XCTAssertTrue(
      defaultColdClient.session.configuration.httpCookieStorage !== HTTPCookieStorage.shared,
      "Production cold client must isolate cookies from shared storage"
    )
    XCTAssertNotNil(defaultColdClient.session.delegate, "Production cold client must keep APISessionDelegate")
  }

  func testAColdActionAnsweredSessionExpiredSignsThePhoneAndWatchOut() async throws {
    let phone = try coldPhone()
    let tempSnapshotURL = phone.snapshotURL, tempPrefetchRoot = phone.prefetchRoot, coldTransport = phone.transport

    // Cold action client built via the production `NotificationController.makeActionClient` factory
    // (NOT manually wiring `onSessionExpired`) receiving 401 session_expired must trigger full teardown.
    let coldActionClient = try XCTUnwrap(
      NotificationController.makeActionClient(baseURL: phone.server.origin, session: session(to: phone.server), token: "cold-action-tok")
    )
    BackgroundRefresh.client = { coldActionClient.token == nil ? nil : coldActionClient }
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
  }

  func testALateSessionExpiredFromTheServerLeftBehindKeepsTheNewSignIn() async throws {
    let phone = try coldPhone()
    let tempSnapshotURL = phone.snapshotURL, tempPrefetchRoot = phone.prefetchRoot, coldTransport = phone.transport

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
      NotificationController.makeActionClient(baseURL: phone.server.origin, session: session(to: phone.server), token: "stale-a-tok")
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
}
