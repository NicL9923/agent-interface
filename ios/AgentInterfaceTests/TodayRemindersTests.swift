import Observation
import os
import XCTest
@testable import AgentInterface

/// Today's reminders, matching the web's tests/today-reminders-ui.test.ts.
@MainActor final class TodayRemindersTests: XCTestCase {
  private let me = ReminderPerson(id: "one", name: "One")
  private let other = ReminderPerson(id: "two", name: "Two")

  func testDetailSaysWhoItIsForOrFromAndWhetherItIsDue() {
    var reminder = Reminder(id: "a", text: "Mail", at: "2026-11-07T22:00:00Z", state: "due", recipient: me, creator: me)
    XCTAssertEqual(ReminderRules.detail(reminder, you: "one", when: "4 PM"), "Due 4 PM")
    reminder.state = "scheduled"; reminder.creator = other
    XCTAssertEqual(ReminderRules.detail(reminder, you: "one", when: "4 PM"), "4 PM · from Two")
    reminder.creator = me; reminder.recipient = other
    XCTAssertEqual(ReminderRules.detail(reminder, you: "one", when: "4 PM"), "4 PM · for Two")
  }

  func testSnoozeChoicesCountFromNowAndTomorrowMeansNineLocal() throws {
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = try XCTUnwrap(TimeZone(identifier: "America/Chicago"))
    // Noon on the day before clocks fall back, so tomorrow is 25 hours long.
    let now = try XCTUnwrap(ServerDate.parse("2026-10-31T17:00:00Z"))
    XCTAssertEqual(ReminderRules.Snooze.tenMinutes.until(now, calendar: calendar), now.addingTimeInterval(600))
    XCTAssertEqual(ReminderRules.Snooze.hour.until(now, calendar: calendar), now.addingTimeInterval(3600))
    XCTAssertEqual(ReminderRules.Snooze.tomorrow.until(now, calendar: calendar), ServerDate.parse("2026-11-01T15:00:00Z"))
  }

  func testDoneOffersUndoAndAFailedActionKeepsTheReminder() async throws {
    let list = #"{"you":"one","members":[{"id":"one","name":"One"}],"reminders":[{"id":"a","text":"Stretch","at":"2026-11-07T22:00:00Z","state":"due","recipient":{"id":"one","name":"One"},"creator":{"id":"one","name":"One"}}]}"#
    let response = #"{"reminder":{"id":"a","text":"Stretch","at":"2026-11-07T22:00:00Z","state":"done","recipient":{"id":"one","name":"One"},"creator":{"id":"one","name":"One"}}}"#
    let refuse = OSAllocatedUnfairLock(initialState: false)
    let server = FakeServer { request in
      if request.httpMethod == "GET" { return .init(body: list) }
      return refuse.withLock { $0 } ? .init(status: 409, body: #"{"error":"This reminder was cancelled."}"#) : .init(body: response)
    }
    let store = AppStore()
    store.widgetSnapshotURL = nil
    defer { FakeExchange.remove(host: server.origin.host!) }
    store.api = server.api()
    store.bootstrap = try fixtureBootstrap()
    let model = TodayRemindersModel()
    await model.load(store)
    let reminder = try XCTUnwrap(model.list?.reminders.first)

    await model.finish(store, reminder, cancel: false)
    XCTAssertEqual(model.undo, .init(id: "a", message: "Done: Stretch"))
    await model.restore(store)
    XCTAssertNil(model.undo)
    XCTAssertEqual(server.requests.filter { $0.httpMethod == "POST" }.map { $0.url?.path },
      ["/api/reminders/a/done", "/api/reminders/a/restore"])

    refuse.withLock { $0 = true }
    await model.finish(store, reminder, cancel: true)
    XCTAssertEqual(model.error, "This reminder was cancelled.")
    XCTAssertNil(model.undo)
    XCTAssertEqual(model.list?.reminders.map(\.id), ["a"])
  }

  func testIdenticalReminderPollsDoNotTriggerObservationChanges() async throws {
    let initial = #"{"you":"one","members":[{"id":"one","name":"One"}],"reminders":[{"id":"a","text":"Stretch","at":"2026-11-07T22:00:00Z","state":"due","recipient":{"id":"one","name":"One"},"creator":{"id":"one","name":"One"}}]}"#
    let payload = OSAllocatedUnfairLock(initialState: initial)
    let server = FakeServer { _ in .init(body: payload.withLock { $0 }) }
    let store = AppStore()
    store.widgetSnapshotURL = nil
    defer { FakeExchange.remove(host: server.origin.host!) }
    store.api = server.api()
    store.bootstrap = try fixtureBootstrap()
    let model = TodayRemindersModel()
    await model.load(store)

    let changed = OSAllocatedUnfairLock(initialState: 0)
    withObservationTracking { _ = model.list } onChange: { changed.withLock { $0 += 1 } }
    await model.load(store)
    XCTAssertEqual(changed.withLock { $0 }, 0, "Identical reminder poll must not publish")

    payload.withLock { $0 = #"{"you":"one","members":[{"id":"one","name":"One"}],"reminders":[]}"# }
    await model.load(store)
    XCTAssertEqual(changed.withLock { $0 }, 1, "Different reminder poll must publish")
  }

  private func fixtureBootstrap() throws -> Bootstrap {
    let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("Contract/bootstrap.json")
    let envelope = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
    return try JSONDecoder().decode(Bootstrap.self, from: JSONSerialization.data(withJSONObject: envelope["response"] ?? envelope))
  }
}
