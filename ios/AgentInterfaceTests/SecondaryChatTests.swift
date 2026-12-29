import XCTest
import os
@testable import AgentInterface

/// A chat open in a second iPad window.
@MainActor final class SecondaryChatTests: DeviceTestCase {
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
      return .init(body: #"{"botId":"kitchen","messages":[],"activity":{"state":"idle"},"approvals":[],"attention":[],"files":[]}"#)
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
    try await until { UserDefaults.standard.data(forKey: SecondaryChatModel.storageKey(scope: scope, botId: "kitchen")) != nil }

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
    relay.box.open = nil
  }

  func testSecondarySendErrorSurvivesSuccessfulLoadUntilAccepted() async throws {
    let nextReceipt = OSAllocatedUnfairLock(initialState: #"{"requestId":"r1","status":"rejected","message":"Too busy"}"#)
    let server = FakeServer { request in
      if request.httpMethod == "POST" {
        return .init(body: nextReceipt.withLock { $0 })
      }
      if request.url?.path.hasPrefix("/api/submissions/") == true {
        return .init(body: nextReceipt.withLock { $0 })
      }
      return .init(body: #"{"botId":"kitchen","messages":[],"activity":{"state":"idle"},"approvals":[],"attention":[],"files":[]}"#)
    }
    let store = AppStore()
    store.widgetSnapshotURL = nil
    defer { store.suspend(); FakeExchange.remove(host: server.origin.host!) }
    store.api = server.api(token: "tok")
    store.bootstrap = try sampleBootstrap()
    let model = SecondaryChatModel(botId: "kitchen")

    // Rejected receipt keeps sendError across the immediate load and a later poll.
    model.draft = "Hello"
    await model.send(using: store)
    XCTAssertEqual(model.sendError, "Too busy")
    await model.load(using: store)
    XCTAssertEqual(model.sendError, "Too busy", "Successful poll must preserve refusal reason")
    XCTAssertNil(model.loadError)

    // Interrupted receipt preserves sendError too.
    nextReceipt.withLock { $0 = #"{"requestId":"r2","status":"interrupted","message":"Turn interrupted"}"# }
    await model.send(using: store)
    XCTAssertEqual(model.sendError, "Turn interrupted")

    // Uncertain receipt followed by reconciliation rejection keeps rejection reason after load.
    nextReceipt.withLock { $0 = #"{"requestId":"r3","status":"uncertain","message":"Still checking"}"# }
    await model.send(using: store)
    XCTAssertEqual(model.sendError, "Still checking")
    nextReceipt.withLock { $0 = #"{"requestId":"r3","status":"rejected","message":"Refused late"}"# }
    await model.reconcilePending(using: store)
    XCTAssertEqual(model.sendError, "Refused late")

    // Accepted receipt clears sendError.
    nextReceipt.withLock { $0 = #"{"requestId":"r4","status":"accepted","turn":"started"}"# }
    await model.send(using: store)
    XCTAssertNil(model.sendError)
  }

  func testSecondaryLoadIgnoresStaleResponsesAndRefreshFetchesOnceWhenSettling() async throws {
    let getCount = OSAllocatedUnfairLock(initialState: 0)
    let server = FakeServer { request in
      if request.url?.path.hasPrefix("/api/submissions/") == true {
        let reqId = request.url?.lastPathComponent ?? ""
        return .init(body: #"{"requestId":"\#(reqId)","status":"accepted","turn":"started"}"#)
      }
      let n = getCount.withLock { $0 += 1; return $0 }
      if n == 1 {
        return .init(body: #"{"botId":"kitchen","messages":[],"activity":{"state":"idle"},"approvals":[],"attention":[{"id":"q-old","kind":"clarify","title":"Old question","detail":""}],"files":[]}"#)
      }
      return .init(body: #"{"botId":"kitchen","messages":[],"activity":{"state":"idle"},"approvals":[],"attention":[],"files":[]}"#)
    }
    let store = AppStore()
    store.widgetSnapshotURL = nil
    defer { store.suspend(); FakeExchange.remove(host: server.origin.host!) }
    store.api = server.api(token: "tok")
    store.bootstrap = try sampleBootstrap()
    let model = SecondaryChatModel(botId: "kitchen")
    var reachedRefreshPause = false
    model.sleep = { delay in
      if delay == SecondaryChatModel.noticeSpacing { reachedRefreshPause = true }
    }

    // Hold the older response containing a question, let a newer empty load finish first.
    let releaseOld = server.hold(path: "/api/bots/kitchen/conversation")
    let oldLoad = Task { await model.load(using: store) }
    try await until { getCount.withLock { $0 } == 1 }
    await model.load(using: store)
    XCTAssertFalse(model.needsReview)
    releaseOld()
    await oldLoad.value
    XCTAssertFalse(model.needsReview, "Stale older response must never resurrect a settled question")

    // requestRefresh resolving a settled pending send performs exactly ONE conversation read.
    model.pending = PendingSubmission(
      requestId: "settle-1", botId: "kitchen", text: "hi", attachments: [], reviewedInterruption: false)
    let readsBefore = getCount.withLock { $0 }
    model.requestRefresh(using: store)
    // The refresh pauses only after reconciliation and the conversation read have both returned.
    try await until { reachedRefreshPause }
    XCTAssertNil(model.pending)
    XCTAssertEqual(getCount.withLock { $0 }, readsBefore + 1, "Resolving a pending send during refresh must read conversation once")
  }

  func testSecondaryWindowBlocksSendAfterFailedReadAndRequiresInterruptionReview() async throws {
    let mode = OSAllocatedUnfairLock(initialState: "fail")
    let server = FakeServer { request in
      if request.httpMethod == "POST" {
        return .init(body: #"{"requestId":"ok","status":"accepted","turn":"started"}"#)
      }
      switch mode.withLock({ $0 }) {
      case "fail":
        return .init(status: 503, body: #"{"error":"Down"}"#)
      case "interrupted":
        return .init(body: #"{"botId":"kitchen","messages":[],"activity":{"state":"interrupted"},"approvals":[],"attention":[],"files":[]}"#)
      default:
        return .init(body: #"{"botId":"kitchen","messages":[],"activity":{"state":"idle"},"approvals":[],"attention":[],"files":[]}"#)
      }
    }
    let store = AppStore()
    store.widgetSnapshotURL = nil
    defer { store.suspend(); FakeExchange.remove(host: server.origin.host!) }
    store.api = server.api(token: "tok")
    store.bootstrap = try sampleBootstrap()
    let model = SecondaryChatModel(botId: "kitchen")

    // Failed conversation read blocks sending even when household is reachable.
    await model.load(using: store)
    XCTAssertTrue(store.householdReachable)
    XCTAssertFalse(model.connected)
    model.draft = "Should not send"
    XCTAssertFalse(model.canSend)
    await model.send(using: store)
    XCTAssertEqual(server.requests.filter { $0.httpMethod == "POST" }.count, 0)

    // Interrupted turn blocks sending until interruptionReviewed is true.
    mode.withLock { $0 = "interrupted" }
    await model.load(using: store)
    XCTAssertTrue(model.connected)
    XCTAssertEqual(model.activity, .interrupted)
    XCTAssertFalse(model.canSend)
    await model.send(using: store)
    XCTAssertEqual(server.requests.filter { $0.httpMethod == "POST" }.count, 0)

    model.interruptionReviewed = true
    XCTAssertTrue(model.canSend)
    await model.send(using: store)
    let sent = zip(server.requests, server.bodies).filter { $0.0.httpMethod == "POST" }.map(\.1)
    XCTAssertEqual(sent.count, 1)
    let json = try JSONSerialization.jsonObject(with: sent[0]) as? [String: Any]
    XCTAssertEqual(json?["reviewedInterruption"] as? Bool, true)
  }

  func testLocalSignOutWorkDistinguishesPrimaryAndSecondaryWork() throws {
    let store = AppStore()
    store.widgetSnapshotURL = nil
    let api = APIClient(baseURL: URL(string: "https://signout-work.invalid")!)
    api.token = "tok"
    store.api = api
    store.bootstrap = try sampleBootstrap()
    let scope = try XCTUnwrap(store.scope)
    defer {
      store.suspend()
      SecondaryChatModel.clearAll(forScope: scope)
      if let draftKey = store.key(.draft, "kitchen") { UserDefaults.standard.removeObject(forKey: draftKey) }
    }

    // Empty initially.
    XCTAssertEqual(store.localSignOutWork(), AppStore.LocalSignOutWork(primary: false, secondaryBotIds: []))

    // Secondary-only work.
    let secondary = SecondaryChatModel(botId: "kitchen")
    secondary.attach(store)
    secondary.draft = "Window note"
    secondary.flushDraftSave()
    let secOnly = store.localSignOutWork()
    XCTAssertFalse(secOnly.primary)
    XCTAssertEqual(secOnly.secondaryBotIds, ["kitchen"])

    // Both primary and secondary work.
    let dirtyDraft = Draft(text: "Main note", attachments: [], dirty: true)
    store.save(dirtyDraft, store.key(.draft, "kitchen"))
    let both = store.localSignOutWork()
    XCTAssertTrue(both.primary)
    XCTAssertEqual(both.secondaryBotIds, ["kitchen"])
  }
}
