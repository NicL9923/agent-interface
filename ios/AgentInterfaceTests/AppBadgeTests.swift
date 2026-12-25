import XCTest
@testable import AgentInterface

/// The app icon's badge.
@MainActor final class AppBadgeTests: RosterTestCase {
  func testBadgeCountsEachUnreadOrDecidingAssistantOnce() throws {
    let bots = try [bot("a", unread: true), bot("b", activity: "waiting"), bot("c", activity: "blocked", unread: true),
      bot("d", activity: "working"), bot("e")]
    XCTAssertEqual(AppBadge.count(bots: bots, unread: { $0.unread == true }, deciding: { AppBadge.deciding($0.activity) }), 3)
    XCTAssertEqual(AppBadge.count(bots: [], unread: { _ in true }, deciding: { _ in true }), 0)
  }

  func testStoreBadgeUsesHomesUnreadRuleAndClearsWhenSignedOut() throws {
    let store = AppStore()
    var unread = fixtureBot("a", lastMessage: LastMessage(text: "x", at: "2026-10-01T12:00:00Z"))
    unread.unread = true
    store.bootstrap = try minimalBootstrap(bots: [unread, fixtureBot("b", activity: .waiting), fixtureBot("c")])
    XCTAssertEqual(store.badgeCount, 2)
    store.sessionExpired = true
    XCTAssertEqual(store.badgeCount, 0)
  }
}
