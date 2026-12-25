import AppIntents
import UserNotifications
import XCTest
@testable import AgentInterface

/// The Live Activity's Stop and Decline.
@MainActor final class LiveActivityActionTests: XCTestCase {
  private let server = URL(string: "https://agentui.example.test")!
  private var scope: String { AppStore.scope(server: server, userId: "one") }

  private func row(_ phase: ActivityPhase, approvalId: String? = nil) -> AssistantActivityState.Row {
    .init(botId: "kitchen", name: "Kitchen", phase: phase, status: phase.rawValue, approvalId: approvalId)
  }

  private func state(_ rows: [AssistantActivityState.Row]) -> AssistantActivityState {
    .init(title: "", activeCount: rows.count, attentionCount: 0, updatedAt: 0, rows: rows)
  }

  func testTheActivityOffersStopForRunningWork() throws {
    XCTAssertNil(state([row(.waiting)]).action(stale: false))
    XCTAssertEqual(state([row(.working)]).action(stale: false), .stop)
    XCTAssertEqual(state([row(.thinking)]).action(stale: false), .stop)
    for phase in [ActivityPhase.starting, .blocked, .done, .failed, .interrupted, .unknown] {
      XCTAssertNil(state([row(phase)]).action(stale: false), "\(phase)")
    }
    XCTAssertNil(state([row(.working)]).action(stale: true), "An out-of-date row may no longer be running")
  }

  func testTheButtonsNeedTheDeviceUnlockedAndStayOutOfShortcuts() {
    guard case .requiresAuthentication = StopAssistantActivityIntent.authenticationPolicy else {
      return XCTFail("\(StopAssistantActivityIntent.authenticationPolicy)")
    }
    XCTAssertFalse(StopAssistantActivityIntent.isDiscoverable)
  }

  func testTheScopeNamesItsUser() {
    XCTAssertEqual(AppStore.userId(inScope: scope), "one")
    XCTAssertEqual(AppStore.userId(inScope: AppStore.scope(server: server, userId: "user|with|bars")), "user|with|bars")
    XCTAssertNil(AppStore.userId(inScope: "not base64!"))
  }

  private func makeController(for fake: FakeServer, signedIn: String?) -> (NotificationController, () -> [UNNotificationRequest]) {
    let controller = NotificationController()
    var notices: [UNNotificationRequest] = []
    controller.deliverNotice = { notices.append($0) }
    let api = fake.api()
    controller.actionClient = { api }
    controller.savedScope = { signedIn }
    return (controller, { notices })
  }

  func testStopUsesTheChatsStopForTheActivitysOwnAccount() async throws {
    let fake = FakeServer()
    let ownScope = AppStore.scope(server: fake.origin, userId: "one")
    let (controller, notices) = makeController(for: fake, signedIn: ownScope)
    await controller.act(ActivityAction(kind: .stop, botId: "kitchen helper", scope: ownScope, name: "Kitchen"))
    XCTAssertEqual(fake.lastRequest?.httpMethod, "POST")
    XCTAssertEqual(fake.lastRequest?.url?.path, "/api/bots/kitchen helper/stop")
    // The server refuses it when a different person's token is in use by now.
    XCTAssertEqual(try fake.lastJSON() as? [String: String], ["account": NotificationActions.accountMarker("one")])
    XCTAssertTrue(notices().isEmpty)
    fake.reply = .init(status: 409, body: #"{"error":"stop is unavailable"}"#)
    await controller.act(ActivityAction(kind: .stop, botId: "kitchen", scope: ownScope, name: "Kitchen"))
    let notice = try XCTUnwrap(notices().last)
    XCTAssertEqual(notice.content.title, "Kitchen didn't stop")
    XCTAssertEqual(notice.content.body, "stop is unavailable. Tap to open the chat.")
    XCTAssertEqual(notice.content.userInfo["url"] as? String, "/?bot=kitchen")
  }

  func testAnotherSignInDoesNothing() async throws {
    let fake = FakeServer()
    let ownScope = AppStore.scope(server: fake.origin, userId: "one")
    let (other, otherNotices) = makeController(for: fake, signedIn: AppStore.scope(server: fake.origin, userId: "two"))
    await other.act(ActivityAction(kind: .stop, botId: "kitchen", scope: ownScope, name: "Kitchen"))
    XCTAssertTrue(fake.requests.isEmpty, "Another account's activity is never acted on")
    XCTAssertEqual(otherNotices().last?.content.title, "Kitchen wasn't changed")
  }
}
