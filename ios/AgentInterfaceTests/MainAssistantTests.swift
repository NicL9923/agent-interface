import XCTest
@testable import AgentInterface

/// The main assistant's rules, mirroring src/shared/main-assistant.ts and tests/main-assistant-ui.test.ts.
@MainActor final class MainAssistantTests: XCTestCase {
  private func bot(_ id: String, shared: Bool = false, owner: String? = "mom") throws -> Bot {
    let ownerField = owner.map { #","ownerId":"\#($0)""# } ?? ""
    return try JSONDecoder().decode(Bot.self, from: Data(#"{"id":"\#(id)","name":"\#(id.capitalized)","model":"m","shared":\#(shared),"activity":"idle"\#(ownerField)}"#.utf8))
  }

  func testOnlyTheMembersOwnPersonalAssistantCanBeMainAndOthersSayWhy() throws {
    XCTAssertTrue(MainAssistant.eligible(try bot("sage"), userId: "mom"))
    XCTAssertFalse(MainAssistant.eligible(try bot("diary", owner: "dad"), userId: "mom"))
    XCTAssertEqual(MainAssistant.ineligibleReason(try bot("ranch", shared: true, owner: nil), userId: "mom"),
      "Shared with the household. Check-ins stay private only on your own personal assistant.")
    XCTAssertEqual(MainAssistant.ineligibleReason(try bot("legacy", owner: nil), userId: "mom"), "Visible to the whole household because it has no recorded owner.")
    XCTAssertNil(MainAssistant.ineligibleReason(try bot("sage"), userId: "mom"))
  }

  func testHomePutsTheMainAssistantFirstInPinnedAndRestoresPriorPositionOnClear() throws {
    let bots = try [bot("ranch", shared: true, owner: nil), bot("sage"), bot("notes")]
    var preferences = try JSONDecoder().decode(Preferences.self, from: Data(#"{"presentation":"simple","theme":"system","favorites":["ranch","sage"],"sections":[{"id":"daily","name":"Daily","botIds":["sage","notes"]}],"followBots":[],"mainBotId":"sage"}"#.utf8))
    XCTAssertEqual(preferences.mainAssistant(bots)?.id, "sage")
    // Main leads pinned even when later in favorites, and is excluded from groups/sections.
    XCTAssertEqual(preferences.pinnedAssistants(bots).map(\.id), ["sage", "ranch"])
    XCTAssertEqual(preferences.assistantGroups(bots).flatMap(\.bots).map(\.id), ["notes"])
    // Main alone (0 other favorites) still renders in pinned; unpinned ranch moves to remaining.
    preferences.favorites = []
    XCTAssertEqual(preferences.pinnedAssistants(bots).map(\.id), ["sage"])
    XCTAssertEqual(preferences.assistantGroups(bots).flatMap(\.bots).map(\.id), ["notes", "ranch"])
    // Clearing main restores its saved section automatically.
    preferences.mainBotId = nil
    XCTAssertTrue(preferences.pinnedAssistants(bots).isEmpty)
    XCTAssertEqual(preferences.assistantGroups(bots).first?.bots.map(\.id), ["sage", "notes"])
    // Clearing main when it was in favorites restores its prior favorite position.
    preferences.favorites = ["ranch", "sage"]
    XCTAssertEqual(preferences.pinnedAssistants(bots).map(\.id), ["ranch", "sage"])
    // A main assistant this person can no longer see is not shown.
    preferences.mainBotId = "gone"
    XCTAssertNil(preferences.mainAssistant(bots))
    XCTAssertEqual(preferences.pinnedAssistants(bots).map(\.id), ["ranch", "sage"])
  }

  func testWidgetSnapshotTreatsMainAsPinnedFirstWhilePreservingAttentionAndWorkingPriority() throws {
    let boot = try JSONDecoder().decode(Bootstrap.self, from: Data(#"""
      {"user":{"id":"mom","name":"Mom","email":"m@example.test"},"household":[],
       "preferences":{"presentation":"simple","theme":"system","favorites":["ranch"],"sections":[],"followBots":[],"mainBotId":"sage"},
       "bots":[
         {"id":"ranch","name":"Ranch","model":"m","shared":true,"activity":"idle","lastMessage":{"text":"Newer","at":"2026-12-01T12:05:00Z"}},
         {"id":"sage","name":"Sage","model":"m","shared":false,"ownerId":"mom","activity":"idle","lastMessage":{"text":"Older","at":"2026-12-01T12:00:00Z"}},
         {"id":"worker","name":"Worker","model":"m","shared":true,"activity":"working"},
         {"id":"alert","name":"Alert","model":"m","shared":true,"activity":"waiting"},
         {"id":"other","name":"Other","model":"m","shared":true,"activity":"idle","lastMessage":{"text":"Latest","at":"2026-12-01T12:10:00Z"}}
       ],
       "capabilities":{},"connection":{"connected":true}}
      """#.utf8))
    let snapshot = WidgetSnapshot(bootstrap: boot, scope: "mom", at: Date(timeIntervalSince1970: 1_800_000_000))
    let sage = try XCTUnwrap(snapshot.assistants.first { $0.id == "sage" })
    XCTAssertTrue(sage.pinned)
    XCTAssertEqual(sage.pinnedRank, 0)
    // Attention -> working -> pinned (main first even if older, then favorite order) -> recent.
    XCTAssertEqual(snapshot.ordered.map(\.id), ["alert", "worker", "sage", "ranch", "other"])
  }

  func testOlderServersPreferencesDecodeWithoutAMainAssistant() throws {
    let preferences = try JSONDecoder().decode(Preferences.self, from: Data(#"{"presentation":"simple","theme":"system","favorites":[],"sections":[],"followBots":[]}"#.utf8))
    XCTAssertNil(preferences.mainBotId)
    XCTAssertNil(preferences.checkIns)
    XCTAssertNil(preferences.morningBrief)
    let current = try JSONDecoder().decode(Preferences.self, from: Data(#"{"presentation":"simple","theme":"system","favorites":[],"sections":[],"followBots":[],"checkIns":{"enabled":true,"everyHours":3,"timezone":"America/Chicago"},"morningBrief":{"enabled":true,"timeOfDay":"07:30","timezone":"America/Chicago"}}"#.utf8))
    XCTAssertEqual(current.checkIns, CheckInSettings(enabled: true, everyHours: 3, timezone: "America/Chicago"))
    XCTAssertEqual(current.morningBrief, MorningBriefSettings(enabled: true, timeOfDay: "07:30", timezone: "America/Chicago"))
  }

  func testManagedRoutinesRecognizeBothCheckInAndMorningBrief() throws {
    let morning = try JSONDecoder().decode(Routine.self, from: Data(#"{"id":"r1","botId":"sage","name":"Morning brief","prompt":"Brief","schedule":"30 7 * * *","enabled":true,"managed":"morning-brief"}"#.utf8))
    let checkIn = try JSONDecoder().decode(Routine.self, from: Data(#"{"id":"r2","botId":"sage","name":"Check-ins","prompt":"Check","schedule":"every 2h","enabled":true,"managed":"check-in"}"#.utf8))
    let regular = try JSONDecoder().decode(Routine.self, from: Data(#"{"id":"r3","botId":"sage","name":"Watering","prompt":"Water","schedule":"0 8 * * *","enabled":true}"#.utf8))
    XCTAssertTrue(morning.isManaged)
    XCTAssertTrue(morning.isMorningBrief)
    XCTAssertFalse(morning.isCheckIn)
    XCTAssertTrue(checkIn.isManaged)
    XCTAssertTrue(checkIn.isCheckIn)
    XCTAssertFalse(regular.isManaged)
    XCTAssertEqual(MainAssistant.clockTime(from: MainAssistant.dateForClockTime("08:15")), "08:15")
    XCTAssertTrue(Harness.supportsCliLogin("antigravity"))
    XCTAssertTrue(Harness.supportsCliLogin("grok"))
    XCTAssertTrue(Harness.supportsCliLogin("codex"))
    XCTAssertTrue(Harness.supportsCliLogin("claude-code"))
    XCTAssertFalse(Harness.supportsCliLogin("pi"))
    XCTAssertEqual(Harness.maxAccountLabel, 120)
  }

  func testClearingTheMainAssistantSendsAnExplicitNull() throws {
    XCTAssertEqual(String(decoding: try JSONEncoder().encode(MainChoice(botId: nil)), as: UTF8.self), #"{"botId":null}"#)
    XCTAssertEqual(String(decoding: try JSONEncoder().encode(MainChoice(botId: "sage")), as: UTF8.self), #"{"botId":"sage"}"#)
  }

  func testReadsIntervalSchedulesAndLabelsFrequencies() {
    XCTAssertEqual(MainAssistant.scheduleMinutes("every 120m"), 120)
    XCTAssertEqual(MainAssistant.scheduleMinutes("every 2h"), 120)
    XCTAssertNil(MainAssistant.scheduleMinutes("0 7 * * *"))
    XCTAssertEqual(MainAssistant.hours.map(MainAssistant.frequencyLabel), ["Every hour", "Every 2 hours", "Every 3 hours", "Every 4 hours"])
  }

  func testAHandoffOpensOnlyAnAssistantOnThisPersonsHome() throws {
    let bots = try [bot("sage"), bot("ranch", shared: true, owner: nil)]
    XCTAssertEqual(MainAssistant.exchangePartner(target: "@Ranch", incomingName: nil, bots: bots, currentBotId: "sage")?.id, "ranch")
    XCTAssertEqual(MainAssistant.exchangePartner(target: nil, incomingName: "Ranch", bots: bots, currentBotId: "sage")?.id, "ranch")
    for target in ["dad-diary", "ranch, sage", "sage", ""] {
      XCTAssertNil(MainAssistant.exchangePartner(target: target, incomingName: nil, bots: bots, currentBotId: "sage"), target)
    }
  }

  /// A failed preference save reaches the person with its reason and leaves the screen as it was.
  func testAFailedPreferenceSaveKeepsTheReasonAndChangesNothing() async throws {
    let server = FakeServer()
    let store = AppStore(); store.api = server.api()
    defer {
      if let scope = store.scope {
        for key in UserDefaults.standard.dictionaryRepresentation().keys where key.hasPrefix("native.\(scope).") { UserDefaults.standard.removeObject(forKey: key) }
      }
    }
    let base = #""presentation":"simple","theme":"system","favorites":[],"sections":[],"followBots":[]"#
    store.bootstrap = try JSONDecoder().decode(Bootstrap.self, from: Data(#"""
      {"user":{"id":"main-\#(UUID().uuidString)","name":"Mom","email":"m@example.test"},"household":[],
       "preferences":{\#(base),"mainBotId":"sage","checkIns":{"enabled":true,"everyHours":2,"timezone":"America/Chicago"}},
       "bots":[{"id":"sage","name":"Sage","model":"m","shared":false,"ownerId":"mom","activity":"idle"}],
       "capabilities":{"chat":{"supported":true}},"connection":{"connected":true},"csrfToken":null}
      """#.utf8))
    func refused(_ work: () async throws -> Void) async -> String? {
      do { try await work(); return nil } catch { return error.localizedDescription }
    }
    server.reply = .init(status: 502, body: #"{"error":"The operation could not be completed"}"#)
    let checkInsReason = await refused { try await store.setCheckIns(enabled: false) }
    XCTAssertEqual(checkInsReason, "The operation could not be completed")
    XCTAssertEqual(store.bootstrap?.preferences.checkIns?.enabled, true, "A failed save changes nothing on screen")
    server.reply = .init(status: 409, body: #"{"error":"Sage can't be your main assistant yet.","code":"main_routine_busy"}"#)
    let busyReason = await refused { try await store.setMainAssistant("sage") }
    XCTAssertEqual(busyReason, "Sage can't be your main assistant yet.")
    XCTAssertEqual(store.bootstrap?.preferences.mainBotId, "sage")
  }

  private func switching(_ server: FakeServer, bots: String, channels: String = "[]") throws -> AppStore {
    let store = AppStore(); store.api = server.api()
    store.bootstrap = try JSONDecoder().decode(Bootstrap.self, from: Data(##"""
      {"user":{"id":"switch-\##(UUID().uuidString)","name":"Mom","email":"m@example.test"},"household":[],
       "preferences":{"presentation":"simple","theme":"system","favorites":[],"sections":[],"followBots":[],"mainBotId":"sage",
         "checkIns":{"enabled":true,"everyHours":3,"timezone":"America/Denver"},
         "morningBrief":{"enabled":true,"timeOfDay":"06:45","timezone":"America/Denver"}},
       "channels":\##(channels),"bots":[\##(bots)],"capabilities":{},"connection":{"connected":true},"csrfToken":null}
      """##.utf8))
    return store
  }
  private let household = ##"""
    {"id":"sage","name":"Sage","model":"m","shared":false,"ownerId":"mom","activity":"idle"},
    {"id":"rue","name":"Rue","model":"m","shared":false,"ownerId":"mom","activity":"idle"},
    {"id":"kitchen","name":"#Kitchen","model":"m","shared":false,"ownerId":"mom","activity":"idle","topicChannel":true}
    """##
  private let channel = ##"[{"botId":"kitchen","parentBotId":"sage","ownerId":"mom","topic":"Kitchen","name":"#Kitchen","description":"","createdAt":"2026-12-01T00:00:00Z"}]"##
  nonisolated private static func preferences(_ main: String, _ extra: String = "") -> String {
    #"{"presentation":"simple","theme":"system","favorites":[],"sections":[],"followBots":[],"mainBotId":"\#(main)"\#(extra)}"#
  }

  func testATopicChannelCannotBeChosenAsTheMainAssistant() throws {
    var sage = try bot("sage"); sage.topicChannel = true
    XCTAssertTrue(MainAssistant.eligible(sage, userId: "mom"), "One already chosen keeps working")
    XCTAssertFalse(MainAssistant.candidate(sage, userId: "mom"))
    XCTAssertTrue(MainAssistant.candidate(try bot("rue"), userId: "mom"))
  }

  /// The same consequences the web lists: check-ins, the morning brief and the channels that move.
  func testChangingTheMainAssistantNamesWhatTurnsOffAndNothingElseAsks() throws {
    let store = try switching(FakeServer(), bots: household, channels: channel)
    let effects = try XCTUnwrap(store.mainChangeEffects("rue"))
    XCTAssertEqual(effects.title, "Make Rue your main assistant?")
    XCTAssertEqual(effects.confirmLabel, "Switch")
    XCTAssertEqual(effects.channels, ["#Kitchen"])
    XCTAssertEqual(effects.checkIns?.everyHours, 3)
    XCTAssertEqual(effects.morningBrief?.timeOfDay, "06:45")
    let cleared = try XCTUnwrap(store.mainChangeEffects(nil))
    XCTAssertEqual(cleared.title, "Stop using Sage as your main assistant?")
    XCTAssertEqual(cleared.confirmLabel, "Stop using")
    XCTAssertNil(store.mainChangeEffects("sage"), "Choosing the current one changes nothing")
    store.bootstrap?.preferences.checkIns?.enabled = false
    store.bootstrap?.preferences.morningBrief = nil
    XCTAssertNotNil(store.mainChangeEffects("rue"), "Channels still move")
    store.bootstrap?.channels = []
    XCTAssertNil(store.mainChangeEffects("rue"))
    XCTAssertNil(store.mainChangeEffects(nil))
  }

  /// The server turns both off for a new main assistant, so the kept ones are saved again as they were,
  /// with their own timezone and not this device's.
  func testSwitchingTurnsBackOnOnlyWhatThePersonKept() async throws {
    let server = FakeServer { _ in .init(body: Self.preferences("rue")) }
    let store = try switching(server, bots: household)
    let effects = try XCTUnwrap(store.mainChangeEffects("rue"))
    try await store.setMainAssistant("rue", effects: effects, keep: MainKeep(checkIns: false, morningBrief: true))
    XCTAssertEqual(server.requests.map { $0.url?.path }, ["/api/preferences/main", "/api/preferences/morning-brief"])
    let brief = try server.lastJSON()
    XCTAssertEqual(brief["timeOfDay"] as? String, "06:45")
    XCTAssertEqual(brief["timezone"] as? String, "America/Denver")
    XCTAssertEqual(brief["enabled"] as? Bool, true)
  }

  /// Permission to act alone was given to the previous assistant, so the new one has to be given its own.
  func testSwitchingNeverHandsOverPermissionToActAlone() async throws {
    let server = FakeServer { _ in .init(body: Self.preferences("rue")) }
    let store = try switching(server, bots: household)
    store.bootstrap?.preferences.checkIns?.allowUnattendedActions = true
    store.bootstrap?.preferences.morningBrief?.allowUnattendedActions = true
    let effects = try XCTUnwrap(store.mainChangeEffects("rue"))
    try await store.setMainAssistant("rue", effects: effects, keep: MainKeep(checkIns: true, morningBrief: false))
    XCTAssertNil(try server.lastJSON()["allowUnattendedActions"])
    try await store.setMainAssistant("rue", effects: effects, keep: MainKeep(checkIns: false, morningBrief: true))
    XCTAssertNil(try server.lastJSON()["allowUnattendedActions"])
  }

  func testASwitchWhoseKeptFeaturesFailSaysWhichToTurnOnAgain() async throws {
    let server = FakeServer { request in
      request.url?.path == "/api/preferences/main" ? .init(body: Self.preferences("rue")) : .init(status: 503, body: #"{"error":"Busy"}"#)
    }
    let store = try switching(server, bots: household)
    let effects = try XCTUnwrap(store.mainChangeEffects("rue"))
    do { try await store.setMainAssistant("rue", effects: effects); XCTFail("Expected a failure") } catch {
      XCTAssertEqual(error.localizedDescription,
        "Rue is now your main assistant, but check-ins and the morning brief didn't turn back on. Turn them on from Rue's details.")
    }
    XCTAssertEqual(store.bootstrap?.preferences.mainBotId, "rue")
  }

  func testARefusedTopicChannelReadsTheRosterAgain() async throws {
    let server = FakeServer { request in
      request.url?.path == "/api/preferences/main"
        ? .init(status: 409, body: #"{"error":"Rue is a topic channel, so it can't be your main assistant. Choose an assistant instead.","code":"main_topic_channel"}"#)
        : .init(status: 500, body: "{}")
    }
    let store = try switching(server, bots: household)
    do { try await store.setMainAssistant("rue"); XCTFail("Expected a refusal") } catch {
      XCTAssertTrue(error.localizedDescription.contains("topic channel"), error.localizedDescription)
    }
    XCTAssertTrue(server.requests.contains { $0.url?.path == "/api/bootstrap" })
    XCTAssertEqual(store.bootstrap?.preferences.mainBotId, "sage")
  }

  func testTheSwitcherLeadsWithTheMainAssistantAndAsksItWithTypedWords() throws {
    let bots = try [bot("alpha", shared: true, owner: nil), bot("sage"), bot("ranch", shared: true, owner: nil)]
    XCTAssertEqual(QuickSwitch.entries(query: "", bots: bots, pinned: ["ranch"], main: "sage").prefix(3).map(\.target), [.bot("sage"), .bot("ranch"), .bot("alpha")])
    let asked = QuickSwitch.entries(query: "move dentist", bots: bots, pinned: [], main: "sage")
    XCTAssertEqual(asked.map(\.target), [.ask("sage", "move dentist")])
    XCTAssertEqual(asked.first?.title, "Ask Sage: \u{201C}move dentist\u{201D}")
    XCTAssertFalse(QuickSwitch.entries(query: "move dentist", bots: bots, pinned: []).contains { if case .ask = $0.target { true } else { false } })
  }
}
