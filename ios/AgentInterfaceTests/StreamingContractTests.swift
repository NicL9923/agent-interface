import os
import XCTest
import Foundation
import SwiftUI
import UIKit
@testable import AgentInterface

@MainActor final class StreamingContractTests: NativeContractTestCase {
    func testSendingBelongsToTheSelectedAssistant() throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        value.sendingRequests["bot"] = "request-a"
        XCTAssertTrue(value.sending)
        value.selectedBotId = "other"
        XCTAssertFalse(value.sending)
        value.sendingRequests["other"] = "request-b"
        value.sendingRequests["bot"] = nil
        XCTAssertTrue(value.sending)
    }

    func testPollingRefreshesBootstrapOnlyWhenDueButTheConversationEveryPass() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        var time = ContinuousClock.now
        value.now = { time }
        let bootstraps = { server.requestCount("/api/bootstrap") }
        let polls = { server.conversationQueries.count }
        let tick = { (seconds: Double) in time += .seconds(seconds); _ = await value.pollOnce() }
        _ = await value.pollOnce()
        XCTAssertEqual(bootstraps(), 1, "A fresh poll loop starts from current data")
        for _ in 0..<5 { await tick(1.5) }
        XCTAssertEqual(bootstraps(), 1, "Bootstrap must not ride the 1.5 second conversation cadence")
        XCTAssertEqual(polls(), 6)
        await tick(38)
        XCTAssertEqual(bootstraps(), 2, "Like the web, bootstrap falls back every 45 seconds")
        await value.refreshBootstrap()
        await tick(44)
        XCTAssertEqual(bootstraps(), 3, "An action's refresh restarts the timer")
        await tick(2)
        XCTAssertEqual(bootstraps(), 4)
        value.suspend(); value.suspended = false; _ = await value.pollOnce()
        XCTAssertEqual(bootstraps(), 5, "Returning to the foreground refreshes at once")
        XCTAssertEqual(polls(), 10)
    }

    func testPollingKeepsRefreshingBootstrapWhileTheServerIsDisconnectedOrFailing() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        var time = ContinuousClock.now
        value.now = { time }
        let pauses = HeldPauses()
        value.readRetryPause = { try await pauses.pause($0) }
        _ = await value.pollOnce()
        let bootstraps = { server.requestCount("/api/bootstrap") }
        server.disconnect(); await value.refreshBootstrap()
        var expected = bootstraps()
        for wait in [1.0, 2.0] {
            time += .seconds(wait); _ = await value.pollOnce(); expected += 1
            XCTAssertEqual(bootstraps(), expected, "Recovery from a runtime disconnect needs bootstrap")
        }
        server.disconnect(false)
        time += .seconds(4); _ = await value.pollOnce(); expected += 1
        XCTAssertEqual(bootstraps(), expected)
        time += .seconds(1.5); _ = await value.pollOnce()
        XCTAssertEqual(bootstraps(), expected, "Once connected again, bootstrap goes back to the slow timer")
        server.failConversation(); time += .seconds(1.5); _ = await value.pollOnce()
        XCTAssertFalse(value.connected)
        // One chat's failed read asks bootstrap once what is down, and clears with the chat's own read.
        expected += 1
        try await until { bootstraps() == expected }
        XCTAssertFalse(value.appUnavailable, "Bootstrap found the app and its runtime well")
        server.failConversation(false)
        // The poll leaves the chat to its retry, whose read clears it.
        try await until { pauses.waiting == 1 }
        pauses.release()
        try await until { value.readFailedFor == nil }
        time += .seconds(1.5); _ = await value.pollOnce()
        XCTAssertEqual(bootstraps(), expected, "A chat's own loss clears without another bootstrap")
        XCTAssertTrue(value.connected)
    }


    func testConversationRequestsAreWindowedAndEarlierHistoryExtendsTheWindow() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        server.serveHistory(ids(1...30))
        await value.refreshConversation()
        XCTAssertEqual(server.conversationQueries, ["turns=20&compactTools=1&livePreviews=1"])
        XCTAssertEqual(value.conversation?.messages.first?.id, "m11"); XCTAssertEqual(value.conversation?.earlier, 10)
        await value.loadEarlier()
        XCTAssertEqual(server.conversationQueries.last, "before=m11&turns=20&compactTools=1&livePreviews=1", "An earlier page reads only the turns before the first loaded message")
        XCTAssertEqual(value.conversation?.messages.map(\.id), ids(1...30), "The page goes in front of what is loaded")
        XCTAssertEqual(value.conversation?.earlier, 0)
        XCTAssertEqual(value.conversationCache["bot"], value.conversation, "The saved copy holds the page too")
        await value.refreshConversation()
        XCTAssertEqual(server.conversationQueries.last, "start=m01&compactTools=1&livePreviews=1", "Polling keeps the loaded window")
        let requests = server.conversationQueries.count
        await value.loadEarlier()
        XCTAssertEqual(server.conversationQueries.count, requests, "Nothing is requested once the start is loaded")
        server.user = "two"; await value.refreshBootstrap()
        XCTAssertEqual(server.conversationQueries.dropFirst(requests).first, "turns=20&compactTools=1&livePreviews=1", "Another person starts from the latest page")
    }

    func testNewTurnsBetweenPollsDoNotSlideTheWindowPastTheTurnBeingRead() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        server.serveHistory(ids(1...25))
        await value.refreshConversation()
        XCTAssertEqual(value.conversation?.messages.first?.id, "m06")
        for next in 26...28 {
            server.appendHistory(String(format: "m%02d", next))
            await value.refreshConversation()
            XCTAssertEqual(server.conversationQueries.last, "start=m06&compactTools=1&livePreviews=1")
            XCTAssertEqual(value.conversation?.messages.first?.id, "m06", "The oldest loaded turn stays put")
            XCTAssertEqual(value.conversation?.messages.last?.id, String(format: "m%02d", next))
        }
    }

    func testAPollThatAnsweredLateCannotReplaceExpandedHistory() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        server.serveHistory(ids(1...30))
        await value.refreshConversation()
        let path = "/api/bots/bot/conversation"
        server.holdNext(path)
        let poll = Task { await value.refreshConversation() }
        try await server.waitForHeld(path)
        await value.loadEarlier()
        XCTAssertEqual(value.conversation?.messages.count, 30)
        XCTAssertEqual(server.conversationQueries.last, "start=m01&compactTools=1&livePreviews=1", "The poll the page outran is dropped, so the window is read again")
        server.release(path); await poll.value
        XCTAssertEqual(value.conversation?.messages.count, 30, "The late response asked for the narrower window")
        await value.refreshConversation()
        XCTAssertEqual(server.conversationQueries.last, "start=m01&compactTools=1&livePreviews=1")
    }

    func testFilesFromBeforeTheWindowLoadOnDemandAndMergeWithoutDuplicates() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        server.serveHistory(ids(1...30))
        server.serveFiles(["m02": ["old.txt"], "m05": ["old.txt", "older.txt"], "m12": ["new.txt"], "m11": ["old.txt"]])
        await value.refreshConversation()
        XCTAssertEqual(value.conversation?.earlierFiles, 1, "Only older.txt exists solely before the window")
        XCTAssertEqual(value.conversationFiles.map(\.id), ["old.txt", "new.txt"])
        XCTAssertTrue(value.hasConversationFiles)
        await value.loadEarlierFiles()
        // The unsaved draft also saves meanwhile, so only file requests count here.
        let files = { server.requests.filter { $0.url?.path == "/api/bots/bot/files" } }
        XCTAssertEqual(files().last?.url?.query, "before=m11")
        XCTAssertEqual(value.conversationFiles.map(\.id).sorted(), ["new.txt", "old.txt", "older.txt"], "Merged by ID")
        let requests = files().count
        await value.loadEarlierFiles()
        XCTAssertEqual(files().count, requests, "A fetched list is not fetched again")
        await value.loadEarlier()
        XCTAssertEqual(value.conversation?.earlierFiles, 0)
        XCTAssertEqual(value.conversationFiles.map(\.id).sorted(), ["new.txt", "old.txt", "older.txt"])
    }

    func testFileListStaysAvailableWhenOnlyEarlierTurnsHaveFiles() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        server.serveHistory(ids(1...30)); server.serveFiles(["m03": ["only.txt"]])
        await value.refreshConversation()
        XCTAssertTrue(value.conversationFiles.isEmpty)
        XCTAssertTrue(value.hasConversationFiles, "The list must not hide while older files wait to load")
        await value.loadEarlierFiles()
        XCTAssertEqual(value.conversationFiles.map(\.id), ["only.txt"])
    }

    func testASavedReadingPositionStillOpensTheLatestPageLikeTheWeb() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        server.serveHistory(ids(1...60)); server.serveReadAnchor("m35")
        await value.refreshConversation()
        XCTAssertEqual(server.conversationQueries, ["turns=20&compactTools=1&livePreviews=1"], "Opening never waits on a second page for an old position")
        XCTAssertEqual(value.conversation?.messages.first?.id, "m41")
        await value.refreshConversation()
        XCTAssertEqual(server.conversationQueries.last, "start=m41&compactTools=1&livePreviews=1", "The window then stays where it opened")
    }

    func testInflightPatchesTheTranscriptWithoutFetchingAndRosterRefreshesBootstrap() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        server.startRun("live-run")
        server.serveEventStreams()
        _ = await value.pollOnce()
        // Both streams are open and their launch/poll refreshes have been asked for without redundant duplicates.
        try await until {
            server.requestCount("/api/events") == 1 && server.requestCount("/api/bots/bot/events") == 1
                && server.requestCount("/api/bootstrap") == 1 && server.conversationQueries.count >= 1
                && value.conversationReadsInFlight == 0
        }
        XCTAssertEqual(server.requests.first { $0.url?.path == "/api/bootstrap" }?.url?.query, "roster=lean")
        let reads = server.conversationQueries.count
        server.notifyInflight()
        try await until { value.conversation?.messages.last?.text == "Live native reply" }
        XCTAssertEqual(value.conversation?.messages.last?.text, "Live native reply")
        XCTAssertEqual(value.conversation?.activity.runId, "live-run")
        XCTAssertEqual(server.conversationQueries.count, reads)
        let bootstraps = server.requestCount("/api/bootstrap")
        server.notifyRoster()
        try await until { server.requestCount("/api/bootstrap") > bootstraps }
        XCTAssertEqual(server.requestCount("/api/bootstrap"), bootstraps + 1)
        XCTAssertEqual(server.conversationQueries.count, reads, "Neither notice reads the conversation")
    }

    func testRosterNoticesCoalesceWhileBootstrapIsHeldWithoutBlockingPings() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        var time = ContinuousClock.now
        value.now = { time }
        server.serveEventStreams()
        _ = await value.pollOnce()
        try await until {
            server.requestCount("/api/events") == 1 && server.requestCount("/api/bootstrap") == 1
                && !value.bootstrapRefreshing && !value.bootstrapNoticeRefreshing
        }
        server.sendHousehold("ping", raw: "10")
        try await until { value.rosterStreamLive }
        let before = server.requestCount("/api/bootstrap")
        server.holdNext("/api/bootstrap")

        // Five rapid roster notices while the first bootstrap is held open coalesce to two reads total.
        for _ in 0..<5 { server.notifyRoster() }
        try await server.waitForHeld("/api/bootstrap")

        // A ping arriving while bootstrap is held must still be heard by the stream read loop.
        let heardBefore = value.rosterStreamHeardAt
        time += .seconds(5)
        server.sendHousehold("ping", raw: "10")
        try await until { value.rosterStreamHeardAt != heardBefore }
        XCTAssertEqual(value.rosterStreamHeardAt, time)

        server.release("/api/bootstrap")
        try await until { server.requestCount("/api/bootstrap") == before + 2 && !value.bootstrapNoticeRefreshing }
        XCTAssertEqual(server.requestCount("/api/bootstrap"), before + 2)
    }

    func testAQueueNoticeAsksForTheQueueAloneAndTheStreamStandsInForItsPoll() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        try await openLiveStream(server, value)
        XCTAssertEqual(value.queueNotices, 1, "Connecting reads the queue, as a change before it is never announced")
        XCTAssertTrue(value.streamingChanges(of: "bot"))
        XCTAssertFalse(value.streamingChanges(of: "another"))
        let reads = server.conversationQueries.count
        server.sendLive("queue", raw: "queue")
        try await until { value.queueNotices == 2 }
        XCTAssertEqual(server.conversationQueries.count, reads, "The conversation did not change")

        let read = value.now()
        XCTAssertFalse(MessageQueueController.readDue(since: read, now: read + .seconds(119), streaming: true))
        XCTAssertTrue(MessageQueueController.readDue(since: read, now: read + .seconds(120), streaming: true))
        XCTAssertTrue(MessageQueueController.readDue(since: read, now: read + .seconds(3), streaming: false))
    }

    /// Follows "bot" while run "live-run" streams, with its stream open and every read the connect started finished.
    private func openLiveStream(_ server: NativeMockServer, _ value: AppStore) async throws {
        server.startRun("live-run")
        server.serveEventStreams()
        _ = await value.pollOnce()
        try await until { server.conversationStreams.count == 1 && server.conversationQueries.count >= 1 && value.conversationReadsInFlight == 0 }
    }
    private func live(_ value: AppStore) -> Message? { value.conversation?.messages.first { $0.id == "sid-inflight" } }
    /// An `inflight` event: the live reply whole.
    private func wholeReply(_ text: String, reasoning: String? = nil, toolCalls: [[String: Any]] = []) -> [String: Any] {
        var message: [String: Any] = ["id": "sid-inflight", "role": "assistant", "text": text]
        if let reasoning { message["reasoning"] = reasoning }
        return ["botId": "bot", "message": message, "activity": ["state": "thinking", "runId": "live-run"], "toolCalls": toolCalls]
    }
    /// An `inflight-delta` event growing a reply whose text and reasoning have these UTF-16 lengths.
    private func growth(textLength: Int, reasoningLength: Int, _ changes: [String: Any]) -> [String: Any] {
        let base: [String: Any] = ["botId": "bot", "messageId": "sid-inflight", "baseTextLength": textLength,
                                   "baseReasoningLength": reasoningLength, "activity": ["state": "thinking", "runId": "live-run"]]
        return base.merging(changes) { _, change in change }
    }

    func testGrowthNoticesExtendTheWholeLiveReplyWithoutRereading() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        try await openLiveStream(server, value)
        XCTAssertEqual(server.conversationStreams.first?.request.url?.query, "inflight=3&ping=10&state=1&queue=1&livePreviews=1", "The app opens a turn stream for turn events, fast pings, and initial state hints")
        let reads = server.conversationQueries.count
        let running: [String: Any] = ["id": "call-1", "name": "web_search", "status": "running"]
        // An emoji, a combining accent and an ideograph outside the basic plane: 11 UTF-16 code
        // units, as the server's JavaScript counts them, but 8 characters.
        let text = "\u{1F920} cafe\u{301} \u{20BB7}"
        server.sendLive("inflight", wholeReply(text, reasoning: "Hm", toolCalls: [running]))
        try await until { live(value)?.text == text }
        server.sendLive("inflight-delta", growth(textLength: 11, reasoningLength: 2, ["appendText": " howdy", "appendReasoning": ", ok"]))
        try await until { live(value)?.text == text + " howdy" }
        XCTAssertEqual(live(value)?.reasoning, "Hm, ok")
        XCTAssertEqual(value.conversation?.toolCalls?.map(\.status), ["running"], "A notice without tool calls keeps the ones held")
        let finished: [String: Any] = ["id": "call-1", "name": "web_search", "status": "completed", "result": "3 results"]
        server.sendLive("inflight-delta", growth(textLength: 17, reasoningLength: 6, ["toolCalls": [finished]]))
        try await until { value.conversation?.toolCalls?.first?.status == "completed" }
        XCTAssertEqual(value.conversation?.toolCalls?.map(\.result), ["3 results"], "A notice with tool calls replaces them")
        XCTAssertEqual(live(value)?.text, text + " howdy")
        XCTAssertEqual(server.conversationQueries.count, reads, "Growth reads nothing")
        XCTAssertEqual(server.conversationStreams.count, 1, "Growth that fits keeps the stream")
    }

    func testAGrowthNoticeThatDoesNotContinueTheHeldReplyReloadsOnceAndReconnects() async throws {
        let refusals: [(name: String, whole: Bool, changes: [String: Any])] = [
            ("nothing held", false, [:]),
            ("a text base that disagrees", true, ["baseTextLength": 4]),
            ("a reasoning base that disagrees", true, ["baseReasoningLength": 1]),
            ("another message", true, ["messageId": "other-inflight"]),
            ("another assistant", true, ["botId": "family"]),
        ]
        for refusal in refusals {
            let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
            try await openLiveStream(server, value)
            if refusal.whole {
                server.sendLive("inflight", wholeReply("Howdy"))
                try await until { live(value)?.text == "Howdy" }
            }
            let reads = server.conversationQueries.count
            server.sendLive("inflight-delta", growth(textLength: 5, reasoningLength: 0, refusal.changes.merging(["appendText": " partner"]) { change, _ in change }))
            try await until {
                server.conversationStreams.count == 2 && server.conversationStreams.first?.stopped == true
                    && server.conversationQueries.count == reads + 1 && value.conversationReadsInFlight == 0
            }
            XCTAssertNil(live(value), "\(refusal.name): the read replaces the reply this app could not extend")
            // Absence check: no second reload or reconnect follows the first.
            try await Task.sleep(for: .milliseconds(300))
            XCTAssertEqual(server.conversationQueries.count, reads + 1, "\(refusal.name): one reload")
            XCTAssertEqual(server.conversationStreams.count, 2, "\(refusal.name): one reconnect")
            // The new stream starts from a whole reply, and growth of it applies again.
            server.sendLive("inflight", wholeReply("Howdy"))
            server.sendLive("inflight-delta", growth(textLength: 5, reasoningLength: 0, ["appendText": " partner"]))
            try await until { live(value)?.text == "Howdy partner" }
        }
    }

    func testAChangeNoticeDropsTheHeldReplySoGrowthOfItIsRefused() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        try await openLiveStream(server, value)
        server.sendLive("inflight", wholeReply("Howdy"))
        try await until { live(value)?.text == "Howdy" }
        let reads = server.conversationQueries.count
        server.notifyChange()
        try await until { server.conversationQueries.count == reads + 1 && value.conversationReadsInFlight == 0 }
        XCTAssertNil(live(value), "The read after a change notice is not overlaid with the old live reply")
        // The server sends the next live reply whole after a change, so growth of the old one means
        // the two disagree.
        server.sendLive("inflight-delta", growth(textLength: 5, reasoningLength: 0, ["appendText": " partner"]))
        try await until { server.conversationStreams.count == 2 }
        XCTAssertNil(live(value), "Growth of a dropped reply is not applied")
    }

    func testAnUnreadableNoticeOrAWholeReplyForAnotherAssistantDropsTheHeldReplyAndReconnectsOnce() async throws {
        // Growth whose base still matches the held "Howdy". After a whole reply that failed to drop
        // "Howdy", this would be applied to the wrong reply instead of refused.
        let stale = growth(textLength: 5, reasoningLength: 0, ["appendText": " partner"])
        let cases: [(name: String, send: (NativeMockServer) -> Void)] = [
            ("an unreadable growth notice", { $0.sendLive("inflight-delta", raw: #"{"botId":"bot","baseTextLength":"#) }),
            ("an unreadable whole reply", {
                $0.sendLive("inflight", raw: #"{"botId":"bot","message":"#)
                $0.sendLive("inflight-delta", stale)
            }),
            ("a whole reply for another assistant", {
                $0.sendLive("inflight", self.wholeReply("Hola").merging(["botId": "family"]) { _, change in change })
                $0.sendLive("inflight-delta", stale)
            }),
        ]
        for refusal in cases {
            let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
            try await openLiveStream(server, value)
            server.sendLive("inflight", wholeReply("Howdy"))
            try await until { live(value)?.text == "Howdy" }
            let reads = server.conversationQueries.count
            refusal.send(server)
            try await until {
                server.conversationStreams.count == 2 && server.conversationStreams.first?.stopped == true
                    && server.conversationQueries.count == reads + 1 && value.conversationReadsInFlight == 0
            }
            XCTAssertNil(live(value), "\(refusal.name): the held reply is dropped and the read replaces it")
            // Absence check: no second reload or reconnect follows the first.
            try await Task.sleep(for: .milliseconds(300))
            XCTAssertEqual(server.conversationQueries.count, reads + 1, "\(refusal.name): one reload")
            XCTAssertEqual(server.conversationStreams.count, 2, "\(refusal.name): one reconnect")
            server.sendLive("inflight", wholeReply("Howdy"))
            server.sendLive("inflight-delta", growth(textLength: 5, reasoningLength: 0, ["appendText": " partner"]))
            try await until { live(value)?.text == "Howdy partner" }
        }
    }

    /// Stands in for the refusal backoff's timer. It records each wait, then ends it at once, or
    /// with `hold` waits until the stream's task is cancelled.
    @MainActor private final class ResyncPauses {
        var hold = false
        private(set) var waits: [Duration] = []
        private(set) var waiting = false
        private(set) var cancelled = false
        func pause(_ duration: Duration) async throws {
            waits.append(duration)
            guard hold else { return }
            waiting = true
            defer { waiting = false }
            do {
                // Timer: held far past any test, so only cancellation ends it, as in production.
                try await Task.sleep(for: .seconds(3600))
            } catch {
                cancelled = error is CancellationError
                throw error
            }
        }
    }
    /// Sends growth the stream cannot apply, since nothing on a fresh stream holds "Howdy", and
    /// waits for the reconnect it causes.
    private func refuseGrowth(_ server: NativeMockServer) async throws {
        let streams = server.conversationStreams.count
        server.sendLive("inflight-delta", growth(textLength: 5, reasoningLength: 0, ["appendText": " partner"]))
        try await until { server.conversationStreams.count == streams + 1 }
    }

    func testRepeatedRefusalsWaitThreeSecondsMoreEachTimeUpToThirtyAndAnAppliedNoticeResetsThem() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        let pauses = ResyncPauses()
        value.resyncPause = { try await pauses.pause($0) }
        try await openLiveStream(server, value)
        try await refuseGrowth(server)
        XCTAssertEqual(pauses.waits, [], "The first refusal reconnects at once")
        for _ in 2...12 { try await refuseGrowth(server) }
        XCTAssertEqual(pauses.waits, [3, 6, 9, 12, 15, 18, 21, 24, 27, 30, 30].map { Duration.seconds($0) },
                       "Each repeat waits 3 seconds longer, and never more than 30")
        // A notice that applies proves the stream and the app agree again.
        server.sendLive("inflight", wholeReply("Howdy"))
        server.sendLive("inflight-delta", growth(textLength: 5, reasoningLength: 0, ["appendText": " partner"]))
        try await until { live(value)?.text == "Howdy partner" }
        let waits = pauses.waits.count
        try await refuseGrowth(server)
        XCTAssertEqual(pauses.waits.count, waits, "The first refusal after an applied notice reconnects at once again")
        try await refuseGrowth(server)
        XCTAssertEqual(pauses.waits.dropFirst(waits), [.seconds(3)], "and the next starts the backoff over")
    }

    func testPollingReadsTheConversationDuringTheBackoffAndSwitchingChatsEndsItWithoutReconnecting() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        let pauses = ResyncPauses()
        pauses.hold = true
        value.resyncPause = { try await pauses.pause($0) }
        try await openLiveStream(server, value)
        try await refuseGrowth(server)
        server.sendLive("inflight-delta", growth(textLength: 5, reasoningLength: 0, ["appendText": " partner"]))
        try await until { pauses.waiting && server.conversationStreams.last?.stopped == true && value.conversationReadsInFlight == 0 }
        XCTAssertEqual(pauses.waits, [.seconds(3)])
        let reads = server.conversationQueries.count
        _ = await value.pollOnce()
        XCTAssertEqual(server.conversationQueries.count, reads + 1, "With no stream open, each poll reads the conversation")
        XCTAssertEqual(server.conversationStreams.count, 2, "The poll leaves the waiting stream to its backoff")
        let loop = try XCTUnwrap(value.eventTask)
        let ended = Flag()
        Task { await loop.value; ended.raised = true }
        // Another chat opens, as `followChanged` does while polling runs.
        value.conversationShown("bot", false)
        value.selectedBotId = "family"; value.conversationShown("family", true)
        value.watchConversation()
        try await until { pauses.cancelled && !pauses.waiting && ended.raised }
        // Absence check: a reconnect would reach the server within this window.
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertEqual(server.conversationStreams.count, 2, "The chat that was left does not reconnect")
        XCTAssertEqual(server.requestCount("/api/bots/family/events"), 1, "The chat now open has its own stream")
    }
    @MainActor private final class Flag { var raised = false }

    /// A `turn` event for "bot" on a `?inflight=3` stream.
    private func turnPayload(
        version: String,
        messages: [[String: Any]],
        after: Any? = nil,
        includeNullAfter: Bool = false,
        liveText: String = "",
        reasoning: String? = nil,
        state: String = "thinking",
        runId: String = "live-run",
        toolCalls: [[String: Any]] = []
    ) -> [String: Any] {
        var liveMessage: [String: Any] = ["id": "sid-inflight", "role": "assistant", "text": liveText]
        if let reasoning { liveMessage["reasoning"] = reasoning }
        var body: [String: Any] = [
            "botId": "bot",
            "version": version,
            "messages": messages,
            "message": liveMessage,
            "activity": ["state": state, "runId": runId],
            "toolCalls": toolCalls,
        ]
        if let after { body["after"] = after }
        else if includeNullAfter { body["after"] = NSNull() }
        return body
    }

    func testTurnEventsAdvanceAcrossToolCallsAndContinueWithGrowthWithoutRereading() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        server.serveHistory(["u1"])
        server.serveVersion("boot-a:1:1")
        try await openLiveStream(server, value)
        let reads = server.conversationQueries.count
        XCTAssertEqual(value.conversation?.version, "boot-a:1:1")

        let file: [String: Any] = ["id": "f-tool", "name": "chart.png", "mime": "image/png"]
        let doneTool: [String: Any] = ["id": "call-1", "name": "web_search", "status": "completed", "result": "3 results"]
        server.sendLive("turn", turnPayload(
            version: "boot-a:1:2",
            messages: [
                ["id": "u1", "role": "user", "text": "u1"],
                ["id": "t1", "role": "tool", "text": "3 results", "toolCall": doneTool, "files": [file]],
            ],
            liveText: "Step 2",
            state: "working",
            toolCalls: [doneTool]
        ))
        try await until { value.conversation?.version == "boot-a:1:2" && live(value)?.text == "Step 2" }
        XCTAssertEqual(value.conversation?.messages.map(\.id), ["u1", "t1", "sid-inflight"])
        XCTAssertEqual(value.conversation?.files.map(\.id), ["f-tool"], "Files from the turn's saved rows merge into the conversation file list")
        XCTAssertEqual(value.conversation?.toolCalls?.map(\.status), ["completed"])
        XCTAssertEqual(server.conversationQueries.count, reads, "Turn event advances across tool calls without rereading")

        // Growth deltas continue the turn event's live reply without rereading.
        server.sendLive("inflight-delta", growth(textLength: 6, reasoningLength: 0, ["appendText": " done"]))
        try await until { live(value)?.text == "Step 2 done" }
        XCTAssertEqual(server.conversationQueries.count, reads, "Growth after a turn event reads nothing")

        // A settled turn event carries the final saved message and drops the -inflight row.
        server.sendLive("turn", turnPayload(
            version: "boot-a:1:3",
            messages: [
                ["id": "u1", "role": "user", "text": "u1"],
                ["id": "t1", "role": "tool", "text": "3 results", "toolCall": doneTool, "files": [file]],
                ["id": "reply-final", "role": "assistant", "text": "Step 2 done"],
            ],
            liveText: "",
            state: "done",
            toolCalls: [doneTool]
        ))
        try await until { value.conversation?.version == "boot-a:1:3" }
        XCTAssertEqual(value.conversation?.messages.map(\.id), ["u1", "t1", "reply-final"])
        XCTAssertNil(live(value))
        XCTAssertEqual(value.conversation?.activity.state, .done)
        XCTAssertEqual(server.conversationQueries.count, reads, "Settled turn event needs no refetch")
    }

    func testAnOlderOverlappingReadIsOverlaidByHeldTurnAndItsGrownReply() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        server.serveHistory(["u1"])
        server.serveVersion("boot-a:1:1")
        try await openLiveStream(server, value)

        // Start a read that samples the older version (boot-a:1:1) before the turn event arrives.
        let path = "/api/bots/bot/conversation"
        server.holdNext(path)
        let olderRead = Task { await value.refreshConversation() }
        try await server.waitForHeld(path)

        server.sendLive("turn", turnPayload(
            version: "boot-a:1:2",
            messages: [
                ["id": "u1", "role": "user", "text": "u1"],
                ["id": "reply-1", "role": "assistant", "text": "Progress"],
            ],
            liveText: "Hello"
        ))
        try await until { live(value)?.text == "Hello" }
        server.sendLive("inflight-delta", growth(textLength: 5, reasoningLength: 0, ["appendText": " world"]))
        try await until { live(value)?.text == "Hello world" }

        // Release the older read (still answering boot-a:1:1 with only ["u1"]).
        server.release(path)
        await olderRead.value
        XCTAssertEqual(value.conversation?.version, "boot-a:1:2", "The held turn overlays the older overlapping read")
        XCTAssertEqual(value.conversation?.messages.map(\.id), ["u1", "reply-1", "sid-inflight"])
        XCTAssertEqual(live(value)?.text, "Hello world", "The overlaid read keeps the grown live reply")

        // A newer read clears heldTurn and never overlays the older versioned live reply onto it.
        server.serveHistory(["u1", "reply-1", "reply-2"])
        server.serveVersion("boot-a:1:3")
        await value.refreshConversation()
        XCTAssertEqual(value.conversation?.version, "boot-a:1:3")
        XCTAssertEqual(value.conversation?.messages.map(\.id), ["u1", "reply-1", "reply-2"])
        XCTAssertNil(live(value), "A live reply built on boot-a:1:2 is not overlaid onto boot-a:1:3")
        XCTAssertNil(value.heldTurn, "A newer read clears heldTurn")
    }

    func testAChangeNoticeKeepsAVersionedTurnReplyForSubsequentDeltas() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        server.serveHistory(["u1"])
        server.serveVersion("boot-a:1:1")
        try await openLiveStream(server, value)

        server.serveHistory(["u1", "reply-1"])
        server.serveVersion("boot-a:1:2")
        server.sendLive("turn", turnPayload(
            version: "boot-a:1:2",
            messages: [
                ["id": "u1", "role": "user", "text": "u1"],
                ["id": "reply-1", "role": "assistant", "text": "reply-1"],
            ],
            liveText: "Howdy"
        ))
        try await until { live(value)?.text == "Howdy" }
        let reads = server.conversationQueries.count

        // On ?inflight=3, the server does not reset its delta base on `data: change`.
        server.notifyChange()
        try await until { server.conversationQueries.count == reads + 1 && value.conversationReadsInFlight == 0 }
        XCTAssertEqual(live(value)?.text, "Howdy", "Matching version keeps the live reply after the read")

        server.sendLive("inflight-delta", growth(textLength: 5, reasoningLength: 0, ["appendText": " partner"]))
        try await until { live(value)?.text == "Howdy partner" }
        XCTAssertEqual(server.conversationStreams.count, 1, "Growth after a change notice continues on the same stream")
    }

    func testUnplaceableAndMalformedTurnEventsReloadOnceWithoutGuessing() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        server.serveHistory(["u1"])
        server.serveVersion("boot-a:1:1")
        try await openLiveStream(server, value)

        // First establish a heldTurn so we can verify an unplaceable turn drops it.
        server.sendLive("turn", turnPayload(
            version: "boot-a:1:2",
            messages: [
                ["id": "u1", "role": "user", "text": "u1"],
                ["id": "reply-1", "role": "assistant", "text": "Step 1"],
            ],
            liveText: "Step 1"
        ))
        try await until { value.heldTurn?.version == "boot-a:1:2" }

        let beforeUnplaceable = server.conversationQueries.count
        server.serveHistory(["u1", "reply-1", "u9"])
        server.serveVersion("boot-a:1:3")
        server.sendLive("turn", turnPayload(
            version: "boot-a:1:3",
            messages: [["id": "u9", "role": "user", "text": "u9"]],
            liveText: "Cannot place"
        ))
        try await until { server.conversationQueries.count == beforeUnplaceable + 1 && value.conversationReadsInFlight == 0 }
        XCTAssertEqual(value.conversation?.messages.map(\.id), ["u1", "reply-1", "u9", "sid-inflight"])
        XCTAssertEqual(server.conversationStreams.count, 1, "Unplaceable turn reloads without cycling the stream")

        // Malformed turn JSON drops latestInflight and reloads once without crashing.
        let beforeMalformed = server.conversationQueries.count
        server.serveVersion("boot-a:1:4")
        server.sendLive("turn", raw: #"{"botId":"bot","version":"#)
        try await until { server.conversationQueries.count == beforeMalformed + 1 && value.conversationReadsInFlight == 0 }
        XCTAssertNil(value.latestInflight, "Malformed turn drops latestInflight")
        XCTAssertEqual(value.conversation?.version, "boot-a:1:4")
        // Absence: confirm no second reload follows the first.
        try await Task.sleep(for: .milliseconds(200))
        XCTAssertEqual(server.conversationQueries.count, beforeMalformed + 1, "Malformed turn triggers one reload")
    }

    func testCrossProcessBootTurnWaitsForANewerReadAndAppliesItsGrownReply() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        server.serveHistory(["u1"])
        server.serveVersion("boot-a:1:5")
        try await openLiveStream(server, value)
        XCTAssertEqual(value.conversationBoot, "boot-a")

        // Server restarts under boot-b. Hold the read the pending turn asks for.
        let path = "/api/bots/bot/conversation"
        server.holdNext(path)
        server.sendLive("turn", turnPayload(
            version: "boot-b:1:2",
            messages: [
                ["id": "u1", "role": "user", "text": "u1"],
                ["id": "reply-b", "role": "assistant", "text": "From B saved"],
            ],
            includeNullAfter: true,
            liveText: "From B"
        ))
        try await server.waitForHeld(path)
        XCTAssertEqual(value.conversation?.version, "boot-a:1:5", "A turn from another boot never changes the view before a read settles it")
        XCTAssertEqual(value.pendingTurn?.turn.version, "boot-b:1:2")

        // Growth arriving while the pending turn waits updates the pending turn without touching the boot-a view.
        server.sendLive("inflight-delta", growth(textLength: 6, reasoningLength: 0, ["appendText": "!"]))
        try await until { value.pendingTurn?.turn.message.text == "From B!" }
        XCTAssertEqual(value.conversation?.version, "boot-a:1:5")
        XCTAssertNil(live(value))

        // The held read answers from boot-b at an older version (boot-b:1:1): the pending turn and its grown reply go on top.
        server.serveHistory(["u1"])
        server.serveVersion("boot-b:1:1")
        server.release(path)
        try await until { value.conversation?.version == "boot-b:1:2" && value.conversationReadsInFlight == 0 }
        XCTAssertEqual(value.conversationBoot, "boot-b")
        XCTAssertNil(value.pendingTurn)
        XCTAssertEqual(value.conversation?.messages.map(\.id), ["u1", "reply-b", "sid-inflight"])
        XCTAssertEqual(live(value)?.text, "From B!", "Settling brings back the grown live reply")

        // Now a turn from boot-c arrives while boot-b holds a newer turn, and the read stays on boot-b:
        // the boot-c turn is dropped and boot-b's heldTurn live reply is restored.
        server.holdNext(path)
        server.sendLive("turn", turnPayload(
            version: "boot-c:1:1",
            messages: [["id": "u1", "role": "user", "text": "u1"]],
            includeNullAfter: true,
            liveText: "From C"
        ))
        try await server.waitForHeld(path)
        server.serveVersion("boot-b:1:1")
        server.release(path)
        try await until { value.pendingTurn == nil && value.conversationReadsInFlight == 0 }
        XCTAssertEqual(value.conversationBoot, "boot-b")
        XCTAssertEqual(value.conversation?.version, "boot-b:1:2")
        XCTAssertEqual(live(value)?.text, "From B!", "Dropping the other process's turn restores boot-b's grown reply")
    }

    func testCrossBootTurnQueuedBeforeFirstRefreshTaskStartsSettlesPendingTurn() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        server.serveHistory(["u1"])
        server.serveVersion("boot-a:1:5")
        try await openLiveStream(server, value)
        XCTAssertEqual(value.conversationBoot, "boot-a")

        // Server restarts under boot-b. Queue one refresh and then immediately deliver a cross-boot
        // turn before the first refresh Task begins executing on the MainActor.
        server.serveHistory(["u1"])
        server.serveVersion("boot-b:1:1")
        let turn = TurnEvent(
            botId: "bot",
            version: "boot-b:1:2",
            messages: [
                Message(id: "u1", role: "user", text: "u1"),
                Message(id: "reply-b", role: "assistant", text: "From B saved"),
            ],
            after: .start,
            message: Message(id: "sid-inflight", role: "assistant", text: "From B"),
            activity: Activity(state: .thinking, runId: "run-b"),
            toolCalls: []
        )
        value.requestConversationRefresh()
        value.showTurn(turn)
        XCTAssertEqual(value.pendingTurn?.turn.version, "boot-b:1:2")

        try await until { value.conversationBoot == "boot-b" && value.pendingTurn == nil && !value.conversationRefreshing }
        XCTAssertEqual(value.conversation?.version, "boot-b:1:2")
        XCTAssertEqual(value.conversation?.messages.map(\.id), ["u1", "reply-b", "sid-inflight"])
        XCTAssertEqual(live(value)?.text, "From B")
    }

    func testAGroupsNoticeRereadsTheGroupCatalogAndUnknownNoticesChangeNothing() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        server.serveGroups(["Supper planning"])
        server.serveEventStreams()
        _ = await value.pollOnce()
        try await until { server.requestCount("/api/events") == 1 && server.requestCount("/api/bootstrap") == 1 }
        let bootstraps = server.requestCount("/api/bootstrap")
        // Older servers never send `groups`, and a newer server may send notices this app does not know.
        XCTAssertEqual(value.groupsPollInterval, AppStore.groupsUnnotifiedInterval, "A server that may never send groups keeps the 30-second poll")
        server.notifyHousehold("someday")
        server.notifyHousehold("groups")
        try await until { value.groupCatalog?.rooms.map(\.name) == ["Supper planning"] }
        XCTAssertEqual(value.groupsPollInterval, AppStore.groupsFallbackInterval, "A server that sends groups needs only the slow fallback")
        server.serveGroups(["Supper planning", "Garden crew"])
        server.notifyHousehold("groups")
        try await until { value.groupCatalog?.rooms.map(\.name) == ["Supper planning", "Garden crew"] }
        XCTAssertEqual(server.requestCount("/api/groups"), 2, "One read per groups notice, none for the unknown one or for connecting")
        XCTAssertEqual(server.requestCount("/api/bootstrap"), bootstraps, "Neither notice is a roster change")
        // The stream still delivers notices after the ones it ignored.
        server.notifyRoster()
        try await until { server.requestCount("/api/bootstrap") == bootstraps + 1 }
    }

    func testEachHouseholdConnectRereadsTheGroupCatalogThroughItsNoticeOnly() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        server.serveGroups(["Supper planning"])
        server.announceGroupsOnConnect()
        server.serveEventStreams()
        _ = await value.pollOnce()
        try await until { value.groupCatalog?.rooms.count == 1 }
        // A room made while the stream is down announces itself to nobody listening.
        server.serveGroups(["Supper planning", "Garden crew"])
        server.endHouseholdStreams()
        // The stream reconnects after a 3-second backoff, and the server's connect notice brings the room.
        try await until({ value.groupCatalog?.rooms.count == 2 }, timeout: .seconds(15))
        XCTAssertEqual(server.requestCount("/api/events"), 2)
        XCTAssertEqual(server.requestCount("/api/groups"), 2, "One read per connect notice; connecting itself reads nothing more")
    }

    func testALiveChangeStreamReplacesFastConversationPollingLikeTheWeb() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        var time = ContinuousClock.now
        value.now = { time }
        let polls = { server.conversationQueries.count }
        server.serveEventStreams()
        _ = await value.pollOnce()
        // Every read the connect started must finish before fake time moves, or a late one would
        // be stamped with a later clock.
        try await until { server.requestCount("/api/bots/bot/events") == 1 && polls() >= 1 && value.conversationReadsInFlight == 0 }
        XCTAssertEqual(server.requestCount("/api/bots/bot/events"), 1)
        let connected = polls()
        XCTAssertEqual(connected, 1, "Initial stream connect alongside the poll refresh avoids a redundant duplicate read")
        for _ in 0..<10 { time += .seconds(1.5); _ = await value.pollOnce() }
        XCTAssertEqual(polls(), connected, "A live stream replaces the 1.5 second conversation poll")
        server.notifyChange()
        // The read must be applied, not just sent, before the clock moves on, or its refresh time
        // would be stamped with the later clock and the slow poll below would be skipped.
        try await until { polls() >= connected + 1 && value.conversationReadsInFlight == 0 }
        XCTAssertEqual(polls(), connected + 1, "A change notice reads the conversation")
        time += .seconds(30); _ = await value.pollOnce()
        XCTAssertEqual(polls(), connected + 1, "At 30 seconds a live stream still replaces polling")
        // Keep the stream heard while advancing to the 2-minute fallback interval.
        time += .seconds(45); value.streamHeardAt = time; _ = await value.pollOnce()
        XCTAssertEqual(polls(), connected + 1)
        time += .seconds(45); value.streamHeardAt = time; _ = await value.pollOnce()
        XCTAssertEqual(polls(), connected + 2, "A slow 2-minute poll still covers a stream that failed unnoticed")
        time += .seconds(61); _ = await value.pollOnce()
        XCTAssertEqual(polls(), connected + 3, "A silent stream falls back to polling every pass")
    }

    func testAnOlderConversationReadCannotUndoANewerOne() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        let path = "/api/bots/bot/conversation"
        server.serveHistory(ids(1...30))
        server.holdNext(path)
        let older = Task { await value.refreshConversation() }
        try await server.waitForHeld(path)
        server.serveHistory(ids(1...31))
        await value.refreshConversation()
        XCTAssertEqual(value.conversation?.messages.last?.id, "m31")
        // The held read answers last, with what the server had when it was asked.
        server.serveHistory(ids(1...30)); server.release(path); await older.value
        XCTAssertEqual(value.conversation?.messages.last?.id, "m31", "A late, older response must not remove the newer reply")
    }

    func testTheFirstReadAfterOpeningIsTheAnnouncementBaselineEvenWhenUnchanged() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        server.serveHistory(["m01", "reply-1"])
        await value.refreshConversation()
        await value.select("bot")
        XCTAssertNil(value.replyAnnouncement, "Reopening reads the same conversation as the cache, quietly")
        server.serveHistory(["m01", "reply-1", "m02", "reply-2"])
        await value.refreshConversation()
        XCTAssertEqual(value.replyAnnouncement?.text, "reply-2", "The next reply is new, not a baseline")
    }

    func testAnExpiringSignInStopsTheChangeStreamToo() async throws {
        let server = NativeMockServer(), value = try store(server)
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        value.offlineLibraryRoot = root
        value.offlineWriteDelay = .milliseconds(200)
        defer { try? FileManager.default.removeItem(at: root); clean(server, value) }
        server.serveEventStreams()
        _ = await value.pollOnce()
        try await until { server.requestCount("/api/bots/bot/events") == 1 && server.conversationQueries.count >= 1 }
        let reads = server.conversationQueries.count
        UserDefaults.standard.set(ISO8601DateFormatter().string(from: Date().addingTimeInterval(30)), forKey: DeviceDefaults.expiry(server.origin))
        defer { UserDefaults.standard.removeObject(forKey: DeviceDefaults.expiry(server.origin)) }
        let continues = await value.pollOnce()
        XCTAssertFalse(continues); XCTAssertTrue(value.sessionExpired)
        // Absence check: a live stream would read within this window.
        server.notifyChange(); try await Task.sleep(for: .milliseconds(150))
        XCTAssertEqual(server.conversationQueries.count, reads, "The stream ends with polling, so no read follows a notice")
        await value.refreshConversation()
        value.suspend()
        // Absence check: outlasts the shortened offline write delay three times over.
        try await Task.sleep(for: .milliseconds(600))
        XCTAssertFalse(FileManager.default.fileExists(atPath: root.path), "An expiring session recreated its purged snapshot")
    }

    func testAnOlderMissingAssistantErrorCannotCloseAConversationANewerReadShowed() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        let path = "/api/bots/bot/conversation"
        server.holdNext(path)
        let older = Task { await value.refreshConversation() }
        try await server.waitForHeld(path)
        await value.refreshConversation()
        server.hideBot(); server.release(path); await older.value
        XCTAssertEqual(value.selectedBotId, "bot", "Only a current read may close the conversation")
        XCTAssertNil(value.notice)
    }

    func testAnEarlierPageAnsweringAfterANewerReadKeepsTheNewerTurns() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        let path = "/api/bots/bot/conversation"
        server.serveHistory(ids(1...30))
        await value.refreshConversation()
        XCTAssertEqual(value.conversation?.messages.first?.id, "m11")
        // The page is read now and answered later, after a newer turn has been shown.
        server.delayResponse(path)
        let earlier = Task { await value.loadEarlier() }
        try await server.waitForDelayed(path)
        server.serveHistory(ids(1...31))
        await value.refreshConversation()
        let reads = server.conversationQueries.count
        server.releaseResponse(path); _ = await earlier.value
        XCTAssertEqual(value.conversation?.messages.map(\.id), ids(1...31), "The page goes in front of the newer view, which an older snapshot must not undo")
        XCTAssertEqual(server.conversationQueries.count, reads, "No read overtook the page, so none follows it")
        await value.refreshConversation()
        XCTAssertEqual(server.conversationQueries.last, "start=m01&compactTools=1&livePreviews=1", "Later reads cover the whole loaded window")
    }

    func testAnEarlierPageNamedForALostMessageReplacesTheViewWithTheLatestPage() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        server.serveHistory(ids(1...30))
        await value.refreshConversation()
        // The history was replaced: m11 is gone, so the server answers the latest page without `before`.
        server.serveHistory(ids(101...130))
        await value.loadEarlier()
        XCTAssertEqual(server.conversationQueries.last, "before=m11&turns=20&compactTools=1&livePreviews=1")
        XCTAssertEqual(value.conversation?.messages.map(\.id), ids(111...130), "An answer that does not name the message is the latest page, not an earlier one")
        XCTAssertEqual(value.conversation?.earlier, 10)
        await value.refreshConversation()
        XCTAssertEqual(server.conversationQueries.last, "start=m111&compactTools=1&livePreviews=1", "The window then starts at the page's first message")
    }

    func testAReadAskedBeforeAPageCannotShrinkTheWindowEvenWhenTheReadAfterThePageFails() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        let path = "/api/bots/bot/conversation"
        server.serveHistory(ids(1...30))
        await value.refreshConversation()
        server.delayResponse(path)
        let earlier = Task { await value.loadEarlier() }
        try await server.waitForDelayed(path)
        // A poll asked after the page began, for the window the page is about to move, answers last.
        server.holdNext(path)
        let poll = Task { await value.refreshConversation() }
        try await server.waitForHeld(path)
        server.failConversation()
        server.releaseResponse(path); _ = await earlier.value
        XCTAssertEqual(value.conversation?.messages.map(\.id), ids(1...30))
        server.failConversation(false)
        server.release(path); await poll.value
        XCTAssertEqual(value.conversation?.messages.map(\.id), ids(1...30), "Its answer is for the window before the page")
    }

    func testNoPageIsReadWhileAnOpenAtMessageReadOwnsTheWindow() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        let path = "/api/bots/bot/conversation"
        server.serveHistory(ids(1...50))
        await value.refreshConversation()
        XCTAssertEqual(value.conversation?.messages.first?.id, "m31")
        // Find opens at an older message: the window moved, and the read for it has not landed yet.
        server.holdNext(path)
        let opening = Task { await value.openConversation(botId: "bot", atMessage: "m05") }
        try await server.waitForHeld(path)
        let reads = server.conversationQueries.count
        await value.loadEarlier()
        XCTAssertEqual(server.conversationQueries.count, reads, "The earlier edge showing meanwhile asks for nothing")
        server.release(path); await opening.value
        XCTAssertEqual(value.conversation?.messages.map(\.id), ids(5...50), "The opened message stays in the window")
        XCTAssertEqual(value.focusedMessage?.messageId, "m05")
    }

    func testALostMessageAnswerForAWindowThatMovedIsDroppedAndAReadItOutranIsRepeated() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        let path = "/api/bots/bot/conversation"
        server.serveHistory(ids(1...50))
        await value.refreshConversation()
        // m31 is gone from the history, so the page before it answers the latest page without `before`.
        server.serveHistory(ids(1...30) + ids(101...150))
        server.delayResponse(path)
        let earlier = Task { await value.loadEarlier() }
        try await server.waitForDelayed(path)
        await value.openConversation(botId: "bot", atMessage: "m05")
        XCTAssertEqual(value.conversation?.messages.first?.id, "m05")
        server.releaseResponse(path); _ = await earlier.value
        XCTAssertEqual(value.conversation?.messages.first?.id, "m05", "The answer for the window before the open does not replace it")
        XCTAssertEqual(server.conversationQueries.last, "start=m05&compactTools=1&livePreviews=1")
    }

    func testALostMessageAnswerRepeatsTheReadItDroppedWhenTheWindowMoves() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        let path = "/api/bots/bot/conversation"
        server.serveHistory(ids(1...30))
        await value.refreshConversation()
        server.serveHistory(ids(101...130))
        server.delayResponse(path)
        let earlier = Task { await value.loadEarlier() }
        try await server.waitForDelayed(path)
        // A change notice's read, asked after the page, which the page's window move drops when it answers.
        server.holdNext(path)
        let poll = Task { await value.refreshConversation() }
        try await server.waitForHeld(path)
        server.releaseResponse(path); _ = await earlier.value
        XCTAssertEqual(value.conversation?.messages.first?.id, "m111")
        XCTAssertEqual(server.conversationQueries.last, "start=m111&compactTools=1&livePreviews=1", "The window the answer moved is read again")
        server.release(path); await poll.value
    }

    func testAnEarlierPageIsDroppedWhenTheWindowMovedWhileItLoaded() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        let path = "/api/bots/bot/conversation"
        server.serveHistory(ids(1...50))
        await value.refreshConversation()
        XCTAssertEqual(value.conversation?.messages.first?.id, "m31")
        server.delayResponse(path)
        let earlier = Task { await value.loadEarlier() }
        try await server.waitForDelayed(path)
        // Opening at an older message starts the window there, while the page for the old one is still loading.
        await value.openConversation(botId: "bot", atMessage: "m05")
        XCTAssertEqual(value.conversation?.messages.first?.id, "m05")
        server.releaseResponse(path); _ = await earlier.value
        XCTAssertEqual(value.conversation?.messages.map(\.id), ids(5...50), "The page for the old window is not mixed into the one asked for")
        await value.refreshConversation()
        XCTAssertEqual(server.conversationQueries.last, "start=m05&compactTools=1&livePreviews=1")
    }

    func testALostMessagePageAnsweringAfterANewerReadIsReadFreshInsteadOfShown() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        let path = "/api/bots/bot/conversation"
        server.serveHistory(ids(1...30))
        await value.refreshConversation()
        server.serveHistory(ids(101...130))
        server.delayResponse(path)
        let earlier = Task { await value.loadEarlier() }
        try await server.waitForDelayed(path)
        // A newer read shows one more turn before the page's older snapshot of the latest turns answers.
        server.serveHistory(ids(101...131))
        await value.refreshConversation()
        XCTAssertEqual(value.conversation?.messages.last?.id, "m131")
        server.releaseResponse(path); _ = await earlier.value
        XCTAssertEqual(value.conversation?.messages.map(\.id), ids(111...131), "The older snapshot must not undo the newer turn")
        XCTAssertEqual(server.conversationQueries.last, "start=m111&compactTools=1&livePreviews=1", "The window the page moved is read fresh")
    }

    func testAnEarlierPageIsReadWholeWhenTheViewNoLongerHoldsItsMessage() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        let path = "/api/bots/bot/conversation"
        server.serveHistory(ids(1...30))
        await value.refreshConversation()
        server.delayResponse(path)
        let earlier = Task { await value.loadEarlier() }
        try await server.waitForDelayed(path)
        // Another history takes the view over while the page loads, and then the first one is current again.
        server.serveHistory(ids(101...130))
        await value.refreshConversation()
        XCTAssertEqual(value.conversation?.messages.first?.id, "m111")
        server.serveHistory(ids(1...30))
        server.releaseResponse(path); _ = await earlier.value
        XCTAssertEqual(Array(server.conversationQueries.suffix(3)), ["before=m11&turns=20&compactTools=1&livePreviews=1", "start=m11&compactTools=1&livePreviews=1", "start=m11&turns=20&compactTools=1&livePreviews=1"],
            "The page, the read that took the view over, then the page again the old way")
        XCTAssertEqual(value.conversation?.messages.map(\.id), ids(1...30), "The whole read replaces the view instead of mixing histories")
        XCTAssertEqual(value.conversation?.earlier, 0)
    }

    func testAnEarlierPageCountsFilesFromItsStartAndKeepsEachFileOnce() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        server.serveHistory(ids(1...50))
        // x.txt is in the page and again in a later message the view holds.
        server.serveFiles(["m02": ["old.txt"], "m05": ["older.txt"], "m12": ["x.txt"], "m15": ["page.txt"], "m33": ["new.txt"], "m35": ["x.txt"]])
        await value.refreshConversation()
        XCTAssertEqual(value.conversation?.earlierFiles, 3, "old, older and page.txt exist only before the latest page")
        XCTAssertEqual(value.conversation?.files.map(\.id), ["new.txt", "x.txt"])
        await value.loadEarlier()
        XCTAssertEqual(value.conversation?.files.map(\.id), ["page.txt", "new.txt", "x.txt"], "The page's own files join once, in front")
        XCTAssertEqual(value.conversation?.earlierFiles, 2, "Counted from the page's start")
    }

    func testWithoutAStreamTheConversationIsPolledEveryPass() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        var time = ContinuousClock.now
        value.now = { time }
        for _ in 0..<4 { _ = await value.pollOnce(); time += .seconds(1.5) }
        XCTAssertEqual(server.conversationQueries.count, 4)
    }

    func testOnlyTheConversationOnScreenIsPolledAndStreamedAndItRefreshesOnReturn() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        var time = ContinuousClock.now
        value.now = { time }
        server.serveEventStreams()
        server.sendStatus = 503; await value.send()
        server.answerSubmissions("uncertain")
        let reads = { server.conversationQueries.count }, checks = { server.requests.filter { $0.url?.path.hasPrefix("/api/submissions/") == true }.count }
        let before = reads()
        // Home, Today or Search: the selected assistant stays selected, but nobody is reading it.
        value.conversationShown("bot", false)
        for _ in 0..<4 { _ = await value.pollOnce(); time += .seconds(60) }
        // Absence check: no read or stream starts for the chat that is off screen.
        try await Task.sleep(for: .milliseconds(150))
        XCTAssertEqual(reads(), before, "Before this change each pass read the whole loaded history again")
        XCTAssertEqual(server.requestCount("/api/bots/bot/events"), 0)
        XCTAssertEqual(checks(), 4, "An unconfirmed send is still checked while its chat is closed")
        // Back on screen, as after switching tabs: read at once, and follow its stream again.
        // The first pass ends with the next due check, so it can no longer read the chat itself.
        value.startPolling(); try await until { checks() == 5 }
        value.conversationShown("bot", true)
        try await until { reads() >= before + 1 && server.requestCount("/api/bots/bot/events") == 1 && value.conversationReadsInFlight == 0 }
        XCTAssertEqual(reads(), before + 1, "Returning reads once without a redundant stream-connect duplicate")
        XCTAssertEqual(server.requestCount("/api/bots/bot/events"), 1)
        XCTAssertEqual(value.followedBotId, "bot")
        // Opening a chat reads it itself; its view arriving adds no read.
        // Absence check: lets a read still in flight land before counting from here.
        value.conversationShown("bot", false); try await Task.sleep(for: .milliseconds(100))
        let opened = reads()
        await value.select("bot"); value.conversationShown("bot", true)
        try await until { reads() >= opened + 1 && server.requestCount("/api/bots/bot/events") == 2 && value.conversationReadsInFlight == 0 }
        XCTAssertEqual(reads(), opened + 1, "One read to open it; its stream connecting right alongside skips the duplicate")
    }

    func testAnUncertainSendIsCheckedWithBackoffAndNeverResubmitted() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        var time = ContinuousClock.now
        value.now = { time }
        server.sendStatus = 503; await value.send()
        server.answerSubmissions("uncertain")
        let checks = { server.requests.filter { $0.url?.path.hasPrefix("/api/submissions/") == true }.count }
        let sends = { server.requests.filter { $0.httpMethod == "POST" && $0.url?.path == "/api/bots/bot/messages" }.count }
        var expected = 0
        // Each check waits its delay from the last one: just short of it, then just past it.
        for (wait, asks) in [(0.0, true), (0.0, false), (1.3, false), (0.4, true), (4.8, false), (0.4, true), (14.8, false), (0.4, true), (59.8, false), (0.4, true), (60.2, true)] {
            time += .seconds(wait); await value.reconcilePending()
            if asks { expected += 1 }
            XCTAssertEqual(checks(), expected, "After \(wait) more seconds")
        }
        XCTAssertEqual(sends(), 1, "Checking never sends the message again")
        XCTAssertEqual(value.receipt?.status, "uncertain")
        // Before this change, the 1.5 second poll asked about 95 times over these 142.5 seconds.
        let pendingId = try XCTUnwrap(value.pending?.requestId)
        await value.retryPending(requestId: pendingId, botId: "bot")
        XCTAssertEqual(sends(), 2, "Only the person's explicit retry sends it again")
        await value.reconcilePending()
        XCTAssertEqual(checks(), expected + 1, "A retry is checked at once")
        // A change notice from its conversation asks again at once too.
        server.serveEventStreams(); _ = await value.pollOnce()
        try await until { server.requestCount("/api/bots/bot/events") == 1 }
        // Absence check: the connection, once handled, must not count as a change notice.
        try await Task.sleep(for: .milliseconds(150))
        await value.reconcilePending()
        XCTAssertEqual(checks(), expected + 1, "Connecting the stream is not a change notice")
        // A notice frees the check before it asks for the conversation, so that read means it was heard.
        let heard = server.conversationQueries.count
        server.notifyChange(); try await until { server.conversationQueries.count > heard }
        await value.reconcilePending()
        XCTAssertEqual(checks(), expected + 2)
        server.answerSubmissions("accepted"); time += .seconds(60); await value.reconcilePending()
        XCTAssertNil(value.pending)
    }

    func testUnchangedPollsSkipDecodingAndPublishNothing() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        server.serveETags()
        value.draft = Draft(text: "", attachments: [], dirty: false)
        await value.refreshBootstrap(); await value.refreshConversation()
        let unchanged = await observedChanges(of: value) {
            for _ in 0..<3 { await value.refreshBootstrap(); await value.refreshConversation() }
        }
        XCTAssertEqual(server.notModified, 6)
        XCTAssertEqual(unchanged, [:], "Before this change every unchanged pass republished bootstrap and the offline marker")
        let changed = await observedChanges(of: value) {
            server.startRun("run-two")
            await value.refreshConversation()
        }
        XCTAssertEqual(value.conversation?.activity.runId, "run-two", "A changed body still applies")
        XCTAssertEqual(changed["conversation"], 1)
        // A local change, such as a live reply patch, makes the next read apply in full again.
        var patched = try XCTUnwrap(value.conversation); patched.activity.state = .working
        value.conversation = patched
        await value.refreshConversation()
        XCTAssertEqual(value.conversation?.activity.state, .thinking, "The server's copy replaces the local patch")
    }

    func testUnchangedPollsStillRenewTheWidgetSnapshot() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("widget-renewal-" + UUID().uuidString, isDirectory: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let url = directory.appendingPathComponent("snapshot.json")
        value.widgetSnapshotURL = url
        server.serveETags()
        await value.refreshBootstrap()
        let written = try XCTUnwrap(WidgetSnapshotStore.read(from: url))
        // The stored snapshot is now older than its renewal age, as after ten minutes of unchanged polls.
        var aged = written; aged.generatedAt = Date().addingTimeInterval(-WidgetSnapshotStore.rewriteAge - 1)
        try JSONEncoder().encode(aged).write(to: url)
        let before = server.notModified
        await value.refreshBootstrap()
        XCTAssertEqual(server.notModified, before + 1, "The roster was unchanged")
        let renewed = try XCTUnwrap(WidgetSnapshotStore.read(from: url))
        XCTAssertLessThan(abs(renewed.generatedAt.timeIntervalSinceNow), 60, "Before this fix the widget went stale while the app polled")
        XCTAssertEqual(renewed.assistants, written.assistants)
        // Within the renewal age an unchanged poll leaves the file alone.
        await value.refreshBootstrap()
        XCTAssertEqual(WidgetSnapshotStore.read(from: url)?.generatedAt, renewed.generatedAt)
    }

    func testTypingPublishesOnceAndWritesTheLocalDraftAfterAPauseOrOnLeaving() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        server.versionDrafts(); server.versionDrafts("other")
        let stored = { UserDefaults.standard.data(forKey: value.key(.draft, "bot")!).flatMap { try? JSONDecoder().decode(Draft.self, from: $0) }?.text }
        let changes = await observedChanges(of: value) { value.updateDraft(Draft(text: "Feed the horses", attachments: [])) }
        XCTAssertEqual(changes, ["draft": 1], "Before this change each keystroke published four times")
        XCTAssertNil(stored(), "Typing waits for a pause before encoding the draft")
        value.updateDraft(Draft(text: "Feed the horses at six", attachments: []))
        try await until { stored() == "Feed the horses at six" }
        value.updateDraft(Draft(text: "Feed the horses tonight", attachments: []))
        value.suspend()
        XCTAssertEqual(stored(), "Feed the horses tonight", "Leaving the app writes it at once")
        value.updateDraft(Draft(text: "Switching", attachments: []))
        await value.select("other")
        XCTAssertEqual(stored(), "Switching", "Switching assistants writes it at once")
    }

    func testTheObservedListNamesEveryTrackedProperty() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        XCTAssertEqual(AppStore.trackedPropertyNames(of: value), Set(AppStore.observedForTests.keys))
        let counted = await observedChanges(of: value) { value.notice = "Saved"; value.notice = "Saved again" }
        XCTAssertEqual(counted, ["notice": 2], "Each change counts, so a test expecting one can fail")
    }

    func testColorSchemeOnlyNotifiesWhenThemeChangesNotOnRosterActivity() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        XCTAssertNil(value.colorScheme)
        let activityChanges = await observedChanges(of: value) {
            guard var next = value.bootstrap else { return }
            next.bots[0].activity = .working
            value.bootstrap = next
        }
        XCTAssertNil(activityChanges["colorScheme"], "Roster activity changes must not invalidate colorScheme readers")

        let themeChanges = await observedChanges(of: value) {
            guard var next = value.bootstrap else { return }
            next.preferences.theme = "dark"
            value.bootstrap = next
        }
        XCTAssertEqual(themeChanges["colorScheme"], 1)
        XCTAssertEqual(value.colorScheme, .dark)
    }

    func testRefreshComputerSkipsObservationChangeOnIdenticalStatus() async throws {
        let payload = OSAllocatedUnfairLock(initialState: #"{"available":true,"running":true,"control":{"kind":"free"}}"#)
        let server = FakeServer { _ in .init(body: payload.withLock { $0 }) }
        let value = AppStore(host: server.origin.absoluteString, widgetSnapshotURL: nil, hydrateBootSnapshot: false)
        defer { value.suspend(); FakeExchange.remove(host: server.origin.host!) }
        value.api = server.api(token: "tok-comp")
        await value.refreshComputer()
        XCTAssertEqual(value.computerStatus?.available, true)

        let unchanged = await observedChanges(of: value) {
            await value.refreshComputer()
        }
        XCTAssertNil(unchanged["computerStatus"], "Identical /computer poll must not publish")

        payload.withLock { $0 = #"{"available":true,"running":false,"control":{"kind":"free"}}"# }
        let changed = await observedChanges(of: value) {
            await value.refreshComputer()
        }
        XCTAssertEqual(changed["computerStatus"], 1)
        XCTAssertEqual(value.computerStatus?.running, false)
    }

    func testBackgroundPollsPauseWhileTheAppIsNotActiveAndRefreshOnceOnReturn() async throws {
        final class Counter { var count = 0 }
        struct Probe: View {
            var phase: ScenePhase; var counter: Counter
            var body: some View {
                Color.clear.pollWhileActive(id: "probe", every: .milliseconds(250)) { counter.count += 1 }
                    .environment(\.scenePhase, phase)
            }
        }
        let counter = Counter()
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        let host = UIHostingController(rootView: Probe(phase: .background, counter: counter))
        window.rootViewController = host; window.isHidden = false
        defer { window.isHidden = true }
        let reaches = { (count: Int) in try await until { counter.count >= count } }
        // Absence check: two 250 ms intervals pass in the background without a poll.
        try await Task.sleep(for: .milliseconds(500))
        XCTAssertEqual(counter.count, 0, "Nothing polls in the background")
        host.rootView = Probe(phase: .active, counter: counter)
        try await reaches(1)
        XCTAssertEqual(counter.count, 1, "Returning refreshes once at once, before the interval")
        try await reaches(3)
        XCTAssertGreaterThanOrEqual(counter.count, 3, "Active, it polls on its interval")
        host.rootView = Probe(phase: .inactive, counter: counter)
        // Absence check: once the inactive phase renders, three 250 ms intervals pass without a poll.
        try await Task.sleep(for: .milliseconds(100))
        let paused = counter.count
        try await Task.sleep(for: .milliseconds(800)) // Absence check, as above.
        XCTAssertEqual(counter.count, paused, "Inactive, it waits")
    }

    /// At launch home appears before its scene is active: reading on both sent every home read twice.
    func testAPollThatReadsOnAppearingReadsOnceWhenLaunchTurnsActive() async throws {
        final class Counter { var count = 0 }
        struct Probe: View {
            var phase: ScenePhase; var counter: Counter
            var body: some View {
                Color.clear.readAndPollWhileActive(id: "probe", every: .seconds(60)) { counter.count += 1 }
                    .environment(\.scenePhase, phase)
            }
        }
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        func shown(_ phase: ScenePhase, _ counter: Counter) -> (UIWindow, UIHostingController<Probe>) {
            let window = UIWindow(windowScene: scene), host = UIHostingController(rootView: Probe(phase: phase, counter: counter))
            window.rootViewController = host; window.isHidden = false
            return (window, host)
        }
        let launch = Counter(), (launching, host) = shown(.inactive, launch)
        defer { launching.isHidden = true }
        // Absence check: the view has appeared, and reads nothing before the app is active.
        try await Task.sleep(for: .milliseconds(200))
        XCTAssertEqual(launch.count, 0)
        host.rootView = Probe(phase: .active, counter: launch)
        try await until { launch.count >= 1 }
        // Absence check: no second read follows.
        try await Task.sleep(for: .milliseconds(200))
        XCTAssertEqual(launch.count, 1, "One read, not one for appearing and one for becoming active")

        let returning = Counter(), (window, _) = shown(.active, returning)
        defer { window.isHidden = true }
        try await until { returning.count >= 1 }
        XCTAssertEqual(returning.count, 1, "Coming back to home while the app is active reads at once")
    }

    func testConcurrentLoadsOfOneImageDownloadOnce() async throws {
        let loads = AuthenticatedImage.ImageLoads()
        let png = UIGraphicsImageRenderer(size: CGSize(width: 4, height: 4)).pngData { $0.fill(CGRect(x: 0, y: 0, width: 4, height: 4)) }
        var fetches = 0
        let fetch: @MainActor () async throws -> Data = {
            // Latency: a slow download, so the second load arrives while the first is in flight.
            fetches += 1; try await Task.sleep(for: .milliseconds(100)); return png
        }
        let key = "coalesce:\(UUID().uuidString)" as NSString
        let first = Task { try await loads.image(key, fetch: fetch) }
        let second = Task { try await loads.image(key, fetch: fetch) }
        let images = [try await first.value, try await second.value]
        XCTAssertEqual(fetches, 1); XCTAssertTrue(images.allSatisfy { $0 != nil })
        // A row that scrolled away stops its download; the next one starts its own.
        let other = "abandon:\(UUID().uuidString)" as NSString
        let leaving = Task { try await loads.image(other, fetch: fetch) }
        try await until { fetches == 2 }; leaving.cancel()
        _ = try? await leaving.value
        let returning = try await loads.image(other, fetch: fetch)
        XCTAssertEqual(fetches, 3); XCTAssertNotNil(returning)
    }

    func testFailedEarlierHistoryReportsWithoutMarkingTheServerUnavailable() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        server.serveHistory(ids(1...30))
        await value.refreshConversation()
        server.failConversation(); await value.loadEarlier()
        XCTAssertNotNil(value.error); XCTAssertTrue(value.connected)
        XCTAssertEqual(value.conversation?.messages.first?.id, "m11")
        server.failConversation(false); await value.refreshConversation()
        XCTAssertEqual(server.conversationQueries.last, "start=m11&compactTools=1&livePreviews=1", "A failed page leaves the window where it was")
    }

    func testForegroundResumeOnlyRetriesALaunchThatHasNoBootstrap() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        let fresh = AppStore(); await fresh.resume()
        XCTAssertNil(fresh.api, "Nothing to retry before a server is chosen")
        value.sessionExpired = true; value.bootstrap = nil
        let before = server.requests.count
        await value.resume()
        XCTAssertEqual(server.requests.count, before, "An expired session needs sign-in, not a retry")
    }

    func testSignInConfigIsFetchedLazilyAndRecoversAfterAnOutage() async throws {
        let server = NativeMockServer(), value = launchedStore(server, token: nil); defer { clean(server, value) }
        server.failAuthConfig()
        await value.restore()
        XCTAssertNotNil(value.api); XCTAssertNil(value.authConfig); XCTAssertNotNil(value.error)
        do { try await value.ensureAuthConfig(); XCTFail("The outage should surface") } catch {}
        server.failAuthConfig(false)
        await value.restore()
        XCTAssertEqual(value.authConfig?.nativeAuthVersion, 1); XCTAssertNil(value.error)
        let requests = server.requestCount("/api/auth/config")
        try await value.ensureAuthConfig()
        XCTAssertEqual(server.requestCount("/api/auth/config"), requests, "A loaded config is reused")
    }

    func testChangeServerStillWorksWhenLogoutCannotBeConfirmed() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        let api = value.api
        server.failLogout()
        let confirmed = await value.changeConnection()
        XCTAssertFalse(confirmed); XCTAssertNotNil(value.api); XCTAssertEqual(api?.token, "synthetic-native-session")
        let local = await value.changeConnection(localOnly: true)
        XCTAssertTrue(local); XCTAssertNil(value.api); XCTAssertNil(api?.token); XCTAssertNil(value.bootstrap)
        XCTAssertTrue(value.error?.contains("stays valid there until it expires") == true)
    }

    func testChangeServerTreatsAnAlreadyExpiredSessionAsSignedOut() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        server.failLogout(status: 401, code: "session_expired")
        let changed = await value.changeConnection()
        XCTAssertTrue(changed); XCTAssertNil(value.api); XCTAssertNil(value.error)
    }

    func testSSESilencePolicyAndEqualJitterExponentialBackoff() {
        XCTAssertEqual(SSESupport.silenceTimeout(pingInterval: .seconds(10)), .seconds(25))
        XCTAssertEqual(SSESupport.silenceTimeout(pingInterval: .seconds(25)), .seconds(60))

        XCTAssertEqual(SSESupport.retryDelay(failures: 1, random: { 0 }), .seconds(1))
        XCTAssertEqual(SSESupport.retryDelay(failures: 1, random: { 1 }), .seconds(2))
        XCTAssertEqual(SSESupport.retryDelay(failures: 2, random: { 0 }), .seconds(2))
        XCTAssertEqual(SSESupport.retryDelay(failures: 2, random: { 1 }), .seconds(4))
        XCTAssertEqual(SSESupport.retryDelay(failures: 3, random: { 1 }), .seconds(8))
        XCTAssertEqual(SSESupport.retryDelay(failures: 8, random: { 1 }), .seconds(256))
        XCTAssertEqual(SSESupport.retryDelay(failures: 9, random: { 0 }), .seconds(150))
        XCTAssertEqual(SSESupport.retryDelay(failures: 9, random: { 1 }), .seconds(300))
        XCTAssertEqual(SSESupport.retryDelay(failures: 50, random: { 1 }), .seconds(300))

        let opened = ContinuousClock.now
        XCTAssertFalse(SSESupport.shouldResetFailures(openedAt: opened, now: opened + .seconds(4), pingInterval: .seconds(10)))
        XCTAssertTrue(SSESupport.shouldResetFailures(openedAt: opened, now: opened + .seconds(5), pingInterval: .seconds(10)))
        XCTAssertFalse(SSESupport.shouldResetFailures(openedAt: opened, now: opened + .seconds(12), pingInterval: .seconds(25)))
        XCTAssertTrue(SSESupport.shouldResetFailures(openedAt: opened, now: opened + .milliseconds(12_500), pingInterval: .seconds(25)))
    }

    func testSSESilenceWatchdogCancelsHungStreamAndRespectsHeartbeats() async throws {
        var timedOut = 0
        var time = ContinuousClock.now
        let watchdog = SSESilenceWatchdog(timeout: .milliseconds(80), clock: { time }) {
            timedOut += 1
        }
        defer { watchdog.stop() }
        // Heartbeats carry the test's clock past the original deadline while the stream stays live.
        for _ in 0..<3 {
            time += .milliseconds(45)
            watchdog.heard()
        }
        // Timer: the first wait, set for 80 ms, ends in here and finds the stream was heard since.
        try await Task.sleep(for: .milliseconds(200))
        XCTAssertEqual(timedOut, 0)
        // Stop feeding heartbeats and verify the watchdog fires once promptly.
        time += .milliseconds(80)
        try await until { watchdog.didTimeout }
        XCTAssertEqual(timedOut, 1)
    }

    func testRosterWatchdogCancelsHungStreamAndImmediateEOFBackoffGrows() async throws {
        let prevTimeout = SSESilenceWatchdog.silenceTimeoutOverride
        let prevSleep = SSESilenceWatchdog.retrySleepOverride
        let prevRandom = SSESilenceWatchdog.randomSource
        var recordedDelays: [Duration] = []
        SSESilenceWatchdog.silenceTimeoutOverride = .milliseconds(100)
        SSESilenceWatchdog.randomSource = { 1.0 }
        SSESilenceWatchdog.retrySleepOverride = { delay in
            recordedDelays.append(delay)
            try Task.checkCancellation()
        }
        defer {
            SSESilenceWatchdog.silenceTimeoutOverride = prevTimeout
            SSESilenceWatchdog.retrySleepOverride = prevSleep
            SSESilenceWatchdog.randomSource = prevRandom
        }

        final class FlappingHost: FakeHost, @unchecked Sendable {
            let lock = NSLock()
            let origin = URL(string: "https://sse-backoff-\(UUID().uuidString.lowercased()).invalid")!
            var mode = "eof"
            var hangOpens = 0
            var chatHangOpens = 0
            func receive(_ exchange: FakeExchange) {
                let path = exchange.request.url?.path ?? ""
                if path == "/api/events" {
                    let currentMode = lock.withLock { () -> String in
                        if mode == "hang" { hangOpens += 1 }
                        return mode
                    }
                    exchange.openStream()
                    if currentMode == "eof" {
                        exchange.send("event: ping\ndata: 10\n\n")
                        exchange.endStream()
                    }
                    // In "hang" mode, send headers and stay silent forever.
                    return
                }
                if path == "/api/bots/bot/events" {
                    lock.withLock { chatHangOpens += 1 }
                    exchange.openStream()
                    // Stay silent so the watchdog must cancel this stream.
                    return
                }
                if path == "/api/bootstrap" {
                    let body = minimalBootstrapJSON(bots: [fixtureBot("bot")])
                    exchange.respond(status: 200, data: Data(body.utf8))
                    return
                }
                exchange.respond(status: 200, data: Data("{}".utf8))
            }
        }

        let host = FlappingHost()
        let value = AppStore()
        value.widgetSnapshotURL = nil
        value.api = FakeExchange.client(for: host)
        value.bootstrap = try minimalBootstrap(bots: [fixtureBot("bot")])
        defer { value.suspend() }

        _ = await value.pollOnce()
        // Wait for 3 immediate 200+greeting+EOF cycles: backoff must keep doubling, never reset to 0.
        try await until { recordedDelays.count >= 3 }
        XCTAssertEqual(Array(recordedDelays.prefix(3)), [.seconds(2), .seconds(4), .seconds(8)])

        // Now hang the next roster stream and confirm the silence watchdog cancels it promptly and marks rosterStreamLive false.
        host.lock.withLock { host.mode = "hang" }
        try await until { host.lock.withLock { host.hangOpens >= 2 } }
        XCTAssertFalse(value.rosterStreamLive)

        // Hang the conversation stream and verify the watchdog cancels and reconnects it too.
        value.selectedBotId = "bot"
        value.conversationShown("bot", true)
        value.watchConversation()
        try await until { host.lock.withLock { host.chatHangOpens >= 2 } }
    }

    func testGroupWatchIncludesGenerationSessionOfflinePingAndStopsWhenAPIReplaced() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        XCTAssertEqual(GroupWatch.eventPath(roomId: "room 1"), "/api/events?group=room%201&ping=10")

        let id0 = GroupWatch.taskId(store: value, roomId: "r1", active: true)
        value.generation = UUID()
        let id1 = GroupWatch.taskId(store: value, roomId: "r1", active: true)
        XCTAssertNotEqual(id0, id1, "generation must invalidate GroupWatch task id")
        value.sessionExpired = true
        let id2 = GroupWatch.taskId(store: value, roomId: "r1", active: true)
        XCTAssertNotEqual(id1, id2, "sessionExpired must invalidate GroupWatch task id")
        value.sessionExpired = false
        value.deviceOffline = true
        let id3 = GroupWatch.taskId(store: value, roomId: "r1", active: true)
        XCTAssertNotEqual(id2, id3, "deviceOffline must invalidate GroupWatch task id")
        value.deviceOffline = false

        server.serveEventStreams()
        let originalAPI = try XCTUnwrap(value.api)
        var changes = 0
        let task = Task {
            await GroupWatch.run(store: value, api: originalAPI, roomId: "r1") { changes += 1 }
        }
        try await until { server.requestCount("/api/events") == 1 && changes == 1 }
        XCTAssertEqual(server.requests.first { $0.url?.path == "/api/events" }?.url?.query, "group=r1&ping=10")

        // Replacing store.api must cause GroupWatch.run to exit cleanly without reconnecting.
        value.api = originalAPI.successor(token: "new-token")
        server.endHouseholdStreams()
        await task.value
        XCTAssertEqual(server.requestCount("/api/events"), 1, "GroupWatch must stop cleanly when store.api is replaced")
    }
}
