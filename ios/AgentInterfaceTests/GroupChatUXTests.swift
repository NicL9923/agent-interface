import XCTest
@testable import AgentInterface

/// Group chat rules behind the room's feel: thread counts read once per update, the members the server reports,
/// the optimistic send, opening a long room at its latest messages, following the end, and the paused draft save.
@MainActor final class GroupChatUXTests: RosterTestCase {
  private let room = GroupRoom(room_id: "room-1", name: "Supper", members: [
    GroupMember(member_id: "ranch", profile: "ranch", handle: "ranch", display_name: "Ranch hand"),
  ])
  private var state: GroupState { GroupState(room: room, driver_status: nil) }
  private func event(_ id: String, seq: Int, kind: String = "message.user", text: String = "Hi", thread: String? = nil, member: String? = nil) throws -> GroupEvent {
    var payload: [String: Any] = ["text": text]
    if let thread { payload["thread_id"] = thread }
    if let member { payload["member_id"] = member }
    let json: [String: Any] = ["event_id": id, "seq": seq, "kind": kind, "created_at": Double(seq), "payload": payload]
    return try JSONDecoder().decode(GroupEvent.self, from: JSONSerialization.data(withJSONObject: json))
  }
  private func page(_ events: [GroupEvent], more: Bool = false) -> GroupPage {
    GroupPage(events: events, cursor: events.map(\.seq).max() ?? 0, has_more: more)
  }

  // MARK: Thread counts

  func testTranscriptIndexCountsEachThreadsMessagesAndSkipsRoomChanges() throws {
    let index = GroupTranscriptIndex([
      try event("a", seq: 1, thread: "t1"),
      try event("b", seq: 2, kind: "message.member", text: "On it", thread: "t1", member: "ranch"),
      try event("c", seq: 3, kind: "room.assignment", thread: "t1"),
      try event("d", seq: 4, thread: "t2"),
      try event("e", seq: 5, text: "No thread"),
      try event("f", seq: 6, kind: "room.context_set", thread: "t2"),
    ])
    XCTAssertEqual(index.threadCounts, ["t1": 2, "t2": 1], "Hand-offs and settings changes are not thread messages")
    XCTAssertEqual(index.roots["t1"]?.id, "a")
    XCTAssertEqual(index.roots["t2"]?.id, "d")
    XCTAssertEqual(index.messages.map(\.id), ["a", "b", "d", "e"])
    XCTAssertEqual(index.transcript.map(\.id), ["a", "b", "c", "d", "e"], "Hand-offs stay in the transcript between messages")
  }

  func testNoticesShowInTheRoomAndNewEventsAreSaidOnce() throws {
    let failed = try event("n", seq: 4, kind: "room.notice", text: " Ranch hand couldn't answer. ")
    let index = GroupTranscriptIndex([try event("a", seq: 1), failed, try event("blank", seq: 5, kind: "room.notice", text: " ")])
    XCTAssertEqual(index.transcript.map(\.id), ["a", "n"], "A person sees why nobody answered")
    XCTAssertEqual(index.messages.map(\.id), ["a"], "A notice is not a message to count or find")
    XCTAssertEqual(GroupActivity.notice(failed), "Ranch hand couldn't answer.")

    var session = RoomSessionState(scope: "s", roomId: "room-1", generation: 1, opening: true)
    XCTAssertTrue(session.applyLoaded(state, page([try event("a", seq: 1)])).isEmpty, "Opening a room reads nothing aloud")
    session.finishOpening()
    let reply = try event("b", seq: 2, kind: "message.member", member: "ranch")
    let arrived = session.applyLoaded(state, page([reply, try event("c", seq: 3, kind: "message.member", member: "ranch"), failed]))
    XCTAssertEqual(arrived.map(\.id), ["b", "c", "n"])
    XCTAssertTrue(session.applyLoaded(state, page([failed])).isEmpty, "The same event is not said twice")
    XCTAssertTrue(session.applyLoaded(state, page([try event("old", seq: 6)], more: true)).isEmpty, "Nor is a backlog still being paged")
    let author = { (event: GroupEvent) in GroupConversationView.assistantName(event, members: self.room.members) }
    XCTAssertEqual(GroupActivity.announcement(arrived, userId: "me", author: author), "Ranch hand replied. Ranch hand couldn't answer.")
    let own = try JSONDecoder().decode(GroupEvent.self, from: Data(
      #"{"event_id":"o","seq":7,"kind":"message.user","created_at":7,"payload":{"text":"Hi"},"sender":{"id":"me","name":"Me"}}"#.utf8))
    XCTAssertNil(GroupActivity.announcement([own], userId: "me", author: author), "The person's own message says nothing")
  }

  func testSessionRebuildsItsIndexWheneverEventsChange() throws {
    var session = RoomSessionState(scope: "s", roomId: "room-1", generation: 1)
    session.applyLoaded(state, page([try event("a", seq: 1, thread: "t1"), try event("b", seq: 2, thread: "t1")]))
    XCTAssertEqual(session.index.threadCounts["t1"], 2)
    session.applyLoaded(state, page([try event("b", seq: 2, thread: "t1"), try event("c", seq: 3, thread: "t1")]))
    XCTAssertEqual(session.index.threadCounts["t1"], 3, "An event read twice counts once")
    XCTAssertEqual(session.index.messages.map(\.id), ["a", "b", "c"])
    session.markMissing()
    XCTAssertTrue(session.index.messages.isEmpty)
    XCTAssertTrue(session.index.threadCounts.isEmpty, "A room that disappeared keeps no thread counts")
  }

  // MARK: Live members

  func testRoomNamesAndSuggestsTheMembersTheServerReportsNotTheOnesHomeListed() throws {
    let newcomer = GroupMember(member_id: "cook", profile: "cook", handle: "kitchen", display_name: "Kitchen companion")
    let live = GroupState(room: GroupRoom(room_id: "room-1", name: "Supper", members: room.members + [newcomer]), driver_status: nil)
    XCTAssertEqual(GroupConversationView.members(nil, room: room), room.members, "Home's list stands in until the first read")
    let members = GroupConversationView.members(live, room: room)
    XCTAssertEqual(members.map(\.member_id), ["ranch", "cook"])

    XCTAssertEqual(GroupMentions.suggestions(for: "kit", members: members).map(\.handle), ["kitchen"])
    XCTAssertTrue(GroupMentions.suggestions(for: "kit", members: room.members).isEmpty, "Home's list predates the newcomer")

    let reply = try event("r", seq: 1, kind: "message.member", text: "Brisket", member: "cook")
    XCTAssertEqual(GroupConversationView.assistantName(reply, members: members), "Kitchen companion")
    XCTAssertEqual(GroupConversationView.assistantName(reply, in: room), "cook", "Stale members could only show the id")

    let unconfirmed = GroupAction(kind: "turn", task_id: "task", member_id: "cook")
    XCTAssertEqual(GroupConversationView.requesterName(unconfirmed, members: members), "Kitchen companion")
    XCTAssertEqual(GroupConversationView.requesterName(unconfirmed, members: room.members), "Assistant")
    XCTAssertEqual(GroupConversationView.identity(live.room, missing: false).members, "Ranch hand (@ranch) · Kitchen companion (@kitchen)")
  }

  // MARK: Optimistic send

  func testFreshSendShowsAnEchoUntilTheServersCopyArrives() throws {
    var session = RoomSessionState(scope: "s", roomId: "room-1", generation: 1)
    let send = GroupSend(requestId: "r1", threadId: "t1", text: "Who has the truck?")
    XCTAssertTrue(session.beginSend(send))
    XCTAssertEqual(session.echo, send)
    // Saved for retry before it posts, then accepted.
    session.pending = send
    session.threadId = "t1"; session.replyToId = "a"
    session.acceptSend()
    XCTAssertNil(session.pending)
    XCTAssertEqual(session.threadId, "")
    XCTAssertEqual(session.replyToId, "")
    XCTAssertEqual(session.echo, send, "The echo stays until the server's copy is read")

    session.applyLoaded(state, page([try event("other", seq: 1, text: "Who has the truck?", thread: "t2")]))
    XCTAssertEqual(session.echo, send, "The same words in another thread are someone else's message")
    session.applyLoaded(state, page([try event("mine", seq: 2, text: "Who has the truck?\n", thread: "t1")]))
    XCTAssertNil(session.echo, "The server's copy replaces the echo")
  }

  func testFailedSendRestoresAnUnsavedMessageAndKeepsASavedOneForRetry() {
    var session = RoomSessionState(scope: "s", roomId: "room-1", generation: 1)
    let send = GroupSend(requestId: "r1", threadId: "t1", text: "Check the gate")

    // Refused before it was saved, as when the household is offline: it goes back in the box.
    XCTAssertTrue(session.beginSend(send))
    XCTAssertEqual(session.failSend(), "Check the gate")
    XCTAssertNil(session.echo)
    session.endAction(scope: "s", roomId: "room-1", generation: 1)

    // Saved, then the network failed: it may have arrived, so it stays on the retry card instead.
    XCTAssertTrue(session.beginSend(send))
    session.pending = send
    XCTAssertNil(session.failSend())
    XCTAssertNil(session.echo)
    XCTAssertEqual(session.pending, send)
    session.endAction(scope: "s", roomId: "room-1", generation: 1)

    // Retrying shows no echo, since the retry card already shows the message.
    XCTAssertTrue(session.beginSend(send))
    XCTAssertNil(session.echo)
    session.markMissing()
    XCTAssertNil(session.echo)

    XCTAssertEqual(GroupDraftStore.restoring("Check the gate", into: ""), "Check the gate")
    XCTAssertEqual(GroupDraftStore.restoring("Check the gate", into: " \n"), "Check the gate")
    XCTAssertEqual(GroupDraftStore.restoring("Check the gate", into: "And the fence"), "Check the gate\n\nAnd the fence",
      "Anything typed since stays, after the message that never left")
    let long = String(repeating: "a", count: GroupLimits.message)
    XCTAssertEqual(GroupDraftStore.restoring(long, into: "more").utf16.count, GroupLimits.message)
  }

  // MARK: Opening at the latest message

  func testARoomWithMorePagesReadsThemAndOpensAtItsLatestMessage() throws {
    var session = RoomSessionState(scope: "s", roomId: "room-1", generation: 1, opening: true)
    XCTAssertFalse(session.wantsOpeningPage(read: 0), "Nothing to read on before the first page")
    session.applyLoaded(state, page([try event("a", seq: 1)], more: true))
    XCTAssertFalse(session.suppressPageFollow, "Opening a room with more pages still ends at its latest message")
    XCTAssertTrue(session.wantsOpeningPage(read: 1))
    session.applyLoaded(state, page([try event("b", seq: 2)]))
    XCTAssertEqual(session.unseenCount, 0, "Pages read while opening are not new messages")
    XCTAssertFalse(session.wantsOpeningPage(read: 2))
    session.finishOpening()
    XCTAssertFalse(session.opening)
    XCTAssertTrue(session.followingLatest)
  }

  func testOpeningStopsAtThePageLimitAndLaterPagesKeepTheReadersPlace() throws {
    var session = RoomSessionState(scope: "s", roomId: "room-1", generation: 1, opening: true)
    session.applyLoaded(state, page([try event("a", seq: 1)], more: true))
    XCTAssertTrue(session.wantsOpeningPage(read: RoomSessionState.openingPageLimit - 1))
    XCTAssertFalse(session.wantsOpeningPage(read: RoomSessionState.openingPageLimit))
    session.finishOpening()
    session.applyLoaded(state, page([try event("b", seq: 2)], more: true))
    XCTAssertTrue(session.suppressPageFollow, "Once open, reading on through the backlog never jumps to its end")
  }

  func testOpeningStopsReadingOnAnErrorOrAMissingRoom() throws {
    var session = RoomSessionState(scope: "s", roomId: "room-1", generation: 1, opening: true)
    session.applyLoaded(state, page([try event("a", seq: 1)], more: true))
    session.error = "The server could not be reached."
    XCTAssertFalse(session.wantsOpeningPage(read: 1))
    session.error = nil
    session.markMissing()
    XCTAssertFalse(session.wantsOpeningPage(read: 1))
  }

  // MARK: Following the latest message

  func testOnlyTheReadersDragLeavesTheLatestMessage() {
    var session = RoomSessionState(scope: "s", roomId: "room-1", generation: 1)
    session.finishOpening()
    session.reachedLatestEdge(true)
    // A new message lands below: the end leaves the screen without a drag, so the room keeps following.
    session.reachedLatestEdge(false)
    XCTAssertTrue(session.followingLatest)
    session.reachedLatestEdge(true)

    session.readerDragChanged(true)
    XCTAssertTrue(session.followingLatest, "A drag that starts at the end has not left it yet")
    session.reachedLatestEdge(false)
    XCTAssertFalse(session.followingLatest)
    session.readerDragChanged(false)

    session.unseenCount = 2
    session.reachedLatestEdge(true)
    XCTAssertTrue(session.followingLatest)
    XCTAssertEqual(session.unseenCount, 0, "Reaching the end reads the new messages")

    session.reachedLatestEdge(false)
    session.readerDragChanged(true)
    XCTAssertFalse(session.followingLatest, "A drag that starts away from the end stops following at once")
  }

  func testLatestEdgeAllowsAFewPointsOfSlack() {
    XCTAssertTrue(RoomSessionState.showsLatestEdge(offsetY: 960, visibleHeight: 600, contentHeight: 1600))
    XCTAssertFalse(RoomSessionState.showsLatestEdge(offsetY: 900, visibleHeight: 600, contentHeight: 1600))
    XCTAssertTrue(RoomSessionState.showsLatestEdge(offsetY: 0, visibleHeight: 600, contentHeight: 300), "A short room is always at its end")
  }

  func testIdleScrollAwayFromEndStopsFollowingUnlessOpeningOrJumping() {
    var session = RoomSessionState(scope: "s", roomId: "room-1", generation: 1, opening: true)
    session.followingLatest = true
    session.atLatestEdge = false
    session.scrollSettledIdle(jumping: false)
    XCTAssertTrue(session.followingLatest, "Opening rooms keep following until first placement finishes")

    session.finishOpening()
    session.atLatestEdge = false
    session.scrollSettledIdle(jumping: true)
    XCTAssertTrue(session.followingLatest, "An in-flight jump to latest stays following")

    session.scrollSettledIdle(jumping: false)
    XCTAssertFalse(session.followingLatest, "A non-drag scroll (such as a status-bar tap) that rests away from the end reveals Jump to latest")

    session.reachedLatestEdge(true)
    session.scrollSettledIdle(jumping: false)
    XCTAssertTrue(session.followingLatest, "Resting at the latest edge keeps following")
  }

  func testScrollGeometryDistinguishesUpwardScrollFromContentGrowthBelow() {
    var session = RoomSessionState(scope: "s", roomId: "room-1", generation: 1)
    session.finishOpening()
    let atEnd = GroupScrollMetrics(offsetY: 5934, visibleHeight: 743, contentHeight: 6696)
    XCTAssertTrue(atEnd.atEnd)
    XCTAssertFalse(session.scrollGeometryChanged(from: nil, to: atEnd))
    XCTAssertTrue(session.followingLatest)
    XCTAssertTrue(session.atLatestEdge)

    // Content grows below while offsetY stays put: keep following.
    let grew = GroupScrollMetrics(offsetY: 5934, visibleHeight: 743, contentHeight: 6950)
    XCTAssertFalse(grew.atEnd)
    XCTAssertFalse(session.scrollGeometryChanged(from: atEnd, to: grew))
    XCTAssertTrue(session.followingLatest, "Content growing below a follower must keep following")

    // Reader scrolls upward (offsetY drops) even without scroll-phase drag callbacks.
    let scrolledUp = GroupScrollMetrics(offsetY: 3226, visibleHeight: 743, contentHeight: 6950)
    XCTAssertTrue(session.scrollGeometryChanged(from: grew, to: scrolledUp), "Upward scroll cancels in-flight jump")
    XCTAssertFalse(session.followingLatest, "Scrolling upward leaves following so Jump to latest appears")
    XCTAssertFalse(session.atLatestEdge)

    // Returning to the latest edge resumes following and clears unseen count.
    session.unseenCount = 3
    let returned = GroupScrollMetrics(offsetY: 6207, visibleHeight: 743, contentHeight: 6950)
    XCTAssertTrue(returned.atEnd)
    XCTAssertFalse(session.scrollGeometryChanged(from: scrolledUp, to: returned))
    XCTAssertTrue(session.followingLatest)
    XCTAssertEqual(session.unseenCount, 0)
  }

  func testBeginSendRestoresFollowingAndClearsUnseenOnlyForFreshSends() {
    var fresh = RoomSessionState(scope: "s", roomId: "room-1", generation: 1)
    fresh.finishOpening()
    fresh.followingLatest = false
    fresh.unseenCount = 4
    let send = GroupSend(requestId: "r-send", threadId: "", text: "Count me in")
    XCTAssertTrue(fresh.beginSend(send))
    XCTAssertTrue(fresh.followingLatest, "Fresh send while scrolled up restores following so the echo scrolls into view")
    XCTAssertEqual(fresh.unseenCount, 0)

    var retry = RoomSessionState(scope: "s", roomId: "room-1", generation: 1)
    retry.finishOpening()
    retry.pending = send
    retry.followingLatest = false
    retry.unseenCount = 4
    XCTAssertTrue(retry.beginSend(send))
    XCTAssertFalse(retry.followingLatest, "Retry requests no initial scroll, so failing preserves history position and Jump button")
    XCTAssertEqual(retry.unseenCount, 4, "Retry preserves unseen count until it actually succeeds and scrolls")
  }

  func testJumpToLatestGraceWindowSurvivesLingeringUpwardDecelerationUntilNewDragOrExpiry() {
    var session = RoomSessionState(scope: "s", roomId: "room-1", generation: 1)
    session.finishOpening()
    session.followingLatest = false
    session.readerDragging = true
    let now = Date(timeIntervalSince1970: 1_000)
    session.beginJumpToLatest(animated: false, now: now)
    XCTAssertTrue(session.followingLatest)

    // Lingering upward deceleration tick before the settle task issues its scroll must not cancel the jump.
    let prev = GroupScrollMetrics(offsetY: 3200, visibleHeight: 743, contentHeight: 6696)
    let lingering = GroupScrollMetrics(offsetY: 3150, visibleHeight: 743, contentHeight: 6696)
    XCTAssertFalse(session.scrollGeometryChanged(from: prev, to: lingering, now: now.addingTimeInterval(0.05)))
    XCTAssertTrue(session.followingLatest, "Residual deceleration tick inside grace window keeps jump active")

    // Once the grace window expires, upward scrolling cancels and stops following again.
    let laterUp = GroupScrollMetrics(offsetY: 3000, visibleHeight: 743, contentHeight: 6696)
    XCTAssertTrue(session.scrollGeometryChanged(from: lingering, to: laterUp, now: now.addingTimeInterval(0.3)))
    XCTAssertFalse(session.followingLatest)

    // An explicit user drag away from the end clears the grace window and stops following immediately.
    session.atLatestEdge = false
    session.beginJumpToLatest(animated: true, now: now)
    session.userDragged()
    XCTAssertFalse(session.followingLatest)
    XCTAssertEqual(session.jumpingUntil, .distantPast)
  }

  func testNextSettleActionVerifiesFreshGeometryAfterTargetingEnd() {
    let cases: [(step: Int, scrolledToEnd: Bool, atEnd: Bool, hasLast: Bool, expected: RoomSessionState.SettleAction, why: String)] = [
      (0, false, true, true, .end, "Stale atLatestEdge on send targets group-end directly, never skipping or hopping back to the previous event"),
      (1, true, true, true, .done, "Fresh geometry atLatestEdge after targeting group-end completes settle"),
      (1, true, false, true, .end, "Fresh geometry not yet at end retries group-end"),
      (0, false, false, true, .lastEvent, "Far from end realizes the last event on step 0 first"),
      (1, false, true, true, .end, "After realizing lastEvent, step 1 still commits to group-end before finishing"),
      (0, false, false, false, .end, "Empty transcript targets group-end directly"),
      (0, true, true, true, .done, "Animated glide that already landed at end finishes immediately"),
      (0, true, false, true, .end, "Animated glide that stopped short targets group-end directly"),
    ]
    for c in cases {
      XCTAssertEqual(
        RoomSessionState.nextSettleAction(step: c.step, scrolledToEnd: c.scrolledToEnd, atLatestEdge: c.atEnd, hasLastEvent: c.hasLast),
        c.expected, c.why)
    }
  }

  // MARK: Draft saving

  func testDraftSavesOnceTypingPausesAndAtOnceWhenLeavingTheRoom() async throws {
    let suite = "GroupChatUXTests.\(UUID().uuidString)"
    let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
    defer { defaults.removePersistentDomain(forName: suite) }
    defaults.set("Saved earlier", forKey: "room-a:draft")

    let draft = GroupDraftStore(defaults: defaults, delay: .zero)
    draft.open(key: "room-a:draft")
    XCTAssertEqual(draft.text, "Saved earlier")
    draft.edit("Check")
    XCTAssertEqual(defaults.string(forKey: "room-a:draft"), "Saved earlier", "A keystroke does not write on the spot")
    await draft.saveTask?.value
    XCTAssertEqual(defaults.string(forKey: "room-a:draft"), "Check")

    let paused = GroupDraftStore(defaults: defaults, delay: .seconds(3600))
    paused.open(key: "room-a:draft")
    paused.edit("Check the gate")
    paused.open(key: "room-b:draft")
    XCTAssertEqual(defaults.string(forKey: "room-a:draft"), "Check the gate", "Leaving a room saves its unsaved edit")
    XCTAssertEqual(paused.text, "", "The next room starts from its own draft")
    XCTAssertNil(paused.saveTask)

    paused.edit("Bring the rub")
    paused.clear()
    XCTAssertEqual(paused.text, "")
    XCTAssertNil(defaults.string(forKey: "room-b:draft"), "A send empties the saved draft too")
    XCTAssertNil(paused.saveTask)

    paused.edit("x")
    paused.edit("")
    paused.flush()
    XCTAssertNil(defaults.object(forKey: "room-b:draft"), "An emptied box leaves no saved draft")
  }

  // MARK: Mentions, senders and notices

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
}
