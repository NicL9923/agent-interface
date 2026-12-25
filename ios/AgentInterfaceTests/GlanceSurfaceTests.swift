import os
import XCTest

@testable import AgentInterface

/// What the widgets, the Watch, Siri and Shortcuts say and do without the app on screen: never "All caught
/// up" over a failure or an unchecked assistant, no Decline for a request they cannot name, routines that
/// survive signing in again, and nothing sent without a yes.
@MainActor final class GlanceSurfaceTests: XCTestCase {
  private let now = Date(timeIntervalSince1970: 1_800_000_000)

  private func assistant(_ name: String, _ activity: String, unchecked: Bool? = nil) -> WidgetSnapshot.Assistant {
    .init(id: name, name: name, activity: activity, lastMessage: nil, lastMessageAt: nil, color: nil, pinned: false,
      unchecked: unchecked)
  }
  private func snapshot(_ assistants: [WidgetSnapshot.Assistant]) -> WidgetSnapshot {
    WidgetSnapshot(scope: "a", generatedAt: now, assistants: assistants)
  }
  private func temporaryFile(_ name: String) -> URL {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent("glance-\(UUID().uuidString)", isDirectory: true)
    addTeardownBlock { try? FileManager.default.removeItem(at: folder) }
    return folder.appendingPathComponent(name)
  }

  // MARK: Never "All caught up" over a problem

  func testAFailedInterruptedOrUncheckedAssistantIsNeverAllCaughtUp() {
    for (activity, unchecked, summary, spoken) in [
      ("failed", false, "1 had a problem", "Bills had a problem."),
      ("interrupted", false, "1 interrupted", "Bills was interrupted."),
      ("disconnected", false, "1 not checked", "Couldn’t check Bills."),
      ("napping", false, "1 not checked", "Couldn’t check Bills."),
      ("idle", true, "1 not checked", "Couldn’t check Bills."),
      ("working", true, "1 not checked", "Couldn’t check Bills."),
    ] {
      let value = snapshot([assistant("Barn", "idle"), assistant("Bills", activity, unchecked: unchecked ? true : nil)])
      XCTAssertEqual(value.summary, summary, activity)
      XCTAssertEqual(value.shortSummary, summary, activity)
      XCTAssertEqual(value.spokenSummary(at: now), spoken, activity)
      XCTAssertFalse(value.glance(at: now).allClear, activity)
      XCTAssertEqual(value.glance(at: now).count, 1, activity)
      XCTAssertEqual(value.ordered.first?.name, "Bills", activity)
    }
  }

  func testProblemsComeAfterNeedingYouAndBeforeWork() {
    var pinned = assistant("Pinned", "idle")
    pinned.pinned = true
    let value = snapshot([pinned, assistant("Shop", "working"), assistant("Hay", "interrupted"),
      assistant("Bills", "failed"), assistant("Kitchen", "waiting")])
    XCTAssertEqual(value.ordered.map(\.name), ["Kitchen", "Bills", "Hay", "Shop", "Pinned"])
    XCTAssertEqual(value.summary, "1 needs you · 1 had a problem · 1 interrupted · 1 working")
    XCTAssertEqual(value.shortSummary, "1 needs you")
    XCTAssertEqual(value.spokenSummary(at: now),
      "Kitchen needs your approval. Bills had a problem. Hay was interrupted. Shop is working.")
  }

  func testAnOldOrUnreachableSnapshotClaimsNothingAboutNow() {
    let quiet = snapshot([assistant("Barn", "idle")])
    XCTAssertEqual(quiet.glance(at: now).allClear, true)
    let later = now.addingTimeInterval(WidgetSnapshot.freshness)
    let glance = quiet.glance(at: later)
    XCTAssertNil(glance.count)
    XCTAssertFalse(glance.allClear, "A clock, never OK")
    XCTAssertEqual(glance.label, "Open WildBots to refresh")
    for spoken in [quiet.spokenSummary(at: later), quiet.spokenSummary(at: now.addingTimeInterval(120), unreachable: true)] {
      XCTAssertFalse(spoken.contains("All caught up"), spoken)
      XCTAssertTrue(spoken.contains("Nobody needed you and nothing was running then."), spoken)
    }
    XCTAssertTrue(quiet.spokenSummary(at: now.addingTimeInterval(120), unreachable: true)
      .hasPrefix("WildBots couldn’t be reached just now."))
  }

  func testAnUnconfirmedRosterMarksTheStoredSnapshotAtItsRealAge() throws {
    let url = temporaryFile("snapshot.json")
    WidgetSnapshotStore.write(snapshot([assistant("kitchen", "idle"), assistant("garden", "idle")]), to: url)
    func roster(connected: Bool, garden: String) throws -> Bootstrap {
      try JSONDecoder().decode(Bootstrap.self, from: Data("""
        {"user":{"id":"one","name":"One","email":"one@example.test"},"household":[],
         "preferences":{"presentation":"simple","theme":"system","favorites":[],"sections":[],"followBots":[]},
         "bots":[{"id":"kitchen","name":"Kitchen","model":"m","shared":true,"activity":"idle"},
                 {"id":"garden","name":"Garden","model":"m","shared":false,"activity":"\(garden)"}],
         "capabilities":{},"connection":{"connected":\(connected)}}
        """.utf8))
    }
    let one = try XCTUnwrap(WidgetSnapshotStore.markUnchecked(by: roster(connected: true, garden: "disconnected"), at: url))
    XCTAssertEqual(one.assistants.map(\.unchecked), [nil, true])
    XCTAssertEqual(one.generatedAt, now, "Marking is not news, so the age stays")
    let all = try XCTUnwrap(WidgetSnapshotStore.markUnchecked(by: roster(connected: false, garden: "idle"), at: url))
    XCTAssertEqual(all.summary, "2 not checked")
    XCTAssertEqual(WidgetSnapshotStore.read(from: url), all)
    XCTAssertNil(try WidgetSnapshotStore.markUnchecked(by: roster(connected: false, garden: "idle"), at: url),
      "Nothing changed, so nothing reloads")
  }

  // MARK: The Watch declines only what it can name

  func testARequestWithoutATitleCannotBeDeclinedAndAnEarlierWatchSeesNoRequestID() throws {
    let bootstrap = try JSONDecoder().decode(Bootstrap.self, from: Data(#"""
      {"user":{"id":"one","name":"One","email":"one@example.test"},"household":[],
       "preferences":{"presentation":"simple","theme":"system","favorites":[],"sections":[],"followBots":[]},
       "bots":[{"id":"kitchen","name":"Kitchen","model":"m","shared":true,"activity":"waiting"}],
       "capabilities":{},"connection":{"connected":true}}
      """#.utf8))
    let unnamed = WidgetSnapshot(bootstrap: bootstrap, scope: "a", at: now, pendingApprovals: ["kitchen": "cf-1"])
    XCTAssertNil(unnamed.assistants[0].declinable)
    let named = WidgetSnapshot(bootstrap: bootstrap, scope: "a", at: now, pendingApprovals: ["kitchen": "cf-1"],
      approvalTitles: ["cf-1": "Email the feed store"])
    XCTAssertEqual(named.assistants[0].declinable, .init(approvalId: "cf-1", title: "Email the feed store"))
    XCTAssertEqual(named.assistants[0].shared, true)

    let data = try JSONEncoder().encode(named)
    let rows = try XCTUnwrap((JSONSerialization.jsonObject(with: data) as? [String: Any])?["assistants"] as? [[String: Any]])
    XCTAssertNil(rows[0]["approvalId"], "A Watch app from before titles reads this key and would offer a blind Decline")
    XCTAssertEqual(rows[0]["pendingApprovalId"] as? String, "cf-1")
    XCTAssertEqual(try JSONDecoder().decode(WidgetSnapshot.self, from: data), named)

    // An earlier iPhone app sends the ID alone: the newer Watch shows Review and no Decline.
    let earlier = try JSONDecoder().decode(WidgetSnapshot.self, from: Data(
      #"{"scope":"a","generatedAt":0,"assistants":[{"id":"k","name":"Kitchen","activity":"waiting","pinned":true,"approvalId":"cf-0"}]}"#.utf8))
    XCTAssertEqual(earlier.assistants[0].approvalId, "cf-0")
    XCTAssertNil(earlier.assistants[0].declinable)
  }

  func testTheTitleTravelsWithTheApprovalFromTheServerAndSurvivesAFailedRead() async throws {
    let bootstrap = try JSONDecoder().decode(Bootstrap.self, from: Data(#"""
      {"user":{"id":"one","name":"One","email":"one@example.test"},"household":[],
       "preferences":{"presentation":"simple","theme":"system","favorites":[],"sections":[],"followBots":[]},
       "bots":[{"id":"kitchen","name":"Kitchen","model":"m","shared":true,"activity":"waiting"}],
       "capabilities":{},"connection":{"connected":true}}
      """#.utf8))
    let server = FakeServer { _ in
      .init(body: #"{"confirmations":[{"id":"cf-1","botId":"kitchen","title":"Email the feed store","summary":"s","status":"pending"}]}"#)
    }
    defer { FakeExchange.remove(host: server.origin.host!) }
    let api = server.api()
    let first = await BackgroundRefresh.fetchLiveMetadata(for: bootstrap, using: api, prior: nil, scope: "a")
    XCTAssertEqual(first.metadata.approvalTitles["cf-1"], "Email the feed store")
    let prior = WidgetSnapshot(bootstrap: bootstrap, scope: "a", at: now,
      pendingApprovals: first.metadata.pendingApprovals, approvalTitles: first.metadata.approvalTitles)
    server.failing = URLError(.timedOut)
    let second = await BackgroundRefresh.fetchLiveMetadata(for: bootstrap, using: api, prior: prior, scope: "a")
    XCTAssertEqual(second.metadata.pendingApprovals["kitchen"], "cf-1")
    XCTAssertEqual(second.metadata.approvalTitles["cf-1"], "Email the feed store")
  }

  // MARK: Routines after signing in again

  private func routinesServer() throws -> FakeServer {
    var routine = Routine.empty(botId: "kitchen")
    routine.id = "r-morning"
    routine.name = "Morning brief"
    let body = String(decoding: try JSONEncoder().encode([routine]), as: UTF8.self)
    return FakeServer { _ in .init(body: body) }
  }

  func testTheSavedRoutineListIsReadAgainWhenItIsMissingOrOld() async throws {
    let location = temporaryFile("routines.json"), previous = RoutineEntityQuery.snapshotURL
    RoutineEntityQuery.snapshotURL = location
    let server = try routinesServer()
    let store = AppStore()
    defer {
      RoutineEntityQuery.snapshotURL = previous
      store.suspend()
      FakeExchange.remove(host: server.origin.host!)
    }
    store.widgetSnapshotURL = nil
    store.api = server.api()
    store.bootstrap = try JSONDecoder().decode(Bootstrap.self, from: Data(#"""
      {"user":{"id":"routines-\#(UUID().uuidString)","name":"One","email":"one@example.test"},"household":[],
       "preferences":{"presentation":"simple","theme":"system","favorites":[],"sections":[],"followBots":[]},
       "bots":[{"id":"kitchen","name":"Kitchen","model":"m","shared":true,"activity":"idle"}],
       "capabilities":{"routines":{"supported":true}},"connection":{"connected":true}}
      """#.utf8))
    func reads() -> Int { server.requests.filter { $0.url?.path == "/api/routines" }.count }
    await store.refreshSavedRoutines()
    XCTAssertEqual(reads(), 1, "Nothing saved, as after signing in again")
    XCTAssertEqual(RoutineSnapshotStore.read(from: location)?.routines.map(\.name), ["Morning brief"])
    await store.refreshSavedRoutines()
    XCTAssertEqual(reads(), 1, "Fresh enough")
    await store.refreshSavedRoutines(now: Date().addingTimeInterval(AppStore.routineListAge + 1))
    XCTAssertEqual(reads(), 2, "Old")
  }

  func testShortcutsReadTheRoutinesThemselvesWhenNoneAreSavedAndKeepNothingAfterASignOut() async throws {
    let location = temporaryFile("routines.json"), previous = RoutineEntityQuery.snapshotURL
    let session = RoutineCatalog.session
    RoutineEntityQuery.snapshotURL = location
    let server = try routinesServer()
    defer {
      RoutineEntityQuery.snapshotURL = previous
      RoutineCatalog.session = session
      FakeExchange.remove(host: server.origin.host!)
    }
    let client = server.api()
    var asks = 0
    // Signed out while the read is out: nothing is offered or saved.
    RoutineCatalog.session = { asks += 1; return asks == 1 ? ("scope-1", client) : nil }
    var found = try await RoutineEntityQuery().suggestedEntities()
    XCTAssertEqual(found, [])
    XCTAssertNil(RoutineSnapshotStore.read(from: location))

    RoutineCatalog.session = { ("scope-1", client) }
    found = try await RoutineEntityQuery().suggestedEntities()
    XCTAssertEqual(found.map(\.id), ["scope-1|r-morning"])
    XCTAssertEqual(RoutineSnapshotStore.read(from: location)?.scope, "scope-1")

    do {
      _ = try await TryOnceIntent.execute(scopedRoutineId: "scope-1|r-morning", routineName: "Morning brief",
        snapshot: nil, signedInScope: "scope-1", client: client)
      XCTFail("Expected routinesNotLoaded")
    } catch let error as AssistantIntentError {
      XCTAssertEqual(String(describing: error), "routinesNotLoaded", "Signed in, so not told to sign in")
    }
  }

  // MARK: "Tell <assistant>" sends only after a yes

  private struct Declined: Error {}

  func testTellReadsTheMessageBackAndSendsOnlyAfterAYesFromTheSameAccount() async throws {
    let server = FakeServer { _ in .init(body: #"{"requestId":"r1","status":"accepted","turn":"started"}"#) }
    defer { FakeExchange.remove(host: server.origin.host!) }
    let client = server.api()
    var ranch = assistant("ranch", "idle")
    ranch.shared = true
    let value = WidgetSnapshot(scope: "scope-1", generatedAt: now, assistants: [ranch, assistant("mine", "idle")])
    var account = "scope-1"
    var asked: [String] = []
    func tell(_ botId: String, _ message: String, answer: () throws -> Void) async throws -> String {
      try await TellAssistantIntent.execute(
        scopedAssistantId: "scope-1|\(botId)", assistantName: botId, message: message,
        snapshot: { value }, session: { (account, client) },
        confirm: { asked.append($0); try answer() })
    }
    do {
      _ = try await tell("ranch", " Buy feed ") { throw Declined() }
      XCTFail("A no sends nothing")
    } catch is Declined {}
    XCTAssertEqual(asked, ["Send “Buy feed” to ranch? Your household can see this chat."])
    XCTAssertNil(server.lastRequest)

    do {
      _ = try await tell("ranch", "Buy feed") { account = "scope-2" }
      XCTFail("Signed into another account while Siri waited")
    } catch let error as AssistantIntentError {
      XCTAssertEqual(String(describing: error), "signedOut")
    }
    XCTAssertNil(server.lastRequest)

    account = "scope-1"
    let dialog = try await tell("mine", "Buy feed") {}
    XCTAssertEqual(dialog, "Sent to mine.")
    XCTAssertEqual(asked.last, "Send “Buy feed” to mine?")
    XCTAssertEqual(server.requests.map { $0.url?.path }, ["/api/bots/mine/messages"])

    for (message, expected) in [("  ", "empty"), (String(repeating: "a", count: 4_001), "sendTooLong")] {
      do {
        _ = try await tell("mine", message) {}
        XCTFail("Expected \(expected)")
      } catch let error as AssistantIntentError {
        XCTAssertEqual(String(describing: error), expected)
      }
    }
    XCTAssertEqual(server.requests.count, 1)
  }

  private final class SubmissionTestHost: FakeHost, @unchecked Sendable {
    let origin = URL(string: "https://submit-intent-\(UUID().uuidString.lowercased()).example.test")!
    private let lock = NSLock()
    private let onRequest: @Sendable (FakeExchange) -> Void
    private var postCount = 0
    private var getCount = 0

    init(onRequest: @escaping @Sendable (FakeExchange) -> Void) {
      self.onRequest = onRequest
    }

    var posts: Int { lock.withLock { postCount } }
    var gets: Int { lock.withLock { getCount } }

    func receive(_ exchange: FakeExchange) {
      lock.withLock {
        if exchange.request.httpMethod == "POST" { postCount += 1 }
        if exchange.request.httpMethod == "GET" { getCount += 1 }
      }
      onRequest(exchange)
    }
  }

  func testSendIntentChecksSubmissionAfterDroppedResponseOrUncertainReceipt() async throws {
    let previousDelays = SendAssistantMessageIntent.confirmationDelays
    SendAssistantMessageIntent.confirmationDelays = [.zero, .zero, .zero]
    defer { SendAssistantMessageIntent.confirmationDelays = previousDelays }

    // 1. Response dropped on POST, then GET /submissions/<id> finds it admitted.
    let host1 = SubmissionTestHost { exchange in
      if exchange.request.httpMethod == "POST" {
        exchange.fail(URLError(.networkConnectionLost))
        return
      }
      if exchange.request.httpMethod == "GET",
        let id = exchange.request.url?.lastPathComponent,
        exchange.request.url?.path.hasPrefix("/api/submissions/") == true
      {
        exchange.respond(status: 200, data: Data(#"{"requestId":"\#(id)","status":"accepted","turn":"started"}"#.utf8))
        return
      }
      exchange.respond(status: 500, data: Data(#"{"error":"unexpected"}"#.utf8))
    }
    defer { FakeExchange.remove(host: host1.origin.host!) }
    let reply1 = try await SendAssistantMessageIntent.send("Buy feed", to: "mine", named: "Mine", using: FakeExchange.client(for: host1))
    XCTAssertEqual(reply1, "Sent to Mine.")
    XCTAssertEqual(host1.posts, 1)
    XCTAssertEqual(host1.gets, 1)

    // 2. Response dropped on POST, then GET /submissions/<id> returns 404 -> unconfirmed error, never reposts.
    let host2 = SubmissionTestHost { exchange in
      if exchange.request.httpMethod == "POST" {
        exchange.fail(URLError(.networkConnectionLost))
        return
      }
      exchange.respond(status: 404, data: Data(#"{"error":"Not found"}"#.utf8))
    }
    defer { FakeExchange.remove(host: host2.origin.host!) }
    do {
      _ = try await SendAssistantMessageIntent.send("Buy feed", to: "mine", named: "Mine", using: FakeExchange.client(for: host2))
      XCTFail("Expected unconfirmed error")
    } catch let error as AssistantIntentError {
      XCTAssertEqual(
        String(localized: error.localizedStringResource),
        "WildBots could not confirm whether Mine got this. Check the chat before sending again."
      )
    }
    XCTAssertEqual(host2.posts, 1)

    // 3. POST returns an uncertain receipt, then GET /submissions/<id> confirms admission.
    let host3 = SubmissionTestHost { exchange in
      if exchange.request.httpMethod == "POST" {
        exchange.respond(status: 200, data: Data(#"{"requestId":"r-uncertain","status":"uncertain","message":"Pending"}"#.utf8))
        return
      }
      if exchange.request.httpMethod == "GET",
        let id = exchange.request.url?.lastPathComponent,
        exchange.request.url?.path.hasPrefix("/api/submissions/") == true
      {
        exchange.respond(status: 200, data: Data(#"{"requestId":"\#(id)","status":"accepted","turn":"started"}"#.utf8))
        return
      }
      exchange.respond(status: 500, data: Data(#"{"error":"unexpected"}"#.utf8))
    }
    defer { FakeExchange.remove(host: host3.origin.host!) }
    let reply3 = try await SendAssistantMessageIntent.send("Buy feed", to: "mine", named: "Mine", using: FakeExchange.client(for: host3))
    XCTAssertEqual(reply3, "Sent to Mine.")
    XCTAssertEqual(host3.posts, 1)
    XCTAssertEqual(host3.gets, 1)

    // 4. 4xx response on POST stays a plain failure without polling submissions.
    let host4 = SubmissionTestHost { exchange in
      exchange.respond(status: 400, data: Data(#"{"error":"Bad message"}"#.utf8))
    }
    defer { FakeExchange.remove(host: host4.origin.host!) }
    do {
      _ = try await SendAssistantMessageIntent.send("Buy feed", to: "mine", named: "Mine", using: FakeExchange.client(for: host4))
      XCTFail("Expected 4xx failure")
    } catch let error as AssistantIntentError {
      XCTAssertEqual(String(localized: error.localizedStringResource), "Bad message")
    }
    XCTAssertEqual(host4.posts, 1)
    XCTAssertEqual(host4.gets, 0)
  }

  // MARK: Widget refresh and the IDs its buttons act on

  func testWidgetSnapshotDecodesWithAndWithoutApprovalAndRunIdsAndRefreshIntentCallsHandler() async throws {
    let legacyJSON = #"{"scope":"a","generatedAt":0,"assistants":[{"id":"k","name":"Kitchen","activity":"waiting","pinned":true}]}"#
    let legacy = try JSONDecoder().decode(WidgetSnapshot.self, from: Data(legacyJSON.utf8))
    XCTAssertNil(legacy.assistants[0].approvalId)
    XCTAssertNil(legacy.assistants[0].runId)

    let withIds = WidgetSnapshot(scope: "a", generatedAt: Date(), assistants: [
      .init(id: "k", name: "Kitchen", activity: "waiting", lastMessage: nil, lastMessageAt: nil, color: nil, pinned: true, approvalId: "ap-9", runId: "run-7"),
    ])
    let roundTrip = try JSONDecoder().decode(WidgetSnapshot.self, from: JSONEncoder().encode(withIds))
    XCTAssertEqual(roundTrip.assistants[0].approvalId, "ap-9")
    XCTAssertEqual(roundTrip.assistants[0].runId, "run-7")

    let previous = ActivityActions.refreshHandler
    defer { ActivityActions.refreshHandler = previous }
    var refreshed = false
    ActivityActions.refreshHandler = { refreshed = true }
    _ = try await RefreshWidgetsIntent().perform()
    XCTAssertTrue(refreshed)
  }

  // MARK: Siri's status answer

  func testSiriSaysWhoNeedsYouThenWhoIsWorkingAndHowOldItIs() {
    let now = Date(timeIntervalSince1970: 1_800_000_000)
    func assistant(_ name: String, _ activity: String) -> WidgetSnapshot.Assistant {
      .init(id: name, name: name, activity: activity, lastMessage: nil, lastMessageAt: nil, color: nil, pinned: false)
    }
    let busy = WidgetSnapshot(scope: "a", generatedAt: now, assistants: [
      assistant("Garden", "working"), assistant("Kitchen", "waiting"), assistant("Pantry", "blocked"), assistant("Shop", "thinking"), assistant("Barn", "idle"),
    ])
    XCTAssertEqual(busy.spokenSummary(at: now),
      "Kitchen needs your approval. Pantry needs your input. Garden and Shop are working.")
    let quiet = WidgetSnapshot(scope: "a", generatedAt: now, assistants: [assistant("Barn", "idle")])
    XCTAssertEqual(quiet.spokenSummary(at: now), "All caught up. Nobody needs you and nothing is running.")
    XCTAssertTrue(quiet.spokenSummary(at: now.addingTimeInterval(45 * 60)).hasPrefix("WildBots last checked"))
  }
}
