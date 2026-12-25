import XCTest
@testable import AgentInterface

/// The undo toast and what undoing each change does.
@MainActor final class UndoTests: RosterTestCase {
  func testUndoReversesOnlyTheLatestChangeOnce() throws {
    let ranch = try bot("ranch")
    var queue = UndoQueue()
    let first = UndoToast.pin(ranch, pinned: true)
    queue.show(first)
    let second = UndoToast.move(ranch, from: "yard", to: "Kitchen")
    queue.show(second)
    XCTAssertNil(queue.undo(first.id), "A replaced toast's undo lapsed")
    queue.expire(first.id)
    XCTAssertEqual(queue.current, second, "An older timer leaves the newer toast")
    XCTAssertEqual(queue.undo(second.id), .move(botId: "ranch", from: "yard"))
    XCTAssertNil(queue.undo(second.id), "Undo runs once")
    XCTAssertNil(queue.current)
    XCTAssertEqual(second.message, "Moved Ranch to Kitchen")
    XCTAssertEqual(UndoToast.move(ranch, from: "yard", to: nil).message, "Removed Ranch from its section")
    XCTAssertEqual(first.announcement, "Pinned Ranch. Undo is available for 5 seconds.")
  }

  func testUndoingAPinPutsTheAssistantBackOnlyIfItIsStillChanged() async throws {
    let store = AppStore()
    let json = #"{"user":{"id":"one","name":"One","email":"one@example.test"},"household":[],"preferences":{"presentation":"simple","theme":"system","favorites":[],"sections":[{"id":"yard","name":"Yard","botIds":[]}],"followBots":[]},"bots":[],"capabilities":{},"connection":{"connected":true},"csrfToken":null}"#
    store.bootstrap = try JSONDecoder().decode(Bootstrap.self, from: Data(json.utf8))
    // Unpinned from home; Undo pins it again.
    await store.undo(.pin(botId: "ranch", pinned: false))
    XCTAssertEqual(store.homePreferences?.favorites, ["ranch"])
    // Pinned from home, but already unpinned elsewhere: nothing to reverse.
    store.discardPreferenceChanges()
    await store.undo(.pin(botId: "ranch", pinned: true))
    XCTAssertEqual(store.homePreferences?.favorites, [])
    await store.undo(.move(botId: "ranch", from: "yard"))
    XCTAssertEqual(store.homeSectionId(of: "ranch"), "yard")
    XCTAssertEqual(store.homeSectionName("yard"), "Yard")
  }

  private func undoStore(_ server: FakeServer) throws -> AppStore {
    let store = AppStore(); store.api = server.api()
    let json = ##"{"user":{"id":"undo-\##(UUID().uuidString)","name":"One","email":"one@example.test"},"household":[],"preferences":{"presentation":"simple","theme":"system","favorites":[],"sections":[],"followBots":[]},"bots":[],"capabilities":{},"connection":{"connected":true},"csrfToken":null}"##
    store.bootstrap = try JSONDecoder().decode(Bootstrap.self, from: Data(json.utf8))
    return store
  }

  private func task(_ status: String, revision: Int?) throws -> TodayNativeTask {
    let number = revision.map { ",\"revision\":\($0)" } ?? ""
    return try JSONDecoder().decode(TodayNativeTask.self, from: Data(##"{"id":"t","botId":"b","title":"Fix the gate","status":"\##(status)"\##(number)}"##.utf8))
  }

  private func changes(_ server: FakeServer) throws -> [NSDictionary] {
    try zip(server.requests, server.bodies).filter { $0.0.httpMethod == "PATCH" }.map {
      try XCTUnwrap(JSONSerialization.jsonObject(with: $0.1) as? NSDictionary)
    }
  }

  func testUndoingMarkDoneReopensAndPutsTheEarlierStatusBack() async throws {
    let server = FakeServer()
    server.reply = .init(body: ##"{"task":{"id":"t","botId":"b","title":"Fix the gate","status":"working","revision":8}}"##)
    let store = try undoStore(server)
    let toast = try XCTUnwrap(UndoToast.markedDone(try task("needs_input", revision: 6), done: try task("done", revision: 7)))
    XCTAssertEqual(toast.message, "Marked done: Fix the gate")
    let failure = await store.undo(toast.change)
    XCTAssertNil(failure)
    XCTAssertEqual(try changes(server), [["revision": 7, "reopen": true], ["revision": 8, "status": "needs_input"]])
    XCTAssertNil(UndoToast.markedDone(try task("working", revision: 1), done: try task("done", revision: nil)))
  }

  func testUndoLeavesATaskSomeoneElseChangedAloneAndSaysSo() async throws {
    let server = FakeServer()
    server.reply = .init(status: 409, body: ##"{"error":"This task changed. Review the latest version."}"##)
    let failure = await (try undoStore(server)).undo(.markedDone(path: "/tasks/t", revision: 7, status: "needs_input"))
    XCTAssertEqual(failure, "Couldn’t undo. This task changed. Review the latest version.")
    XCTAssertEqual(try changes(server).count, 1)
  }

  func testUndoingARemovedSavedItemSavesItAgainOrSaysTheOriginalIsGone() async throws {
    let item = SavedItem(id: "s", botId: "b", kind: "session", sessionId: "chat", messageId: "m", offset: 200, title: "Soup recipe", createdAt: "2026-12-01T00:00:00Z")
    let server = FakeServer()
    server.reply = .init(body: ##"{"id":"s2","botId":"b","kind":"session","title":"Soup recipe","createdAt":"2026-12-01T00:00:00Z"}"##)
    let store = try undoStore(server)
    let saved = await store.undo(.removedSaved(item))
    XCTAssertNil(saved)
    XCTAssertEqual(server.lastRequest?.url?.path, "/api/saved")
    XCTAssertEqual(try server.lastJSON() as NSDictionary,
      ["botId": "b", "kind": "session", "sessionId": "chat", "messageId": "m", "title": "Soup recipe"],
      "The server finds the message again, so a stale page number is not sent")
    server.reply = .init(status: 404, body: ##"{"error":"The saved reply is no longer in this history page."}"##)
    let failure = await store.undo(.removedSaved(item))
    XCTAssertEqual(failure, "Couldn’t restore “Soup recipe”. The saved reply is no longer in this history page.")
  }

  // MARK: Toast

  func testTheUndoToastStaysLongerForVoiceOver() {
    XCTAssertEqual(UndoToast.duration(voiceOver: false), .seconds(5))
    XCTAssertEqual(UndoToast.duration(voiceOver: true), .seconds(10))
    let toast = UndoToast(message: "Pinned Ranch", change: .pin(botId: "b", pinned: true))
    XCTAssertEqual(toast.announcement(voiceOver: true), "Pinned Ranch. Undo is available for 10 seconds.")
    XCTAssertEqual(toast.announcement, "Pinned Ranch. Undo is available for 5 seconds.")
  }

  func testTheUndoToastSwipesAwayDownOrToEitherSide() {
    XCTAssertTrue(UndoToastView.dismisses(CGSize(width: 0, height: 50)))
    XCTAssertTrue(UndoToastView.dismisses(CGSize(width: -100, height: 0)))
    XCTAssertTrue(UndoToastView.dismisses(CGSize(width: 100, height: 0)))
    XCTAssertFalse(UndoToastView.dismisses(CGSize(width: 30, height: 20)), "A small nudge leaves it")
    XCTAssertFalse(UndoToastView.dismisses(CGSize(width: 0, height: -80)), "Up is toward the content, not away")
  }
}
