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
