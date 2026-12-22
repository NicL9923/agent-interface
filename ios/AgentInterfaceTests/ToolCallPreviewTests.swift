import XCTest
@testable import AgentInterface

/// Settled tool calls a conversation read sends as previews, read whole when someone opens one, as the web's
/// src/app/conversation/tool-call-details.ts (tests/tool-call-details-ui.test.ts).
@MainActor final class ToolCallPreviewTests: XCTestCase {
  private let wholeBody = #"{"id":"call-1","name":"terminal","status":"completed","arguments":"{\"command\":\"ls\"}","result":"{\"ok\":true,\"output\":\"line 1\\nline 2\\nline 3\"}"}"#
  private let preview = ToolCall(id: "call-1", name: "terminal", arguments: #"{"command":"ls"}"#, status: "completed",
                                 result: #"{"ok":true,"output":"line…"}"#, compacted: true)
  private func store(_ server: FakeServer) -> AppStore {
    let store = AppStore(); store.widgetSnapshotURL = nil; store.api = server.api()
    store.selectedBotId = "ranch"
    return store
  }
  private func reads(_ server: FakeServer) -> [String] {
    server.requests.compactMap { request in request.url.map { $0.path + "?" + ($0.query ?? "") } }
      .filter { $0.contains("/tool-calls/") }
  }

  func testAPreviewDecodesFromNewServersAndAWholeCallFromOlderOnes() throws {
    let decoded = try JSONDecoder().decode(ToolCall.self, from: Data(#"{"id":"c","name":"t","status":"completed","compacted":true}"#.utf8))
    XCTAssertEqual(decoded.compacted, true)
    let older = try JSONDecoder().decode(ToolCall.self, from: Data(#"{"id":"c","name":"t","status":"completed"}"#.utf8))
    XCTAssertNil(older.compacted)
  }

  func testEveryConversationReadAsksForPreviews() {
    let store = AppStore(); store.widgetSnapshotURL = nil
    XCTAssertEqual(store.conversationPath("kitchen helper", query: "turns=20"), "/bots/kitchen%20helper/conversation?turns=20&compactTools=1&livePreviews=1")
    XCTAssertEqual(NotificationPrefetcher.conversationURL(origin: URL(string: "https://home.example.test")!, botId: "kitchen")?.query,
                   "turns=20&compactTools=1&livePreviews=1", "Notification prefetches read previews too")
  }

  func testOpeningAPreviewReadsItWholeOnceAndNeverAgainThisSession() async throws {
    let server = FakeServer { _ in .init(body: self.wholeBody) }
    let store = store(server)
    defer { FakeExchange.remove(host: server.origin.host!) }
    XCTAssertEqual(store.shownToolCall(preview, messageId: "row-1"), preview, "Nothing is read before it opens")

    let opened = await store.openToolCall(preview, messageId: "row-1")
    let whole = try XCTUnwrap(try opened?.get())
    XCTAssertEqual(whole.result, #"{"ok":true,"output":"line 1\nline 2\nline 3"}"#)
    XCTAssertNil(whole.compacted)
    XCTAssertEqual(reads(server), ["/api/bots/ranch/tool-calls/call-1?messageId=row-1"])

    // Opening again, here or in a row drawn again after a refetch, shows the copy already read.
    let again = try await store.openToolCall(preview, messageId: "row-1")?.get()
    XCTAssertEqual(again, whole)
    XCTAssertEqual(store.shownToolCall(preview, messageId: "row-1"), whole)
    XCTAssertEqual(reads(server).count, 1)

    // The same call ID in another message is another call.
    _ = await store.openToolCall(preview, messageId: "row-2")
    XCTAssertEqual(reads(server).last, "/api/bots/ranch/tool-calls/call-1?messageId=row-2")
  }

  func testACallNoSavedMessageHoldsYetIsReadByItsIDAloneAndNotKept() async throws {
    let server = FakeServer { _ in .init(body: self.wholeBody) }
    let store = store(server)
    defer { FakeExchange.remove(host: server.origin.host!) }
    for row in [Message.liveRowPrefix + "call-1", Message.activityRowPrefix + "call-1"] {
      let opened = try await store.openToolCall(preview, messageId: row)?.get()
      XCTAssertNil(opened?.compacted)
      XCTAssertEqual(store.shownToolCall(preview, messageId: row), preview)
    }
    XCTAssertEqual(reads(server), Array(repeating: "/api/bots/ranch/tool-calls/call-1?", count: 2), "No message to name")
  }

  func testTwoViewsOpeningTogetherShareOneRead() async throws {
    let server = FakeServer { _ in .init(body: self.wholeBody) }
    let store = store(server)
    defer { FakeExchange.remove(host: server.origin.host!) }
    let release = server.hold(path: "/api/bots/ranch/tool-calls/call-1")
    async let first = store.wholeToolCall(botId: "ranch", messageId: "row-1", callId: "call-1")
    async let second = store.wholeToolCall(botId: "ranch", messageId: "row-1", callId: "call-1")
    try await until { !self.reads(server).isEmpty }
    release()
    let (a, b) = try await (first, second)
    XCTAssertEqual(a, b)
    XCTAssertEqual(reads(server).count, 1)
  }

  func testAFailedReadSaysWhyAndIsTriedAgainNextTime() async throws {
    let server = FakeServer()
    let store = store(server)
    defer { FakeExchange.remove(host: server.origin.host!) }
    server.reply = .init(status: 404, body: #"{"error":"That tool call is no longer in this conversation.","code":"tool_call_not_found"}"#)
    let gone = await store.openToolCall(preview, messageId: "row-1")
    XCTAssertEqual(gone?.failureValue, .gone)
    server.reply = .init(status: 500, body: #"{"error":"Unavailable"}"#)
    let failed = await store.openToolCall(preview, messageId: "row-1")
    XCTAssertEqual(failed?.failureValue, .failed)
    server.failing = URLError(.notConnectedToInternet)
    let offline = await store.openToolCall(preview, messageId: "row-1")
    XCTAssertEqual(offline?.failureValue, .offline)

    server.failing = nil
    server.reply = .init(body: wholeBody)
    let recovered = try await store.openToolCall(preview, messageId: "row-1")?.get()
    XCTAssertEqual(recovered?.result?.contains("line 3"), true)
    XCTAssertEqual(reads(server).count, 4, "Each failure was forgotten, so each opening read again")
    XCTAssertEqual(ToolCallLoad.offline.retryable, true); XCTAssertEqual(ToolCallLoad.gone.retryable, false)
  }

  func testReadsNothingForAWholeCallOrOneWithNowhereToAsk() async throws {
    let server = FakeServer { _ in .init(body: self.wholeBody) }
    let store = store(server)
    defer { FakeExchange.remove(host: server.origin.host!) }
    var whole = preview; whole.compacted = nil
    let arrivedWhole = await store.openToolCall(whole, messageId: "row-1")
    XCTAssertNil(arrivedWhole)
    let noMessage = await store.openToolCall(preview, messageId: nil)
    XCTAssertNil(noMessage)
    store.selectedBotId = nil
    let noChat = await store.openToolCall(preview, messageId: "row-1")
    XCTAssertNil(noChat)
    XCTAssertEqual(reads(server), [])
  }

  func testCallsReadForOneAccountNeverAnswerForTheNext() async throws {
    let server = FakeServer { _ in .init(body: self.wholeBody) }
    let store = store(server)
    defer { FakeExchange.remove(host: server.origin.host!) }
    _ = await store.openToolCall(preview, messageId: "row-1")
    store.generation = UUID()
    XCTAssertEqual(store.shownToolCall(preview, messageId: "row-1"), preview)
    _ = await store.openToolCall(preview, messageId: "row-1")
    XCTAssertEqual(reads(server).count, 2)
  }
}

private extension Result {
  var failureValue: Failure? {
    if case .failure(let failure) = self { return failure }
    return nil
  }
}
