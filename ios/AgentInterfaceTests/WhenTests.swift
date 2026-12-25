import XCTest
@testable import AgentInterface

@MainActor final class WhenTests: XCTestCase {
  private var calendar: Calendar = {
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = TimeZone(identifier: "America/Chicago")!
    return calendar
  }()
  private let locale = Locale(identifier: "en_US")
  // Friday, October 16, 2026 at 9:00 PM in Chicago.
  private lazy var now = calendar.date(from: DateComponents(year: 2026, month: 10, day: 16, hour: 21))!

  private func at(_ day: Int, _ hour: Int, _ minute: Int = 0, month: Int = 10, year: Int = 2026) -> Date {
    calendar.date(from: DateComponents(year: year, month: month, day: day, hour: hour, minute: minute))!
  }
  private func when(_ date: Date, inline: Bool = false, relative: Bool = true, from: Date? = nil) -> String {
    When.format(date, now: now, inline: inline, relative: relative, from: from, calendar: calendar, locale: locale)
  }

  func testRelativeLabelsWithinAnHourMatchWeb() {
    XCTAssertEqual(when(now.addingTimeInterval(-20)), "Just now")
    XCTAssertEqual(when(now.addingTimeInterval(-600)), "10 min ago")
    XCTAssertEqual(when(now.addingTimeInterval(59 * 60 + 30)), "In 59 min")
    XCTAssertEqual(when(now.addingTimeInterval(-600), relative: false), "Today, 8:50\u{202F}PM")
  }

  func testDayLabelsMatchWeb() {
    XCTAssertEqual(when(at(16, 8, 5)), "Today, 8:05\u{202F}AM")
    XCTAssertEqual(when(at(15, 21, 48)), "Yesterday, 9:48\u{202F}PM")
    XCTAssertEqual(when(at(17, 7)), "Tomorrow, 7:00\u{202F}AM")
    XCTAssertEqual(when(at(13, 9)), "Tue 9:00\u{202F}AM")
    XCTAssertEqual(when(at(2, 11)), "Oct 2, 11:00\u{202F}AM")
    XCTAssertEqual(when(at(2, 11, year: 2025)), "Oct 2, 2025")
    XCTAssertEqual(when(at(4, 7, month: 1, year: 2027), relative: false), "Jan 4, 2027, 7:00\u{202F}AM")
    XCTAssertEqual(when(at(15, 21, 48), inline: true), "yesterday, 9:48\u{202F}PM")
    XCTAssertEqual(when(at(13, 9), inline: true), "Tue 9:00\u{202F}AM")
    XCTAssertEqual(when(at(13, 10), from: at(13, 9)), "10:00\u{202F}AM")
  }

  func testListDatesMatchWeb() {
    let list = { (date: Date) in When.listDate(date, now: self.now, calendar: self.calendar, locale: self.locale) }
    XCTAssertEqual(list(at(16, 8, 5)), "8:05\u{202F}AM")
    XCTAssertEqual(list(at(15, 23)), "Yesterday")
    XCTAssertEqual(list(at(12, 9)), "Mon")
    XCTAssertEqual(list(at(2, 9)), "Oct 2")
    XCTAssertEqual(list(at(2, 9, year: 2025)), "Oct 2, 2025")
  }

  func testServerDateParseCachesSuccessesAndResetsPastCapacity() throws {
    ServerDate.clearCache()
    defer { ServerDate.clearCache() }

    let fractional = try XCTUnwrap(ServerDate.parse("2026-10-16T21:00:00.250Z"))
    let whole = try XCTUnwrap(ServerDate.parse("2026-10-16T21:00:00Z"))
    XCTAssertEqual(fractional.timeIntervalSince(whole), 0.25, accuracy: 0.0001)
    XCTAssertEqual(ServerDate.cacheCount, 2)

    XCTAssertNil(ServerDate.parse("not-a-timestamp"))
    XCTAssertEqual(ServerDate.cacheCount, 2, "Invalid timestamps are never cached")

    XCTAssertEqual(ServerDate.parse("2026-10-16T21:00:00.250Z"), fractional)
    XCTAssertEqual(ServerDate.parse("2026-10-16T21:00:00Z"), whole)
    XCTAssertEqual(ServerDate.cacheCount, 2)

    let origin = Date(timeIntervalSince1970: 1_700_000_000)
    for step in 0..<(ServerDate.cacheCapacity + 5) {
      XCTAssertNotNil(ServerDate.parse(ServerDate.string(origin.addingTimeInterval(Double(step)))))
    }
    XCTAssertLessThanOrEqual(ServerDate.cacheCount, ServerDate.cacheCapacity)
    XCTAssertLessThan(ServerDate.cacheCount, 20, "Cache clears when passing capacity instead of growing unbounded")
  }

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
}
