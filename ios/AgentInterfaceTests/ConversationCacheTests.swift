import XCTest
@testable import AgentInterface

/// The per-chat state kept across chat switches and evictions.
@MainActor final class ConversationCacheTests: NativeContractTestCase {
  private func conversation(_ botId: String, _ messages: [Message] = []) -> Conversation {
    Conversation(botId: botId, messages: messages, activity: Activity(state: .idle), files: [])
  }

  func testEachChatKeepsItsTagAcrossSwitchesAndAnUnchangedReturnAppliesNothing() async throws {
    let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
    server.addFamilyBot(); server.serveETags()
    value.draft = Draft(text: "", attachments: [], dirty: false)
    await value.refreshBootstrap()
    XCTAssertNotNil(value.knownBot("family"))
    await value.refreshConversation()
    let botTag = try XCTUnwrap(value.appliedConversationTags["bot"])
    await value.select("family")
    XCTAssertNotNil(value.appliedConversationTags["family"], "The chat opened has its own tag")
    XCTAssertEqual(value.appliedConversationTags["bot"], botTag, "Leaving a chat keeps its tag")
    let cached = try XCTUnwrap(value.conversationCache["bot"])
    let back = await observedChanges(of: value) { await value.select("bot") }
    XCTAssertEqual(back["conversation"], 1, "Only the switch to the cached copy; the unchanged read applies nothing")
    XCTAssertEqual(value.conversation, cached)
    XCTAssertEqual(value.appliedConversationTags["bot"], botTag)
    XCTAssertEqual(value.historyStarts["bot"], cached.messages.first?.id,
      "An unchanged 304 return re-anchors historyStarts to the shown page's first message")
    XCTAssertEqual(value.appliedConversationTags["family"] != nil, true, "Returning keeps the other chat's tag too")
    // A local change to the cached copy forgets that chat's tag only.
    var patched = cached; patched.activity.state = .working
    value.conversation = patched
    XCTAssertNil(value.appliedConversationTags["bot"])
    XCTAssertNotNil(value.appliedConversationTags["family"])
    await value.refreshConversation()
    XCTAssertEqual(value.conversation?.activity.state, .idle, "The server's copy replaces the local patch")
    XCTAssertNotNil(value.appliedConversationTags["bot"])
  }

  func testLeavingAChatThatFellOutOfTheRecentListForgetsItsPerChatState() throws {
    let value = AppStore()
    value.widgetSnapshotURL = nil
    value.conversationCache["gone"] = conversation("gone")
    value.conversationCapturedAt["gone"] = Date()
    value.historyStarts["gone"] = "m1"
    value.appliedConversationTags["gone"] = "\"tag\""
    value.forgetEvictedChat("gone")
    XCTAssertNil(value.conversationCache["gone"])
    XCTAssertNil(value.conversationCapturedAt["gone"])
    XCTAssertNil(value.historyStarts["gone"])
    XCTAssertNil(value.appliedConversationTags["gone"])
  }
}
