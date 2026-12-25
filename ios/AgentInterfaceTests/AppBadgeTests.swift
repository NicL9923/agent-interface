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
    let json = #"{"user":{"id":"one","name":"One","email":"one@example.test"},"household":[],"preferences":{"presentation":"simple","theme":"system","favorites":[],"sections":[],"followBots":[]},"bots":[{"id":"a","name":"A","model":"m","shared":true,"activity":"idle","unread":true,"lastMessage":{"text":"x","at":"2026-10-01T12:00:00Z"}},{"id":"b","name":"B","model":"m","shared":true,"activity":"waiting"},{"id":"c","name":"C","model":"m","shared":true,"activity":"idle"}],"capabilities":{},"connection":{"connected":true},"csrfToken":null}"#
    store.bootstrap = try JSONDecoder().decode(Bootstrap.self, from: Data(json.utf8))
    XCTAssertEqual(store.badgeCount, 2)
    store.sessionExpired = true
    XCTAssertEqual(store.badgeCount, 0)
  }
}
