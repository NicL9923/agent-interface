import XCTest
@testable import AgentInterface

/// Conversation copy that must read the same as the web client (src/app/Conversation.tsx and friends).
@MainActor final class ConversationParityTests: XCTestCase {
  func testInflightNeverOverwritesASettledOrDifferentRunFetch() throws {
    let data = Data(#"{"botId":"bot","messages":[{"id":"saved","role":"assistant","text":"Saved reply"}],"activity":{"state":"thinking","runId":"run"},"approvals":[],"files":[]}"#.utf8)
    var conversation = try JSONDecoder().decode(Conversation.self, from: data)
    let patch = Inflight(botId: "bot", message: Message(id: "sid-inflight", role: "assistant", text: "Old tail"), activity: Activity(state: .thinking, runId: "run"), toolCalls: [])
    XCTAssertEqual(patch.applying(to: conversation).messages.last?.text, "Old tail")
    conversation.activity.state = .done
    XCTAssertEqual(patch.applying(to: conversation), conversation)
    conversation.activity = Activity(state: .thinking, runId: "next-run")
    XCTAssertEqual(patch.applying(to: conversation), conversation)
  }

  private func conversation(_ ids: [String], files: [String] = [], earlier: Int? = nil, earlierFiles: Int? = nil, draft: String = "") throws -> Conversation {
    let messages = ids.map { #"{"id":"\#($0)","role":"user","text":"\#($0)"}"# }.joined(separator: ",")
    let refs = files.map { #"{"id":"\#($0)","name":"\#($0).txt","mime":"text/plain"}"# }.joined(separator: ",")
    var json = #"{"botId":"bot","messages":[\#(messages)],"activity":{"state":"thinking","runId":"run"},"approvals":[],"files":[\#(refs)],"draft":{"text":"\#(draft)","attachments":[]}"#
    if let earlier { json += #","earlier":\#(earlier)"# }
    if let earlierFiles { json += #","earlierFiles":\#(earlierFiles)"# }
    return try JSONDecoder().decode(Conversation.self, from: Data((json + "}").utf8))
  }

  func testAnEarlierPageGoesInFrontOfTheViewAndLeavesItsLiveStateAlone() throws {
    let view = try conversation(["p2", "p3"], files: ["f2"], earlier: 4, earlierFiles: 2, draft: "Unsent")
    let page = try conversation(["p0", "p1"], files: ["f0", "f2"], earlier: 0, earlierFiles: 0)
    let shown = try XCTUnwrap(view.prepending(page, before: "p2"))
    XCTAssertEqual(shown.messages.map(\.id), ["p0", "p1", "p2", "p3"])
    XCTAssertEqual(shown.files.map(\.id), ["f0", "f2"], "Each file once, the page's first")
    XCTAssertEqual(shown.earlier, 0); XCTAssertEqual(shown.earlierFiles, 0)
    XCTAssertEqual(shown.draft?.text, "Unsent"); XCTAssertEqual(shown.activity.runId, "run")
  }

  func testAnEarlierPageDropsWhateverTheViewHoldsBeforeItsMessageAndPlacesNothingWithoutIt() throws {
    let view = try conversation(["p1", "p2", "p3"])
    XCTAssertEqual(view.prepending(try conversation(["p1"]), before: "p2")?.messages.map(\.id), ["p1", "p2", "p3"], "The page holds what the view had before p2")
    XCTAssertNil(view.prepending(try conversation(["p0"]), before: "p9"), "The view no longer holds that message")
  }

  private func sentence(_ state: ActivityState, _ detail: String? = nil) -> String {
    ActivitySentence.text(name: "Ranch hand", state: state, detail: detail)
  }

  func testWorkingLineNamesTheCurrentStepInOneSentence() {
    XCTAssertEqual(sentence(.working, "Creating a shared reminder"), "Ranch hand is creating a shared reminder...")
    XCTAssertEqual(sentence(.working, "  Checking the latest forecast…  "), "Ranch hand is checking the latest forecast...")
    XCTAssertEqual(sentence(.working, "Saving the list..."), "Ranch hand is saving the list...")
    XCTAssertEqual(sentence(.working, "   "), "Ranch hand is working...")
    XCTAssertEqual(sentence(.working), "Ranch hand is working...")
  }

  func testOtherStatesUseTheWebVerbsAndIgnoreTheDetail() throws {
    XCTAssertEqual(sentence(.thinking, "Planning"), "Ranch hand is thinking...")
    XCTAssertEqual(sentence(.waiting, "Order hay"), "Ranch hand is waiting for approval...")
    XCTAssertEqual(sentence(.blocked), "Ranch hand is waiting for your input...")
    XCTAssertEqual(sentence(.disconnected), "Ranch hand is reconnecting...")
    XCTAssertEqual(sentence(.failed), "Ranch hand is having trouble...")
    XCTAssertEqual(sentence(.interrupted), "Ranch hand is stopped...")
    XCTAssertEqual(sentence(.unknown), "Ranch hand's status is unknown")
    struct ParityFile: Decodable {
      struct Row: Decodable { var state: String; var label: String; var action: String }
      var activityStates: [Row]
    }
    let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("Vectors/ui-parity.json")
    let vectors = try JSONDecoder().decode(ParityFile.self, from: Data(contentsOf: url))
    XCTAssertEqual(vectors.activityStates.count, ActivityState.allCases.count)
    for row in vectors.activityStates {
      let state = try XCTUnwrap(ActivityState(rawValue: row.state), row.state)
      XCTAssertEqual(state.label, row.label, row.state)
      XCTAssertEqual(sentence(state), "Ranch hand is \(row.action)...", row.state)
    }
  }

  func testToolNamesReadAsWordsLikeTheWeb() throws {
    struct ParityFile: Decodable {
      struct Row: Decodable { var name: String; var shown: String }
      var toolNames: [Row]
    }
    let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("Vectors/ui-parity.json")
    let rows = try JSONDecoder().decode(ParityFile.self, from: Data(contentsOf: url)).toolNames
    XCTAssertFalse(rows.isEmpty)
    for row in rows { XCTAssertEqual(WorkTape.toolTitle(row.name), row.shown, row.name) }
  }

  func testAnExampleRequestFillsTheDraftAndKeepsWhatWasTyped() {
    XCTAssertEqual(ExampleRequest.all.count, 3)
    XCTAssertEqual(ExampleRequest.draft(adding: "Help me plan my week.", to: ""), "Help me plan my week.")
    XCTAssertEqual(ExampleRequest.draft(adding: "Help me plan my week.", to: "  \n"), "Help me plan my week.")
    XCTAssertEqual(ExampleRequest.draft(adding: "Help me plan my week.", to: "Fence notes\n"), "Fence notes\n\nHelp me plan my week.")
  }

  func testOutgoingHandoffReadsTargetAndMessageFromTheCall() {
    let sent = AgentHandoff(message: Message(id: "a", role: "assistant", text: "", toolCall: ToolCall(
      id: "c", name: "message_agent", arguments: #"{"target":"Kitchen companion","message":"Plan dinners"}"#, status: "completed", result: "Delivered")))
    XCTAssertNil(sent.incoming)
    XCTAssertEqual(sent.target, "Kitchen companion")
    XCTAssertEqual(sent.body, "Plan dinners")
    XCTAssertEqual(sent.summary, "View handoff and response")
    XCTAssertEqual(sent.response, "Delivered")

    let sending = AgentHandoff(message: Message(id: "b", role: "assistant", text: "", toolCall: ToolCall(
      id: "d", name: "message_agent", arguments: "not json", status: "running")))
    XCTAssertEqual(sending.target, "another assistant")
    XCTAssertEqual(sending.summary, "Sending message…")
    XCTAssertEqual(sending.response, "Waiting for the server to report delivery.")

    let failed = AgentHandoff(message: Message(id: "e", role: "assistant", text: "", toolCall: ToolCall(
      id: "f", name: "message_agent", status: "failed", error: "Unknown assistant")))
    XCTAssertEqual(failed.summary, "Delivery failed")
    XCTAssertEqual(failed.response, "Unknown assistant")
  }

  func testIncomingHandoffUsesTheEnvelope() {
    let received = AgentHandoff(message: Message(id: "g", role: "user", text: "Message from Kitchen companion: Dinner is planned"))
    XCTAssertEqual(received.incoming?.name, "Kitchen companion")
    XCTAssertEqual(received.incoming?.body, "Dinner is planned")
  }

  func testBotRoutesUseRosterAvatarsAndReverseForReplies() throws {
    let bots = [
      Bot(id: "ranch", name: "Ranch hand", model: "test", shared: true, activity: .idle),
      Bot(id: "planner", name: "Planner", model: "test", shared: true, activity: .idle),
    ]
    let incoming = Message(id: "in", role: "user", text: "Message from Old name (@planner): Check the gate", origin: MessageOrigin(kind: "agent", visibility: "activity", name: "Old name"))
    let received = AgentHandoff(message: incoming).route(bots: bots, currentBotId: "ranch", recipient: "Ranch hand")
    XCTAssertEqual(received.senderBot?.id, "planner")
    XCTAssertEqual(received.receiverBot?.id, "ranch")
    XCTAssertEqual(received.sender, "Planner")
    let reply = Message(id: "reply", role: "assistant", text: "The gate is shut", origin: MessageOrigin(kind: "agent", visibility: "activity", name: "Planner"))
    let sent = AgentHandoff(message: reply).route(bots: bots, currentBotId: "ranch", recipient: "Ranch hand")
    XCTAssertEqual(sent.senderBot?.id, "ranch")
    XCTAssertEqual(sent.receiverBot?.id, "planner")
    let unknown = AgentHandoff(message: reply).route(bots: [bots[0]], currentBotId: "ranch", recipient: "Ranch hand")
    XCTAssertNil(unknown.receiverBot)
    XCTAssertNil(unknown.partner)
    XCTAssertEqual(unknown.receiver, "Planner")
  }

  func testAgentExchangesFollowTheMessageOriginLikeTheWeb() {
    let incoming = Message(id: "in", role: "user", text: "Message from Kitchen companion: Dinner is planned")
    XCTAssertTrue(incoming.isAgentExchange)
    XCTAssertTrue(incoming.isInternalActivity, "An incoming envelope lands in Bot messages")
    let outgoing = Message(id: "out", role: "assistant", text: "", toolCall: ToolCall(id: "c", name: "message_agent", status: "completed"))
    XCTAssertTrue(outgoing.isAgentExchange)
    var reported = Message(id: "server", role: "user", text: "Dinner is planned")
    reported.origin = MessageOrigin(kind: "agent", visibility: "conversation", name: "Kitchen companion")
    XCTAssertTrue(reported.isAgentExchange)
    XCTAssertEqual(AgentHandoff(message: reported).incoming?.name, "Kitchen companion")
    // A reply that also called message_agent is a reply; its call shows with the turn's tools.
    let reply = Message(id: "r", role: "assistant", text: "I let the kitchen know.", toolCall: ToolCall(id: "d", name: "message_agent", status: "completed"))
    XCTAssertFalse(reply.isAgentExchange)
    XCTAssertFalse(Message(id: "u", role: "user", text: "Hello", sender: Sender(id: "p", name: "Pat")).isAgentExchange)
  }

  func testBotHandoffHelpersAndExchangeSupportMessageBotAndMcpPrefixes() {
    for name in [
      "message_bot",
      "message_agent",
      " message_bot ",
      "mcp__wildbots__message_bot",
      "mcp__wildbots__message_agent",
      "wildbots/message_bot",
      "wildbots/message_agent",
      "mcp_wildbots_message_bot",
      "mcp_wildbots_message_agent",
    ] {
      XCTAssertTrue(isBotHandoffTool(name), name)
    }
    for name in ["", "delegate_task", "message_bot_v2", "xmessage_bot", "a/b/message_bot", "mcp__a/b__message_bot"] {
      XCTAssertFalse(isBotHandoffTool(name), name)
    }
    XCTAssertEqual(handoffTarget(from: #"{"botId":"planner","message":"Hi"}"#), "planner")
    XCTAssertEqual(handoffTarget(from: #"{"target":"ranch","message":"Hi"}"#), "ranch")
    XCTAssertEqual(handoffTarget(from: #"{"botId":" planner ","target":"ranch"}"#), "planner")
    XCTAssertEqual(handoffTarget(from: #"{"botId":"  ","target":"ranch"}"#), "ranch")
    XCTAssertNil(handoffTarget(from: "not json"))
    XCTAssertNil(handoffTarget(from: nil))

    let bots = [
      Bot(id: "ranch", name: "Ranch hand", model: "test", shared: true, activity: .idle),
      Bot(id: "planner", name: "Planner", model: "test", shared: true, activity: .idle),
    ]
    for name in ["message_bot", "mcp__wildbots__message_bot", "wildbots/message_bot"] {
      let call = ToolCall(id: "c-\(name)", name: name, arguments: #"{"botId":"planner","message":"Check the gate"}"#, status: "completed", result: "Delivered")
      let toolRow = Message(id: "out-\(name)", role: "tool", text: "", toolName: name, toolCall: call)
      XCTAssertTrue(toolRow.isAgentExchange, name)
      XCTAssertEqual(AgentHandoff.exchangeMessage(toolRow)?.id, toolRow.id, name)
      XCTAssertNil(AgentHandoff.workMessage(toolRow), name)
      let handoff = AgentHandoff(message: toolRow)
      XCTAssertEqual(handoff.target, "planner", name)
      XCTAssertEqual(handoff.body, "Check the gate", name)
      let route = handoff.route(bots: bots, currentBotId: "ranch", recipient: "Ranch hand")
      XCTAssertEqual(route.receiver, "Planner", name)
      XCTAssertEqual(route.partner?.id, "planner", name)

      let narrated = Message(id: "nar-\(name)", role: "assistant", text: "I asked Planner.", toolCall: call)
      let split = AgentHandoff.displayMessages([narrated])
      XCTAssertEqual(split.count, 2, name)
      XCTAssertNil(split[0].toolCall, name)
      XCTAssertEqual(split[1].id, "agent-call:nar-\(name)", name)
      XCTAssertEqual(split[1].origin?.kind, "agent", name)
    }
    let batched = Message(id: "batch", role: "tool", text: "", toolName: "wildbots/message_bot, web_search")
    XCTAssertEqual(batched.presentationOrigin?.kind, "agent")
  }

  func testOnlyRepliesRenderAsMarkdown() {
    XCTAssertTrue(Message(id: "a", role: "assistant", text: "**Done**").isReply)
    XCTAssertTrue(Message(id: "s", role: "user", text: "[Cron delivery: Morning]\n**Weather**").isReply)
    XCTAssertFalse(Message(id: "u", role: "user", text: "**literal** asterisks").isReply)
    XCTAssertFalse(Message(id: "t", role: "tool", text: "output").isReply)
  }

  func testInlineUiStaysAssistantOnlyWhileCardsParseForEveryReply() {
    let html = "```wildbots-html\n" + #"{"version":1,"title":"Planner","html":"<b>Hi</b>"}"# + "\n```"
    let cards = "```agent-ui\n" + #"{"version":1,"cards":[{"id":"list","type":"checklist","title":"Feed","items":[{"id":"hay","text":"Hay"}]}]}"# + "\n```"
    let text = "Intro\n" + html + "\n" + cards
    XCTAssertEqual(ReplyCards.parse(text).compactMap(\.inline).count, 1)
    let scheduled = ReplyCards.parse(text, inlineUi: false)
    XCTAssertTrue(scheduled.allSatisfy { $0.inline == nil })
    XCTAssertEqual(scheduled.compactMap(\.cards).flatMap { $0 }.map(\.id), ["list"])
    XCTAssertTrue(scheduled.first?.markdown?.contains("```wildbots-html") == true, "The fence stays a code block")
  }

  func testToolCallStatusAndWaitingCopyMatchTheWeb() {
    XCTAssertEqual(ToolActivityView.status("running", connected: true), "Running")
    XCTAssertEqual(ToolActivityView.status("running", connected: false), "Last seen running")
    XCTAssertEqual(ToolActivityView.status("failed", connected: true), "Failed")
    XCTAssertEqual(ToolActivityView.status("completed", connected: false), "Completed")
    let running = ToolCall(id: "c", name: "search", status: "running")
    XCTAssertEqual(ToolActivityView.waiting(running, result: nil, connected: true), "Waiting for the result from the server.")
    XCTAssertEqual(ToolActivityView.waiting(running, result: nil, connected: false), "The current tool status will be checked when the server reconnects.")
    XCTAssertNil(ToolActivityView.waiting(running, result: "partial", connected: true))
    XCTAssertNil(ToolActivityView.waiting(ToolCall(id: "d", name: "search", status: "completed"), result: nil, connected: true))
  }

}

/// The sent-message echo, ported from the web's src/app/sent-echo.ts and its tests.
@MainActor final class SentEchoTests: XCTestCase {
  private let sender = Sender(id: "one", name: "One")
  private let request = PendingSubmission(requestId: "req", botId: "bot", text: "Hello there", attachments: [], reviewedInterruption: false)
  private let accepted = Receipt(requestId: "req", status: "accepted", messageId: "row-9")
  private let start = Date(timeIntervalSince1970: 1)
  private func conversation(_ messages: [Message] = [Message(id: "a", role: "assistant", text: "Hi")], _ state: ActivityState = .idle) -> Conversation {
    Conversation(botId: "bot", messages: messages, activity: Activity(state: state), files: [])
  }
  private func step(_ echo: SentEcho?, pending: PendingSubmission? = nil, receipt: Receipt? = nil, sending: Bool = false,
    conversation: Conversation? = nil, sender: Sender?? = nil, now: Date? = nil) -> SentEcho?
  {
    SentEcho.next(echo, pending: pending, receipt: receipt, sending: sending, conversation: conversation ?? self.conversation(),
      sender: sender ?? self.sender, now: now ?? start)
  }
  private var sending: SentEcho { step(nil, pending: request, sending: true)! }
  private func user(_ id: String, _ text: String, from sender: Sender? = nil) -> Message {
    Message(id: id, role: "user", text: text, sender: sender)
  }

  func testAppearsForANewSendAfterTheLastMessageShown() {
    XCTAssertEqual(sending.status, .sending)
    XCTAssertEqual(sending.after, "a")
    XCTAssertEqual(sending.sentAt, "1970-01-01T00:00:01.000Z")
    let shown = SentEcho.transcript(conversation(), [sending])?.messages.last
    XCTAssertEqual(shown, Message(id: "req", role: "user", text: "Hello there", createdAt: sending.sentAt, sender: sender))
    XCTAssertEqual(sending.delivery, SentEcho.Delivery(id: "req", status: .sending))
  }

  func testASteeredSendSaysSoBeforeTheServersCopyArrivesAndAnUnknownOneSaysNothing() throws {
    var steered = accepted; steered.steered = true
    let echo = try XCTUnwrap(step(sending, receipt: steered))
    XCTAssertEqual(SentEcho.transcript(conversation(), [echo])?.messages.last?.steered, true)
    for receipt in [accepted, Receipt(requestId: "req", status: "accepted", messageId: "row-9", steered: false)] {
      let plain = try XCTUnwrap(step(sending, receipt: receipt))
      XCTAssertNil(SentEcho.transcript(conversation(), [plain])?.messages.last?.steered)
    }
  }

  func testAJoinedTurnReceiptIsGuidanceLikeASteer() throws {
    var joined = accepted; joined.turn = "joined"
    let echo = try XCTUnwrap(step(sending, receipt: joined))
    XCTAssertTrue(echo.steered)
    XCTAssertEqual(SentEcho.transcript(conversation(), [echo])?.messages.last?.steered, true)
    for turn in ["started", "queued", "unknown", "something-newer"] {
      var other = accepted; other.turn = turn
      XCTAssertFalse(try XCTUnwrap(step(sending, receipt: other)).steered, turn)
    }
  }

  func testATypedStopPhraseLeavesNoEchoBecauseNothingWasAdmitted() throws {
    var none = accepted; none.turn = "none"
    XCTAssertNil(step(sending, receipt: none), "Accepted, but no copy is coming")
    // Only an accepted receipt can say so; the others leave for their own reasons, as before.
    for status in ["rejected", "interrupted"] {
      var other = none; other.status = status
      XCTAssertNil(step(sending, receipt: other), status)
    }
    var started = accepted; started.turn = "started"
    XCTAssertNotNil(step(sending, receipt: started))
  }

  func testTheReceiptDecodesItsTurnAndAdmittedVersionAndLeavesThemNilWhenAbsent() throws {
    let full = try JSONDecoder().decode(Receipt.self, from: Data(#"{"requestId":"r","status":"accepted","turn":"none","admittedVersion":"12:3","message":"Voice chat ended."}"#.utf8))
    XCTAssertEqual(full.turn, "none"); XCTAssertEqual(full.admittedVersion, "12:3")
    XCTAssertTrue(full.admittedNothing); XCTAssertFalse(full.admitted)
    let older = try JSONDecoder().decode(Receipt.self, from: Data(#"{"requestId":"r","status":"accepted"}"#.utf8))
    XCTAssertNil(older.turn); XCTAssertNil(older.admittedVersion)
    XCTAssertTrue(older.admitted); XCTAssertFalse(older.admittedNothing)
    // A stop phrase is told apart only on an accepted receipt, and only by `none`.
    XCTAssertFalse(Receipt(requestId: "r", status: "rejected", turn: "none").admittedNothing)
    XCTAssertFalse(Receipt(requestId: "r", status: "rejected").admitted)
    XCTAssertTrue(Receipt(requestId: "r", status: "accepted", turn: "joined").joinedRunningWork)
    XCTAssertTrue(Receipt(requestId: "r", status: "accepted", steered: true).joinedRunningWork)
    XCTAssertFalse(Receipt(requestId: "r", status: "accepted", turn: "queued").joinedRunningWork)
  }

  func testWaitsUnconfirmedWhenTheRequestEndsWithoutAReceipt() {
    let echo = step(sending, pending: request)
    XCTAssertEqual(echo?.status, .unconfirmed)
    XCTAssertEqual(echo?.delivery?.status, .unconfirmed)
  }

  func testLeavesWithASendThatDidNotGoThrough() {
    let receipts: [Receipt?] = [Receipt(requestId: "req", status: "rejected"), Receipt(requestId: "req", status: "interrupted"),
      Receipt(requestId: "older", status: "accepted"), nil]
    for receipt in receipts {
      XCTAssertNil(step(sending, receipt: receipt), String(describing: receipt))
    }
  }

  func testStaysAfterAcceptanceUntilTheServersCopyArrivesByRequestOrRowID() throws {
    let kept = try XCTUnwrap(step(sending, receipt: accepted))
    XCTAssertEqual(kept.status, .accepted)
    XCTAssertEqual(kept.messageId, "row-9")
    XCTAssertEqual(kept.acceptedAt, start)
    XCTAssertNil(kept.delivery, "Accepted, it reads as an ordinary message")
    for id in ["req", "row-9"] {
      let arrived = conversation([Message(id: "a", role: "assistant", text: "Hi"), user(id, "Hello there")], .thinking)
      XCTAssertNil(step(kept, receipt: accepted, conversation: arrived))
      XCTAssertEqual(SentEcho.transcript(arrived, [kept]), arrived)
    }
  }

  func testMatchesAnAcceptedCopyByItsWordsOnlyAfterTheMessageLastShown() throws {
    let earlier = user("u0", "Hello there", from: sender)
    let kept = try XCTUnwrap(step(nil, pending: request, sending: true, conversation: conversation([earlier])))
    let acceptedEcho = try XCTUnwrap(step(kept, receipt: accepted, conversation: conversation([earlier])))
    let saved = conversation([earlier, user("u1", " Hello there ", from: sender)], .thinking)
    XCTAssertNil(step(acceptedEcho, receipt: accepted, conversation: saved))
    let someoneElse = conversation([earlier, user("u1", "Hello there", from: Sender(id: "two", name: "Two"))], .thinking)
    XCTAssertNotNil(step(acceptedEcho, receipt: accepted, conversation: someoneElse))
  }

  func testStandsInForAPromptSavedOnlyWhenItsRunEnds() throws {
    var echo = try XCTUnwrap(step(sending, receipt: accepted))
    echo = try XCTUnwrap(step(echo, receipt: accepted, conversation: conversation([], .working), now: start + 90))
    XCTAssertTrue(echo.ran)
    XCTAssertNil(step(echo, receipt: accepted, conversation: conversation([], .done), now: start + 120))
  }

  func testGivesUpOnAnAcceptedMessageWhoseRunNeverShows() throws {
    let echo = try XCTUnwrap(step(sending, receipt: accepted))
    XCTAssertNotNil(step(echo, receipt: accepted, now: start + SentEcho.patience))
    XCTAssertNil(step(echo, receipt: accepted, now: start + SentEcho.patience + 0.001))
  }

  func testIsDrawnOnlyInItsOwnAssistantsConversation() {
    var other = conversation()
    other.botId = "other"
    XCTAssertEqual(SentEcho.transcript(other, [sending]), other)
    XCTAssertEqual(step(sending, pending: request, sending: true, conversation: other), sending)
  }

  func testHandsTheComposerBackOnlyWhileTheSentCopyIsTheDraft() {
    let draft = Draft(text: "Hello there")
    XCTAssertTrue(SentEcho.sendingDraft(draft, pending: request, sending: true))
    XCTAssertFalse(SentEcho.sendingDraft(draft, pending: request, sending: false))
    XCTAssertFalse(SentEcho.sendingDraft(Draft(text: "Something new"), pending: request, sending: true))
    // Marked by its send, only the untouched copy counts, not the same words typed again.
    let marked = Draft(text: "Hello there", seq: 4, sentHash: "h", sentSeq: 4)
    XCTAssertTrue(SentEcho.sendingDraft(marked, pending: request, sending: true))
    var retyped = marked
    retyped.seq = 9
    XCTAssertFalse(SentEcho.sendingDraft(retyped, pending: request, sending: true))
  }

  func testRestoresARefusedMessageInFrontOfNewerTextOnce() {
    let file = FileRef(id: "f1", name: "a.png", mime: "image/png")
    var sent = request
    sent.attachments = [file]
    let typed = Draft(text: "Next", seq: 3)
    let restored = AppStore.draft(restoring: sent, into: typed)
    XCTAssertEqual(restored.text, "Hello there\n\nNext")
    XCTAssertEqual(restored.attachments, [file])
    XCTAssertEqual(restored.seq, 3)
    XCTAssertEqual(AppStore.draft(restoring: sent, into: restored), restored)
    let untouched = Draft(text: "Hello there", attachments: [file])
    XCTAssertEqual(AppStore.draft(restoring: sent, into: untouched), untouched)
  }

  func testLeavesWhenAnotherPersonSignsIn() throws {
    let kept = try XCTUnwrap(step(sending, receipt: accepted))
    XCTAssertNil(step(kept, sender: Sender(id: "two", name: "Two")))
    XCTAssertNil(step(kept, sender: .some(nil)))
  }

  func testKeepsAnAcceptedMessageThatIsNotSavedYetWhileAnotherIsSent() {
    var photo = request
    photo.requestId = "photo"; photo.text = ""; photo.attachments = [FileRef(id: "f1", name: "a.png", mime: "image/png")]
    var guidance = request
    guidance.requestId = "guide"; guidance.text = "Also check the gate"
    func accept(_ id: String) -> Receipt { Receipt(requestId: id, status: "accepted") }
    func steps(_ echoes: [SentEcho], pending: PendingSubmission? = nil, receipt: Receipt? = nil, sending: Bool = false,
      state: ActivityState = .working) -> [SentEcho]
    {
      SentEcho.nextEchoes(echoes, pending: pending, receipt: receipt, sending: sending,
        conversation: conversation([Message(id: "a", role: "assistant", text: "Hi")], state), sender: sender, now: start)
    }
    var echoes = steps([], pending: photo, sending: true)
    echoes = steps(echoes, receipt: accept("photo"))
    XCTAssertEqual(steps(echoes, receipt: accept("photo")), echoes)
    echoes = steps(echoes, pending: guidance, receipt: accept("photo"), sending: true)
    XCTAssertEqual(echoes.map(\.request.requestId), ["photo", "guide"])
    XCTAssertEqual(echoes.map(\.status), [.accepted, .sending])
    XCTAssertEqual(SentEcho.transcript(conversation([Message(id: "a", role: "assistant", text: "Hi")], .working), echoes)?.messages.map(\.id),
      ["a", "photo", "guide"])
    // Guidance refused: the photo stays; its run ends and its row is saved.
    echoes = steps(echoes, receipt: Receipt(requestId: "guide", status: "rejected"))
    XCTAssertEqual(echoes.map(\.request.requestId), ["photo"])
    XCTAssertEqual(steps(echoes, state: .done), [])
  }

  func testShowsTheSameWordsSentTwiceUntilTheServerHasEach() throws {
    var first = try XCTUnwrap(step(nil, pending: request, sending: true))
    first.status = .accepted
    var second = first
    second.request.requestId = "req-2"
    let echoes = [first, second]
    let live = conversation([Message(id: "a", role: "assistant", text: "Hi")], .working)
    XCTAssertEqual(SentEcho.transcript(live, echoes)?.messages.map(\.id), ["a", "req", "req-2"])
  }

  func testAnchorsOnASavedMessageAndNeverMatchesWordsOnceItsAnchorIsGone() throws {
    let live = conversation([user("u0", "continue", from: sender), Message(id: "s-inflight", role: "assistant", text: "Working")], .working)
    var continued = request
    continued.text = "continue"
    var echo = try XCTUnwrap(step(nil, pending: continued, sending: true, conversation: live))
    XCTAssertEqual(echo.after, "u0", "A live reply's row is replaced as it is saved")
    echo.after = "gone"
    echo.status = .accepted
    XCTAssertNotNil(step(echo, receipt: Receipt(requestId: "req", status: "accepted"),
      conversation: conversation([user("u0", "continue", from: sender)], .working)))
  }
}
