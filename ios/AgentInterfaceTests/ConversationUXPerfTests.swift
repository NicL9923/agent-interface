import Observation
import XCTest
@testable import AgentInterface

/// The conversation's render-cost guards and touch rules: scroll bookkeeping that never renders,
/// row actions behind one identity, a queue poll that writes nothing when nothing changed, time
/// labels that stop watching the clock once their words are settled, and the haptic counters.
@MainActor final class ConversationUXPerfTests: XCTestCase {
  // MARK: Transcript actions relay

  func testActionsRelayComparesByIdentitySoRefillingItNeverChangesIt() {
    let relay = TranscriptActionsRelay()
    let copy = relay
    XCTAssertEqual(relay, copy, "A copy shares the box, so the environment sees no change")
    XCTAssertNotEqual(relay, TranscriptActionsRelay(), "Another conversation's relay is a different value")

    relay.box.scrollTranscript = { _ in }
    XCTAssertEqual(relay, copy, "Refilling the closures in place keeps the relay equal")
  }

  func testActionsRelayForwardsToTheClosuresSetAfterItWasHandedOut() {
    let relay = TranscriptActionsRelay()
    let handedOut = relay.openReplyFile
    let opened = Recorder(), scrolled = Recorder()
    relay.box.openReplyFile = { opened.values.append($0 ?? "all") }
    relay.box.scrollTranscript = { scrolled.values.append($0) }

    handedOut("file-1")
    relay.scrollTranscript("answers-q1")
    // A later render refills the box; the closure already in the environment follows it.
    relay.box.openReplyFile = { opened.values.append("next:" + ($0 ?? "all")) }
    handedOut(nil)

    XCTAssertEqual(opened.values, ["file-1", "next:all"])
    XCTAssertEqual(scrolled.values, ["answers-q1"])
  }

  func testAnEmptyRelayDoesNothing() {
    let relay = TranscriptActionsRelay()
    relay.openReplyFile("file-1")
    relay.scrollTranscript("answers-q1")
    XCTAssertNil(relay.box.openReplyFile, "Outside a conversation the actions are no-ops, as the old defaults were")
  }

  // MARK: Scroll bookkeeping

  func testBookkeepingRecordsEachMoveAndReturnsWhereTheContentWas() {
    let bookkeeping = TranscriptScrollBookkeeping()
    XCTAssertEqual(bookkeeping.move(to: TranscriptMetrics(top: -120, height: 900)), TranscriptMetrics())
    XCTAssertEqual(bookkeeping.move(to: TranscriptMetrics(top: -140, height: 900)), TranscriptMetrics(top: -120, height: 900))
    XCTAssertEqual(bookkeeping.distanceToEnd(viewport: 700), 60, "Top plus height, less the viewport")
  }

  func testOpeningAnotherChatMeasuresAfreshButKeepsTheLastPlaceToSave() {
    let bookkeeping = TranscriptScrollBookkeeping()
    _ = bookkeeping.move(to: TranscriptMetrics(top: -400, height: 2000))
    bookkeeping.userInteracting = true
    bookkeeping.scrollIdle = false
    bookkeeping.lastReadPlace = ReadPlace(messageId: "m-9", botId: "ranch", client: FakeServer().api())

    bookkeeping.open("family")

    XCTAssertEqual(bookkeeping.openedBot, "family")
    XCTAssertEqual(bookkeeping.content, TranscriptMetrics())
    XCTAssertFalse(bookkeeping.userInteracting, "No finger is on the new chat's transcript, or every settle at its end would wait for one")
    XCTAssertTrue(bookkeeping.scrollIdle, "The new chat's transcript starts at rest, so overshoot past its end is clamped")
    XCTAssertEqual(bookkeeping.lastReadPlace?.messageId, "m-9", "The old chat's place is still saved as it leaves")
  }

  func testMetricsSnapToHalfPointsSoDecelerationDriftReportsNoMove() {
    let settling = TranscriptMetrics(snapping: CGRect(x: 0, y: -100.1, width: 390, height: 1800.2))
    let drifted = TranscriptMetrics(snapping: CGRect(x: 0, y: -100.2, width: 390, height: 1800.24))
    XCTAssertEqual(settling, drifted, "Sub-pixel drift is the same measure, so onGeometryChange stays quiet")
    XCTAssertEqual(settling, TranscriptMetrics(top: -100, height: 1800))
    XCTAssertEqual(TranscriptMetrics(snapping: CGRect(x: 0, y: -100.3, width: 1, height: 10.26)),
      TranscriptMetrics(top: -100.5, height: 10.5), "A real half-point move still reports")
  }

  func testScrollStateRestingAtTheEndNeedsNoWrite() {
    var scroll = TranscriptScrollState()
    XCTAssertFalse(scroll.needsReachedLatest, "Following with nothing unseen: a frame at the end writes nothing")
    scroll.unseen = 2
    XCTAssertTrue(scroll.needsReachedLatest)
    scroll.reachedLatest()
    XCTAssertFalse(scroll.needsReachedLatest)
    scroll.beginJumpToLatest(anchorRoomOpen: false, now: Date())
    XCTAssertTrue(scroll.needsReachedLatest, "A jump's grace window ends when the end is reached")
    scroll.reachedLatest()
    XCTAssertEqual(scroll.mode, .following(jumpingUntil: nil))
  }

  func testTranscriptEndDistinguishesBlankOvershootFromShortAndTallEnd() {
    // Tall chat sitting flush at the bottom (maxOffset = 2200, top = -2200 -> remaining = 0).
    XCTAssertEqual(TranscriptEnd.classify(top: -2200, height: 3000, viewport: 800), .atEnd)
    XCTAssertTrue(TranscriptEnd.classify(top: -2200, height: 3000, viewport: 800).isAtLatest)
    // Rounding jitter within 2pt stays atEnd.
    XCTAssertEqual(TranscriptEnd.classify(top: -2201.5, height: 3000, viewport: 800), .atEnd)
    XCTAssertEqual(TranscriptEnd.classify(top: -2198, height: 3000, viewport: 800), .atEnd)
    // Overshoot past the real content end into blank space MUST NOT read as atLatest.
    XCTAssertEqual(TranscriptEnd.classify(top: -2800, height: 3000, viewport: 800), .pastEnd)
    XCTAssertFalse(TranscriptEnd.classify(top: -2800, height: 3000, viewport: 800).isAtLatest)
    XCTAssertEqual(TranscriptEnd.classify(top: -2202.5, height: 3000, viewport: 800), .pastEnd)
    // Short chat resting cleanly at the top (height <= viewport, top = 0 -> remaining = 0) is atEnd, never pastEnd.
    XCTAssertEqual(TranscriptEnd.classify(top: 0, height: 250, viewport: 800), .atEnd)
    XCTAssertTrue(TranscriptEnd.classify(top: 0, height: 250, viewport: 800).isAtLatest)
    // Pull-to-refresh on a short chat (top > 100) stays atEnd so the jump pill never flashes.
    XCTAssertEqual(TranscriptEnd.classify(top: 140, height: 250, viewport: 800), .atEnd)
    XCTAssertTrue(TranscriptEnd.classify(top: 140, height: 250, viewport: 800).isAtLatest)
    // Short chat overshot downward into blank space IS pastEnd.
    XCTAssertEqual(TranscriptEnd.classify(top: -400, height: 250, viewport: 800), .pastEnd)
    XCTAssertFalse(TranscriptEnd.classify(top: -400, height: 250, viewport: 800).isAtLatest)
    // Bottom rubber-band bounce (.pastEnd) suppresses the jump pill while scrolling or on iOS 17,
    // but reports not-at-latest when idle on iOS 18+ so blank overshoot is caught.
    XCTAssertFalse(TranscriptEnd.pastEnd.showsAtLatest(scrollIdle: true, tracksScrollPhase: true))
    XCTAssertTrue(TranscriptEnd.pastEnd.showsAtLatest(scrollIdle: false, tracksScrollPhase: true))
    XCTAssertTrue(TranscriptEnd.pastEnd.showsAtLatest(scrollIdle: true, tracksScrollPhase: false))
    // Near and away bands above the bottom.
    XCTAssertEqual(TranscriptEnd.classify(top: -2150, height: 3000, viewport: 800), .near)
    XCTAssertTrue(TranscriptEnd.classify(top: -2150, height: 3000, viewport: 800).isAtLatest)
    XCTAssertEqual(TranscriptEnd.classify(top: -2100.5, height: 3000, viewport: 800), .near)
    XCTAssertEqual(TranscriptEnd.classify(top: -2100, height: 3000, viewport: 800), .away)
    XCTAssertFalse(TranscriptEnd.classify(top: -2100, height: 3000, viewport: 800).isAtLatest)

    let bookkeeping = TranscriptScrollBookkeeping()
    _ = bookkeeping.move(to: TranscriptMetrics(top: -2800, height: 3000))
    XCTAssertEqual(bookkeeping.remainingToEnd(viewport: 800), -600)
    XCTAssertEqual(bookkeeping.endPosition(viewport: 800), .pastEnd)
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

  // MARK: Message queue poll

  func testAnUnchangedQueuePollNotifiesNoObserver() async {
    let server = FakeServer()
    server.reply = .init(body: #"{"items":[{"id":"q1","text":"Feed the horses"}]}"#)
    let control = MessageQueueController()
    let api = server.api()
    await control.load(api, botId: "ranch")
    XCTAssertEqual(control.items.map(\.id), ["q1"])

    let changes = ChangeCount()
    withObservationTracking { _ = control.items } onChange: { changes.bump() }
    await control.load(api, botId: "ranch")
    XCTAssertEqual(changes.value, 0, "The same queue every three seconds must not render the composer")

    server.reply = .init(body: #"{"items":[]}"#)
    let afterChange = ChangeCount()
    withObservationTracking { _ = control.items } onChange: { afterChange.bump() }
    await control.load(api, botId: "ranch")
    XCTAssertEqual(afterChange.value, 1, "A queue that did change still shows")
    XCTAssertTrue(control.items.isEmpty)
  }

  // MARK: Time labels

  func testOnlyTimesThatCanStillChangeWatchTheClock() {
    let now = Date(timeIntervalSince1970: 1_781_510_400) // 2026-06-15T08:00:00Z
    XCTAssertTrue(WhenText.ticks(now.addingTimeInterval(-30), now: now), "Just now ages into minutes")
    XCTAssertTrue(WhenText.ticks(now.addingTimeInterval(-3 * 86_400), now: now), "A weekday label turns over at midnight")
    XCTAssertTrue(WhenText.ticks(now.addingTimeInterval(2 * 86_400), now: now), "A future time counts down too")
    XCTAssertFalse(WhenText.ticks(now.addingTimeInterval(-WhenText.tickingWindow - 60), now: now))
    XCTAssertFalse(WhenText.ticks(now.addingTimeInterval(WhenText.tickingWindow + 60), now: now))
    let fromDate = WhenText(date: now)
    XCTAssertEqual(fromDate.date, now)
    XCTAssertTrue(WhenText.ticks(fromDate.date!, now: now))
    let fromString = WhenText(value: ServerDate.string(now))
    XCTAssertNotNil(fromString.date)
    XCTAssertEqual(fromString.date!.timeIntervalSince1970, now.timeIntervalSince1970, accuracy: 0.001)
    XCTAssertNil(WhenText(value: "not-a-date").date)
  }

  func testATimeBeyondTheWindowKeepsItsWordsAsDaysPass() {
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = TimeZone(identifier: "America/Chicago")!
    let locale = Locale(identifier: "en_US")
    let now = Date(timeIntervalSince1970: 1_781_510_400)
    let old = now.addingTimeInterval(-WhenText.tickingWindow - 60)
    let today = When.format(old, now: now, calendar: calendar, locale: locale)
    let tomorrow = When.format(old, now: now.addingTimeInterval(86_400 + 60), calendar: calendar, locale: locale)
    XCTAssertEqual(today, tomorrow, "A settled label needs no clock, so it observes none")
    let recent = now.addingTimeInterval(-2 * 3600)
    XCTAssertNotEqual(When.format(recent, now: now, calendar: calendar, locale: locale),
      When.format(recent, now: now.addingTimeInterval(86_400), calendar: calendar, locale: locale),
      "Inside the window a midnight changes the words, so those labels keep ticking")
  }

  // MARK: Overlays, sheets and haptics

  func testComputerPeekPresenceNamesWhatTheBottomStackShows() {
    let tools = ["computer_use"]
    XCTAssertEqual(ComputerPeekRules.presence(selected: true, computerOpen: false, active: true, toolNames: tools, turn: "t1", dismissedTurn: nil), .peek)
    XCTAssertEqual(ComputerPeekRules.presence(selected: true, computerOpen: false, active: true, toolNames: tools, turn: "t1", dismissedTurn: "t1"), .restore)
    XCTAssertEqual(ComputerPeekRules.presence(selected: true, computerOpen: true, active: true, toolNames: tools, turn: "t1", dismissedTurn: nil), .hidden)
    XCTAssertEqual(ComputerPeekRules.presence(selected: true, computerOpen: false, active: false, toolNames: tools, turn: "t1", dismissedTurn: nil), .hidden)
  }

  func testProfileSheetOpensNearItsSizeAndIgnoresSmallRemeasures() {
    let estimate = FittedSheet.estimatedContentHeight(accessibilitySize: false)
    XCTAssertEqual(FittedSheet.detents(contentHeight: estimate, available: 932), [.height(736), .large],
      "A typical card opens at its own height, not at medium first")
    XCTAssertEqual(FittedSheet.detents(contentHeight: FittedSheet.estimatedContentHeight(accessibilitySize: true), available: 1366), [.large])
    XCTAssertEqual(FittedSheet.settled(current: 660, measured: 668), 660, "Rows settling by a few points keep the detent")
    XCTAssertEqual(FittedSheet.settled(current: 660, measured: 720), 720, "A real difference refits")
    XCTAssertEqual(FittedSheet.settled(current: nil, measured: 640), 640)
  }

  func testStoppingAResponseHasItsOwnTap() {
    XCTAssertEqual(Haptic.stopped.feedback, .impact(flexibility: .rigid, intensity: 0.7))
    XCTAssertNotEqual(Haptic.stopped.feedback, Haptic.sent.feedback)
    XCTAssertNotEqual(Haptic.stopped.feedback, Haptic.failed.feedback)
  }

  func testMotionPausedStopsAvatarTimelineAndMorphsUnderSheets() {
    XCTAssertFalse(AvatarMotion.timelinePaused(.working, reduceMotion: false, visible: true, active: true, settling: false, motionPaused: false))
    XCTAssertTrue(AvatarMotion.timelinePaused(.working, reduceMotion: false, visible: true, active: true, settling: false, motionPaused: true))
    XCTAssertTrue(AvatarMotion.timelinePaused(.idle, reduceMotion: false, visible: true, active: true, settling: true, motionPaused: true))
    XCTAssertTrue(AvatarView.animatesChange(state: .idle, reduceMotion: false, visible: true, active: true, motionPaused: false))
    XCTAssertFalse(AvatarView.animatesChange(state: .idle, reduceMotion: false, visible: true, active: true, motionPaused: true))
  }

  func testDraftAttachmentChipDecodesAtThumbnailSize() {
    let file = FileRef(id: "photo-1", name: "barn.jpg", mime: "image/jpeg", size: 420_000)
    let image = DraftAttachmentChip.thumbnailImage(for: file)
    XCTAssertEqual(image.maxPixelSize, AuthenticatedImage.pixelSize(forPoints: 40))
    XCTAssertLessThan(image.maxPixelSize, AuthenticatedImage.maxPixelSize)
    let key = AuthenticatedImage.cacheKey(image.path, scope: "acct", maxPixelSize: image.maxPixelSize)
    XCTAssertEqual(key, "acct:/api/files/photo-1@120")
  }

  func testTurnPresentationMatchesTurnDerivationsAndHandlesDuplicateMessageIds() {
    let incoming = Message(id: "in", role: "user", text: "Message from Planner: Check the gate")
    let reply = Message(id: "reply", role: "assistant", text: "The gate is shut",
      origin: MessageOrigin(kind: "agent", visibility: "activity", name: "Planner"),
      toolCall: ToolCall(id: "read-1", name: "read_file", status: "completed"))
    let narration = Message(id: "narr", role: "assistant", text: "Passing that along.",
      toolCall: ToolCall(id: "handoff-1", name: "message_agent", arguments: #"{"target":"Planner","message":"Done"}"#, status: "completed"))
    let subagent = Message(id: "sub", role: "tool", text: "", toolName: "delegate_task",
      toolCall: ToolCall(id: "sub-1", name: "delegate_task", status: "completed"))
    let reasoningOnly = ConversationTurn(id: "p", messages: [
      Message(id: "p", role: "user", text: "Think"),
      Message(id: "r", role: "assistant", text: "Answer", reasoning: "Step by step"),
    ])
    let mixed = Conversation(botId: "b", messages: [incoming, reply, narration, subagent], activity: Activity(state: .idle), files: []).presentationTurns[0]
    let mixedSimple = TurnPresentation(turn: mixed, advanced: false)
    XCTAssertEqual(mixedSimple.visible.map(\.id), ["in", "reply", "narr", "agent-call:narr"])
    XCTAssertEqual(mixedSimple.rows.map(\.id), ["exchange-in", "message-narr", "exchange-agent-call:narr", "work"])
    XCTAssertEqual(mixedSimple.groups.map(\.id), ["Tool calls", "Subagents"])
    XCTAssertEqual(mixedSimple.summary.detail, "1 tool call, 1 subagent")

    let reasoningSimple = TurnPresentation(turn: reasoningOnly, advanced: false)
    XCTAssertEqual(reasoningSimple.rows.map(\.id), ["message-p", "message-r"])
    XCTAssertEqual(reasoningSimple.reasoning, ["Step by step"])
    XCTAssertEqual(reasoningSimple.summary.label(live: false), "Reasoning")
    let reasoningAdv = TurnPresentation(turn: reasoningOnly, advanced: true)
    XCTAssertEqual(reasoningAdv.rows.map(\.id), ["message-p", "work", "message-r"])

    for turn in [mixed, reasoningOnly] {
      for advanced in [false, true] {
        let p = TurnPresentation(turn: turn, advanced: advanced)
        XCTAssertEqual(p.visible, turn.displayMessages.filter { $0.isConversationVisible || $0.isAgentExchange })
        XCTAssertEqual(p.rows, turn.transcriptRows(advanced: advanced))
        XCTAssertEqual(p.groups, turn.intermediateGroups)
        XCTAssertEqual(p.reasoning, turn.reasoning)
        XCTAssertEqual(p.summary, WorkSummary(turn))
        XCTAssertEqual(p.threads, turn.t3Threads)
      }
    }
    // Duplicate message IDs from the server must not trap when building transcript rows.
    let duplicate = ConversationTurn(id: "dup", messages: [
      Message(id: "same", role: "user", text: "First"),
      Message(id: "same", role: "assistant", text: "Second"),
    ])
    let dupPresentation = TurnPresentation(turn: duplicate, advanced: false)
    XCTAssertEqual(dupPresentation.rows.count, 2)
  }

  func testTurnPresentationFortyToolTurnPerformance() {
    let base = Date(timeIntervalSince1970: 1_781_510_400)
    var messages: [Message] = [
      Message(id: "u-0", role: "user", text: "Check every sensor on the ranch", createdAt: ServerDate.string(base)),
    ]
    for i in 0..<40 {
      let start = ServerDate.string(base.addingTimeInterval(Double(i * 2 + 1)))
      let end = ServerDate.string(base.addingTimeInterval(Double(i * 2 + 2)))
      let call = ToolCall(id: "call-\(i)", name: "sensor_read_\(i)", arguments: "{\"id\":\(i)}", status: "completed",
        result: "ok", startedAt: start, completedAt: end)
      messages.append(Message(id: "tool-\(i)", role: "tool", text: "Sensor \(i) ok", createdAt: end, toolName: call.name, toolCall: call))
    }
    messages.append(Message(id: "reply-inflight", role: "assistant", text: "All 40 sensors report nominal readings.",
      createdAt: ServerDate.string(base.addingTimeInterval(90)), reasoning: "Checked all sensors in order."))
    let turn = ConversationTurn(id: "u-0", messages: messages, replyStart: "reply-inflight")

    let iterations = 200
    let t0 = CFAbsoluteTimeGetCurrent()
    var count = 0
    for _ in 0..<iterations {
      let p = TurnPresentation(turn: turn, advanced: false)
      let live = LiveWork(presentation: p, toolCalls: nil)
      count += p.visible.count + p.rows.count + p.groups.count + p.threads.count + p.summary.counts.count + (live.receipt == nil ? 0 : 1)
    }
    let elapsedMs = (CFAbsoluteTimeGetCurrent() - t0) * 1000.0
    print(String(format: "PERF_TURN_PRESENTATION_40 total_ms=%.3f per_iter_ms=%.4f checksum=%d", elapsedMs, elapsedMs / Double(iterations), count))
    XCTAssertGreaterThan(count, 0)
  }
}

/// Records what a relayed action was called with.
@MainActor private final class Recorder {
  var values: [String] = []
}

/// Counts observation callbacks, which arrive off the test's actor.
private final class ChangeCount: @unchecked Sendable {
  private let lock = NSLock()
  private var count = 0
  var value: Int { lock.withLock { count } }
  func bump() { lock.withLock { count += 1 } }
}
