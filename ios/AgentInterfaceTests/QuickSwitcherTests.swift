import XCTest
@testable import AgentInterface

/// The quick switcher's list and keyboard highlight.
@MainActor final class QuickSwitcherTests: RosterTestCase {
  func testQuickSwitcherListsPinnedAssistantsFirstThenGroupChatsThenMatchingViews() throws {
    let bots = try [bot("alpha"), bot("kitchen"), bot("ranch")]
    let rooms = [room("quiet", "Quiet room"), room("supper", "Supper planning", at: "2026-10-31T10:00:00Z")]
    let all = QuickSwitch.entries(query: "", bots: bots, pinned: ["ranch", "kitchen"], rooms: rooms)
    XCTAssertEqual(all.map(\.target), [.bot("ranch"), .bot("kitchen"), .bot("alpha"), .room("supper"), .room("quiet"), .today, .search, .outputs, .lists, .usage, .settings])
    XCTAssertEqual(QuickSwitch.entries(query: "kit", bots: bots, pinned: []).map(\.target), [.bot("kitchen")])
    XCTAssertEqual(QuickSwitch.entries(query: "supper", bots: bots, pinned: [], rooms: rooms).map(\.target), [.room("supper")])
    XCTAssertEqual(QuickSwitch.entries(query: "settings", bots: bots, pinned: []).map(\.target), [.settings])
    XCTAssertEqual(QuickSwitch.entries(query: "usage", bots: bots, pinned: []).map(\.target), [.usage])
    XCTAssertEqual(QuickSwitch.entries(query: "zzz", bots: bots, pinned: []), [])
  }

  func testArrowKeysMoveTheHighlightAndReturnOpensIt() {
    let entries = QuickSwitch.places
    XCTAssertEqual(QuickSwitch.active(entries, highlighted: nil)?.target, .today, "Nothing highlighted opens the first")
    let down = QuickSwitch.moved(entries, from: nil, by: 1)
    XCTAssertEqual(down, .search)
    XCTAssertEqual(QuickSwitch.active(entries, highlighted: down)?.target, .search)
    XCTAssertEqual(QuickSwitch.moved(entries, from: .today, by: -1), .today, "Up stops at the top")
    XCTAssertEqual(QuickSwitch.moved(entries, from: .settings, by: 1), .settings, "Down stops at the bottom")
    XCTAssertEqual(QuickSwitch.active(entries, highlighted: .bot("gone"))?.target, .today, "A highlight filtered away falls back to the first")
    XCTAssertNil(QuickSwitch.moved([], from: nil, by: 1))
  }
}
