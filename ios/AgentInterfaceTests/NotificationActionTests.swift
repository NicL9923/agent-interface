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

  func testActionsRouteToRepliesOrTheChat() {
    let replyInfo: [AnyHashable: Any] = ["url": "/?bot=kitchen", "botId": "kitchen", "account": "e4081c9638bd1ba7"]
    XCTAssertEqual(NotificationActions.route(action: UNNotificationDefaultActionIdentifier, userInfo: replyInfo), .open("/?bot=kitchen"))
    XCTAssertEqual(NotificationActions.route(action: UNNotificationDismissActionIdentifier, userInfo: replyInfo), NotificationRoute.none)
    XCTAssertEqual(NotificationActions.route(action: "REPLY", userInfo: replyInfo, text: "Bring rope"),
      .reply(NotificationReply(botId: "kitchen", account: "e4081c9638bd1ba7", text: "Bring rope", url: "/?bot=kitchen")))
    XCTAssertEqual(NotificationActions.route(action: "REPLY", userInfo: replyInfo, text: "  \n"), .open("/?bot=kitchen"), "An empty reply just opens the chat")
  }
}
