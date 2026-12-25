import XCTest
@testable import AgentInterface

final class AppleSnapshotDatesTests: XCTestCase {
  private let chicago = TimeZone(identifier: "America/Chicago")!
  private let sydney = TimeZone(identifier: "Australia/Sydney")!
  private let locale = Locale(identifier: "en_US")

  private func local(_ month: Int, _ day: Int, _ hour: Int = 0, _ minute: Int = 0, _ second: Int = 0, zone: TimeZone) -> Date {
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = zone
    return calendar.date(from: DateComponents(year: 2026, month: month, day: day, hour: hour, minute: minute, second: second))!
  }

  private func components(_ day: Int, _ hour: Int? = nil) -> DateComponents {
    DateComponents(year: 2026, month: 10, day: day, hour: hour, minute: hour == nil ? nil : 0)
  }

  func testReminderDateConversionRespectsZonesAndPrecision() {
    let iso = ISO8601DateFormatter()

    let day = AppleSnapshotDates.reminder(list: "Home", title: "Date only", components: components(31), zone: chicago)
    XCTAssertEqual(day.reminder.dueDate, "2026-10-31", "A day must not become a due instant")
    XCTAssertNil(day.reminder.due, "A day must not become a due instant")
    XCTAssertEqual(day.key, iso.date(from: "2026-10-31T05:00:00Z"), "A date-only key uses the capture zone even without a component calendar")

    var foreignDay = components(31)
    foreignDay.timeZone = TimeZone(identifier: "Pacific/Auckland")
    let foreign = AppleSnapshotDates.reminder(list: "Home", title: "Foreign day", components: foreignDay, zone: chicago)
    XCTAssertEqual(foreign.reminder.dueDate, "2026-10-31", "A date-only timezone must not shift its day")
    XCTAssertEqual(foreign.key, day.key, "A date-only timezone must not shift its key")

    var floating = components(31, 9)
    var utc = Calendar(identifier: .gregorian)
    utc.timeZone = TimeZone(secondsFromGMT: 0)!
    floating.calendar = utc
    let timed = AppleSnapshotDates.reminder(list: "Home", title: "Floating", components: floating, zone: chicago)
    XCTAssertEqual(timed.key, iso.date(from: "2026-10-31T14:00:00Z"), "A floating time must ignore the attached calendar's timezone")

    var eastern = components(31, 9)
    eastern.timeZone = TimeZone(identifier: "America/New_York")
    let explicit = AppleSnapshotDates.reminder(list: "Home", title: "Eastern", components: eastern, zone: chicago)
    XCTAssertEqual(explicit.key, iso.date(from: "2026-10-31T13:00:00Z"), "An explicit timezone must be respected for timed reminders")
    XCTAssertNil(explicit.reminder.dueDate, "Timed reminders must not set a date-only dueDate")

    let undated = AppleSnapshotDates.reminder(list: "Home", title: "Undated", components: nil, zone: chicago)
    let partial = AppleSnapshotDates.reminder(list: "Home", title: "Partial", components: DateComponents(year: 2026, hour: 9), zone: chicago)
    XCTAssertNil(undated.key, "Missing date fields must not invent a date")
    XCTAssertNil(partial.key, "Partial date fields must not invent a date")
    XCTAssertNil(partial.reminder.due, "Partial date fields must not invent a due instant")
  }

  func testIncludesWindowBoundariesAndUndatedSelection() {
    let start = local(10, 30, zone: chicago)
    let end = local(11, 1, zone: chicago)
    let day = AppleSnapshotDates.reminder(list: "Home", title: "Date only", components: components(31), zone: chicago)
    let nextDay = AppleSnapshotDates.reminder(list: "Home", title: "Tomorrow", components: DateComponents(year: 2026, month: 11, day: 1), zone: chicago)
    let late = AppleSnapshotDates.reminder(list: "Home", title: "Late", components: DateComponents(year: 2026, month: 10, day: 31, hour: 23, minute: 59), zone: chicago)

    XCTAssertTrue(AppleSnapshotDates.includes(day.key, start: start, exclusiveEnd: end, undated: false), "The Through day must be included")
    XCTAssertTrue(AppleSnapshotDates.includes(late.key, start: start, exclusiveEnd: end, undated: false), "A late timed reminder on Through must be included")
    XCTAssertFalse(AppleSnapshotDates.includes(nextDay.key, start: start, exclusiveEnd: end, undated: true), "The day after Through must be excluded")
    XCTAssertFalse(AppleSnapshotDates.includes(nil, start: start, exclusiveEnd: end, undated: false), "Undated reminders are excluded when undated is false")
    XCTAssertTrue(AppleSnapshotDates.includes(nil, start: start, exclusiveEnd: end, undated: true), "Undated reminders are included when undated is true")
  }

  func testOrderedSortsByDatePrecisionTitleListWithUndatedLast() {
    let day = AppleSnapshotDates.reminder(list: "Home", title: "Date only", components: components(31), zone: chicago)
    var floating = components(31, 9)
    var utc = Calendar(identifier: .gregorian)
    utc.timeZone = TimeZone(secondsFromGMT: 0)!
    floating.calendar = utc
    let timed = AppleSnapshotDates.reminder(list: "Home", title: "Floating", components: floating, zone: chicago)
    let undated = AppleSnapshotDates.reminder(list: "Home", title: "Undated", components: nil, zone: chicago)
    let midnight = AppleSnapshotDates.reminder(list: "Home", title: "Midnight", components: components(31, 0), zone: chicago)

    var a = day
    var b = day
    a.reminder.title = "Same"
    b.reminder.title = "Same"
    a.reminder.list = "A"
    b.reminder.list = "B"

    let ordered = AppleSnapshotDates.ordered([timed, undated, midnight, b, a])
    XCTAssertEqual(Array(ordered.prefix(2).map(\.list)), ["A", "B"], "Date-only entries precede a timed midnight, with deterministic list ties")
    XCTAssertEqual(ordered.map(\.title), ["Same", "Same", "Midnight", "Floating", "Undated"], "Sort by date, then precision, then names, with undated last")

    var alpha = day
    var zulu = day
    alpha.reminder.title = "Alpha"
    zulu.reminder.title = "Zulu"
    XCTAssertEqual(AppleSnapshotDates.ordered([zulu, alpha]).map(\.title), ["Alpha", "Zulu"], "Equal-day names sort predictably")
  }

  func testSnapshotJSONEncodingAndCountInflection() throws {
    let day = AppleSnapshotDates.reminder(list: "Home", title: "Date only", components: components(31), zone: chicago)
    let allDay = AppleSnapshotEvent(calendar: "Home", title: "All day", start: local(10, 31, zone: sydney), end: local(11, 1, zone: sydney), allDay: true)
    let snapshot = AppleDeviceSnapshot(capturedAt: allDay.start, windowStart: allDay.start, windowEnd: allDay.end, events: [allDay], reminders: [day.reminder], timeZone: sydney.identifier)

    let json = try XCTUnwrap(try JSONSerialization.jsonObject(with: snapshot.data()) as? [String: Any])
    let reminders = try XCTUnwrap(json["reminders"] as? [[String: Any]])
    let reminderJSON = try XCTUnwrap(reminders.first)
    let events = try XCTUnwrap(json["events"] as? [[String: Any]])
    let eventJSON = try XCTUnwrap(events.first)

    XCTAssertEqual(reminderJSON["dueDate"] as? String, "2026-10-31", "JSON must preserve a day without an invented time")
    XCTAssertNil(reminderJSON["due"], "JSON must preserve a day without an invented time")
    XCTAssertEqual(json["timeZone"] as? String, "Australia/Sydney", "The snapshot must carry its capture timezone")
    XCTAssertEqual(eventJSON["start"] as? String, "2026-10-31T00:00:00+11:00", "All-day JSON must keep the correct local date and offset")
    XCTAssertEqual(snapshot.itemSummary, "1 event · 1 reminder", "Snapshot counts must inflect")
    XCTAssertEqual(AppleSnapshotDates.count(0, "event"), "0 events", "Counts handle zero")
    XCTAssertEqual(AppleSnapshotDates.count(1, "event"), "1 event", "Counts handle one")
    XCTAssertEqual(AppleSnapshotDates.count(2, "event"), "2 events", "Counts handle several")
  }

  func testPresentationLinesRespectZoneDurationAndDST() {
    let day = AppleSnapshotDates.reminder(list: "Home", title: "Date only", components: components(31), zone: chicago)
    var eastern = components(31, 9)
    eastern.timeZone = TimeZone(identifier: "America/New_York")
    let explicit = AppleSnapshotDates.reminder(list: "Home", title: "Eastern", components: eastern, zone: chicago)
    let undated = AppleSnapshotDates.reminder(list: "Home", title: "Undated", components: nil, zone: chicago)

    let dueLine = AppleSnapshotDates.reminderLine(day.reminder, zone: chicago, locale: locale)
    XCTAssertTrue(dueLine.contains("Oct 31"), "The preview must show the reminder's day")
    XCTAssertFalse(dueLine.contains(":"), "The preview must not invent midnight for a date-only reminder")
    XCTAssertTrue(AppleSnapshotDates.reminderLine(explicit.reminder, zone: chicago, locale: locale).contains("8:00"), "The timed preview must use the capture zone")
    XCTAssertEqual(AppleSnapshotDates.reminderLine(undated.reminder, zone: chicago, locale: locale), "No due date", "Undated preview must remain honest")

    let timedEvent = AppleSnapshotEvent(calendar: "Home", title: "Visit", start: local(10, 31, 9, zone: chicago), end: local(10, 31, 9, 30, zone: chicago), allDay: false)
    let timedLine = AppleSnapshotDates.eventLine(timedEvent, zone: chicago, locale: locale)
    XCTAssertEqual(timedLine.components(separatedBy: "2026").count, 2, "A same-day event should show its date once")
    XCTAssertTrue(timedLine.contains("9:00") && timedLine.contains("9:30"), "A same-day event should show start and end times")

    let allDay = AppleSnapshotEvent(calendar: "Home", title: "All day", start: local(10, 31, zone: sydney), end: local(11, 1, zone: sydney), allDay: true)
    XCTAssertEqual(AppleSnapshotDates.eventLine(allDay, zone: sydney, locale: locale), "All day · Oct 31, 2026", "A single-day event should not repeat the date")

    var several = allDay
    several.start = local(10, 31, zone: chicago)
    several.end = local(11, 3, zone: chicago)
    let severalLine = AppleSnapshotDates.eventLine(several, zone: chicago, locale: locale)
    XCTAssertTrue(severalLine.contains("Oct 31") && severalLine.contains("Nov 2") && !severalLine.contains("Nov 3"), "An exclusive all-day end must show the last included date")

    several.end = local(11, 2, 23, 59, 59, zone: chicago)
    XCTAssertEqual(AppleSnapshotDates.eventLine(several, zone: chicago, locale: locale), severalLine, "An end just before midnight should keep the same included days")

    var fallBack = allDay
    fallBack.start = local(11, 1, zone: chicago)
    fallBack.end = local(11, 2, zone: chicago)
    XCTAssertEqual(fallBack.end.timeIntervalSince(fallBack.start), 25 * 3600, "The fixture must cross the fall-back transition")
    XCTAssertEqual(AppleSnapshotDates.eventLine(fallBack, zone: chicago, locale: locale), "All day · Nov 1, 2026", "A 25-hour all-day event still occupies one day")
  }

  // MARK: Formatters are reused

  func testSnapshotLinesFormatPerLocaleAndZoneWithFormattersBuiltOnce() throws {
    let formatters = AppleSnapshotDates.formatters
    formatters.clear()
    let chicago = try XCTUnwrap(TimeZone(identifier: "America/Chicago"))
    let tokyo = try XCTUnwrap(TimeZone(identifier: "Asia/Tokyo"))
    let us = Locale(identifier: "en_US"), german = Locale(identifier: "de_DE")
    // 03:30 UTC is the previous evening in Chicago and midday in Tokyo.
    let instant = try XCTUnwrap(ISO8601DateFormatter().date(from: "2026-03-10T03:30:00Z"))
    func fresh(_ zone: TimeZone, _ locale: Locale, _ time: DateFormatter.Style) -> String {
      let formatter = DateFormatter()
      formatter.locale = locale; formatter.timeZone = zone; formatter.dateStyle = .medium; formatter.timeStyle = time
      return formatter.string(from: instant)
    }
    XCTAssertEqual(AppleSnapshotDates.dayLine(instant, zone: chicago, locale: us), fresh(chicago, us, .none))
    XCTAssertEqual(AppleSnapshotDates.dayLine(instant, zone: tokyo, locale: us), fresh(tokyo, us, .none))
    XCTAssertNotEqual(AppleSnapshotDates.dayLine(instant, zone: chicago, locale: us), AppleSnapshotDates.dayLine(instant, zone: tokyo, locale: us))
    XCTAssertEqual(AppleSnapshotDates.instantLine(instant, zone: chicago, locale: german), fresh(chicago, german, .short))
    XCTAssertNotEqual(AppleSnapshotDates.instantLine(instant, zone: chicago, locale: german), AppleSnapshotDates.instantLine(instant, zone: chicago, locale: us))
    let built = formatters.count
    XCTAssertEqual(built, 4)
    for offset in 1...20 {
      _ = AppleSnapshotDates.dayLine(instant.addingTimeInterval(Double(offset) * 86_400), zone: chicago, locale: us)
      _ = AppleSnapshotDates.reminderLine(AppleSnapshotReminder(list: "Ranch", title: "Feed", due: instant), zone: chicago, locale: german)
    }
    XCTAssertEqual(formatters.count, built, "Each row reuses its formatter")
    // Intervals, timed and all-day, as a freshly built interval formatter writes them.
    let event = AppleSnapshotEvent(calendar: "Home", title: "Rodeo", start: instant, end: instant.addingTimeInterval(5400), allDay: false)
    let interval = DateIntervalFormatter()
    interval.locale = german; interval.timeZone = tokyo; interval.dateStyle = .medium; interval.timeStyle = .short
    XCTAssertEqual(AppleSnapshotDates.eventLine(event, zone: tokyo, locale: german), interval.string(from: event.start, to: event.end))
    var clock = Calendar(identifier: .gregorian); clock.timeZone = tokyo
    let day = clock.startOfDay(for: instant)
    let weekend = AppleSnapshotEvent(calendar: "Home", title: "Fair", start: day, end: day.addingTimeInterval(3 * 86_400), allDay: true)
    interval.timeStyle = .none
    XCTAssertEqual(AppleSnapshotDates.eventLine(weekend, zone: tokyo, locale: german),
      "All day · " + interval.string(from: day, to: day.addingTimeInterval(2 * 86_400)))
    let single = AppleSnapshotEvent(calendar: "Home", title: "Fair", start: day, end: day.addingTimeInterval(86_400), allDay: true)
    XCTAssertEqual(AppleSnapshotDates.eventLine(single, zone: tokyo, locale: german), "All day · " + AppleSnapshotDates.dayLine(day, zone: tokyo, locale: german))
    // A changed region or 12/24-hour setting starts over.
    NotificationCenter.default.post(name: NSLocale.currentLocaleDidChangeNotification, object: nil)
    XCTAssertEqual(formatters.count, 0)
  }
}
