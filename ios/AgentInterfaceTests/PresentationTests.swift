import SwiftUI
import XCTest

@testable import AgentInterface

final class PresentationTests: XCTestCase {
  func testHomePinsFollowSavedOrderAndAreExcludedFromSections() throws {
    let bots = try JSONDecoder().decode([Bot].self, from: Data("""
      [{"id":"a","name":"A","model":"m","shared":true,"activity":"idle"},
       {"id":"b","name":"B","model":"m","shared":true,"activity":"idle"},
       {"id":"c","name":"C","model":"m","shared":true,"activity":"idle"},
       {"id":"d","name":"D","model":"m","shared":true,"activity":"idle"}]
      """.utf8))
    var preferences = Preferences()
    preferences.favorites = ["d", "b"]
    XCTAssertEqual(preferences.assistantGroups(bots).map(\.title), [""])
    XCTAssertEqual(preferences.assistantGroups(bots)[0].bots.map(\.id), ["a", "c"])
    XCTAssertEqual(preferences.pinnedAssistants(bots).map(\.id), ["d", "b"])
    preferences.favorites += ["d", "missing"]
    XCTAssertEqual(preferences.pinnedAssistants(bots).map(\.id), ["d", "b"])
    preferences.sections = [BotSection(id: "home", name: "Around the house", botIds: ["c", "b"])]
    let groups = preferences.assistantGroups(bots)
    XCTAssertEqual(groups.map(\.title), ["Around the house", "More assistants"])
    XCTAssertEqual(groups.map { $0.bots.map(\.id) }, [["c"], ["a"]])
  }
  func testTurnGroupsReasoningAndReconcilesLiveToolsWithoutDuplicateReplies() {
    let live = ToolCall(id: "call", name: "web_search", status: "completed", result: "Fresh result")
    let conversation = Conversation(botId: "b", messages: [
      Message(id: "prompt", role: "user", text: "Check"),
      Message(id: "tool", role: "assistant", text: "", toolCall: ToolCall(id: "call", name: "web_search", status: "running")),
      Message(id: "answer1", role: "assistant", text: "One", reasoning: "First"),
      Message(id: "answer2", role: "assistant", text: "Two", reasoning: "Second"),
    ], activity: Activity(state: .idle), files: [], toolCalls: [live])
    let turn = conversation.presentationTurns[0]
    XCTAssertEqual(turn.visibleMessages.map(\.id), ["prompt", "answer1", "answer2"])
    XCTAssertEqual(turn.reasoning, ["First", "Second"])
    XCTAssertEqual(turn.activityGroups.map(\.id), ["Tool calls"])
    XCTAssertEqual(turn.activityGroups[0].messages.count, 1)
    XCTAssertEqual(turn.activityGroups[0].messages[0].toolCall?.result, "Fresh result")
    XCTAssertEqual(turn.activityGroups[0].messages[0].toolCall?.status, "completed")
    XCTAssertEqual(turn.replyStart, "answer1")
  }
  func testReusedToolIDsAcrossTurnsStaySeparateWhileNewReceiptsMergeInPlace() {
    let saved = ToolCall(id: "same", name: "read", status: "completed", result: "Saved")
    let started = ToolCall(id: "new", name: "search", arguments: "Barn", status: "running")
    let conversation = Conversation(botId: "b", messages: [
      Message(id: "one", role: "tool", text: "", toolCall: saved),
      Message(id: "ask", role: "user", text: "Check again"),
      Message(id: "two", role: "tool", text: "", toolCall: saved),
      Message(id: "reply", role: "assistant", text: "Done"),
    ], activity: Activity(state: .working), files: [], toolCalls: [
      started,
      ToolCall(id: "same", name: "read", status: "completed", result: "Live"),
      ToolCall(id: "new", name: "search", status: "completed", result: "Found"),
    ])
    let turns = conversation.presentationTurns
    XCTAssertEqual(turns[0].messages.first?.toolCall, saved)
    XCTAssertEqual(turns[1].messages.map(\.id), ["ask", "two", "reply", "live-new", "live-same"])
    XCTAssertEqual(turns[1].messages[1].toolCall, saved)
    XCTAssertEqual(turns[1].messages[3].toolCall?.arguments, "Barn")
    XCTAssertEqual(turns[1].messages[3].toolCall?.result, "Found")
    XCTAssertEqual(turns[1].messages[4].toolCall?.result, "Live")
    XCTAssertEqual(turns[1].replyStart, "reply")
  }
  func testToolActivityPrecedesSplitFinalReplyAndLiveDuplicatesDoNotMoveIt() {
    for status in ["completed", "running"] {
      let call = ToolCall(id: "reused", name: "terminal", status: status, result: "Result")
      let conversation = Conversation(botId: "b", messages: [
        Message(id: "prompt", role: "user", text: "Check both"),
        Message(id: "commentary", role: "assistant", text: "Checking both reports."),
        Message(id: "first-tool", role: "tool", text: "First result", toolCall: call),
        Message(id: "second-tool", role: "tool", text: "Second result", toolCall: call),
        Message(id: "answer", role: "assistant", text: "Both reports are ready."),
        Message(id: "answer-part-two", role: "assistant", text: "The figures match."),
      ], activity: Activity(state: .idle), files: [], toolCalls: [call])
      let turn = conversation.presentationTurns[0]
      XCTAssertEqual(turn.replyStart, status == "completed" ? "answer" : nil)
      XCTAssertEqual(turn.activityGroups[0].messages.count, 3)
    }
  }
  func testProgressLinesNeverBecomeTheReplyStartOrJoinTheAnswer() {
    let call = ToolCall(id: "call", name: "terminal", status: "completed", result: "Result")
    func note(_ id: String) -> Message { Message(id: id, role: "assistant", text: "I'll check first.", interim: true) }
    let conversation = Conversation(botId: "b", messages: [
      Message(id: "prompt", role: "user", text: "Check both"),
      note("note-one"),
      Message(id: "first-tool", role: "tool", text: "First result", toolCall: call),
      note("note-two"),
      Message(id: "second-tool", role: "tool", text: "Second result", toolCall: call),
      Message(id: "answer", role: "assistant", text: "Both reports are ready."),
    ], activity: Activity(state: .idle), files: [], toolCalls: [call])
    let turn = conversation.presentationTurns[0]
    // The work folds above the answer, not above the second progress line that came after the first tool.
    XCTAssertEqual(turn.replyStart, "answer")
    let visible = turn.visibleMessages
    let answerAt = visible.firstIndex { $0.id == "answer" }!
    XCTAssertFalse(turn.replyRun(at: answerAt, in: visible).continued)
    XCTAssertTrue(turn.replyRun(at: visible.firstIndex { $0.id == "note-two" }!, in: visible).endsRun)
  }
  func testReasoningPrecedesToolsAndFinalReplyAsOnTheWeb() {
    var conversation = Conversation(botId: "b", messages: [
      Message(id: "question", role: "user", text: "Join the NAS"),
      Message(id: "plan", role: "assistant", text: "", reasoning: "Plan the SSH steps."),
      Message(id: "call", role: "assistant", text: "", reasoning: "Check the status.", toolCall: ToolCall(id: "ssh", name: "terminal", status: "completed")),
      Message(id: "answer", role: "assistant", text: "Tailscale is up."),
    ], activity: Activity(state: .idle), files: [])
    XCTAssertEqual(conversation.presentationTurns[0].rows(advanced: true).map(\.id),
      ["message-question", "reasoning", "activity-Tool calls", "message-answer"])
    XCTAssertEqual(conversation.presentationTurns[0].rows(advanced: false).map(\.id),
      ["message-question", "activity-Tool calls", "message-answer"])
    conversation.messages.removeLast()
    XCTAssertEqual(conversation.presentationTurns[0].rows(advanced: true).map(\.id),
      ["message-question", "reasoning", "activity-Tool calls"])
  }
  func testToolCallCommentaryStaysBeforeAnAttachmentOnlyFinalReply() throws {
    let json = #"{"botId":"b","messages":[{"id":"commentary","role":"assistant","text":"Preparing the report.","toolCall":{"id":"call","name":"terminal","status":"completed","result":"Ready"}},{"id":"answer","role":"assistant","text":"","files":[{"id":"report","name":"report.txt","mime":"text/plain"}]}],"activity":{"state":"idle"},"approvals":[],"files":[]}"#
    let conversation = try JSONDecoder().decode(Conversation.self, from: Data(json.utf8))
    XCTAssertEqual(conversation.presentationTurns[0].replyStart, "answer")
    XCTAssertEqual(conversation.presentationTurns[0].visibleMessages.map(\.id), ["commentary", "answer"])
  }
  func testCurrentToolCallsMergeWithCanonicalResultsByTheirActualID() throws {
    let json = """
      {"botId":"bot","messages":[{"id":"assistant","role":"assistant","text":"","toolCall":{"id":"call-one","name":"read_file","arguments":"{\\"path\\":\\"note.txt\\"}","status":"completed","result":"Saved note"}}],"activity":{"state":"working"},"approvals":[],"files":[],"toolCalls":[{"id":"call-one","name":"read_file","status":"running"},{"id":"call-two","name":"web_search","status":"running"}]}
      """
    let conversation = try JSONDecoder().decode(Conversation.self, from: Data(json.utf8))
    let activityMessages = conversation.presentationTurns.flatMap(\.activityGroups).flatMap(\.messages)
    XCTAssertEqual(activityMessages.compactMap { $0.toolCall?.id }, ["call-one", "call-two"])
    XCTAssertEqual(activityMessages.first?.toolCall?.result, "Saved note")
    XCTAssertEqual(activityMessages.first?.toolCall?.arguments, "{\"path\":\"note.txt\"}")
    XCTAssertTrue(conversation.visibleMessages.isEmpty)
    var mixed = conversation
    mixed.messages[0].text = "Here is the answer."
    XCTAssertEqual(mixed.visibleMessages.map(\.id), ["assistant"])
    var tool = Message(id: "canonical-tool", role: "tool", text: "Actual canonical result", toolCall: ToolCall(id: "call", name: "read_file", status: "completed"))
    XCTAssertEqual(tool.toolResult, "Actual canonical result")
    tool.role = "assistant"
    XCTAssertEqual(tool.toolResult, "", "Assistant answer text is not a tool result")
  }
  func testNativeReadAnchorDoesNotClaimABrowserPixelOffset() throws {
    let encoded = try JSONEncoder().encode(ReadPosition(messageId: "visible-message"))
    let object = try XCTUnwrap(JSONSerialization.jsonObject(with: encoded) as? [String: Any])
    XCTAssertEqual(object["messageId"] as? String, "visible-message")
    XCTAssertNil(object["scrollTop"])
  }
  func testActualServerTimestampAndPlainISOAreAccepted() {
    XCTAssertNotNil(ServerDate.parse("2026-10-07T09:08:21.125Z"))
    XCTAssertNotNil(ServerDate.parse("2026-10-07T09:08:21Z"))
    XCTAssertNil(ServerDate.parse("not a date"))
  }
  func testEveryAvatarSilhouetteSupportsFiniteConsistentMorphing() {
    for shape in AvatarConfig.shapes {
      let points = AvatarGeometry.points(shape)
      XCTAssertEqual(points.values.count, 144, shape.rawValue)
      XCTAssertTrue(points.values.allSatisfy(\.isFinite), shape.rawValue)
      XCTAssertGreaterThan(points.magnitudeSquared, 0)
      if shape != .blob { XCTAssertNotEqual(AvatarGeometry.svg(shape), AvatarGeometry.svg(.blob), shape.rawValue) }
    }
  }
  func testAnAvatarValueThisAppDoesNotKnowSurvivesASaveUnchanged() throws {
    let json = ##"{"mode":"hologram","shape":"tesseract","color":"#111111","eyes":"laser","accessory":"monocle"}"##
    let saved = try JSONDecoder().decode(AvatarConfig.self, from: Data(json.utf8))
    XCTAssertEqual(saved.mode.rawValue, "hologram")
    XCTAssertEqual(saved.shape?.rawValue, "tesseract")
    let object = try XCTUnwrap(
      JSONSerialization.jsonObject(with: JSONEncoder().encode(saved)) as? [String: Any])
    XCTAssertEqual(object["mode"] as? String, "hologram")
    XCTAssertEqual(object["shape"] as? String, "tesseract")
    XCTAssertEqual(object["eyes"] as? String, "laser")
    XCTAssertEqual(object["accessory"] as? String, "monocle")
    // Both still draw, as the blob, instead of failing.
    XCTAssertEqual(saved.drawnShape, .blob)
    let unknown = AvatarShape(rawValue: "tesseract")
    XCTAssertEqual(AvatarConfig(shape: unknown).drawnShape, unknown)
    XCTAssertEqual(AvatarGeometry.path(unknown), AvatarGeometry.path(.blob))
    XCTAssertEqual(AvatarGeometry.sampled(unknown), AvatarGeometry.sampled(.blob))
    XCTAssertEqual(AvatarGeometry.face(for: AvatarConfig(shape: unknown)), AvatarCatalog.art[.blob]?.face)
  }
  @MainActor func testPushRoutesOnlyRelativeConversationURL() {
    let origin = URL(string: "https://household.example")!
    XCTAssertEqual(NotificationController.botId(from: "/?bot=a%2Fb", origin: origin), "a/b")
    XCTAssertNil(NotificationController.botId(from: "https://evil.example/?bot=a", origin: origin))
    XCTAssertNil(NotificationController.botId(from: "//evil.example/?bot=a", origin: origin))
    XCTAssertNil(NotificationController.botId(from: "/api/files/a?bot=b", origin: origin))
  }
  func testOnlyChatNotificationsBelongToAChat() {
    XCTAssertEqual(NotificationController.chatBotId("/?bot=a%2Fb"), "a/b")
    XCTAssertNil(NotificationController.chatBotId("/?bot=a&routine=morning"))
    XCTAssertNil(NotificationController.chatBotId("/?view=today"))
    XCTAssertNil(NotificationController.chatBotId("/?computer=1"))
    XCTAssertNil(NotificationController.chatBotId(nil))
  }
  func testAgentMessagesAndHandoffsMoveToActivityInSimplePresentation() {
    let incoming = Message(id: "in", role: "user", text: "Message from 🤖 Ledger (@ledger): Check the gate battery.")
    XCTAssertEqual(incoming.agentEnvelope?.name, "Ledger")
    XCTAssertEqual(incoming.agentEnvelope?.body, "Check the gate battery.")
    var human = incoming; human.sender = Sender(id: "one", name: "Nicolas")
    XCTAssertNil(human.agentEnvelope)
    let handoff = Message(id: "out", role: "tool", text: "Delivered", toolCall: ToolCall(id: "call", name: "message_agent", status: "completed"))
    let conversation = Conversation(botId: "ranch", messages: [incoming, handoff], activity: Activity(state: .idle), files: [])
    XCTAssertTrue(conversation.visibleMessages.isEmpty)
    XCTAssertEqual(conversation.presentationTurns.flatMap(\.activityGroups).flatMap(\.messages).map(\.id), ["in", "out"])
    XCTAssertEqual(incoming.activityGroup, "Bot messages")
  }
  func testScheduledAnswersAndUnknownMessagesRemainVisible() throws {
    let json = #"{"botId":"kimberly","messages":[{"id":"cron","role":"user","text":"Native scheduled input","origin":{"kind":"scheduled","visibility":"activity","title":"Bunny care"}},{"id":"answer","role":"assistant","text":"Hay and water.","origin":{"kind":"scheduled","visibility":"conversation"}},{"id":"desktop","role":"user","text":"Desktop question"},{"id":"diagnostic","role":"assistant","text":"Internal failure","origin":{"kind":"diagnostic","visibility":"activity"}}],"activity":{"state":"idle"},"approvals":[],"files":[]}"#
    let conversation = try JSONDecoder().decode(Conversation.self, from: Data(json.utf8))
    XCTAssertEqual(conversation.visibleMessages.map(\.id), ["answer", "desktop"])
    XCTAssertEqual(conversation.presentationTurns.flatMap(\.activityGroups).flatMap(\.messages).map(\.id), ["cron", "diagnostic"])
    var human = conversation.messages[0]
    human.sender = Sender(id: "one", name: "Nicolas")
    XCTAssertTrue(human.isConversationVisible)
    XCTAssertEqual(conversation.messages[0].activityGroup, "Scheduled jobs")
  }
  func testCoordinationStaysWithItsTurnAndOrdinaryReceiptsRemainVisible() {
    let prompt = Message(id: "human", role: "user", text: "Check supplies")
    let receipt = Message(id: "receipt", role: "tool", text: "Done", toolCall: ToolCall(id: "check", name: "read_file", status: "completed"))
    let event = Message(id: "subagent", role: "user", text: "Stocked", origin: MessageOrigin(kind: "subagent", visibility: "activity"))
    let answer = Message(id: "answer", role: "assistant", text: "All stocked")
    let conversation = Conversation(botId: "ranch", messages: [prompt, receipt, event, answer], activity: Activity(state: .idle), files: [])
    XCTAssertEqual(conversation.presentationTurns.map(\.id), ["human", "subagent"])
    XCTAssertEqual(conversation.presentationTurns[1].intermediateGroups.map(\.id), ["Subagents"])
    XCTAssertEqual(conversation.visibleMessages.map(\.id), ["human", "answer"])
  }
}

/// Mirrors tests/avatars/avatar-motion.test.ts so the native rig keeps the web's motion contract.
@MainActor final class AvatarMotionTests: XCTestCase {
  typealias M = AvatarMotion
  private func samples(_ from: Double, _ to: Double, _ step: Double = 0.02) -> [Double] {
    (0..<Int(((to - from) / step).rounded())).map { from + Double($0) * step }
  }

  func testDisconnectedAndInterruptedNeverMove() {
    for state in [ActivityState.disconnected, .interrupted] {
      for t in samples(0, 6, 0.37) { XCTAssertEqual(M.pose(state, t, reduce: false), M.restingPose) }
    }
  }
  func testReducedMotionHoldsEveryStateStill() {
    for state in [ActivityState.idle, .working, .done, .blocked] {
      for t in [0, 1.3, 7] { XCTAssertEqual(M.pose(state, t, reduce: true), M.restingPose) }
    }
    let snapshot = M.Snapshot.entering(.done, at: Date())
    let still = M.frame(snapshot, at: Date().addingTimeInterval(0.4), still: true)
    XCTAssertEqual(still.pose, M.restingPose)
    XCTAssertEqual(still.trailLevel, 0)
    XCTAssertEqual(still.expression.happy, 1, "A still completed avatar shows its settled face")
  }
  func testTimelinePausesWhenNothingCanMove() {
    func paused(
      _ state: ActivityState, reduce: Bool = false, visible: Bool = true, active: Bool = true,
      settling: Bool = false
    ) -> Bool {
      M.timelinePaused(
        state, reduceMotion: reduce, visible: visible, active: active, settling: settling)
    }
    XCTAssertFalse(paused(.working))
    XCTAssertTrue(paused(.working, reduce: true))
    XCTAssertTrue(paused(.working, visible: false), "Offscreen avatars stop")
    XCTAssertTrue(paused(.working, active: false), "Background scenes stop")
    XCTAssertFalse(paused(.working, visible: true), "Avatars resume when visible again")
    XCTAssertFalse(paused(.failed, settling: true), "A failure shakes on entry")
    XCTAssertTrue(paused(.failed), "then holds still")
    for state in M.frozenStates {
      XCTAssertTrue(paused(state, settling: true), "\(state) never ticks")
    }
  }
  func testIdleDrawsSlowlyOnlyWhileJustItsSlowLoopsMove() {
    XCTAssertEqual(M.frameInterval(size: 92, lowPower: false, quiet: true), M.idleFrame)
    XCTAssertEqual(M.frameInterval(size: 92, lowPower: false, quiet: false), 1.0 / 60)
    XCTAssertEqual(M.frameInterval(size: 92, lowPower: true, quiet: false), 1.0 / 30, "Low Power Mode caps at 30")
    XCTAssertEqual(M.frameInterval(size: 92, lowPower: true, quiet: true), M.idleFrame)
    XCTAssertEqual(M.frameInterval(size: 40, lowPower: false, quiet: false), 1.0 / 30)
    // Over every quiet wait, the pose moves less than a frame at full rate could show.
    let plan = M.Plan(gesture: M.Gesture(kind: .hop, side: 1, start: 7), boop: 0.1, phase: 0.37, tempo: 1.08)
    var quietSteps = 0, busySteps = 0
    for step in 0..<2000 {
      let t = Double(step) * 0.01
      guard M.idleQuietAt(t, plan, ahead: M.idleFrame + 0.02) else { busySteps += 1; continue }
      quietSteps += 1
      let start = M.pose(.idle, t, reduce: false, plan: plan)
      for u in stride(from: t, through: t + M.idleFrame, by: 0.004) {
        let pose = M.pose(.idle, u, reduce: false, plan: plan)
        XCTAssertEqual(pose.blink, 1, "t=\(u)")
        XCTAssertEqual(pose.gazeX, start.gazeX, accuracy: 0.005, "t=\(u)")
        XCTAssertEqual(pose.gazeY, start.gazeY, accuracy: 0.005, "t=\(u)")
        XCTAssertEqual(pose.roll, start.roll, accuracy: 0.2, "t=\(u)")
        XCTAssertEqual(pose.lift, start.lift, accuracy: 0.2, "t=\(u)")
        XCTAssertEqual(pose.scaleY, start.scaleY, accuracy: 0.003, "t=\(u)")
      }
    }
    XCTAssertGreaterThan(quietSteps, busySteps, "Most of the time an idle avatar draws slowly")
    XCTAssertGreaterThan(busySteps, 200, "Blinks, glances, the hop and the arrival draw at full rate")
  }
  /// A plan granting one gesture, as the conductor would.
  private func plan(_ kind: M.GestureKind, _ start: Double) -> M.Plan {
    M.Plan(gesture: M.Gesture(kind: kind, side: 1, start: start))
  }
  func testWorkingKeepsTheFaceForwardUntilASpinTurnsItAway() {
    let spinning = plan(.spin, M.workScan)
    for t in samples(0, M.workScan) {
      let pose = M.pose(.working, t, reduce: false, plan: spinning)
      XCTAssertTrue(M.project(0, yaw: pose.yaw).visible, "t=\(t)")
      XCTAssertEqual(pose.trails, 0)
    }
    let spin = samples(M.workScan, M.workCycle).map {
      M.pose(.working, $0, reduce: false, plan: spinning)
    }
    XCTAssertTrue(spin.contains { !M.project(0, yaw: $0.yaw).visible })
    XCTAssertGreaterThan(spin.map(\.trails).max() ?? 0, 0.9)
  }
  func testCompletionSettlesIntoACalmHappyFace() {
    let twirl = plan(.twirl, 0)
    let celebrating = samples(0, M.celebration).map { M.pose(.done, $0, reduce: false, plan: twirl) }
    XCTAssertEqual(celebrating.map(\.trails).max(), 1)
    let after = M.pose(.done, M.celebration + 2, reduce: false, plan: twirl)
    XCTAssertEqual(after.trails, 0)
    XCTAssertTrue(M.project(0, yaw: after.yaw).visible)
    XCTAssertEqual(M.expression(for: .done, at: M.celebration + 2, plan: twirl).happy, 1)
    let start = M.expression(for: .working, at: 0)
    XCTAssertEqual(
      M.expression(from: start, toward: .done, after: M.celebration + 2).happy, 1, accuracy: 0.001)
  }
  func testBlinksAreBrief() {
    let openness = samples(0, 12, 0.01).map(M.blinkAt)
    XCTAssertLessThan(openness.min() ?? 1, 0.2)
    XCTAssertLessThan(Double(openness.filter { $0 < 1 }.count) / Double(openness.count), 0.15)
  }
  func testFarSideFeaturesAreHidden() {
    XCTAssertTrue(M.project(15, yaw: 0).visible)
    XCTAssertFalse(M.project(15, yaw: .pi).visible)
  }
  func testTrailsSplitIntoArcsBehindAndInFrontOfTheBody() {
    let arcs = M.orbitArcs(head: 1.5 * .pi, length: .pi, rx: 58, ry: 13, tilt: 0)
    XCTAssertFalse(arcs.back.isEmpty)
    XCTAssertFalse(arcs.front.isEmpty)
  }
  func testFaceInkPicksReadableColors() {
    XCTAssertEqual(M.faceInk("#1084FE"), "#fff9ee")
    XCTAssertEqual(M.faceInk("#FFE45C"), "#2b201b")
    XCTAssertEqual(M.faceInk("not-a-color"), "#fff9ee")
    XCTAssertEqual(M.faceInk("#C3C3C3"), "#2b201b")
    for color in AvatarConfig.colors { XCTAssertEqual(M.faceInk(color), "#fff9ee", color) }
    XCTAssertEqual(M.tint("#FF9800", 0.45), "#ffc673")
  }
  func testSmoothingIsContinuousAcrossStateChanges() {
    let now = Date()
    let working = M.Snapshot.entering(.working, at: now)
    let cue = M.Cue(since: now.timeIntervalSinceReferenceDate, plan: plan(.spin, M.workScan))
    // Leave mid-spin: the trails carry over and fade instead of vanishing.
    let midSpin = now.addingTimeInterval(M.workCycle - M.workSpin / 2)
    let before = M.frame(working, at: midSpin, still: false, cue: cue)
    let waiting = M.next(working, to: .waiting, at: midSpin, still: false, cue: cue)
    let after = M.frame(waiting, at: midSpin, still: false)
    XCTAssertGreaterThan(before.trailLevel, 0.9)
    XCTAssertEqual(after.trailLevel, before.trailLevel, accuracy: 0.0001)
    XCTAssertEqual(after.expression, before.expression)
    XCTAssertEqual(M.frame(waiting, at: midSpin.addingTimeInterval(0.7), still: false).trailLevel, 0)
    // The blocked exclamation settles in with the morph time constant.
    let blocked = M.next(M.Snapshot.entering(.idle, at: now), to: .blocked, at: now, still: false)
    XCTAssertEqual(M.frame(blocked, at: now, still: false).morph.bang, 0)
    XCTAssertGreaterThan(M.frame(blocked, at: now.addingTimeInterval(0.6), still: false).morph.bang, 0.98)
  }

  func testMotionPausedStopsAvatarTimelineAndMorphsUnderSheets() {
    XCTAssertFalse(AvatarMotion.timelinePaused(.working, reduceMotion: false, visible: true, active: true, settling: false, motionPaused: false))
    XCTAssertTrue(AvatarMotion.timelinePaused(.working, reduceMotion: false, visible: true, active: true, settling: false, motionPaused: true))
    XCTAssertTrue(AvatarMotion.timelinePaused(.idle, reduceMotion: false, visible: true, active: true, settling: true, motionPaused: true))
    XCTAssertTrue(AvatarView.animatesChange(state: .idle, reduceMotion: false, visible: true, active: true, motionPaused: false))
    XCTAssertFalse(AvatarView.animatesChange(state: .idle, reduceMotion: false, visible: true, active: true, motionPaused: true))
  }

  /// The marks drawn each frame are the same strokes as the web's path text, built without formatting or parsing it.
  func testTickPathsDrawTheSameStrokesAsTheirPathText() {
    for (level, side, top) in [(0.4, 1.0, 10.0), (1.0, -1.0, 2.0), (0.75, 1.0, 22.5)] {
      let segments = AvatarMotion.tickSegments(level: level, side: side, top: top)
      let text = AvatarMotion.tickMarks(level: level, side: side, top: top)
      XCTAssertEqual(segments.count, 3)
      XCTAssertEqual(text.count, segments.count)
      for (string, (start, end)) in zip(text, segments) {
        let numbers = string.split(whereSeparator: { "ML ".contains($0) }).compactMap { Double($0) }
        XCTAssertEqual(numbers.count, 4, string)
        for (parsed, exact) in zip(numbers, [start.x, start.y, end.x, end.y]) {
          XCTAssertEqual(parsed, Double(exact), accuracy: 0.005, string)
        }
      }
      let drawn = AvatarMotion.tickPath(level: level, side: side, top: top).boundingRect
      let parsed = SVGPath.parse(text.joined(separator: " ")).boundingRect
      for (a, b) in [(drawn.minX, parsed.minX), (drawn.minY, parsed.minY), (drawn.maxX, parsed.maxX), (drawn.maxY, parsed.maxY)] {
        XCTAssertEqual(a, b, accuracy: 0.01, "level \(level) side \(side) top \(top)")
      }
    }
    XCTAssertTrue(AvatarMotion.tickPath(level: 0.01, side: 1, top: 10).isEmpty, "No marks at rest")
    XCTAssertTrue(AvatarMotion.tickMarks(level: 0.01, side: 1, top: 10).isEmpty)
  }
}

/// What one turn shows, derived once per render.
@MainActor final class TurnPresentationTests: XCTestCase {
  func testTurnPresentationMatchesTurnDerivationsAndHandlesDuplicateMessageIds() {
    let incoming = Message(id: "in", role: "user", text: "Message from Planner: Check the gate")
    let reply = Message(id: "reply", role: "assistant", text: "The gate is shut",
      toolCall: ToolCall(id: "read-1", name: "read_file", status: "completed"),
      origin: MessageOrigin(kind: "agent", visibility: "activity", name: "Planner"))
    let narration = Message(id: "narr", role: "assistant", text: "Passing that along.",
      toolCall: ToolCall(id: "handoff-1", name: "message_agent", arguments: #"{"target":"Planner","message":"Done"}"#, status: "completed"))
    let subagent = Message(id: "sub", role: "tool", text: "", toolName: "delegate_task",
      toolCall: ToolCall(id: "sub-1", name: "delegate_task", status: "completed"))
    let reasoningOnly = ConversationTurn(id: "p", messages: [
      Message(id: "p", role: "user", text: "Think"),
      Message(id: "r", role: "assistant", text: "Answer", reasoning: "Step by step"),
    ])
    let mixed = Conversation(botId: "b", messages: [incoming, reply, narration, subagent], activity: Activity(state: .idle), files: []).presentationTurns[0]
    let mixedSimple = TurnPresentation(turn: mixed, advanced: false)
    XCTAssertEqual(mixedSimple.visible.map(\.id), ["in", "reply", "narr", "agent-call:narr"])
    XCTAssertEqual(mixedSimple.rows.map(\.id), ["exchange-in", "message-narr", "exchange-agent-call:narr", "work"])
    XCTAssertEqual(mixedSimple.groups.map(\.id), ["Tool calls", "Subagents"])
    XCTAssertEqual(mixedSimple.summary.detail, "1 tool call, 1 subagent")

    let reasoningSimple = TurnPresentation(turn: reasoningOnly, advanced: false)
    XCTAssertEqual(reasoningSimple.rows.map(\.id), ["message-p", "message-r"])
    XCTAssertEqual(reasoningSimple.reasoning, ["Step by step"])
    XCTAssertEqual(reasoningSimple.summary.label(live: false), "Reasoning")
    let reasoningAdv = TurnPresentation(turn: reasoningOnly, advanced: true)
    XCTAssertEqual(reasoningAdv.rows.map(\.id), ["message-p", "work", "message-r"])

    for turn in [mixed, reasoningOnly] {
      for advanced in [false, true] {
        let p = TurnPresentation(turn: turn, advanced: advanced)
        XCTAssertEqual(p.visible, turn.displayMessages.filter { $0.isConversationVisible || $0.isAgentExchange })
        XCTAssertEqual(p.rows, turn.transcriptRows(advanced: advanced))
        XCTAssertEqual(p.groups, turn.intermediateGroups)
        XCTAssertEqual(p.reasoning, turn.reasoning)
        XCTAssertEqual(p.summary, WorkSummary(turn))
        XCTAssertEqual(p.threads, turn.t3Threads)
      }
    }
    // Duplicate message IDs from the server must not trap when building transcript rows.
    let duplicate = ConversationTurn(id: "dup", messages: [
      Message(id: "same", role: "user", text: "First"),
      Message(id: "same", role: "assistant", text: "Second"),
    ])
    let dupPresentation = TurnPresentation(turn: duplicate, advanced: false)
    XCTAssertEqual(dupPresentation.rows.count, 2)
  }

  func testTurnPresentationFortyToolTurnPerformance() {
    let base = Date(timeIntervalSince1970: 1_781_510_400)
    var messages: [Message] = [
      Message(id: "u-0", role: "user", text: "Check every sensor on the ranch", createdAt: ServerDate.string(base)),
    ]
    for i in 0..<40 {
      let start = ServerDate.string(base.addingTimeInterval(Double(i * 2 + 1)))
      let end = ServerDate.string(base.addingTimeInterval(Double(i * 2 + 2)))
      let call = ToolCall(id: "call-\(i)", name: "sensor_read_\(i)", arguments: "{\"id\":\(i)}", status: "completed",
        result: "ok", startedAt: start, completedAt: end)
      messages.append(Message(id: "tool-\(i)", role: "tool", text: "Sensor \(i) ok", createdAt: end, toolName: call.name, toolCall: call))
    }
    messages.append(Message(id: "reply-inflight", role: "assistant", text: "All 40 sensors report nominal readings.",
      createdAt: ServerDate.string(base.addingTimeInterval(90)), reasoning: "Checked all sensors in order."))
    let turn = ConversationTurn(id: "u-0", messages: messages, replyStart: "reply-inflight")

    let iterations = 200
    let t0 = CFAbsoluteTimeGetCurrent()
    var count = 0
    for _ in 0..<iterations {
      let p = TurnPresentation(turn: turn, advanced: false)
      let live = LiveWork(presentation: p, toolCalls: nil)
      count += p.visible.count + p.rows.count + p.groups.count + p.threads.count + p.summary.counts.count + (live.receipt == nil ? 0 : 1)
    }
    let elapsedMs = (CFAbsoluteTimeGetCurrent() - t0) * 1000.0
    print(String(format: "PERF_TURN_PRESENTATION_40 total_ms=%.3f per_iter_ms=%.4f checksum=%d", elapsedMs, elapsedMs / Double(iterations), count))
    XCTAssertGreaterThan(count, 0)
  }
}
