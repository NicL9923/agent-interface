import XCTest
@testable import AgentInterface

/// Handoff and universal links into a chat.
@MainActor final class HandoffTests: XCTestCase {
  private let server = URL(string: "https://agentui.example.test")!

  func testHandoffCarriesTheWebLinkAndAssistant() {
    let activity = NSUserActivity(activityType: ChatHandoff.activityType)
    let bot = try! JSONDecoder().decode(Bootstrap.self, from: Data(bootstrapJSON().utf8)).bots[0]
    ChatHandoff.describe(activity, bot: bot, server: server)
    XCTAssertEqual(activity.webpageURL?.absoluteString, "https://agentui.example.test/?bot=kitchen")
    XCTAssertTrue(activity.isEligibleForHandoff)
    XCTAssertFalse(activity.isEligibleForSearch)
    XCTAssertEqual(activity.title, "Kitchen")
  }

  func testOnlyThisServersChatAndTodayLinksOpenInTheApp() {
    func path(_ link: String) -> String? { ChatHandoff.relativePath(for: URL(string: link)!, server: server) }
    XCTAssertEqual(path("https://agentui.example.test/?bot=kitchen%20helper"), "/?bot=kitchen%20helper")
    XCTAssertEqual(path("https://AGENTUI.example.test?view=today"), "/?view=today")
    XCTAssertNil(path("https://other.example.test/?bot=kitchen"))
    XCTAssertNil(path("http://agentui.example.test/?bot=kitchen"))
    XCTAssertNil(path("https://agentui.example.test/native/sign-in?bot=kitchen"))
    XCTAssertNil(path("https://agentui.example.test/?view=settings"))
  }

  func testAnotherServersLinkSaysSoInsteadOfOpening() async {
    let store = AppStore()
    store.api = APIClient(baseURL: server)
    let controller = NotificationController()
    controller.store = store
    await controller.openWebLink(URL(string: "https://other.example.test/?bot=kitchen")!)
    XCTAssertEqual(store.notice, "That link is for other.example.test, but WildBots is connected to agentui.example.test.")
    XCTAssertNil(controller.pendingURL)
    // A chat handed off from a phone on another household's server, even with the same assistant ID.
    store.notice = nil
    let handoff = NSUserActivity(activityType: ChatHandoff.activityType)
    handoff.webpageURL = URL(string: "https://other.example.test/?bot=kitchen")
    await controller.continueActivity(handoff)
    XCTAssertNotNil(store.notice)
    XCTAssertNil(controller.pendingURL)
    // Without a link there is no telling whose chat it was.
    store.notice = nil
    await controller.continueActivity(NSUserActivity(activityType: ChatHandoff.activityType))
    XCTAssertNil(store.notice)
    XCTAssertNil(controller.pendingURL)
  }
}
