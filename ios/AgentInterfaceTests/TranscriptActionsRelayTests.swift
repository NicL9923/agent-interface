import XCTest
@testable import AgentInterface

/// Row actions reach the conversation through one identity, so refilling them renders nothing.
@MainActor final class TranscriptActionsRelayTests: XCTestCase {
  func testActionsRelayComparesByIdentitySoRefillingItNeverChangesIt() {
    let relay = TranscriptActionsRelay()
    let copy = relay
    XCTAssertEqual(relay, copy, "A copy shares the box, so the environment sees no change")
    XCTAssertNotEqual(relay, TranscriptActionsRelay(), "Another conversation's relay is a different value")

    relay.box.scrollTranscript = { _ in }
    XCTAssertEqual(relay, copy, "Refilling the closures in place keeps the relay equal")
  }

  func testActionsRelayForwardsToTheClosuresSetAfterItWasHandedOut() {
    let relay = TranscriptActionsRelay()
    let handedOut = relay.openReplyFile
    let opened = Recorder(), scrolled = Recorder()
    relay.box.openReplyFile = { opened.values.append($0 ?? "all") }
    relay.box.scrollTranscript = { scrolled.values.append($0) }

    handedOut("file-1")
    relay.scrollTranscript("answers-q1")
    // A later render refills the box; the closure already in the environment follows it.
    relay.box.openReplyFile = { opened.values.append("next:" + ($0 ?? "all")) }
    handedOut(nil)

    XCTAssertEqual(opened.values, ["file-1", "next:all"])
    XCTAssertEqual(scrolled.values, ["answers-q1"])
  }

  func testAnEmptyRelayDoesNothing() {
    let relay = TranscriptActionsRelay()
    relay.openReplyFile("file-1")
    relay.scrollTranscript("answers-q1")
    XCTAssertNil(relay.box.openReplyFile, "Outside a conversation the actions are no-ops, as the old defaults were")
  }
}

/// Records what a relayed action was called with.
@MainActor private final class Recorder {
  var values: [String] = []
}
