import XCTest
@testable import AgentInterface

/// The mobile performance audit's hot paths: what a streamed reply, a chat switch, a Watch publish and
/// a snapshot preview cost, held to the behavior each had before it got cheaper.
@MainActor final class PerformanceAuditTests: NativeContractTestCase {
  private func conversation(_ botId: String, _ messages: [Message] = []) -> Conversation {
    Conversation(botId: botId, messages: messages, activity: Activity(state: .idle), files: [])
  }

  // MARK: Email draft revisions skip the reply still streaming

  private func emailCard(id: String, body: String) -> String {
    "Here is the draft.\n```agent-ui\n{\"version\":1,\"cards\":[{\"type\":\"email\",\"id\":\"\(id)\",\"title\":\"Reply\",\"body\":\"\(body)\"}]}\n```"
  }

  func testAReplyStillStreamingNeitherRevisesNorIsRevisedUntilItFinishes() {
    let first = Message(id: "m1", role: "assistant", text: emailCard(id: "d1", body: "See you Saturday."))
    let streaming = Message(id: "run-inflight", role: "assistant", text: emailCard(id: "d2__revises__d1", body: "See you Sunday."))
    XCTAssertFalse(DraftDiff.mayHoldCards(streaming))
    XCTAssertTrue(DraftDiff.previousDrafts([first, streaming]).isEmpty, "A live card's lineage waits for the finished reply")
    XCTAssertTrue(DraftDiff.revisions([first, streaming]).isEmpty)
    // The finished reply, under its own ID, revises the earlier draft as before.
    let finished = Message(id: "m2", role: "assistant", text: streaming.text)
    let revisions = DraftDiff.revisions([first, finished])
    XCTAssertEqual(Array(revisions.keys), [DraftDiff.key("m2", "d2__revises__d1")])
    XCTAssertEqual(revisions.values.first?.changes.changed, true)
    // Only an assistant reply with a card fence is parsed at all.
    XCTAssertFalse(DraftDiff.mayHoldCards(Message(id: "u1", role: "user", text: first.text)))
    XCTAssertFalse(DraftDiff.mayHoldCards(Message(id: "m3", role: "assistant", text: "No cards here.")))
  }

  // MARK: Watch publishes read no sign-in they do not need

  private final class Asked {
    var hosts: [String] = []
  }
  @MainActor private final class RecordingTransport: WatchTransport {
    var isSupported = true
    var contexts: [[String: Any]] = []
    func activate(delegate: @escaping @MainActor ([String: Any]) async -> [String: Any]) {}
    func updateApplicationContext(_ context: [String: Any]) { contexts.append(context) }
  }
  private func isolatedDefaults() throws -> UserDefaults {
    let suite = "performance-audit-" + UUID().uuidString
    let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
    addTeardownBlock { UserDefaults().removePersistentDomain(forName: suite) }
    return defaults
  }

  func testTheSavedScopeReadsTheKeychainOnlyForASavedSignInOnItsOwnServer() throws {
    let defaults = try isolatedDefaults()
    let asked = Asked()
    let token: (String) -> String? = { host in asked.hosts.append(host); return "saved-token" }
    let server = try XCTUnwrap(URL(string: "https://ranch.example.test"))
    let scope = AppStore.scope(server: server, userId: "one")
    // Signed out: no saved scope, so no credential is looked up at all.
    var checked = 0
    XCTAssertNil(WatchBridge.credentialBackedSavedScope(defaults: defaults, hasCredential: { _ in checked += 1; return true }))
    XCTAssertEqual(checked, 0)
    // No saved server: nothing to read.
    XCTAssertFalse(WatchBridge.savedCredentialMatches(scope, defaults: defaults, token: token))
    XCTAssertEqual(asked.hosts, [])
    defaults.set(server.absoluteString, forKey: DeviceDefaults.host)
    // Another server's scope never matches, and its Keychain item is not read.
    let other = AppStore.scope(server: try XCTUnwrap(URL(string: "https://other.example.test")), userId: "one")
    XCTAssertFalse(WatchBridge.savedCredentialMatches(other, defaults: defaults, token: token))
    XCTAssertEqual(asked.hosts, [])
    // The saved server with a token and no past expiry matches, as an action client for it would.
    XCTAssertTrue(WatchBridge.savedCredentialMatches(scope, defaults: defaults, token: token))
    XCTAssertEqual(asked.hosts, [server.absoluteString])
    XCTAssertFalse(WatchBridge.savedCredentialMatches(scope, defaults: defaults, token: { _ in nil }), "A signed-out Keychain")
    defaults.set(ServerDate.string(Date(timeIntervalSinceNow: -60)), forKey: DeviceDefaults.expiry(server))
    XCTAssertFalse(WatchBridge.savedCredentialMatches(scope, defaults: defaults, token: token), "An expired sign-in")
    defaults.set(scope, forKey: DeviceDefaults.signedInScope)
    XCTAssertNil(WatchBridge.credentialBackedSavedScope(defaults: defaults))
    defaults.set(ServerDate.string(Date(timeIntervalSinceNow: 3600)), forKey: DeviceDefaults.expiry(server))
    XCTAssertEqual(WatchBridge.credentialBackedSavedScope(defaults: defaults, hasCredential: { candidate in
      WatchBridge.savedCredentialMatches(candidate, defaults: defaults, token: { _ in "saved-token" })
    }), scope)
  }

  func testTheWatchIsSentOnlyWhatChangedAndEverySignOut() throws {
    let transport = RecordingTransport()
    let bridge = WatchBridge(transport: transport, defaults: try isolatedDefaults())
    let now = Date()
    let snapshot = WidgetSnapshot(scope: "scope-one", generatedAt: now, assistants: [
      .init(id: "kitchen", name: "Kitchen", activity: "idle", lastMessage: nil, lastMessageAt: nil, color: nil, pinned: false),
    ])
    bridge.sync(snapshot)
    var later = snapshot
    later.generatedAt = now.addingTimeInterval(30)
    bridge.sync(later)
    XCTAssertEqual(transport.contexts.count, 1, "A poll that changed nothing but the time sends nothing")
    var renewed = snapshot
    renewed.generatedAt = now.addingTimeInterval(WidgetSnapshotStore.rewriteAge + 1)
    bridge.sync(renewed)
    XCTAssertEqual(transport.contexts.count, 2, "Like the widgets, an old copy is renewed")
    var working = renewed
    working.assistants[0].activity = "working"
    bridge.sync(working)
    XCTAssertEqual(transport.contexts.count, 3)
    bridge.sync(nil); bridge.sync(nil)
    XCTAssertEqual(transport.contexts.count, 5, "Every sign-out goes out")
    XCTAssertEqual(transport.contexts.last?[WatchPayload.signedOutKey] as? Bool, true)
    bridge.sync(working)
    XCTAssertEqual(transport.contexts.count, 6, "Signing back in sends the roster again")
    XCTAssertEqual(transport.contexts.last?[WatchPayload.signedOutKey] as? Bool, false)
  }

  // MARK: Each chat keeps its conversation tag

  func testEachChatKeepsItsTagAcrossSwitchesAndAnUnchangedReturnAppliesNothing() async throws {
    let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
    server.addFamilyBot(); server.serveETags()
    value.draft = Draft(text: "", attachments: [], dirty: false)
    await value.refreshBootstrap()
    XCTAssertNotNil(value.knownBot("family"))
    await value.refreshConversation()
    let botTag = try XCTUnwrap(value.appliedConversationTags["bot"])
    await value.select("family")
    XCTAssertNotNil(value.appliedConversationTags["family"], "The chat opened has its own tag")
    XCTAssertEqual(value.appliedConversationTags["bot"], botTag, "Leaving a chat keeps its tag")
    let cached = try XCTUnwrap(value.conversationCache["bot"])
    let back = await observedChanges(of: value) { await value.select("bot") }
    XCTAssertEqual(back["conversation"], 1, "Only the switch to the cached copy; the unchanged read applies nothing")
    XCTAssertEqual(value.conversation, cached)
    XCTAssertEqual(value.appliedConversationTags["bot"], botTag)
    XCTAssertEqual(value.historyStarts["bot"], cached.messages.first?.id,
      "An unchanged 304 return re-anchors historyStarts to the shown page's first message")
    XCTAssertEqual(value.appliedConversationTags["family"] != nil, true, "Returning keeps the other chat's tag too")
    // A local change to the cached copy forgets that chat's tag only.
    var patched = cached; patched.activity.state = .working
    value.conversation = patched
    XCTAssertNil(value.appliedConversationTags["bot"])
    XCTAssertNotNil(value.appliedConversationTags["family"])
    await value.refreshConversation()
    XCTAssertEqual(value.conversation?.activity.state, .idle, "The server's copy replaces the local patch")
    XCTAssertNotNil(value.appliedConversationTags["bot"])
  }

  func testLeavingAChatThatFellOutOfTheRecentListForgetsItsPerChatState() throws {
    let value = AppStore()
    value.widgetSnapshotURL = nil
    value.conversationCache["gone"] = conversation("gone")
    value.conversationCapturedAt["gone"] = Date()
    value.historyStarts["gone"] = "m1"
    value.appliedConversationTags["gone"] = "\"tag\""
    value.forgetEvictedChat("gone")
    XCTAssertNil(value.conversationCache["gone"])
    XCTAssertNil(value.conversationCapturedAt["gone"])
    XCTAssertNil(value.historyStarts["gone"])
    XCTAssertNil(value.appliedConversationTags["gone"])
  }

  // MARK: A streamed reply renders the transcript only

  func testStreamedReplyKeepsSettledTurnsAndReceiptsBeforeAndAfterAnEcho() throws {
    let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
    let activity = Activity(state: .working, runId: "run")
    let saved = ToolCall(id: "read", name: "read_file", arguments: "note", status: "running")
    let finished = ToolCall(id: "read", name: "read_file", status: "completed", result: "Ready")
    var reply = Inflight(
      botId: "bot", message: Message(id: "run-inflight", role: "assistant", text: "Hi"),
      activity: activity, toolCalls: [finished, ToolCall(id: "new", name: "search", status: "completed")])
    value.conversation = Conversation(botId: "bot", messages: [
      Message(id: "first", role: "user", text: "Read"),
      Message(id: "tool", role: "tool", text: "", toolCall: saved),
      Message(id: "answer", role: "assistant", text: "Ready"),
      Message(id: "next", role: "user", text: "Hello"),
    ], activity: activity, files: [])
    value.showLive(reply)
    for echo in [false, true] {
      if echo {
        value.submissions["bot"] = .sending(PendingSubmission(requestId: "echo", botId: "bot",
          text: "Follow up", attachments: [], reviewedInterruption: false))
      }
      let settled = try XCTUnwrap(value.turns.first).messages
      reply.message.text += " there"
      reply.message.reasoning = (reply.message.reasoning ?? "") + "Thinking."
      value.showLive(reply)
      let transcript = try XCTUnwrap(value.transcript)
      XCTAssertEqual(transcript.messages.last?.id, echo ? "echo" : "run-inflight")
      XCTAssertEqual(value.turns, transcript.presentationTurns)
      XCTAssertEqual(value.turns[1].messages.last(where: { $0.role == "assistant" }), reply.message)
      XCTAssertEqual(value.turns.last?.messages.last?.id, "live-new")
      XCTAssertEqual(value.turns[0].messages[1].toolCall?.arguments, "note")
      XCTAssertEqual(value.turns[0].messages[1].toolCall?.result, "Ready")
      // Holding the original buffer alive distinguishes reuse from rebuilding an equal turn.
      settled.withUnsafeBufferPointer { before in
        value.turns[0].messages.withUnsafeBufferPointer { after in
          XCTAssertEqual(before.baseAddress, after.baseAddress)
        }
      }
    }
  }

  func testChangingStreamPresentationRecomputesTheReplyStartAndVisibility() throws {
    let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
    let activity = Activity(state: .working, runId: "run")
    value.conversation = Conversation(botId: "bot", messages: [
      Message(id: "ask", role: "user", text: "Check"),
      Message(id: "result", role: "tool", text: "Ready"),
    ], activity: activity, files: [])
    var reply = Inflight(botId: "bot", message: Message(id: "run-inflight", role: "assistant", text: " ", reasoning: "Plan"),
      activity: activity, toolCalls: [])
    value.showLive(reply)
    XCTAssertNil(value.turns.first?.replyStart)
    reply.message.text += "Ready"
    value.showLive(reply)
    XCTAssertEqual(value.turns.first?.replyStart, "run-inflight")
    reply.message.interim = true
    value.showLive(reply)
    XCTAssertNil(value.turns.first?.replyStart)
    XCTAssertEqual(value.lastVisibleMessageId, "ask")
    reply.message.interim = nil
    reply.message.origin = MessageOrigin(kind: "agent", visibility: "activity")
    value.showLive(reply)
    XCTAssertEqual(value.turns.first?.visibleMessages.map(\.id), ["ask"])
    reply.message.origin = nil
    reply.message.role = "user"
    value.showLive(reply)
    XCTAssertEqual(value.turns.map(\.id), ["ask", "run-inflight"])
    XCTAssertEqual(value.turns, try XCTUnwrap(value.transcript).presentationTurns)
  }

  func testStreamedWordsLeaveTheNarrowConversationReadsAlone() async throws {
    let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
    value.conversation?.activity = Activity(state: .working, runId: "run-one")
    var reply = Inflight(
      botId: "bot", message: Message(id: "run-one-inflight", role: "assistant", text: "Howdy"),
      activity: Activity(state: .working, runId: "run-one"), toolCalls: [])
    value.showLive(reply)
    XCTAssertEqual(value.conversation?.messages.last?.text, "Howdy")
    let placeholder = value.waitingPlaceholder, decisions = value.pendingDecisionCount, last = value.lastVisibleMessageId
    let words = await observedChanges(of: value) {
      for word in [" there", ",", " partner"] {
        reply.message.text += word
        value.showLive(reply)
      }
    }
    XCTAssertEqual(value.conversation?.messages.last?.text, "Howdy there, partner")
    XCTAssertEqual(words["conversation"], 3)
    for narrow in [
      "waitingPlaceholder", "pendingDecisionCount", "lastVisibleMessageId", "replyFiles", "draftRevisions",
      "hasConversation", "conversationBotId", "earlierCount", "conversationSessionId", "lastMessageId",
      "transcriptIsEmpty", "transcriptMessageCount", "attention", "confirmations",
    ] {
      XCTAssertNil(words[narrow], "\(narrow) changed for words alone")
    }
    XCTAssertEqual(value.waitingPlaceholder, placeholder)
    XCTAssertEqual(value.pendingDecisionCount, decisions)
    XCTAssertEqual(value.lastVisibleMessageId, last)
    XCTAssertTrue(value.hasConversation)
    XCTAssertEqual(value.conversationBotId, "bot")
    XCTAssertEqual(value.lastMessageId, "run-one-inflight")
    XCTAssertFalse(value.transcriptIsEmpty)
    XCTAssertEqual(value.transcriptMessageCount, value.transcript?.messages.count)
  }

  func testStreamedWordsGatherIntoOneRenderAndAnythingElseShowsThemAtOnce() async throws {
    let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
    value.conversation?.activity = Activity(state: .working, runId: "run-one")
    var reply = Inflight(
      botId: "bot", message: Message(id: "run-one-inflight", role: "assistant", text: "Howdy"),
      activity: Activity(state: .working, runId: "run-one"), toolCalls: [])
    value.showLive(reply)
    let gathered = try await observedChanges(of: value) {
      for word in [" there", ",", " partner"] {
        reply.message.text += word
        value.showLive(reply, coalesce: true)
      }
      XCTAssertEqual(value.conversation?.messages.last?.text, "Howdy", "Nothing renders within the window")
      try await until { value.conversation?.messages.last?.text == "Howdy there, partner" }
    }
    XCTAssertEqual(gathered["conversation"], 1, "Three patches, one render")
    // A turn, a notice, the stream's end or a selection shows growth still gathering at once.
    reply.message.text += "!"
    value.showLive(reply, coalesce: true)
    value.flushLive()
    XCTAssertEqual(value.conversation?.messages.last?.text, "Howdy there, partner!")
    XCTAssertEqual(value.conversationCache["bot"]?.messages.last?.text, "Howdy there, partner!")
  }

  func testOnlyLiveReplyGrowthIsRecognizedAsSuch() throws {
    let saved = Message(id: "u1", role: "user", text: "Hi")
    let before = conversation("bot", [saved, Message(id: "run-inflight", role: "assistant", text: "Hel")])
    var after = before
    after.messages[1].text = "Hello"
    XCTAssertTrue(AppStore.onlyLiveReplyGrew(from: before, to: after))
    var rewritten = after; rewritten.messages[1].text = "Help"
    XCTAssertFalse(AppStore.onlyLiveReplyGrew(from: after, to: rewritten), "Text that is not a continuation")
    var appeared = before; appeared.messages[1].text = ""
    XCTAssertFalse(AppStore.onlyLiveReplyGrew(from: appeared, to: before), "A row that first shows words may change what is visible")
    var savedChanged = after; savedChanged.messages[0].text = "Hi there"
    XCTAssertFalse(AppStore.onlyLiveReplyGrew(from: before, to: savedChanged))
    var activity = after; activity.activity.state = .waiting
    XCTAssertFalse(AppStore.onlyLiveReplyGrew(from: before, to: activity), "Anything beside the transcript")
  }

  // MARK: Snapshot preview dates reuse their formatters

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

  // MARK: Staged prefetches skipped before a roster update are not deleted

  func testStagedPrefetchSkippedOffMainIsDecodedOnceBotJoinsRoster() async throws {
    let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
    server.addFamilyBot()
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("prefetch-skip-\(UUID().uuidString)", isDirectory: true)
    addTeardownBlock { try? FileManager.default.removeItem(at: root) }
    value.prefetchRoot = root
    let account = NotificationActions.accountMarker(try XCTUnwrap(value.bootstrap?.user.id))
    let expected = Conversation(
      botId: "family",
      messages: [Message(id: "pf-1", role: "assistant", text: "Freshly prefetched.")],
      activity: Activity(state: .idle),
      files: []
    )
    let payload = try JSONEncoder().encode(expected)
    XCTAssertTrue(NotificationPrefetchStore.save(
      PrefetchedConversation(botId: "family", account: account, fetchedAt: Date(), etag: nil, payload: payload),
      root: root
    ))
    // Background read started before bootstrap learned about "family", so it returned `.skipped`.
    let staged = AppStore.readStagedConversations(
      account: account, root: root, only: nil, knownBots: ["bot"], capturedAt: [:])
    XCTAssertEqual(staged.count, 1)
    if case .skipped = staged[0].state {} else { XCTFail("Expected .skipped for unknown bot") }
    // Bootstrap then learns about "family" before absorbStaged runs on the main actor.
    await value.refreshBootstrap()
    XCTAssertNotNil(value.knownBot("family"))
    XCTAssertTrue(value.absorbStaged(staged, account: account, root: root))
    XCTAssertEqual(value.conversationCache["family"]?.messages.last?.text, "Freshly prefetched.")
  }

  func testAttachmentFinishDiscardsStagedFilesWhenChatOrSessionChanged() async throws {
    let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent("staged-guard-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    let file = folder.appendingPathComponent("pic.jpg")
    try Data([0xFF, 0xD8, 0xFF]).write(to: file)
    let staging = AttachmentUploads.Staging(
      staged: [AttachmentUploads.Staged(url: file, name: "pic.jpg", mime: "image/jpeg", size: 3)],
      problems: [],
      accepted: 1
    )
    value.sessionExpired = true
    await value.uploads.finish(staging, botId: "bot", problems: [], generation: value.generation)
    XCTAssertTrue(value.uploads.items.isEmpty, "Expired session must reject staged uploads")
    XCTAssertFalse(FileManager.default.fileExists(atPath: folder.path), "Rejected staged folder must be cleaned up")

    let folder2 = FileManager.default.temporaryDirectory.appendingPathComponent("staged-bot-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: folder2, withIntermediateDirectories: true)
    let file2 = folder2.appendingPathComponent("pic2.jpg")
    try Data([0xFF, 0xD8, 0xFF]).write(to: file2)
    let staging2 = AttachmentUploads.Staging(
      staged: [AttachmentUploads.Staged(url: file2, name: "pic2.jpg", mime: "image/jpeg", size: 3)],
      problems: [],
      accepted: 1
    )
    value.sessionExpired = false
    await value.uploads.finish(staging2, botId: "other-bot", problems: [], generation: value.generation)
    XCTAssertTrue(value.uploads.items.isEmpty, "Switched chat must reject staged uploads for the prior bot")
    XCTAssertFalse(FileManager.default.fileExists(atPath: folder2.path))
  }
}
