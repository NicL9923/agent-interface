import SwiftUI
import XCTest
@testable import AgentInterface

/// The chat shell's rules: prompt recall, long pastes, the status dock, home's undo, group
/// mentions and live notices, the app badge, the native desktop viewer and the quick switcher.
@MainActor final class ShellFeatureTests: XCTestCase {
  private func message(_ json: String) throws -> Message { try JSONDecoder().decode(Message.self, from: Data(json.utf8)) }
  private func bot(_ id: String, activity: String = "idle", unread: Bool = false, session: String? = nil, at: String? = nil) throws -> Bot {
    let last = at.map { #","lastMessage":{"text":"Hi","at":"\#($0)"}"# } ?? ""
    let sessionField = session.map { #","sessionId":"\#($0)""# } ?? ""
    let json = #"{"id":"\#(id)","name":"\#(id.capitalized)","model":"m","shared":true,"activity":"\#(activity)","unread":\#(unread)\#(sessionField)\#(last)}"#
    return try JSONDecoder().decode(Bot.self, from: Data(json.utf8))
  }

  // MARK: Prompt recall
  func testRecallListsOnlyThisPersonsOwnMessagesNewestFirstWithoutRepeats() throws {
    let messages = try [
      #"{"id":"1","role":"user","text":"Check the hay","sender":{"id":"me","name":"Me"}}"#,
      #"{"id":"2","role":"assistant","text":"Done"}"#,
      #"{"id":"3","role":"user","text":"From my spouse","sender":{"id":"spouse","name":"Spouse"}}"#,
      #"{"id":"4","role":"user","text":"Water the garden","sender":{"id":"me","name":"Me"}}"#,
      #"{"id":"5","role":"user","text":"Water the garden","sender":{"id":"me","name":"Me"}}"#,
      #"{"id":"6","role":"user","text":"Scheduled job handoff: hay","origin":{"kind":"scheduled","visibility":"activity"}}"#,
      #"{"id":"7","role":"user","text":"   "}"#,
      #"{"id":"8","role":"user","text":"Personal chat note"}"#,
    ].map(message)
    XCTAssertEqual(PromptRecall.ownMessages(messages, userId: "me", othersCanWrite: false, ownRows: []),
      ["Personal chat note", "Water the garden", "Check the hay"], "In a private chat a no-sender row is the person's own")
  }
  func testRecallInASharedChatSkipsANoSenderRowUnlessItIsThisPersonsOwnSend() throws {
    let messages = try [
      #"{"id":"1","role":"user","text":"Check the hay","sender":{"id":"me","name":"Me"}}"#,
      #"{"id":"2","role":"user","text":"With no sender"}"#,
      #"{"id":"3","role":"user","text":"My queued send"}"#,
      #"{"id":"4","role":"user","text":"From my spouse","sender":{"id":"spouse","name":"Spouse"}}"#,
    ].map(message)
    XCTAssertEqual(PromptRecall.ownMessages(messages, userId: "me", othersCanWrite: true, ownRows: []), ["Check the hay"],
      "Another member's no-sender message is never recalled as this person's, as on the web")
    XCTAssertEqual(PromptRecall.ownMessages(messages, userId: "me", othersCanWrite: true, ownRows: ["3"]), ["My queued send", "Check the hay"],
      "A no-sender row recorded as this person's own send is recalled")
  }
  func testUpStepsBackFromAnEmptyComposerAndDownReturnsToTheEmptyDraft() {
    var recall = PromptRecall()
    var reads = 0
    let history = { reads += 1; return ["Newest", "Middle", "Oldest"] }
    XCTAssertEqual(recall.arrow(up: true, text: "", messages: history), "Newest")
    XCTAssertEqual(recall.arrow(up: true, text: "Newest", messages: history), "Middle")
    XCTAssertEqual(recall.arrow(up: true, text: "Middle", messages: history), "Oldest")
    XCTAssertEqual(recall.arrow(up: true, text: "Oldest", messages: history), "Oldest", "The oldest stays; the key is still taken")
    XCTAssertEqual(reads, 1, "History is read once, when recall starts")
    XCTAssertEqual(recall.arrow(up: false, text: "Oldest", messages: history), "Middle")
    XCTAssertEqual(recall.arrow(up: false, text: "Middle", messages: history), "Newest")
    XCTAssertEqual(recall.arrow(up: false, text: "Newest", messages: history), "", "Past the newest is the empty draft")
    XCTAssertFalse(recall.recalling)
    XCTAssertNil(recall.arrow(up: false, text: "", messages: history), "Down outside recall moves the cursor")
  }
  func testArrowsMoveTheCursorInADraftOrAfterTheRecalledTextIsEdited() {
    var recall = PromptRecall()
    XCTAssertNil(recall.arrow(up: true, text: "My draft", messages: { ["Earlier"] }), "A draft is never replaced")
    XCTAssertNil(recall.arrow(up: true, text: "", messages: { [] }), "Nothing to recall")
    XCTAssertEqual(recall.arrow(up: true, text: "", messages: { ["Earlier", "Older"] }), "Earlier")
    XCTAssertNil(recall.arrow(up: true, text: "Earlier, edited", messages: { ["Earlier", "Older"] }), "Editing keeps the text and ends recall")
    XCTAssertFalse(recall.recalling)
  }
  func testOnlyPlainArrowsOutsideCompositionRecall() {
    XCTAssertEqual(ComposerUITextView.recallArrow(.keyboardUpArrow, [], composing: false), true)
    XCTAssertEqual(ComposerUITextView.recallArrow(.keyboardDownArrow, [], composing: false), false)
    XCTAssertNil(ComposerUITextView.recallArrow(.keyboardUpArrow, .shift, composing: false), "Shift-Up selects")
    XCTAssertNil(ComposerUITextView.recallArrow(.keyboardUpArrow, .command, composing: false), "Cmd-Up jumps")
    XCTAssertNil(ComposerUITextView.recallArrow(.keyboardUpArrow, [], composing: true), "Arrows pick a candidate while composing")
    XCTAssertNil(ComposerUITextView.recallArrow(.keyboardLeftArrow, [], composing: false))
  }
  func testRecallCannotChangeADraftWhoseSendIsInFlight() throws {
    let store = AppStore()
    store.selectedBotId = "ranch"
    store.draftReady = true
    store.draft = Draft(text: "Sent words")
    store.pendings["ranch"] = PendingSubmission(requestId: "r1", botId: "ranch", text: "Sent words", attachments: [],
      reviewedInterruption: false, draftBaseRevision: 0)
    store.sendingRequests[store.selectedBotId ?? "bot"] = "test-request"
    XCTAssertTrue(store.sendingDraft)
    store.editComposer { $0.text = "Recalled words" }
    XCTAssertEqual(store.draft.text, "Sent words", "The sent copy stays as it was sent")
  }

  // MARK: Composer focus & hit target
  func testComposerFocusSyncIgnoresStaleBindingUpdatesAfterUIKitFocusOrBlur() {
    var sync = ComposerTextView.FocusSync()
    // Initial render while unfocused does nothing.
    XCTAssertEqual(sync.update(binding: false, editable: true, isFirstResponder: false), .none)
    // User taps the text view directly: UIKit becomes first responder before SwiftUI flushes focused = true.
    sync.didBeginEditing()
    let tapGeneration = sync.generation
    // An intermediate updateUIView carrying stale focused = false must NOT resign first responder.
    XCTAssertEqual(sync.update(binding: false, editable: true, isFirstResponder: true), .none)
    // Once SwiftUI flushes focused = true, it syncs lastBinding without touching first responder.
    XCTAssertEqual(sync.update(binding: true, editable: true, isFirstResponder: true), .none)
    XCTAssertEqual(sync.lastBinding, true)
    XCTAssertEqual(sync.generation, tapGeneration)

    // User dismisses keyboard via UIKit (e.g. interactive scroll) before SwiftUI flushes focused = false.
    sync.didEndEditing()
    // A stale updateUIView carrying focused = true must NOT re-open the keyboard.
    XCTAssertEqual(sync.update(binding: true, editable: true, isFirstResponder: false), .none)
    // Once SwiftUI flushes focused = false, lastBinding updates cleanly.
    XCTAssertEqual(sync.update(binding: false, editable: true, isFirstResponder: false), .none)
    XCTAssertEqual(sync.lastBinding, false)

    // Programmatic focus and blur still dispatch with advancing generations.
    guard case .focus(let focusGen) = sync.update(binding: true, editable: true, isFirstResponder: false) else {
      return XCTFail("Programmatic focused = true should request focus")
    }
    XCTAssertGreaterThan(focusGen, tapGeneration)
    XCTAssertEqual(sync.update(binding: true, editable: true, isFirstResponder: true), .none)
    guard case .blur(let blurGen) = sync.update(binding: false, editable: true, isFirstResponder: true) else {
      return XCTFail("Programmatic focused = false should request blur")
    }
    XCTAssertGreaterThan(blurGen, focusGen)
  }
  func testComposerFocusSyncAppliesPendingFocusOnceEditable() {
    var sync = ComposerTextView.FocusSync()
    // Programmatic focus requested while draft is still loading (editable == false).
    XCTAssertEqual(sync.update(binding: true, editable: false, isFirstResponder: false), .none)
    XCTAssertTrue(sync.pendingFocus)
    // Once draft finishes loading (editable == true), pending focus fires without needing another toggle.
    guard case .focus = sync.update(binding: true, editable: true, isFirstResponder: false) else {
      return XCTFail("Pending focus should fire as soon as the composer becomes editable")
    }
    XCTAssertFalse(sync.pendingFocus)
  }
  func testComposerHeightKeepsFullTouchTargetAndGrowsUntilMaximumLines() {
    let single = ComposerTextView.fittedHeight(fitted: 42.3, line: 20.29, maximumLines: 6)
    XCTAssertEqual(single, 44, "Single-line composer keeps a full 44pt touch target")
    let smallFont = ComposerTextView.fittedHeight(fitted: 36, line: 16, maximumLines: 6)
    XCTAssertEqual(smallFont, 44, "Smaller Dynamic Type still keeps a 44pt touch target")
    let twoLines = ComposerTextView.fittedHeight(fitted: 62.6, line: 20.29, maximumLines: 6)
    XCTAssertEqual(twoLines, 63)
    let clamped = ComposerTextView.fittedHeight(fitted: 300, line: 20.29, maximumLines: 6)
    XCTAssertEqual(clamped, (20.29 * 6 + 22).rounded(.up))
  }

  // MARK: Long paste
  func testPastesOf32KiBOfUTF8BecomeAnAttachment() {
    XCTAssertFalse(LargePaste.attaches(String(repeating: "a", count: 32 * 1024 - 1)))
    XCTAssertTrue(LargePaste.attaches(String(repeating: "a", count: 32 * 1024)))
    // Bytes, not characters: 10,923 euro signs are 32,769 bytes.
    let euros = String(repeating: "€", count: 10_923)
    XCTAssertLessThan(euros.count, LargePaste.threshold)
    XCTAssertTrue(LargePaste.attaches(euros))
  }
  func testALongPasteIsWrittenAsPastedTextInItsOwnFolder() throws {
    let text = String(repeating: "line\n", count: 7_000)
    let first = try LargePaste.file(text), second = try LargePaste.file(text)
    defer { for url in [first, second] { try? FileManager.default.removeItem(at: url.deletingLastPathComponent()) } }
    XCTAssertEqual(first.lastPathComponent, "Pasted text.txt")
    XCTAssertNotEqual(first.deletingLastPathComponent(), second.deletingLastPathComponent(), "Two pastes never collide")
    XCTAssertEqual(try String(contentsOf: first, encoding: .utf8), text)
    if case .failure(let problem) = UploadRules.prepare(name: first.lastPathComponent, mime: "text/plain", size: text.utf8.count) {
      XCTFail("The upload rules refuse a pasted text file: \(problem.message)")
    }
  }

  // MARK: Status dock
  func testDockSortsByUrgencyWhateverOrderStatesArrive() {
    let items = DockItem.items(connectionLost: true, uncertain: true, receiptStatus: "rejected", receiptMessage: nil, receiptTurn: nil,
      interrupted: true, decisions: 2, holdsText: true)
    XCTAssertEqual(items, [.connection, .uncertainSend, .rejected("WildBots did not accept this message. Your draft is saved."),
      .interruptionReview, .decisions(2), .heldText])
    XCTAssertEqual(DockItem.items(connectionLost: false, uncertain: false, receiptStatus: "interrupted", receiptMessage: nil, receiptTurn: nil,
      interrupted: false, decisions: 1, holdsText: false), [.interruptedSubmission, .decisions(1)])
    XCTAssertEqual(DockItem.items(connectionLost: false, uncertain: false, receiptStatus: "accepted", receiptMessage: "ok", receiptTurn: nil,
      interrupted: false, decisions: 0, holdsText: false), [], "A quiet chat shows no dock")
    XCTAssertEqual(DockItem.items(connectionLost: false, uncertain: false, receiptStatus: "rejected", receiptMessage: "Too long", receiptTurn: nil,
      interrupted: false, decisions: 0, holdsText: false), [.rejected("Too long")])
  }
  func testAStopPhraseSaysSoInTheDockOnlyWhenAcceptedWithNoTurn() {
    func items(_ status: String, _ turn: String?, _ message: String? = nil) -> [DockItem] {
      DockItem.items(connectionLost: false, uncertain: false, receiptStatus: status, receiptMessage: message, receiptTurn: turn,
        interrupted: false, decisions: 0, holdsText: false)
    }
    XCTAssertEqual(items("accepted", "none"), [.notAdmitted(DockItem.notAdmittedMessage)])
    XCTAssertEqual(items("accepted", "none", ""), [.notAdmitted(DockItem.notAdmittedMessage)], "An empty message says the same")
    XCTAssertEqual(items("accepted", "none", "Voice chat ended."), [.notAdmitted("Voice chat ended.")])
    for turn in [nil, "started", "queued", "joined", "unknown"] { XCTAssertEqual(items("accepted", turn), [], turn ?? "absent") }
    XCTAssertEqual(items("rejected", "none", "Too long"), [.rejected("Too long")], "A refusal keeps its own wording")
    XCTAssertEqual(DockItem.items(connectionLost: true, uncertain: false, receiptStatus: "accepted", receiptMessage: nil, receiptTurn: "none",
      interrupted: true, decisions: 1, holdsText: false), [.connection, .notAdmitted(DockItem.notAdmittedMessage), .interruptionReview, .decisions(1)])
  }
  func testDecisionsLabelCountsInWords() {
    XCTAssertEqual(DockItem.decisionsLabel(1), "1 thing needs you")
    XCTAssertEqual(DockItem.decisionsLabel(3), "3 things need you")
  }

  // MARK: Undo
  func testUndoReversesOnlyTheLatestChangeOnce() throws {
    let ranch = try bot("ranch")
    var queue = UndoQueue()
    let first = UndoToast.pin(ranch, pinned: true)
    queue.show(first)
    let second = UndoToast.move(ranch, from: "yard", to: "Kitchen")
    queue.show(second)
    XCTAssertNil(queue.undo(first.id), "A replaced toast's undo lapsed")
    queue.expire(first.id)
    XCTAssertEqual(queue.current, second, "An older timer leaves the newer toast")
    XCTAssertEqual(queue.undo(second.id), .move(botId: "ranch", from: "yard"))
    XCTAssertNil(queue.undo(second.id), "Undo runs once")
    XCTAssertNil(queue.current)
    XCTAssertEqual(second.message, "Moved Ranch to Kitchen")
    XCTAssertEqual(UndoToast.move(ranch, from: "yard", to: nil).message, "Removed Ranch from its section")
    XCTAssertEqual(first.announcement, "Pinned Ranch. Undo is available for 5 seconds.")
  }
  func testUndoingAPinPutsTheAssistantBackOnlyIfItIsStillChanged() async throws {
    let store = AppStore()
    let json = #"{"user":{"id":"one","name":"One","email":"one@example.test"},"household":[],"preferences":{"presentation":"simple","theme":"system","favorites":[],"sections":[{"id":"yard","name":"Yard","botIds":[]}],"followBots":[]},"bots":[],"capabilities":{},"connection":{"connected":true},"csrfToken":null}"#
    store.bootstrap = try JSONDecoder().decode(Bootstrap.self, from: Data(json.utf8))
    // Unpinned from home; Undo pins it again.
    await store.undo(.pin(botId: "ranch", pinned: false))
    XCTAssertEqual(store.homePreferences?.favorites, ["ranch"])
    // Pinned from home, but already unpinned elsewhere: nothing to reverse.
    store.discardPreferenceChanges()
    await store.undo(.pin(botId: "ranch", pinned: true))
    XCTAssertEqual(store.homePreferences?.favorites, [])
    await store.undo(.move(botId: "ranch", from: "yard"))
    XCTAssertEqual(store.homeSectionId(of: "ranch"), "yard")
    XCTAssertEqual(store.homeSectionName("yard"), "Yard")
  }

  private func undoStore(_ server: FakeServer) throws -> AppStore {
    let store = AppStore(); store.api = server.api()
    let json = ##"{"user":{"id":"undo-\##(UUID().uuidString)","name":"One","email":"one@example.test"},"household":[],"preferences":{"presentation":"simple","theme":"system","favorites":[],"sections":[],"followBots":[]},"bots":[],"capabilities":{},"connection":{"connected":true},"csrfToken":null}"##
    store.bootstrap = try JSONDecoder().decode(Bootstrap.self, from: Data(json.utf8))
    return store
  }
  private func task(_ status: String, revision: Int?) throws -> TodayNativeTask {
    let number = revision.map { ",\"revision\":\($0)" } ?? ""
    return try JSONDecoder().decode(TodayNativeTask.self, from: Data(##"{"id":"t","botId":"b","title":"Fix the gate","status":"\##(status)"\##(number)}"##.utf8))
  }
  private func changes(_ server: FakeServer) throws -> [NSDictionary] {
    try zip(server.requests, server.bodies).filter { $0.0.httpMethod == "PATCH" }.map {
      try XCTUnwrap(JSONSerialization.jsonObject(with: $0.1) as? NSDictionary)
    }
  }

  func testUndoingMarkDoneReopensAndPutsTheEarlierStatusBack() async throws {
    let server = FakeServer()
    server.reply = .init(body: ##"{"task":{"id":"t","botId":"b","title":"Fix the gate","status":"working","revision":8}}"##)
    let store = try undoStore(server)
    let toast = try XCTUnwrap(UndoToast.markedDone(try task("needs_input", revision: 6), done: try task("done", revision: 7)))
    XCTAssertEqual(toast.message, "Marked done: Fix the gate")
    let failure = await store.undo(toast.change)
    XCTAssertNil(failure)
    XCTAssertEqual(try changes(server), [["revision": 7, "reopen": true], ["revision": 8, "status": "needs_input"]])
    XCTAssertNil(UndoToast.markedDone(try task("working", revision: 1), done: try task("done", revision: nil)))
  }
  func testUndoLeavesATaskSomeoneElseChangedAloneAndSaysSo() async throws {
    let server = FakeServer()
    server.reply = .init(status: 409, body: ##"{"error":"This task changed. Review the latest version."}"##)
    let failure = await (try undoStore(server)).undo(.markedDone(path: "/tasks/t", revision: 7, status: "needs_input"))
    XCTAssertEqual(failure, "Couldn’t undo. This task changed. Review the latest version.")
    XCTAssertEqual(try changes(server).count, 1)
  }
  func testUndoingARemovedSavedItemSavesItAgainOrSaysTheOriginalIsGone() async throws {
    let item = SavedItem(id: "s", botId: "b", kind: "session", sessionId: "chat", messageId: "m", offset: 200, title: "Soup recipe", createdAt: "2026-12-01T00:00:00Z")
    let server = FakeServer()
    server.reply = .init(body: ##"{"id":"s2","botId":"b","kind":"session","title":"Soup recipe","createdAt":"2026-12-01T00:00:00Z"}"##)
    let store = try undoStore(server)
    let saved = await store.undo(.removedSaved(item))
    XCTAssertNil(saved)
    XCTAssertEqual(server.lastRequest?.url?.path, "/api/saved")
    XCTAssertEqual(try server.lastJSON() as NSDictionary,
      ["botId": "b", "kind": "session", "sessionId": "chat", "messageId": "m", "title": "Soup recipe"],
      "The server finds the message again, so a stale page number is not sent")
    server.reply = .init(status: 404, body: ##"{"error":"The saved reply is no longer in this history page."}"##)
    let failure = await store.undo(.removedSaved(item))
    XCTAssertEqual(failure, "Couldn’t restore “Soup recipe”. The saved reply is no longer in this history page.")
  }

  // MARK: Errors, links and the brief time
  func testAnErrorBannerOutsideAChatIsSaidOncePerMessage() async throws {
    let store = AppStore()
    var said: [String] = []
    store.announce = { said.append($0) }
    let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
    let window = UIWindow(windowScene: scene)
    let host = UIHostingController(rootView: ErrorBanner(message: "Couldn’t save the task.").appStore(store))
    window.rootViewController = host
    window.isHidden = false
    defer { window.isHidden = true }
    try await until { said == ["Couldn’t save the task."] }
    host.rootView = ErrorBanner(message: "The task changed.").appStore(store)
    try await until { said == ["Couldn’t save the task.", "The task changed."] }
  }
  func testReplyLinksCallAfterAskingOpenAppPagesAndLeaveTheRestToTheSystem() throws {
    let origin = try XCTUnwrap(URL(string: "https://home.example.test"))
    func link(_ value: String) throws -> ReplyLink { ReplyLink.of(try XCTUnwrap(URL(string: value)), origin: origin) }
    XCTAssertEqual(try link("tel:+1-555-0100"), .call(number: "+1-555-0100"))
    XCTAssertEqual(try link("tel:%2B1%20555%200100"), .call(number: "+1 555 0100"))
    XCTAssertEqual(try link("/?view=today"), .inApp("/?view=today"))
    XCTAssertEqual(try link("?bot=ranch&routine=r1"), .inApp("/?bot=ranch&routine=r1"))
    XCTAssertEqual(try link("https://home.example.test/?view=outputs"), .inApp("/?view=outputs"))
    XCTAssertEqual(try link("https://elsewhere.example.test/?view=today"), .system)
    XCTAssertEqual(try link("https://home.example.test/help"), .system)
    XCTAssertEqual(try link("mailto:a@example.test"), .system)
    XCTAssertEqual(try link("/home/assistant/notes.md"), .none)
    XCTAssertEqual(try link("#heading"), .none, "No heading has an address on either client")
    XCTAssertEqual(try link("javascript:alert(1)"), .none)
  }
  func testReferenceLinksAndFootnotesResolveAcrossTheReply() {
    XCTAssertEqual(
      MarkdownReferences.resolve("Call [the plumber][1] or [Ann][].\n\n[1]: tel:5550100\n[ann]: <https://example.test/a b> \"Ann\""),
      "Call [the plumber](<tel:5550100>) or [Ann](<https://example.test/a b>).\n\n\n")
    XCTAssertEqual(
      MarkdownReferences.resolve("Water early[^b] and often[^a].\n\n[^a]: Twice a week.\n[^b]: Before nine,\n    says [the almanac][al].\n[^unused]: Never shown.\n\n[al]: https://example.test"),
      "Water early¹ and often².\n\n---\n\n1. Before nine,\n   says [the almanac](<https://example.test>).\n2. Twice a week.")
    let code = "Use `[x][1]`.\n\n```\n[x][1]\n[1]: not a definition\n```"
    XCTAssertEqual(MarkdownReferences.resolve(code), code)
    XCTAssertEqual(MarkdownReferences.resolve("[1]: https://example.test\n[inline](https://kept.test) and [other]"),
      "\n[inline](https://kept.test) and [other]")
    let indented = "Uses [x][1].\n\n    let x = arr[1]\n\n    let y = arr[1]\n\n[1]: https://example.test"
    XCTAssertEqual(MarkdownReferences.resolve(indented),
      "Uses [x](<https://example.test>).\n\n    let x = arr[1]\n\n    let y = arr[1]\n\n", "Indented code stays as written")
    XCTAssertEqual(MarkdownReferences.resolve("- Call\n\n    [Ann][1]\n\n[1]: tel:5550100"),
      "- Call\n\n    [Ann](<tel:5550100>)\n\n", "Inside a list the same indent continues the item")
    XCTAssertEqual(MarkdownReferences.resolve("See [1].\n\n## Sources\n[1]: https://example.test"),
      "See [1](<https://example.test>).\n\n## Sources\n", "A definition may follow a heading at once")
    // Code stays as written after a list has ended, whatever ended it, and four spaces past an item's own text.
    let link = "[1]: https://example.test"
    for (source, resolved) in [
      ("- Step 1\n\n\(link)\n\n    let x = arr[1]", "- Step 1\n\n\n\n    let x = arr[1]"),
      ("- Step 1\n\n```\nfoo\n```\n\n    let x = arr[1]\n\n\(link)", "- Step 1\n\n```\nfoo\n```\n\n    let x = arr[1]\n\n"),
      ("See [1].\n\n- - -\n\n    let x = arr[1]\n\n\(link)", "See [1](<https://example.test>).\n\n- - -\n\n    let x = arr[1]\n\n"),
      ("- Item\n\n        let x = arr[1]\n\n\(link)", "- Item\n\n        let x = arr[1]\n\n"),
      ("- One\n  - Two\n\n      More on [1]\n\n\(link)", "- One\n  - Two\n\n      More on [1](<https://example.test>)\n\n"),
      ("1. One\nstill one\n\n    More on [1]\n\n\(link)", "1. One\nstill one\n\n    More on [1](<https://example.test>)\n\n"),
    ] { XCTAssertEqual(MarkdownReferences.resolve(source), resolved, source) }
    let plain = "Reading [1]: no definition here."
    XCTAssertEqual(MarkdownReferences.resolve(plain), plain)
    guard case .paragraph(let text) = Markdown.parse("See [the guide][g].\n\n[g]: https://example.test/g").first else {
      return XCTFail("Expected one paragraph")
    }
    XCTAssertEqual(Markdown.attributed(text).runs.compactMap(\.link), [URL(string: "https://example.test/g")])
  }
  func testAPickedTimeIsSavedOnceAfterItRestsOrWhenTheScreenCloses() async throws {
    let picked = PickedTime()
    var sent: [String] = []
    picked.choose("07:00", after: .seconds(60)) { sent.append($0) }
    picked.choose("07:30", after: .seconds(60)) { sent.append($0) }
    XCTAssertEqual(picked.value, "07:30", "The wheel shows the choice before it is saved")
    XCTAssertEqual(sent, [])
    await picked.flush()?.value
    XCTAssertEqual(sent, ["07:30"])
    XCTAssertNil(picked.value)
    await picked.flush()?.value
    XCTAssertEqual(sent, ["07:30"], "Closing again sends nothing more")
    picked.choose("08:15", after: .milliseconds(20)) { sent.append($0) }
    try await until { sent == ["07:30", "08:15"] }
    picked.choose("09:00", after: .seconds(60)) { sent.append($0) }
    let unsent = await picked.take()
    XCTAssertEqual(unsent, "09:00", "Turning the brief off carries the time not yet sent")
    XCTAssertNil(picked.value)
    await picked.flush()?.value
    XCTAssertEqual(sent, ["07:30", "08:15"], "It is not sent a second time on its own")
  }
  /// The later of two saves at once could be the older one, turning a brief back on.
  func testAnotherChangeWaitsForAPickedTimeAlreadyOnItsWay() async throws {
    let picked = PickedTime()
    var order: [String] = []
    var answer: CheckedContinuation<Void, Never>?
    picked.choose("08:15", after: .seconds(60)) { time in
      await withCheckedContinuation { answer = $0 }
      order.append(time)
    }
    picked.flush()
    let change = Task {
      let unsent = await picked.take()
      order.append("off")
      return unsent
    }
    try await until { answer != nil }
    XCTAssertEqual(order, [], "The change waits while the time is still being saved")
    answer?.resume()
    let unsent = await change.value
    XCTAssertNil(unsent)
    XCTAssertEqual(order, ["08:15", "off"])
  }

  // MARK: Group chats
  private let members = [
    GroupMember(member_id: "ranch", profile: "ranch", handle: "ranch", display_name: "Ranch hand"),
    GroupMember(member_id: "kitchen", profile: "kitchen", handle: "kitchen", display_name: "Kitchen companion"),
    GroupMember(member_id: "planner", profile: "planner", handle: "planner", display_name: "Meal planner"),
  ]
  func testAMentionIsTheAtWordEndingTheDraft() {
    XCTAssertEqual(GroupMentions.query(in: "@"), "")
    XCTAssertEqual(GroupMentions.query(in: "Ask @kit"), "kit")
    XCTAssertNil(GroupMentions.query(in: "Ask @kitchen about it"), "The mention was finished")
    XCTAssertNil(GroupMentions.query(in: "mail me@example"), "An address is not a mention")
    XCTAssertNil(GroupMentions.query(in: "No mention"))
  }
  func testSuggestionsMatchHandlesFirstThenNames() {
    XCTAssertEqual(GroupMentions.suggestions(for: "", members: members).map(\.handle), ["ranch", "kitchen", "planner"])
    XCTAssertEqual(GroupMentions.suggestions(for: "K", members: members).map(\.handle), ["kitchen"])
    XCTAssertEqual(GroupMentions.suggestions(for: "meal", members: members).map(\.handle), ["planner"], "Display names match by word")
    XCTAssertEqual(GroupMentions.suggestions(for: "companion", members: members).map(\.handle), ["kitchen"])
    XCTAssertEqual(GroupMentions.suggestions(for: "ranch", members: members).map(\.handle), ["ranch"], "Exact handle match stays in suggestions, matching the web")
  }
  func testChoosingASuggestionCompletesTheMention() {
    XCTAssertEqual(GroupMentions.insert(members[1], into: "Ask @kit"), "Ask @kitchen ")
    XCTAssertEqual(GroupMentions.insert(members[1], into: "@"), "@kitchen ")
    XCTAssertEqual(GroupMentions.insert(members[0], into: "Hello"), "Hello @ranch ")
    XCTAssertEqual(GroupMentions.insert(members[0], into: ""), "@ranch ")
  }
  func testHumanMessagesNameTheirSenderAndOlderServersStillDecode() throws {
    func event(_ sender: String) throws -> GroupEvent {
      let json = #"{"event_id":"e","seq":1,"kind":"message.user","created_at":1,"payload":{"text":"hi"}\#(sender)}"#
      return try JSONDecoder().decode(GroupEvent.self, from: Data(json.utf8))
    }
    XCTAssertEqual(GroupConversationView.memberName(try event(#","sender":{"id":"u","name":"Kim"}"#)), "Kim")
    XCTAssertEqual(GroupConversationView.memberName(try event("")), "Household member")
    XCTAssertNil(try event(#","sender":"Kim""#).sender, "A sender of another shape is left out, not fatal")
    XCTAssertEqual(GroupConversationView.memberName(try event(#","sender":{"id":"u","name":" "}"#)), "Household member")
  }
  func testAnyNoticeForThisRoomLoadsIncludingAStatusOnlyChange() {
    let notice = GroupNotice.parse(event: "group", data: #"{"roomId":"r1","latestSeq":7}"#)
    XCTAssertEqual(notice, GroupNotice(roomId: "r1", latestSeq: 7))
    XCTAssertTrue(GroupNotice.news(notice, room: "r1"))
    // The server also announces driver status changes, such as a decision becoming pending, at the
    // latest sequence already loaded, or 0 in a room with no events yet.
    XCTAssertTrue(GroupNotice.news(GroupNotice(roomId: "r1", latestSeq: 0), room: "r1"), "A status-only change")
    XCTAssertFalse(GroupNotice.news(notice, room: "r2"), "Another room")
    XCTAssertFalse(GroupNotice.news(GroupNotice(roomId: "r1", latestSeq: -1), room: "r1"), "Not a valid notice")
    XCTAssertNil(GroupNotice.parse(event: "", data: "roster"), "Roster notices share the stream")
    XCTAssertNil(GroupNotice.parse(event: "group", data: "{bad"))
  }
  func testGroupFallbackPollIsSlowNowThatTheServerAnnouncesChanges() {
    XCTAssertEqual(GroupConversationView.fallbackInterval, .seconds(30))
  }

  // MARK: Badge
  func testBadgeCountsEachUnreadOrDecidingAssistantOnce() throws {
    let bots = try [bot("a", unread: true), bot("b", activity: "waiting"), bot("c", activity: "blocked", unread: true),
      bot("d", activity: "working"), bot("e")]
    XCTAssertEqual(AppBadge.count(bots: bots, unread: { $0.unread == true }, deciding: { AppBadge.deciding($0.activity) }), 3)
    XCTAssertEqual(AppBadge.count(bots: [], unread: { _ in true }, deciding: { _ in true }), 0)
  }
  func testStoreBadgeUsesHomesUnreadRuleAndClearsWhenSignedOut() throws {
    let store = AppStore()
    let json = #"{"user":{"id":"one","name":"One","email":"one@example.test"},"household":[],"preferences":{"presentation":"simple","theme":"system","favorites":[],"sections":[],"followBots":[]},"bots":[{"id":"a","name":"A","model":"m","shared":true,"activity":"idle","unread":true,"lastMessage":{"text":"x","at":"2026-10-01T12:00:00Z"}},{"id":"b","name":"B","model":"m","shared":true,"activity":"waiting"},{"id":"c","name":"C","model":"m","shared":true,"activity":"idle"}],"capabilities":{},"connection":{"connected":true},"csrfToken":null}"#
    store.bootstrap = try JSONDecoder().decode(Bootstrap.self, from: Data(json.utf8))
    XCTAssertEqual(store.badgeCount, 2)
    store.sessionExpired = true
    XCTAssertEqual(store.badgeCount, 0)
  }

  // MARK: Native desktop
  func testViewerPageCarriesTheTicketOnlyInItsFragment() throws {
    let base = URL(string: "https://agentui.example.test")!
    let url = try XCTUnwrap(DesktopLink.pageURL(base: base, path: "/api/computer/desktop/ws?ticket=abc_-123", control: false))
    XCTAssertEqual(url.absoluteString, "https://agentui.example.test/native/computer#path=%2Fapi%2Fcomputer%2Fdesktop%2Fws%3Fticket%3Dabc_-123&control=0")
    XCTAssertNil(url.query, "Nothing about the ticket reaches the server's logs")
    XCTAssertEqual(DesktopLink.fragment(path: "/p", control: true), "path=%2Fp&control=1")
    XCTAssertEqual(DesktopLink.fragment(path: "/p", control: false, trackpad: true), "path=%2Fp&control=0&trackpad=1")
    XCTAssertEqual(DesktopWebView.literal("a'b\"c</script>"), #""a'b\"c<\/script>""#)
  }
  /// The ? sheet says what the web's help says, in the app's own words for its controls.
  func testComputerHelpMatchesTheWebHelpSource() throws {
    struct Help: Decodable {
      struct Item: Decodable { var title: String; var symbol: String; var ios: String }
      struct Section: Decodable { var title: String; var items: [Item] }
      var title: String
      var sections: [Section]
    }
    let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .appendingPathComponent("../../src/shared/computer-help.json").standardizedFileURL
    let web = try JSONDecoder().decode(Help.self, from: Data(contentsOf: url))
    XCTAssertEqual(ComputerHelp.title, web.title)
    XCTAssertEqual(ComputerHelp.sections, web.sections.map { section in
      ComputerHelp.Section(title: section.title, items: section.items.map { ComputerHelp.Item(title: $0.title, symbol: $0.symbol, detail: $0.ios) })
    })
    for item in ComputerHelp.sections.flatMap(\.items) { XCTAssertNotNil(UIImage(systemName: item.symbol), item.symbol) }
    let copy = try XCTUnwrap(ComputerHelp.sections(device: "iPad").flatMap(\.items).first { $0.title == "Copy and paste" })
    XCTAssertTrue(copy.detail.contains("Copy to iPad and Paste from iPad"), copy.detail)
  }
  func testBridgeCallsNameOnlyTheViewCommandsThePageKnows() {
    XCTAssertEqual(DesktopTyping.ViewCommand.allCases.map(\.rawValue), ["recenter", "resetZoom"])
  }
  /// The screen waits this long for the page to connect with a ticket before getting a fresh one.
  func testThePageHasUntilItsTicketExpiresToConnect() {
    let now = Date(timeIntervalSince1970: 1_000_000)
    func ticket(_ offset: TimeInterval) -> DesktopTicket {
      DesktopTicket(path: "/p", expiresAt: ISO8601DateFormatter().string(from: now.addingTimeInterval(offset)), viewerId: nil)
    }
    XCTAssertEqual(DesktopLink.connectWait(ticket(30), now: now), .seconds(30))
    XCTAssertEqual(DesktopLink.connectWait(ticket(0.5), now: now), .seconds(1), "At least a second, even close to expiry")
    XCTAssertEqual(DesktopLink.connectWait(ticket(-5), now: now), .seconds(1), "An expired ticket is replaced after a second")
    XCTAssertNil(DesktopLink.connectWait(DesktopTicket(path: "/p", expiresAt: "soon", viewerId: nil), now: now))
  }
  func testReconnectsBackOffThenStopForAManualReconnect() {
    XCTAssertEqual((0..<6).map { DesktopLink.retryDelay(attempt: $0) }, [.seconds(1), .seconds(2), .seconds(4), .seconds(8), .seconds(8), nil])
  }
  func testControlFollowsTheServersOwnerAndTakeOverRespectsAnotherMember() throws {
    func status(_ control: String, available: Bool = true) throws -> ComputerStatus {
      try JSONDecoder().decode(ComputerStatus.self, from: Data(#"{"available":\#(available),"control":\#(control)}"#.utf8))
    }
    XCTAssertTrue(DesktopLink.controlling(try status(#"{"kind":"human","mine":true}"#)))
    XCTAssertFalse(DesktopLink.controlling(try status(#"{"kind":"human","mine":false,"name":"Kim"}"#)))
    XCTAssertFalse(DesktopLink.controlling(nil))
    XCTAssertTrue(DesktopLink.canTake(try status(#"{"kind":"bot","name":"Ranch"}"#)), "Taking over from an assistant pauses it")
    XCTAssertTrue(DesktopLink.canTake(try status(#"{"kind":"idle"}"#)))
    XCTAssertEqual(DesktopLink.heldBy(try status(#"{"kind":"human","mine":false,"name":"Kim"}"#)), "Kim",
      "Another member's desktop is only taken after asking")
    XCTAssertNil(DesktopLink.heldBy(try status(#"{"kind":"human","mine":true}"#)))
    XCTAssertNil(DesktopLink.heldBy(try status(#"{"kind":"bot","name":"Ranch"}"#)))
    XCTAssertFalse(DesktopLink.controlling(try status(#"{"kind":"human","mine":true,"viewerId":"b"}"#), viewerId: "a"))
    XCTAssertTrue(DesktopLink.controlling(try status(#"{"kind":"human","mine":true,"viewerId":"a"}"#), viewerId: "a"))
    XCTAssertFalse(DesktopLink.canTake(try status(#"{"kind":"idle"}"#, available: false)))
  }
  func testViewerNavigatesOnlyToTheServersViewerPage() {
    let base = URL(string: "https://agentui.example.test")!
    XCTAssertTrue(DesktopLink.allows(URL(string: "https://agentui.example.test/native/computer#path=x")!, base: base))
    XCTAssertFalse(DesktopLink.allows(URL(string: "https://agentui.example.test/settings")!, base: base))
    XCTAssertFalse(DesktopLink.allows(URL(string: "https://evil.example.test/native/computer")!, base: base))
    XCTAssertFalse(DesktopLink.allows(URL(string: "http://agentui.example.test/native/computer")!, base: base))
    XCTAssertTrue(DesktopLink.allows(URL(string: "about:blank")!, base: base))
    XCTAssertFalse(DesktopLink.allows(URL(string: "about:srcdoc")!, base: base), "Only the blank page a web view starts on")
    XCTAssertFalse(DesktopLink.allows(URL(string: "about:blank#x")!, base: base))
  }

  // MARK: Search, switcher, sheets and pickers
  func testSavedReplyNeedsBothTheAssistantAndItsCurrentSessionForLiveNavigation() throws {
    let bots = [try bot("ranch", session: "current")]
    var item = SavedItem(id: "id", botId: "ranch", kind: "session", sessionId: "current",
      messageId: "message", title: "North fence", createdAt: "")
    XCTAssertEqual(DiscoveryView.liveMessage(item, bots: bots), "message")
    item.botId = "other"
    XCTAssertNil(DiscoveryView.liveMessage(item, bots: bots))
    item.botId = "ranch"
    item.sessionId = "archive"
    XCTAssertNil(DiscoveryView.liveMessage(item, bots: bots))
    item.sessionId = "current"
    item.kind = "routine"
    XCTAssertNil(DiscoveryView.liveMessage(item, bots: bots))
    item.kind = "session"
    item.messageId = nil
    XCTAssertNil(DiscoveryView.liveMessage(item, bots: bots))
  }
  func testOnlyHitsInTheAssistantsCurrentSessionOpenTheLiveChat() throws {
    func hit(_ session: String, message: String? = "m1", routine: String? = nil) throws -> SearchHit {
      var fields = #""botId":"ranch","botName":"Ranch","sessionId":"\#(session)","title":"t","snippet":"s""#
      if let message { fields += #","messageId":"\#(message)""# }
      if let routine { fields += #","routineId":"\#(routine)""# }
      return try JSONDecoder().decode(SearchHit.self, from: Data("{\(fields)}".utf8))
    }
    let bots = [try bot("ranch", session: "live")]
    XCTAssertEqual(DiscoveryView.liveMessage(try hit("live"), bots: bots), "m1")
    XCTAssertNil(DiscoveryView.liveMessage(try hit("old"), bots: bots), "Another session opens its history")
    XCTAssertNil(DiscoveryView.liveMessage(try hit("live", message: nil), bots: bots))
    XCTAssertNil(DiscoveryView.liveMessage(try hit("live", routine: "r"), bots: bots))
    XCTAssertNil(DiscoveryView.liveMessage(try hit("live"), bots: [try bot("ranch")]), "No known session is never live")
    XCTAssertEqual(DiscoveryView.minimumQuery, 2)
    XCTAssertEqual(DiscoveryView.searchDelay, .milliseconds(300))
    XCTAssertEqual(DiscoveryView.resultsAnnouncement(1), "1 result")
  }
  func testQuickSwitcherListsPinnedAssistantsFirstThenGroupChatsThenMatchingViews() throws {
    let bots = try [bot("alpha"), bot("kitchen"), bot("ranch")]
    let rooms = [room("quiet", "Quiet room"), room("supper", "Supper planning", at: "2026-10-31T10:00:00Z")]
    let all = QuickSwitch.entries(query: "", bots: bots, pinned: ["ranch", "kitchen"], rooms: rooms)
    XCTAssertEqual(all.map(\.target), [.bot("ranch"), .bot("kitchen"), .bot("alpha"), .room("supper"), .room("quiet"), .today, .search, .outputs, .lists, .usage, .settings])
    XCTAssertEqual(QuickSwitch.entries(query: "kit", bots: bots, pinned: []).map(\.target), [.bot("kitchen")])
    XCTAssertEqual(QuickSwitch.entries(query: "supper", bots: bots, pinned: [], rooms: rooms).map(\.target), [.room("supper")])
    XCTAssertEqual(QuickSwitch.entries(query: "settings", bots: bots, pinned: []).map(\.target), [.settings])
    XCTAssertEqual(QuickSwitch.entries(query: "usage", bots: bots, pinned: []).map(\.target), [.usage])
    XCTAssertEqual(QuickSwitch.entries(query: "zzz", bots: bots, pinned: []), [])
  }
  // MARK: Group chats on home
  private func room(_ id: String, _ name: String, at: String? = nil, text: String = "Hello", author: String = "Planner") -> GroupRoom {
    GroupRoom(room_id: id, name: name, members: members, latest: at.map { GroupLatest(text: text, at: $0, author: author) })
  }
  func testRoomsFollowTheAssistantsNewestMessageFirstAndQuietRoomsKeepTheirOrder() {
    let rooms = [room("quiet-a", "A"), room("old", "Old", at: "2026-10-01T10:00:00Z"), room("quiet-b", "B"), room("new", "New", at: "2026-10-30T10:00:00Z"), room("same", "Same", at: "2026-10-01T10:00:00Z")]
    XCTAssertEqual(GroupRows.ordered(rooms).map(\.id), ["new", "old", "same", "quiet-a", "quiet-b"])
    XCTAssertEqual(GroupRows.ordered(GroupRows.ordered(rooms)).map(\.id), ["new", "old", "same", "quiet-a", "quiet-b"], "Ordering twice changes nothing")
  }
  func testARowPreviewNamesTheLastSpeakerOrSaysNobodySpoke() {
    XCTAssertEqual(GroupRows.preview(room("a", "A", at: "2026-10-01T10:00:00Z", text: "The smoker is free.", author: "You")), "You: The smoker is free.")
    XCTAssertEqual(GroupRows.preview(room("b", "B")), "No messages yet")
    XCTAssertEqual(GroupRows.preview(room("c", "C", at: "2026-10-01T10:00:00Z", text: "")), "No messages yet")
  }
  func testAClusterShowsAtMostThreeFacesAndMembersInWords() throws {
    let big = GroupRoom(room_id: "big", name: "Big", members: members + [GroupMember(member_id: "garden", profile: "garden", handle: "garden", display_name: "Gardener")])
    let faces = GroupRows.faces(big, bots: try [bot("ranch")])
    XCTAssertEqual(faces.map(\.id), ["ranch", "kitchen", "planner"])
    XCTAssertEqual(faces.map { $0.bot?.id }, ["ranch", nil, nil], "A member this person cannot see keeps its place, as an initial")
    XCTAssertEqual(GroupRows.memberNames(room("a", "A")), "Ranch hand, Kitchen companion and Meal planner")
    XCTAssertEqual(GroupRows.memberNames(GroupRoom(room_id: "p", name: "P", members: Array(members.prefix(2)))), "Ranch hand and Kitchen companion")
  }
  func testHomeOffersANewGroupOnlyWhereTheServerHostsThemAndTwoAssistantsExist() throws {
    let two = try [bot("ranch"), bot("kitchen")]
    func catalog(supported: Bool = true, canSend: Bool = true, reason: String? = nil) -> GroupCatalog { GroupCatalog(supported: supported, canSend: canSend, reason: reason, rooms: []) }
    XCTAssertTrue(GroupRows.canCreate(catalog(), bots: two, pending: false))
    XCTAssertFalse(GroupRows.canCreate(catalog(), bots: [two[0]], pending: false), "One assistant cannot make a group")
    XCTAssertFalse(GroupRows.canCreate(catalog(supported: false), bots: two, pending: false))
    XCTAssertFalse(GroupRows.canCreate(nil, bots: two, pending: false), "Not read yet")
    XCTAssertTrue(GroupRows.canCreate(nil, bots: [], pending: true), "A saved request can always be finished")
    XCTAssertNil(GroupRows.creationHint(catalog(), connected: true))
    XCTAssertEqual(GroupRows.creationHint(catalog(canSend: false, reason: "Coordinator is down."), connected: true), "Coordinator is down.")
    XCTAssertEqual(GroupRows.creationHint(catalog(), connected: false), "Reconnect to the server to make a group chat.")
  }
  func testTheCatalogDecodesEachRoomsNewestMessageAndOlderServersOmitIt() throws {
    let json = #"{"supported":true,"canSend":true,"rooms":[{"room_id":"a","name":"A","members":[],"latest":{"text":"Brisket","at":"2026-10-31T10:00:00.000Z","author":"Planner"}},{"room_id":"b","name":"B","members":[]}]}"#
    let catalog = try JSONDecoder().decode(GroupCatalog.self, from: Data(json.utf8))
    XCTAssertEqual(catalog.rooms.map { $0.latest?.author }, ["Planner", nil])
  }
  func testAShortOptionListIsSegmentedAndALongOneStaysAMenu() {
    XCTAssertTrue(InferenceChoice.segmented(InferenceSettings.speeds.count))
    XCTAssertFalse(InferenceChoice.segmented(InferenceSettings.reasoningLevels.count))
    XCTAssertFalse(InferenceChoice.segmented(1))
  }
  func testSpeedsOfferAutoBeforeFastAndNeverTheFirstTurnOnlyMode() throws {
    // The server's `serviceTiers` is the contract: it answers 400 to any other word, and a
    // first-turn-only "cold" mode is deliberately not offered.
    XCTAssertEqual(InferenceSettings.speeds, ["normal", "auto", "fast", "ultrafast"])
    let auto = try JSONDecoder().decode(InferenceSettings.self, from: Data(#"{"reasoning":"high","speed":"auto"}"#.utf8))
    XCTAssertEqual(auto.speed, "auto")
    XCTAssertTrue(InferenceSettings.speeds.contains(auto.speed), "A saved Auto selects its segment instead of leaving none selected")
  }
  func testAssistantCardSheetFitsItsContent() {
    XCTAssertEqual(FittedSheet.detents(contentHeight: 300, available: 900), [.medium, .large], "Fits in the medium detent")
    XCTAssertEqual(FittedSheet.detents(contentHeight: 600, available: 900), [.height(676), .large], "Its own height")
    XCTAssertEqual(FittedSheet.detents(contentHeight: 900, available: 900), [.large])
    XCTAssertEqual(FittedSheet.detents(contentHeight: nil, available: 900), [.medium, .large], "Unmeasured on iOS 17")
  }
  func testAssistantCardRoleLineAndLastActivity() throws {
    let quiet = try bot("ranch")
    XCTAssertEqual(BotProfileView.roleLine(quiet), "Shared assistant")
    XCTAssertEqual(BotProfileView.lastActivity(quiet, now: Date()), "No messages yet")
    let now = Date(timeIntervalSince1970: 1_790_000_000)
    let recent = try bot("ranch", at: ISO8601DateFormatter().string(from: now.addingTimeInterval(-600)))
    XCTAssertEqual(BotProfileView.lastActivity(recent, now: now), "10 min ago")
  }
}
