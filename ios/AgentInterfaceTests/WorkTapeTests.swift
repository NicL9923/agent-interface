import XCTest
@testable import AgentInterface

/// Mirrors `src/app/work-tape.ts`, `src/app/WorkTape.tsx`, and Composer Stop/Send/Queue rules.
final class WorkTapeTests: XCTestCase {
  private func call(_ id: String, _ name: String = "web_search", status: String = "completed") -> ToolCall {
    ToolCall(id: id, name: name, status: status)
  }

  func testFoldsEarlierStepsBeyondTwelveKeepingNewestLast() {
    XCTAssertEqual(WorkTape.steps([]), WorkTape.Steps(shown: [], folded: 0))

    let exact = (1...12).map { call("c\($0)") }
    XCTAssertEqual(WorkTape.steps(exact), WorkTape.Steps(shown: exact, folded: 0))

    let overflow = (1...15).map { call("c\($0)") }
    let folded = WorkTape.steps(overflow)
    XCTAssertEqual(folded.folded, 3)
    XCTAssertEqual(folded.shown.map(\.id), (4...15).map { "c\($0)" })
  }

  func testMapsToolNamesToMatchingSFSymbols() {
    let cases: [(String, String)] = [
      ("computer_click", "desktopcomputer"),
      ("browser_navigate", "desktopcomputer"),
      ("mcp__computer__computer_screenshot", "desktopcomputer"),
      ("web_search", "magnifyingglass"),
      ("grep", "magnifyingglass"),
      ("terminal", "terminal"),
      ("execute_code", "terminal"),
      ("read_file", "doc.text"),
      ("skill_view", "doc.text"),
      ("write_file", "pencil"),
      ("patch", "pencil"),
      ("delegate_task", "cpu"),
      ("subagent_run", "cpu"),
      ("AgentHelper", "cpu"),
      ("send_message", "sparkles"),
      ("", "sparkles"),
    ]
    for (tool, symbol) in cases {
      XCTAssertEqual(WorkTape.glyph(for: tool), symbol, tool)
    }
  }

  func testFormatsScreenReaderLabelsForEachStepStatus() {
    XCTAssertEqual(WorkTape.stepAccessibilityLabel(call("1", "web_search", status: "completed")), "web_search, done")
    XCTAssertEqual(WorkTape.stepAccessibilityLabel(call("2", "terminal", status: "failed")), "terminal, failed")
    XCTAssertEqual(WorkTape.stepAccessibilityLabel(call("3", "browser_navigate", status: "running")), "browser_navigate, running")
    XCTAssertEqual(WorkTape.tapeAccessibilityLabel(count: 1), "1 step so far")
    XCTAssertEqual(WorkTape.tapeAccessibilityLabel(count: 4), "4 steps so far")
    XCTAssertEqual(WorkTape.foldedAccessibilityLabel(count: 1), "1 earlier step")
    XCTAssertEqual(WorkTape.foldedAccessibilityLabel(count: 3), "3 earlier steps")
  }

  func testComposerControlsKeepStopVisibleAlongsideSendAndAlignQueueWording() {
    XCTAssertTrue(ComposerControls.stopOnly(active: true, sending: false, hasContent: false))
    XCTAssertFalse(ComposerControls.showStopAlongsideSend(active: true, sending: false, hasContent: false))

    XCTAssertFalse(ComposerControls.stopOnly(active: true, sending: false, hasContent: true))
    XCTAssertTrue(ComposerControls.showStopAlongsideSend(active: true, sending: false, hasContent: true))

    XCTAssertFalse(ComposerControls.stopOnly(active: true, sending: true, hasContent: false))
    XCTAssertFalse(ComposerControls.showStopAlongsideSend(active: true, sending: true, hasContent: true))

    XCTAssertTrue(ComposerControls.queueOnlyActive(active: true, supportsSteering: false, supportsQueue: true))
    XCTAssertFalse(ComposerControls.queueOnlyActive(active: true, supportsSteering: true, supportsQueue: true))
    XCTAssertFalse(ComposerControls.queueOnlyActive(active: false, supportsSteering: false, supportsQueue: true))

    XCTAssertEqual(
      ComposerControls.placeholder(sendingDraft: false, waiting: nil, active: true, queueOnlyActive: true),
      "Queue for next turn…"
    )
    XCTAssertEqual(
      ComposerControls.placeholder(sendingDraft: false, waiting: nil, active: true, queueOnlyActive: false),
      "Guide…"
    )
    XCTAssertEqual(
      ComposerControls.placeholder(sendingDraft: false, waiting: nil, active: false, queueOnlyActive: false),
      "Message…"
    )

    XCTAssertEqual(
      ComposerControls.primaryActionLabel(stopOnly: false, active: true, queueOnlyActive: true),
      "Queue message"
    )
    XCTAssertEqual(
      ComposerControls.primaryActionLabel(stopOnly: false, active: true, queueOnlyActive: false),
      "Send guidance"
    )
    XCTAssertEqual(
      ComposerControls.primaryActionLabel(stopOnly: true, active: true, queueOnlyActive: true),
      "Stop response"
    )
  }
}
