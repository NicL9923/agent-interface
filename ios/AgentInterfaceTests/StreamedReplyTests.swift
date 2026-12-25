import XCTest
@testable import AgentInterface

/// A streamed reply renders the transcript only, and gathers its words into few renders.
@MainActor final class StreamedReplyTests: NativeContractTestCase {
  private func conversation(_ botId: String, _ messages: [Message] = []) -> Conversation {
    Conversation(botId: botId, messages: messages, activity: Activity(state: .idle), files: [])
  }

  func testStreamedReplyKeepsSettledTurnsAndReceiptsBeforeAndAfterAnEcho() throws {
    let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
    let activity = Activity(state: .working, runId: "run")
    let saved = ToolCall(id: "read", name: "read_file", arguments: "note", status: "running")
    let finished = ToolCall(id: "read", name: "read_file", status: "completed", result: "Ready")
    var reply = Inflight(
      botId: "bot", message: Message(id: "run-inflight", role: "assistant", text: "Hi"),
      activity: activity, toolCalls: [finished, ToolCall(id: "new", name: "search", status: "completed")])
    value.conversation = Conversation(botId: "bot", messages: [
      Message(id: "first", role: "user", text: "Read"),
      Message(id: "tool", role: "tool", text: "", toolCall: saved),
      Message(id: "answer", role: "assistant", text: "Ready"),
      Message(id: "next", role: "user", text: "Hello"),
    ], activity: activity, files: [])
    value.showLive(reply)
    for echo in [false, true] {
      if echo {
        value.submissions["bot"] = .sending(PendingSubmission(requestId: "echo", botId: "bot",
          text: "Follow up", attachments: [], reviewedInterruption: false))
      }
      let settled = try XCTUnwrap(value.turns.first).messages
      reply.message.text += " there"
      reply.message.reasoning = (reply.message.reasoning ?? "") + "Thinking."
      value.showLive(reply)
      let transcript = try XCTUnwrap(value.transcript)
      XCTAssertEqual(transcript.messages.last?.id, echo ? "echo" : "run-inflight")
      XCTAssertEqual(value.turns, transcript.presentationTurns)
      XCTAssertEqual(value.turns[1].messages.last(where: { $0.role == "assistant" }), reply.message)
      XCTAssertEqual(value.turns.last?.messages.last?.id, "live-new")
      XCTAssertEqual(value.turns[0].messages[1].toolCall?.arguments, "note")
      XCTAssertEqual(value.turns[0].messages[1].toolCall?.result, "Ready")
      // Holding the original buffer alive distinguishes reuse from rebuilding an equal turn.
      settled.withUnsafeBufferPointer { before in
        value.turns[0].messages.withUnsafeBufferPointer { after in
          XCTAssertEqual(before.baseAddress, after.baseAddress)
        }
      }
    }
  }

  func testChangingStreamPresentationRecomputesTheReplyStartAndVisibility() throws {
    let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
    let activity = Activity(state: .working, runId: "run")
    value.conversation = Conversation(botId: "bot", messages: [
      Message(id: "ask", role: "user", text: "Check"),
      Message(id: "result", role: "tool", text: "Ready"),
    ], activity: activity, files: [])
    var reply = Inflight(botId: "bot", message: Message(id: "run-inflight", role: "assistant", text: " ", reasoning: "Plan"),
      activity: activity, toolCalls: [])
    value.showLive(reply)
    XCTAssertNil(value.turns.first?.replyStart)
    reply.message.text += "Ready"
    value.showLive(reply)
    XCTAssertEqual(value.turns.first?.replyStart, "run-inflight")
    reply.message.interim = true
    value.showLive(reply)
    XCTAssertNil(value.turns.first?.replyStart)
    XCTAssertEqual(value.lastVisibleMessageId, "ask")
    reply.message.interim = nil
    reply.message.origin = MessageOrigin(kind: "agent", visibility: "activity")
    value.showLive(reply)
    XCTAssertEqual(value.turns.first?.visibleMessages.map(\.id), ["ask"])
    reply.message.origin = nil
    reply.message.role = "user"
    value.showLive(reply)
    XCTAssertEqual(value.turns.map(\.id), ["ask", "run-inflight"])
    XCTAssertEqual(value.turns, try XCTUnwrap(value.transcript).presentationTurns)
  }

  func testStreamedWordsLeaveTheNarrowConversationReadsAlone() async throws {
    let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
    value.conversation?.activity = Activity(state: .working, runId: "run-one")
    var reply = Inflight(
      botId: "bot", message: Message(id: "run-one-inflight", role: "assistant", text: "Howdy"),
      activity: Activity(state: .working, runId: "run-one"), toolCalls: [])
    value.showLive(reply)
    XCTAssertEqual(value.conversation?.messages.last?.text, "Howdy")
    let placeholder = value.waitingPlaceholder, decisions = value.pendingDecisionCount, last = value.lastVisibleMessageId
    let words = await observedChanges(of: value) {
      for word in [" there", ",", " partner"] {
        reply.message.text += word
        value.showLive(reply)
      }
    }
    XCTAssertEqual(value.conversation?.messages.last?.text, "Howdy there, partner")
    XCTAssertEqual(words["conversation"], 3)
    for narrow in [
      "waitingPlaceholder", "pendingDecisionCount", "lastVisibleMessageId", "replyFiles", "draftRevisions",
      "hasConversation", "conversationBotId", "earlierCount", "conversationSessionId", "lastMessageId",
      "transcriptIsEmpty", "transcriptMessageCount", "attention", "confirmations",
    ] {
      XCTAssertNil(words[narrow], "\(narrow) changed for words alone")
    }
    XCTAssertEqual(value.waitingPlaceholder, placeholder)
    XCTAssertEqual(value.pendingDecisionCount, decisions)
    XCTAssertEqual(value.lastVisibleMessageId, last)
    XCTAssertTrue(value.hasConversation)
    XCTAssertEqual(value.conversationBotId, "bot")
    XCTAssertEqual(value.lastMessageId, "run-one-inflight")
    XCTAssertFalse(value.transcriptIsEmpty)
    XCTAssertEqual(value.transcriptMessageCount, value.transcript?.messages.count)
  }

  func testStreamedWordsGatherIntoOneRenderAndAnythingElseShowsThemAtOnce() async throws {
    let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
    value.conversation?.activity = Activity(state: .working, runId: "run-one")
    var reply = Inflight(
      botId: "bot", message: Message(id: "run-one-inflight", role: "assistant", text: "Howdy"),
      activity: Activity(state: .working, runId: "run-one"), toolCalls: [])
    value.showLive(reply)
    let gathered = try await observedChanges(of: value) {
      for word in [" there", ",", " partner"] {
        reply.message.text += word
        value.showLive(reply, coalesce: true)
      }
      XCTAssertEqual(value.conversation?.messages.last?.text, "Howdy", "Nothing renders within the window")
      try await until { value.conversation?.messages.last?.text == "Howdy there, partner" }
    }
    XCTAssertEqual(gathered["conversation"], 1, "Three patches, one render")
    // A turn, a notice, the stream's end or a selection shows growth still gathering at once.
    reply.message.text += "!"
    value.showLive(reply, coalesce: true)
    value.flushLive()
    XCTAssertEqual(value.conversation?.messages.last?.text, "Howdy there, partner!")
    XCTAssertEqual(value.conversationCache["bot"]?.messages.last?.text, "Howdy there, partner!")
  }

  func testOnlyLiveReplyGrowthIsRecognizedAsSuch() throws {
    let saved = Message(id: "u1", role: "user", text: "Hi")
    let before = conversation("bot", [saved, Message(id: "run-inflight", role: "assistant", text: "Hel")])
    var after = before
    after.messages[1].text = "Hello"
    XCTAssertTrue(AppStore.onlyLiveReplyGrew(from: before, to: after))
    var rewritten = after; rewritten.messages[1].text = "Help"
    XCTAssertFalse(AppStore.onlyLiveReplyGrew(from: after, to: rewritten), "Text that is not a continuation")
    var appeared = before; appeared.messages[1].text = ""
    XCTAssertFalse(AppStore.onlyLiveReplyGrew(from: appeared, to: before), "A row that first shows words may change what is visible")
    var savedChanged = after; savedChanged.messages[0].text = "Hi there"
    XCTAssertFalse(AppStore.onlyLiveReplyGrew(from: before, to: savedChanged))
    var activity = after; activity.activity.state = .waiting
    XCTAssertFalse(AppStore.onlyLiveReplyGrew(from: before, to: activity), "Anything beside the transcript")
  }
}
