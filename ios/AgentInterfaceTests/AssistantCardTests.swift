import XCTest
@testable import AgentInterface

/// The assistant's card: its words and the height its sheet opens at.
@MainActor final class AssistantCardTests: RosterTestCase {
  func testAssistantCardSheetFitsItsContent() {
    XCTAssertEqual(FittedSheet.detents(contentHeight: 300, available: 900), [.medium, .large], "Fits in the medium detent")
    XCTAssertEqual(FittedSheet.detents(contentHeight: 600, available: 900), [.height(676), .large], "Its own height")
    XCTAssertEqual(FittedSheet.detents(contentHeight: 900, available: 900), [.large])
    XCTAssertEqual(FittedSheet.detents(contentHeight: nil, available: 900), [.medium, .large], "Unmeasured on iOS 17")
  }

  func testAssistantCardRoleLineAndLastActivity() throws {
    let quiet = try bot("ranch")
    XCTAssertEqual(BotProfileView.roleLine(quiet), "Shared assistant")
    XCTAssertEqual(BotProfileView.lastActivity(quiet, now: Date()), "No messages yet")
    let now = Date(timeIntervalSince1970: 1_790_000_000)
    let recent = try bot("ranch", at: ISO8601DateFormatter().string(from: now.addingTimeInterval(-600)))
    XCTAssertEqual(BotProfileView.lastActivity(recent, now: now), "10 min ago")
  }

  func testProfileSheetOpensNearItsSizeAndIgnoresSmallRemeasures() {
    let estimate = FittedSheet.estimatedContentHeight(accessibilitySize: false)
    XCTAssertEqual(FittedSheet.detents(contentHeight: estimate, available: 932), [.height(736), .large],
      "A typical card opens at its own height, not at medium first")
    XCTAssertEqual(FittedSheet.detents(contentHeight: FittedSheet.estimatedContentHeight(accessibilitySize: true), available: 1366), [.large])
    XCTAssertEqual(FittedSheet.settled(current: 660, measured: 668), 660, "Rows settling by a few points keep the detent")
    XCTAssertEqual(FittedSheet.settled(current: 660, measured: 720), 720, "A real difference refits")
    XCTAssertEqual(FittedSheet.settled(current: nil, measured: 640), 640)
  }
}
