import UserNotifications
import XCTest
@testable import AgentInterface

@MainActor final class NotificationActionTests: XCTestCase {
  func testCategoriesAskForUnlockAndKeepRepliesForReview() throws {
    let categories = Dictionary(uniqueKeysWithValues: NotificationActions.categories.map { ($0.identifier, $0) })
    XCTAssertEqual(Set(categories.keys), ["REPLY"])
    let reply = try XCTUnwrap(categories["REPLY"]?.actions.first as? UNTextInputNotificationAction)
    XCTAssertEqual([reply.identifier, reply.title], ["REPLY", "Reply"])
    XCTAssertTrue(reply.options.contains(.foreground), "The reply is reviewed in the app, never sent unseen")
  }

  func testLaunchRegistersTheCategories() async {
    // The test host is the app, so its launch already ran.
    let registered = await UNUserNotificationCenter.current().notificationCategories()
    XCTAssertTrue(Set(registered.map(\.identifier)).isSuperset(of: ["REPLY"]))
  }

  func testAccountMarkerMatchesTheServer() {
    // `accountMarker("one")` in src/server/apns.ts.
    XCTAssertEqual(NotificationActions.accountMarker("one"), "e4081c9638bd1ba7")
    XCTAssertNotEqual(NotificationActions.accountMarker("two"), NotificationActions.accountMarker("one"))
  }

  /// On a shared iPad, what is still shown after the account changes is only the new account's.
  func testAnAccountChangeLeavesOnlyTheSignedInAccountsNotifications() {
    let one = NotificationActions.accountMarker("one"), two = NotificationActions.accountMarker("two")
    let shown: [[AnyHashable: Any]] = [
      ["id": "one-chat", "url": "/?bot=kitchen", "account": one],
      ["id": "two-chat", "url": "/?bot=kitchen", "account": two],
      ["id": "digest", "url": "/?view=today"],
    ]
    func kept(_ account: String?, leaving: Bool) -> [String] {
      shown.filter { !NotificationController.isForeign($0, to: account, leaving: leaving) }.compactMap { $0["id"] as? String }
    }
    XCTAssertEqual(kept(nil, leaving: true), [], "Signing out leaves nothing")
    XCTAssertEqual(kept(two, leaving: true), ["two-chat"], "Another member signing in keeps only their own")
    XCTAssertEqual(kept(one, leaving: false), ["one-chat", "digest"], "A launch keeps this account's and what names no account")
  }

  func testActionsRouteToRepliesOrTheChat() {
    let replyInfo: [AnyHashable: Any] = ["url": "/?bot=kitchen", "botId": "kitchen", "account": "e4081c9638bd1ba7"]
    XCTAssertEqual(NotificationActions.route(action: UNNotificationDefaultActionIdentifier, userInfo: replyInfo), .open("/?bot=kitchen"))
    XCTAssertEqual(NotificationActions.route(action: UNNotificationDismissActionIdentifier, userInfo: replyInfo), NotificationRoute.none)
    XCTAssertEqual(NotificationActions.route(action: "REPLY", userInfo: replyInfo, text: "Bring rope"),
      .reply(NotificationReply(botId: "kitchen", account: "e4081c9638bd1ba7", text: "Bring rope", url: "/?bot=kitchen")))
    XCTAssertEqual(NotificationActions.route(action: "REPLY", userInfo: replyInfo, text: "  \n"), .open("/?bot=kitchen"), "An empty reply just opens the chat")
  }
}
