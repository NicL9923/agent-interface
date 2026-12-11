import XCTest
import Foundation
import SwiftUI
import UIKit
@testable import AgentInterface

@MainActor final class OutageRecoveryContractTests: NativeContractTestCase {
    // MARK: Failed conversation reads, as the web's use-conversation retries them


    func testAFailedReadIsTheChatsAloneAsksBootstrapOnceAndRetriesWithBackoff() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        let pauses = HeldPauses()
        value.readRetryPause = { try await pauses.pause($0) }
        await value.refreshBootstrap()
        let bootstraps = server.requestCount("/api/bootstrap")
        server.failConversation(); await value.refreshConversation()
        XCTAssertEqual(value.readFailedFor, "bot"); XCTAssertFalse(value.appUnavailable, "One chat's failure is not the app's")
        XCTAssertFalse(value.connected)
        try await until { server.requestCount("/api/bootstrap") == bootstraps + 1 && pauses.waiting == 1 }
        XCTAssertEqual(pauses.waits, [.seconds(1)], "The first retry is a second after the failure")
        XCTAssertTrue(value.householdConnected, "Bootstrap found the runtime connected, so the loss stays in the chat")
        let reads = conversationReads(server)
        pauses.release()
        try await until { conversationReads(server) == reads + 1 && pauses.waiting == 1 && pauses.waits.count == 2 }
        XCTAssertEqual(pauses.waits, [.seconds(1), .seconds(2)], "Each failure in a row waits longer")
        XCTAssertEqual(server.requestCount("/api/bootstrap"), bootstraps + 1, "Only the first failure in a row asks bootstrap")
        server.failConversation(false)
        pauses.release()
        try await until { value.readFailedFor == nil }
        XCTAssertTrue(value.connected)
        XCTAssertEqual(pauses.waits.count, 2, "A success sets no retry")
        // The next failure starts the waits over.
        server.failConversation(); await value.refreshConversation()
        try await until { pauses.waits.count == 3 }
        XCTAssertEqual(pauses.waits.last, .seconds(1))
    }

    func testARetryWaitsWhileTheAppIsAwayTheDeviceIsOfflineOrTheChatIsOffScreen() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        let pauses = HeldPauses()
        value.readRetryPause = { try await pauses.pause($0) }
        server.failConversation()
        let guards: [(String, (AppStore) -> Void, (AppStore) -> Void)] = [
            ("in the background", { $0.suspended = true }, { $0.suspended = false }),
            ("off screen", { $0.conversationShown("bot", false) }, { $0.conversationShown("bot", true) }),
            ("offline", { $0.deviceOffline = true }, { _ in }),
        ]
        for (name, enter, leave) in guards {
            await value.refreshConversation()
            try await until { pauses.waiting > 0 }
            enter(value)
            let reads = conversationReads(server)
            pauses.release()
            try await until { value.readRetry == nil }
            // Absence check: a retry that ignored the guard would reach the server within this window.
            try await Task.sleep(for: .milliseconds(300))
            XCTAssertEqual(conversationReads(server), reads, "No retry \(name)")
            leave(value)
        }
        // Coming back online reads at once, without waiting out a retry.
        let reads = conversationReads(server)
        value.deviceOffline = false
        try await until { conversationReads(server) == reads + 1 }
    }

    func testEveryReadDropsThePendingRetryAsItSetsOut() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        let pauses = HeldPauses()
        value.readRetryPause = { try await pauses.pause($0) }
        server.failConversation(); await value.refreshConversation()
        try await until { pauses.waiting == 1 }
        server.failConversation(false); await value.refreshConversation()
        try await until { pauses.cancelled == 1 }
        XCTAssertNil(value.readFailedFor)
        let reads = conversationReads(server)
        pauses.release()
        // Absence check: the dropped retry would read within this window.
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertEqual(conversationReads(server), reads)
    }

    func testAnotherChatsFailuresGateNothingHereAndItsOwnStartTheWaitsOver() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        let pauses = HeldPauses()
        value.readRetryPause = { try await pauses.pause($0) }
        server.addFamilyBot(); await value.refreshBootstrap()
        server.failConversation()
        await value.refreshConversation(); await value.refreshConversation()
        XCTAssertFalse(value.connected)
        try await until { pauses.waits == [.seconds(1), .seconds(2)] }
        value.conversationShown("bot", false); value.conversationShown("family", true)
        await value.select("family")
        XCTAssertEqual(value.readFailedFor, "family")
        try await until { pauses.waits.count == 3 }
        XCTAssertEqual(pauses.waits.last, .seconds(1), "Another chat's first failure waits a second, not the last chat's next step")
        server.failConversation(false); await value.refreshConversation()
        XCTAssertNil(value.readFailedFor); XCTAssertTrue(value.connected)
    }

    func testARetryThatWakesWhileAReadIsOnItsWayAsksForNoSecondRead() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        let pauses = HeldPauses()
        value.readRetryPause = { try await pauses.pause($0) }
        server.failConversation(); await value.refreshConversation()
        try await until { pauses.waiting == 1 }
        server.failConversation(false)
        let path = "/api/bots/bot/conversation"
        // Only the read on its way is held; a second one would go straight through and be counted.
        server.holdNext(path)
        let reads = conversationReads(server)
        let read = Task { await value.refreshConversation() }
        try await server.waitForHeld(path)
        pauses.release()
        try await until { pauses.waiting == 0 }
        // Absence check: a retry left set would send its own read within this window.
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertEqual(conversationReads(server), reads + 1, "The read on its way answers for the retry")
        server.release(path); await read.value
        XCTAssertNil(value.readFailedFor)
    }

    func testARuntimeLossAfterItWasReachedWaitsItsGracePeriodAndOneBeforeShowsAtOnce() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        var time = ContinuousClock.now
        value.now = { time }
        server.disconnect(); await value.refreshBootstrap()
        XCTAssertTrue(value.appOutage.shown, "The runtime was never connected in this session: that is the state, not a blip")
        server.disconnect(false); await value.refreshBootstrap()
        // Its notice stays out its second, then goes.
        time += .seconds(2); value.updateActivity()
        XCTAssertFalse(value.appOutage.shown)
        server.disconnect(); await value.refreshBootstrap()
        XCTAssertFalse(value.appOutage.shown); XCTAssertTrue(value.appOutage.pending)
        XCTAssertFalse(value.canSend, "Refused from the first moment all the same")
    }

    // MARK: The roster a stale bootstrap brings, as the web's rosterFrom carries it

    func testAStaleRosterKeepsEachAssistantsActivityForThirtySecondsFromTheFirstStaleOne() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        var time = ContinuousClock.now
        value.now = { time }
        let activity = { value.bootstrap?.bots.first { $0.id == "bot" }?.activity }
        await value.refreshBootstrap()
        server.staleRoster()
        await value.refreshBootstrap()
        XCTAssertEqual(activity(), .idle, "One stale roster dims nobody")
        time += .seconds(29); await value.refreshBootstrap()
        XCTAssertEqual(activity(), .idle)
        time += .seconds(1); await value.refreshBootstrap()
        XCTAssertEqual(activity(), .disconnected, "Thirty seconds after the first stale roster, the server's word stands")
        // A fresh roster ends the streak, and the next stale one starts its own.
        server.staleRoster(false); await value.refreshBootstrap()
        server.staleRoster(); time += .seconds(60); await value.refreshBootstrap()
        XCTAssertEqual(activity(), .idle)
    }

    /// Review finding 6: native kept the previous roster whole while the backend was down, so an assistant
    /// made private stayed listed. Round 3: who is listed is the server's word, but a cached roster's
    /// omission clears nothing; see `testACachedRosterThatLeavesOutTheOpenChatKeepsItAndClearsNothing`.
    func testANotConnectedRosterTakesTheServersMembershipAndCarriesOnlyTheRowsItKeeps() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        var time = ContinuousClock.now
        value.now = { time }
        server.addFamilyBot(); await value.refreshBootstrap()
        value.conversationCache["family"] = value.conversation
        value.recentChats = ["bot", "family"]
        // Family is made private by its owner, then the backend goes down: the server lists only Bot.
        server.listWhileDown(); server.disconnect()
        server.hideFamilyBot()
        await value.refreshBootstrap()
        XCTAssertEqual(value.bootstrap?.bots.map(\.id), ["bot"], "Who is listed is the server's word")
        XCTAssertNotNil(value.conversationCache["family"], "A cached roster's omission is no proof: the saved chat stays")
        XCTAssertEqual(value.recentChats, ["bot", "family"])
        XCTAssertEqual(value.bootstrap?.bots.first?.activity, .idle, "A row it keeps keeps what it was doing")
        time += .seconds(30); await value.refreshBootstrap()
        XCTAssertEqual(value.bootstrap?.bots.first?.activity, .disconnected, "Thirty seconds after the first stale roster, the server's word stands")
        // The backend answers without Family: that is the word, and Family's saved chat goes.
        server.disconnect(false); await value.refreshBootstrap()
        XCTAssertNil(value.conversationCache["family"])
        XCTAssertEqual(value.recentChats, ["bot"])
    }

    /// Review finding 2: the poll read a failed chat on every 1.5-second pass, dropping its retry, and
    /// kept reading while offline; coming back online read even while the app was away.
    func testWhileAChatsReadFailsOnlyItsRetryAndAWakeupReadIt() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        var time = ContinuousClock.now
        value.now = { time }
        let pauses = HeldPauses()
        value.readRetryPause = { try await pauses.pause($0) }
        _ = await value.pollOnce()
        server.failConversation()
        time += .seconds(1.5); _ = await value.pollOnce()
        try await until { pauses.waiting == 1 }
        let reads = conversationReads(server)
        for _ in 0..<3 { time += .seconds(1.5); _ = await value.pollOnce() }
        XCTAssertEqual(conversationReads(server), reads, "The poll leaves the failed chat to its retry")
        XCTAssertEqual(pauses.cancelled, 0, "and keeps the retry's wait")
        value.deviceOffline = true
        pauses.release()
        try await until { value.readRetry == nil }
        for _ in 0..<3 { time += .seconds(1.5); _ = await value.pollOnce() }
        XCTAssertEqual(conversationReads(server), reads, "Nothing reads while offline")
        value.suspended = true
        value.deviceOffline = false
        // Absence check: a read queued while away would reach the server within this window.
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertEqual(conversationReads(server), reads, "Coming back online while away reads nothing")
        await value.resume()
        try await until { conversationReads(server) == reads + 1 }
        // Absence check: the poll that resuming starts would read again within this window.
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertEqual(conversationReads(server), reads + 1, "Returning reads once")
    }

    /// Review finding 4: a changed bootstrap that answered just past the grace period, before the timer
    /// ran, showed the loss and then said it was over.
    func testABootstrapThatAnswersPastTheGracePeriodBeforeTheTimerRunsShowsAndSaysNothing() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        var time = ContinuousClock.now
        value.now = { time }
        // Timer: the outage timer never wakes, as when it runs late.
        value.outagePause = { _ in try await Task.sleep(for: .seconds(3_600)) }
        var said: [String] = []
        value.announce = { said.append($0) }
        await value.refreshBootstrap()
        server.failBootstrap(status: 503); await value.refreshBootstrap()
        XCTAssertTrue(value.appOutage.pending)
        time += .seconds(3.5)
        server.failBootstrap(status: 200); server.addFamilyBot()
        await value.refreshBootstrap()
        XCTAssertFalse(value.appUnavailable)
        XCTAssertFalse(value.appOutage.shown, "The app answered, so nothing shows")
        XCTAssertEqual(value.appOutage.recoveries, 0)
        XCTAssertEqual(said, [])
    }

    /// Review finding 4, the other half: the app answering that the backend is down is one loss going on.
    /// Applied apart, clearing the app's flag would end it and the backend loss would wait a new grace period.
    func testAnAppLossThatTurnsIntoARuntimeLossIsOneLoss() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        var time = ContinuousClock.now
        value.now = { time }
        // Timer: the outage timer never wakes, as when it runs late.
        value.outagePause = { _ in try await Task.sleep(for: .seconds(3_600)) }
        await value.refreshBootstrap()
        server.failBootstrap(status: 503); await value.refreshBootstrap()
        time += .seconds(3.5)
        server.failBootstrap(status: 200); server.disconnect()
        await value.refreshBootstrap()
        XCTAssertFalse(value.appUnavailable); XCTAssertFalse(value.householdConnected)
        XCTAssertTrue(value.appOutage.shown, "The household has been down for 3.5 seconds")
        XCTAssertEqual(value.appOutage.recoveries, 0, "Nothing came back")
    }

    /// Review finding 1: a Stop confirmed in a dialog posted without rechecking the connection.
    func testAStopIsNotSentAfterTheChatOrTheNetworkIsLost() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        let pauses = HeldPauses()
        value.readRetryPause = { try await pauses.pause($0) }
        let stops = { server.requestCount("/api/bots/bot/stop") }
        server.failConversation(); await value.refreshConversation()
        var sent = try await value.stopWork("bot")
        XCTAssertFalse(sent, "Not while the chat's read fails")
        server.failConversation(false); await value.refreshConversation()
        value.deviceOffline = true
        sent = try await value.stopWork("bot")
        XCTAssertFalse(sent, "Not while the device is offline")
        value.deviceOffline = false
        sent = try await value.stopWork("family")
        XCTAssertFalse(sent, "Only the chat on screen")
        sent = try await value.stopWork("bot")
        XCTAssertTrue(sent)
        XCTAssertEqual(stops(), 1)
    }

    /// Review finding 1: retrying an uncertain send did not recheck the connection.
    func testAnUncertainSendIsNotRetriedWhileTheChatOrTheNetworkIsDown() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        let pauses = HeldPauses()
        value.readRetryPause = { try await pauses.pause($0) }
        let sends = { server.requestCount("/api/bots/bot/messages") }
        value.pending = PendingSubmission(requestId: "request", botId: "bot", text: "Send this", attachments: [], reviewedInterruption: false)
        server.failConversation(); await value.refreshConversation()
        await value.send(reviewedUncertain: true)
        XCTAssertEqual(sends(), 0, "Not while the chat's read fails")
        server.failConversation(false); await value.refreshConversation()
        value.deviceOffline = true
        await value.send(reviewedUncertain: true)
        XCTAssertEqual(sends(), 0, "Not while the device is offline")
        value.deviceOffline = false
        await value.send(reviewedUncertain: true)
        XCTAssertEqual(sends(), 1, "Sent once both are back")
    }

    // MARK: Second native review round

    /// Round 2, finding 1: a healthy chat with a silent stream was read on every pass while the device was
    /// offline, a poll the app left during its bootstrap went on to read the chat, and a refresh queued just
    /// before a loss or a suspension still went out.
    func testAutomaticReadsWaitForTheNetworkTheForegroundAndTheSameSession() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        var time = ContinuousClock.now
        value.now = { time }
        _ = await value.pollOnce()
        let reads = conversationReads(server)
        time += .seconds(61); _ = await value.pollOnce()
        XCTAssertEqual(conversationReads(server), reads + 1, "A silent stream leaves the chat to the poll")
        value.deviceOffline = true
        time += .seconds(61); _ = await value.pollOnce()
        XCTAssertEqual(conversationReads(server), reads + 1, "Not while the device is offline")
        // Queued, then the loss or the suspension lands before the queued read sets out.
        let token = value.api?.token
        let queued: [(String, (AppStore) -> Void, (AppStore) -> Void)] = [
            ("offline", { $0.deviceOffline = true }, { $0.deviceOffline = false }),
            ("in the background", { $0.suspended = true }, { $0.suspended = false }),
            ("for another session", { $0.generation = UUID() }, { _ in }),
            ("after the sign-in ended", { $0.sessionExpired = true }, { $0.sessionExpired = false }),
            ("signed out", { $0.api?.token = nil }, { $0.api?.token = token }),
        ]
        value.deviceOffline = false
        for (name, enter, leave) in queued {
            value.requestConversationRefresh(); enter(value)
            // Absence check: a queued read that ignored the change would reach the server within this window.
            try await Task.sleep(for: .milliseconds(300))
            XCTAssertEqual(conversationReads(server), reads + 1, "No queued read \(name)")
            XCTAssertNil(value.readFailedFor, "A read that never went out is no failure")
            leave(value)
        }
        // The app goes away while the poll waits for its bootstrap.
        server.holdNext("/api/bootstrap")
        time += .seconds(61)
        let poll = Task { await value.pollOnce() }
        try await server.waitForHeld("/api/bootstrap")
        value.suspended = true
        server.release("/api/bootstrap"); _ = await poll.value
        XCTAssertEqual(conversationReads(server), reads + 1, "A poll the app left reads no chat")
        // A poll cancelled while it waits, as a restarted one is.
        value.suspended = false
        server.holdNext("/api/bootstrap")
        time += .seconds(61)
        let cancelled = Task { await value.pollOnce() }
        try await server.waitForHeld("/api/bootstrap")
        cancelled.cancel(); server.release("/api/bootstrap"); _ = await cancelled.value
        XCTAssertEqual(conversationReads(server), reads + 1, "A cancelled poll reads no chat")
    }

    /// Round 2, finding 2: pull to refresh drops the pending retry as it sets out. Cancelled, it left the
    /// chat failed with no retry, and the poll leaves a failed chat to its retry, so nothing read it again.
    func testACancelledReadThatDisplacedTheRetrySetsItAgain() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        let pauses = HeldPauses()
        value.readRetryPause = { try await pauses.pause($0) }
        server.failConversation(); await value.refreshConversation()
        try await until { pauses.waiting == 1 }
        let path = "/api/bots/bot/conversation"
        server.holdNext(path)
        let refresh = Task { await value.refreshConversation() }
        try await server.waitForHeld(path)
        try await until { pauses.cancelled == 1 && pauses.waiting == 0 }
        refresh.cancel(); await refresh.value
        XCTAssertEqual(value.readFailedFor, "bot", "Nothing was read, so the chat still waits for a read")
        try await until { pauses.waiting == 1 }
        XCTAssertEqual(pauses.waits, [.seconds(1), .seconds(1)], "The same step again: a cancelled read is no failure")
        // Cancelled while a newer read is on its way: that read decides, and its failure set the next wait.
        server.holdNext(path)
        let older = Task { await value.refreshConversation() }
        try await server.waitForHeld(path)
        await value.refreshConversation()
        try await until { pauses.waits.count == 3 && pauses.waiting == 1 }
        older.cancel(); await older.value
        // Absence check: a second retry would replace the newer read's within this window.
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertEqual(pauses.waits, [.seconds(1), .seconds(1), .seconds(2)], "Only the newer read's wait")
        server.failConversation(false)
        pauses.release()
        try await until { value.readFailedFor == nil }
        XCTAssertTrue(value.connected)
        // A healthy chat's cancelled read sets no retry.
        server.holdNext(path)
        let healthy = Task { await value.refreshConversation() }
        try await server.waitForHeld(path)
        healthy.cancel(); await healthy.value
        // Absence check: a retry would start its wait within this window.
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertEqual(pauses.waits.count, 3, "Nothing failed, so nothing waits")
    }

    /// Round 2, finding 3: a read already on its way put a removed assistant's evicted chat back. Round 3:
    /// only a connected roster removes one; a cached roster keeps the chat open, as the web does.
    func testAnOpenAssistantRemovedByAConnectedRosterLeavesAndAReadOnItsWayCannotBringItBack() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        server.addFamilyBot(); await value.refreshBootstrap()
        value.conversationShown("bot", false)
        await value.select("family")
        value.conversationShown("family", true)
        value.draft = Draft(text: "Feed the dogs", attachments: [], dirty: true)
        let path = "/api/bots/family/conversation"
        server.holdNext(path)
        let read = Task { await value.refreshConversation() }
        try await server.waitForHeld(path)
        server.hideFamilyBot()
        await value.refreshBootstrap()
        XCTAssertEqual(value.bootstrap?.bots.map(\.id), ["bot"])
        server.release(path); await read.value
        XCTAssertNil(value.selectedBotId, "The chat leaves, as its assistant did")
        XCTAssertEqual(value.leftBotId, "family")
        XCTAssertEqual(value.notice, "That assistant is no longer available to you.")
        XCTAssertNil(value.conversationCache["family"], "A read on its way cannot bring the chat back")
        let kept: Draft? = value.read(value.key(.draft, "family"))
        XCTAssertEqual(kept?.text, "Feed the dogs", "The typed draft is kept")
    }

    /// Round 2, finding 6: an approval confirmed after the chat's read failed, or with no network, still posted.
    /// Every write in a chat goes through `perform`, which now checks the open chat's connection as it posts.
    func testAChatWriteIsNotSentWhileTheChatOrTheNetworkIsDown() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        let pauses = HeldPauses()
        value.readRetryPause = { try await pauses.pause($0) }
        let path = "/bots/bot/stop"
        let posts = { server.requestCount("/api" + path) }
        server.failConversation(); await value.refreshConversation()
        do { try await value.perform(path, [String: String](), gate: .openChat); XCTFail("Refused while the chat's read fails") } catch {
            XCTAssertEqual(error.localizedDescription, AppStore.checkingConnection, "The reason Send gives during the grace period")
        }
        XCTAssertEqual(posts(), 0, "Not while the chat's read fails")
        server.failConversation(false); await value.refreshConversation()
        value.deviceOffline = true
        do { try await value.perform(path, [String: String](), gate: .openChat); XCTFail("Refused while offline") } catch {}
        XCTAssertEqual(posts(), 0, "Not while the device is offline")
        value.deviceOffline = false
        try await value.perform(path, [String: String](), gate: .openChat)
        XCTAssertEqual(posts(), 1, "Sent once both are back")
    }

    /// Round 3, finding 1: the server's cached roster can be stale either way. The backend listed Family fresh
    /// while a change overtook the read, so the cache kept only Bot; then the backend went down and bootstrap
    /// listed Bot alone. Native took that as Family leaving and closed its chat.
    func testACachedRosterThatLeavesOutTheOpenChatKeepsItAndClearsNothing() async throws {
        let server = NativeMockServer(), value = try store(server)
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        value.offlineLibraryRoot = root
        defer { try? FileManager.default.removeItem(at: root); clean(server, value) }
        let widgets = root.appendingPathComponent("widgets.json")
        value.widgetSnapshotURL = widgets
        server.addFamilyBot(); await value.refreshBootstrap()
        value.conversationShown("bot", false)
        await value.select("family")
        value.conversationShown("family", true)
        value.recentChats = ["bot", "family"]
        let clip = try XCTUnwrap(value.voiceRecordingURL(botId: "family"))
        try FileManager.default.createDirectory(at: clip.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data("family recording".utf8).write(to: clip)
        value.draft = Draft(text: "Feed the dogs", attachments: [], dirty: true)
        // The backend goes down, and the server's cache never had Family.
        server.listWhileDown(); server.disconnect(); server.hideFamilyBot()
        await value.refreshBootstrap()
        XCTAssertEqual(value.bootstrap?.bots.map(\.id), ["bot"], "Who is listed follows the server, as on the web")
        XCTAssertEqual(value.selectedBotId, "family", "The chat stays open behind the notice")
        XCTAssertEqual(value.bot?.name, "Family", "on Family's last row, so the pushed chat is not blank")
        XCTAssertNil(value.leftBotId); XCTAssertNil(value.notice)
        XCTAssertEqual(value.draft.text, "Feed the dogs")
        XCTAssertNotNil(value.conversationCache["family"])
        XCTAssertEqual(value.recentChats, ["bot", "family"])
        XCTAssertTrue(FileManager.default.fileExists(atPath: clip.path))
        XCTAssertEqual(WidgetSnapshotStore.read(from: widgets)?.assistants.map(\.id), ["bot", "family"], "The widgets keep Family")
        // The backend answers with Family: nothing was lost.
        server.disconnect(false); server.hideFamilyBot(false)
        await value.refreshBootstrap()
        XCTAssertEqual(value.bootstrap?.bots.map(\.id), ["bot", "family"])
        XCTAssertEqual(value.selectedBotId, "family")
        // Left out of a cached roster again, then of a connected one: now it left, though the roster
        // before the connected one already did not list it.
        server.disconnect(); server.hideFamilyBot()
        await value.refreshBootstrap()
        XCTAssertEqual(value.selectedBotId, "family")
        server.disconnect(false)
        await value.refreshBootstrap()
        XCTAssertNil(value.selectedBotId, "A connected roster's word closes the chat")
        XCTAssertEqual(value.leftBotId, "family")
        XCTAssertNil(value.conversationCache["family"])
        XCTAssertEqual(value.recentChats, ["bot"])
        XCTAssertFalse(FileManager.default.fileExists(atPath: clip.path), "Its recording goes too")
        let kept: Draft? = value.read(value.key(.draft, "family"))
        XCTAssertEqual(kept?.text, "Feed the dogs", "Leaving saves the typed draft")
        XCTAssertEqual(WidgetSnapshotStore.read(from: widgets)?.assistants.map(\.id), ["bot"])
    }

    /// Round 3, finding 1: a connected bootstrap whose rows say the roster came from the server's cache, as
    /// after a failed roster read, is a cached roster too.
    func testAStaleConnectedRosterThatLeavesOutTheOpenChatKeepsIt() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        let widgets = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".json")
        value.widgetSnapshotURL = widgets
        defer { try? FileManager.default.removeItem(at: widgets) }
        server.addFamilyBot(); await value.refreshBootstrap()
        value.conversationShown("bot", false)
        await value.select("family")
        value.conversationShown("family", true)
        server.staleRoster(); server.hideFamilyBot()
        await value.refreshBootstrap()
        XCTAssertEqual(value.bootstrap?.bots.map(\.id), ["bot"])
        XCTAssertEqual(value.selectedBotId, "family")
        XCTAssertEqual(value.bot?.id, "family")
        XCTAssertEqual(WidgetSnapshotStore.read(from: widgets)?.assistants.map(\.id), ["bot", "family"], "A stale roster rewrites no widget")
    }

    /// Round 3, finding 2: on a shared iPad, member two's removal cleared member one's delivered alert for the
    /// same assistant, because the match read only the assistant in the link. A cached roster clears none.
    func testARemovalClearsOnlyThisAccountsDeliveredNotificationsAndACachedRosterNone() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        let one = NotificationActions.accountMarker("one"), two = NotificationActions.accountMarker("two")
        let delivered: [[AnyHashable: Any]] = [
            ["id": "one-family", "url": "/?bot=family", "account": one],
            ["id": "two-family", "url": "/?bot=family", "account": two],
            ["id": "one-bot", "url": "/?bot=bot", "account": one],
            ["id": "unnamed-family", "url": "/?bot=family"],
        ]
        var cleared: [[String]] = []
        // Each removal runs the real matcher over what this device shows.
        value.removeDeliveredChats = { bots, account in
            cleared.append(delivered.filter { NotificationController.isChat($0, of: bots, account: account) }.compactMap { $0["id"] as? String })
        }
        server.addFamilyBot(); await value.refreshBootstrap()
        server.listWhileDown(); server.disconnect(); server.hideFamilyBot()
        await value.refreshBootstrap()
        XCTAssertEqual(cleared, [], "A cached roster's omission clears nothing")
        server.disconnect(false)
        await value.refreshBootstrap()
        XCTAssertEqual(cleared, [["one-family"]], "Only this account's alert for the assistant that left")
        await value.refreshBootstrap()
        XCTAssertEqual(cleared, [["one-family"]], "Once")
        // Left out of a cached roster, then another account signs in: what this one's roster left out is not theirs.
        server.addFamilyBot(); server.hideFamilyBot(false); await value.refreshBootstrap()
        server.disconnect(); server.hideFamilyBot(); await value.refreshBootstrap()
        server.disconnect(false); server.user = "two"
        await value.refreshBootstrap(); await value.refreshBootstrap()
        XCTAssertEqual(value.bootstrap?.user.id, "two")
        XCTAssertEqual(cleared, [["one-family"]], "Another account's first rosters clear nothing")
    }

    /// Round 3, finding 4: with the open chat's read failing while another assistant's profile save was on its
    /// way, the next step, its tools, was refused. An assistant's settings need the household, not the open chat.
    func testAnAssistantsSettingsWaitForTheHouseholdNotTheOpenChat() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        let pauses = HeldPauses()
        value.readRetryPause = { try await pauses.pause($0) }
        let skills = { server.requestCount("/api/bots/family/skills") }
        server.addFamilyBot(); await value.refreshBootstrap()
        let api = try XCTUnwrap(value.api)
        // Family's profile save is on its way when Bot's read fails.
        server.holdNext("/api/bots/family")
        let profile = Task { let _: EmptyResponse = try await api.write("/bots/family", ["name": "Family"], method: "PATCH") }
        try await server.waitForHeld("/api/bots/family")
        server.failConversation(); await value.refreshConversation()
        XCTAssertFalse(value.connected)
        server.release("/api/bots/family"); try await profile.value
        try await value.perform("/bots/family/skills", ["ids": ["web"]], method: "PUT", gate: .household)
        XCTAssertEqual(skills(), 1, "The skills step reaches the server")
        do { try await value.perform("/bots/bot/stop", [String: String](), gate: .openChat); XCTFail("A write in the failed chat is refused") } catch {
            XCTAssertEqual(error.localizedDescription, AppStore.checkingConnection)
        }
        value.deviceOffline = true
        do { try await value.perform("/bots/family/skills", ["ids": ["web"]], method: "PUT", gate: .household); XCTFail("Refused offline") } catch {
            XCTAssertTrue(error is ConnectionRefused, "Refused for the connection, not by the server: \(error)")
        }
        XCTAssertEqual(skills(), 1)
    }

    /// Round 3, finding 5: a stream notice's refresh still running from the account before a switch took the new
    /// account's retry, then dropped it as the old session's; the new chat was never read again.
    func testARetryTheNewSessionAsksForWhileTheOldSessionsRefreshRunsStillReads() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        let pauses = HeldPauses()
        value.readRetryPause = { try await pauses.pause($0) }
        let path = "/api/bots/bot/conversation"
        server.holdNext(path)
        value.requestConversationRefresh()
        try await server.waitForHeld(path)
        // Another account signs in on this device, and its first chat read fails.
        server.user = "two"; server.failConversation()
        await value.refreshBootstrap()
        XCTAssertEqual(value.bootstrap?.user.id, "two"); XCTAssertEqual(value.readFailedFor, "bot")
        try await until { pauses.waiting == 1 }
        server.failConversation(false)
        let reads = conversationReads(server)
        pauses.release()
        try await until { pauses.waiting == 0 }
        server.release(path)
        try await until { value.readFailedFor == nil }
        XCTAssertEqual(conversationReads(server), reads + 1, "The new session's retry is read")
    }

    /// Round 3, finding 6: an automatic read was checked once, before the work that sends it. A bootstrap that
    /// answered after the network dropped opened a chat and read it, and a refresh whose first answer was
    /// unchanged sent its second request after the network dropped.
    func testReadsInsideAnAutomaticRefreshAreCheckedAsEachSetsOut() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        await value.select(nil)
        XCTAssertNil(value.selectedBotId)
        // Reads only: leaving the chat saves its draft, which is a write.
        let reads = { server.requests.filter { $0.httpMethod == "GET" && ["/api/bots/bot/conversation", "/api/bots/bot/draft"].contains($0.url?.path ?? "") }.count }
        let before = reads()
        server.holdNext("/api/bootstrap")
        let bootstrap = Task { await value.refreshBootstrap() }
        try await server.waitForHeld("/api/bootstrap")
        value.deviceOffline = true
        server.release("/api/bootstrap"); await bootstrap.value
        XCTAssertNil(value.selectedBotId, "No chat nobody tapped opens offline")
        XCTAssertEqual(reads(), before, "and nothing of it is read")
        value.deviceOffline = false
        await value.refreshBootstrap()
        XCTAssertEqual(value.selectedBotId, "bot", "The next bootstrap that answers chooses")
        // An unchanged answer that needs the draft's copy reads again; not once the network is gone.
        server.serveETags()
        value.draft = Draft(text: "", attachments: [], dirty: false); value.draftReady = true
        await value.refreshConversation()
        let path = "/api/bots/bot/conversation"
        let count = conversationReads(server)
        server.holdNext(path)
        value.requestConversationRefresh()
        try await server.waitForHeld(path)
        value.draftReady = false
        value.deviceOffline = true
        server.release(path)
        try await until { !value.conversationRefreshing }
        XCTAssertEqual(server.notModified, 1)
        XCTAssertEqual(conversationReads(server), count + 1, "The second request stays home offline")
    }

    /// Round 3, finding 7: a history page read after a pull to refresh displaced the retry counted as a newer
    /// read, so when the pull was cancelled and the page failed, nothing waited to read the failed chat.
    func testAHistoryPageDoesNotKeepACancelledRefreshFromSettingItsRetryAgain() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        let pauses = HeldPauses()
        value.readRetryPause = { try await pauses.pause($0) }
        server.serveHistory((1...30).map { "message-\($0)" })
        await value.refreshConversation()
        XCTAssertGreaterThan(value.conversation?.earlier ?? 0, 0)
        server.failConversation(); await value.refreshConversation()
        try await until { pauses.waiting == 1 }
        let path = "/api/bots/bot/conversation"
        server.holdNext(path)
        let pull = Task { await value.refreshConversation() }
        try await server.waitForHeld(path)
        try await until { pauses.cancelled == 1 && pauses.waiting == 0 }
        await value.loadEarlier()
        XCTAssertTrue(server.conversationQueries.last?.hasPrefix("before=") == true, "A page set out, and failed with the chat")
        pull.cancel(); await pull.value
        try await until { pauses.waiting == 1 }
        XCTAssertEqual(pauses.waits, [.seconds(1), .seconds(1)], "The pull's retry is set again")
    }

    /// Round 3, finding 8: VoiceOver heard the banner only when its message changed, so an error already
    /// showing as the chat appeared was never said.
    func testAnErrorAlreadyOnTheBannerIsHeardOnceAsTheChatAppears() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        var said: [String] = []
        value.announce = { said.append($0) }
        value.error = "The photo could not be attached."
        XCTAssertEqual(value.chatErrorBanner, "The photo could not be attached.")
        let bot = try XCTUnwrap(value.bot)
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        window.rootViewController = UIHostingController(rootView: NavigationStack { ConversationView(bot: bot, edit: {}) }.appStore(value))
        window.isHidden = false
        defer { window.isHidden = true }
        try await until { said.contains("The photo could not be attached.") }
        value.error = "The file is too large."
        try await until { said.contains("The file is too large.") }
        XCTAssertEqual(said.filter { $0 == "The photo could not be attached." }.count, 1, "Heard once")
    }

    /// Round 3, finding 9: dropping the household check from a group room's Send or its settings Save left every
    /// test green. These are the actions the views run.
    func testAGroupSendAndARoomsSettingsSaveCheckTheHouseholdBeforeTheyStart() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        let key = "group.send.test-\(UUID().uuidString)"
        defer { UserDefaults.standard.removeObject(forKey: key) }
        var error: String?
        let binding = Binding(get: { error }, set: { error = $0 })
        var saved: GroupSend?
        let input = GroupSend(requestId: "request", threadId: "thread", text: "Who has the truck?")
        let context = GroupContextSave(requestId: "context", purpose: "Chores", notes: "", leadMemberId: nil)
        let sends = { server.requestCount("/api/groups/room/messages") }, saves = { server.requestCount("/api/groups/room/context") }
        value.deviceOffline = true
        let refused = await value.sendGroupMessage(input, room: "/groups/room", savedAs: key, busy: nil, error: binding) { saved = $0 }
        XCTAssertNil(refused)
        XCTAssertNil(saved); XCTAssertNil(UserDefaults.standard.data(forKey: key), "Nothing is saved as pending")
        XCTAssertEqual(sends(), 0)
        XCTAssertEqual(error, AppStore.waitingForConnection)
        error = nil
        let unsaved = await value.saveGroupContext(context, roomId: "room", busy: nil, error: binding)
        XCTAssertNil(unsaved)
        XCTAssertEqual(saves(), 0)
        XCTAssertEqual(error, AppStore.waitingForConnection)
        // One chat's failed read is not the household's.
        value.deviceOffline = false
        value.readFailedFor = "bot"
        _ = await value.sendGroupMessage(input, room: "/groups/room", savedAs: key, busy: nil, error: binding) { saved = $0 }
        _ = await value.saveGroupContext(context, roomId: "room", busy: nil, error: binding)
        XCTAssertEqual(saved?.requestId, "request")
        XCTAssertEqual(sends(), 1); XCTAssertEqual(saves(), 1)
    }
    /// Round 4, finding 1: a cached roster that left out the open chat kept it in memory, but the next saved
    /// library dropped it, since only listed assistants were saved; leaving the app forces that write, and an
    /// offline relaunch found the chat, and its unsettled send, gone.
    func testACachedRosterThatLeavesOutTheOpenChatKeepsItsSavedChatAndSendThroughARelaunch() async throws {
        let server = NativeMockServer()
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let expiryKey = DeviceDefaults.expiry(server.origin)
        UserDefaults.standard.set(ISO8601DateFormatter().string(from: Date(timeIntervalSinceNow: 3600)), forKey: expiryKey)
        defer { try? FileManager.default.removeItem(at: root); UserDefaults.standard.removeObject(forKey: expiryKey); clean(server) }
        let value = try store(server); value.offlineLibraryRoot = root
        server.addFamilyBot(); await value.refreshBootstrap()
        value.conversationShown("bot", false)
        await value.select("family")
        value.conversationShown("family", true)
        value.draft = Draft(text: "Feed the dogs", attachments: [], dirty: true)
        server.sendStatus = 503; await value.send()
        XCTAssertNotNil(value.pendings["family"], "An uncertain send waits to settle")
        // The roster read fails with the backend connected, and the server's cache never had Family.
        server.staleRoster(); server.hideFamilyBot()
        await value.refreshBootstrap()
        XCTAssertEqual(value.selectedBotId, "family")
        value.suspend()
        let url = OfflineLibrary.url(origin: server.origin.absoluteString, token: "synthetic-native-session", root: root)
        try await until { FileManager.default.fileExists(atPath: url.path) }
        let saved = try XCTUnwrap(OfflineLibrary.read(url))
        XCTAssertNotNil(saved.conversations["family"], "Leaving the app saves the chat a cached roster left out")
        XCTAssertEqual(saved.selected, "family")
        // Relaunch while the server cannot be reached.
        server.setOffline(true)
        let launched = launchedStore(server, token: "synthetic-native-session"); launched.offlineLibraryRoot = root
        defer { launched.suspend() }
        await launched.restore()
        XCTAssertEqual(launched.selectedBotId, "family", "The saved chat opens again")
        XCTAssertEqual(launched.bot?.name, "Family", "on its last row")
        XCTAssertEqual(launched.bot?.activity, .disconnected, "which, like every saved row, claims no live activity")
        XCTAssertNotNil(launched.conversation)
        XCTAssertNotNil(launched.pendings["family"], "and its unsettled send is back")
        XCTAssertEqual(launched.bootstrap?.bots.map(\.id), ["bot"], "Home lists what the server last listed")
        // A connected roster that leaves Family out is the word: now it left.
        server.setOffline(false); server.staleRoster(false)
        await launched.refreshBootstrap()
        XCTAssertNil(launched.selectedBotId)
        XCTAssertEqual(launched.leftBotId, "family")
        XCTAssertNil(launched.conversationCache["family"])
    }

    /// Round 4, finding 3: the composer ends a recording, and deletes its audio, when the recording's place
    /// changes. A cached roster that left out the open chat took that place away while the chat stayed on screen.
    func testARecordingKeepsItsPlaceUntilAConnectedRosterSaysItsAssistantLeft() async throws {
        let server = NativeMockServer(), value = try store(server)
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        value.offlineLibraryRoot = root
        defer { try? FileManager.default.removeItem(at: root); clean(server, value) }
        server.addFamilyBot(); await value.refreshBootstrap()
        await value.select("family")
        let clip = try XCTUnwrap(value.voiceRecordingURL(botId: "family"))
        server.staleRoster(); server.hideFamilyBot()
        await value.refreshBootstrap()
        XCTAssertEqual(value.selectedBotId, "family")
        XCTAssertEqual(value.voiceRecordingURL(botId: "family"), clip, "The recording goes on")
        server.staleRoster(false)
        await value.refreshBootstrap()
        XCTAssertNil(value.voiceRecordingURL(botId: "family"), "A connected roster's word ends it")
    }

    /// Round 4, the same omission elsewhere: a notification's reply waiting for an assistant a cached roster left
    /// out was dropped, and so was the mark that its chat was read here.
    func testHeldTextAndReadMarksWaitForAConnectedRosterToSayTheirAssistantLeft() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        server.addFamilyBot(); await value.refreshBootstrap()
        let index = try XCTUnwrap(value.bootstrap?.bots.firstIndex { $0.id == "family" })
        value.bootstrap?.bots[index].unread = true
        value.bootstrap?.bots[index].lastMessage = LastMessage(text: "Dinner is at six", at: "2026-11-20T18:00:00Z")
        value.noteRead(["family"])
        let user = try XCTUnwrap(value.bootstrap?.user.id)
        server.staleRoster(); server.hideFamilyBot()
        await value.refreshBootstrap()
        let row = try XCTUnwrap(value.unconfirmedDepartures["family"])
        XCTAssertTrue(value.addNotificationReply("On my way", botId: "family", account: NotificationActions.accountMarker(user)))
        await value.deliverAdditions()
        XCTAssertEqual(value.additions.map(\.text), ["On my way"], "The reply waits for Family's chat")
        value.noteRead([])
        XCTAssertFalse(value.unread(row), "Family's chat is still read here")
        server.staleRoster(false)
        await value.refreshBootstrap()
        await value.deliverAdditions()
        XCTAssertTrue(value.additions.isEmpty, "Once Family left, its reply goes")
    }

    /// Round 4, finding 4: bootstrap opening a chat nobody tapped checked the network before its draft read, but
    /// its conversation read, which waits for a draft with unsaved edits, went out after the network dropped.
    func testABootstrapsAutomaticChatSendsNoReadAfterTheNetworkDropsDuringItsDraftWait() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        // Leaving with nothing typed sends no draft save, so the only draft request is the read below. The chat
        // bootstrap reopens then holds an unsaved edit, so its conversation read waits for the draft.
        value.draft = Draft(text: "", attachments: [], dirty: false)
        await value.select(nil)
        value.save(Draft(text: "Send this", attachments: [], dirty: true), value.key(.draft, "bot"))
        let before = conversationReads(server)
        let draft = "/api/bots/bot/draft"
        server.holdNext(draft)
        let bootstrap = Task { await value.refreshBootstrap() }
        try await server.waitForHeld(draft)
        XCTAssertEqual(value.selectedBotId, "bot")
        value.deviceOffline = true
        server.release(draft); await bootstrap.value
        XCTAssertEqual(conversationReads(server), before, "No conversation read goes out offline")
        XCTAssertEqual(value.selectedBotId, "bot", "The chat stays open for the next read")
    }
}
