import XCTest
import Foundation
@testable import AgentInterface

/// Unit tests covering the explicit iOS state machines:
/// - `RoomSessionState` (`GroupConversationView`)
/// - `BotSubmission` & `AppStore.discardUnconfirmedSubmission(botId:)`
/// - `MessageQueueController` fencing & durable `moveQueuedMessageToDraft`
/// - `PreferencesSyncState` & `preferencesEditEpoch`
/// - `AppStore+Drafts` tracked retry tasks & offline/suspend gating
/// - `ConnectionRetryMachine` (`ComputerView` & `TerminalView`)
/// - `CatalogLoadTracker` & `ConnectFlowPhase` (`ModelPickerView`)
/// - `DetailLoadState` & `RoutineAdvancedLoadRules` (`BotSettingsView`)
/// - `TranscriptScrollState` & `AppStore.loadEarlier() -> LoadEarlierResult`
@MainActor final class StateMachineTests: NativeContractTestCase {

  // MARK: 1. GroupConversationView RoomSessionState

  func testRoomSessionStateResetsCleanlyAndGuardsReentrantSends() throws {
    var session = RoomSessionState(scope: "scope-a", roomId: "room-1", generation: 1)
    let first = GroupSend(requestId: "req-1", threadId: "", text: "First")
    let second = GroupSend(requestId: "req-2", threadId: "", text: "Second")

    XCTAssertTrue(session.beginSend(first))
    XCTAssertTrue(session.isBusy)
    XCTAssertEqual(session.sendPhase, .sending(first))
    XCTAssertFalse(session.beginSend(second), "Reentrant send must be rejected while busy")
    XCTAssertFalse(session.beginStop(), "Stop must be rejected while a send is in flight")

    // Stale completion from another generation, room, or scope cannot clear the active send.
    session.endAction(scope: "scope-a", roomId: "room-1", generation: 0)
    session.endAction(scope: "scope-b", roomId: "room-1", generation: 1)
    session.endAction(scope: "scope-a", roomId: "room-2", generation: 1)
    XCTAssertTrue(session.isBusy)

    session.endAction(scope: "scope-a", roomId: "room-1", generation: 1)
    XCTAssertFalse(session.isBusy)
    XCTAssertEqual(session.sendPhase, .idle)

    session.pending = first
    session.error = "Room error"
    session.markMissing()
    XCTAssertTrue(session.isMissing)
    XCTAssertNil(session.error)
    XCTAssertTrue(session.events.isEmpty)

    // Re-initializing for a new (scope, roomId) leaves nothing from the prior room.
    let fresh = RoomSessionState(scope: "scope-a", roomId: "room-2", generation: 2)
    XCTAssertNil(fresh.pending)
    XCTAssertNil(fresh.error)
    XCTAssertFalse(fresh.isMissing)
    XCTAssertFalse(fresh.isBusy)
    XCTAssertTrue(fresh.combined)
  }

  func testRoomSessionStateApplyLoadedCountsUnseenWhenNotFollowing() throws {
    var session = RoomSessionState(scope: "scope-a", roomId: "room-1", generation: 1)
    session.followingLatest = false
    let state = GroupState(
      room: GroupRoom(room_id: "room-1", name: "Room", members: []),
      driver_status: nil
    )
    let page1 = try JSONDecoder().decode(
      GroupPage.self,
      from: Data("""
        {"events":[{"event_id":"e1","seq":1,"kind":"message.user","created_at":1,"payload":{"text":"Hi"}}],"cursor":1,"has_more":false}
        """.utf8)
    )
    session.applyLoaded(state, page1)
    XCTAssertEqual(session.events.count, 1)
    XCTAssertEqual(session.unseenCount, 0, "Initial load does not count as unseen")

    let page2 = try JSONDecoder().decode(
      GroupPage.self,
      from: Data("""
        {"events":[{"event_id":"e2","seq":2,"kind":"message.member","created_at":2,"payload":{"text":"Reply"}}],"cursor":2,"has_more":false}
        """.utf8)
    )
    session.applyLoaded(state, page2)
    XCTAssertEqual(session.events.count, 2)
    XCTAssertEqual(session.unseenCount, 1)
  }

  // MARK: 2. BotSubmission & discardUnconfirmedSubmission(botId:)

  func testDiscardUnconfirmedSubmissionInspectsTargetBotNotSelectedBotSending() async throws {
    let server = NativeMockServer()
    server.addFamilyBot()
    let value = try store(server)
    defer { clean(server, value) }

    // Bot "bot" is currently selected and actively sending.
    let activeSend = PendingSubmission(
      requestId: "req-bot", botId: "bot", text: "Sending now", attachments: [], reviewedInterruption: false
    )
    value.submissions["bot"] = .sending(activeSend)
    XCTAssertTrue(value.sending)

    // Bot "family" has an unconfirmed submission awaiting confirmation with sentHash + sentBase saved.
    let unconfirmed = PendingSubmission(
      requestId: "req-family", botId: "family", text: "Queued for family", attachments: [],
      reviewedInterruption: false, draftBaseRevision: 4
    )
    value.submissions["family"] = .awaitingConfirmation(unconfirmed, nil)
    let familyDraft = Draft(
      text: "Queued for family", attachments: [], dirty: false,
      baseRevision: 4, sentHash: Draft.contentHash(unconfirmed.text, unconfirmed.attachments), sentBase: 4
    )
    value.save(familyDraft, value.key(.draft, "family"))

    // Discarding "family" must succeed even while selected "bot" is `.sending`.
    value.discardUnconfirmedSubmission(botId: "family")
    XCTAssertNil(value.submissions["family"])
    let restoredFamily: Draft? = value.read(value.key(.draft, "family"))
    XCTAssertEqual(restoredFamily?.text, "Queued for family")
    XCTAssertNil(restoredFamily?.sentHash, "Discard must clear sentHash")
    XCTAssertNil(restoredFamily?.sentBase, "Discard must clear sentBase")
    XCTAssertEqual(restoredFamily?.dirty, true)

    // Discarding "bot" itself while it is `.sending` must be ignored.
    value.discardUnconfirmedSubmission(botId: "bot")
    XCTAssertEqual(value.submissions["bot"], .sending(activeSend))
  }

  func testBotSubmissionLifecycleAccessors() {
    let sub = PendingSubmission(
      requestId: "r1", botId: "bot", text: "Hello", attachments: [], reviewedInterruption: false
    )
    let receipt = Receipt(requestId: "r1", status: "accepted", runId: "run-1", messageId: nil, message: nil)

    let sending = BotSubmission.sending(sub)
    XCTAssertTrue(sending.isSending)
    XCTAssertEqual(sending.sendingRequestId, "r1")
    XCTAssertEqual(sending.pending, sub)
    XCTAssertNil(sending.receipt)

    let awaiting = BotSubmission.awaitingConfirmation(sub, nil)
    XCTAssertFalse(awaiting.isSending)
    XCTAssertNil(awaiting.sendingRequestId)
    XCTAssertEqual(awaiting.pending, sub)
    XCTAssertNil(awaiting.receipt)

    let settled = BotSubmission.settled(sub, receipt)
    XCTAssertFalse(settled.isSending)
    XCTAssertNil(settled.pending)
    XCTAssertEqual(settled.receipt, receipt)
  }

  // MARK: 3. MessageQueueController fencing & durable move-to-draft

  func testMessageQueueControllerDropsStaleLoadAfterBind() async throws {
    let server = NativeMockServer()
    let api = client(server)
    defer { clean(server) }

    let controller = MessageQueueController()
    controller.bind(scope: "scope-1", botId: "bot")
    XCTAssertEqual(controller.generation, 1)
    controller.items = [QueuedMessage(id: "q1", text: "Old item", attachments: nil, senderId: nil, createdAt: nil)]
    controller.error = "Old error"

    // Binding to a new bot bumps generation and resets items/error/busy.
    controller.bind(scope: "scope-1", botId: "family")
    XCTAssertEqual(controller.generation, 2)
    XCTAssertTrue(controller.items.isEmpty)
    XCTAssertNil(controller.error)
    XCTAssertFalse(controller.busy)

    // A change started for an older scope is rejected immediately without mutating state.
    let staleChanged = await controller.change(api, botId: "family", scope: "scope-1", done: "Done") {
      controller.bind(scope: "scope-2", botId: "family")
      return BotQueue(items: [QueuedMessage(id: "q2", text: "Stale", attachments: nil, senderId: nil, createdAt: nil)])
    }
    XCTAssertFalse(staleChanged)
    XCTAssertTrue(controller.items.isEmpty, "Result from superseded scope must be dropped")
    XCTAssertFalse(controller.busy)
  }

  func testMoveWaitsForAllDistinctFilesWhenCapacityChangesDuringCancel() async throws {
    let server = NativeMockServer()
    let value = try store(server)
    defer { clean(server, value) }
    let files = (0..<UploadRules.maxAttachments).map { FileRef(id: "f\($0)", name: "photo.png", mime: "image/png") }
    value.draft.attachments = files
    let extra = FileRef(id: "extra", name: "notes.txt", mime: "text/plain")
    let item = QueuedMessage(id: "move", text: "Notes", attachments: [files[0], extra, extra])
    XCTAssertEqual(value.moveProblem(files: item.attachments!, botId: "bot"), "Free 1 attachment slot to move this message.")
    XCTAssertNotNil(value.moveQueuedMessageToDraft(item))
    await value.deliverAdditions()
    XCTAssertEqual(value.draft.text, "Send this")
    XCTAssertEqual(value.savedAdditions().first?.attachments, item.attachments)
    value.draft.attachments.removeLast()
    await value.deliverAdditions()
    XCTAssertEqual(value.draft.text, "Send this\n\nNotes")
    XCTAssertEqual(value.draft.attachments, Array(files.dropLast()) + [extra])
    XCTAssertTrue(value.savedAdditions().isEmpty)
  }

  func testMoveQueuedMessageToDraftStagesDurablyWhenSelectionChangedOrSending() async throws {
    let server = NativeMockServer()
    server.addFamilyBot()
    let value = try store(server)
    defer { clean(server, value) }

    let item = QueuedMessage(
      id: "q-move",
      text: "Bring the lantern",
      attachments: [FileRef(id: "f1", name: "map.txt", mime: "text/plain")],
      senderId: nil,
      createdAt: nil
    )

    // Case A: selectedBotId is "bot", but the cancelled queue item belonged to "family".
    // It must be staged durably as a DraftAddition with `.queue` source instead of being dropped.
    let overflow = value.moveQueuedMessageToDraft(item, botId: "family", scope: value.scope)
    XCTAssertEqual(overflow, 0)
    XCTAssertTrue(
      value.additions.contains { $0.botId == "family" && $0.source == .queue && $0.text == "Bring the lantern" },
      "Off-screen move-to-draft must stage durably"
    )
    XCTAssertEqual(value.draft.text, "Send this", "Current open chat draft must remain untouched")

    // Case B: selectedBotId is "bot", and "bot" is actively sending.
    let activeSend = PendingSubmission(
      requestId: "req-active", botId: "bot", text: "In flight", attachments: [], reviewedInterruption: false
    )
    value.submissions["bot"] = .sending(activeSend)
    let stagedWhileSending = value.moveQueuedMessageToDraft(item, botId: "bot", scope: value.scope)
    XCTAssertEqual(stagedWhileSending, 0)
    XCTAssertTrue(value.holdsAdditions("bot"), "Active send must hold additions until settled")
    XCTAssertTrue(
      value.additions.contains { $0.botId == "bot" && $0.source == .queue && $0.text == "Bring the lantern" },
      "Move-to-draft during active send must stage durably"
    )
    XCTAssertEqual(value.draft.text, "Send this")

    // Once the send settles, delivering additions lands both text and attachment into the draft.
    value.submissions["bot"] = nil
    await value.deliverAdditions()
    XCTAssertFalse(value.holdsAdditions("bot"))
    XCTAssertFalse(value.additions.contains { $0.botId == "bot" })
    XCTAssertTrue(value.draft.text.contains("Bring the lantern"))
    XCTAssertTrue(value.draft.attachments.contains(where: { $0.id == "f1" }))
  }

  // MARK: 4. PreferencesSyncState & editEpoch

  func testPreferencesSyncStateContinuesDrainingNewerEditWhenEarlierSaveFails() {
    var sync = PreferencesSyncState.clean
    var first = Preferences()
    first.theme = "dark"
    first.chatStyle = "classic"

    var second = first
    second.ownBubble = "solid"

    XCTAssertTrue(sync.enqueue(first, changed: [.chatStyle]))
    XCTAssertTrue(sync.isSaving)
    XCTAssertFalse(sync.enqueue(second, changed: [.ownBubble]), "Already draining; must queue instead")

    // Earlier save fails, but newer queued edit must NOT be stranded: it continues with merged choices.
    let next = sync.finishInFlight(saved: false, failureMessage: "Temporary failure")
    XCTAssertEqual(next?.0, second)
    XCTAssertEqual(next?.1, [.chatStyle, .ownBubble])
    XCTAssertTrue(sync.isSaving)
    XCTAssertFalse(sync.hasFailed)

    // Once the retry succeeds, state returns to `.clean`.
    let done = sync.finishInFlight(saved: true, failureMessage: nil)
    XCTAssertNil(done)
    XCTAssertEqual(sync, .clean)
    XCTAssertNil(sync.draft)
    XCTAssertFalse(sync.hasFailed)
  }

  func testDiscardPreferenceChangesBumpsEpochAndPreventsInFlightResurrection() async throws {
    let server = NativeMockServer(), value = try store(server)
    defer { clean(server, value) }

    server.hold("/api/preferences")
    var dark = try XCTUnwrap(value.bootstrap?.preferences)
    dark.theme = "dark"
    let epochBefore = value.preferencesEditEpoch
    value.queuePreferences(dark)
    try await server.waitForHeld("/api/preferences")
    XCTAssertTrue(value.preferencesSaving)

    // User discards changes while the save is still in flight.
    value.discardPreferenceChanges()
    XCTAssertEqual(value.preferencesEditEpoch, epochBefore + 1)
    XCTAssertEqual(value.preferencesSync, .clean)
    XCTAssertNil(value.preferencesDraft)
    XCTAssertFalse(value.preferencesSaveFailed)

    // In-flight save now fails: stale failure must not resurrect draft or set preferencesSaveFailed.
    server.failHeld("/api/preferences")
    // Absence: allow the failed in-flight response to settle and confirm state remains clean.
    try await Task.sleep(for: .milliseconds(50))
    XCTAssertEqual(value.preferencesSync, .clean)
    XCTAssertNil(value.preferencesDraft)
    XCTAssertFalse(value.preferencesSaveFailed)
  }

  // MARK: 5. AppStore+Drafts tracked retry tasks & offline/suspend gating

  func testDraftRetryTasksCancelOnSuspendOfflineAndAccountReset() async throws {
    let server = NativeMockServer(), value = try store(server)
    defer { clean(server, value) }

    server.failDraftSaves(true)
    value.draft = Draft(text: "Needs retry", attachments: [], dirty: true)
    let retryKey = try XCTUnwrap(value.key(.draft, "bot"))
    value.ensureDraftSaved("bot")
    try await until { value.draftRetryTasks[retryKey] != nil }
    XCTAssertEqual(value.draftSaveFailures[retryKey], 1)
    XCTAssertNotNil(value.draftRetryAt[retryKey])

    // Going offline cancels tracked retry tasks and gates new saves.
    value.deviceOffline = true
    XCTAssertTrue(value.draftRetryTasks.isEmpty)
    let putsWhileOffline = server.draftSaves("bot").count
    value.ensureDraftSaved("bot")
    // Absence: confirm no draft PUT is dispatched while offline.
    try await Task.sleep(for: .milliseconds(30))
    XCTAssertEqual(server.draftSaves("bot").count, putsWhileOffline, "Offline gate must skip draft PUT")

    // Coming back online flushes dirty drafts once server recovers.
    server.failDraftSaves(false)
    value.draftRetryAt[retryKey] = nil
    value.deviceOffline = false
    try await until { value.draft.dirty != true }
    XCTAssertNotEqual(value.draft.dirty, true)

    // Suspending cancels retry tasks, finishes its one background flush without rescheduling, and gates ensureDraftSaved.
    server.failDraftSaves(true)
    value.draft = Draft(text: "Suspend check", attachments: [], dirty: true)
    value.ensureDraftSaved("bot")
    try await until { !value.draftRetryTasks.isEmpty }
    let putsBeforeSuspend = server.draftSaves("bot").count
    value.suspend()
    try await until {
      server.draftSaves("bot").count == putsBeforeSuspend + 1 && value.draftSavesInFlight.isEmpty
    }
    XCTAssertTrue(value.draftRetryTasks.isEmpty, "Failed background flush while suspended must not schedule a retry")
    let putsWhileSuspended = server.draftSaves("bot").count
    value.ensureDraftSaved("bot")
    // Absence: confirm no draft PUT is dispatched while suspended.
    try await Task.sleep(for: .milliseconds(30))
    XCTAssertEqual(server.draftSaves("bot").count, putsWhileSuspended, "Suspended gate must skip draft PUT")

    // Account reset clears retry tasks, failure counters, and retry timestamps.
    value.draftSaveFailures[retryKey] = 3
    value.draftRetryAt[retryKey] = .now
    value.resetAccountContent()
    XCTAssertTrue(value.draftRetryTasks.isEmpty)
    XCTAssertTrue(value.draftSaveFailures.isEmpty)
    XCTAssertTrue(value.draftRetryAt.isEmpty)
  }

  func testDraftSaveStopsRetryingOnAssistantNotFoundAndStillRetriesServerErrors() async throws {
    let server = NativeMockServer(), value = try store(server)
    defer { clean(server, value) }

    let retryKey = try XCTUnwrap(value.key(.draft, "bot"))
    value.draft = Draft(text: "Keep my words", attachments: [], dirty: true)
    value.persistDraft()
    server.hideBot()
    do {
      try await value.saveDraft(value.draft, botId: "bot")
      XCTFail("Expected assistant_not_found error")
    } catch let error as APIError {
      XCTAssertEqual(error.code, "assistant_not_found")
    }
    XCTAssertNil(value.draftRetryTasks[retryKey])
    XCTAssertNil(value.draftSaveFailures[retryKey])
    XCTAssertNil(value.draftRetryAt[retryKey])
    XCTAssertEqual(value.draft.text, "Keep my words")

    // A 500 server error still schedules a retry on backoff.
    let retryServer = NativeMockServer(), retryStore = try store(retryServer)
    defer { clean(retryServer, retryStore) }
    let secondKey = try XCTUnwrap(retryStore.key(.draft, "bot"))
    retryServer.failDraftSaves(true)
    retryStore.draft = Draft(text: "Retry me", attachments: [], dirty: true)
    do {
      try await retryStore.saveDraft(retryStore.draft, botId: "bot")
      XCTFail("Expected server error")
    } catch {}
    XCTAssertNotNil(retryStore.draftRetryTasks[secondKey])
    XCTAssertEqual(retryStore.draftSaveFailures[secondKey], 1)
    XCTAssertNotNil(retryStore.draftRetryAt[secondKey])
  }

  // MARK: 6. ConnectionRetryMachine

  func testConnectionRetryMachineIgnoresOverlappingDropsAndExhaustsToFailed() {
    // First drop schedules retry attempt 1.
    let step1 = ConnectionRetryMachine.transition(
      .connected, attempt: 0, event: .disconnected("Lost."), failedSuffix: "Try again.",
      retryDelay: { attempt in attempt < 2 ? .seconds(attempt + 1) : nil }
    )
    XCTAssertFalse(step1.ignored)
    XCTAssertEqual(step1.phase, .waitingRetry(attempt: 1, delay: .seconds(1)))
    XCTAssertEqual(step1.attempt, 1)
    XCTAssertEqual(step1.scheduleRetry, .seconds(1))

    // Overlapping drops/failures/deadlines in `.waitingRetry`, `.ended`, and `.failed` are ignored.
    for blocked in [
      ConnectionRetryPhase.waitingRetry(attempt: 1, delay: .seconds(1)),
      .ended,
      .failed("Already failed")
    ] {
      for event in [
        ConnectionRetryEvent.disconnected("Again"),
        .failed("Failed"),
        .deadline("Timed out")
      ] {
        let ignored = ConnectionRetryMachine.transition(
          blocked, attempt: 1, event: event, failedSuffix: "Try again.",
          retryDelay: { _ in .seconds(1) }
        )
        XCTAssertTrue(ignored.ignored, "\(event) must be ignored in \(blocked)")
        XCTAssertEqual(ignored.phase, blocked)
        XCTAssertNil(ignored.scheduleRetry)
      }
    }

    // Exhausted retries transition to `.failed` with suffix.
    let terminal = ConnectionRetryMachine.transition(
      .reconnecting, attempt: 2, event: .failed("Disconnected."), failedSuffix: "Tap reconnect.",
      retryDelay: { attempt in attempt < 2 ? .seconds(1) : nil }
    )
    XCTAssertFalse(terminal.ignored)
    XCTAssertEqual(terminal.phase, .failed("Disconnected. Tap reconnect."))
    XCTAssertNil(terminal.scheduleRetry)

    // `.connected` resets attempt back to 0.
    let recovered = ConnectionRetryMachine.transition(
      .reconnecting, attempt: 2, event: .connected, failedSuffix: ""
    )
    XCTAssertEqual(recovered.phase, .connected)
    XCTAssertEqual(recovered.attempt, 0)
  }

  func testConnectionRetryMachineCancelResetsAndBumpsEpoch() {
    let machine = ConnectionRetryMachine()
    let epoch1 = machine.beginAttach(fresh: true)
    XCTAssertEqual(machine.phase, .opening)
    machine.handleDrop(.disconnected("Drop"), epoch: epoch1, failedSuffix: "Retry.") {}
    XCTAssertTrue(machine.phase.isWaitingRetry)
    XCTAssertNotNil(machine.retryTask)

    machine.cancel(resetPhase: true)
    XCTAssertNil(machine.retryTask)
    XCTAssertEqual(machine.phase, .opening)
    XCTAssertEqual(machine.attempt, 0)
    XCTAssertGreaterThan(machine.epoch, epoch1)

    // Stale drop with old epoch is ignored.
    machine.handleDrop(.disconnected("Stale"), epoch: epoch1, failedSuffix: "Retry.") {}
    XCTAssertEqual(machine.phase, .opening)
  }

  // MARK: 7. ModelPickerView CatalogLoadTracker & ConnectFlowPhase

  func testCatalogLoadTrackerIgnoresStaleGenerations() {
    var tracker = CatalogLoadTracker()
    let g1 = tracker.begin(hasCached: false, refresh: false)
    XCTAssertEqual(tracker.state, .loading)

    let g2 = tracker.begin(hasCached: true, refresh: true)
    XCTAssertEqual(tracker.state, .refreshing)
    XCTAssertGreaterThan(g2, g1)

    // Older non-refresh load completing cannot overwrite the newer refresh.
    XCTAssertFalse(tracker.succeed(generation: g1))
    XCTAssertFalse(tracker.fail(generation: g1, message: "Old error", hadCached: false, wasRefresh: false))
    XCTAssertEqual(tracker.state, .refreshing)

    XCTAssertTrue(tracker.succeed(generation: g2))
    XCTAssertEqual(tracker.state, .loaded)
  }

  func testConnectFlowPhaseFencesPollUpdates() {
    let pending = ProviderLoginFlow(
      flowId: "flow-1", kind: "device", status: "pending", message: "Waiting", accountId: "acc-1"
    )
    let completed = ProviderLoginFlow(
      flowId: "flow-1", kind: "device", status: "completed", message: "Done", accountId: "acc-1"
    )

    XCTAssertTrue(ConnectFlowPhase.polling(pending).acceptsPollUpdate(for: "flow-1"))
    XCTAssertFalse(ConnectFlowPhase.polling(pending).acceptsPollUpdate(for: "flow-2"))
    XCTAssertFalse(ConnectFlowPhase.polling(completed).acceptsPollUpdate(for: "flow-1"))
    XCTAssertFalse(ConnectFlowPhase.cancelling(pending).acceptsPollUpdate(for: "flow-1"))
    XCTAssertFalse(ConnectFlowPhase.done.acceptsPollUpdate(for: "flow-1"))
    XCTAssertTrue(ConnectFlowPhase.cancelling(pending).isBusy)
    XCTAssertFalse(ConnectFlowPhase.polling(pending).isBusy)

    var transient = ConnectFlowPhase.polling(pending)
    XCTAssertEqual(
      transient.applyPollFailure(status: 502, message: "Bad gateway", for: "flow-1"),
      "Bad gateway"
    )
    XCTAssertEqual(transient, .polling(pending))
    XCTAssertTrue(transient.acceptsPollUpdate(for: "flow-1"))

    var expired = ConnectFlowPhase.polling(pending)
    XCTAssertEqual(
      expired.applyPollFailure(status: 404, message: "Not found", for: "flow-1"),
      ConnectFlowPhase.expiredMessage
    )
    XCTAssertEqual(expired, .idle)
    XCTAssertFalse(expired.acceptsPollUpdate(for: "flow-1"))

    var mismatched = ConnectFlowPhase.polling(pending)
    XCTAssertNil(mismatched.applyPollFailure(status: 404, message: "Not found", for: "flow-2"))
    XCTAssertEqual(mismatched, .polling(pending))
  }

  // MARK: 8. BotSettingsView DetailLoadState & RoutineAdvancedLoadRules

  func testDetailLoadStateKeysByClientAndCoalescesLoads() {
    final class DummyClient {}
    let clientA = DummyClient()
    let clientB = DummyClient()
    let idA = ObjectIdentifier(clientA)
    let idB = ObjectIdentifier(clientB)

    var state = DetailLoadState.idle
    XCTAssertTrue(state.shouldStartLoad(for: idA))

    state = .loading(idA)
    XCTAssertFalse(state.shouldStartLoad(for: idA), "Duplicate load for same client coalesces")
    XCTAssertTrue(state.shouldStartLoad(for: idB), "New client reloads cleanly")

    state = .loaded(idA)
    XCTAssertTrue(state.isLoaded(for: idA))
    XCTAssertFalse(state.isLoaded(for: idB))
    XCTAssertFalse(state.shouldStartLoad(for: idA))
    XCTAssertTrue(state.shouldStartLoad(for: idB))

    state = .failed(idA, "Network error")
    XCTAssertEqual(state.error(for: idA), "Network error")
    XCTAssertNil(state.error(for: idB))
    XCTAssertTrue(state.shouldStartLoad(for: idA), "Failed state permits retry")
  }

  func testRoutineAdvancedLoadRulesRequireSuccessAndMatchingScope() {
    XCTAssertTrue(
      RoutineAdvancedLoadRules.isLoaded(errors: [], startedScope: "s1", currentScope: "s1", cancelled: false)
    )
    XCTAssertFalse(
      RoutineAdvancedLoadRules.isLoaded(errors: ["Rooms failed"], startedScope: "s1", currentScope: "s1", cancelled: false)
    )
    XCTAssertFalse(
      RoutineAdvancedLoadRules.isLoaded(errors: [], startedScope: "s1", currentScope: "s1", cancelled: true)
    )
    XCTAssertFalse(
      RoutineAdvancedLoadRules.isLoaded(errors: [], startedScope: "s1", currentScope: "s2", cancelled: false)
    )
    XCTAssertTrue(
      RoutineAdvancedLoadRules.shouldPublishSnapshot(startedScope: "s1", currentScope: "s1", cancelled: false)
    )
    XCTAssertFalse(
      RoutineAdvancedLoadRules.shouldPublishSnapshot(startedScope: "s1", currentScope: "s2", cancelled: false)
    )
    XCTAssertFalse(
      RoutineAdvancedLoadRules.shouldPublishSnapshot(startedScope: "s1", currentScope: "s1", cancelled: true)
    )
  }

  // MARK: 9. TranscriptScrollState & AppStore.loadEarlier() -> LoadEarlierResult

  func testTranscriptScrollStateTransitionsAndBotEpochFencing() {
    var scroll = TranscriptScrollState()
    XCTAssertTrue(scroll.mode.isFollowing)

    scroll.beginOpeningCard(target: "card-1")
    XCTAssertEqual(scroll.mode, .openingCard(target: "card-1"))
    scroll.finishOpeningCard(atBottom: false)
    XCTAssertEqual(scroll.mode, .attention(target: "card-1"))
    XCTAssertTrue(scroll.clearAttentionIfRemoved(pendingIds: []))
    XCTAssertTrue(scroll.mode.isFollowing)

    scroll.beginSend()
    XCTAssertTrue(scroll.mode.isWaitingForSentAnchor)
    XCTAssertTrue(scroll.attachSentAnchor(requestId: "req-9"))
    XCTAssertEqual(scroll.mode, .anchoringSend(requestId: "req-9", scrollPending: true))

    // `.skipped` never marks `earlierFailed`; `.failed` only marks it for matching `botEpoch`.
    let epoch1 = scroll.botEpoch
    scroll.applyLoadEarlier(.skipped, epoch: epoch1)
    XCTAssertFalse(scroll.earlierFailed)
    scroll.applyLoadEarlier(.failed, epoch: epoch1)
    XCTAssertTrue(scroll.earlierFailed)
    scroll.applyLoadEarlier(.loaded, epoch: epoch1)
    XCTAssertFalse(scroll.earlierFailed)

    // Resetting for another bot bumps `botEpoch` and fences stale failures.
    scroll.resetForBot()
    XCTAssertEqual(scroll.botEpoch, epoch1 + 1)
    scroll.applyLoadEarlier(.failed, epoch: epoch1)
    XCTAssertFalse(scroll.earlierFailed, "Stale botEpoch failure must be ignored")
  }

  func testStoreLoadEarlierReturnsExplicitLoadEarlierResult() async throws {
    let server = NativeMockServer()
    server.serveHistory(ids(1...30))
    let value = try store(server)
    defer { clean(server, value) }

    await value.refreshConversation()
    // When there are earlier messages and request fails, returns `.failed`.
    server.failConversation(true)
    let failedResult = await value.loadEarlier()
    XCTAssertEqual(failedResult, .failed)

    // When request succeeds, returns `.loaded`.
    server.failConversation(false)
    let loadedResult = await value.loadEarlier()
    XCTAssertEqual(loadedResult, .loaded)

    // When all messages are already loaded (no earlier remaining), returns `.skipped`.
    let skippedResult = await value.loadEarlier()
    XCTAssertEqual(skippedResult, .skipped)
  }
}
