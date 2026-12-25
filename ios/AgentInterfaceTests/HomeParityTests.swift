import XCTest
@testable import AgentInterface

@MainActor final class HomeParityTests: XCTestCase {
  private func hit(_ session: String, _ title: String, botId: String = "ranch") throws -> SearchHit {
    let json = #"{"botId":"\#(botId)","botName":"Ranch","sessionId":"\#(session)","title":"\#(title)","snippet":""}"#
    return try JSONDecoder().decode(SearchHit.self, from: Data(json.utf8))
  }
  func testSavedConversationKeepsTheSearchHitTitle() throws {
    let hits = [
      try hit("a", "Other assistant dinner", botId: "other"),
      try hit("a", "Dinner plan", botId: "ranch"),
      try hit("b", String(repeating: "x", count: 200)),
      try hit("other-only", "Wrong assistant", botId: "other"),
    ]
    let saved = [
      SavedItem(id: "s1", botId: "ranch", kind: "session", sessionId: "saved-only", title: "Saved title", createdAt: "2026-10-01T00:00:00Z"),
    ]
    XCTAssertEqual(DiscoveryView.knownConversationTitle(hits: hits, saved: saved, botId: "ranch", sessionId: "a"), "Dinner plan")
    XCTAssertEqual(DiscoveryView.knownConversationTitle(hits: hits, saved: saved, botId: "ranch", sessionId: "b").count, 120)
    XCTAssertEqual(DiscoveryView.knownConversationTitle(hits: hits, saved: saved, botId: "ranch", sessionId: "other-only"), "Saved conversation")
    XCTAssertEqual(DiscoveryView.knownConversationTitle(hits: hits, saved: saved, botId: "ranch", sessionId: "saved-only"), "Saved title")
    XCTAssertEqual(DiscoveryView.knownConversationTitle(hits: hits, saved: saved, botId: "ranch", sessionId: "missing"), "Saved conversation")
  }
  func testRoutineResultLabelsPreserveUnfamiliarStatuses() {
    XCTAssertEqual(DiscoveryView.routineResultLabel("delivery_failed"), "Delivery failed")
    XCTAssertEqual(DiscoveryView.routineResultLabel("success"), "Succeeded")
    XCTAssertEqual(DiscoveryView.routineResultLabel("waiting_for_device"), "waiting_for_device")
  }
  func testSearchContinuationPreservesScopeAndWarnings() throws {
    let data = Data(#"{"hits":[],"unavailableBots":[],"nextCursor":"abc-123","routinesUnavailable":true}"#.utf8)
    let response = try JSONDecoder().decode(SearchResponse.self, from: data)
    XCTAssertEqual(response.warning, "Routine results may be incomplete.")
    let second = SearchResponse(hits: [try hit("older", "Gate")], unavailableBots: ["one", "two"])
    let combined = response.appending(second).appending(SearchResponse(hits: [], unavailableBots: ["two"]))
    XCTAssertEqual(combined.warning, "Could not search 2 assistant(s). Routine results may be incomplete.")
    XCTAssertEqual(combined.hits.first?.title, "Gate")
    XCTAssertNil(combined.nextCursor)
    XCTAssertEqual(SearchResponse.path(query: "hay & gate", botId: "ranch", cursor: response.nextCursor),
                   "/search?q=hay%20%26%20gate&botId=ranch&cursor=abc-123")
  }

  func testSearchHitDecodesOptionalUpdateTime() throws {
    let data = Data(#"{"botId":"ranch","botName":"Ranch","sessionId":"history","title":"Gate","snippet":"Plan","updatedAt":"2026-10-28T12:00:00Z"}"#.utf8)
    XCTAssertEqual(try JSONDecoder().decode(SearchHit.self, from: data).updatedAt, "2026-10-28T12:00:00Z")
  }
  func testSearchResultAccessibilityIdentifiersDistinguishMultipleHitsInOneSession() throws {
    let uniqueHistory = try JSONDecoder().decode(SearchHit.self, from: Data(#"{"botId":"ranch","botName":"Ranch","sessionId":"history-1","title":"Dinner","snippet":"s","messageId":"m-h"}"#.utf8))
    let firstNative = try JSONDecoder().decode(SearchHit.self, from: Data(#"{"botId":"sage","botName":"Sage","sessionId":"sage","title":"First","snippet":"s1","messageId":"m-1"}"#.utf8))
    let secondNative = try JSONDecoder().decode(SearchHit.self, from: Data(#"{"botId":"sage","botName":"Sage","sessionId":"sage","title":"Second","snippet":"s2","messageId":"m-2"}"#.utf8))
    let hits = [uniqueHistory, firstNative, secondNative]
    let duplicateSessions = DiscoveryView.duplicateSessionIds(in: hits)
    // Unique session preserves legacy "nativeSearchResult-\(sessionId)" for existing UI tests.
    XCTAssertEqual(DiscoveryView.resultAccessibilityIdentifier(for: uniqueHistory, duplicateSessions: duplicateSessions), "nativeSearchResult-history-1")
    // Multiple hits in the same native bot session get distinct identifiers.
    let id1 = DiscoveryView.resultAccessibilityIdentifier(for: firstNative, duplicateSessions: duplicateSessions)
    let id2 = DiscoveryView.resultAccessibilityIdentifier(for: secondNative, duplicateSessions: duplicateSessions)
    XCTAssertNotEqual(id1, id2)
    XCTAssertTrue(id1.hasPrefix("nativeSearchResult-"))
    XCTAssertTrue(id2.hasPrefix("nativeSearchResult-"))
  }
  func testSavedReplyTitleStripsMarkdownSymbolsLikeTheWeb() {
    XCTAssertEqual(DiscoveryView.replyTitle("## **Gate**"), "Gate")
    XCTAssertEqual(DiscoveryView.replyTitle("a_b"), "a_b")
    XCTAssertEqual(DiscoveryView.replyTitle("`binary_sensor.north_gate`"), "binary_sensor.north_gate")
    XCTAssertEqual(DiscoveryView.replyTitle("   "), "Saved reply")
    XCTAssertEqual(DiscoveryView.replyTitle("```\nls\n```"), "Saved reply")
    XCTAssertEqual(DiscoveryView.replyTitle("\n - **Check** `binary_sensor.north_gate`.\n- Another item"), "Check binary_sensor.north_gate.")
    XCTAssertEqual(DiscoveryView.replyTitle("1. `freezer_door` is ready\nNext steps"), "freezer_door is ready")
    XCTAssertLessThanOrEqual(DiscoveryView.replyTitle(String(repeating: "A useful gate maintenance plan ", count: 8)).count, 80)
  }

  // MARK: Launch and connection states
  @MainActor private func store(connected: Bool = true, push: Bool = true, token: String? = "synthetic", bootstrap: Bool = true, setup: Bool = true) throws -> AppStore {
    let value = AppStore()
    let api = APIClient(baseURL: URL(string: "https://home-parity.example.test")!)
    api.token = token
    value.api = api
    if bootstrap {
      let capabilities = setup ? #"{"botConfiguration":{"supported":true}}"# : #"{"botConfiguration":{"supported":false,"reason":"This server can't set up assistants."}}"#
      let json = #"{"user":{"id":"one","name":"One","email":"one@example.test"},"household":[],"preferences":{"presentation":"simple","theme":"system","favorites":[],"sections":[],"followBots":[]},"bots":[],"capabilities":\#(capabilities),"connection":{"connected":\#(connected)},"csrfToken":null}"#
      value.bootstrap = try JSONDecoder().decode(Bootstrap.self, from: Data(json.utf8))
    }
    return value
  }
  @MainActor func testSavedSignInWaitsForTheHouseholdInsteadOfShowingSignInControls() throws {
    XCTAssertTrue(try store(bootstrap: false).connectingToHousehold)
    XCTAssertFalse(try store(bootstrap: true).connectingToHousehold, "Once the household loads, the app shows it")
    XCTAssertFalse(try store(token: nil, bootstrap: false).connectingToHousehold, "No sign-in means the sign-in screen")
    let expired = try store(bootstrap: false)
    expired.sessionExpired = true
    XCTAssertFalse(expired.connectingToHousehold)
  }
  @MainActor func testConnectionLostCoversTheRuntimeTheAppAndTheDeviceButNotAnExpiredSignIn() throws {
    XCTAssertFalse(try store().connectionLost(offline: false))
    XCTAssertTrue(try store().connectionLost(offline: true), "Offline counts even before a request fails")
    XCTAssertTrue(try store(connected: false).connectionLost(offline: false))
    let unreachable = try store()
    unreachable.appUnavailable = true
    XCTAssertTrue(unreachable.connectionLost(offline: false))
    let expired = try store(connected: false)
    expired.sessionExpired = true
    XCTAssertFalse(expired.connectionLost(offline: false), "An expired sign-in has its own prompt")
  }
  func testHomeStatusDotIsMutedOfflineAndAttentiveWhileReconnecting() {
    XCTAssertEqual(HomeConnectionStatus.of(lost: false, offline: false), .connected)
    XCTAssertEqual(HomeConnectionStatus.of(lost: true, offline: false), .reconnecting)
    XCTAssertEqual(HomeConnectionStatus.of(lost: true, offline: true), .offline)
    XCTAssertNotEqual(HomeConnectionStatus.offline.color, HomeConnectionStatus.reconnecting.color)
  }
  func testWelcomeAndSignInCopyMatchTheWeb() {
    XCTAssertEqual(WelcomeCopy.status(unavailable: false), "Connecting to your household…")
    XCTAssertEqual(WelcomeCopy.status(unavailable: true), "Can't reach the app right now. We'll keep trying.")
    XCTAssertEqual(WelcomeCopy.heading, "Your assistants,\nin one familiar place.")
    XCTAssertEqual(WelcomeCopy.signInHeading, "Your assistants are waiting.")
    XCTAssertEqual(WelcomeCopy.signInDetail, "Sign in to return to your household conversations.")
    XCTAssertEqual(WelcomeCopy.checkingSignIn, "Checking sign-in…")
    XCTAssertEqual(HomeCopy.emptyTitle, "Welcome home")
    XCTAssertEqual(HomeCopy.emptySubtitle, "Your assistants will appear here when the server is connected.")
  }
  // MARK: Home sections and following, from the assistant card
  private func sections(_ pairs: (String, [String])...) -> Preferences {
    var preferences = Preferences()
    preferences.sections = pairs.map { BotSection(id: $0.0, name: $0.0.capitalized, botIds: $0.1) }
    return preferences
  }
  func testMovingAnAssistantKeepsItInOneSection() {
    // A saved list can already hold a bot twice, as the old per-section toggles allowed.
    let start = sections(("house", ["ranch", "kitchen"]), ("garden", ["ranch"]))
    let moved = start.moving(bot: "ranch", toSection: "garden")
    XCTAssertEqual(moved.sections.map(\.botIds), [["kitchen"], ["ranch"]])
    XCTAssertEqual(moved.section(of: "ranch")?.id, "garden")
    XCTAssertEqual(moved.moving(bot: "ranch", toSection: "garden"), moved, "Moving to the current section changes nothing")
    let out = moved.moving(bot: "ranch", toSection: nil)
    XCTAssertNil(out.section(of: "ranch")?.id)
    XCTAssertEqual(out.sections.map(\.botIds), [["kitchen"], []], "Leaving a section keeps the section and the others in it")
    XCTAssertEqual(start.moving(bot: "ranch", toSection: "missing").sections.flatMap(\.botIds), ["kitchen"], "A section deleted elsewhere just takes it out")
  }
  func testANewSectionValidatesLengthDuplicatesAndDiacriticsLikeTheWeb() throws {
    let start = sections(("house", ["kitchen"]))
    let created = try XCTUnwrap(start.moving(bot: "ranch", toNewSection: "  Around   the\tyard  ", id: "yard"))
    XCTAssertEqual(created.sections.last, BotSection(id: "yard", name: "Around the yard", botIds: ["ranch"]))
    XCTAssertNil(start.moving(bot: "ranch", toNewSection: "HOUSE", id: "duplicate"), "Case-insensitive duplicates are rejected")
    XCTAssertNil(start.moving(bot: "ranch", toNewSection: " \n "))
    XCTAssertNil(start.moving(bot: "ranch", toNewSection: String(repeating: "x", count: 101), id: "long"), "Over-limit names are rejected")
    let cafe = try XCTUnwrap(start.moving(bot: "ranch", toNewSection: "Cafe", id: "cafe"))
    XCTAssertNotNil(cafe.moving(bot: "kitchen", toNewSection: "Café", id: "cafe-accent"), "Diacritics stay distinct")
    var full = Preferences()
    full.sections = (0..<Preferences.sectionLimit).map { BotSection(id: "\($0)", name: "Section \($0)", botIds: []) }
    XCTAssertNil(full.moving(bot: "ranch", toNewSection: "One more"), "The server accepts at most 30 sections")
    XCTAssertNil(full.moving(bot: "ranch", toNewSection: "section 3"), "Duplicates are rejected when full too")
  }
  func testFollowingAddsAnAssistantOnce() {
    var preferences = Preferences()
    preferences.followBots = ["kitchen"]
    let on = preferences.settingFollow("ranch", true).settingFollow("ranch", true)
    XCTAssertEqual(on.followBots, ["kitchen", "ranch"])
    XCTAssertEqual(on.settingFollow("ranch", false).followBots, ["kitchen"])
  }
  @MainActor func testCardChangesShowBeforeTheSaveReturns() throws {
    let value = try store()
    value.homeFollow("ranch", true)
    XCTAssertTrue(value.homeMove("ranch", toNewSection: "Around the yard"))
    XCTAssertTrue(value.homeFollows("ranch"))
    XCTAssertEqual(value.homePreferences?.sections.first?.name, "Around the yard")
    XCTAssertNotNil(value.homeSectionId(of: "ranch"))
  }
  @MainActor func testBlockedAssistantSetupAlwaysSaysWhy() throws {
    XCTAssertNil(try store().assistantSetupBlock)
    XCTAssertEqual(try store(connected: false).assistantSetupBlock, "Assistant setup is unavailable while the server is disconnected.")
    XCTAssertEqual(try store(setup: false).assistantSetupBlock, "This server can't set up assistants.")
  }
  @MainActor func testOneMinuteClockUpdatesEveryLabelAtOnce() {
    var current = Date(timeIntervalSince1970: 1_000)
    let clock = MinuteClock(date: { current }, interval: 3600)
    XCTAssertEqual(clock.now, current)
    current = current.addingTimeInterval(60)
    clock.tick()
    XCTAssertEqual(clock.now, current)
  }
  // MARK: Today, discovery and groups
  func testTodayErrorsWarnThatResultsMayBeOld() {
    XCTAssertEqual(TodayCopy.failure("The server is busy."), "The server is busy. Loaded results may be out of date.")
  }
  func testSearchQueryIsCappedAndTrimmedLikeTheWebInput() {
    XCTAssertEqual(DiscoveryView.clip(String(repeating: "a", count: 250)).count, 200)
    XCTAssertEqual(DiscoveryView.clip("short"), "short")
    XCTAssertEqual(DiscoveryView.trimmed("  gate battery \n"), "gate battery")
  }
  func testGroupInputLimitsClipWhatIsTypedRatherThanWhatIsSent() {
    XCTAssertEqual(GroupLimits.clip(String(repeating: "n", count: 130), to: GroupLimits.name).count, 100)
    XCTAssertEqual(GroupLimits.clip(String(repeating: "m", count: 17_000), to: GroupLimits.message).count, 16_000)
    XCTAssertEqual(GroupLimits.clip("fits", to: GroupLimits.message), "fits")
    // The server counts UTF-16 units, so each emoji uses two and is never split.
    XCTAssertEqual(GroupLimits.clip(String(repeating: "🐴", count: 9), to: 5), "🐴🐴")
    XCTAssertFalse(GroupLimits.fits(String(repeating: "🐴", count: 8_001), GroupLimits.message), "A restored long draft cannot send")
  }
  func testGroupAuthorMatchesTheEventActorAsWellAsThePayloadMember() throws {
    let room = try JSONDecoder().decode(GroupRoom.self, from: Data(#"{"room_id":"r","name":"Gate","members":[{"member_id":"m1","profile":"ranch","handle":"ranch","display_name":"Ranch hand"},{"member_id":"m2","profile":"kitchen","handle":"kitchen"}]}"#.utf8))
    func event(_ json: String) throws -> GroupEvent { try JSONDecoder().decode(GroupEvent.self, from: Data(json.utf8)) }
    let byActor = try event(#"{"event_id":"e1","seq":1,"kind":"message.member","created_at":1,"actor":{"kind":"member","id":"m1"},"payload":{"text":"Hi"}}"#)
    let byPayload = try event(#"{"event_id":"e2","seq":2,"kind":"message.member","created_at":2,"payload":{"text":"Hi","member_id":"m2"}}"#)
    let unknown = try event(#"{"event_id":"e3","seq":3,"kind":"message.member","created_at":3,"actor":{"kind":"member","id":"gone"},"payload":{"text":"Hi"}}"#)
    XCTAssertEqual(GroupConversationView.assistantName(byActor, in: room), "Ranch hand")
    XCTAssertEqual(GroupConversationView.assistantName(byPayload, in: room), "kitchen")
    XCTAssertEqual(GroupConversationView.assistantName(unknown, in: room), "gone", "The web shows the actor id when no member matches")
  }

  @MainActor func testGroupCreationKeepsItsRequestUntilTheServerAnswersAndSendsAssistantsInPickOrder() async throws {
    let server = FakeServer()
    let scope = "home-parity-\(UUID().uuidString)"
    defer { GroupCreation.clear(scope: scope) }
    let api = server.api(token: "synthetic")
    let request = GroupCreate(requestId: "request-1", name: "Gate planning", botIds: ["zed", "alpha", "mid"])
    server.reply = .init(status: 503, body: #"{"error":"Synthetic outage"}"#)
    do { _ = try await GroupCreation.submit(request, api: api, scope: scope); XCTFail("The outage must surface") } catch {
      XCTAssertTrue(GroupCreation.failure(error).hasSuffix("Retry the saved request to check this room's creation."))
    }
    XCTAssertEqual(GroupCreation.pending(scope: scope)?.requestId, "request-1", "A request that may have arrived is kept for the retry")
    server.reply = .init(body: #"{"room":{"room_id":"room-1","name":"Gate planning","members":[]}}"#)
    let room = try await GroupCreation.submit(GroupCreation.pending(scope: scope)!, api: api, scope: scope)
    XCTAssertEqual(room.name, "Gate planning")
    XCTAssertNil(GroupCreation.pending(scope: scope), "The server answered, so the saved request is done")
    let bodies = server.bodies.compactMap { try? JSONDecoder().decode(GroupCreate.self, from: $0) }
    XCTAssertEqual(bodies.map(\.requestId), ["request-1", "request-1"], "The retry reuses the request ID so the server cannot make a second room")
    XCTAssertEqual(bodies.last?.botIds, ["zed", "alpha", "mid"])
  }
}
