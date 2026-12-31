import XCTest
@testable import AgentInterface

/// The transcript's scroll rules as pure values: what a drag, a send, a jump, a cancelled highlight
/// and an account change do to where the transcript is held, and when following comes back.
@MainActor final class TranscriptScrollStateTests: XCTestCase {
  // MARK: A sent message and the reader's drag

  func testADraggedAwayReaderIsNeverPulledBackToTheSentMessage() {
    var s = TranscriptScrollState()
    s.beginSend(); _ = s.attachSentAnchor(requestId: "r1")
    s.userDragged(hasConversation: true)
    s.setAnchorScrollPending(true)            // what TL:28 does when the keyboard drops
    XCTAssertFalse(s.mode.isAnchorScrollPending)
    XCTAssertFalse(s.mode.pinsSentAnchor, "Nothing may scroll to the sent message once the reader dragged away")
    XCTAssertFalse(s.anchorRoomChanged(from: 120, to: 420), "The keyboard leaving grows the room, and must not pull the reader back")
    XCTAssertEqual(s.mode.sentAnchorRequestId, "r1", "The room below the sent message stays, so the layout does not jump")
    s.userDragged(hasConversation: true)
    XCTAssertEqual(s.mode, .anchorReleased(requestId: "r1"), "A second drag keeps the room and the release")
  }

  func testJumpingBackOrSendingAgainHoldsTheSentMessageOnceMore() {
    var s = TranscriptScrollState()
    s.beginSend(); _ = s.attachSentAnchor(requestId: "r1")
    s.userDragged(hasConversation: true)
    s.unseen = 2
    s.beginJumpToLatest(anchorRoomOpen: true, now: Date())
    XCTAssertEqual(s.mode, .anchoringSend(requestId: "r1", scrollPending: false), "The end, with room open, is the sent message near the top")
    XCTAssertEqual(s.unseen, 0)
    XCTAssertTrue(s.anchorRoomChanged(from: 120, to: 420), "Held again, a growing room keeps it at the top")

    s.userDragged(hasConversation: true)
    s.beginSend()
    XCTAssertTrue(s.attachSentAnchor(requestId: "r2"))
    XCTAssertEqual(s.mode, .anchoringSend(requestId: "r2", scrollPending: true))
  }

  func testADragBeforeTheSendIsNamedStopsWaitingForIt() {
    var s = TranscriptScrollState()
    s.beginSend()
    s.userDragged(hasConversation: true)
    XCTAssertEqual(s.mode, .reading)
    XCTAssertFalse(s.attachSentAnchor(requestId: "r1"), "The send named later is not held: the reader already left")
  }

  func testTheRoomScrollsTheHeldMessageOnlyWhenItAppearsOrGrows() {
    let cases: [(pending: Bool, old: CGFloat, room: CGFloat, scrolls: Bool, why: String)] = [
      (true, 0, 300, true, "Room appearing after the first layout pass, while the scroll is pending"),
      (false, 300, 300.5, false, "Half a point of rounding is no growth"),
      (false, 300, 302, true, "The keyboard leaving grows the room"),
      (false, 300, 0, false, "No room, nothing to scroll into"),
      (true, 300, 0, false, "No room, even while pending"),
    ]
    for c in cases {
      var s = TranscriptScrollState()
      s.beginSend(); _ = s.attachSentAnchor(requestId: "r1")
      s.setAnchorScrollPending(c.pending)
      XCTAssertEqual(s.anchorRoomChanged(from: c.old, to: c.room), c.scrolls, c.why)
      if c.scrolls { XCTAssertTrue(s.mode.isAnchorScrollPending, "\(c.why): the next content change lands it again") }
    }
  }

  func testTheReadersOwnRepliesAreNotNewWhileTheirMessageIsHeld() {
    var s = TranscriptScrollState()
    s.startReading()
    s.messagesArrived(3)
    s.beginSend()
    XCTAssertEqual(s.unseen, 0, "A send catches the reader up, as on the web")
    _ = s.attachSentAnchor(requestId: "r1")
    s.messagesArrived(1)
    XCTAssertEqual(s.unseen, 0, "The reply growing below the held message is not a new message to jump to")
    s.userDragged(hasConversation: true)
    s.messagesArrived(1)
    XCTAssertEqual(s.unseen, 1, "Once the reader dragged away, what arrives below them counts")
  }

  // MARK: Cards

  func testTouchingACardAtTheEndNeverDropsAHeldSentMessage() {
    let cases: [(setUp: (inout TranscriptScrollState) -> Void, atEnd: Bool, expected: TranscriptScrollMode, why: String)] = [
      ({ $0.beginSend(); _ = $0.attachSentAnchor(requestId: "r1") }, true, .anchoringSend(requestId: "r1", scrollPending: true),
       "A held sent message keeps its room"),
      ({ $0.beginSend(); _ = $0.attachSentAnchor(requestId: "r1"); $0.userDragged(hasConversation: true) }, true,
       .anchorReleased(requestId: "r1"), "A released one keeps its room too"),
      ({ $0.startReading(); $0.unseen = 2 }, true, .following(jumpingUntil: nil), "At the end, touching a card follows again"),
      ({ $0.beginOpeningCard(target: "attention-q1") }, false, .reading, "Touching the card being placed stops placing it"),
      ({ $0.beginOpeningCard(target: "attention-q1") }, true, .following(jumpingUntil: nil), "At the end, it follows"),
    ]
    for c in cases {
      var s = TranscriptScrollState()
      c.setUp(&s)
      s.cardInteracted(atEnd: c.atEnd)
      XCTAssertEqual(s.mode, c.expected, c.why)
      if s.mode.isFollowing { XCTAssertEqual(s.unseen, 0, "\(c.why): following leaves nothing unseen") }
    }
  }

  // MARK: Jump to latest

  func testAJumpFollowsUnlessASentMessageStillHasRoom() {
    var reading = TranscriptScrollState()
    reading.startReading()
    let now = Date(timeIntervalSince1970: 1_000)
    reading.beginJumpToLatest(anchorRoomOpen: true, now: now)
    XCTAssertEqual(reading.mode, .following(jumpingUntil: now.addingTimeInterval(1.5)),
      "Room only exists for a sent message; without one the jump follows instead of stranding the reader")

    var filled = TranscriptScrollState()
    filled.beginSend(); _ = filled.attachSentAnchor(requestId: "r1")
    filled.beginJumpToLatest(anchorRoomOpen: false, now: now)
    XCTAssertEqual(filled.mode, .following(jumpingUntil: now.addingTimeInterval(1.5)), "A filled room leaves nothing to hold")
  }

  // MARK: Following comes back at the true end

  func testFollowingResumesAtTheTrueEndIncludingAShortChatAtRest() {
    typealias Case = (mode: (inout TranscriptScrollState) -> Void, top: CGFloat, height: CGFloat, room: CGFloat, touching: Bool, resumes: Bool, why: String)
    let reading: (inout TranscriptScrollState) -> Void = { $0.startReading() }
    let holding: (inout TranscriptScrollState) -> Void = { $0.holdFocus(messageId: "m1") }
    let placingCard: (inout TranscriptScrollState) -> Void = { $0.beginOpeningCard(target: "attention-q1") }
    let released: (inout TranscriptScrollState) -> Void = { $0.beginSend(); _ = $0.attachSentAnchor(requestId: "r1"); $0.userDragged(hasConversation: true) }
    let cases: [Case] = [
      (reading, 0, 300, 0, false, true, "A short chat the reader pulled down is back at its end once it rests"),
      (reading, 1.5, 300, 0, false, true, "Within the 2pt of rounding the transcript measures in"),
      (reading, 60, 300, 0, false, false, "Pull to refresh holds a short chat down: not resting at its end"),
      (reading, 0, 300, 0, true, false, "A finger is still on it"),
      (holding, 0, 300, 0, false, false, "A found message held in view while layout settles keeps its hold"),
      (released, 0, 300, 200, false, false, "A sent message keeps room below it"),
      ({ $0.beginSend(); _ = $0.attachSentAnchor(requestId: "r1") }, 0, 300, 0, false, false,
       "A short chat's sent message before its room is laid out: the send holds it, the end does not"),
      ({ $0.beginSend() }, 0, 300, 0, false, false, "A send waiting for its name"),
      ({ $0.beginOpeningCard(target: "attention-q1"); $0.finishOpeningCard(atBottom: false) }, 0, 300, 0, false, true,
       "A short chat resting on an attention card follows the reply below it"),
      (placingCard, 0, 300, 0, false, false, "An opening card is still being placed"),
      (reading, -2200, 3000, 0, false, true, "A tall chat scrolled to its end"),
      (holding, -2200, 3000, 0, false, true, "A tall chat scrolled to its end resumes from a hold, as before"),
      (reading, 0, 3000, 0, false, false, "A tall chat resting at its top is not at its end"),
      (reading, 120, 3000, 0, false, false, "A tall chat pulled past its top is not at its end"),
      (reading, -2000, 3000, 0, false, false, "A tall chat away from its end"),
      ({ _ in }, 0, 300, 0, false, false, "Already following"),
    ]
    for c in cases {
      var s = TranscriptScrollState()
      c.mode(&s)
      XCTAssertEqual(s.resumesFollowing(top: c.top, height: c.height, viewport: 800, anchorRoom: c.room, userInteracting: c.touching),
        c.resumes, c.why)
    }
  }

  // MARK: A cancelled highlight

  func testCancellingTheHighlightEndsTheHoldItWouldHaveReleased() {
    var s = TranscriptScrollState()
    s.beginFocus(messageId: "m1")
    s.cancelFocus()
    XCTAssertNil(s.mode.heldMessageId, "Nothing else releases the hold on iOS 17, where no drag is heard")
    XCTAssertEqual(s.mode, .reading)

    var sending = TranscriptScrollState()
    sending.beginSend(); _ = sending.attachSentAnchor(requestId: "r1")
    sending.cancelFocus()
    XCTAssertEqual(sending.mode, .anchoringSend(requestId: "r1", scrollPending: true), "Only a hold ends")
    var following = TranscriptScrollState()
    following.cancelFocus()
    XCTAssertTrue(following.mode.isFollowing, "Only a hold ends")
  }

  // MARK: Scroll phase facts and a new ScrollView

  func testOpeningForgetsTheLastScrollViewsFinger() {
    let b = TranscriptScrollBookkeeping()
    b.userInteracting = true; b.scrollIdle = false
    b.open("ranch")
    XCTAssertFalse(b.userInteracting); XCTAssertTrue(b.scrollIdle)
  }

  func testAReplacedScrollViewStartsAtRestWithNoFinger() {
    let b = TranscriptScrollBookkeeping()
    _ = b.move(to: TranscriptMetrics(top: -300, height: 1200))
    b.userInteracting = true; b.scrollIdle = false
    b.scrollViewReplaced()
    XCTAssertFalse(b.userInteracting, "A pull to refresh on the placeholder ends with the placeholder")
    XCTAssertTrue(b.scrollIdle)
    XCTAssertEqual(b.content, TranscriptMetrics(top: -300, height: 1200), "Only the phase facts go; the next measure replaces the content")
  }

  // MARK: Account change

  func testAPageFromTheOldAccountNeverMarksTheNewOneFailedOrBlocksItsPaging() {
    var s = TranscriptScrollState()
    s.earlierFailed = true
    let old = s.beginLoadEarlier()
    s.scopeChanged()
    XCTAssertFalse(s.anchoringEarlier, "The old account's page cannot end the hold it started, so the change ends it")
    XCTAssertFalse(s.earlierFailed, "The old account's failure is not the new one's")
    let current = s.beginLoadEarlier()
    s.applyLoadEarlier(.failed, epoch: old)
    s.endLoadEarlier(epoch: old)
    XCTAssertFalse(s.earlierFailed, "A late failure from the old account changes nothing")
    XCTAssertTrue(s.anchoringEarlier, "Nor does it end the new account's page")
    s.applyLoadEarlier(.failed, epoch: current)
    s.endLoadEarlier(epoch: current)
    XCTAssertTrue(s.earlierFailed)
    XCTAssertFalse(s.anchoringEarlier)
  }

  // MARK: Random event sequences

  /// Seeded random sequences of the mutators the transcript calls, checking after every step that:
  /// a drag since the last send or jump leaves no scroll back to the sent message pending or possible;
  /// nothing is unseen while following, or while a sent message is held; no hold outlives a cancel;
  /// and a reset for another chat or account clears what the old one left. Set
  /// `TRANSCRIPT_SCROLL_SEED` to replay one seed.
  func testRandomEventSequencesKeepTheScrollRules() {
    let replay = ProcessInfo.processInfo.environment["TRANSCRIPT_SCROLL_SEED"].flatMap(UInt64.init)
    let seeds: [UInt64] = replay.map { [$0] } ?? Array(1...300)
    var reached = Reached()
    for seed in seeds {
      var walk = ScrollWalk(seed: seed)
      for _ in 0..<80 {
        guard walk.step(&reached) else { break }
      }
    }
    // Each rule's guarded state must actually come up, or a pass proves nothing.
    guard replay == nil else { return }
    XCTAssertGreaterThan(reached.draggedFromHeld, 20, "Drags away from a held sent message")
    XCTAssertGreaterThan(reached.roomGrewAfterDrag, 20, "Room growing after such a drag")
    XCTAssertGreaterThan(reached.followedWithUnseen, 20, "Following resumed with messages counted unseen")
    XCTAssertGreaterThan(reached.arrivedWhileHeld, 20, "Messages arriving while a sent message is held")
    XCTAssertGreaterThan(reached.cancelledHold, 20, "Cancels while holding a found message")
    XCTAssertGreaterThan(reached.resetDirty, 20, "Resets with flags left set")
    XCTAssertGreaterThan(reached.staleLoadResult, 20, "Page results from before a reset")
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

  func testShouldTargetLastTurnOnlyHopsOnStepZeroOrWhenMoreThanAViewportAway() {
    let cases: [(step: Int, end: TranscriptEnd?, remaining: CGFloat, viewport: CGFloat, expected: Bool, why: String)] = [
      (0, nil, 0, 800, true, "Unmeasured layout realizes the tail turn on step 0"),
      (1, nil, 0, 800, false, "After step 0, unmeasured layout targets latest directly"),
      (0, .away, 180, 800, true, "Step 0 away from bottom realizes the tail turn"),
      (0, .pastEnd, -200, 800, true, "Step 0 overshot past end realizes the tail turn"),
      (0, .near, 40, 800, false, "Already near the bottom targets latest directly"),
      (0, .atEnd, 0, 800, false, "Already at end targets latest directly"),
      (1, .away, 180, 800, false, "Composer or live-activity clearance below lastTurn must not loop on lastTurn"),
      (2, .away, 500, 800, false, "Within one viewport of latest targets latest directly"),
      (1, .away, 1200, 800, true, "Still more than a full viewport away hops through lastTurn again"),
      (3, .away, 1200, 800, true, "Step 3 still far away hops through lastTurn"),
      (4, .away, 1200, 800, false, "Step 4 and later always commit to latest"),
      (1, .away, 1200, 0, false, "Zero viewport never triggers the multi-viewport hop"),
    ]
    for c in cases {
      XCTAssertEqual(
        TranscriptEnd.shouldTargetLastTurn(step: c.step, end: c.end, remaining: c.remaining, viewport: c.viewport),
        c.expected, c.why)
    }
  }
}

/// How often the random walk reached each rule's guarded state.
private struct Reached {
  var draggedFromHeld = 0, roomGrewAfterDrag = 0, followedWithUnseen = 0, arrivedWhileHeld = 0
  var cancelledHold = 0, resetDirty = 0, staleLoadResult = 0
}

/// SplitMix64: small, fast, and the same sequence for a seed on every platform.
private struct SeededGenerator: RandomNumberGenerator {
  var state: UInt64
  mutating func next() -> UInt64 {
    state &+= 0x9E37_79B9_7F4A_7C15
    var z = state
    z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
    z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
    return z ^ (z >> 31)
  }
}

@MainActor private struct ScrollWalk {
  let seed: UInt64
  var rng: SeededGenerator
  var s = TranscriptScrollState()
  /// A drag happened since the last send or jump: no scroll back to the sent message until one.
  var releasedByDrag = false
  /// Pages of history started and not yet answered, with the epoch each was started in.
  var pages: [Int] = []
  var trace: [String] = []

  init(seed: UInt64) {
    self.seed = seed
    rng = SeededGenerator(state: seed)
  }

  private mutating func pick(_ count: Int) -> Int { Int(rng.next() % UInt64(count)) }
  private mutating func coin() -> Bool { rng.next() & 1 == 0 }

  /// Applies one random event and checks the rules. Returns false once a rule broke.
  mutating func step(_ reached: inout Reached) -> Bool {
    let requestIds = ["r1", "r2", "r3"], messageIds = ["m1", "m2"]
    switch pick(20) {
    case 0, 1:
      trace.append("send"); s.beginSend(); releasedByDrag = false
    case 2, 3:
      let id = requestIds[pick(3)]
      trace.append("attach(\(id))")
      if s.attachSentAnchor(requestId: id) { releasedByDrag = false }
    case 4, 5:
      trace.append("drag")
      if s.mode.pinsSentAnchor { reached.draggedFromHeld += 1 }
      s.userDragged(hasConversation: coin()); releasedByDrag = true
    case 6:
      trace.append("beganScrolling"); s.beganScrolling()
    case 7:
      let open = coin()
      trace.append("jump(room: \(open))")
      s.beginJumpToLatest(anchorRoomOpen: open, now: Date()); releasedByDrag = false
    case 8:
      let id = messageIds[pick(2)]
      trace.append("focus(\(id))"); if coin() { s.beginFocus(messageId: id) } else { s.holdFocus(messageId: id) }
    case 9:
      let id = messageIds[pick(2)]
      trace.append("release(\(id))"); s.releaseFocus(messageId: id)
    case 10:
      trace.append("cancel")
      if s.mode.heldMessageId != nil { reached.cancelledHold += 1 }
      s.cancelFocus()
      if !check(s.mode.heldMessageId == nil, "a hold outlived the cancel that ended its release") { return false }
    case 11, 12:
      let count = 1 + pick(3)
      trace.append("arrived(\(count))")
      if s.mode.pinsSentAnchor || s.mode.isWaitingForSentAnchor { reached.arrivedWhileHeld += 1 }
      s.messagesArrived(count)
    case 13:
      let resetScope = coin()
      trace.append(resetScope ? "scopeChanged" : "resetForBot")
      if s.anchoringEarlier || s.earlierFailed || s.unseen > 0 || !s.mode.isFollowing { reached.resetDirty += 1 }
      let epoch = s.botEpoch
      if resetScope {
        let mode = s.mode
        s.scopeChanged()
        if !check(s.botEpoch == epoch + 1 && !s.anchoringEarlier && !s.earlierFailed && s.mode == mode,
          "an account change left the old account's paging behind") { return false }
      } else {
        s.resetForBot()
        let clean = TranscriptScrollState()
        if !check(s.botEpoch == epoch + 1 && s.mode == clean.mode && s.placed == clean.placed && s.atEnd == clean.atEnd
          && s.earlierEdgeVisible == clean.earlierEdgeVisible && s.anchoringEarlier == clean.anchoringEarlier
          && s.unseen == clean.unseen && s.earlierFailed == clean.earlierFailed, "a reset for another chat left a flag set") { return false }
      }
      releasedByDrag = false
    case 14:
      trace.append("reachedLatest"); s.reachedLatest()
    case 15:
      trace.append("beginLoad"); pages.append(s.beginLoadEarlier())
    case 16:
      guard !pages.isEmpty else { return true }
      let epoch = pages.remove(at: pick(pages.count))
      let result: LoadEarlierResult = [.loaded, .failed, .skipped][pick(3)]
      trace.append("loadResult(\(result), epoch \(epoch))")
      let failedBefore = s.earlierFailed, holdingBefore = s.anchoringEarlier
      s.applyLoadEarlier(result, epoch: epoch)
      s.endLoadEarlier(epoch: epoch)
      if epoch != s.botEpoch {
        reached.staleLoadResult += 1
        if !check(s.earlierFailed == failedBefore && s.anchoringEarlier == holdingBefore,
          "a page from before a reset changed the new chat's paging") { return false }
      }
    case 17:
      let old = CGFloat(pick(400)), room = CGFloat(pick(400))
      trace.append("room(\(old) -> \(room))")
      if releasedByDrag && room - old > 1 { reached.roomGrewAfterDrag += 1 }
      let scrolls = s.anchorRoomChanged(from: old, to: room)
      if releasedByDrag && !check(!scrolls, "growing room scrolled back to the sent message after a drag") { return false }
    case 18:
      switch pick(5) {
      case 0: trace.append("openCard"); s.beginOpeningCard(target: "attention-q1")
      case 1: let bottom = coin(); trace.append("finishCard(\(bottom))"); s.finishOpeningCard(atBottom: bottom)
      case 2: trace.append("clearAttention"); _ = s.clearAttentionIfRemoved(pendingIds: [])
      case 3: let end = coin(); trace.append("cardInteracted(\(end))"); s.cardInteracted(atEnd: end)
      default: trace.append("startReading"); s.startReading()
      }
    default:
      // Following resumed at the end, as `contentMoved` does when `resumesFollowing` says so.
      let short = coin()
      trace.append("resume(short: \(short))")
      if s.resumesFollowing(top: short ? 0 : -2200, height: short ? 300 : 3000, viewport: 800, anchorRoom: 0, userInteracting: false) {
        if s.unseen > 0 { reached.followedWithUnseen += 1 }
        s.follow()
      } else if s.unseen > 0 && !s.mode.isFollowing && coin() {
        reached.followedWithUnseen += 1
        s.follow()
      }
    }
    return checkInvariants()
  }

  private mutating func checkInvariants() -> Bool {
    if releasedByDrag {
      if !check(!s.mode.pinsSentAnchor && !s.mode.isAnchorScrollPending, "the sent message can pull a reader back after their drag") { return false }
      var probe = s
      probe.setAnchorScrollPending(true)
      if !check(!probe.mode.isAnchorScrollPending, "the keyboard leaving re-arms the scroll back to the sent message after a drag") { return false }
    }
    if s.mode.isFollowing && !check(s.unseen == 0, "messages count as unseen while following") { return false }
    if s.mode.pinsSentAnchor || s.mode.isWaitingForSentAnchor {
      if !check(s.unseen == 0, "the reply to a held sent message counts as unseen") { return false }
    }
    return true
  }

  private func check(_ condition: Bool, _ rule: String) -> Bool {
    if !condition {
      XCTFail("Seed \(seed): \(rule) after \(trace.count) steps; last steps: \(trace.suffix(12).joined(separator: ", ")); state: \(s). Replay with TRANSCRIPT_SCROLL_SEED=\(seed)")
    }
    return condition
  }
}
