import Observation
import XCTest
@testable import AgentInterface

/// The same reorder targets and queue helpers as `QueuePanel` on the web (tests/queue-panel-ui.test.ts).
@MainActor final class MessageQueueTests: XCTestCase {
  func testMovingOnePlaceNamesTheMessageToGoInFrontOf() {
    let control = MessageQueueController()
    control.items = ["a", "b", "c"].map { QueuedMessage(id: $0, text: "Message \($0)") }
    XCTAssertEqual(control.before(moving: 1, up: true), "a", "Up goes in front of the one above")
    XCTAssertEqual(control.before(moving: 0, up: false), "c", "Down goes in front of the one two below")
    XCTAssertNil(control.before(moving: 1, up: false), "Down from second to last goes to the end")
  }
  func testReorderAlwaysSendsBeforeItemIdEvenWhenNull() throws {
    let encoded = { (value: QueueReorder) in try JSONSerialization.jsonObject(with: JSONEncoder().encode(value)) as? [String: Any] ?? [:] }
    XCTAssertTrue(try encoded(QueueReorder(beforeItemId: nil))["beforeItemId"] is NSNull)
    XCTAssertEqual(try encoded(QueueReorder(beforeItemId: "a"))["beforeItemId"] as? String, "a")
  }
  func testLongTextAndAttachmentClassificationMatchWeb() {
    XCTAssertFalse(MessageQueueRules.isLongText("Short follow-up"))
    XCTAssertFalse(MessageQueueRules.isLongText("Line one\nLine two"))
    XCTAssertTrue(MessageQueueRules.isLongText("Line one\nLine two\nLine three"))
    XCTAssertTrue(MessageQueueRules.isLongText(String(repeating: "a", count: MessageQueueRules.longTextCharacters + 1)))

    XCTAssertEqual(MessageQueueRules.attachmentSymbol(for: "image/png"), "photo")
    XCTAssertEqual(MessageQueueRules.attachmentSymbol(for: "video/mp4"), "film")
    XCTAssertEqual(MessageQueueRules.attachmentSymbol(for: "audio/mpeg"), "waveform")
    XCTAssertEqual(MessageQueueRules.attachmentSymbol(for: "application/pdf"), "doc.text")
    XCTAssertEqual(MessageQueueRules.attachmentSymbol(for: "text/plain"), "doc.text")
    XCTAssertEqual(MessageQueueRules.attachmentSymbol(for: "application/octet-stream"), "paperclip")

    XCTAssertEqual(MessageQueueRules.attachmentKind(for: "image/jpeg"), "Image")
    XCTAssertEqual(MessageQueueRules.attachmentKind(for: "application/pdf"), "PDF")
    XCTAssertEqual(MessageQueueRules.attachmentKind(for: "text/markdown"), "Text")
    XCTAssertEqual(MessageQueueRules.attachmentKind(for: "application/zip"), "File")
  }
  nonisolated private static func makeClearAllServer() -> FakeServer {
    final class Remaining: @unchecked Sendable {
      private let lock = NSLock()
      private var ids = ["a", "b", "c"]
      func remove(_ id: String) -> [String] {
        lock.withLock {
          ids.removeAll { $0 == id }
          return ids
        }
      }
    }
    let remaining = Remaining()
    return FakeServer { request in
      guard request.httpMethod == "DELETE", let id = request.url?.lastPathComponent else {
        return FakeServer.Reply(status: 404, body: #"{"error":"not found"}"#)
      }
      if id == "a" {
        // First item started running before Clear all reached it.
        return FakeServer.Reply(status: 409, body: #"{"error":"Queue item is running."}"#)
      }
      let next = remaining.remove(id)
      let json = next.map { #"{"id":"\#($0)","text":"Message \#($0)"}"# }.joined(separator: ",")
      return FakeServer.Reply(status: 200, body: #"{"items":[\#(json)]}"#)
    }
  }
  func testClearAllCancelsBackToFrontAndSkipsAlreadyStartedItems() async {
    let server = Self.makeClearAllServer()
    let control = MessageQueueController()
    control.items = ["a", "b", "c"].map { QueuedMessage(id: $0, text: "Message \($0)") }
    let ok = await control.clearAll(server.api(), botId: "ranch")
    XCTAssertTrue(ok)
    XCTAssertEqual(server.requests.compactMap { $0.url?.lastPathComponent }, ["c", "b", "a"])
    XCTAssertEqual(control.items.map(\.id), ["a"])
    XCTAssertNil(control.error)
  }
  func testClearAllAndResumeLeaveAnotherMembersPrivateMessage() async throws {
    let decoded = try JSONDecoder().decode(
      BotQueue.self,
      from: Data(#"{"items":[{"id":"a","text":"Mine"},{"id":"b","text":"Private","restricted":true}]}"#.utf8))
    XCTAssertEqual(MessageQueueRules.changeable(decoded.items).map(\.id), ["a"])
    XCTAssertEqual(MessageQueueRules.clearTitle(decoded.items), "Clear 1 queued message?")
    let server = FakeServer { _ in
      FakeServer.Reply(status: 200, body: #"{"items":[{"id":"b","text":"Private","restricted":true}]}"#)
    }
    let control = MessageQueueController()
    control.items = decoded.items
    let ok = await control.clearAll(server.api(), botId: "ranch")
    XCTAssertTrue(ok)
    XCTAssertEqual(server.requests.compactMap { $0.url?.lastPathComponent }, ["a"])
    XCTAssertEqual(control.items.map(\.id), ["b"])
  }
  func testMoveQueuedMessageToDraftAppendsTextAndDeduplicatesAttachments() {
    let store = AppStore()
    store.selectedBotId = "ranch"
    store.draftReady = true
    let existingFile = FileRef(id: "f1", name: "photo.png", mime: "image/png")
    let addedFile = FileRef(id: "f2", name: "notes.pdf", mime: "application/pdf")
    store.draft = Draft(text: "Existing draft", attachments: [existingFile])
    let item = QueuedMessage(id: "q1", text: "Queued follow-up", attachments: [existingFile, addedFile])

    let skipped = store.moveQueuedMessageToDraft(item)
    XCTAssertEqual(skipped, 0)
    XCTAssertEqual(store.draft.text, "Existing draft\n\nQueued follow-up")
    XCTAssertEqual(store.draft.attachments.map(\.id), ["f1", "f2"])
  }
  func testPausedQueueSaysWhyAndClearsOnceSent() async {
    let server = FakeServer { request in
      let items = #"[{"id":"a","text":"Message a"}]"#
      return request.httpMethod == "POST"
        ? FakeServer.Reply(status: 200, body: #"{"items":[]}"#)
        : FakeServer.Reply(status: 200, body: #"{"items":\#(items),"paused":"failures"}"#)
    }
    let control = MessageQueueController()
    let api = server.api()
    await control.load(api, botId: "ranch")
    XCTAssertEqual(MessageQueueRules.pausedText(control.paused), "Paused because the last two replies failed.")
    await control.change(api, botId: "ranch", done: "Sending the message now.") { try await api.sendQueuedNow("ranch", "a") }
    XCTAssertNil(control.paused)
    XCTAssertEqual(server.requests.last?.url?.lastPathComponent, "send-now")
  }
  func testPauseAndSendWordsMatchWeb() {
    XCTAssertNil(MessageQueueRules.pausedText(nil))
    XCTAssertEqual(MessageQueueRules.pausedText("interrupted"), "Paused because the last reply was interrupted.")
    XCTAssertEqual(MessageQueueRules.pausedText("something-newer"), "Paused.")
    XCTAssertEqual(MessageQueueRules.sendLabel(active: false, alreadyNext: false), "Send now")
    XCTAssertEqual(MessageQueueRules.sendLabel(active: true, alreadyNext: false), "Send next")
    XCTAssertEqual(MessageQueueRules.sendLabel(active: true, alreadyNext: true), "Next up")
  }

  func testReconcileEditPreservesDirtyEditWhenItemLeavesQueue() {
    let dirty = QueuedEditState(id: "a", original: "Original", draft: "Rewritten")
    let kept = MessageQueueRules.reconcileEdit(dirty, items: [QueuedMessage(id: "a", text: "Original")])
    XCTAssertEqual(kept.editing, dirty)
    XCTAssertNil(kept.unsaved)

    let lost = MessageQueueRules.reconcileEdit(dirty, items: [])
    XCTAssertNil(lost.editing)
    XCTAssertEqual(lost.unsaved, dirty)

    let clean = QueuedEditState(id: "a", original: "Original", draft: "Original")
    let closed = MessageQueueRules.reconcileEdit(clean, items: [])
    XCTAssertNil(closed.editing)
    XCTAssertNil(closed.unsaved)
  }

  func testAnUnchangedQueuePollNotifiesNoObserver() async {
    let server = FakeServer()
    server.reply = .init(body: #"{"items":[{"id":"q1","text":"Feed the horses"}]}"#)
    let control = MessageQueueController()
    let api = server.api()
    await control.load(api, botId: "ranch")
    XCTAssertEqual(control.items.map(\.id), ["q1"])

    let changes = ChangeCount()
    withObservationTracking { _ = control.items } onChange: { changes.bump() }
    await control.load(api, botId: "ranch")
    XCTAssertEqual(changes.value, 0, "The same queue every three seconds must not render the composer")

    server.reply = .init(body: #"{"items":[]}"#)
    let afterChange = ChangeCount()
    withObservationTracking { _ = control.items } onChange: { afterChange.bump() }
    await control.load(api, botId: "ranch")
    XCTAssertEqual(afterChange.value, 1, "A queue that did change still shows")
    XCTAssertTrue(control.items.isEmpty)
  }

  func testDelayedPollNeverOverwritesCompletedMutationOrNewerRead() async {
    let gate = ReadGate()
    let server = FakeServer { request in
      if request.httpMethod == "PATCH" {
        return FakeServer.Reply(
          status: 200,
          body: #"{"items":[{"id":"q1","text":"Saved","editRevision":2}],"paused":null}"#
        )
      }
      if request.url?.path.hasSuffix("/queue") == true {
        let count = gate.nextPoll()
        if count == 1 {
          await gate.waitForRelease()
          return FakeServer.Reply(
            status: 200,
            body: #"{"items":[{"id":"q1","text":"Before","editRevision":1}],"paused":"interrupted"}"#
          )
        }
        return FakeServer.Reply(
          status: 200,
          body: #"{"items":[{"id":"q1","text":"Latest","editRevision":3}]}"#
        )
      }
      return FakeServer.Reply(status: 404, body: #"{"error":"not found"}"#)
    }
    let control = MessageQueueController()
    let api = server.api()
    let stalePoll = Task { await control.load(api, botId: "ranch") }
    await gate.waitUntilStarted()
    let ok = await control.change(api, botId: "ranch", done: "Saved.") {
      try await api.editQueued("ranch", "q1", text: "Saved", expectedRevision: 1)
    }
    XCTAssertTrue(ok)
    XCTAssertEqual(control.items.first?.text, "Saved")
    gate.release()
    await stalePoll.value
    XCTAssertEqual(control.items.first?.text, "Saved", "Delayed poll must not restore old instructions")
    XCTAssertNil(control.paused)

    await control.load(api, botId: "ranch")
    XCTAssertEqual(control.items.first?.text, "Latest")
  }

  func testQueueItemConflictIsDistinctFromAlreadyStartedAndUpdatesQueue() async {
    let conflictBody = """
      {"error":"This queued message was edited by someone else.","code":"queue_item_conflict","item":{"id":"q1","text":"Other edit","editRevision":2},"items":[{"id":"q1","text":"Other edit","editRevision":2}]}
      """
    let server = FakeServer { request in
      request.httpMethod == "PATCH"
        ? FakeServer.Reply(status: 409, body: conflictBody)
        : FakeServer.Reply(status: 200, body: #"{"items":[{"id":"q1","text":"Other edit","editRevision":2}]}"#)
    }
    let control = MessageQueueController()
    control.items = [QueuedMessage(id: "q1", text: "Original", editRevision: 1)]
    var seenConflict: QueueEditConflictBody?
    let ok = await control.change(
      server.api(),
      botId: "ranch",
      done: "Saved.",
      onConflict: { seenConflict = $0 }
    ) {
      try await server.api().editQueued("ranch", "q1", text: "My edit", expectedRevision: 1)
    }
    XCTAssertFalse(ok)
    XCTAssertEqual(control.error, MessageQueueRules.editConflictNotice)
    XCTAssertNotEqual(control.error, MessageQueueController.started)
    XCTAssertEqual(seenConflict?.item?.text, "Other edit")
    XCTAssertEqual(control.items.first?.text, "Other edit")
    XCTAssertEqual(control.items.first?.editRevision, 2)
  }

  func testQueueItemConflictWithoutItemsDropsCallbackAfterBindChange() async {
    let gate = ReadGate()
    let conflictBody = """
      {"error":"This queued message was edited by someone else.","code":"queue_item_conflict","item":{"id":"q1","text":"Other edit","editRevision":2}}
      """
    let server = FakeServer { request in
      if request.httpMethod == "PATCH" {
        return FakeServer.Reply(status: 409, body: conflictBody)
      }
      _ = gate.nextPoll()
      await gate.waitForRelease()
      return FakeServer.Reply(status: 200, body: #"{"items":[{"id":"q1","text":"Other edit","editRevision":2}]}"#)
    }
    let control = MessageQueueController()
    control.bind(scope: "scope-1", botId: "ranch")
    control.items = [QueuedMessage(id: "q1", text: "Original", editRevision: 1)]
    let api = server.api()
    let conflicts = ChangeCount()
    let changeTask = Task {
      await control.change(
        api,
        botId: "ranch",
        scope: "scope-1",
        done: "Saved.",
        onConflict: { _ in conflicts.bump() }
      ) {
        try await api.editQueued("ranch", "q1", text: "My edit", expectedRevision: 1)
      }
    }
    await gate.waitUntilStarted()
    control.bind(scope: "scope-2", botId: "other")
    gate.release()
    let ok = await changeTask.value
    XCTAssertFalse(ok)
    XCTAssertEqual(conflicts.value, 0, "Conflict callback must not fire after chat or account switch")
    XCTAssertEqual(control.scope, "scope-2")
    XCTAssertEqual(control.botId, "other")
    XCTAssertTrue(control.items.isEmpty)
    XCTAssertNil(control.error)
  }

  func testClearAllRejectsStaleTargets() async {
    let server = FakeServer()
    let control = MessageQueueController()
    control.items = [
      QueuedMessage(id: "a", text: "A", editRevision: 1),
      QueuedMessage(id: "b", text: "B", editRevision: 1),
      QueuedMessage(id: "c", text: "C", editRevision: 1),
    ]
    let captured = MessageQueueRules.clearTargets(control.items)
    control.items = [
      QueuedMessage(id: "b", text: "B", editRevision: 1),
      QueuedMessage(id: "c", text: "C", editRevision: 1),
      QueuedMessage(id: "d", text: "D", editRevision: 1),
    ]
    let ok = await control.clearAll(server.api(), botId: "ranch", expectedTargets: captured)
    XCTAssertFalse(ok)
    XCTAssertTrue(server.requests.isEmpty, "Must not delete when queue changed after confirmation")
  }

  func testDraftsSurviveRowSwitchAndTypingDuringSave() {
    let rowA = QueuedEditState(id: "a", original: "Orig A", draft: "Dirty A", baseRevision: 1)
    let rowB = QueuedEditState(id: "b", original: "Orig B", draft: "Orig B", baseRevision: 1)
    let reconciled = MessageQueueRules.reconcileDrafts(
      ["a": rowA, "b": rowB],
      activeId: "b",
      items: [QueuedMessage(id: "a", text: "Orig A"), QueuedMessage(id: "b", text: "Orig B")]
    )
    XCTAssertEqual(reconciled.drafts["a"]?.draft, "Dirty A")
    XCTAssertEqual(reconciled.activeId, "b")

    let typedMore = QueuedEditState(id: "a", original: "Orig A", draft: "Submitted and more", baseRevision: 1)
    let kept = MessageQueueRules.finishSave(
      typedMore,
      submittedDraft: "Submitted",
      savedText: "Submitted",
      savedRevision: 2
    )
    XCTAssertEqual(kept?.draft, "Submitted and more")
    XCTAssertEqual(kept?.original, "Submitted")
    XCTAssertEqual(kept?.baseRevision, 2)

    let unchanged = QueuedEditState(id: "a", original: "Orig A", draft: "Submitted", baseRevision: 1)
    XCTAssertNil(
      MessageQueueRules.finishSave(
        unchanged,
        submittedDraft: "Submitted",
        savedText: "Submitted",
        savedRevision: 2
      )
    )
  }

  func testRoutineCreateAttemptKeyStaysStableForIdenticalPayload() {
    var a = Routine.empty(botId: "ranch")
    a.name = "Morning"
    a.prompt = "Check"
    a.schedule = "every 1h"
    var b = a
    XCTAssertEqual(RoutineCreateAttempt.key(for: a), RoutineCreateAttempt.key(for: b))
    a.roomIds = nil
    b.roomIds = []
    XCTAssertEqual(RoutineCreateAttempt.key(for: a), RoutineCreateAttempt.key(for: b))
    a.roomIds = ["yard", "porch"]
    b.roomIds = ["porch", "yard"]
    XCTAssertEqual(RoutineCreateAttempt.key(for: a), RoutineCreateAttempt.key(for: b))
    b.name = "Evening"
    XCTAssertNotEqual(RoutineCreateAttempt.key(for: a), RoutineCreateAttempt.key(for: b))
  }
}

private final class ReadGate: @unchecked Sendable {
  private let lock = NSLock()
  private var polls = 0
  private var startedCont: CheckedContinuation<Void, Never>?
  private var releaseCont: CheckedContinuation<Void, Never>?
  private var started = false
  private var released = false

  func nextPoll() -> Int {
    lock.withLock {
      polls += 1
      return polls
    }
  }
  func waitUntilStarted() async {
    await withCheckedContinuation { cont in
      lock.withLock {
        if started { cont.resume() } else { startedCont = cont }
      }
    }
  }
  func waitForRelease() async {
    await withCheckedContinuation { cont in
      lock.withLock {
        started = true
        startedCont?.resume()
        startedCont = nil
        if released { cont.resume() } else { releaseCont = cont }
      }
    }
  }
  func release() {
    lock.withLock {
      released = true
      releaseCont?.resume()
      releaseCont = nil
    }
  }
}

/// Counts observation callbacks, which arrive off the test's actor.
private final class ChangeCount: @unchecked Sendable {
  private let lock = NSLock()
  private var count = 0
  var value: Int { lock.withLock { count } }
  func bump() { lock.withLock { count += 1 } }
}
