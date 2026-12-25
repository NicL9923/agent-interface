import XCTest
import os
@testable import AgentInterface

/// What the app server answers the voice and Today acknowledgement calls with.
private func experienceServer() -> FakeServer {
  FakeServer { request in
    .init(body: request.url?.path == "/api/today/seen" ? #"{"ok":true}"# : #"{"text":"Check the pasture gate","provider":"fixture"}"#)
  }
}
final class ExperienceTests: XCTestCase {
  func testAccountChangeBeforeCardWriteDropsTheQueuedNote() throws {
    var edits = ReplyCardEdits()
    edits.status = .ready
    let writer = try XCTUnwrap(edits.enqueue(ReplyCardState(notes: ["stop": "Private"])))
    XCTAssertNil(edits.take(writer, sameAccount: false))
    XCTAssertNil(edits.pendingSave)
    XCTAssertTrue(edits.draft.notes.isEmpty)
    XCTAssertEqual(edits.status, .loading)
  }

  func testChecklistKeepsSavingNewerEditsAfterTheFirstWriteSucceeds() throws {
    var edits = ReplyCardEdits()
    edits.status = .ready
    let first = ReplyCardState(checkedIds: ["milk"])
    let latest = ReplyCardState(checkedIds: ["milk", "eggs"])
    let writer = try XCTUnwrap(edits.enqueue(first))
    XCTAssertEqual(edits.take(writer, sameAccount: true), first)
    XCTAssertNil(edits.enqueue(latest))
    edits.finish(writer, .success(first), sameAccount: true)
    XCTAssertEqual(edits.status, .saving)
    XCTAssertEqual(edits.draft, latest)
    XCTAssertEqual(edits.take(writer, sameAccount: true), latest)
    edits.finish(writer, .success(latest), sameAccount: true)
    XCTAssertEqual(edits.saved, latest)
    XCTAssertEqual(edits.status, .ready)
    XCTAssertNil(edits.take(writer, sameAccount: true))
  }

  func testInterruptedSaveRetriesTheLatestEditsForTheSameMember() throws {
    var edits = ReplyCardEdits()
    edits.status = .ready
    let first = ReplyCardState(checkedIds: ["milk"])
    let latest = ReplyCardState(checkedIds: ["milk", "hay"])
    let writer = try XCTUnwrap(edits.enqueue(first))
    XCTAssertEqual(edits.take(writer, sameAccount: true), first)
    XCTAssertNil(edits.enqueue(latest))
    edits.finish(writer, nil, sameAccount: true)
    XCTAssertEqual(edits.status, .failed)
    XCTAssertNotNil(edits.error)
    XCTAssertEqual(edits.pendingSave, latest)
    XCTAssertNil(edits.take(writer, sameAccount: true))
    let retry = try XCTUnwrap(edits.enqueue(edits.draft))
    XCTAssertEqual(edits.take(retry, sameAccount: true), latest)
    edits.finish(retry, .success(latest), sameAccount: true)
    XCTAssertEqual(edits.saved, latest)
    XCTAssertEqual(edits.status, .ready)
    XCTAssertNil(edits.error)
    XCTAssertNil(edits.pendingSave)
  }

  func testInterruptedNoteCannotReachAnotherAccountOrReplaceANewerSave() throws {
    var edits = ReplyCardEdits()
    edits.status = .ready
    let note = ReplyCardState(notes: ["stop": "Private"])
    let old = try XCTUnwrap(edits.enqueue(note))
    XCTAssertEqual(edits.take(old, sameAccount: true), note)
    edits.finish(old, nil, sameAccount: false)
    XCTAssertNil(edits.pendingSave)
    XCTAssertTrue(edits.draft.notes.isEmpty)
    edits.status = .ready
    let other = ReplyCardState(notes: ["stop": "New member"])
    let writer = try XCTUnwrap(edits.enqueue(other))
    edits.finish(old, .success(note), sameAccount: false)
    XCTAssertEqual(edits.take(writer, sameAccount: true), other)
    edits.finish(writer, .success(other), sameAccount: true)
    XCTAssertEqual(edits.saved, other)
  }

  func testChecklistRebasesQueuedEditsOntoMergedServerState() throws {
    var edits = ReplyCardEdits()
    edits.status = .ready
    let first = ReplyCardState(checkedIds: ["milk"])
    let second = ReplyCardState(checkedIds: ["milk", "eggs"])
    let merged = ReplyCardState(checkedIds: ["bread", "milk"])
    let writer = try XCTUnwrap(edits.enqueue(first))
    XCTAssertEqual(edits.take(writer, sameAccount: true), first)
    XCTAssertNil(edits.enqueue(second))
    edits.finish(writer, .success(merged), sameAccount: true)
    XCTAssertEqual(edits.saved, merged)
    XCTAssertEqual(edits.take(writer, sameAccount: true), ReplyCardState(checkedIds: ["bread", "milk", "eggs"]))
  }

  @MainActor func testCardStateSaveSendsBaseAndFallsBackOnOlderServer() async throws {
    let calls = OSAllocatedUnfairLock(initialState: 0)
    let server = FakeServer { _ in
      let attempt = calls.withLock { count -> Int in count += 1; return count }
      if attempt == 1 { return .init(status: 400, body: #"{"error":"Invalid request"}"#) }
      return .init(status: 200, body: #"{"checkedIds":["milk"],"notes":{}}"#)
    }
    defer { FakeExchange.remove(host: server.origin.host!) }
    let result = try await ReplyCardStateSave.save(
      ReplyCardState(checkedIds: ["milk"]),
      base: ReplyCardState(),
      path: "/bots/ranch/messages/m1/cards/list/state",
      api: server.api()
    )
    XCTAssertEqual(result, ReplyCardState(checkedIds: ["milk"]))
    XCTAssertEqual(server.bodies.count, 2)
    let first = try XCTUnwrap(JSONSerialization.jsonObject(with: server.bodies[0]) as? [String: Any])
    let retry = try XCTUnwrap(JSONSerialization.jsonObject(with: server.bodies[1]) as? [String: Any])
    XCTAssertNotNil(first["base"])
    XCTAssertNil(retry["base"])
  }

  func testReappearingReplyCardPreservesEditingFailedAndPendingState() throws {
    // Initial load cancelled before completion: full reload on return.
    var loading = ReplyCardEdits()
    XCTAssertEqual(loading.reappeared(), .full)

    // Clean ready card refreshes quietly and applies server updates only while untouched.
    var clean = ReplyCardEdits()
    clean.status = .ready
    clean.saved = ReplyCardState(checkedIds: ["milk"])
    clean.draft = clean.saved
    XCTAssertEqual(clean.reappeared(), .quiet)
    let fresher = ReplyCardState(checkedIds: ["milk", "bread"])
    clean.applyQuietLoad(fresher)
    XCTAssertEqual(clean.saved, fresher)
    XCTAssertEqual(clean.draft, fresher)

    // Active note edit is preserved across scroll recycling and ignores late quiet responses.
    var editing = clean
    editing.editing = "stop1"
    editing.draft.notes["stop1"] = "Bring boots"
    XCTAssertEqual(editing.reappeared(), .none)
    editing.applyQuietLoad(ReplyCardState())
    XCTAssertEqual(editing.draft.notes["stop1"], "Bring boots")
    XCTAssertEqual(editing.editing, "stop1")

    // Failed save keeps its draft, pendingSave and Retry affordance.
    var failed = ReplyCardEdits()
    failed.status = .ready
    let pending = ReplyCardState(checkedIds: ["hay"])
    let writer = try XCTUnwrap(failed.enqueue(pending))
    XCTAssertEqual(failed.reappeared(), .none, "In-flight save does not reload")
    _ = failed.take(writer, sameAccount: true)
    failed.finish(writer, nil, sameAccount: true)
    XCTAssertEqual(failed.status, .failed)
    XCTAssertEqual(failed.pendingSave, pending)
    XCTAssertEqual(failed.reappeared(), .none)
    failed.applyQuietLoad(ReplyCardState())
    XCTAssertEqual(failed.draft, pending)
    XCTAssertEqual(failed.pendingSave, pending)
  }

  /// The cases of tests/web-guards-ui.test.ts and tests/experience-ui.test.ts: what the drivers send is
  /// the questions joined, and Today names the request by what is asked.
  func testHomeSaysWhyAnAssistantStopped() throws {
    func page(_ state: String, detail: String = "", attention: String = "[]", confirmations: String = "[]") throws -> Conversation {
      try JSONDecoder().decode(Conversation.self, from: Data(##"{"botId":"b","messages":[],"files":[],"activity":{"state":"\##(state)","detail":"\##(detail)"},"attention":\##(attention),"confirmations":\##(confirmations)}"##.utf8))
    }
    let question = ##"[{"id":"q","kind":"clarify","title":"Question","detail":"","questions":[{"id":"1","prompt":"Which beds?"}]}]"##
    let asked = try XCTUnwrap(HomeReason(page("waiting", attention: question)))
    XCTAssertEqual(ActivityLabel.text(.waiting, asked), "Needs your help: Which beds?")
    let approval = ##"[{"id":"c","botId":"b","title":"Send the invoice","summary":"","status":"pending"}]"##
    XCTAssertEqual(ActivityLabel.text(.blocked, try XCTUnwrap(HomeReason(page("blocked", confirmations: approval)))), "Needs your help: Send the invoice")
    let failed = try XCTUnwrap(HomeReason(page("failed", detail: "The sign-in ran out.")))
    XCTAssertEqual(ActivityLabel.text(.failed, failed), "Failed: The sign-in ran out.")
    XCTAssertNil(try HomeReason(page("working", detail: "Reading files")))

    let bot = Bot(id: "b", name: "Bank", model: "m", shared: true, activity: .failed)
    var reasons = HomeReasons()
    let wanted = try XCTUnwrap(HomeReasons.wanted(bot, state: .failed))
    reasons.record(try page("failed", detail: "The sign-in ran out."), for: wanted)
    XCTAssertFalse(reasons.needsRead(wanted))
    XCTAssertEqual(reasons.reason(wanted), failed)
    let later = try XCTUnwrap(HomeReasons.wanted(bot, state: .blocked))
    XCTAssertTrue(reasons.needsRead(later), "a new state is read again")
    XCTAssertNil(reasons.reason(later), "an old reason never labels a new state")
    XCTAssertNil(HomeReasons.wanted(bot, state: .working))
  }

  func testAQuestionRequestSaysEachQuestionOnceAndNamesItselfByTheFirst() {
    let questions = [Question(id: "q1", prompt: "Which beds?"), Question(id: "q2", prompt: "Order now or later?")]
    var request = Attention(id: "a", kind: "clarify", title: "Question", detail: "Which beds?\nOrder now or later?", questions: questions)
    XCTAssertEqual(request.questionDetail, "")
    request.detail = "The seed catalog closes Friday.\nWhich beds?"
    XCTAssertEqual(request.questionDetail, "The seed catalog closes Friday.\nWhich beds?", "Detail that adds something stays whole")
    XCTAssertEqual(request.questionSummary, "Which beds? (and 1 more)")
    request.questions = [questions[0]]
    XCTAssertEqual(request.questionSummary, "Which beds?")
    request.questions = nil
    XCTAssertEqual(request.questionSummary, "Question")
    XCTAssertEqual(request.questionDetail, request.detail)
  }

  func testTodayHeadlinesKeepTheServersPlainWordsAndApprovalSecretsInChat() {
    let approval = TodayEvent(id: "a", botId: "b", kind: "approval", title: "Approval requested", body: "Run secret-token=123", occurredAt: "2026-10-01")
    XCTAssertEqual(EventCopy.headline(approval), "Needs your approval to continue.")
    var custom = approval; custom.title = "A custom approval with secret-token=123"
    XCTAssertEqual(EventCopy.headline(custom), "Needs your approval to continue.")
    // The server reads Markdown into words, so literal marks such as __init__ stay as written.
    let result = TodayEvent(id: "r", botId: "b", kind: "completed", title: "Household replied", body: "Done\n Call __init__ with **kwargs.", occurredAt: "2026-10-01")
    XCTAssertEqual(EventCopy.headline(result), "Done Call __init__ with **kwargs.")
    XCTAssertEqual(EventCopy.excerpt(String(repeating: "word ", count: 100)).suffix(1), "…")
  }
  /// Asserts `Vectors/event-copy.json`, which tests/event-copy.test.ts checks against the web and the
  /// server's outcome titles, so the two copies of the headline rules cannot drift.
  func testTodayHeadlinesMatchTheWebForEveryOutcomeTitle() throws {
    struct Case: Decodable {
      struct Event: Decodable { var kind: String; var title: String; var body: String?; var routineId: String?; var missed: Bool? }
      var name: String; var event: Event; var headline: String
    }
    struct Vectors: Decodable { var outcomes: [Case]; var legacy: [Case]; var other: [Case] }
    let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("Vectors/event-copy.json")
    let vectors = try JSONDecoder().decode(Vectors.self, from: Data(contentsOf: url))
    let cases = vectors.outcomes + vectors.legacy + vectors.other
    XCTAssertGreaterThan(vectors.outcomes.count, 0)
    for item in cases {
      let event = TodayEvent(id: "e", botId: "b", kind: item.event.kind, title: item.event.title, body: item.event.body, occurredAt: "2026-10-01", routineId: item.event.routineId, missed: item.event.missed)
      XCTAssertEqual(EventCopy.headline(event), item.headline, item.name)
    }
  }
  func testRoutineHeadlinesDropTheOwnerTagAndSayWhenARunFailed() {
    var routine = TodayEvent(id: "r", botId: "patch", kind: "completed", title: "[bot:patch] Daily AI news", body: "Three model launches.", occurredAt: "2026-10-01", routineId: "job")
    XCTAssertEqual(EventCopy.headline(routine), "Daily AI news: Three model launches.")
    routine.kind = "failed"; routine.body = "Provider rate limit"
    XCTAssertEqual(EventCopy.headline(routine), "Daily AI news couldn't finish: Provider rate limit")
  }
  func testInlineViewsRequireValidCompleteExplicitFences() {
    let json = #"{"version":1,"title":"Supply planner","html":"<button>Compare</button>"}"#
    let fence = "```wildbots-html\n" + json + "\n```"
    let parts = ReplyCards.parse("Before\n" + fence + "\nAfter")
    XCTAssertEqual(parts.count, 3)
    XCTAssertEqual(parts[1].inline?.title, "Supply planner")
    XCTAssertEqual(parts.last?.markdown, "After")
    XCTAssertFalse(ReplyCards.spokenText(fence).contains("<button>"))
    for source in ["```wildbots-html\n" + json, "````text\n" + fence + "\n````", "````text\n" + fence, "```html\n" + json + "\n```", "```wildbots-html\n{}\n```"] {
      XCTAssertTrue(ReplyCards.parse(source).allSatisfy { $0.inline == nil })
    }
    XCTAssertNil(InlineDocument.parse(#"{"version":1,"title":"Test","html":"ok","url":"https://example.test"}"#))
  }
  private func fence(_ payload: String) -> String { "Before\n```agent-ui\n" + payload + "\n```\nAfter" }
  func testReplyCardsRetainProseAndSeparateInteractiveChecklist() {
    let parts = ReplyCards.parse(fence(#"{"version":1,"cards":[{"id":"shopping","type":"checklist","title":"Groceries","items":[{"id":"milk","text":"Milk"}]}]}"#))
    XCTAssertEqual(parts.count, 3)
    XCTAssertEqual(parts.first?.markdown, "Before\n")
    XCTAssertEqual(parts[1].cards?.first?.items?.first?.text, "Milk")
    XCTAssertEqual(parts.last?.markdown, "After")
    let payload = #"{"version":1,"cards":[{"id":"shopping","type":"checklist","title":"Groceries","items":[{"id":"milk","text":"Milk"}]}]}"#
    for language in ["json", "", "text"] {
      let source = "```" + language + "\n" + payload + "\n```"
      XCTAssertTrue(ReplyCards.parse(source).allSatisfy { $0.cards == nil })
    }
  }
  /// The server and the web take a card only from a fence at the margin (`replyCardsFromText`). One
  /// indented inside a list item stays code in that item on the web, and its list stays whole.
  func testACardFenceNestedInAListItemStaysInItsListAsCode() throws {
    let card = #"{"version":1,"cards":[{"id":"feed","type":"checklist","title":"Feed","items":[{"id":"hay","text":"Hay"}]}]}"#
    let text = "1. Water the mare.\n2. Feed her:\n\n   ```agent-ui\n   \(card)\n   ```\n3. Close the gate."
    let parts = ReplyCards.parse(text, cached: false)
    XCTAssertEqual(parts.map(\.markdown), [text], "No card is taken out of the list")
    let blocks = Markdown.parse(text)
    guard blocks.count == 1, case .list(let list) = blocks[0] else { return XCTFail("One list: \(blocks)") }
    XCTAssertEqual(list.items.count, 3)
    XCTAssertEqual(list.items[1].blocks.last, .code(language: "agent-ui", text: card))
    // The same card at the margin, after the list, is still a card.
    let after = ReplyCards.parse("1. Water the mare.\n\n```agent-ui\n\(card)\n```", cached: false)
    XCTAssertEqual(after.compactMap(\.cards).flatMap { $0 }.map(\.id), ["feed"])
  }
  func testInvalidOrAmbiguousCardDataStaysReadableCode() {
    let payloads = [
      #"{"version":1,"cards":[{"id":"bad id","type":"checklist","title":"List","items":[{"id":"one","text":"A"}]}]}"#,
      #"{"version":1,"cards":[{"id":"list","type":"checklist","title":"List","url":"https://example.com","items":[{"id":"one","text":"A"}]}]}"#,
      #"{"version":1,"cards":[{"id":"list","type":"checklist","title":"List","items":[{"id":"one","text":"A"},{"id":"one","text":"B"}]}]}"#,
      #"{"version":1,"cards":[{"id":"trip","type":"itinerary","title":"Trip","items":[{"id":"one","title":"Stop","url":"javascript:alert(1)"}]}]}"#,
      #"{"version":1,"cards":[{"id":"dinner","type":"event","title":"Dinner","start":"2026-10-03T18:00:00","end":"2026-10-03T19:00:00"}]}"#,
      #"{"version":1,"cards":[{"id":"dinner","type":"event","title":"Dinner","start":"2026-10-03T18:00:00Z","end":"2026-10-03T17:00:00Z"}]}"#,
    ]
    for payload in payloads {
      let text = fence(payload)
      XCTAssertEqual(ReplyCards.parse(text).first?.markdown, text)
      XCTAssertTrue(ReplyCards.parse(text).allSatisfy { $0.cards == nil })
    }
    let valid = #"{"version":1,"cards":[{"id":"shopping","type":"checklist","title":"Groceries","items":[{"id":"milk","text":"Milk"}]}]}"#
    let duplicate = fence(valid) + "\n" + fence(valid)
    XCTAssertEqual(ReplyCards.parse(duplicate).first?.markdown, duplicate)
  }
  func testAbsoluteCalendarProposalCarriesConfirmedOffset() {
    let parts = ReplyCards.parse(fence(#"{"version":1,"cards":[{"id":"dinner","type":"event","title":"Dinner","start":"2026-10-03T18:00:00-05:00","end":"2026-10-03T19:00:00-05:00"}]}"#))
    XCTAssertEqual(parts[1].cards?.first?.type, "event")
    XCTAssertNotNil(parts[1].cards?.first?.start.flatMap(ServerDate.parse))
  }
  @MainActor func testNativeVoiceSendsBoundedAuthenticatedAudioToSelectedBot() async throws {
    let server = experienceServer(), api = server.api(token: "fixture-token")
    let result = try await api.transcribe(botId: "ranch/bot", audio: Data([1, 2, 3]))
    XCTAssertEqual(result.text, "Check the pasture gate")
    let request = try XCTUnwrap(server.lastRequest)
    XCTAssertEqual(request.url?.absoluteString, server.origin.absoluteString + "/api/bots/ranch%2Fbot/voice/transcribe")
    XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer fixture-token")
    XCTAssertTrue(request.value(forHTTPHeaderField: "Content-Type")?.hasPrefix("multipart/form-data; boundary=") == true)
    let data = try XCTUnwrap(server.lastBody)
    XCTAssertTrue(String(decoding: data, as: UTF8.self).contains("name=\"audio\"; filename=\"voice.m4a\""))
    XCTAssertTrue(String(decoding: data, as: UTF8.self).contains("Content-Type: audio/mp4"))
    do { _ = try await api.transcribe(botId: "ranch", audio: Data(repeating: 0, count: 8 * 1024 * 1024 + 1)); XCTFail("Oversized audio must be refused before network upload") } catch { XCTAssertEqual((error as? APIError)?.status, 400) }
  }
  func testProfileMemoryAndUncertainRunDecodeActualServerContracts() throws {
    let memory = try JSONDecoder().decode(ProfileMemory.self, from: Data(#"{"botId":"ranch","profile":"default","scope":"profile","owner":"WildBots","documents":[{"target":"memory","label":"Memory","revision":"rev1","enabled":true,"entries":[{"id":"m1","text":"Weeknight dinners under 30 minutes"}],"charLimit":2200,"charCount":42}],"notice":"Edits apply to new sessions."}"#.utf8))
    XCTAssertEqual(memory.profile, "default"); XCTAssertEqual(memory.documents.first?.entries.first?.id, "m1")
    let receipt = RoutineRunReceipt(requestId: UUID().uuidString, routineId: "morning", botId: "ranch", status: "uncertain", message: "Check receipt before retrying", startedAt: "2026-10-01T12:00:00Z")
    let decoded = try JSONDecoder().decode(RoutineRunReceipt.self, from: JSONEncoder().encode(receipt))
    XCTAssertEqual(decoded.requestId, receipt.requestId); XCTAssertEqual(decoded.status, "uncertain")
  }
  func testMemoryDraftSizeMatchesServerUnicodeScalarsAndKnownSeparatorOverhead() {
    let document = MemoryDocument(target: "memory", label: "Assistant notes", revision: "rev", enabled: true,
      entries: [MemoryEntry(id: "1", text: "🧑‍🌾"), MemoryEntry(id: "2", text: "élève")], charLimit: 2200, charCount: 11)
    let edited = [MemoryEntry(id: "1", text: " 🧑‍🌾 "), MemoryEntry(id: "2", text: "🍏")].map(MemoryDraft.init)
    XCTAssertEqual(document.draftSize(edited), 7)
    XCTAssertEqual(document.draftSize([]), 0)
    var unknown = document
    unknown.entries = [MemoryEntry(id: "1", text: "First")]; unknown.charCount = 5
    XCTAssertNil(unknown.draftSize(edited), "A single saved entry cannot reveal the delimiter width")
    unknown = document; unknown.charCount = 1
    XCTAssertNil(unknown.draftSize(edited), "Inconsistent server counts cannot produce an exact draft counter")
  }

  func testSavingOneMemoryDocumentPreservesUnsavedRevisionForCAS() {
    let document = MemoryDocument(target: "memory", label: "Memory", revision: "original-memory", enabled: true, entries: [], charLimit: 2200, charCount: 0)
    var original = ProfileMemory(botId: "ranch", profile: "default", scope: "profile", owner: "WildBots", documents: [document, MemoryDocument(target: "user", label: "About you", revision: "original-user", enabled: true, entries: [], charLimit: 1400, charCount: 0)], notice: "")
    let updated = ProfileMemory(botId: "ranch", profile: "default", scope: "profile", owner: "WildBots", documents: [MemoryDocument(target: "memory", label: "Memory", revision: "saved-memory", enabled: true, entries: [], charLimit: 2200, charCount: 0), MemoryDocument(target: "user", label: "About you", revision: "concurrent-user", enabled: true, entries: [], charLimit: 1400, charCount: 0)], notice: "")
    original.acceptSavedDocument("memory", from: updated)
    XCTAssertEqual(original.documents[0].revision, "saved-memory")
    XCTAssertEqual(original.documents[1].revision, "original-user")
  }
  func testTodaySummaryExcludesHistoricalAndUndatedReplies() {
    var item = TodayItem(botId: "ranch", botName: "Ranch", activity: Activity(state: .idle), attention: [], latestMessage: TodayMessage(id: "old", text: "Old result", createdAt: "2026-09-29T12:00:00Z"), files: [])
    let overview = TodayOverview(generatedAt: "2026-10-01T13:00:00Z", since: "2026-10-01T12:00:00Z", items: [item], events: [], unavailableBots: [], frontier: "100", hasMore: false)
    XCTAssertNil(overview.recentMessage(item))
    item.latestMessage?.createdAt = nil; XCTAssertNil(overview.recentMessage(item))
    item.latestMessage?.createdAt = "2026-10-01T12:30:00Z"; XCTAssertEqual(overview.recentMessage(item)?.id, "old")
  }

  @MainActor func testTodayAcknowledgementCarriesExactSnapshotFrontier() async throws {
    let snapshot = try JSONDecoder().decode(TodayOverview.self, from: Data(#"{"generatedAt":"2026-10-01T13:30:00Z","since":"2026-10-01T12:00:00Z","items":[],"events":[{"id":"late","botId":"ranch","kind":"completed","title":"Late imported completion","occurredAt":"2026-09-28T12:00:00Z"}],"unavailableBots":[],"frontier":"42","hasMore":true}"#.utf8))
    XCTAssertTrue(snapshot.hasMore)
    XCTAssertEqual(snapshot.events.first?.occurredAt, "2026-09-28T12:00:00Z")
    let server = experienceServer(), api = server.api(token: "fixture-token")
    try await api.markTodaySeen(snapshot)
    let request = try XCTUnwrap(server.lastRequest)
    XCTAssertEqual(request.url?.path, "/api/today/seen"); XCTAssertEqual(request.httpMethod, "PUT")
    XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer fixture-token")
    let body = try XCTUnwrap(try JSONSerialization.jsonObject(with: XCTUnwrap(server.lastBody)) as? [String: String])
    XCTAssertEqual(body, ["seenAt": snapshot.generatedAt, "frontier": "42"])
  }

  /// `GET /api/today` as the server sends it while a confirmation and a task are pending: the
  /// confirmation carries `summary` (not `description`) and the task `botId` (not `assignedBotId`).
  func testTodayDecodesPendingConfirmationAndTaskAsTheServerSendsThem() throws {
    let json = #"""
    {"generatedAt":"2026-10-01T13:30:00Z","since":"2026-10-01T12:00:00Z","items":[],"events":[],
     "unavailableBots":[],"frontier":"42","hasMore":false,
     "confirmations":[{"id":"c1","botId":"ranch","botName":"Ranch","kind":"send_email","title":"Send the invoice",
       "summary":"Email the invoice to the feed store","target":"store@example.com",
       "fields":[{"label":"Subject","value":"Invoice 12"}],"status":"pending","decidedBy":null,
       "decisionNote":null,"createdAt":"2026-10-01T13:00:00Z","decidedAt":null}],
     "tasks":[{"id":"t1","botId":"ranch","botName":"Ranch","title":"Fix the gate","notes":"North pasture",
       "status":"open","summary":null,"sourceMessageId":null,"createdBy":"u1","createdAt":"2026-10-01T10:00:00Z",
       "updatedAt":"2026-10-01T10:00:00Z","completedAt":null,"completedBy":null}]}
    """#
    let overview = try JSONDecoder().decode(TodayOverview.self, from: Data(json.utf8))
    let confirmation = try XCTUnwrap(overview.confirmations?.first)
    XCTAssertEqual(confirmation.summary, "Email the invoice to the feed store")
    XCTAssertEqual(confirmation.botId, "ranch")
    XCTAssertEqual(confirmation.target, "store@example.com")
    XCTAssertEqual(confirmation.fields, [ActionConfirmationField(label: "Subject", value: "Invoice 12")])
    let task = try XCTUnwrap(overview.tasks?.first)
    XCTAssertEqual(task.botId, "ranch")
    XCTAssertEqual(task.notes, "North pasture")
    XCTAssertNil(task.summary)
  }
  @MainActor func testConfirmationDecisionPostsTheServersVerbToTheBotScopedRoute() async throws {
    let server = FakeServer { _ in .init(body: #"{"confirmation":{"id":"c/1"}}"#) }
    let api = server.api(token: "fixture-token")
    let worded = try JSONDecoder().decode(ActionConfirmation.self, from: Data(
      #"{"id":"h","botId":"ranch","kind":"external_write","title":"Send this to Barn?","summary":"","status":"pending","approveLabel":"Send it"}"#.utf8))
    XCTAssertEqual(worded.approvalLabel, "Send it")
    let item = ActionConfirmation(id: "c/1", botId: "ranch", kind: "send_email", title: "Send", summary: "Invoice", status: "pending")
    let context = RequestContext(api: api, scope: UUID().uuidString, isCurrent: { true })
    try await context.decideConfirmation(item, decision: .approved)
    let request = try XCTUnwrap(server.lastRequest)
    XCTAssertEqual(request.httpMethod, "POST")
    XCTAssertEqual(request.url?.absoluteString.hasSuffix("/api/bots/ranch/confirmations/c%2F1"), true)
    XCTAssertEqual(try server.lastJSON()["decision"] as? String, "approved")
  }

}

extension ExperienceTests {
  @MainActor func testInterruptedRecordingSurvivesRelaunchWithoutTranscribing() async throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: root); VoiceController.fixtureRecording = false }
    let url = root.appendingPathComponent("recording.m4a")
    VoiceController.fixtureRecording = true
    let voice = VoiceController(); voice.restoreRecording(from: url)
    await voice.startRecording(); XCTAssertEqual(voice.state, .recording)
    voice.preserveRecording()
    XCTAssertEqual(voice.state, .idle); XCTAssertNotNil(voice.recording)
    let reopened = VoiceController(); reopened.restoreRecording(from: url)
    XCTAssertEqual(reopened.recording, voice.recording)
    XCTAssertEqual(reopened.state, .idle)
    reopened.discardRecording(); XCTAssertFalse(FileManager.default.fileExists(atPath: url.path))
  }
}

extension ExperienceTests {
  func testTodayRefreshesDueTasksAtTheLocalDeadlineWithoutRecountingDecisions() throws {
    let json = #"""
    {"generatedAt":"2026-10-01T13:00:00Z","since":"2026-10-01T12:00:00Z",
     "items":[{"botId":"b","botName":"Ranch","activity":{"state":"blocked"},"attention":[],"files":[]}],
     "events":[{"id":"e","botId":"b","kind":"completed","title":"Done","occurredAt":"2026-10-01T12:30:00Z"},
               {"id":"f","botId":"b","kind":"failed","title":"Failed","occurredAt":"2026-10-01T12:31:00Z"}],
     "unavailableBots":[],"frontier":"42","hasMore":false,
     "confirmations":[{"id":"c","botId":"b","title":"Send","summary":"Send email","status":"pending"}],
     "learningProposals":[{"botId":"b","botName":"Ranch","revision":{"id":"r","name":"Pasture","target":"memory",
        "itemId":"pasture","version":2,"actor":"learning","createdAt":"2026-10-01T12:00:00Z","status":"pending",
        "action":"update","reason":"More context","previous":{"status":"active","text":"Gates"},
        "next":{"status":"active","text":"Gates\n2\n3\n4\n5\nLock the shed"}}}],
     "readyDrafts":[{"botId":"b","botName":"Ranch","messageId":"m","card":{"type":"email","id":"d","title":"Draft","body":"Check"}},
                    {"botId":"b","botName":"Ranch","messageId":"m","card":{"type":"event","id":"v","title":"Visit","start":"2026-10-05T14:00:00Z"}}],
     "tasks":[{"id":"working","botId":"b","title":"First","status":"working","followUpAt":"bad date"},
              {"id":"work","botId":"b","title":"Second","status":"working","followUpAt":"2026-10-01T09:00:00-05:00"},
              {"id":"review","botId":"b","title":"Third","status":"ready_for_review","followUpAt":"2026-10-01T13:00:00Z"},
              {"id":"ask","botId":"b","title":"Fourth","status":"needs_input"},
              {"id":"retry","botId":"b","title":"Fifth","status":"working","delivery":"failed"},
              {"id":"done","botId":"b","title":"Sixth","status":"done","followUpAt":"2026-09-30T13:00:00Z"}]}
    """#
    let value = try JSONDecoder().decode(TodayOverview.self, from: Data(json.utf8))
    let proposal = try XCTUnwrap(value.learningProposals?.first)
    XCTAssertEqual(proposal.revision.previous?.text, "Gates")
    XCTAssertTrue(proposal.revision.next.text.hasSuffix("Lock the shed"))
    let deadline = try XCTUnwrap(ServerDate.parse("2026-10-01T14:00:00Z"))
    let before = TodayAgenda(value, now: deadline.addingTimeInterval(-1))
    XCTAssertEqual(before.nextFollowUp, deadline)
    // The blocked assistant, the confirmation, the memory change, two drafts and three tasks.
    XCTAssertEqual(before.needCount, 8)
    XCTAssertEqual(before.resultCount, 2)
    XCTAssertNil(before.completedCount)
    XCTAssertEqual(before.decisionTasks.map(\.id), ["review", "ask", "retry"], "Due tasks waiting on you lead")
    XCTAssertEqual(before.followUps.map(\.id), [])
    XCTAssertEqual(before.dueIDs, ["review"])
    XCTAssertEqual(before.remaining.map(\.id), ["working", "work"])
    let at = TodayAgenda(value, now: deadline)
    XCTAssertEqual(at.needCount, 8)
    XCTAssertEqual(at.decisionTasks.map(\.id), ["review", "ask", "retry"])
    XCTAssertEqual(at.followUps.map(\.id), ["work"])
    XCTAssertEqual(at.followUpCount, 1)
    XCTAssertEqual(at.remaining.map(\.id), ["working"])
    XCTAssertNil(at.nextFollowUp)
    var earlierWork = value
    earlierWork.tasks?[1].followUpAt = "2026-10-01T12:00:00Z"
    let due = TodayAgenda(earlierWork, now: deadline)
    XCTAssertEqual(due.followUps.first?.id, "work")
    XCTAssertEqual(due.followUpCount, 1, "The due review task counts once, as needing you")
  }

  @MainActor func testTodayContinuesOpenTasksAndCountsDueQuestionsOnce() async throws {
    let source = #"""
    {"generatedAt":"2026-10-01T13:00:00Z","since":"2026-10-01T12:00:00Z","frontier":"42","hasMore":false,
     "items":[],"events":[],"unavailableBots":[],"nextTaskOffset":50,
     "taskCounts":{"open":51,"completed":3,"due":1,"decisions":0},
     "tasks":[{"id":"ask","botId":"b","title":"Check gate","status":"needs_input","followUpAt":"2026-10-01T13:00:00Z"}]}
    """#
    let value = try JSONDecoder().decode(TodayOverview.self, from: Data(source.utf8))
    let agenda = TodayAgenda(value, now: try XCTUnwrap(ServerDate.parse(value.generatedAt)))
    XCTAssertEqual(agenda.decisionTasks.map(\.id), ["ask"])
    XCTAssertEqual(agenda.dueIDs, ["ask"])
    // The server counts it only as due, so it is added back once as needing you.
    XCTAssertEqual(agenda.needCount, 1)
    XCTAssertEqual(agenda.followUpCount, 0)
    XCTAssertEqual(agenda.openCount, 51)
    XCTAssertEqual(agenda.completedCount, 3)
    XCTAssertFalse(agenda.caughtUp)
    let server = FakeServer()
    server.reply = .init(body: #"{"tasks":[{"id":"last","botId":"b","title":"Fence","status":"working"}]}"#)
    let context = RequestContext(api: server.api(), scope: "one", isCurrent: { true })
    let first = TrackedTaskList(tasks: value.tasks ?? [], nextOffset: value.nextTaskOffset)
    let expanded = try await first.expanded(in: context, completed: false, pages: 1)
    XCTAssertEqual(server.lastRequest?.url?.query, "status=open&offset=50")
    XCTAssertEqual(expanded.tasks.map(\.id), ["ask", "last"])
    XCTAssertNil(expanded.nextOffset)
  }

  /// A failure waits on no answer, so it is a problem and never one of the things that need you.
  func testFailedAndUnreachableAssistantsAreProblemsNotDecisions() throws {
    let value = try JSONDecoder().decode(TodayOverview.self, from: Data(#"""
      {"generatedAt":"2026-10-01T13:00:00Z","since":"2026-10-01T12:00:00Z","frontier":"1","hasMore":false,"events":[],
       "unavailableBots":["away"],
       "items":[
         {"botId":"failed","botName":"Failed","activity":{"state":"failed"},"attention":[],"files":[]},
         {"botId":"stopped","botName":"Stopped","activity":{"state":"interrupted"},"attention":[],"files":[]},
         {"botId":"away","botName":"Away","activity":{"state":"working"},"attention":[],"files":[],"error":"Not reachable"},
         {"botId":"asked","botName":"Asked","activity":{"state":"failed"},"attention":[{"id":"a","kind":"clarify","title":"Which?","detail":""}],"files":[]},
         {"botId":"blocked","botName":"Blocked","activity":{"state":"blocked"},"attention":[],"files":[]},
         {"botId":"busy","botName":"Busy","activity":{"state":"thinking"},"attention":[],"files":[]}]}
      """#.utf8))
    let agenda = TodayAgenda(value, now: try XCTUnwrap(ServerDate.parse(value.generatedAt)))
    XCTAssertEqual(agenda.problems.map(\.botId), ["failed", "stopped", "away"])
    XCTAssertEqual(agenda.requests.map(\.botId), ["asked", "blocked"])
    XCTAssertEqual(agenda.working.map(\.botId), ["busy"])
    XCTAssertEqual(agenda.needCount, 2)
    XCTAssertFalse(agenda.caughtUp)
  }

  func testFollowUpHintUsesTheCheckInZoneAndIndependentNotificationQuietHours() throws {
    var preferences = Preferences()
    let night = try XCTUnwrap(ServerDate.parse("2026-11-27T04:00:00Z"))
    let morning = try XCTUnwrap(ServerDate.parse("2026-11-27T13:00:00Z"))
    XCTAssertTrue(TaskReminder.hint(at: night, preferences: preferences).contains("off"))
    preferences.checkIns = CheckInSettings(enabled: true, everyHours: 2, timezone: "America/Chicago")
    preferences.notifications = NotificationPreferences(timezone: "UTC", quietStart: "12:00", quietEnd: "14:00", batchMinutes: 5)
    let quiet = TaskReminder.hint(at: night, preferences: preferences)
    XCTAssertTrue(quiet.contains("quiet hours"))
    XCTAssertFalse(quiet.contains("Notifications"))
    let active = TaskReminder.hint(at: morning, preferences: preferences)
    XCTAssertTrue(active.contains("every 2 hours"))
    XCTAssertTrue(active.contains("Notifications are quiet"))
  }

  func testBriefLeavesCardsInTheReviewQueueEvenWhenAFenceIsIncomplete() {
    let text = "Before\r\n~~~agent-ui\r\n{\"cards\":[]}\r\n~~~\r\nAfter\r\n```agent-ui\r\n{"
    let brief = TodayMorningBrief(botId: "b", botName: "Ranch", messageId: "m", text: text, createdAt: "2026-10-01T13:00:00Z")
    XCTAssertEqual(brief.prose, "Before\nAfter")
  }

  func testFollowUpSendsOnlyCapturedRevisionAndAnAbsoluteDateOrNull() throws {
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = try XCTUnwrap(TimeZone(identifier: "America/Chicago"))
    let local = try XCTUnwrap(calendar.date(from: DateComponents(year: 2026, month: 11, day: 27, hour: 9, minute: 15)))
    func body(_ change: some Encodable) throws -> [String: Any] {
      try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(change)) as? [String: Any])
    }
    let schedule = try body(TaskFollowUp(revision: 6, date: local))
    XCTAssertEqual(Set(schedule.keys), ["revision", "followUpAt"])
    XCTAssertEqual(schedule["revision"] as? Int, 6)
    XCTAssertEqual(schedule["followUpAt"] as? String, "2026-11-27T15:15:00.000Z")
    let clear = try body(TaskFollowUp(revision: 7, date: nil))
    XCTAssertEqual(clear["revision"] as? Int, 7)
    XCTAssertTrue(clear["followUpAt"] is NSNull)
    XCTAssertNil(try body(TaskChange(revision: 8, title: "New title"))["followUpAt"])
  }

  @MainActor func testReviewRequiresSuccessAndSendsTheExactDraftIdentity() async throws {
    let server = FakeServer(), api = server.api()
    let id = TodayReadyDraft.ID(botId: "garden", messageId: "m:1", cardId: "event")
    server.reply = .init(body: #"{"ok":false}"#)
    do {
      try await api.markReviewed(id)
      XCTFail("Unconfirmed review must stay retryable")
    } catch let error as APIError { XCTAssertTrue(error.message.contains("reviewed")) }
    server.reply = .init(body: #"{"ok":true}"#)
    try await api.markReviewed(id)
    XCTAssertEqual(server.lastRequest?.url?.path, "/api/today/reviewed")
    XCTAssertEqual(server.lastRequest?.httpMethod, "PUT")
    XCTAssertEqual(try server.lastJSON() as? [String: String], ["botId": "garden", "messageId": "m:1", "cardId": "event"])
  }
}
