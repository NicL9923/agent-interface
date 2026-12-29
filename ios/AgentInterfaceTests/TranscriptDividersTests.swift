import XCTest
@testable import AgentInterface

final class TranscriptDividersTests: XCTestCase {
  private var utcCalendar: Calendar {
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = TimeZone(secondsFromGMT: 0)!
    return calendar
  }

  private func turn(_ id: String, at timestamp: String?, extraIds: [String] = []) -> ConversationTurn {
    let primary = Message(id: id, role: "user", text: "Hello", createdAt: timestamp)
    let extras = extraIds.map { Message(id: $0, role: "assistant", text: "Reply", createdAt: timestamp) }
    return ConversationTurn(id: id, messages: [primary] + extras)
  }

  func testCatchUpPicksTheFirstUnreadTurnOrResumesAnOlderWindow() {
    let turns = [turn("u1", at: nil, extraIds: ["a1"]), turn("u2", at: nil, extraIds: ["a2"])]
    func target(_ id: String, earlier: Bool = false) -> TranscriptDividers.CatchUp? {
      TranscriptDividers.catchUp(turns: turns, anchor: TranscriptUnreadAnchor(readMessageId: id), hasEarlier: earlier)
    }
    XCTAssertEqual(target("a1"), .init(id: "u2", unread: true))
    XCTAssertEqual(target("outside", earlier: true), .init(id: "outside", unread: false))
    XCTAssertNil(target("outside"))
    XCTAssertNil(target("a2"))
  }

  func testCatchUpStateDerivesFirstUnreadAfterRefreshAndResetsOnOpenOrClear() {
    let cachedTurns = [turn("u1", at: "2026-11-10T09:00:00Z", extraIds: ["a1"]), turn("u2", at: "2026-11-10T10:00:00Z", extraIds: ["a2"])]
    let anchor = TranscriptDividers.captureAnchor(
      messages: cachedTurns.flatMap(\.messages),
      readPosition: ReadPosition(messageId: "a2"),
      readThroughAt: nil)
    var state = TranscriptCatchUpState()
    state.open(anchor: anchor)
    XCTAssertNil(state.current(turns: cachedTurns, hasEarlier: false), "Cached open is caught up before refresh")

    let refreshedTurns = cachedTurns + [turn("u3", at: "2026-11-10T11:00:00Z", extraIds: ["a3"])]
    XCTAssertEqual(
      state.current(turns: refreshedTurns, hasEarlier: false),
      .init(id: "u3", unread: true),
      "Network refresh adding unread messages surfaces First unread dynamically")

    state.dismiss()
    XCTAssertNil(state.current(turns: refreshedTurns, hasEarlier: false), "Dismissing hides the pill for this visit")

    state.open(anchor: anchor)
    XCTAssertEqual(
      state.current(turns: refreshedTurns, hasEarlier: false),
      .init(id: "u3", unread: true),
      "Reopening resets the dismissed flag")

    state.clear()
    XCTAssertNil(state.current(turns: refreshedTurns, hasEarlier: false))
    XCTAssertFalse(state.dismissed)
  }

  func testInflightIdsAreIgnoredInReadingPositionAnchorAndCatchUp() {
    let turns = [
      turn("u1", at: "2026-11-10T09:00:00Z", extraIds: ["a1"]),
      turn("u2", at: "2026-11-10T10:00:00Z", extraIds: ["run-7-inflight"]),
    ]
    let messages = turns.flatMap(\.messages)

    XCTAssertEqual(TranscriptDividers.readingPosition(messages: messages, following: true, visibleMessage: nil), "u2")
    XCTAssertNil(TranscriptDividers.readingPosition(messages: messages, following: false, visibleMessage: "run-7-inflight"))
    XCTAssertEqual(TranscriptDividers.readingPosition(messages: messages, following: false, visibleMessage: "a1"), "a1")

    XCTAssertNil(TranscriptDividers.captureAnchor(
      messages: messages,
      readPosition: ReadPosition(messageId: "run-7-inflight"),
      readThroughAt: nil))
    let fromThroughOnly = TranscriptDividers.captureAnchor(
      messages: messages,
      readPosition: ReadPosition(messageId: "run-7-inflight"),
      readThroughAt: "2026-11-10T09:30:00Z")
    XCTAssertNil(fromThroughOnly?.readMessageId)
    XCTAssertEqual(fromThroughOnly?.readAt, "2026-11-10T09:30:00Z")

    XCTAssertNil(TranscriptDividers.unreadTurnIndex(turns: turns, anchor: TranscriptUnreadAnchor(readMessageId: "run-7-inflight")))
    XCTAssertNil(TranscriptDividers.catchUp(turns: turns, anchor: TranscriptUnreadAnchor(readMessageId: "run-7-inflight"), hasEarlier: true))
    XCTAssertNil(TranscriptDividers.catchUp(turns: turns, anchor: TranscriptUnreadAnchor(readMessageId: "u2"), hasEarlier: true),
      "Being at the latest settled message while a reply streams does not offer Resume reading")
  }

  func testCalendarDayKeyAndFriendlyLabels() throws {
    let calendar = utcCalendar
    let locale = Locale(identifier: "en_US")
    let now = try XCTUnwrap(ServerDate.parse("2026-11-10T18:00:00Z"))
    let today = try XCTUnwrap(ServerDate.parse("2026-11-10T09:15:00Z"))
    let yesterday = try XCTUnwrap(ServerDate.parse("2026-11-09T22:00:00Z"))
    let earlierThisYear = try XCTUnwrap(ServerDate.parse("2026-10-25T14:00:00Z"))
    let priorYear = try XCTUnwrap(ServerDate.parse("2025-12-15T14:00:00Z"))

    XCTAssertEqual(TranscriptDividers.calendarDayKey(today, calendar: calendar), "2026-11-10")
    XCTAssertEqual(TranscriptDividers.calendarDayKey("2026-11-09T22:00:00Z", calendar: calendar), "2026-11-09")
    XCTAssertNil(TranscriptDividers.calendarDayKey(nil, calendar: calendar))

    XCTAssertEqual(TranscriptDividers.dayLabel(today, now: now, calendar: calendar, locale: locale), "Today")
    XCTAssertEqual(TranscriptDividers.dayLabel(yesterday, now: now, calendar: calendar, locale: locale), "Yesterday")
    let sameYearLabel = TranscriptDividers.dayLabel(earlierThisYear, now: now, calendar: calendar, locale: locale)
    XCTAssertTrue(sameYearLabel.contains("Oct") && sameYearLabel.contains("25"), "Expected EEE, MMM d format, got \(sameYearLabel)")
    let priorYearLabel = TranscriptDividers.dayLabel(priorYear, now: now, calendar: calendar, locale: locale)
    XCTAssertTrue(priorYearLabel.contains("Dec") && priorYearLabel.contains("15") && priorYearLabel.contains("2025"), "Expected MMM d, yyyy format, got \(priorYearLabel)")
  }

  func testPlanEmitsDayDividersOnlyWhenCalendarDayChangesAndPlacesUnreadDivider() throws {
    let calendar = utcCalendar
    let locale = Locale(identifier: "en_US")
    let now = try XCTUnwrap(ServerDate.parse("2026-11-10T18:00:00Z"))
    let turns = [
      turn("u1", at: "2026-11-09T10:00:00Z", extraIds: ["a1"]),
      turn("u2", at: "2026-11-09T15:00:00Z", extraIds: ["a2"]),
      turn("u3", at: "2026-11-10T09:00:00Z", extraIds: ["a3"]),
      turn("u4", at: "2026-11-10T12:00:00Z", extraIds: ["a4"]),
    ]
    let allMessages = turns.flatMap(\.messages)
    let anchor = TranscriptDividers.captureAnchor(
      messages: allMessages,
      readPosition: ReadPosition(messageId: "a2"),
      readThroughAt: nil)
    let plan = TranscriptDividers.plan(turns: turns, unreadAnchor: anchor, now: now, calendar: calendar, locale: locale)

    XCTAssertEqual(plan.days.map { $0?.label }, ["Yesterday", nil, "Today", nil])
    XCTAssertEqual(plan.days.map { $0?.key }, ["2026-11-09", nil, "2026-11-10", nil])
    XCTAssertEqual(plan.unreadIndex, 2)
  }

  func testCaptureAnchorPrefersNewerReadThroughAndOmitsDividerWhenCaughtUp() {
    let turns = [
      turn("u1", at: "2026-11-10T09:00:00Z", extraIds: ["a1"]),
      turn("u2", at: "2026-11-10T10:00:00Z", extraIds: ["a2"]),
    ]
    let allMessages = turns.flatMap(\.messages)
    XCTAssertNil(TranscriptDividers.captureAnchor(messages: allMessages, readPosition: nil, readThroughAt: nil))

    let caughtUp = TranscriptDividers.captureAnchor(
      messages: allMessages,
      readPosition: ReadPosition(messageId: "a1"),
      readThroughAt: "2026-11-10T10:00:00Z")
    XCTAssertEqual(caughtUp?.readAt, "2026-11-10T10:00:00Z")
    XCTAssertNil(TranscriptDividers.unreadTurnIndex(turns: turns, anchor: caughtUp))

    let fromThrough = TranscriptDividers.captureAnchor(
      messages: allMessages,
      readPosition: nil,
      readThroughAt: "2026-11-10T09:30:00Z")
    XCTAssertEqual(TranscriptDividers.unreadTurnIndex(turns: turns, anchor: fromThrough), 1)
  }

  func testTranscriptTurnsEqualityIncludesCalendarDay() {
    let turns = [turn("u1", at: "2026-11-10T09:00:00Z", extraIds: ["a1"])]
    let dayOne = TranscriptTurns(turns: turns, advanced: false, today: "2026-11-10")
    let dayOneCopy = TranscriptTurns(turns: turns, advanced: false, today: "2026-11-10")
    let dayTwo = TranscriptTurns(turns: turns, advanced: false, today: "2026-11-11")

    XCTAssertEqual(dayOne, dayOneCopy)
    XCTAssertNotEqual(dayOne, dayTwo)
  }

  @MainActor func testMinuteClockUpdatesDayKeyAcrossMidnight() {
    var current = Calendar.current.date(from: DateComponents(year: 2026, month: 11, day: 10, hour: 23, minute: 58))!
    let clock = MinuteClock(date: { current }, interval: 3600)
    XCTAssertEqual(clock.dayKey, "2026-11-10")

    current = Calendar.current.date(from: DateComponents(year: 2026, month: 11, day: 10, hour: 23, minute: 59))!
    clock.tick()
    XCTAssertEqual(clock.dayKey, "2026-11-10")

    current = Calendar.current.date(from: DateComponents(year: 2026, month: 11, day: 11, hour: 0, minute: 1))!
    clock.tick()
    XCTAssertEqual(clock.dayKey, "2026-11-11")
  }

  func testPlanThreeHundredTurnsPerformance() {
    let base = Date(timeIntervalSince1970: 1_781_510_400)
    let turns = (0..<300).map { i -> ConversationTurn in
      let ts = ServerDate.string(base.addingTimeInterval(Double(i * 3600)))
      return turn("u-\(i)", at: ts, extraIds: ["a-\(i)"])
    }
    let anchor = TranscriptUnreadAnchor(readAt: ServerDate.string(base.addingTimeInterval(150 * 3600)))
    let now = base.addingTimeInterval(305 * 3600)
    let iterations = 50
    let t0 = CFAbsoluteTimeGetCurrent()
    var count = 0
    for _ in 0..<iterations {
      let plan = TranscriptDividers.plan(turns: turns, unreadAnchor: anchor, now: now, calendar: utcCalendar, locale: Locale(identifier: "en_US"))
      count += plan.days.compactMap { $0 }.count + (plan.unreadIndex ?? 0)
    }
    let elapsedMs = (CFAbsoluteTimeGetCurrent() - t0) * 1000.0
    print(String(format: "PERF_TRANSCRIPT_DIVIDERS_300 total_ms=%.3f per_iter_ms=%.4f checksum=%d", elapsedMs, elapsedMs / Double(iterations), count))
    XCTAssertGreaterThan(count, 0)
  }
}
