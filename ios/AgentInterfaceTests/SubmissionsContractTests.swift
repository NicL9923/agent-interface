import XCTest
import Foundation
@testable import AgentInterface

@MainActor final class SubmissionsContractTests: NativeContractTestCase {
    func testAnAssistantThatBecomesSomeoneElsesPersonalOneReturnsHomeAndStopsAsking() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        server.hideBot()
        await value.refreshConversation()
        XCTAssertNil(value.selectedBotId); XCTAssertNil(value.conversation); XCTAssertEqual(value.leftBotId, "bot")
        XCTAssertEqual(value.notice, "That assistant is no longer available to you.")
        XCTAssertNil(value.error); XCTAssertFalse(value.appUnavailable)
        await value.refreshBootstrap()
        XCTAssertNil(value.selectedBotId, "home stays open instead of opening another assistant")
        let reads = server.requestCount("/api/bots/bot/conversation")
        await value.refreshConversation()
        XCTAssertEqual(server.requestCount("/api/bots/bot/conversation"), reads)
        await value.select("family")
        XCTAssertNil(value.notice)
    }

    func testTheRosterDroppingTheOpenAssistantLeavesItAndAnOwnDeletionLeavesQuietly() async throws {
        for deleted in [false, true] {
            let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
            server.hideBot()
            if deleted { value.deletedBotId = "bot" }
            await value.refreshBootstrap()
            XCTAssertNil(value.selectedBotId)
            XCTAssertEqual(value.notice, deleted ? nil : "That assistant is no longer available to you.")
        }
    }

    func testMakingAnAssistantEveryoneSeesPersonalNeedsConfirmation() throws {
        let shared = Bot(id: "family", name: "Family", model: "test", shared: true, activity: .idle)
        var mine = shared; mine.shared = false; mine.ownerId = "one"
        var legacy = shared; legacy.shared = false
        for (bot, expected) in [(shared, true), (legacy, true), (mine, false)] {
            var input = BotInput(bot: bot); input.shared = false
            XCTAssertEqual(input.hidesFromHousehold(bot), expected, bot.ownerId ?? String(bot.shared))
        }
        var input = BotInput(bot: nil); input.shared = false
        XCTAssertFalse(input.hidesFromHousehold(nil), "a new assistant hides nothing from anyone")
        let encoded = { (value: BotInput) in try JSONSerialization.jsonObject(with: JSONEncoder().encode(value)) as? [String: Any] ?? [:] }
        XCTAssertNil(try encoded(input)["confirmPrivate"])
        input.confirmPrivate = true
        XCTAssertEqual(try encoded(input)["confirmPrivate"] as? Bool, true)
    }

    func testAMissingGroupKeepsNoPrivateIdentityAndPrivateRoutinesNotifyOnlyTheOwner() {
        let room = GroupRoom(room_id: "ledger", name: "Ledger room", members: [GroupMember(member_id: "zq-ledger", profile: "zq-ledger", handle: "zq-ledger", display_name: "Moonlit Saddle Ledger")])
        XCTAssertEqual(GroupConversationView.identity(room, missing: false).members, "Moonlit Saddle Ledger (@zq-ledger)")
        let gone = GroupConversationView.identity(room, missing: true)
        XCTAssertEqual(gone.title, "Group chat"); XCTAssertNil(gone.members)
        let household = [Member(id: "one", name: "One", email: "one@example.test"), Member(id: "two", name: "Two", email: "two@example.test")]
        var bot = Bot(id: "books", name: "Books", model: "test", shared: true, activity: .idle)
        XCTAssertEqual(bot.routineRecipients(household).map(\.id), ["one", "two"])
        bot.shared = false; bot.ownerId = "one"
        XCTAssertEqual(bot.routineRecipients(household).map(\.id), ["one"])
    }

    func testAReadRacingAnAssistantTurningPrivateIsReadAgainOnce() async throws {
        let server = NativeMockServer(), api = client(server); defer { clean(server) }
        server.answerAssistantsChanged(times: 1)
        let _: Bootstrap = try await api.get("/bootstrap")
        XCTAssertEqual(server.requestCount("/api/bootstrap"), 2)
        server.answerAssistantsChanged(times: 2)
        do { let _: Bootstrap = try await api.get("/bootstrap"); XCTFail("A second change in a row is reported") }
        catch { XCTAssertEqual((error as? APIError)?.code, "assistants_changed") }
    }

    func testAcceptedSubmissionClearsDraftWithoutAnEmptyDraftWrite() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        value.updateDraft(Draft(text: "Send this", attachments: []))
        await value.send()
        XCTAssertNil(value.pending); XCTAssertEqual(value.receipt?.status, "accepted")
        XCTAssertEqual(value.draft.text, ""); XCTAssertEqual(value.draft.dirty, false)
        // Absence check: outlasts the typing pause that would save the cleared draft.
        try await Task.sleep(for: value.draftSaveDelay + .milliseconds(300))
        XCTAssertEqual(server.requests.filter { $0.httpMethod == "POST" && $0.url?.path.hasSuffix("/messages") == true }.count, 1)
        XCTAssertTrue(server.requests.filter { $0.httpMethod == "PUT" && $0.url?.path.hasSuffix("/draft") == true }.isEmpty)
    }

    func testASendSavedWithoutASenderStaysTheirsAfterItsEchoLeavesAndEndsWithTheSession() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        // The chat already shows a message when the send goes out, which anchors the send.
        let hi = Message(id: "a", role: "assistant", text: "Hi")
        var seeded = try XCTUnwrap(value.conversation)
        seeded.messages = [hi]
        value.conversation = seeded
        await value.send()
        XCTAssertEqual(value.echoes.map(\.status), [.accepted])
        XCTAssertEqual(value.echoes.first?.after, "a")
        // The backend saves the send under its own ID with no sender, as it does a queued one.
        var rows = try XCTUnwrap(value.conversation)
        rows.messages = [hi, Message(id: "queued-row", role: "user", text: "Send this")]
        value.conversation = rows
        XCTAssertEqual(value.echoes, [], "The server's copy replaced the echo")
        XCTAssertEqual(value.ownRows, ["queued-row"], "The row is this person's own send, so it carries no household label")
        XCTAssertEqual(value.ownSends.map(\.text), ["Send this"])
        // Another member's later message with the same words has no send of this person's behind it.
        var later = rows
        later.messages.append(Message(id: "theirs", role: "user", text: "Send this"))
        value.conversation = later
        XCTAssertEqual(value.ownRows, ["queued-row"])
        // The record lives in memory with the account: signing out forgets it.
        value.bootstrap = nil
        XCTAssertEqual(value.ownSends, []); XCTAssertEqual(value.ownRows, [])
    }

    func testASendWhoseChatIsLeftBeforeTheServerAnswersStaysTheirsWhenAcceptedThere() throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        let hi = Message(id: "a", role: "assistant", text: "Hi")
        var chat = try XCTUnwrap(value.conversation)
        chat.messages = [hi]
        value.conversation = chat
        // The send goes out in this shared chat, as `send()` files it.
        let submission = PendingSubmission(requestId: "req", botId: "bot", text: "Send this", attachments: [], reviewedInterruption: false)
        value.pendings["bot"] = submission
        value.sendingRequests["bot"] = submission.requestId
        XCTAssertEqual(value.echoes.first?.after, "a")
        // The person opens another shared chat before the backend answers.
        value.conversationShown("other", true)
        value.selectedBotId = "other"
        value.conversation = Conversation(botId: "other", messages: [], activity: Activity(state: .idle), files: [])
        XCTAssertEqual(value.echoes.map(\.status), [.sending], "The first chat's send is still out, so its echo stays")
        XCTAssertEqual(value.echoes.first?.after, "a", "Keeping its anchor")
        // The backend accepts it while the other chat is open, as `handleReceipt` and `send()` settle it.
        value.receipts["bot"] = Receipt(requestId: "req", status: "accepted")
        value.pendings["bot"] = nil
        value.sendingRequests["bot"] = nil
        XCTAssertEqual(value.ownSends.map(\.requestId), ["req"], "Recorded from its own chat's receipt")
        // Back in the first chat, the backend saved it without a sender, as it does a queued send.
        value.selectedBotId = "bot"
        chat.messages = [hi, Message(id: "queued-row", role: "user", text: "Send this")]
        value.conversation = chat
        XCTAssertEqual(value.ownRows, ["queued-row"], "The person's own row, so it carries no household label")
    }

    func testOutgoingTracksOnlyTheOpenChatWhenTwoSendsAreUnsettled() throws {
        let server = NativeMockServer(); server.addFamilyBot()
        let value = try store(server); defer { clean(server, value) }
        let original = try XCTUnwrap(value.conversation)
        let first = PendingSubmission(requestId: "first", botId: "bot", text: "First chat", attachments: [], reviewedInterruption: false)
        value.pendings["bot"] = first
        value.sendingRequests["bot"] = first.requestId
        XCTAssertEqual(value.outgoing?.id, "first")
        value.conversationShown("family", true)
        value.selectedBotId = "family"
        value.conversation = Conversation(botId: "family", messages: [], activity: Activity(state: .idle), files: [])
        XCTAssertNil(value.outgoing, "Another chat's send is not this chat's delivery state")
        let second = PendingSubmission(requestId: "second", botId: "family", text: "Second chat", attachments: [], reviewedInterruption: false)
        value.pendings["family"] = second
        value.sendingRequests["family"] = second.requestId
        XCTAssertEqual(value.outgoing?.id, "second", "A new ID lets this chat follow its own send")
        XCTAssertEqual(value.outgoing?.status, .sending)
        value.sendingRequests["family"] = nil
        XCTAssertEqual(value.outgoing?.id, "second")
        XCTAssertEqual(value.outgoing?.status, .unconfirmed)
        value.selectedBotId = "bot"
        value.conversation = original
        XCTAssertEqual(value.outgoing?.id, "first", "Returning to the first chat restores its own delivery state")
        XCTAssertEqual(value.outgoing?.status, .sending)
    }

    func testASendThatNeverGetsItsOwnCopyEndsItsRecordWhenItsEchoLeaves() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        await value.send()
        XCTAssertEqual(value.ownSends.map(\.text), ["Send this"], "Recorded when the server accepted it, from the echo it had until then")
        // The turn runs and ends without the runtime saving the words as their own row, as the retired
        // runtime did for a steer joined with another.
        var running = try XCTUnwrap(value.conversation)
        running.activity = Activity(state: .working)
        value.conversation = running
        XCTAssertEqual(value.ownSends.count, 1, "Still waiting for its copy while the work runs")
        running.activity = Activity(state: .done)
        value.conversation = running
        XCTAssertEqual(value.echoes, [], "The echo left with no copy")
        XCTAssertEqual(value.ownSends, [], "So its record left too, and cannot claim another member's identical words later")
    }

    func testASendThatAdmittedNothingKeepsTheDraftAndTheQuietCueAndSaysWhy() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        server.answerSends(["turn": "none", "message": "Voice chat ended."])
        value.updateDraft(Draft(text: "Send this", attachments: []))
        await value.send()
        XCTAssertNil(value.pending)
        XCTAssertEqual(value.receipt?.turn, "none")
        XCTAssertEqual(value.receipt?.message, "Voice chat ended.")
        XCTAssertEqual(value.draft.text, "Send this", "No copy is coming, so the words stay in the draft")
        XCTAssertFalse(value.sendingDraft, "The draft is the person's again")
        XCTAssertFalse(value.draft.isSentCopy, "It is no longer marked as text that was sent, as for a refusal")
        XCTAssertNil(value.haptic, "No sent cue, and no error tone either")
        XCTAssertEqual(value.echoes, [], "The echo leaves with no copy to wait for")
        XCTAssertEqual(value.transcript?.messages.contains { $0.id == value.receipt?.requestId }, false)
        XCTAssertEqual(DockItem.items(connectionLost: false, uncertain: false, receiptStatus: value.receipt?.status,
            receiptMessage: value.receipt?.message, receiptTurn: value.receipt?.turn, interrupted: false, decisions: 0, holdsText: false),
            [.notAdmitted("Voice chat ended.")])
        // Typing again is ordinary: the next message is a new request.
        value.editComposer { $0.text = "Send this, please" }
        server.answerSends([:])
        await value.send()
        XCTAssertEqual(value.draft.text, ""); XCTAssertEqual(value.haptic?.kind, .sent)
    }

    func testEveryOtherTurnAnAcceptedSendReportsClearsTheDraftAndPlaysTheSentCue() async throws {
        for turn in [nil, "started", "queued", "joined", "unknown", "from-a-newer-server"] {
            let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
            server.answerSends(turn.map { ["turn": $0, "admittedVersion": "9:4"] } ?? [:])
            await value.send()
            let label = "turn \(turn ?? "absent")"
            XCTAssertEqual(value.receipt?.turn, turn, label)
            XCTAssertEqual(value.receipt?.admittedVersion, turn == nil ? nil : "9:4", label)
            XCTAssertEqual(value.draft.text, "", label)
            XCTAssertEqual(value.haptic?.kind, .sent, label)
            XCTAssertEqual(value.echoes.first?.steered, turn == "joined", "Only a message the runtime put into the running turn reads as guidance, \(label)")
        }
    }

    func testDefinitiveAdmissionRejectionAndUncertainServerFailureKeepDifferentRetryState() async throws {
        // As on the web, every answer below 500 is a refusal, including a 408.
        for status in [409, 408, 503] {
            let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
            server.sendStatus = status; await value.send()
            XCTAssertEqual(value.draft.text, "Send this")
            if status < 500 { XCTAssertNil(value.pending); XCTAssertEqual(value.receipt?.status, "rejected") }
            else { XCTAssertNotNil(value.pending); XCTAssertEqual(value.receipt?.status, "uncertain") }
        }
    }

    func testASentMessageShowsAtOnceAndHandsItsPlaceToTheServersCopy() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        let path = "/api/bots/bot/messages"; server.hold(path)
        let operation = Task { await value.send() }
        try await server.waitForHeld(path)
        let requestId = try XCTUnwrap(value.pending?.requestId)
        XCTAssertTrue(value.sending, "Send keeps spinning until the server answers")
        XCTAssertEqual(value.outgoing, SentEcho.Delivery(id: requestId, status: .sending))
        XCTAssertEqual(value.transcript?.messages.last?.text, "Send this")
        XCTAssertEqual(value.turns.last?.id, requestId)
        XCTAssertTrue(value.sendingDraft, "The composer is read-only while its draft is on its way")
        XCTAssertEqual(value.composerDraft.text, "", "The transcript shows the message, so the composer reads empty")
        XCTAssertEqual(value.draft.text, "Send this", "The draft keeps the message until the server accepts it")
        XCTAssertEqual(value.attachUnavailable("bot"), AppStore.attachWhileSending)
        // The sent copy must stay as sent: a draft and its send are told apart by content.
        value.editComposer { $0.text = "Typed over" }
        XCTAssertEqual(value.draft.text, "Send this"); XCTAssertEqual(value.composerDraft.text, "")
        server.release(path); await operation.value
        XCTAssertEqual(value.echoes.map(\.status), [.accepted])
        XCTAssertNil(value.outgoing)
        XCTAssertEqual(value.transcript?.messages.map(\.id), [requestId], "Accepted, it stands in until the server's copy arrives")
        XCTAssertEqual(value.draft.text, ""); XCTAssertFalse(value.sendingDraft)
        value.editComposer { $0.text = "Next message" }
        XCTAssertEqual(value.draft.text, "Next message", "Once the send settles, the composer takes typing again")
        server.serveHistory([requestId]); await value.refreshConversation()
        XCTAssertEqual(value.echoes, [])
        XCTAssertEqual(value.transcript, value.conversation)
        XCTAssertEqual(value.turns.map(\.id), [requestId])
    }

    func testSharedItemsWaitInTheInboxUntilASendForThatAssistantSettles() async throws {
        for refused in [false, true] {
            let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
            if refused { server.sendStatus = 413 }
            let path = "/api/bots/bot/messages"; server.hold(path)
            let operation = Task { await value.send() }
            try await server.waitForHeld(path)
            XCTAssertTrue(value.holdsAdditions("bot"))
            XCTAssertFalse(value.addShared(text: "Shared note", botId: "bot"))
            XCTAssertTrue(value.holdShared(share("Shared text", for: value), botId: "bot"), "Shared text waits with Siri's and replies'")
            await value.deliverAdditions()
            XCTAssertEqual(value.draft.text, "Send this", "The sent copy is left exactly as sent")
            server.release(path); await operation.value
            XCTAssertEqual(value.haptic?.kind, refused ? .failed : .sent, "The send ends in a tap, and a refusal in a different one")
            XCTAssertFalse(value.holdsAdditions("bot"))
            await value.deliverAdditions()
            XCTAssertEqual(value.draft.text, refused ? "Send this\n\nShared text" : "Shared text")
            XCTAssertTrue(value.addShared(text: "Shared note", botId: "bot"))
            XCTAssertEqual(value.draft.text, refused ? "Send this\n\nShared text\n\nShared note" : "Shared text\n\nShared note")
        }
    }

    func testARefusedMessageGivesItsDraftBack() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        let path = "/api/bots/bot/messages"; server.hold(path)
        server.sendStatus = 413
        let operation = Task { await value.send() }
        try await server.waitForHeld(path)
        value.editComposer { $0.text = "Typed over" }
        XCTAssertTrue(value.sendingDraft); XCTAssertEqual(value.composerDraft.text, "")
        server.release(path); await operation.value
        XCTAssertFalse(value.sendingDraft)
        XCTAssertEqual(value.composerDraft.text, "Send this", "The refused message is back in the composer")
        XCTAssertEqual(value.echoes, []); XCTAssertNil(value.pending)
        XCTAssertEqual(value.transcript?.messages.isEmpty, true)
        XCTAssertEqual(value.receipt?.status, "rejected")
    }

    func testARefusedMessageGoesBackInFrontOfWhatReplacedItsDraftMeanwhile() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        let path = "/api/bots/bot/messages"; server.hold(path)
        server.sendStatus = 413
        let operation = Task { await value.send() }
        try await server.waitForHeld(path)
        // Not the composer: another device's edit or the Share inbox can still change the draft.
        value.updateDraft(Draft(text: "From the phone"))
        server.release(path); await operation.value
        XCTAssertEqual(value.draft.text, "Send this\n\nFrom the phone")
        XCTAssertEqual(value.draft.dirty, true)
    }

    func testInterruptionReviewCannotCarryIntoAnotherRun() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        server.interrupt(runId: "first-interrupted-run"); await value.refreshConversation()
        XCTAssertTrue(value.sendAwaitsReview, "The composer says why nothing was sent"); XCTAssertFalse(value.canSend)
        value.interruptionReviewed = true; XCTAssertTrue(value.canSend); XCTAssertFalse(value.sendAwaitsReview)
        server.interrupt(runId: "second-interrupted-run"); await value.refreshConversation()
        XCTAssertFalse(value.interruptionReviewed); XCTAssertFalse(value.canSend)
    }

    func testRuntimeDisconnectKeepsKnownRosterAndCurrentDraft() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        server.disconnect(); await value.refreshBootstrap()
        XCTAssertEqual(value.bootstrap?.bots.map(\.id), ["bot"])
        XCTAssertEqual(value.selectedBotId, "bot"); XCTAssertEqual(value.draft.text, "Send this")
        XCTAssertFalse(value.canSend); XCTAssertEqual(value.activity, .disconnected)
    }

    func testConversationOutagePreservesDraftAndTranscriptWhileDisablingSendUntilRecovery() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        let transcript = value.conversation?.messages.map(\.id)
        server.failConversation(); await value.refreshConversation()
        XCTAssertEqual(value.draft.text, "Send this")
        XCTAssertEqual(value.conversation?.messages.map(\.id), transcript)
        // Refused at once; the chat shows the loss only once its grace period has passed.
        XCTAssertFalse(value.canSend); XCTAssertEqual(value.activity, .idle); XCTAssertTrue(value.chatOutage.pending)
        server.failConversation(false); await value.refreshConversation()
        XCTAssertEqual(value.activity, .idle); XCTAssertTrue(value.canSend)
        XCTAssertEqual(value.draft.text, "Send this")
    }
}
