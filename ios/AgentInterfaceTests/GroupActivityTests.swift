import XCTest
@testable import AgentInterface

/// Group chat live work, room settings and routine posts. The web's tests/groups/group-activity.test.ts checks the same rules.
@MainActor final class GroupActivityTests: XCTestCase {
  private let members = [
    GroupMember(member_id: "ranch", profile: "ranch", handle: "ranch", display_name: "Ranch hand"),
    GroupMember(member_id: "planner", profile: "planner", handle: "planner", display_name: "Planner"),
    GroupMember(member_id: "cook", profile: "cook", handle: "cook", display_name: nil),
  ]
  private func driver(_ activity: [GroupMemberActivity], maxRounds: Int? = 3) -> GroupDriver {
    GroupDriver(working: !activity.isEmpty, blocked: false, pending_actions: [], member_activity: activity, max_rounds: maxRounds)
  }
  private func event(_ json: String) throws -> GroupEvent { try JSONDecoder().decode(GroupEvent.self, from: Data(json.utf8)) }

  func testSimpleSaysWhoIsWorkingAndAdvancedAddsToolAndRound() {
    let status = driver([
      GroupMemberActivity(member_id: "planner", status: "running", round_index: 1, started_at: 1, tool: "web_search"),
      GroupMemberActivity(member_id: "cook", status: "queued", round_index: 1),
    ])
    XCTAssertEqual(GroupActivity.lines(status, members: members, advanced: false), [
      .init(memberId: "planner", sentence: "Planner is working...", round: nil),
      .init(memberId: "cook", sentence: "cook is waiting to start...", round: nil),
    ])
    XCTAssertEqual(GroupActivity.lines(status, members: members, advanced: true), [
      .init(memberId: "planner", sentence: "Planner is using web_search...", round: "Round 2 of 3"),
      .init(memberId: "cook", sentence: "cook is waiting to start...", round: "Round 2 of 3"),
    ])
  }

  func testOneLinePerAssistantFromItsRunningTurn() {
    let status = driver([
      GroupMemberActivity(member_id: "ranch", status: "queued", round_index: 2),
      GroupMemberActivity(member_id: "ranch", status: "running", round_index: 1, tool: "  "),
      GroupMemberActivity(member_id: "planner", status: "stopping", round_index: 0, tool: "terminal"),
      GroupMemberActivity(member_id: "gone", status: "running"),
    ], maxRounds: nil)
    XCTAssertEqual(GroupActivity.lines(status, members: members, advanced: true), [
      .init(memberId: "ranch", sentence: "Ranch hand is working...", round: "Round 2"),
      .init(memberId: "planner", sentence: "Planner is stopping...", round: "Round 1"),
      .init(memberId: "gone", sentence: "gone is working...", round: nil),
    ])
    XCTAssertEqual(GroupActivity.lines(nil, members: members, advanced: true), [])
  }

  func testComposerHintCoversAttentionWorkBeforeAnyTurnAndALead() {
    XCTAssertEqual(GroupActivity.status(GroupDriver(working: false, blocked: true, pending_actions: []), context: nil, members: members), "Discussion needs attention.")
    XCTAssertEqual(GroupActivity.status(GroupDriver(working: true, blocked: false, pending_actions: []), context: nil, members: members), "Assistants are discussing…")
    XCTAssertEqual(GroupActivity.status(driver([GroupMemberActivity(member_id: "ranch", status: "running")]), context: nil, members: members), "Type @ to address one assistant.")
    let lead = GroupContext(purpose: "", notes: "", routing: "lead", lead_member_id: "planner")
    XCTAssertEqual(GroupActivity.status(nil, context: lead, members: members), "Type @ to address one assistant. Otherwise Planner picks who answers.")
  }

  func testLeadHandOffsAreWordedAndAnUnreadablePayloadNeverFailsThePage() throws {
    func assignment(_ payload: String) throws -> String? {
      try GroupActivity.assignment(event(#"{"event_id":"a","seq":2,"kind":"room.assignment","created_at":2,"actor":{"kind":"gateway","id":"g"},"payload":\#(payload)}"#), members: members)
    }
    XCTAssertEqual(try assignment(#"{"lead_member_id":"planner","member_ids":["ranch","cook"]}"#), "Planner gave this to Ranch hand and cook.")
    XCTAssertEqual(try assignment(#"{"lead_member_id":"planner","member_ids":["planner"],"fallback":true}"#), "Planner took this one.")
    XCTAssertEqual(try assignment(#"{"lead_member_id":"planner","member_ids":["planner","ranch"]}"#), "Planner is answering this with Ranch hand.")
    XCTAssertNil(try assignment(#"{"lead_member_id":"planner","member_ids":"ranch"}"#))
    let page = try JSONDecoder().decode(GroupPage.self, from: Data(#"{"events":[{"event_id":"m","seq":1,"kind":"message.user","created_at":1,"payload":{"text":"Who fixes the gate?","thread_id":"t"}},{"event_id":"a","seq":2,"kind":"room.assignment","created_at":2,"payload":{"lead_member_id":7,"member_ids":["ranch"]}},{"event_id":"c","seq":3,"kind":"room.context_set","created_at":3,"payload":{"purpose":"Plan"}},{"event_id":"r","seq":4,"kind":"message.member","created_at":4,"payload":{"text":"On it","thread_id":"t","member_id":"ranch"}}],"cursor":4,"has_more":false}"#.utf8))
    // Messages keep the thread of the message before them; hand-offs sit between; other events stay out.
    let rows = GroupConversationView.transcript(page.events)
    XCTAssertEqual(rows.map(\.id), ["m", "a", "r"])
    XCTAssertEqual(rows.map(\.previousThread), [nil, nil, "t"])
  }

  func testARoutinePostIsNamedByItsRoutineNeverAsAHouseholdMember() throws {
    func post(_ actor: String, sender: String = "") throws -> GroupEvent {
      try event(#"{"event_id":"p","seq":1,"kind":"message.user","created_at":1,"actor":\#(actor),"payload":{"text":"Gate is shut","thread_id":"cron-1"}\#(sender)}"#)
    }
    let routine = try XCTUnwrap(GroupActivity.scheduledPost(post(#"{"kind":"user","id":"cron:job-1","display_name":"[bot:ranch] Morning brief"}"#)))
    XCTAssertEqual(routine.name, "Morning brief"); XCTAssertFalse(routine.failed)
    let notice = try XCTUnwrap(GroupActivity.scheduledPost(post(#"{"kind":"user","id":"cron-notice:job-1","display_name":"Morning brief"}"#)))
    XCTAssertTrue(notice.failed)
    XCTAssertEqual(try GroupActivity.scheduledPost(post(#"{"kind":"user","id":"cron:job-1"}"#))?.name, "Routine")
    // An unreadable name falls back rather than failing the page; a person's message keeps its sender.
    XCTAssertEqual(try GroupActivity.scheduledPost(post(#"{"kind":"user","id":"cron:job-1","display_name":7}"#))?.name, "Routine")
    XCTAssertNil(try GroupActivity.scheduledPost(post(#"{"kind":"user","id":"cron:job-1"}"#, sender: #","sender":{"id":"one","name":"Nicolas"}"#)))
    XCTAssertNil(try GroupActivity.scheduledPost(post(#"{"kind":"user","id":"desktop"}"#)))
  }

  func testRoomStateWithUnreadableLiveDetailStillOpensTheRoom() throws {
    let state = try JSONDecoder().decode(GroupState.self, from: Data(#"{"room":{"room_id":"r","name":"Gate","members":[]},"driver_status":{"working":true,"blocked":false,"pending_actions":[],"member_activity":"soon","max_rounds":"3"},"context":{"purpose":1}}"#.utf8))
    XCTAssertNil(state.driver_status?.member_activity); XCTAssertNil(state.driver_status?.max_rounds); XCTAssertNil(state.context)
    XCTAssertEqual(GroupActivity.status(state.driver_status, context: state.context, members: []), "Assistants are discussing…")
  }

  func testSettingsSendNullForNoLeadAndCountNotesInBytes() throws {
    let body = try JSONSerialization.jsonObject(with: JSONEncoder().encode(GroupContextSave(requestId: "r", purpose: "Plan", notes: "Gate", leadMemberId: nil))) as? [String: Any]
    XCTAssertEqual(body?.keys.sorted(), ["leadMemberId", "notes", "purpose", "requestId"]); XCTAssertTrue(body?["leadMemberId"] is NSNull)
    XCTAssertEqual(GroupSettingsView.notesOver(String(repeating: "€", count: 1400)), 104)
    XCTAssertEqual(GroupSettingsView.notesOver(String(repeating: "a", count: 4096) + "\n\n"), 0)
    // A lead who left the room is no lead.
    XCTAssertEqual(GroupSettingsView.initialLead(GroupContext(purpose: "", notes: "", routing: "lead", lead_member_id: "gone"), members: members), "")
    XCTAssertEqual(GroupSettingsView.initialLead(GroupContext(purpose: "", notes: "", routing: "lead", lead_member_id: "ranch"), members: members), "ranch")
  }

  func testRosterReviewBindsConsentToBothMembershipsAndTheActualAudience() throws {
    var diary = Bot(id: "diary", name: "Diary", model: "m", shared: false, activity: .idle)
    diary.ownerId = "one"
    let ranch = Bot(id: "ranch", name: "Ranch", model: "m", shared: true, activity: .idle)
    let older = Bot(id: "older", name: "Older", model: "m", shared: false, activity: .idle)
    let bots = [diary, ranch, older]
    let review = try XCTUnwrap(GroupRosterReview(current: ["diary", "ranch"], proposed: ["ranch", "older"], bots: bots))
    XCTAssertTrue(review.widensAccess)
    XCTAssertNil(review.update(confirmed: nil))
    let changed = try XCTUnwrap(GroupRosterReview(current: ["diary", "ranch", "older"], proposed: ["ranch", "older"], bots: bots))
    XCTAssertNil(changed.update(confirmed: review))
    let update = try XCTUnwrap(review.update(confirmed: review))
    let json = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(update)) as? [String: Any])
    XCTAssertEqual(json["botIds"] as? [String], ["ranch", "older"])
    let consent = try XCTUnwrap(json["rosterReview"] as? [String: Any])
    XCTAssertEqual(consent["currentBotIds"] as? [String], ["diary", "ranch"])
    XCTAssertEqual(consent["proposedBotIds"] as? [String], ["ranch", "older"])
    XCTAssertEqual(consent["currentAudience"] as? String, "private")
    XCTAssertEqual(consent["proposedAudience"] as? String, "household")
    XCTAssertEqual(consent["shareConversation"] as? Bool, true)
    let context = GroupContextSave(requestId: "save", purpose: "", notes: "draft", leadMemberId: nil,
      expectedRoster: .init(botIds: update.botIds, audience: review.proposedAudience))
    let encoded = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(context)) as? [String: Any])
    let expected = try XCTUnwrap(encoded["expectedRoster"] as? [String: Any])
    XCTAssertEqual(expected["audience"] as? String, "household")
    XCTAssertEqual(expected["botIds"] as? [String], ["ranch", "older"])
    let narrower = try XCTUnwrap(GroupRosterReview(current: ["ranch", "older"], proposed: ["diary", "older"], bots: bots))
    XCTAssertEqual(narrower.update(confirmed: nil)?.rosterReview.shareConversation, false)
    XCTAssertNil(narrower.update(confirmed: review))
    XCTAssertNil(GroupRosterReview(current: ["diary", "ranch"], proposed: ["ranch", "missing"], bots: bots))
    XCTAssertNil(GroupRosterReview(current: ["diary", "ranch"], proposed: ["ranch"], bots: bots))
  }

  func testRosterUpdateEncodesOptionalNameAndMaxRoundsAndArchiveResponseDecodes() throws {
    let ranch = Bot(id: "ranch", name: "Ranch", model: "m", shared: true, activity: .idle)
    let cook = Bot(id: "cook", name: "Cook", model: "m", shared: true, activity: .idle)
    let review = try XCTUnwrap(GroupRosterReview(current: ["ranch", "cook"], proposed: ["ranch", "cook"], bots: [ranch, cook]))
    var meta = try XCTUnwrap(review.update(confirmed: nil))
    let bare = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(meta)) as? [String: Any])
    XCTAssertNil(bare["name"])
    XCTAssertNil(bare["maxRounds"])

    meta.name = "Dinner team"
    meta.maxRounds = 8
    let filled = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(meta)) as? [String: Any])
    XCTAssertEqual(filled["name"] as? String, "Dinner team")
    XCTAssertEqual(filled["maxRounds"] as? Int, 8)
    XCTAssertEqual(filled["botIds"] as? [String], ["ranch", "cook"])

    let archive = try JSONDecoder().decode(GroupArchiveResponse.self, from: Data(#"{"archived":true}"#.utf8))
    XCTAssertTrue(archive.archived)
    XCTAssertEqual(GroupSettingsView.roundChoices(current: 4), [1, 2, 3, 4, 6, 8, 10, 12])
    XCTAssertEqual(GroupSettingsView.roundChoices(current: 5), [1, 2, 3, 4, 5, 6, 8, 10, 12])
  }

  func testRoutinesPostOnlyInRoomsTheEditorCanShowAndNeverGuess() {
    let room = { (id: String, profiles: [String]) in GroupRoom(room_id: id, name: id.capitalized, members: profiles.map { GroupMember(member_id: $0, profile: $0, handle: $0, display_name: nil) }) }
    let catalog = GroupCatalog(supported: true, canSend: true, reason: nil, rooms: [room("open", ["ranch", "planner"]), room("mine", ["ranch", "diary"])], routineDelivery: true)
    var diary = Bot(id: "diary", name: "Diary", model: "m", shared: false, activity: .idle); diary.ownerId = "one"
    let ranch = Bot(id: "ranch", name: "Ranch", model: "m", shared: true, activity: .idle)
    XCTAssertEqual(GroupActivity.routineRoomChoices(catalog, bot: ranch, bots: [ranch, diary]).map(\.id), ["open", "mine"])
    XCTAssertEqual(GroupActivity.routineRoomChoices(catalog, bot: diary, bots: [ranch, diary]).map(\.id), ["mine"])
    let choices = catalog.rooms
    XCTAssertEqual(RoutineRooms.saved(["open", "gone"], catalog: catalog, choices: choices), ["open"])
    // Unknown rooms, or a catalog without routine delivery, send nothing, so the server keeps what it has.
    XCTAssertNil(RoutineRooms.saved(nil, catalog: catalog, choices: choices))
    var older = catalog; older.routineDelivery = nil
    XCTAssertNil(RoutineRooms.saved(["open"], catalog: older, choices: choices))
    XCTAssertEqual(RoutineRooms.names(["mine", "hidden"], catalog: catalog), "Mine")
    XCTAssertNil(RoutineRooms.names([], catalog: catalog))
  }

  func testGroupEventPayloadDecodesFilesAndPreservesBackwardCompatibility() throws {
    let withFiles = try event(#"{"event_id":"f1","seq":10,"kind":"message.member","created_at":10,"actor":{"kind":"member","id":"ranch","display_name":"Ranch hand"},"payload":{"text":"Here are the files.","thread_id":"t1","member_id":"ranch","files":[{"id":"sig-1","name":"chart.png","mime":"image/png","size":4096,"url":"/api/files/sig-1"},{"id":"sig-2","name":"summary.pdf","mime":"application/pdf"}]}}"#)
    XCTAssertEqual(withFiles.payload.text, "Here are the files.")
    XCTAssertEqual(withFiles.payload.files, [
      FileRef(id: "sig-1", name: "chart.png", mime: "image/png", size: 4096, url: "/api/files/sig-1"),
      FileRef(id: "sig-2", name: "summary.pdf", mime: "application/pdf", size: nil, url: nil),
    ])

    let filesOnly = try event(#"{"event_id":"f2","seq":11,"kind":"message.user","created_at":11,"actor":{"kind":"user","id":"cron:job-1","display_name":"Morning report"},"payload":{"text":"","thread_id":"f2","files":[{"id":"sig-3","name":"brief.md","mime":"text/markdown","url":"/api/files/sig-3"}]}}"#)
    XCTAssertEqual(filesOnly.payload.text, "")
    XCTAssertEqual(filesOnly.payload.files?.map(\.name), ["brief.md"])

    let withoutFiles = try event(#"{"event_id":"f3","seq":12,"kind":"message.member","created_at":12,"actor":{"kind":"member","id":"planner"},"payload":{"text":"Plain reply","thread_id":"t1","member_id":"planner"}}"#)
    XCTAssertEqual(withoutFiles.payload.text, "Plain reply")
    XCTAssertNil(withoutFiles.payload.files)

    // An unexpected files shape never fails decoding the event or room log.
    let malformedFiles = try event(#"{"event_id":"f4","seq":13,"kind":"message.member","created_at":13,"actor":{"kind":"member","id":"planner"},"payload":{"text":"Still opens","thread_id":"t1","member_id":"planner","files":"not-an-array"}}"#)
    XCTAssertEqual(malformedFiles.payload.text, "Still opens")
    XCTAssertNil(malformedFiles.payload.files)

    // One malformed or empty-name entry does not drop valid sibling files.
    let mixedFiles = try event(#"{"event_id":"f5","seq":14,"kind":"message.member","created_at":14,"actor":{"kind":"member","id":"planner"},"payload":{"text":"Partial valid","thread_id":"t1","member_id":"planner","files":[{"bad":true},{"id":"sig-empty","name":"","mime":"text/plain"},{"id":"sig-ok","name":"notes.txt","mime":"text/plain","url":"/api/files/sig-ok"}]}}"#)
    XCTAssertEqual(mixedFiles.payload.files, [
      FileRef(id: "sig-ok", name: "notes.txt", mime: "text/plain", size: nil, url: "/api/files/sig-ok"),
    ])
  }

  func testRoutineResultsPreservesInitialResultIdWhenMissingFromRecentPage() {
    let recent = [
      RoutineResultRow(id: "r1", title: "Newest", startedAt: nil, preview: nil, previewOnly: false),
      RoutineResultRow(id: "r2", title: "Older", startedAt: nil, preview: nil, previewOnly: false),
    ]
    // Explicitly requested older resultId stays selected even when absent from the recent page.
    XCTAssertEqual(
      RoutineResultsView.resolvedSelection(current: "saved-older", initialResultId: "saved-older", rows: recent),
      "saved-older"
    )
    XCTAssertEqual(
      RoutineResultsView.resolvedSelection(current: "saved-older", initialResultId: "saved-older", rows: []),
      "saved-older"
    )
    // Empty selection auto-selects the first recent row.
    XCTAssertEqual(
      RoutineResultsView.resolvedSelection(current: "", initialResultId: nil, rows: recent),
      "r1"
    )
    // Switching away from initialResultId to a missing id falls back to the first recent row.
    XCTAssertEqual(
      RoutineResultsView.resolvedSelection(current: "stale-choice", initialResultId: "saved-older", rows: recent),
      "r1"
    )
    // Present selection is preserved.
    XCTAssertEqual(
      RoutineResultsView.resolvedSelection(current: "r2", initialResultId: nil, rows: recent),
      "r2"
    )
  }

  // MARK: Refreshes

  @MainActor private final class Gate {
    private var waiting: [CheckedContinuation<Void, Never>] = []
    var count: Int { waiting.count }
    func wait() async { await withCheckedContinuation { waiting.append($0) } }
    func open() { let all = waiting; waiting = []; all.forEach { $0.resume() } }
  }

  func testOverlappingRoomRefreshesRunOneAtATimeAndFoldTogether() async throws {
    let refresh = SerialRefresh(), gate = Gate()
    var running = 0, peak = 0, runs = 0
    let work: @MainActor () async -> Void = {
      runs += 1; running += 1; peak = max(peak, running)
      await gate.wait()
      running -= 1
    }
    let first = Task { await refresh.run(work) }
    try await until { gate.count == 1 }
    // A notice, the fallback poll and an action all ask while the first load runs.
    let asks = (0..<3).map { _ in Task { await refresh.run(work) } }
    try await until { refresh.waiting == 3 }
    XCTAssertEqual(runs, 1)
    gate.open()
    try await until { gate.count == 1 }
    XCTAssertEqual(runs, 2, "The three requests become one more load")
    gate.open()
    await first.value
    for ask in asks { await ask.value }
    XCTAssertEqual(runs, 2); XCTAssertEqual(peak, 1, "Loads never overlap")
  }

  func testACancelledLoadNeverSwallowsAFreshCallersRefresh() async throws {
    let refresh = SerialRefresh(), gate = Gate()
    var applied: [String] = []
    // The old room's watch is loading when the scene changes and cancels it.
    let owner = Task { await refresh.run { await gate.wait(); applied.append("old snapshot") } }
    try await until { gate.count == 1 }
    owner.cancel()
    // The reconnected watch asks for a fresh snapshot while the cancelled load still runs.
    let live = Task { await refresh.run { applied.append(Task.isCancelled ? "skipped" : "fresh snapshot") } }
    // The live caller is queued behind the cancelled load before it finishes.
    try await until { refresh.waiting == 1 }
    gate.open()
    await owner.value
    await live.value
    XCTAssertEqual(applied.last, "fresh snapshot", "The live caller's own work runs, in a task that is not cancelled")
  }
}
