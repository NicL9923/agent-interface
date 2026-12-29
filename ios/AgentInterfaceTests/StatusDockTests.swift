import os
import XCTest
@testable import AgentInterface

/// The lines above the composer, most urgent first.
@MainActor final class StatusDockTests: XCTestCase {
  func testDockSortsByUrgencyWhateverOrderStatesArrive() {
    let items = DockItem.items(connectionLost: true, uncertain: true, receiptStatus: "rejected", receiptMessage: nil, receiptTurn: nil,
      interrupted: true, decisions: 2, holdsText: true)
    XCTAssertEqual(items, [.connection, .uncertainSend, .rejected("WildBots did not accept this message. Your draft is saved."),
      .interruptionReview, .decisions(2), .heldText])
    XCTAssertEqual(DockItem.items(connectionLost: false, uncertain: false, receiptStatus: "interrupted", receiptMessage: nil, receiptTurn: nil,
      interrupted: false, decisions: 1, holdsText: false), [.interruptedSubmission, .decisions(1)])
    XCTAssertEqual(DockItem.items(connectionLost: false, uncertain: false, receiptStatus: "accepted", receiptMessage: "ok", receiptTurn: nil,
      interrupted: false, decisions: 0, holdsText: false), [], "A quiet chat shows no dock")
    XCTAssertEqual(DockItem.items(connectionLost: false, uncertain: false, receiptStatus: "rejected", receiptMessage: "Too long", receiptTurn: nil,
      interrupted: false, decisions: 0, holdsText: false), [.rejected("Too long")])
  }

  func testAStopPhraseSaysSoInTheDockOnlyWhenAcceptedWithNoTurn() {
    func items(_ status: String, _ turn: String?, _ message: String? = nil) -> [DockItem] {
      DockItem.items(connectionLost: false, uncertain: false, receiptStatus: status, receiptMessage: message, receiptTurn: turn,
        interrupted: false, decisions: 0, holdsText: false)
    }
    XCTAssertEqual(items("accepted", "none"), [.notAdmitted(DockItem.notAdmittedMessage)])
    XCTAssertEqual(items("accepted", "none", ""), [.notAdmitted(DockItem.notAdmittedMessage)], "An empty message says the same")
    XCTAssertEqual(items("accepted", "none", "Voice chat ended."), [.notAdmitted("Voice chat ended.")])
    for turn in [nil, "started", "queued", "joined", "unknown"] { XCTAssertEqual(items("accepted", turn), [], turn ?? "absent") }
    XCTAssertEqual(items("rejected", "none", "Too long"), [.rejected("Too long")], "A refusal keeps its own wording")
    XCTAssertEqual(DockItem.items(connectionLost: true, uncertain: false, receiptStatus: "accepted", receiptMessage: nil, receiptTurn: "none",
      interrupted: true, decisions: 1, holdsText: false), [.connection, .notAdmitted(DockItem.notAdmittedMessage), .interruptionReview, .decisions(1)])
  }

  func testDecisionsLabelCountsInWords() {
    XCTAssertEqual(DockItem.decisionsLabel(1), "1 thing needs you")
    XCTAssertEqual(DockItem.decisionsLabel(3), "3 things need you")
  }

  func testRetryPendingPostsOnlyForTheExactUnchangedPendingRequest() async throws {
    let server = FakeServer { request in
      if request.httpMethod == "POST" {
        return .init(body: #"{"requestId":"orig-1","status":"accepted","turn":"started"}"#)
      }
      return .init(body: #"{"botId":"kitchen","messages":[],"activity":{"state":"idle"},"files":[],"approvals":[],"attention":[]}"#)
    }
    let store = AppStore()
    store.widgetSnapshotURL = nil
    defer { store.suspend(); FakeExchange.remove(host: server.origin.host!) }
    store.api = server.api(token: "tok")
    store.bootstrap = try minimalBootstrap(bots: [fixtureBot("kitchen"), fixtureBot("ranch")])
    store.selectedBotId = "kitchen"
    store.draftReady = true
    store.draft = Draft(text: "different unsent draft", attachments: [], dirty: true)

    let pending = PendingSubmission(
      requestId: "orig-1", botId: "kitchen", text: "original text",
      attachments: [], reviewedInterruption: false, draftBaseRevision: 0)

    // Case 1: Accepted / settled request -> must NOT send the new draft.
    store.submissions["kitchen"] = .settled(pending, Receipt(requestId: "orig-1", status: "accepted", turn: "started"))
    await store.retryPending(requestId: "orig-1", botId: "kitchen")
    XCTAssertEqual(server.bodies.count, 0, "Settled accepted request must never send a new draft")

    // Case 2: Rejected / settled request -> must NOT resend with a new ID.
    store.submissions["kitchen"] = .settled(pending, Receipt(requestId: "orig-1", status: "rejected", message: "Refused"))
    await store.retryPending(requestId: "orig-1", botId: "kitchen")
    XCTAssertEqual(server.bodies.count, 0, "Settled rejected request must never resend")

    // Case 3: Pending request replaced by another ID -> must NOT send.
    let replacement = PendingSubmission(
      requestId: "other-2", botId: "kitchen", text: "newer text",
      attachments: [], reviewedInterruption: false, draftBaseRevision: 0)
    store.submissions["kitchen"] = .awaitingConfirmation(replacement, nil)
    await store.retryPending(requestId: "orig-1", botId: "kitchen")
    XCTAssertEqual(server.bodies.count, 0, "Replaced pending request must not post")

    // Case 4: User switched to a different assistant -> must NOT send.
    store.submissions["kitchen"] = .awaitingConfirmation(pending, nil)
    store.selectedBotId = "ranch"
    await store.retryPending(requestId: "orig-1", botId: "kitchen")
    XCTAssertEqual(server.bodies.count, 0, "Switched chat must not retry the other bot's request")

    // Case 5: Exact unchanged pending request on the open chat -> posts once with original ID and reviewedUncertain.
    store.selectedBotId = "kitchen"
    await store.retryPending(requestId: "orig-1", botId: "kitchen")
    let posts = zip(server.requests, server.bodies).filter { $0.0.httpMethod == "POST" }
    XCTAssertEqual(posts.count, 1)
    let body = try JSONSerialization.jsonObject(with: posts[0].1) as? [String: Any]
    XCTAssertEqual(body?["requestId"] as? String, "orig-1")
    XCTAssertEqual(body?["reviewedUncertain"] as? Bool, true)
    XCTAssertEqual(body?["text"] as? String, "original text")
  }

  func testSavedRepliesDelayedGetDoesNotUndoSaveOrUnsave() async throws {
    let getResponse = OSAllocatedUnfairLock(initialState: #"[{"id":"s-other","messageId":"m-other"}]"#)
    let server = FakeServer { request in
      if request.httpMethod == "GET" {
        return .init(body: getResponse.withLock { $0 })
      }
      if request.httpMethod == "POST" {
        return .init(body: #"{"id":"s-new","botId":"kitchen","kind":"session","sessionId":"sess-1","messageId":"m-new","title":"New","createdAt":"2026-12-01T00:00:00Z"}"#)
      }
      return .init(body: "{}")
    }
    let store = AppStore()
    store.widgetSnapshotURL = nil
    defer { store.suspend(); FakeExchange.remove(host: server.origin.host!) }
    let api = server.api(token: "tok")
    store.api = api
    store.bootstrap = try minimalBootstrap(bots: [fixtureBot("kitchen")])
    store.selectedBotId = "kitchen"

    let scopedPath = "/api/bots/kitchen/history/sess-1/saved"
    let controller = SavedRepliesController()
    let releaseFirstGet = server.hold(path: scopedPath)
    controller.configure(api: api, botId: "kitchen", sessionId: "sess-1", connected: true)
    try await until { server.requests.contains { $0.httpMethod == "GET" && $0.url?.path == scopedPath } }

    let saveMsg = Message(id: "m-new", role: "assistant", text: "Reply to save", createdAt: "2026-12-01T00:00:00Z")
    controller.toggle(saveMsg, store: store, connected: true)
    try await until { controller.isSaved("m-new") }

    // Delayed GET completes after Save -> must preserve m-new AND load m-other.
    releaseFirstGet()
    try await until { controller.isSaved("m-other") }
    XCTAssertTrue(controller.isSaved("m-new"), "Delayed GET must not undo a completed Save")

    // Now the server holds both m-other and m-new; hold GET #2 across Unsave of m-other.
    getResponse.withLock {
      $0 = #"[{"id":"s-other","messageId":"m-other"},{"id":"s-new","messageId":"m-new"},{"id":"s-third","messageId":"m-third"}]"#
    }
    let releaseSecondGet = server.hold(path: scopedPath)
    controller.load()
    try await until { server.requests.filter { $0.httpMethod == "GET" && $0.url?.path == scopedPath }.count == 2 }
    let removeMsg = Message(id: "m-other", role: "assistant", text: "Other", createdAt: "2026-12-01T00:00:00Z")
    controller.toggle(removeMsg, store: store, connected: true)
    try await until { !controller.isSaved("m-other") }
    releaseSecondGet()
    // Only the delayed response includes this third reply, so it must have been applied.
    try await until { controller.isSaved("m-third") }
    XCTAssertFalse(controller.isSaved("m-other"), "Delayed GET must not resurrect an unsaved reply")
    XCTAssertTrue(controller.isSaved("m-new"), "Unrelated saved reply stays saved")

    // Session switch clears state.
    controller.configure(api: api, botId: "kitchen", sessionId: "sess-2", connected: true)
    XCTAssertFalse(controller.isSaved("m-new"))
  }
}
