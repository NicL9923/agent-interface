import UIKit
import XCTest
@testable import AgentInterface

/// Up and Down bring back the person's own earlier prompts.
@MainActor final class PromptRecallTests: XCTestCase {
  private func message(_ json: String) throws -> Message { try JSONDecoder().decode(Message.self, from: Data(json.utf8)) }

  func testRecallListsOnlyThisPersonsOwnMessagesNewestFirstWithoutRepeats() throws {
    let messages = try [
      #"{"id":"1","role":"user","text":"Check the hay","sender":{"id":"me","name":"Me"}}"#,
      #"{"id":"2","role":"assistant","text":"Done"}"#,
      #"{"id":"3","role":"user","text":"From my spouse","sender":{"id":"spouse","name":"Spouse"}}"#,
      #"{"id":"4","role":"user","text":"Water the garden","sender":{"id":"me","name":"Me"}}"#,
      #"{"id":"5","role":"user","text":"Water the garden","sender":{"id":"me","name":"Me"}}"#,
      #"{"id":"6","role":"user","text":"Scheduled job handoff: hay","origin":{"kind":"scheduled","visibility":"activity"}}"#,
      #"{"id":"7","role":"user","text":"   "}"#,
      #"{"id":"8","role":"user","text":"Personal chat note"}"#,
    ].map(message)
    XCTAssertEqual(PromptRecall.ownMessages(messages, userId: "me", othersCanWrite: false, ownRows: []),
      ["Personal chat note", "Water the garden", "Check the hay"], "In a private chat a no-sender row is the person's own")
  }

  func testRecallInASharedChatSkipsANoSenderRowUnlessItIsThisPersonsOwnSend() throws {
    let messages = try [
      #"{"id":"1","role":"user","text":"Check the hay","sender":{"id":"me","name":"Me"}}"#,
      #"{"id":"2","role":"user","text":"With no sender"}"#,
      #"{"id":"3","role":"user","text":"My queued send"}"#,
      #"{"id":"4","role":"user","text":"From my spouse","sender":{"id":"spouse","name":"Spouse"}}"#,
    ].map(message)
    XCTAssertEqual(PromptRecall.ownMessages(messages, userId: "me", othersCanWrite: true, ownRows: []), ["Check the hay"],
      "Another member's no-sender message is never recalled as this person's, as on the web")
    XCTAssertEqual(PromptRecall.ownMessages(messages, userId: "me", othersCanWrite: true, ownRows: ["3"]), ["My queued send", "Check the hay"],
      "A no-sender row recorded as this person's own send is recalled")
  }

  func testUpStepsBackFromAnEmptyComposerAndDownReturnsToTheEmptyDraft() {
    var recall = PromptRecall()
    var reads = 0
    let history = { reads += 1; return ["Newest", "Middle", "Oldest"] }
    XCTAssertEqual(recall.arrow(up: true, text: "", messages: history), "Newest")
    XCTAssertEqual(recall.arrow(up: true, text: "Newest", messages: history), "Middle")
    XCTAssertEqual(recall.arrow(up: true, text: "Middle", messages: history), "Oldest")
    XCTAssertEqual(recall.arrow(up: true, text: "Oldest", messages: history), "Oldest", "The oldest stays; the key is still taken")
    XCTAssertEqual(reads, 1, "History is read once, when recall starts")
    XCTAssertEqual(recall.arrow(up: false, text: "Oldest", messages: history), "Middle")
    XCTAssertEqual(recall.arrow(up: false, text: "Middle", messages: history), "Newest")
    XCTAssertEqual(recall.arrow(up: false, text: "Newest", messages: history), "", "Past the newest is the empty draft")
    XCTAssertFalse(recall.recalling)
    XCTAssertNil(recall.arrow(up: false, text: "", messages: history), "Down outside recall moves the cursor")
  }

  func testArrowsMoveTheCursorInADraftOrAfterTheRecalledTextIsEdited() {
    var recall = PromptRecall()
    XCTAssertNil(recall.arrow(up: true, text: "My draft", messages: { ["Earlier"] }), "A draft is never replaced")
    XCTAssertNil(recall.arrow(up: true, text: "", messages: { [] }), "Nothing to recall")
    XCTAssertEqual(recall.arrow(up: true, text: "", messages: { ["Earlier", "Older"] }), "Earlier")
    XCTAssertNil(recall.arrow(up: true, text: "Earlier, edited", messages: { ["Earlier", "Older"] }), "Editing keeps the text and ends recall")
    XCTAssertFalse(recall.recalling)
  }

  func testOnlyPlainArrowsOutsideCompositionRecall() {
    XCTAssertEqual(ComposerUITextView.recallArrow(.keyboardUpArrow, [], composing: false), true)
    XCTAssertEqual(ComposerUITextView.recallArrow(.keyboardDownArrow, [], composing: false), false)
    XCTAssertNil(ComposerUITextView.recallArrow(.keyboardUpArrow, .shift, composing: false), "Shift-Up selects")
    XCTAssertNil(ComposerUITextView.recallArrow(.keyboardUpArrow, .command, composing: false), "Cmd-Up jumps")
    XCTAssertNil(ComposerUITextView.recallArrow(.keyboardUpArrow, [], composing: true), "Arrows pick a candidate while composing")
    XCTAssertNil(ComposerUITextView.recallArrow(.keyboardLeftArrow, [], composing: false))
  }

  func testRecallCannotChangeADraftWhoseSendIsInFlight() throws {
    let store = AppStore()
    store.selectedBotId = "ranch"
    store.draftReady = true
    store.draft = Draft(text: "Sent words")
    store.pendings["ranch"] = PendingSubmission(requestId: "r1", botId: "ranch", text: "Sent words", attachments: [],
      reviewedInterruption: false, draftBaseRevision: 0)
    store.sendingRequests[store.selectedBotId ?? "bot"] = "test-request"
    XCTAssertTrue(store.sendingDraft)
    store.editComposer { $0.text = "Recalled words" }
    XCTAssertEqual(store.draft.text, "Sent words", "The sent copy stays as it was sent")
  }
}
