import XCTest
@testable import AgentInterface

/// Opening a chat at a message, when other opens and reads overtake it.
@MainActor final class OpenAtMessageTests: HoldingHostTestCase {
  private final class History: @unchecked Sendable {
    let lock = NSLock()
    let messages: [[String: Any]] = (1...6).map { ["id": "m\($0)", "role": $0 % 2 == 1 ? "user" : "assistant", "text": "Message \($0)"] }
    /// How many messages the latest page holds.
    var latest = 2
  }

  /// Holds only the first conversation read that starts at `hold`; later ones, such as polls of
  /// the window it opened, answer at once.
  private func historyHost(hold: String?, history: History = History()) -> HoldingHost {
    let held = History()
    return HoldingHost(answer: { request, _ in
      if request.url?.path == "/api/bots/b/conversation" {
        return .init(body: Self.json(["botId": "b", "sessionId": "other", "messages": [["id": "b1", "role": "user", "text": "Hi"]],
          "activity": ["state": "idle"], "approvals": [], "files": []]))
      }
      guard request.url?.path == "/api/bots/bot/conversation" else { return .init() }
      let start = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "start" }?.value
      let messages = history.messages
      let latest = history.lock.withLock { history.latest }
      let from = start.flatMap { id in messages.firstIndex { $0["id"] as? String == id } } ?? messages.count - latest
      return .init(body: Self.json(["botId": "bot", "sessionId": "session", "messages": Array(messages[from...]), "earlier": from,
        "activity": ["state": "idle"], "approvals": [], "files": [], "draft": ["text": "", "attachments": [], "revision": 1]]))
    }, holding: { request, _ in
      let start = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "start" }?.value
      guard start != nil, start == hold else { return nil }
      return held.lock.withLock { () -> String? in
        guard held.latest > 0 else { return nil }
        held.latest = 0
        return start
      }
    })
  }

  private func openStore(_ host: HoldingHost) async throws -> AppStore {
    let value = try store(host)
    value.selectedBotId = "bot"
    await value.refreshConversation()
    XCTAssertEqual(value.conversation?.messages.map(\.id), ["m5", "m6"])
    return value
  }

  private func lastStart(_ host: HoldingHost) -> String? {
    host.requests.last { $0.url?.path == "/api/bots/bot/conversation" }?.url?.query
  }

  func testAnOvertakenOpenAtMessageChangesNeitherTheWindowNorTheFocus() async throws {
    let host = historyHost(hold: "m3")
    let value = try await openStore(host)
    let older = Task { await value.openConversation(botId: "bot", atMessage: "m3") }
    try await until { host.heldCount("m3") == 1 }
    await value.openConversation(botId: "bot", atMessage: "m2")
    XCTAssertEqual(value.focusedMessage?.messageId, "m2")
    // The older request answers last, with a window that holds both messages.
    host.release("m3")
    await older.value
    XCTAssertEqual(value.focusedMessage?.messageId, "m2", "The obsolete selection never takes the focus back")
    XCTAssertEqual(value.conversation?.messages.first?.id, "m2")
    await value.refreshConversation()
    XCTAssertEqual(lastStart(host), "start=m2&compactTools=1&livePreviews=1", "Polls keep the newer window")
  }

  func testAnOpenAtObsoletedByLeavingAndReturningNeverRefocuses() async throws {
    let history = History()
    let host = historyHost(hold: "m3", history: history)
    let value = try await openStore(host)
    let older = Task { await value.openConversation(botId: "bot", atMessage: "m3") }
    try await until { host.heldCount("m3") == 1 }
    // The person goes to another assistant and back; the latest page now holds m3 too.
    history.lock.withLock { history.latest = 4 }
    await value.select("b")
    await value.select("bot")
    XCTAssertEqual(value.conversation?.messages.map(\.id), ["m3", "m4", "m5", "m6"])
    host.release("m3")
    await older.value
    XCTAssertNil(value.focusedMessage, "The abandoned open never jumps the newly opened chat")
    // Choosing loaded m4 now must not roll this window back to the abandoned open's m5.
    await value.openConversation(botId: "bot", atMessage: "m4")
    XCTAssertEqual(value.focusedMessage?.messageId, "m4")
    let before = value.conversationRefreshedAt, reads = host.requests.count
    await value.refreshConversation()
    XCTAssertGreaterThan(host.requests.count, reads)
    XCTAssertNotEqual(value.conversationRefreshedAt, before, "The poll answered and applied")
    XCTAssertEqual(lastStart(host), "start=m3&compactTools=1&livePreviews=1")
    XCTAssertEqual(value.conversation?.messages.map(\.id), ["m3", "m4", "m5", "m6"], "m4 stays loaded after the next poll")
  }

  func testANewerOpenOfALoadedMessageDropsTheOlderWindow() async throws {
    let host = historyHost(hold: "m3")
    let value = try await openStore(host)
    let older = Task { await value.openConversation(botId: "bot", atMessage: "m3") }
    try await until { host.heldCount("m3") == 1 }
    await value.openConversation(botId: "bot", atMessage: "m5")
    XCTAssertEqual(value.focusedMessage?.messageId, "m5")
    host.release("m3")
    await older.value
    XCTAssertEqual(value.conversation?.messages.map(\.id), ["m5", "m6"], "The older window never lands")
    XCTAssertEqual(value.focusedMessage?.messageId, "m5")
    await value.refreshConversation()
    XCTAssertNotEqual(lastStart(host), "start=m3&compactTools=1&livePreviews=1", "Polls keep the window that is loaded")
    XCTAssertEqual(value.conversation?.messages.first?.id, "m5")
  }

  func testAFindStepToALoadedMessageMakesAPendingOpenObsolete() async throws {
    let host = historyHost(hold: "m3")
    let value = try await openStore(host)
    let pending = Task { await value.openConversation(botId: "bot", atMessage: "m3") }
    try await until { host.heldCount("m3") == 1 }
    value.cancelOpeningAtMessage()
    host.release("m3")
    await pending.value
    XCTAssertNil(value.focusedMessage)
    XCTAssertEqual(value.conversation?.messages.map(\.id), ["m5", "m6"], "The window it asked for is dropped")
    await value.refreshConversation()
    XCTAssertNotEqual(lastStart(host), "start=m3&compactTools=1&livePreviews=1")
    XCTAssertEqual(value.conversation?.messages.first?.id, "m5")
  }
}
