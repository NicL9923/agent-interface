import XCTest
@testable import AgentInterface

/// The transcript's chat UX catch-up: code coloring, table copies, the question card, Retry, find in
/// chat, the folded work row, quoting and opening a chat at a message.
@MainActor final class TranscriptFeatureTests: XCTestCase {
  // MARK: Code coloring

  private func kinds(_ code: String, _ language: String) -> [String: SyntaxToken.Kind] {
    var result: [String: SyntaxToken.Kind] = [:]
    for token in SyntaxHighlighter.tokens(code, language: language) ?? [] {
      if let kind = token.kind { result[token.text.trimmingCharacters(in: .whitespacesAndNewlines)] = kind }
    }
    return result
  }

  func testHighlighterColorsTheCommonPartsOfEachLanguage() throws {
    let swift = kinds("// Reads it\nlet level = try await gate.battery(\"north\")\nif level < 0.2 { print(level) }", "swift")
    XCTAssertEqual(swift["// Reads it"], .comment)
    XCTAssertEqual(swift["let"], .keyword); XCTAssertEqual(swift["try"], .keyword); XCTAssertEqual(swift["if"], .keyword)
    XCTAssertEqual(swift["\"north\""], .string)
    XCTAssertEqual(swift["0.2"], .number)
    XCTAssertEqual(swift["print"], .type)
    XCTAssertNil(swift["level"], "A plain identifier stays plain")

    let ts = kinds("const total: number = items.length; /* note */ return `n=${total}`", "typescript")
    XCTAssertEqual(ts["const"], .keyword); XCTAssertEqual(ts["number"], .type); XCTAssertEqual(ts["/* note */"], .comment)
    XCTAssertEqual(ts["`n=${total}`"], .string)

    let python = kinds("def f(x):\n    \"\"\"Doc\nmore\"\"\"\n    return None  # done\n@cache", "py")
    XCTAssertEqual(python["def"], .keyword); XCTAssertEqual(python["\"\"\"Doc\nmore\"\"\""], .string, "A triple-quoted string spans lines")
    XCTAssertEqual(python["None"], .type); XCTAssertEqual(python["# done"], .comment); XCTAssertEqual(python["@cache"], .attribute)

    let json = kinds(#"{"name": "Hay", "count": 3, "ok": true, "none": null}"#, "json")
    XCTAssertEqual(json[#""name""#], .attribute, "A key reads differently from a value")
    XCTAssertEqual(json[#""Hay""#], .string); XCTAssertEqual(json["3"], .number); XCTAssertEqual(json["true"], .type)

    let shell = kinds("echo $HOME ${PATH} # note\nls a#b", "sh")
    XCTAssertEqual(shell["echo"], .type); XCTAssertEqual(shell["$HOME"], .type); XCTAssertEqual(shell["${PATH}"], .type)
    XCTAssertEqual(shell["# note"], .comment)
    XCTAssertFalse((SyntaxHighlighter.tokens("ls a#b", language: "bash") ?? []).contains { $0.kind == .comment },
      "A # inside a word is not a comment")

    let sql = kinds("select id from users where age > 21 -- adults", "SQL")
    XCTAssertEqual(sql["select"], .keyword, "SQL keywords match in any case"); XCTAssertEqual(sql["-- adults"], .comment)

    let rust = SyntaxHighlighter.tokens("fn main<'a>(x: &'a str) { let c = 'c'; }", language: "rust") ?? []
    XCTAssertTrue(rust.contains(SyntaxToken(kind: .string, text: "'c'")))
    XCTAssertFalse(rust.contains { $0.kind == .string && $0.text.contains("'a") }, "A lifetime is not a string")

    let html = SyntaxHighlighter.tokens(#"<div class="a">Hi &amp; bye<!-- c --></div>"#, language: "html") ?? []
    XCTAssertTrue(html.contains(SyntaxToken(kind: .keyword, text: "div")))
    XCTAssertTrue(html.contains(SyntaxToken(kind: .attribute, text: "class")))
    XCTAssertTrue(html.contains(SyntaxToken(kind: .string, text: "\"a\"")))
    XCTAssertTrue(html.contains(SyntaxToken(kind: .comment, text: "<!-- c -->")))

    let diff = SyntaxHighlighter.tokens("--- a\n+++ b\n@@ -1 +1 @@\n-old\n+new\n same", language: "diff") ?? []
    XCTAssertEqual(diff.compactMap(\.kind), [.meta, .meta, .meta, .removed, .added], "A context line stays plain")
    XCTAssertTrue(diff.contains(SyntaxToken(kind: .removed, text: "-old")))
    XCTAssertTrue(diff.contains(SyntaxToken(kind: .added, text: "+new")))
    XCTAssertTrue(diff.contains(SyntaxToken(kind: .meta, text: "@@ -1 +1 @@")))

    let css = kinds(".a { color: #fff; margin: -10px !important; }", "css")
    XCTAssertEqual(css["color"], .attribute); XCTAssertEqual(css["#fff"], .number); XCTAssertEqual(css["10px"], .number)
    XCTAssertEqual(css["!important"], .keyword)

    for language in ["go", "kotlin", "java", "c", "cpp", "ruby", "yaml"] {
      XCTAssertNotNil(SyntaxHighlighter.tokens("x", language: language), "\(language) is known")
    }
    XCTAssertEqual(kinds("package main\nfunc main() {}", "go")["func"], .keyword)
    XCTAssertEqual(kinds("name: ranch\n# c", "yml")["name"], .attribute)
  }

  func testHighlighterKeepsEveryCharacterAndLeavesUnknownOrHugeBlocksPlain() {
    let code = "let a = \"x\" // é 🐴\n\tlet b = 0x1F"
    let tokens = SyntaxHighlighter.tokens(code, language: "swift") ?? []
    XCTAssertEqual(tokens.map(\.text).joined(), code)
    let colored = SyntaxHighlighter.attributed(tokens) { _ in AttributeContainer() }
    XCTAssertEqual(String(colored.characters), code)
    XCTAssertNil(SyntaxHighlighter.tokens(code, language: "brainfudge"))
    XCTAssertNil(SyntaxHighlighter.tokens(code, language: nil))
    XCTAssertNil(SyntaxHighlighter.tokens(String(repeating: "a", count: SyntaxHighlighter.limit + 1), language: "swift"))
  }

  func testCodeIsColoredOnlyOnceItsBlockSettles() {
    let cache = MarkdownCache()
    var styled = 0
    let style: (SyntaxToken.Kind) -> AttributeContainer = { _ in styled += 1; return AttributeContainer() }
    XCTAssertNil(cache.highlighted("let a = 1", language: "swift", settled: false, style: style), "A streaming block stays plain")
    XCTAssertNil(cache.highlighted("let a = 1", language: "klingon", settled: true, style: style))
    let first = cache.highlighted("let a = 1", language: "swift", settled: true, style: style)
    let count = styled
    XCTAssertNotNil(first); XCTAssertGreaterThan(count, 0)
    XCTAssertEqual(cache.highlighted("let a = 1", language: "Swift", settled: true, style: style), first)
    XCTAssertEqual(styled, count, "The second read comes from the cache")
  }

  // MARK: Tables

  func testTablesCopyAsMarkdownAndCSV() throws {
    guard case .table(let table) = Markdown.parse("| Gate | Battery |\n| :--- | ---: |\n| **North** | 18% |\n| South, back | \"76\" \\| ok |").first
    else { return XCTFail("Expected a table") }
    XCTAssertEqual(table.markdown, "| Gate | Battery |\n| --- | ---: |\n| **North** | 18% |\n| South, back | \"76\" \\| ok |")
    XCTAssertEqual(Markdown.parse(table.markdown), [.table(table)], "The copy parses back to the same table")
    XCTAssertEqual(table.csv, "Gate,Battery\r\nNorth,18%\r\n\"South, back\",\"\"\"76\"\" | ok\"")
  }

  // MARK: Questions

  private let one = Question(id: "plan", prompt: "Plan", options: ["First", "Second"])
  private let several = Question(id: "extras", prompt: "Extras", options: ["Hay", "Water", "Feed"], multiple: true)
  private let written = Question(id: "note", prompt: "Note")

  func testASingleChoiceSettlesItsQuestionAndMovesOn() {
    var answers = QuestionAnswers()
    let questions = [one, several, written]
    XCTAssertFalse(answers.complete(questions))
    XCTAssertTrue(answers.choose(1, in: one), "One choice settles the question")
    XCTAssertEqual(answers.answer(one), "Second")
    XCTAssertTrue(answers.choose(0, in: one)); XCTAssertEqual(answers.answer(one), "First", "Another tap changes the choice")
    XCTAssertEqual(answers.next(after: one, in: questions)?.id, "extras")
    XCTAssertFalse(answers.choose(9, in: one), "An option that is not there is ignored")
  }

  func testSeveralChoicesToggleAndGoAsOneJSONArrayWithAWrittenAnswer() {
    var answers = QuestionAnswers()
    XCTAssertFalse(answers.choose(2, in: several)); XCTAssertFalse(answers.choose(0, in: several))
    XCTAssertEqual(answers.answer(several), #"["Hay","Feed"]"#, "Choices read in the options' order")
    _ = answers.choose(2, in: several)
    XCTAssertEqual(answers.answer(several), #"["Hay"]"#)
    answers.writeOwn(several); answers.text["extras"] = "  Salt block, loose "
    XCTAssertEqual(answers.answer(several), #"["Hay","Salt block, loose"]"#, "A comma stays inside its answer")
    answers.writeOwn(several)
    XCTAssertEqual(answers.answer(several), #"["Hay"]"#, "Turning the written answer off drops it")
    _ = answers.choose(0, in: several)
    XCTAssertEqual(answers.answer(several), "", "Nothing chosen is no answer, so Send stays off")
  }

  func testTheRecommendedOptionIsTaggedAndChosenForOneChoiceOnly() {
    let pick = Question(id: "feed", prompt: "Feed", options: ["Hay (Recommended)", "Pellets"], recommended: 0)
    let many = Question(id: "chores", prompt: "Chores", options: ["Water (recommended)", "Fence"], multiple: true, recommended: 0)
    let unmarked = Question(id: "gate", prompt: "Gate", options: ["A (Recommended)", "B (Recommended)"])
    let answers = QuestionAnswers(recommending: [pick, many, unmarked])
    XCTAssertTrue(answers.isSelected(0, pick))
    XCTAssertEqual(answers.answer(pick), "Hay (Recommended)", "The answer is the raw option, marker included")
    XCTAssertEqual(answers.answer(many), "", "Several picks are never made for the person")
    XCTAssertEqual(answers.answer(unmarked), "")
    XCTAssertEqual([pick.label(0), pick.label(1), many.label(0)], ["Hay", "Pellets", "Water"])
    XCTAssertEqual(unmarked.label(0), "A (Recommended)", "Without one recommendation the label stays as written")
    let bare = Question(id: "only", prompt: "Only", options: ["(Recommended)", "Other"], recommended: 0)
    XCTAssertEqual(bare.label(0), "(Recommended)", "A suffix alone stays as text")
    let outOfRange = Question(id: "far", prompt: "Far", options: ["One"], recommended: 4)
    XCTAssertEqual(QuestionAnswers(recommending: [outOfRange]).answer(outOfRange), "")
  }

  func testWritingYourOwnAnswerReplacesASingleChoiceAndGatesSend() {
    var answers = QuestionAnswers()
    let questions = [one, written]
    _ = answers.choose(0, in: one)
    answers.writeOwn(one)
    XCTAssertFalse(answers.isSelected(0, one))
    XCTAssertEqual(answers.answer(one), "", "An empty written answer does not count")
    answers.text["plan"] = "Handle both tomorrow"
    XCTAssertEqual(answers.answer(one), "Handle both tomorrow")
    XCTAssertFalse(answers.complete(questions))
    XCTAssertEqual(answers.next(after: one, in: questions)?.id, "note")
    answers.text["note"] = "   "
    XCTAssertFalse(answers.complete(questions), "Whitespace is not an answer")
    answers.text["note"] = "Thanks"
    XCTAssertTrue(answers.complete(questions))
    XCTAssertNil(answers.next(after: one, in: questions))
    XCTAssertEqual(answers.payload(questions), ["plan": "Handle both tomorrow", "note": "Thanks"])
    _ = answers.choose(1, in: one)
    XCTAssertEqual(answers.answer(one), "Second", "Choosing an option again leaves the written answer")
  }

  func testNextQuestionWrapsToAnEarlierUnansweredOne() {
    var answers = QuestionAnswers()
    _ = answers.choose(0, in: several)
    XCTAssertEqual(answers.next(after: several, in: [one, several, written])?.id, "note")
    answers.text["note"] = "Done"
    XCTAssertEqual(answers.next(after: written, in: [one, several, written])?.id, "plan")
  }

  // MARK: Retry

  private func conversation(_ messages: [Message], _ state: ActivityState, session: String? = "session") -> Conversation {
    Conversation(botId: "bot", sessionId: session, messages: messages, activity: Activity(state: state), files: [])
  }

  func testRetryIsOfferedOnlyForAFailedTurnWithoutAReply() {
    let prompt = Message(id: "p", role: "user", text: "Is the gate closed?", files: [FileRef(id: "f", name: "gate.jpg", mime: "image/jpeg")])
    let tool = Message(id: "t", role: "tool", text: "Timed out", toolCall: ToolCall(id: "c", name: "gate", status: "failed"))
    XCTAssertEqual(RetryTurn.target(conversation([prompt, tool], .failed))?.id, "p")
    XCTAssertEqual(RetryTurn.target(conversation([prompt, Message(id: "e", role: "assistant", text: "  ")], .failed))?.id, "p",
      "An empty assistant row is no reply")
    XCTAssertNil(RetryTurn.target(conversation([prompt, tool], .idle)), "Only a failed run offers Retry")
    XCTAssertNil(RetryTurn.target(conversation([prompt, tool], .working)))
    XCTAssertNil(RetryTurn.target(conversation([prompt, Message(id: "a", role: "assistant", text: "Closed.")], .failed)),
      "A reply after the message means the turn answered")
    let scheduled = Message(id: "s", role: "user", text: "[Cron delivery: hay] Done", origin: MessageOrigin(kind: "scheduled", visibility: "conversation"))
    XCTAssertEqual(RetryTurn.target(conversation([prompt, scheduled], .failed))?.id, "p", "A scheduled delivery is not the person's message")
    XCTAssertNil(RetryTurn.target(conversation([], .failed)))
  }

  // MARK: Find in chat

  private func hit(_ id: String?, session: String = "session", bot: String = "bot", offset: Int? = nil) -> SearchHit {
    SearchHit(botId: bot, botName: "Bot", sessionId: session, title: "", snippet: "", messageId: id, offset: offset)
  }

  func testFindIndexesRenderedOccurrencesIncludingCodeBelowThePreview() {
    let code = (1...40).map { "step \($0)" }.joined(separator: "\n")
    let message = Message(id: "a", role: "assistant", text: "[Step](https://example.com/step) **STEP**\n\n```swift\n\(code)\n```")
    let matches = FindMatches.merge(loaded: [message], query: " step ", hits: [], botId: "bot", sessionId: nil)
    XCTAssertEqual(matches.map(\.occurrence), Array(0..<42))
    let last = FindMatches.passages(message, query: "step").last
    XCTAssertEqual(last.map { String($0.text[$0.range.lowerBound...]).prefix(7) }, "step 40")
  }

  func testFindMergesUnloadedHistoryFromTheCanonicalSessionFirst() {
    let loaded = [Message(id: "m10", role: "user", text: "Gate check"), Message(id: "m11", role: "assistant", text: "The gate is closed"),
      Message(id: "m12", role: "tool", text: "gate log", toolCall: ToolCall(id: "c", name: "gate", status: "completed"))]
    let hits = [hit("m11"), hit("m3", offset: 3), hit("m1", offset: 1), hit("m3", offset: 3), hit("old", session: "other"),
      hit("theirs", bot: "kitchen"), hit(nil), hit("m12")]
    let matches = FindMatches.merge(loaded: loaded, query: "gate", hits: hits, botId: "bot", sessionId: "session")
    XCTAssertEqual(matches, [.init(id: "m1", loaded: false), .init(id: "m3", loaded: false), .init(id: "m10", loaded: true), .init(id: "m11", loaded: true)],
      "Older hits lead in session order; loaded, duplicate, other-session, other-assistant and activity rows do not repeat")
    XCTAssertEqual(FindMatches.merge(loaded: loaded, query: "gate", hits: hits, botId: "bot", sessionId: nil).map(\.id), ["m10", "m11"],
      "Without a canonical session only loaded messages count")
    XCTAssertEqual(FindMatches.merge(loaded: loaded, query: "  ", hits: hits, botId: "bot", sessionId: "session"), [])
    XCTAssertEqual(FindMatches.status(position: 2, count: 4), "3 of 4")
    XCTAssertEqual(FindMatches.status(position: nil, count: 4), "4 matches")
    XCTAssertEqual(FindMatches.status(position: nil, count: 1), "1 match")
    XCTAssertEqual(FindMatches.status(position: nil, count: 0), "0 matches")
  }

  func testFindIncludesBotMessageBodiesAndExcludesOtherInternalActivity() {
    let messages = [
      Message(id: "incoming", role: "user", text: "Message from Planner: Check the gate"),
      Message(id: "reply", role: "assistant", text: "The gate is shut", origin: MessageOrigin(kind: "agent", visibility: "activity", name: "Planner")),
      Message(id: "narrated", role: "assistant", text: "I sent Planner a message", toolCall: ToolCall(id: "call", name: "message_agent", arguments: #"{"target":"Planner","message":"Check the gate"}"#, status: "completed")),
      Message(id: "diagnostic", role: "assistant", text: "Gate diagnostic", origin: MessageOrigin(kind: "diagnostic", visibility: "activity")),
    ]
    XCTAssertEqual(FindMatches.merge(loaded: messages, query: "gate", hits: [], botId: "bot", sessionId: nil).map(\.id),
      ["incoming", "reply", "agent-call:narrated"])
  }

  // MARK: Folded work

  func testBotMessagesStayInOrderAndGroupOnlyConsecutiveExchanges() throws {
    let incoming = Message(id: "in", role: "user", text: "Message from Planner: Check the gate")
    let reply = Message(id: "reply", role: "assistant", text: "The gate is shut", origin: MessageOrigin(kind: "agent", visibility: "activity", name: "Planner"))
    let tool = Message(id: "tool", role: "tool", text: "Done", toolCall: ToolCall(id: "read", name: "read_file", status: "completed"))
    let next = Message(id: "next", role: "user", text: "Message from Planner: Check the barn")
    let human = Message(id: "human", role: "user", text: "Thanks", sender: Sender(id: "one", name: "One"))
    let turn = try XCTUnwrap(conversation([incoming, reply, tool, next, human], .idle).presentationTurns.first)
    let rows = turn.transcriptRows(advanced: false)
    XCTAssertEqual(rows.map(\.id), ["exchange-in", "exchange-next", "work"])
    let groups = rows.compactMap { row -> [String]? in
      if case .exchanges(let messages) = row { return messages.map(\.id) }; return nil
    }
    XCTAssertEqual(groups, [["in", "reply"], ["next"]])
    XCTAssertEqual(WorkSummary(turn).detail, "1 tool call")
  }

  func testOrdinaryRepliesDoNotJoinAcrossBotExchanges() throws {
    let before = Message(id: "before", role: "assistant", text: "Checking the ranch.")
    // Conversation-visible exchanges do not create a work anchor. Their provenance must break the reply run.
    let origin = MessageOrigin(kind: "agent", visibility: "conversation", name: "Planner")
    let incoming = Message(id: "in", role: "user", text: "Message from Planner: Check the gate", origin: origin)
    let botReply = Message(id: "botReply", role: "assistant", text: "The gate is shut", origin: origin)
    let after = Message(id: "after", role: "assistant", text: "All done", origin: MessageOrigin(kind: "human", visibility: "conversation"))
    let turn = try XCTUnwrap(conversation([before, incoming, botReply, after], .idle).presentationTurns.first)
    let shown = turn.messages.filter { $0.isConversationVisible || $0.isAgentExchange }
    let indexes = turn.transcriptRows(advanced: false).compactMap { row -> Int? in
      if case .message(let index, _) = row { return index }; return nil
    }
    XCTAssertEqual(indexes, [0, 3])
    XCTAssertTrue(turn.replyRun(at: 0, in: shown).endsRun)
    let afterIndex = try XCTUnwrap(shown.firstIndex { $0.id == "after" })
    XCTAssertFalse(turn.replyRun(at: afterIndex, in: shown).continued)
  }

  func testNarratedHandoffKeepsTheReplyAndShowsItsOutgoingMessage() throws {
    let narration = Message(id: "narration", role: "assistant", text: "I asked Planner to check the gate.", toolCall: ToolCall(id: "call", name: "message_agent", arguments: #"{"target":"Planner","message":"Check the north gate."}"#, status: "completed"))
    let turn = try XCTUnwrap(conversation([narration], .idle).presentationTurns.first)
    XCTAssertEqual(turn.transcriptRows(advanced: false).map(\.id), ["message-narration", "exchange-agent-call:narration"])
    XCTAssertEqual(turn.displayMessages.map(\.text), [narration.text, ""])
    let call = try XCTUnwrap(turn.displayMessages.last)
    XCTAssertEqual(AgentHandoff(message: call).body, "Check the north gate.")
    XCTAssertEqual(AgentHandoff.runs([narration]).map { $0.map(\.id) }, [["narration"], ["agent-call:narration"]])
    XCTAssertTrue(WorkSummary(turn).counts.isEmpty)
  }

  func testBotRepliesKeepTheirTextAndSeparateHandoffsFromOrdinaryTools() throws {
    let incoming = Message(id: "in", role: "user", text: "Message from Planner: Coordinate dinner")
    let origin = MessageOrigin(kind: "agent", visibility: "activity", name: "Planner")
    let sent = Message(id: "sent", role: "assistant", text: "I will ask Kitchen.", toolCall: ToolCall(id: "send", name: "message_agent", arguments: #"{"target":"Kitchen","message":"Handle dinner"}"#, status: "completed"), origin: origin)
    let checked = Message(id: "checked", role: "assistant", text: "The gate is shut", toolCall: ToolCall(id: "read", name: "read_file", status: "completed"), origin: origin)
    let file = Message(id: "file", role: "assistant", text: "", files: [FileRef(id: "report", name: "report.txt", mime: "text/plain", size: 12)], toolCall: ToolCall(id: "write", name: "write_file", status: "completed"), origin: origin)
    let empty = Message(id: "tool-only", role: "assistant", text: "", toolCall: ToolCall(id: "search", name: "web_search", status: "completed"), origin: origin)
    let turn = try XCTUnwrap(conversation([incoming, sent, checked, file, empty], .idle).presentationTurns.first)
    let replies = turn.displayMessages.filter(\.isAgentExchange)
    XCTAssertEqual(replies.map(\.id), ["in", "sent", "agent-call:sent", "checked", "file"])
    let sentReply = try XCTUnwrap(replies.first { $0.id == "sent" })
    let outgoing = try XCTUnwrap(replies.first { $0.id == "agent-call:sent" })
    let checkedReply = try XCTUnwrap(replies.first { $0.id == "checked" })
    XCTAssertEqual(sentReply.text, "I will ask Kitchen.")
    XCTAssertNil(sentReply.toolCall)
    XCTAssertEqual(AgentHandoff(message: outgoing).body, "Handle dinner")
    XCTAssertEqual(checkedReply.text, "The gate is shut")
    XCTAssertNil(checkedReply.toolCall)
    XCTAssertEqual(replies.first { $0.id == "file" }?.files?.map(\.name), ["report.txt"])
    XCTAssertEqual(turn.intermediateGroups.map(\.id), ["Tool calls"])
    XCTAssertEqual(WorkSummary(turn).detail, "3 tool calls")
  }

  func testWorkFoldsIntoOneRowWithItsDurationAndCounts() throws {
    let messages = [
      Message(id: "p", role: "user", text: "Check it", createdAt: "2026-10-24T15:00:00.000Z"),
      Message(id: "n", role: "assistant", text: "Checking.", reasoning: "Look at the log"),
      Message(id: "t1", role: "assistant", text: "", toolCall: ToolCall(id: "c1", name: "web_search", status: "completed", startedAt: "2026-10-24T15:00:04.000Z", completedAt: "2026-10-24T15:00:20.000Z")),
      Message(id: "t2", role: "tool", text: "ok", toolCall: ToolCall(id: "c2", name: "read_file", status: "completed")),
      Message(id: "s", role: "assistant", text: "", toolCall: ToolCall(id: "c3", name: "delegate_task", status: "completed")),
      Message(id: "a", role: "assistant", text: "Done.", createdAt: "2026-10-24T15:02:14.000Z"),
    ]
    let turn = try XCTUnwrap(conversation(messages, .idle).presentationTurns.first)
    XCTAssertEqual(turn.transcriptRows(advanced: false).map(\.id), ["message-p", "message-n", "work", "message-a"])
    XCTAssertEqual(turn.transcriptRows(advanced: true).map(\.id), ["message-p", "work", "message-n", "message-a"],
      "With reasoning shown, the fold sits where the reasoning would have")
    let summary = WorkSummary(turn)
    XCTAssertEqual(summary.label(live: false), "Worked for 2m 14s · 2 tool calls, 1 subagent")
    let start = try XCTUnwrap(ServerDate.parse("2026-10-24T15:00:00.000Z"))
    XCTAssertEqual(summary.label(live: true, now: start.addingTimeInterval(65)), "Working for 1m 5s · 2 tool calls, 1 subagent")

    var untimed = messages.map { message -> Message in var copy = message; copy.createdAt = nil; copy.toolCall?.startedAt = nil; copy.toolCall?.completedAt = nil; return copy }
    let plain = WorkSummary(try XCTUnwrap(conversation(untimed, .idle).presentationTurns.first))
    XCTAssertEqual(plain.label(live: false), "2 tool calls, 1 subagent", "Without times there is no duration")
    XCTAssertEqual(plain.label(live: true), "Working · 2 tool calls, 1 subagent")
    untimed = [untimed[0], untimed[1], untimed[5]]
    let reasoningOnly = try XCTUnwrap(conversation(untimed, .idle).presentationTurns.first)
    XCTAssertEqual(reasoningOnly.transcriptRows(advanced: false).map(\.id), ["message-p", "message-n", "message-a"], "No work, no fold")
    XCTAssertEqual(WorkSummary(reasoningOnly).label(live: false), "Reasoning")
  }

  func testWorkDurationsAndGroupNouns() {
    XCTAssertEqual(WorkSummary.duration(45.9), "45s")
    XCTAssertEqual(WorkSummary.duration(120), "2m")
    XCTAssertEqual(WorkSummary.duration(134), "2m 14s")
    XCTAssertEqual(WorkSummary.duration(3600), "1h")
    XCTAssertEqual(WorkSummary.duration(3780), "1h 3m")
    XCTAssertEqual(WorkSummary.noun("Scheduled jobs", 2), "scheduled handoffs")
    XCTAssertEqual(WorkSummary.noun("Background processes", 1), "background process")
    XCTAssertEqual(WorkSummary.noun("Bot messages", 3), "bot messages")
    XCTAssertEqual(WorkSummary.noun("Diagnostics", 1), "diagnostic")
  }

  func testLiveWorkNamesTheRunningToolAndTheLatestReasoningLine() throws {
    let messages = [Message(id: "p", role: "user", text: "Weather?"),
      Message(id: "r-inflight", role: "assistant", text: "", reasoning: "First thought.\n\n  Need a fresh forecast.  \n")]
    let turn = conversation(messages, .working).presentationTurns.last
    let live = LiveWork(turn: turn, toolCalls: [ToolCall(id: "done", name: "read", status: "completed"), ToolCall(id: "c", name: "web_search", status: "running")])
    XCTAssertEqual(live.receipt, "Action in progress · Web search")
    XCTAssertEqual(live.reasoning, "Need a fresh forecast.")
    XCTAssertNil(LiveWork(turn: turn, toolCalls: [ToolCall(id: "done", name: "read", status: "completed")]).receipt)
  }

  // MARK: Quotes

  func testAQuoteIsABlockQuoteWithRoomToAnswer() {
    XCTAssertEqual(ReplyQuote.block("  First line\n\nSecond line\n"), "> First line\n>\n> Second line\n\n")
  }

  // MARK: Store

  /// The fake app server's state. The lock guards it: URLSession answers off the main actor.
  private final class Box: @unchecked Sendable {
    let lock = NSLock()
    var messages: [[String: Any]] = []
    var state = "failed"
    var runId = "run-1"
    /// Status for a POST of a message, and the receipt status a 200 carries.
    var sendStatus = 200
    var receipt = "accepted"
    /// The receipt's `turn`, when the server reports one.
    var turn: String?
    /// The server's claim for the failed turn, as `retry` in the conversation.
    var claim: [String: Any]?
    /// Receipts for `GET /submissions/:id`, one per check; the last one repeats.
    var checks: [String] = ["uncertain"]
    var idempotency = true
    /// The conversation's ETag. Set, a read that names it is answered 304, as the app server does.
    var etag: String?
  }
  /// The fake app server's routes. Nonisolated: URLSession calls it off the main actor.
  nonisolated private static func answer(_ request: URLRequest, _ box: Box) -> FakeServer.Reply {
    let path = request.url?.path ?? ""
    func json(_ object: Any) -> String { String(decoding: try! JSONSerialization.data(withJSONObject: object), as: UTF8.self) }
    return box.lock.withLock {
      if path == "/api/bots/bot/messages" {
        guard box.sendStatus == 200 else { return .init(status: box.sendStatus, body: #"{"error":"Refused"}"#) }
        let id = (FakeExchange.body(request).flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] })?["requestId"] as? String ?? ""
        // A stop phrase admitted nothing, so the failed turn stays failed.
        if box.receipt == "accepted" && box.turn != "none" { box.state = "thinking" }
        var receipt: [String: Any] = ["requestId": id, "status": box.receipt, "messageId": id]
        if let turn = box.turn { receipt["turn"] = turn; if turn == "none" { receipt["message"] = "Voice chat ended." } }
        return .init(body: json(receipt))
      }
      if path.hasPrefix("/api/submissions/") {
        let status = box.checks.count > 1 ? box.checks.removeFirst() : box.checks.first ?? "uncertain"
        return .init(body: json(["requestId": request.url!.lastPathComponent, "status": status]))
      }
      if path == "/api/bots/bot/conversation" {
        if let etag = box.etag, request.value(forHTTPHeaderField: "If-None-Match") == etag { return .init(status: 304, body: "") }
        let start = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "start" }?.value
        let from = start.flatMap { id in box.messages.firstIndex { $0["id"] as? String == id } } ?? max(0, box.messages.count - 2)
        var body: [String: Any] = ["botId": "bot", "sessionId": "session", "messages": Array(box.messages[from...]), "earlier": from,
          "activity": ["state": box.state, "runId": box.runId], "approvals": [], "files": [],
          "draft": ["text": "Keep my words", "attachments": [], "revision": 1]]
        if let claim = box.claim, box.state == "failed" { body["retry"] = claim }
        return .init(body: json(body), headers: box.etag.map { ["ETag": $0] } ?? [:])
      }
      return .init()
    }
  }
  private var stores: [AppStore] = []
  /// Held for the test: the fake network keeps its servers weakly, so a dropped one stops answering.
  private var servers: [FakeServer] = []
  override func tearDown() async throws {
    for value in stores {
      value.suspend()
      if let scope = value.scope {
        for key in UserDefaults.standard.dictionaryRepresentation().keys where key.hasPrefix("native.\(scope).") { UserDefaults.standard.removeObject(forKey: key) }
      }
    }
    stores = []
    servers = []
    try await super.tearDown()
  }
  private func store(_ box: Box) async throws -> (AppStore, FakeServer) {
    let server = FakeServer { Self.answer($0, box) }
    let value = AppStore(); value.api = server.api()
    value.retryCheckDelays = (.milliseconds(20), .milliseconds(80))
    let idempotency = box.lock.withLock { box.idempotency }
    let supported = Capability(supported: true)
    value.bootstrap = try minimalBootstrap(
      user: "transcript-\(UUID().uuidString)", bots: [fixtureBot("bot", model: "test")],
      capabilities: ["chat": supported, "steering": supported, "idempotency": Capability(supported: idempotency)])
    value.selectedBotId = "bot"
    await value.refreshConversation()
    value.draft = Draft(text: "Keep my words", attachments: [], dirty: false, baseRevision: 1); value.draftReady = true
    stores.append(value); servers.append(server)
    return (value, server)
  }
  private func failedTurn(_ box: Box) {
    box.lock.withLock {
      box.messages = [["id": "p", "role": "user", "text": "Is the gate closed?", "files": [["id": "f", "name": "gate.jpg", "mime": "image/jpeg"]]],
        ["id": "t", "role": "tool", "text": "Timed out", "toolCall": ["id": "c", "name": "gate", "status": "failed"]]]
    }
  }
  private func sends(_ server: FakeServer) throws -> [[String: Any]] {
    try server.requests.filter { $0.url?.path == "/api/bots/bot/messages" }
      .map { try XCTUnwrap(FakeExchange.body($0).flatMap { try JSONSerialization.jsonObject(with: $0) as? [String: Any] }) }
  }
  private func checks(_ server: FakeServer, _ id: String) -> Int {
    server.requests.filter { $0.url?.path == "/api/submissions/\(id)" }.count
  }

  func testRetryRequestIDsMatchTheSharedVectors() {
    // docs/native-api.md and tests/messages/retry-id.test.ts hold the same vectors.
    XCTAssertEqual(RetryTurn.requestId(botId: "ranch", retryOf: "msg-42", runId: "run-7"), "97260a13-beba-8fb5-9218-204b5e8a2010")
    XCTAssertEqual(RetryTurn.requestId(botId: "ranch", retryOf: "msg-42", runId: ""), "3bba2658-e84c-8ad5-a391-77d34308f4b8")
    XCTAssertEqual(RetryTurn.requestId(botId: "café", retryOf: "👋", runId: "run"), "f0431e86-8678-8bc4-92de-7d27336108fb")
    // The server takes only the exact derived ID, in lowercase; `UUID().uuidString` would be uppercase.
    let id = RetryTurn.requestId(botId: "Ranch", retryOf: "MSG", runId: "RUN")
    XCTAssertEqual(id, id.lowercased())
    XCTAssertEqual(id.split(separator: "-").map(\.count), [8, 4, 4, 4, 12])
    XCTAssertEqual(Array(id)[14], "8", "Version 8"); XCTAssertTrue("89ab".contains(Array(id)[19]), "RFC 9562 variant")
  }

  func testRetrySendsTheTurnsOwnIDWithoutTouchingTheDraft() async throws {
    let box = Box(); failedTurn(box)
    let (value, server) = try await store(box)
    value.editComposer { $0.text = "A different draft" }
    let draft = value.draft
    XCTAssertEqual(value.retryOffer?.message.id, "p")
    await value.retry()
    let body = try XCTUnwrap(sends(server).first)
    XCTAssertEqual(try sends(server).count, 1)
    XCTAssertEqual(body["requestId"] as? String, RetryTurn.requestId(botId: "bot", retryOf: "p", runId: "run-1"))
    XCTAssertEqual(body["retryOf"] as? String, "p")
    XCTAssertEqual(body["text"] as? String, "Is the gate closed?")
    XCTAssertEqual((body["attachments"] as? [[String: Any]])?.first?["id"] as? String, "f")
    XCTAssertNil(body["draftBaseRevision"], "A retry is not written on a draft")
    XCTAssertNil(body["reviewedUncertain"])
    XCTAssertEqual(value.draft.text, draft.text, "The draft stays as it was")
    XCTAssertNil(value.pending, "A retry leaves the composer's own send alone")
    XCTAssertEqual(value.haptic?.kind, .sent)
    XCTAssertNil(value.retryOffer, "Working again, the turn offers no Retry")
  }

  func testARetryTheServerRefusedHidesRetryAndPutsTheMessageBackOnRequest() async throws {
    let box = Box(); failedTurn(box); box.receipt = "rejected"
    let (value, server) = try await store(box)
    await value.retry()
    XCTAssertNil(value.retryOffer, "The same ID would be refused again")
    XCTAssertEqual(value.retryRefusal?.text, "WildBots didn't take the retry.")
    XCTAssertEqual(value.draft.text, "Keep my words", "A refused retry never goes into the draft by itself")
    XCTAssertEqual(value.haptic?.kind, .failed)
    await value.retry()
    XCTAssertEqual(try sends(server).count, 1)
    // Put back: after the draft's own words and files, never replacing them.
    value.editComposer { $0.attachments = [FileRef(id: "mine", name: "mine.txt", mime: "text/plain")] }
    XCTAssertEqual(value.putRetriedMessageInDraft(try XCTUnwrap(value.retryRefusal?.message)), 0)
    XCTAssertEqual(value.draft.text, "Keep my words\n\nIs the gate closed?")
    XCTAssertEqual(value.draft.attachments.map(\.id), ["mine", "f"])
    // Never while the draft is on its way.
    value.pending = PendingSubmission(requestId: "r", botId: "bot", text: value.draft.text, attachments: value.draft.attachments,
      reviewedInterruption: false)
    value.sendingRequests[value.selectedBotId ?? "bot"] = "test-request"
    XCTAssertNil(value.putRetriedMessageInDraft(try XCTUnwrap(value.retryRefusal?.message)))
    XCTAssertEqual(value.draft.text, "Keep my words\n\nIs the gate closed?")
    value.sendingRequests = [:]; value.pending = nil
  }

  func testARetryThatAdmittedNothingIsExplainedAsRefusedWithoutASentCue() async throws {
    // A typed stop phrase's receipt (`turn: none`, retired runtime only): accepted, but nothing reached the assistant.
    let box = Box(); failedTurn(box); box.turn = "none"
    let (value, _) = try await store(box)
    await value.retry()
    XCTAssertNil(value.retryOffer, "The server answers that ID the same way again")
    XCTAssertEqual(value.retryRefusal?.text, "WildBots didn't take the retry. Voice chat ended.")
    XCTAssertNil(value.haptic, "Nothing was sent, and nothing failed either")
    // Every other turn an accepted retry reports is a retry that went through.
    for turn in [nil, "started", "queued", "joined", "unknown"] {
      let box = Box(); failedTurn(box); box.turn = turn
      let (value, _) = try await store(box)
      await value.retry()
      XCTAssertNil(value.retryRefusal, "turn \(turn ?? "absent")")
      XCTAssertEqual(value.haptic?.kind, .sent, "turn \(turn ?? "absent")")
    }
  }

  func testTheServersClaimOfAStopPhraseRetryExplainsItselfAfterAReload() async throws {
    let box = Box(); failedTurn(box)
    box.claim = ["requestId": RetryTurn.requestId(botId: "bot", retryOf: "p", runId: "run-1"), "status": "accepted",
      "turn": "none", "retryOf": "p"]
    let (value, _) = try await store(box)
    XCTAssertEqual(value.retryRefusal?.text, "WildBots didn't take the retry.")
    box.lock.withLock { box.claim?["turn"] = "started" }
    await value.refreshConversation()
    XCTAssertNil(value.retryRefusal, "An accepted claim whose turn started is no refusal")
  }

  func testTheServersRefusedClaimExplainsItselfAfterAReload() async throws {
    let box = Box(); failedTurn(box)
    box.claim = ["requestId": RetryTurn.requestId(botId: "bot", retryOf: "p", runId: "run-1"), "status": "interrupted",
      "message": "The assistant stopped.", "retryOf": "p"]
    let (value, _) = try await store(box)
    XCTAssertNil(value.retryOffer)
    XCTAssertEqual(value.retryRefusal?.text, "WildBots didn't take the retry. The assistant stopped.")
    value.editComposer { $0.text = "  " }
    value.putRetriedMessageInDraft(try XCTUnwrap(value.retryRefusal?.message))
    XCTAssertEqual(value.draft.text, "Is the gate closed?", "A blank draft takes the message as it is")
    XCTAssertEqual(value.draft.attachments.map(\.id), ["f"])
  }

  func testARetryTheServerRefusedOutrightComesBackWithTheSameID() async throws {
    let box = Box(); failedTurn(box); box.sendStatus = 409
    let (value, server) = try await store(box)
    await value.retry()
    XCTAssertEqual(value.error, "Refused"); XCTAssertEqual(value.haptic?.kind, .failed)
    XCTAssertEqual(value.retryOffer?.enabled, true, "Nothing was claimed, so Retry comes back")
    box.lock.withLock { box.sendStatus = 200 }
    await value.retry()
    let ids = try sends(server).map { $0["requestId"] as? String }
    XCTAssertEqual(ids.count, 2); XCTAssertEqual(ids[0], ids[1], "Never a new ID for the same failed turn")
  }

  func testAnUnconfirmedRetryIsCheckedByItsIDAndResentOnlyAsReviewed() async throws {
    let box = Box(); failedTurn(box); box.sendStatus = 503
    let (value, server) = try await store(box)
    let id = RetryTurn.requestId(botId: "bot", retryOf: "p", runId: "run-1")
    await value.retry()
    XCTAssertEqual(value.retryOffer?.checking, true)
    XCTAssertEqual(value.retryOffer?.enabled, true, "The server can look the request up, so Retry may send it again")
    try await until { self.checks(server, id) >= 2 }
    box.lock.withLock { box.sendStatus = 200; box.receipt = "uncertain" }
    await value.retry()
    let again = try XCTUnwrap(sends(server).last)
    XCTAssertEqual(again["requestId"] as? String, id); XCTAssertEqual(again["reviewedUncertain"] as? Bool, true)
    box.lock.withLock { box.checks = ["accepted"] }
    try await until { value.retryOffer == nil }
    XCTAssertEqual(try sends(server).count, 2)
  }

  func testWithoutLookupsAnUnconfirmedRetryIsNeverSentAgain() async throws {
    let box = Box(); failedTurn(box); box.sendStatus = 503; box.idempotency = false
    let (value, server) = try await store(box)
    await value.retry()
    XCTAssertEqual(value.retryOffer?.checking, true)
    XCTAssertEqual(value.retryOffer?.enabled, false)
    await value.retry()
    XCTAssertEqual(try sends(server).count, 1)
  }

  func testTheServersClaimSettlesRetryOrIsFollowedByItsID() async throws {
    let box = Box(); failedTurn(box)
    box.claim = ["requestId": "first-claim", "status": "accepted", "retryOf": "p"]
    let (value, server) = try await store(box)
    XCTAssertNil(value.retryOffer, "Another device already retried this turn")
    box.lock.withLock { box.claim = ["requestId": "first-claim", "status": "uncertain", "retryOf": "p"] }
    await value.refreshConversation()
    XCTAssertEqual(value.retryOffer?.checking, true); XCTAssertEqual(value.retryOffer?.followed, "first-claim")
    try await until { self.checks(server, "first-claim") >= 1 }
    box.lock.withLock { box.claim = ["requestId": "first-claim", "status": "accepted", "retryOf": "older"] }
    await value.refreshConversation()
    XCTAssertEqual(value.retryOffer?.checking, false, "A claim for another message is not this turn's")
  }

  func testChecksStopOnceTheTurnMovesOn() async throws {
    let box = Box(); failedTurn(box); box.sendStatus = 503
    let (value, server) = try await store(box)
    let id = RetryTurn.requestId(botId: "bot", retryOf: "p", runId: "run-1")
    await value.retry()
    try await until { self.checks(server, id) >= 1 }
    box.lock.withLock { box.state = "thinking"; box.runId = "run-2" }
    await value.refreshConversation()
    XCTAssertNil(value.retryOffer)
    let count = checks(server, id)
    // Absence: several times the slowest check interval passes without another check.
    try await Task.sleep(for: .milliseconds(400))
    XCTAssertEqual(checks(server, id), count)
  }

  /// The roster is published while the person is elsewhere, as every 45 s refresh does. Coming back, the server
  /// answers 304, so the shown copy is the cached one: it must still name the failed run Retry resends.
  func testRetryAfterLeavingAFailedChatSendsTheSameIDWhenTheServerAnswers304() async throws {
    let box = Box(); failedTurn(box); box.etag = #"W/"failed-turn""#
    let (value, server) = try await store(box)
    value.widgetSnapshotURL = FileManager.default.temporaryDirectory.appendingPathComponent("retry-\(UUID().uuidString).json")
    defer { WidgetSyncCache.clear() }
    await value.select(nil)
    value.bootstrap?.bots[0].activity = .failed
    value.publishWidgetSnapshot()
    await value.select("bot")
    // The draft is read alongside the conversation, so look for the conversation's own last read.
    XCTAssertEqual(server.requests.last { $0.url?.path == "/api/bots/bot/conversation" }?.value(forHTTPHeaderField: "If-None-Match"),
      #"W/"failed-turn""#, "Coming back asks whether the failed chat changed, and hears it did not")
    await value.retry()
    XCTAssertEqual(try sends(server).first?["requestId"] as? String,
      RetryTurn.requestId(botId: "bot", retryOf: "p", runId: "run-1"))
  }

  func testTheClearPushBadgeIsReadBesideAps() {
    XCTAssertEqual(AppBadge.cleared(["aps": ["content-available": 1], "clear": ["tags": ["a"]], "badge": 3]), 3)
    XCTAssertEqual(AppBadge.cleared(["badge": 0]), 0)
    XCTAssertNil(AppBadge.cleared(["aps": ["badge": 3]]), "The clear push's count sits beside aps")
    XCTAssertNil(AppBadge.cleared(["badge": -1])); XCTAssertNil(AppBadge.cleared(["badge": "2"]))
    XCTAssertNil(AppBadge.cleared(["badge": true])); XCTAssertNil(AppBadge.cleared(["badge": 1.5]))
  }

  func testTheOpenChatCountsItsRosterDecisionAndItsLoadedRequests() async throws {
    let box = Box(); box.state = "idle"
    let (value, _) = try await store(box)
    value.conversationShown("bot", true)
    XCTAssertEqual(value.badgeCount, 0)
    value.conversation?.attention = [Attention(id: "q", kind: "clarify", title: "Which?", detail: "")]
    XCTAssertEqual(value.badgeCount, 1, "A question loaded in the open chat waits on a decision")
    value.conversation?.attention = []
    value.bootstrap?.bots[0].activity = .waiting
    XCTAssertEqual(value.badgeCount, 1, "As on the server, the roster's waiting state counts even when the chat loaded none")
  }

  func testOpeningAtAnUnloadedMessageLoadsFromItAndFocusesIt() async throws {
    let box = Box(); box.state = "idle"
    box.messages = (1...6).map { ["id": "m\($0)", "role": $0 % 2 == 1 ? "user" : "assistant", "text": "Message \($0)"] }
    let (value, server) = try await store(box)
    XCTAssertEqual(value.conversation?.messages.map(\.id), ["m5", "m6"])
    let request = value.conversationRequest
    await value.openConversation(botId: "bot", atMessage: "m2")
    XCTAssertNotEqual(value.conversationRequest, request, "The open chat comes to the front")
    XCTAssertEqual(server.lastRequest?.url?.query, "start=m2&compactTools=1&livePreviews=1")
    XCTAssertEqual(value.conversation?.messages.map(\.id), ["m2", "m3", "m4", "m5", "m6"])
    XCTAssertEqual(value.focusedMessage?.messageId, "m2")
    await value.refreshConversation()
    XCTAssertEqual(server.lastRequest?.url?.query, "start=m2&compactTools=1&livePreviews=1", "Later reads keep the window that holds it")

    // A loaded message is focused without another read; a missing one is not focused.
    let reads = server.requests.count
    value.focusedMessage = nil
    await value.openConversation(botId: "bot", atMessage: "m4")
    XCTAssertEqual(server.requests.count, reads); XCTAssertEqual(value.focusedMessage?.messageId, "m4")
    value.focusedMessage = nil
    await value.openConversation(botId: "bot", atMessage: "gone")
    XCTAssertNil(value.focusedMessage)
  }

  func testAQuoteJoinsTheDraftOrWaitsForASendToSettle() async throws {
    let box = Box(); box.state = "idle"
    let (value, _) = try await store(box)
    XCTAssertEqual(value.quoteInReply("North gate\nclosed", botId: "bot"), .added)
    await value.deliverAdditions()
    XCTAssertEqual(value.draft.text, "Keep my words\n\n> North gate\n> closed\n\n")
    value.pending = PendingSubmission(requestId: "r", botId: "bot", text: value.draft.text, attachments: [], reviewedInterruption: false)
    XCTAssertEqual(value.quoteInReply("Later", botId: "bot"), .waiting)
    await value.deliverAdditions()
    XCTAssertFalse(value.draft.text.contains("> Later"), "Nothing changes a draft while its send is unsettled")
    value.pending = nil
    await value.deliverAdditions()
    XCTAssertTrue(value.draft.text.hasSuffix("> Later\n\n"))
    XCTAssertEqual(value.quoteInReply("   ", botId: "bot"), .refused)
  }

  /// Quote selection in the Select text sheet quotes only the chosen passage, through the same draft path.
  func testAPassageQuoteAddsOnlyTheSelectedWordsToTheDraft() async throws {
    let box = Box(); box.state = "idle"
    let (value, _) = try await store(box)
    let reply = "The north gate is latched.\n\nThe east gate needs a new chain."
    let selected = PassageQuote.selection(in: reply, range: (reply as NSString).range(of: "The east gate needs a new chain."))
    let passage = try XCTUnwrap(PassageQuote.passage(selected))
    XCTAssertEqual(ReplyQuote.quote(passage, store: value), .added)
    await value.deliverAdditions()
    XCTAssertTrue(value.draft.text.hasSuffix("> The east gate needs a new chain.\n\n"))
    XCTAssertFalse(value.draft.text.contains("north gate"), "Only the passage is quoted, not the whole reply")
  }

  func testRegenerateTargetFindsOnlyTheLatestSettledAssistantReplyWithPrecedingPrompt() {
    let user = Message(id: "u1", role: "user", text: "Check the north gate.")
    let reply = Message(id: "a1", role: "assistant", text: "It is latched.")
    let tool = Message(id: "t1", role: "tool", text: "ok")
    let idle = Conversation(botId: "bot", sessionId: "s1", messages: [user, reply, tool], activity: Activity(state: .idle), files: [])
    XCTAssertEqual(RegenerateReply.target(idle), RegenerateReply.Target(replyId: "a1", prompt: user))

    let working = Conversation(botId: "bot", sessionId: "s1", messages: [user, reply], activity: Activity(state: .working), files: [])
    XCTAssertNil(RegenerateReply.target(working))

    let followUp = Message(id: "u2", role: "user", text: "And the south gate?")
    let userLast = Conversation(botId: "bot", sessionId: "s1", messages: [user, reply, followUp], activity: Activity(state: .idle), files: [])
    XCTAssertNil(RegenerateReply.target(userLast))

    let inflight = Message(id: "a2-inflight", role: "assistant", text: "Checking…")
    let streaming = Conversation(botId: "bot", sessionId: "s1", messages: [user, inflight], activity: Activity(state: .idle), files: [])
    XCTAssertNil(RegenerateReply.target(streaming))
  }

  func testRegenerateControllerReusesRequestIdAfterDroppedResponseOrUncertainAndRotatesAfterRefusal() async throws {
    let box = Box()
    box.state = "idle"
    box.messages = [
      ["id": "u1", "role": "user", "text": "Check the north gate."],
      ["id": "a1", "role": "assistant", "text": "It is latched."],
    ]
    let (value, server) = try await store(box)
    let controller = RegenerateController()
    controller.update(botId: "bot", conversation: value.conversation, connected: true, blocked: false)
    XCTAssertEqual(controller.targetReplyId, "a1")

    // 1. Network drop -> request fails without HTTP status; next tap reuses requestId.
    server.failing = URLError(.networkConnectionLost)
    controller.run(replyId: "a1", store: value, connected: true)
    try await until { !controller.busy }

    // A refusal of the next tap says nothing about that lost one, so the ID stays.
    server.failing = nil
    box.lock.withLock { box.sendStatus = 401 }
    controller.run(replyId: "a1", store: value, connected: true)
    try await until { !controller.busy }
    box.lock.withLock { box.sendStatus = 200 }

    // 2. The next tap gets an uncertain receipt -> still reuses the same requestId.
    box.lock.withLock { box.receipt = "uncertain" }
    controller.run(replyId: "a1", store: value, connected: true)
    try await until { !controller.busy }

    // 3. Going offline hides the target and settles nothing. After it, a refused tap still reuses the ID.
    controller.update(botId: "bot", conversation: value.conversation, connected: false, blocked: false)
    XCTAssertNil(controller.targetReplyId)
    controller.update(botId: "bot", conversation: value.conversation, connected: true, blocked: false)
    box.lock.withLock { box.sendStatus = 409 }
    controller.run(replyId: "a1", store: value, connected: true)
    try await until { !controller.busy }

    // 4. The next learns that request was rejected -> clears requestId.
    box.lock.withLock { box.sendStatus = 200; box.receipt = "rejected" }
    controller.run(replyId: "a1", store: value, connected: true)
    try await until { !controller.busy }

    // 5. Another starts over, and a plain refusal of a new request clears that one too.
    box.lock.withLock { box.sendStatus = 400 }
    controller.run(replyId: "a1", store: value, connected: true)
    try await until { !controller.busy }
    box.lock.withLock { box.sendStatus = 200; box.receipt = "accepted" }
    controller.run(replyId: "a1", store: value, connected: true)
    try await until { !controller.busy }

    let postedIds = try sends(server).compactMap { $0["requestId"] as? String }
    XCTAssertEqual(postedIds.count, 7)
    XCTAssertEqual(Set(postedIds.prefix(5)).count, 1)
    XCTAssertEqual(Set(postedIds).count, 3)
    XCTAssertNotEqual(postedIds[6], postedIds[5])
    // Only a tap after an uncertain receipt asks the server to look again. Without that it repeats the receipt.
    XCTAssertEqual(try sends(server).map { $0["reviewedUncertain"] as? Bool }, [nil, nil, nil, true, true, nil, nil])
  }

  func testConversationContextSummaryCountsVisibleMessagesAndEarlierHistory() {
    let conversation = Conversation(
      botId: "bot",
      sessionId: "s1",
      messages: [
        Message(id: "u1", role: "user", text: "Hello there"),
        Message(id: "t1", role: "tool", text: "ignored tool output"),
        Message(id: "a1", role: "assistant", text: "General Kenobi"),
        Message(id: "live-inflight", role: "assistant", text: "streaming"),
      ],
      earlier: 10,
      activity: Activity(state: .idle),
      files: []
    )
    let summary = ConversationContextSummary(conversation)
    XCTAssertEqual(summary.loaded, 2)
    XCTAssertEqual(summary.earlier, 10)
    XCTAssertEqual(summary.total, 12)
    XCTAssertEqual(summary.words, 4)
    XCTAssertEqual(summary.chars, "Hello there".utf16.count + "General Kenobi".utf16.count)
  }

  func testAddDraftTextAndReuseMessageRespectInFlightSend() async throws {
    let box = Box(); box.state = "idle"
    let (value, _) = try await store(box)
    XCTAssertTrue(value.addDraftText("Revising email draft \"Hi\": "))
    XCTAssertEqual(value.draft.text, "Keep my words\n\nRevising email draft \"Hi\": ")
    value.reuseMessageInComposer(Message(id: "u1", role: "user", text: "Earlier prompt"))
    XCTAssertTrue(value.draft.text.hasSuffix("Earlier prompt"))
    value.pending = PendingSubmission(requestId: "r", botId: "bot", text: value.draft.text, attachments: [], reviewedInterruption: false)
    XCTAssertFalse(value.addDraftText("Blocked while sending"))
    XCTAssertFalse(value.draft.text.contains("Blocked while sending"))
  }

  // MARK: The message Retry and recall take

  func testRetryAndRecallTakeAMessageWhoseOriginIsExplicitlyHuman() throws {
    let human = MessageOrigin(kind: "human", visibility: "conversation")
    let older = Message(id: "older", role: "user", text: "Older prompt")
    let explicit = Message(id: "explicit", role: "user", text: "Is the gate closed?", origin: human)
    func conversation(_ messages: [Message]) -> Conversation {
      Conversation(botId: "bot", messages: messages, activity: Activity(state: .failed), files: [])
    }
    XCTAssertTrue(explicit.isHumanMessage)
    // A turn that failed after only saying what it would do has no reply, so it can still retry.
    let note = Message(id: "note", role: "assistant", text: "I'll check the gate first.", interim: true)
    XCTAssertEqual(RetryTurn.target(conversation([explicit, note]))?.id, "explicit")
    XCTAssertNil(RetryTurn.target(conversation([explicit, Message(id: "reply", role: "assistant", text: "The gate service is down.")])))
    XCTAssertEqual(RetryTurn.target(conversation([explicit]))?.id, "explicit", "The only prompt is explicitly human")
    XCTAssertEqual(RetryTurn.target(conversation([older, explicit]))?.id, "explicit", "Never the older prompt before it")
    let activity = Message(id: "a", role: "user", text: "Subagent done", origin: MessageOrigin(kind: "human", visibility: "activity"))
    XCTAssertFalse(activity.isHumanMessage, "Activity never counts")
    XCTAssertEqual(RetryTurn.target(conversation([explicit, activity]))?.id, "explicit")
    XCTAssertNil(RetryTurn.target(conversation([explicit, Message(id: "live-inflight", role: "user", text: "Live")])),
      "An unsaved live row is never retried, nor does an older message stand in for it")
    let scheduled = Message(id: "s", role: "user", text: "Report", origin: MessageOrigin(kind: "scheduled", visibility: "conversation"))
    XCTAssertFalse(scheduled.isHumanMessage)
    XCTAssertEqual(PromptRecall.ownMessages([older, explicit, scheduled], userId: "me", othersCanWrite: false, ownRows: []), ["Is the gate closed?", "Older prompt"],
      "Recall uses the same rule")
  }

  // MARK: Question answers

  func testWritingYourOwnAnswerTicksLikeAChoice() {
    let one = Question(id: "plan", prompt: "Plan", options: ["First", "Second"])
    let several = Question(id: "extras", prompt: "Extras", options: ["Hay", "Feed"], multiple: true)
    var answers = QuestionAnswers()
    answers.writeOwn(one)
    XCTAssertEqual(answers.choices, 1, "Write my own answer plays the selection haptic")
    answers.writeOwn(several)
    answers.writeOwn(several)
    XCTAssertEqual(answers.choices, 3, "Turning it on and off among several ticks each time")
    _ = answers.choose(0, in: one)
    XCTAssertEqual(answers.choices, 4)
  }
}
