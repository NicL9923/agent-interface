import Observation
import os
import SwiftUI
import XCTest
@testable import AgentInterface

/// Routine runs in the conversation: decoding, the loaded window, delivered runs and placement,
/// matching the web's tests/automation/routine-runs.test.ts.
@MainActor final class RoutineRunsTests: XCTestCase {
  private func run(_ id: String, _ startedAt: String?, routine routineId: String = "brief", name: String = "Morning brief",
    finishedAt: String? = nil, status: RoutineRunStatus = .succeeded) -> RoutineRun {
    RoutineRun(id: id, routineId: routineId, routineName: name, startedAt: startedAt, finishedAt: finishedAt ?? startedAt, status: status)
  }

  func testPreviewUsesPlainWordsAndKeepsFailureOrDeliveryState() {
    var result = run("one", nil)
    result.preview = "All **4 certificates** are [valid](https://example.com)."
    XCTAssertEqual(RoutineRunRules.preview(result), "All 4 certificates are valid.")
    result.deliveryFailed = true
    XCTAssertTrue(RoutineRunRules.flagged(result))
    result.status = .failed
    result.error = "Retry **tomorrow**"
    XCTAssertEqual(RoutineRunRules.preview(result), "Retry tomorrow")
  }

  func testDecodesStatusesAndReadsMissingOrNewerOnesAsUnknown() throws {
    let json = #"""
    {"runs":[
      {"id":"a","routineId":"brief","routineName":"Morning brief","startedAt":"2026-10-02T07:00:00.123456+00:00","finishedAt":"2026-10-02T07:01:00+00:00","status":"succeeded","deliveryFailed":true,"previewOnly":false},
      {"id":"b","routineId":"cert","routineName":"Certificate check","status":"failed","error":"Expired","previewOnly":true},
      {"id":"c","routineId":"cert","routineName":"Certificate check","status":"queued_for_review","previewOnly":true},
      {"id":"d","routineId":"cert","routineName":"Certificate check","previewOnly":false}
    ],"unavailable":["broken"]}
    """#
    let page = try JSONDecoder().decode(RoutineRunPage.self, from: Data(json.utf8))
    XCTAssertEqual(page.runs.map(\.status), [.succeeded, .failed, .unknown, .unknown])
    XCTAssertEqual(page.unavailable, ["broken"])
    XCTAssertNotNil(RoutineRunRules.time(page.runs[0]), "Microsecond timestamps with an offset parse")
    XCTAssertEqual(RoutineRunRules.label(page.runs[0]), "Finished, not delivered")
    XCTAssertTrue(RoutineRunRules.flagged(page.runs[0]))
    XCTAssertEqual(RoutineRunRules.label(page.runs[1]), "Failed")
    XCTAssertEqual(RoutineRunRules.label(page.runs[3]), "Status unknown")
    XCTAssertFalse(RoutineRunRules.flagged(page.runs[3]))
    XCTAssertNotEqual(page.runs[1].key, page.runs[2].key)
  }

  func testMissedRunsAndFailedGroupPostsSaySoWithoutBeingOpened() throws {
    var missed = run("one", "2026-10-02T07:00:00Z", status: .missed)
    missed.skipReason = "WildBots was not running when it was due, so it did not run."
    XCTAssertTrue(RoutineRunRules.flagged(missed))
    XCTAssertEqual(RoutineRunRules.label(missed), "Didn't run")
    XCTAssertEqual(RoutineRunRules.preview(missed), "WildBots was not running when it was due, so it did not run.")

    let json = #"{"runs":[{"id":"a","routineId":"brief","routineName":"Morning brief","startedAt":"2026-10-02T07:00:00Z","status":"succeeded","previewOnly":false,"preview":"Rain.","failedRooms":[{"id":"kitchen","name":"Kitchen"},{"id":"","name":"a group chat"}]}]}"#
    let posted = try XCTUnwrap(JSONDecoder().decode(RoutineRunPage.self, from: Data(json.utf8)).runs.first)
    XCTAssertEqual(RoutineRunRules.label(posted), "Finished, group post failed")
    XCTAssertTrue(RoutineRunRules.flagged(posted))
    XCTAssertEqual(RoutineRunRules.preview(posted), "Couldn't post to Kitchen, a group chat.")
    // The chat shows the run's message, and the card stays to name the chats that missed it.
    let message = Message(id: "routine-run-a", role: "assistant", text: "[Cron delivery: Morning brief]\nRain.", createdAt: "2026-10-02T07:00:10Z")
    XCTAssertTrue(RoutineRunRules.delivered([posted], messages: [message]).isEmpty)
  }

  func testPreferencesKeepHiddenRoutinesAndOlderServersOmitThem() throws {
    let old = try JSONDecoder().decode(Preferences.self, from: Data(#"{"presentation":"simple","theme":"system","favorites":[],"sections":[],"followBots":[]}"#.utf8))
    XCTAssertNil(old.hiddenRoutineRuns)
    XCTAssertFalse(RoutineRunRules.hidden(old, botId: "ranch", routineId: "cert"))
    let hidden = RoutineRunRules.withShown(old, botId: "ranch", routineId: "cert", shown: false)
    XCTAssertTrue(RoutineRunRules.hidden(hidden, botId: "ranch", routineId: "cert"))
    XCTAssertFalse(RoutineRunRules.hidden(hidden, botId: "planner", routineId: "cert"))
    let encoded = try JSONSerialization.jsonObject(with: JSONEncoder().encode(hidden)) as! [String: Any]
    XCTAssertEqual(encoded["hiddenRoutineRuns"] as? [[String: String]], [["botId": "ranch", "routineId": "cert"]])
    let shown = RoutineRunRules.withShown(RoutineRunRules.withShown(hidden, botId: "ranch", routineId: "cert", shown: false), botId: "ranch", routineId: "cert", shown: true)
    XCTAssertEqual(shown.hiddenRoutineRuns, [])
  }

  func testRequestsTrackSavedWindowChangesEvenWithTheSameNewestMessage() throws {
    let live = Message(id: "reply-inflight", role: "assistant", text: "Typing", createdAt: "2026-10-03T12:00:00Z")
    var chat = Conversation(botId: "ranch", messages: [live], earlier: 3, activity: Activity(state: .idle), files: [])
    func request() -> RoutineRunsRequest? {
      RoutineRunsRequest(scope: "one", botId: "ranch", conversation: chat)
    }
    XCTAssertNil(request())
    chat.messages.insert(Message(id: "last", role: "user", text: "Hi", createdAt: "2026-10-03T09:00:00+02:00"), at: 0)
    let partial = try XCTUnwrap(request())
    XCTAssertEqual(partial.window.path, "/bots/ranch/routine-runs?since=2026-10-03T09%3A00%3A00%2B02%3A00")
    chat.messages.removeLast()
    XCTAssertEqual(partial, request())
    chat.messages.insert(Message(id: "first", role: "user", text: "Earlier", createdAt: "2026-10-01T07:00:00Z"), at: 0)
    let wider = try XCTUnwrap(request())
    XCTAssertNotEqual(wider, partial)
    XCTAssertEqual(wider.window.path, "/bots/ranch/routine-runs?since=2026-10-01T07%3A00%3A00Z")
    chat.earlier = 0
    let all = try XCTUnwrap(request())
    XCTAssertNotEqual(all, wider)
    XCTAssertEqual(all.window.path, "/bots/ranch/routine-runs")
    XCTAssertNil(RoutineRunsRequest(scope: "one", botId: "other", conversation: chat))
    XCTAssertNotEqual(all.window, RoutineRunsRequest(scope: "two", botId: "ranch", conversation: chat)?.window)
    chat.messages = []
    XCTAssertEqual(request()?.window.path, "/bots/ranch/routine-runs")
  }

  func testWindowShowsRunsFromTheOldestLoadedMessageUntilHistoryReachesTheStart() {
    let runs = [run("old", "2026-10-01T07:00:00Z"), run("new", "2026-10-03T07:00:00Z"), run("undated", nil), run("cert", "2026-10-03T08:00:00Z", routine: "cert", name: "Certificates")]
    let ids: (String?, Bool, Set<String>) -> [String] = { oldest, complete, hidden in
      RoutineRunRules.inWindow(runs, oldest: oldest, complete: complete, hidden: hidden).map(\.id)
    }
    XCTAssertEqual(ids("2026-10-02T00:00:00Z", false, []), ["new", "cert"])
    XCTAssertEqual(ids("2026-10-02T00:00:00Z", true, []), ["old", "new", "cert"])
    XCTAssertEqual(ids(nil, false, []), [])
    XCTAssertEqual(ids(nil, true, ["cert"]), ["old", "new"])
  }

  func testEachDeliveryClaimsTheClosestRunOfTheRoutineItNames() {
    XCTAssertEqual(RoutineRunRules.deliveredName("[Cronjob \"[bot:ranch] Morning Brief\" output — scheduled job, not the user. Review it.]\n\nRain"), "morning brief")
    XCTAssertEqual(RoutineRunRules.deliveredName("[Cron delivery: Morning brief]\nRain"), "morning brief")
    XCTAssertNil(RoutineRunRules.deliveredName("Morning brief"))
    let runs = [run("monday", "2026-10-05T07:00:00Z", finishedAt: "2026-10-05T07:02:00Z"), run("tuesday", "2026-10-06T07:00:00Z", finishedAt: "2026-10-06T07:02:00Z"),
      run("other", "2026-10-06T07:00:00Z", routine: "cert", name: "Certificates"), run("by-id", "2026-10-06T09:00:00Z", routine: "job-7", name: "Renamed")]
    let message: (String, String?) -> Message = { text, at in Message(id: UUID().uuidString, role: "user", text: text, createdAt: at) }
    let delivered = RoutineRunRules.delivered(runs, messages: [
      message("[Cron delivery: Morning brief]\nRain", "2026-10-06T07:02:10Z"),
      message("[Cron delivery: Morning brief]\nSame again", "2026-10-06T07:03:00Z"),
      message("[Cron delivery: job-7]\nDone", "2026-10-06T09:00:05Z"),
      message("[Cron delivery: Morning brief]\nUndated", nil),
      message("[Cron delivery: Morning brief]\nLate", "2026-10-05T09:00:00Z"),
    ])
    XCTAssertEqual(delivered, ["run:brief:tuesday", "run:job-7:by-id"])
  }

  func testCanonicalRunAndRoutineIdsMatchRenamedAndDuplicateNamedRoutines() {
    let runs = [
      run("run-renamed-1", "2026-10-06T07:00:00Z", routine: "routine-a", name: "Renamed morning check", finishedAt: "2026-10-06T07:01:00Z"),
      run("run-msg-id-2", "2026-10-06T07:05:00Z", routine: "routine-b", name: "Different Name", finishedAt: "2026-10-06T07:06:00Z"),
      run("run-routine-id-3", "2026-10-06T08:00:00Z", routine: "routine-c", name: "After Rename", finishedAt: "2026-10-06T08:01:00Z"),
      run("dup-run-1", "2026-10-06T09:00:00Z", routine: "routine-dup-1", name: "Daily check", finishedAt: "2026-10-06T09:00:30Z"),
      run("dup-run-2", "2026-10-06T09:00:00Z", routine: "routine-dup-2", name: "Daily check", finishedAt: "2026-10-06T09:00:30Z"),
    ]
    let delivered = RoutineRunRules.delivered(runs, messages: [
      Message(
        id: "msg-custom-1", role: "assistant", text: "[Cron delivery: Old Name]\nDone", createdAt: nil,
        origin: MessageOrigin(kind: "scheduled", visibility: "conversation", name: "Old Name", routineId: "routine-a", runId: "run-renamed-1")
      ),
      Message(
        id: "routine-run-run-msg-id-2", role: "assistant", text: "[Cron delivery: Old Name 2]\nDone", createdAt: "2026-10-06T07:06:05Z"
      ),
      Message(
        id: "msg-routine-id-only", role: "assistant", text: "[Cron delivery: Before Rename]\nDone", createdAt: "2026-10-06T08:01:20Z",
        origin: MessageOrigin(kind: "scheduled", visibility: "conversation", name: "Before Rename", routineId: "routine-c")
      ),
      Message(
        id: "routine-run-dup-run-2", role: "assistant", text: "[Cron delivery: Daily check]\nCheck 2", createdAt: "2026-10-06T09:00:35Z",
        origin: MessageOrigin(kind: "scheduled", visibility: "conversation", name: "Daily check", routineId: "routine-dup-2", runId: "dup-run-2")
      ),
      // Unmatched canonical message must not fall through to legacy name matching and steal dup-run-1.
      Message(
        id: "routine-run-missing-run", role: "assistant", text: "[Cron delivery: Daily check]\nMissing", createdAt: "2026-10-06T09:00:40Z",
        origin: MessageOrigin(kind: "scheduled", visibility: "conversation", name: "Daily check", routineId: "routine-dup-2", runId: "missing-run")
      ),
    ])
    XCTAssertEqual(delivered, [
      "run:routine-a:run-renamed-1",
      "run:routine-b:run-msg-id-2",
      "run:routine-c:run-routine-id-3",
      "run:routine-dup-2:dup-run-2",
    ])
  }

  func testRunsGoBeforeTheFirstTurnThatStartedAfterThem() {
    let slots = RoutineRunRules.place(turnTimes: ["2026-10-02T09:00:00Z", nil, "2026-10-02T12:00:00Z"], runs: [
      run("late", "2026-10-02T13:00:00Z"), run("early", "2026-10-02T08:00:00Z"), run("between", "2026-10-02T10:00:00Z"),
      run("tie", "2026-10-02T12:00:00Z"), run("first", "2026-10-02T07:00:00Z")])
    XCTAssertEqual(slots.map { $0.map(\.id) }, [["first", "early"], [], ["between"], ["tie", "late"]])
    XCTAssertEqual(RoutineRunRules.place(turnTimes: [], runs: [run("a", "2026-10-02T07:00:00Z")]).map(\.count), [1])
  }

  func testAStreamingReplyDoesNotPlaceTheRunsAgain() {
    let placement = RoutineRunPlacement()
    let runs = [run("a", "2026-10-02T07:00:00Z"), run("b", "2026-10-02T11:00:00Z")]
    var chat = Conversation(botId: "ranch", messages: [
      Message(id: "ask", role: "user", text: "Morning", createdAt: "2026-10-02T09:00:00Z"),
      Message(id: "reply-inflight", role: "assistant", text: "Look", createdAt: "2026-10-02T09:00:05Z"),
    ], earlier: 0, activity: Activity(state: .working), files: [])
    let turns: [String?] = ["2026-10-02T09:00:00Z"]
    let first = placement.slots(runs: runs, conversation: chat, hidden: [], turnTimes: turns)
    XCTAssertEqual(first.map { $0.map(\.id) }, [["a"], ["b"]])
    for text in ["Looking", "Looking at the", "Looking at the weather"] {
      chat.messages[1].text = text
      XCTAssertEqual(placement.slots(runs: runs, conversation: chat, hidden: [], turnTimes: turns), first)
    }
    XCTAssertEqual(placement.placements, 1, "Streamed text places nothing again")

    // Each input that can move or remove a run places them again.
    chat.messages.append(Message(id: "routine-run-b", role: "assistant", text: "[Cron delivery: Morning brief]\nRain.", createdAt: "2026-10-02T11:00:10Z"))
    XCTAssertEqual(placement.slots(runs: runs, conversation: chat, hidden: [], turnTimes: turns).map { $0.map(\.id) }, [["a"], []], "A saved delivery")
    let more = runs + [run("c", "2026-10-02T12:00:00Z")]
    XCTAssertEqual(placement.slots(runs: more, conversation: chat, hidden: [], turnTimes: turns).map { $0.map(\.id) }, [["a"], ["c"]], "A new run")
    XCTAssertEqual(placement.slots(runs: more, conversation: chat, hidden: ["brief"], turnTimes: turns), [], "A hidden routine")
    let later = turns + ["2026-10-02T11:30:00Z"]
    XCTAssertEqual(placement.slots(runs: more, conversation: chat, hidden: [], turnTimes: later).map { $0.map(\.id) }, [["a"], [], ["c"]], "A new turn")
    XCTAssertEqual(placement.placements, 5)
  }

  func testRoutineRunsFeedSkipsObservationChangeOnIdenticalPolls() async throws {
    let firstPage = #"{"runs":[{"id":"r1","routineId":"brief","routineName":"Morning brief","startedAt":"2026-10-02T07:00:00Z","status":"succeeded","previewOnly":false}]}"#
    let secondPage = #"{"runs":[{"id":"r2","routineId":"brief","routineName":"Morning brief","startedAt":"2026-10-02T08:00:00Z","status":"succeeded","previewOnly":false}]}"#
    let responses = OSAllocatedUnfairLock(initialState: [firstPage, firstPage, secondPage])
    let server = FakeServer { _ in
      let body = responses.withLock { $0.isEmpty ? secondPage : $0.removeFirst() }
      return .init(body: body)
    }
    let store = AppStore()
    store.widgetSnapshotURL = nil
    defer { FakeExchange.remove(host: server.origin.host!) }
    store.api = server.api()
    store.bootstrap = try minimalBootstrap(bots: [fixtureBot("ranch", model: "test")], capabilities: ["chat": Capability(supported: true)])
    store.conversation = Conversation(botId: "ranch", messages: [], earlier: 0, activity: Activity(state: .idle), files: [])
    let request = try XCTUnwrap(RoutineRunsRequest(scope: store.scope, botId: "ranch", conversation: store.conversation))

    let feed = RoutineRunsFeed()
    let pauses = HeldPauses()
    feed.sleep = { try await pauses.pause($0) }
    let task = Task { await feed.poll(store, request: request) }
    defer { task.cancel() }

    // Poll 1 populates `runs`.
    try await until { pauses.waiting == 1 }
    XCTAssertEqual(feed.runs.map(\.id), ["r1"])

    // Poll 2 returns identical runs: must not fire observation tracking.
    let changed = OSAllocatedUnfairLock(initialState: 0)
    withObservationTracking { _ = feed.runs } onChange: { changed.withLock { $0 += 1 } }
    pauses.release()
    try await until { server.requests.count == 2 && pauses.waiting == 1 }
    XCTAssertEqual(changed.withLock { $0 }, 0, "Identical routine runs poll must not publish")

    // Poll 3 returns a different run: must fire observation tracking.
    pauses.release()
    try await until { server.requests.count == 3 && pauses.waiting == 1 }
    XCTAssertEqual(changed.withLock { $0 }, 1, "Changed routine runs poll must publish")
    XCTAssertEqual(feed.runs.map(\.id), ["r2"])
    task.cancel()
    pauses.release()
    await task.value
  }

  func testTheOpenChatStopsReadingItsRunsInTheBackground() async throws {
    struct Probe: View {
      var phase: ScenePhase; var store: AppStore; var feed: RoutineRunsFeed
      var body: some View { RoutineRunsPoller(botId: "ranch", feed: feed).environment(store).environment(\.scenePhase, phase) }
    }
    let server = FakeServer { _ in
      .init(body: #"{"runs":[{"id":"r1","routineId":"brief","routineName":"Morning brief","startedAt":"2026-10-02T07:00:00Z","status":"succeeded","previewOnly":false}]}"#)
    }
    let store = AppStore()
    store.widgetSnapshotURL = nil
    defer { FakeExchange.remove(host: server.origin.host!) }
    store.api = server.api()
    store.bootstrap = try minimalBootstrap(
      bots: [fixtureBot("ranch", model: "test")], capabilities: ["chat": Capability(supported: true), "routines": Capability(supported: true)])
    store.conversation = Conversation(botId: "ranch", messages: [], earlier: 0, activity: Activity(state: .idle), files: [])
    let feed = RoutineRunsFeed(), pauses = HeldPauses()
    feed.sleep = { try await pauses.pause($0) }
    let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
    let window = UIWindow(windowScene: scene), host = UIHostingController(rootView: Probe(phase: .active, store: store, feed: feed))
    window.rootViewController = host; window.isHidden = false
    defer { window.isHidden = true }
    func reads() -> Int { server.requests.filter { $0.url?.path.hasSuffix("/routine-runs") == true }.count }
    try await until { reads() == 1 && pauses.waiting == 1 }

    host.rootView = Probe(phase: .inactive, store: store, feed: feed)
    // Absence check: Control Center or the app switcher leaves the poll as it was.
    try await Task.sleep(for: .milliseconds(200))
    XCTAssertEqual(pauses.waiting, 1)
    XCTAssertEqual(reads(), 1)

    host.rootView = Probe(phase: .background, store: store, feed: feed)
    try await until { pauses.waiting == 0 }
    XCTAssertEqual(reads(), 1, "In the background it reads nothing")
    XCTAssertEqual(feed.runs.map(\.id), ["r1"], "The chat keeps the runs it shows")

    host.rootView = Probe(phase: .inactive, store: store, feed: feed)
    // Absence check: on the way back it waits until the app is active.
    try await Task.sleep(for: .milliseconds(200))
    XCTAssertEqual(reads(), 1, "Still inactive, it reads nothing")

    host.rootView = Probe(phase: .active, store: store, feed: feed)
    try await until { reads() == 2 && pauses.waiting == 1 }
  }
}

@MainActor final class RoutineRunsParityTests: XCTestCase {
  private struct Vectors: Decodable {
    struct OutcomeCase: Decodable {
      var name: String
      var status: String
      var deliveryFailed: Bool
      var failedRooms: [FailedRoom]
      var expectedStatus: String
      var expectedLabel: String
      var expectedFailedRoomsText: String?
    }
    struct DeliveredNameCase: Decodable {
      var name: String
      var text: String
      var expected: String?
    }
    struct WindowRun: Decodable {
      var id: String
      var routineId: String
      var routineName: String
      var startedAt: String?
      var status: String
    }
    struct WindowCase: Decodable {
      var name: String
      var oldest: String?
      var complete: Bool
      var hidden: [String]
      var expectedIds: [String]
    }
    struct WindowGroup: Decodable {
      var runs: [WindowRun]
      var cases: [WindowCase]
    }
    struct DeliveredRunInput: Decodable {
      var id: String
      var routineId: String
      var routineName: String
      var startedAt: String
      var finishedAt: String?
      var status: String
      var failedRooms: [FailedRoom]
    }
    struct DeliveredMessageInput: Decodable {
      var id: String
      var text: String
      var createdAt: String?
      var origin: MessageOrigin?
    }
    struct DeliveredCase: Decodable {
      var name: String
      var runs: [DeliveredRunInput]
      var messages: [DeliveredMessageInput]
      var expectedDeliveredIds: [String]
    }
    var outcomes: [OutcomeCase]
    var deliveredNames: [DeliveredNameCase]
    var window: WindowGroup
    var delivered: [DeliveredCase]
  }

  private func loadVectors() throws -> Vectors {
    let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("Vectors/routine-runs.json")
    return try JSONDecoder().decode(Vectors.self, from: Data(contentsOf: url))
  }

  func testOutcomesMatchSharedVectors() throws {
    let vectors = try loadVectors()
    for item in vectors.outcomes {
      let status = RoutineRunStatus(rawValue: item.status) ?? .unknown
      XCTAssertEqual(status.rawValue, item.expectedStatus, item.name)
      let entry = RoutineRun(
        id: "id",
        routineId: "brief",
        routineName: "Morning brief",
        status: status,
        deliveryFailed: item.deliveryFailed,
        failedRooms: item.failedRooms
      )
      XCTAssertEqual(RoutineRunRules.label(entry), item.expectedLabel, item.name)
      XCTAssertEqual(RoutineRunRules.failedRoomsText(entry.failedRooms), item.expectedFailedRoomsText, item.name)
    }
  }

  func testDeliveredNamesMatchSharedVectors() throws {
    let vectors = try loadVectors()
    for item in vectors.deliveredNames {
      XCTAssertEqual(RoutineRunRules.deliveredName(item.text), item.expected, item.name)
    }
  }

  func testWindowMatchesSharedVectors() throws {
    let vectors = try loadVectors()
    let runs = vectors.window.runs.map { item in
      RoutineRun(
        id: item.id,
        routineId: item.routineId,
        routineName: item.routineName,
        startedAt: item.startedAt,
        status: RoutineRunStatus(rawValue: item.status) ?? .unknown
      )
    }
    for item in vectors.window.cases {
      let actual = RoutineRunRules.inWindow(
        runs,
        oldest: item.oldest,
        complete: item.complete,
        hidden: Set(item.hidden)
      ).map(\.id)
      XCTAssertEqual(actual, item.expectedIds, item.name)
    }
  }

  func testDeliveredRunsMatchSharedVectors() throws {
    let vectors = try loadVectors()
    for item in vectors.delivered {
      let runs = item.runs.map { entry in
        RoutineRun(
          id: entry.id,
          routineId: entry.routineId,
          routineName: entry.routineName,
          startedAt: entry.startedAt,
          finishedAt: entry.finishedAt,
          status: RoutineRunStatus(rawValue: entry.status) ?? .unknown,
          failedRooms: entry.failedRooms
        )
      }
      let messages = item.messages.map { msg in
        Message(id: msg.id, role: "assistant", text: msg.text, createdAt: msg.createdAt, origin: msg.origin)
      }
      let claimedKeys = RoutineRunRules.delivered(runs, messages: messages)
      let actualIds = runs.filter { claimedKeys.contains($0.key) }.map(\.id).sorted()
      XCTAssertEqual(actualIds, item.expectedDeliveredIds.sorted(), item.name)
    }
  }
}
