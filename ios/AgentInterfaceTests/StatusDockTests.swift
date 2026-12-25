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
}
