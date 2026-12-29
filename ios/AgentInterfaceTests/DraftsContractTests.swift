import AVFoundation
import XCTest
import Foundation
import CryptoKit
@testable import AgentInterface

@MainActor final class DraftsContractTests: NativeContractTestCase {
    func testDiscardingAnUnconfirmedSendReturnsItsTextToThatAssistantsDraft() async throws {
        // The draft still holds the text, or the person kept editing, or emptied it.
        for edit in [nil, "Send this and more", ""] as [String?] {
            let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
            server.sendStatus = 503; await value.send()
            XCTAssertNotNil(value.pending)
            if let edit { value.draft.text = edit }
            let path = "/api/bots/bot/draft"
            server.hold(path); defer { server.release(path) }
            value.discardUnconfirmedSubmission()
            XCTAssertNil(value.pending); XCTAssertNil(value.receipt); XCTAssertTrue(value.canSend)
            XCTAssertNil(UserDefaults.standard.data(forKey: value.key(.pending, "bot")!))
            XCTAssertEqual(value.draft.text, edit == "Send this and more" ? "Send this and more" : "Send this")
            try await server.waitForHeld(path)
            let saved = server.requests.last { $0.httpMethod == "PUT" && $0.url?.path == path }
            XCTAssertEqual(saved.flatMap(FakeExchange.body).flatMap { try? JSONDecoder().decode(Draft.self, from: $0) }?.text, value.draft.text)
        }
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        value.draft.text = "Typed after"
        value.pending = PendingSubmission(requestId: "lost", botId: "bot", text: "Lost message", attachments: [FileRef(id: "a", name: "a.txt", mime: "text/plain")], reviewedInterruption: false)
        value.discardUnconfirmedSubmission()
        XCTAssertEqual(value.draft.text, "Lost message\n\nTyped after"); XCTAssertEqual(value.draft.attachments.map(\.id), ["a"])
    }

    func testDiscardingAnotherAssistantsUnconfirmedSendWorksOfflineAndLandsInItsDraft() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        server.versionDrafts("other")
        value.pending = PendingSubmission(requestId: "lost", botId: "other", text: "Lost message", attachments: [], reviewedInterruption: false)
        server.setOffline(true)
        value.discardUnconfirmedSubmission(botId: "other")
        XCTAssertNil(value.pendings["other"]); XCTAssertEqual(value.draft.text, "Send this", "The open assistant's draft is untouched")
        let saved = UserDefaults.standard.data(forKey: value.key(.draft, "other")!).flatMap { try? JSONDecoder().decode(Draft.self, from: $0) }
        XCTAssertEqual(saved?.text, "Lost message"); XCTAssertEqual(saved?.dirty, true)
        server.setOffline(false)
        await value.select("other")
        XCTAssertEqual(value.draft.text, "Lost message")
    }

    func testDiscardWhileTheAssistantsDraftIsStillLoadingSurvivesTheLateRead() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        UserDefaults.standard.removeObject(forKey: value.key(.draft, "bot")!)
        value.draft = Draft(); value.draftReady = false
        value.pending = PendingSubmission(requestId: "lost", botId: "bot", text: "Lost message", attachments: [FileRef(id: "a", name: "a.txt", mime: "text/plain")], reviewedInterruption: false)
        let path = "/api/bots/bot/draft"; server.hold(path)
        let reopen = Task { await value.select("bot") }
        try await server.waitForHeld(path)
        value.discardUnconfirmedSubmission()
        XCTAssertNil(value.pending)
        let stored = UserDefaults.standard.data(forKey: value.key(.draft, "bot")!).flatMap { try? JSONDecoder().decode(Draft.self, from: $0) }
        XCTAssertEqual(stored?.text, "Lost message", "The recovered text is saved before the read returns")
        server.release(path); await reopen.value
        XCTAssertEqual(value.draft.text, "Lost message"); XCTAssertEqual(value.draft.attachments.map(\.id), ["a"])
        XCTAssertTrue(value.draftReady); XCTAssertTrue(value.canSend)
        try await until { value.draft.dirty == false }
        let sync = server.requests.last { $0.httpMethod == "PUT" && $0.url?.path == path }
        XCTAssertEqual(sync.flatMap(FakeExchange.body).flatMap { try? JSONDecoder().decode(Draft.self, from: $0) }?.text, "Lost message", "The recovered draft is synced to the server")
        XCTAssertEqual(value.draft.dirty, false, "A successful sync clears dirty so newer web drafts can load again")
        let synced = UserDefaults.standard.data(forKey: value.key(.draft, "bot")!).flatMap { try? JSONDecoder().decode(Draft.self, from: $0) }
        XCTAssertEqual(synced?.dirty, false)
        XCTAssertNil(UserDefaults.standard.data(forKey: value.key(.recovered, "bot")!), "The recovery mark clears once the server has the draft")
    }

    func testNewOfflineDraftIsLocallyEditableAndConflictsBeforeFirstSync() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        value.draft = Draft()
        value.draftReady = false
        server.versionDrafts("bot", text: "Desktop text", revision: 3)
        server.setOffline(true)
        await value.select("bot")
        XCTAssertTrue(value.draftReady)
        value.editComposer { $0.text = "Phone text" }
        value.persistDraft()
        value.flushDraft()
        XCTAssertFalse(value.canSend)
        let saved: Draft? = value.read(value.key(.draft, "bot"))
        XCTAssertEqual(saved?.text, "Phone text")
        XCTAssertEqual(saved?.awaitingRemote, true)
        server.setOffline(false)
        await value.select("bot")
        XCTAssertEqual(value.draft.text, "Phone text")
        XCTAssertEqual(value.draft.otherDraft?.text, "Desktop text")
        XCTAssertFalse(value.canSend)
        XCTAssertTrue(server.draftSaves().isEmpty)
        value.chooseDraft(value.draft, useOther: false, botId: "bot", scope: value.scope)
        try await until { !server.draftSaves().isEmpty }
        XCTAssertEqual(server.draftSaves(), [.init(text: "Phone text", baseRevision: 3)])
    }

    func testALeftoverDirtyDraftSavesOnItsBaseOnceLoaded() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        server.versionDrafts(text: "Server copy", revision: 1)
        let leftover = Draft(text: "Old unsent text", attachments: [], dirty: true, baseRevision: 1)
        UserDefaults.standard.set(try JSONEncoder().encode(leftover), forKey: value.key(.draft, "bot")!)
        value.draftReady = false
        await value.select("bot")
        XCTAssertEqual(value.draft.text, "Old unsent text"); XCTAssertTrue(value.draftReady)
        try await until { !server.draftSaves().isEmpty }
        XCTAssertEqual(server.draftSaves(), [.init(text: "Old unsent text", baseRevision: 1)], "Saved on its base, so a changed server copy refuses it")
    }

    func testOpeningAChatAsksForItsDraftAndConversationTogetherAndAppliesTheDraftFirst() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        server.versionDrafts("other", text: "Server draft", revision: 1)
        server.serveHistory(["m01", "reply-1"])
        let draftPath = "/api/bots/other/draft", conversationPath = "/api/bots/other/conversation"
        server.hold(draftPath); server.delayResponse(conversationPath)
        let opening = Task { await value.select("other") }
        // Both are in flight at once: the conversation did not wait for the draft to come back.
        try await server.waitForHeld(draftPath)
        try await server.waitForDelayed(conversationPath)
        server.releaseResponse(conversationPath)
        // The conversation has arrived. It stays unapplied while the draft is still out.
        try await Task.sleep(for: .milliseconds(150)) // Absence check: nothing may apply in this window.
        XCTAssertNil(value.conversation, "The conversation waits for the draft to settle")
        XCTAssertFalse(value.draftReady)
        server.release(draftPath); await opening.value
        XCTAssertEqual(value.draft.text, "Server draft")
        XCTAssertEqual(value.conversation?.messages.map(\.id), ["m01", "reply-1"])
        XCTAssertTrue(value.draftReady)
        XCTAssertEqual(server.requestCount(conversationPath), 1, "Nothing was asked twice")
    }

    func testAMissingAssistantFoundByItsDraftLeavesWithoutApplyingTheConversation() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        server.hideBot()
        await value.select("bot")
        XCTAssertNil(value.selectedBotId)
        XCTAssertNil(value.conversation)
        XCTAssertEqual(value.notice, "That assistant is no longer available to you.")
    }

    // MARK: Chats read ahead

    /// The family chat was opened once, then the store went back to a followed "bot" chat.
    private func storeWithOpenedFamily(_ server: NativeMockServer) async throws -> AppStore {
        server.addFamilyBot()
        server.serveHistory(["m01", "reply-1"])
        let value = try store(server)
        await value.select("family")
        await value.select("bot"); value.conversationShown("bot", true)
        value.draft = Draft(text: "Send this", attachments: [], dirty: true); value.draftReady = true
        return value
    }
    private func opened(_ value: AppStore, _ id: String, _ server: NativeMockServer) async throws -> Conversation? {
        let path = "/api/bots/\(id)/conversation"
        server.hold(path)
        let opening = Task { await value.select(id) }
        try await server.waitForHeld(path)
        let shown = value.conversation
        server.release(path); await opening.value
        return shown
    }

    func testAChatReadAheadOpensWithItsLatestMessagesAndTouchesNothingElse() async throws {
        let server = NativeMockServer(); let value = try await storeWithOpenedFamily(server); defer { clean(server, value) }
        server.appendHistory("m02")
        // The family chat was read a moment ago, so time moves past its freshness window.
        var time = ContinuousClock.now
        value.now = { time }; time += .seconds(AppStore.prefetchFreshness + 1)
        let before = server.requestCount("/api/bots/family/conversation"), drafts = server.requestCount("/api/bots/family/draft")
        let followed = value.conversation
        value.prefetchLikelyChats()
        try await until { server.requestCount("/api/bots/family/conversation") == before + 1 && !value.isPrefetching }
        XCTAssertEqual(server.conversationQueries.last, "turns=20&compactTools=1&livePreviews=1", "The same page opening reads")
        XCTAssertEqual(server.requestCount("/api/bots/family/draft"), drafts, "No draft is read or applied")
        XCTAssertEqual(value.selectedBotId, "bot"); XCTAssertEqual(value.conversation, followed)
        XCTAssertEqual(value.draft.text, "Send this"); XCTAssertNil(value.replyAnnouncement)
        let shown = try await opened(value, "family", server)
        XCTAssertEqual(shown?.messages.map(\.id), ["m01", "reply-1", "m02"], "Cached copy is the read-ahead one before the open's own read returns")
    }

    func testReadingAheadSkipsTheChatOnScreenFreshChatsAndABackgroundedApp() async throws {
        let server = NativeMockServer(); let value = try await storeWithOpenedFamily(server); defer { clean(server, value) }
        var time = ContinuousClock.now
        value.now = { time }; time += .seconds(AppStore.prefetchFreshness + 1)
        let reads = { server.requestCount("/api/bots/family/conversation") }
        let start = reads(), followedReads = server.requestCount("/api/bots/bot/conversation")
        value.prefetchLikelyChats()
        try await until { reads() == start + 1 && !value.isPrefetching }
        value.prefetchLikelyChats(); value.prefetchLikelyChats()
        try await until { !value.isPrefetching }
        XCTAssertEqual(reads(), start + 1, "A chat read a moment ago is not read again")
        XCTAssertEqual(server.requestCount("/api/bots/bot/conversation"), followedReads, "The chat on screen is left to its own polls")
        time += .seconds(AppStore.prefetchFreshness + 1)
        value.suspend()
        value.prefetchLikelyChats()
        try await Task.sleep(for: .milliseconds(150)) // Absence check: nothing may start in this window.
        XCTAssertEqual(reads(), start + 1, "A backgrounded app reads nothing ahead")
        XCTAssertFalse(value.isPrefetching)
    }

    func testAReadAheadThatLandsAfterTheChatOpenedDoesNotRollItBack() async throws {
        let server = NativeMockServer(); let value = try await storeWithOpenedFamily(server); defer { clean(server, value) }
        let path = "/api/bots/family/conversation"
        var time = ContinuousClock.now
        value.now = { time }; time += .seconds(AppStore.prefetchFreshness + 1)
        server.delayResponse(path)
        value.prefetchLikelyChats()
        try await server.waitForDelayed(path)
        // The chat opens and reads a newer page while the read-ahead is still out.
        server.appendHistory("m02")
        await value.select("family")
        XCTAssertEqual(value.conversation?.messages.last?.id, "m02")
        server.releaseResponse(path)
        try await until { !value.isPrefetching }
        await value.select("bot")
        let shown = try await opened(value, "family", server)
        XCTAssertEqual(shown?.messages.last?.id, "m02", "The older read-ahead page did not replace the newer copy")
    }

    func testARevertSavesAgainAfterAnOlderSaveLands() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        server.versionDrafts(text: "A", revision: 1)
        value.draft = Draft(text: "A", attachments: [], dirty: false, baseRevision: 1, baseHash: Draft.contentHash("A", []))
        let path = "/api/bots/bot/draft"; server.hold(path)
        value.updateDraft(Draft(text: "AB", attachments: []))
        try await server.waitForHeld(path)
        value.updateDraft(Draft(text: "A", attachments: []))
        // Timer: the revert's typing pause passes while the older save is still held.
        try await Task.sleep(for: value.draftSaveDelay + .milliseconds(200))
        server.release(path)
        try await until { server.draftRecord()?["text"] as? String == "A" && value.draft.dirty == false }
        await value.refreshConversation()
        XCTAssertEqual(server.draftRecord()?["text"] as? String, "A", "Another device sees the revert")
        XCTAssertEqual(value.draft.dirty, false)
    }

    func testAStaleDraftFromAnEarlierSessionIsDroppedOnceAnotherDeviceSentIt() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        server.versionDrafts(text: "Old unsent text", revision: 1)
        server.otherDevice(sends: "Old unsent text")
        // Marked unsaved, but unchanged since the revision it was loaded on.
        let stale = Draft(text: "Old unsent text", attachments: [], dirty: true, baseRevision: 1, baseHash: Draft.contentHash("Old unsent text", []))
        UserDefaults.standard.set(try JSONEncoder().encode(stale), forKey: value.key(.draft, "bot")!)
        value.draftReady = false
        await value.select("bot")
        XCTAssertEqual(value.draft, Draft(text: "", attachments: [], dirty: false, baseRevision: 2, baseHash: Draft.contentHash("", [])))
        value.updateDraft(Draft(text: "Fresh", attachments: []))
        try await until { server.draftRecord()?["text"] as? String == "Fresh" && value.draft.dirty == false }
        XCTAssertEqual(server.draftSaves(), [.init(text: "Fresh", baseRevision: 2)], "The sent text is never saved back")
        XCTAssertEqual(server.draftRecord()?["text"] as? String, "Fresh")
    }

    func testDifferentTextTypedOfflineSurvivesASendOfTheSharedDraftElsewhere() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        server.versionDrafts(text: "Shared plan", revision: 1)
        server.otherDevice(sends: "Shared plan")
        let offline = Draft(text: "Offline note", attachments: [], dirty: true, baseRevision: 1, baseHash: Draft.contentHash("Shared plan", []))
        UserDefaults.standard.set(try JSONEncoder().encode(offline), forKey: value.key(.draft, "bot")!)
        value.draftReady = false
        await value.select("bot")
        XCTAssertEqual(value.draft.text, "Offline note")
        try await until { server.draftRecord()?["text"] as? String == "Offline note" }
        XCTAssertEqual(server.draftSaves(), [.init(text: "Offline note", baseRevision: 2)])
        XCTAssertEqual(server.draftRecord()?["text"] as? String, "Offline note")
    }

    func testSwitchingAssistantsOrLeavingSavesAPendingEditAtOnce() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        server.versionDrafts(); server.versionDrafts("other")
        value.draft = Draft(baseRevision: 0)
        value.updateDraft(Draft(text: "Pick up feed", attachments: []))
        await value.select("other")
        let cached = { UserDefaults.standard.data(forKey: value.key(.draft, "bot")!).flatMap { try? JSONDecoder().decode(Draft.self, from: $0) } }
        try await until { cached()?.dirty == false }
        XCTAssertEqual(server.draftSaves(), [.init(text: "Pick up feed", baseRevision: 0)])
        XCTAssertEqual(cached()?.dirty, false); XCTAssertEqual(cached()?.baseRevision, 1)
        // Another device sends the saved text.
        server.otherDevice(sends: "Pick up feed")
        await value.select("bot")
        XCTAssertEqual(value.draft.text, ""); XCTAssertEqual(value.draft.baseRevision, 2)
        value.updateDraft(Draft(text: "Before leaving", attachments: []))
        value.suspend()
        try await until { server.draftSaves().last?.text == "Before leaving" && value.draft.dirty == false }
        XCTAssertEqual(server.draftSaves().last, .init(text: "Before leaving", baseRevision: 2))
        XCTAssertEqual(value.draft.dirty, false)
    }

    func testReplacingAnotherDevicesEditRequiresAnExplicitChoice() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        server.versionDrafts(text: "Start", revision: 1)
        value.draft = Draft(text: "Start", attachments: [], dirty: false, baseRevision: 1)
        server.otherDevice(edits: "Phone words")
        value.updateDraft(Draft(text: "Typed here", attachments: []))
        try await until { value.draft.otherDraft?.text == "Phone words" }
        XCTAssertFalse(value.canSend)
        XCTAssertNil(value.flushDraft())
        XCTAssertEqual(server.draftSaves(), [.init(text: "Typed here", baseRevision: 1)])
        XCTAssertEqual(server.draftRecord()?["text"] as? String, "Phone words")
        value.chooseDraft(value.draft, useOther: false, botId: "bot", scope: value.scope)
        try await until { server.draftRecord()?["revision"] as? Int == 3 && value.draft.dirty == false }
        XCTAssertEqual(server.draftSaves(), [.init(text: "Typed here", baseRevision: 1), .init(text: "Typed here", baseRevision: 2)])
        XCTAssertEqual(server.draftRecord()?["revision"] as? Int, 3)
        XCTAssertEqual(value.draft, Draft(text: "Typed here", attachments: [], dirty: false, baseRevision: 3, baseHash: Draft.contentHash("Typed here", [])))
        // While idle, polling brings in the next edit from the other device.
        server.otherDevice(edits: "Phone again")
        await value.refreshConversation()
        XCTAssertEqual(value.draft, Draft(text: "Phone again", attachments: [], dirty: false, baseRevision: 4, baseHash: Draft.contentHash("Phone again", [])))
    }

    func testAStaleChoiceCannotResolveANewerConflictOrAnotherAccount() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        server.versionDrafts(text: "Phone words", revision: 1)
        value.draft = Draft(text: "Local words", dirty: true, baseRevision: 0)
        value.loadDraft(SavedDraft(text: "Earlier", revision: 1), botId: "bot")
        let earlier = value.draft
        server.otherDevice(edits: "Latest")
        value.loadDraft(SavedDraft(text: "Latest", revision: 2), botId: "bot")
        value.chooseDraft(earlier, useOther: true, botId: "bot", scope: value.scope)
        value.chooseDraft(value.draft, useOther: true, botId: "bot", scope: "other")
        value.chooseDraft(value.draft, useOther: true, botId: "other", scope: value.scope)
        XCTAssertEqual(value.draft.text, "Local words")
        XCTAssertEqual(value.draft.otherDraft?.text, "Latest")
        value.chooseDraft(value.draft, useOther: true, botId: "bot", scope: value.scope)
        XCTAssertEqual(value.draft.text, "Latest")
        XCTAssertEqual(value.draft.dirty, false)
        XCTAssertNil(value.draft.otherDraft)
        XCTAssertEqual(server.draftSaves(), [])
    }

    func testAConversationEchoOfAnInFlightSaveDoesNotInterruptNewTyping() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        server.versionDrafts()
        value.draft = Draft(baseRevision: 0)
        let path = "/api/bots/bot/draft"
        server.delayResponse(path)
        value.editComposer { $0.text = "A" }
        try await server.waitForDelayed(path)
        value.editComposer { $0.text = "AB" }
        value.loadDraft(SavedDraft(text: "A", revision: 1), botId: "bot")
        XCTAssertNil(value.draft.otherDraft)
        server.releaseResponse(path)
        try await until { value.draft.dirty == false }
        XCTAssertEqual(server.draftRecord()?["text"] as? String, "AB")
    }

    func testLeavingSendsAnEditTypedDuringASlowSaveThatThenFails() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        server.versionDrafts(); server.versionDrafts("other")
        value.draft = Draft(baseRevision: 0, baseHash: Draft.contentHash("", []))
        let path = "/api/bots/bot/draft"; server.holdNext(path)
        value.updateDraft(Draft(text: "A", attachments: []))
        try await server.waitForHeld(path)
        value.updateDraft(Draft(text: "AB", attachments: []))
        // Timer: the AB edit's typing pause passes while the first save is still held.
        try await Task.sleep(for: value.draftSaveDelay + .milliseconds(100))
        await value.select("other")
        try await until { server.draftSaves().contains { $0.text == "AB" } }
        server.failHeld(path)
        // Absence check: the older save's failure must not undo the newer text.
        try await Task.sleep(for: .milliseconds(200))
        XCTAssertEqual(server.draftRecord()?["text"] as? String, "AB")
    }

    func testPollingWaitsForTheBackoffOfAFailingSave() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        // The backoff is measured on the store's clock, held still here so a slow test host
        // cannot let the polls below cross it before the assertion.
        var time = ContinuousClock.now
        value.now = { time }
        server.versionDrafts(); server.failDraftSaves()
        value.draft = Draft(baseRevision: 0, baseHash: Draft.contentHash("", []))
        value.updateDraft(Draft(text: "A", attachments: []))
        // The failure is reported once its backoff is set, so the polls below run inside it.
        try await until { server.draftSaves().count == 1 && value.error != nil }
        XCTAssertEqual(server.draftSaves().count, 1)
        // Absence check: polls inside the backoff never retry.
        for _ in 0..<3 { await value.refreshConversation(); try await Task.sleep(for: .milliseconds(80)) }
        XCTAssertEqual(server.draftSaves().count, 1, "Polls do not retry before the backoff")
        // The retry task's own sleep may already have fired against the held clock, so a poll
        // after the backoff proves the boundary; the timer path is covered by the test above.
        time += .seconds(1)
        await value.refreshConversation()
        try await until { server.draftSaves().count >= 2 }
        XCTAssertEqual(server.draftSaves().count, 2, "A poll after the backoff retries once")
    }

    func testANewEditAfterAdoptingTheServerDraftNeverReusesAnInFlightSequence() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        server.versionDrafts(); server.versionDrafts("other")
        value.draft = Draft(baseRevision: 0, baseHash: Draft.contentHash("", []))
        let path = "/api/bots/bot/draft"; server.holdNext(path)
        value.updateDraft(Draft(text: "A", attachments: []))
        try await server.waitForHeld(path)
        await value.send()
        await value.refreshConversation()
        XCTAssertEqual(value.draft.baseRevision, 1, "Adopted the send's clear")
        value.updateDraft(Draft(text: "B", attachments: []))
        await value.select("other")
        try await until { server.draftSaves().last?.text == "B" }
        XCTAssertEqual(server.draftSaves().last?.text, "B", "Leaving sends the new edit")
        server.failHeld(path)
    }

    func testAnEditTypedDuringAFailedSaveSavesAfterABackoff() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        server.versionDrafts()
        value.draft = Draft(baseRevision: 0, baseHash: Draft.contentHash("", []))
        let path = "/api/bots/bot/draft"; server.holdNext(path)
        value.updateDraft(Draft(text: "A", attachments: []))
        try await server.waitForHeld(path)
        value.updateDraft(Draft(text: "AB", attachments: []))
        // Timer: the AB edit's typing pause passes while the first save is still held.
        try await Task.sleep(for: value.draftSaveDelay + .milliseconds(100))
        server.failHeld(path)
        // Absence check: well inside the 1 s retry backoff, nothing is saved.
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertEqual(server.draftRecord()?["revision"] as? Int, 0, "Nothing saved yet")
        try await until { value.draft.dirty == false }
        XCTAssertEqual(server.draftRecord()?["text"] as? String, "AB")
        XCTAssertEqual(value.draft.dirty, false)
    }

    func testTextSentWhileItsSaveWasInFlightIsNotRestoredByARetry() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        server.versionDrafts()
        value.draft = Draft(baseRevision: 0, baseHash: Draft.contentHash("", []))
        let draftPath = "/api/bots/bot/draft", sendPath = "/api/bots/bot/messages"
        server.hold(draftPath); server.delayResponse(sendPath)
        value.updateDraft(Draft(text: "Hello", attachments: []))
        try await server.waitForHeld(draftPath)
        let sending = Task { await value.send() }
        try await server.waitForDelayed(sendPath)
        XCTAssertEqual(server.draftRecord()?["reason"] as? String, "sent", "Accepted while its receipt is still on the way")
        server.release(draftPath)
        // Absence check: a retry of the stale save would follow its 409 at once.
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertEqual(server.draftSaves().count, 1, "The stale save's 409 is not retried")
        XCTAssertEqual(server.draftRecord()?["text"] as? String, "")
        XCTAssertEqual(value.draft.text, "")
        server.releaseResponse(sendPath); await sending.value
    }

    func testAMessageTypedRightAfterSendingSurvivesTheClearForThatSend() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        server.versionDrafts(text: "Send this", revision: 1)
        value.draft = Draft(text: "Send this", attachments: [], dirty: false, baseRevision: 1)
        await value.send()
        XCTAssertEqual(server.draftRecord()?["reason"] as? String, "sent")
        value.updateDraft(Draft(text: "Second message", attachments: []))
        try await until { server.draftRecord()?["text"] as? String == "Second message" && value.draft.dirty == false }
        XCTAssertEqual(server.draftRecord()?["text"] as? String, "Second message")
        XCTAssertEqual(value.draft.text, "Second message"); XCTAssertEqual(value.draft.dirty, false)
    }

    func testTheSameWordsTypedRightAfterSendingSurviveTheClearForThatSend() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        server.versionDrafts(text: "Send this", revision: 1)
        value.draft = Draft(text: "Send this", attachments: [], dirty: false, baseRevision: 1)
        await value.send()
        XCTAssertEqual(server.draftRecord()?["reason"] as? String, "sent")
        // Typed again, word for word: new work, told apart from the sent copy by its edit.
        value.editComposer { $0.text = "Send this" }
        XCTAssertFalse(value.draft.isSentCopy)
        try await until { server.draftRecord()?["text"] as? String == "Send this" && value.draft.dirty == false }
        await value.refreshConversation()
        XCTAssertEqual(server.draftRecord()?["text"] as? String, "Send this")
        XCTAssertEqual(value.draft.text, "Send this")
    }

    func testTheSameWordsTypedAfterTheServerClearedBeforeTheReceiptAreKept() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        server.versionDrafts(text: "Send this", revision: 1)
        value.draft = Draft(text: "Send this", attachments: [], dirty: false, baseRevision: 1)
        let sendPath = "/api/bots/bot/messages"; server.delayResponse(sendPath)
        let sending = Task { await value.send() }
        try await server.waitForDelayed(sendPath)
        XCTAssertTrue(value.sendingDraft)
        // A poll brings the server's clear before the receipt: the composer is free again.
        await value.refreshConversation()
        XCTAssertEqual(value.draft.text, ""); XCTAssertFalse(value.sendingDraft)
        value.editComposer { $0.text = "Send this" }
        XCTAssertEqual(value.composerDraft.text, "Send this")
        server.releaseResponse(sendPath); await sending.value
        XCTAssertEqual(value.draft.text, "Send this", "Acceptance empties only the copy that was sent")
        try await until { server.draftRecord()?["text"] as? String == "Send this" && value.draft.dirty == false }
        await value.refreshConversation()
        XCTAssertEqual(server.draftRecord()?["text"] as? String, "Send this")
        XCTAssertEqual(value.draft.text, "Send this")
    }

    func testARetryNeverTakesAnEditedDraftForTheMessageItResends() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        server.sendStatus = 503
        await value.send()
        XCTAssertEqual(value.receipt?.status, "uncertain"); XCTAssertFalse(value.sendingDraft)
        value.editComposer { $0.text = "Edited meanwhile" }
        server.sendStatus = 200
        let path = "/api/bots/bot/messages"; server.hold(path)
        let pendingId = try XCTUnwrap(value.pending?.requestId)
        let retry = Task { await value.retryPending(requestId: pendingId, botId: "bot") }
        try await server.waitForHeld(path)
        // Edited back to the resent words: still the person's own copy, shown and kept.
        value.editComposer { $0.text = "Send this" }
        XCTAssertFalse(value.sendingDraft); XCTAssertEqual(value.composerDraft.text, "Send this")
        server.release(path); await retry.value
        XCTAssertEqual(value.draft.text, "Send this")
    }

    func testASendBeforeTheLastEditsSavedStillClearsTheServerDraft() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        server.versionDrafts(text: "Pick up fe", revision: 1)
        value.draft = Draft(text: "Pick up fe", attachments: [], dirty: false, baseRevision: 1)
        value.updateDraft(Draft(text: "Pick up feed", attachments: []))
        await value.send()
        XCTAssertEqual(server.draftSaves(), [], "The send went out before the edit was saved")
        XCTAssertEqual(server.draftRecord()?["reason"] as? String, "sent")
        await value.select("bot")
        XCTAssertEqual(value.draft.text, "")
    }

    func testARecoveredDraftSyncsOnItsBaseEvenAfterItsOwnSendCleared() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        // The discarded message did arrive and cleared the draft.
        server.versionDrafts(text: "Lost message", revision: 2)
        server.otherDevice(sends: "Lost message")
        value.pending = PendingSubmission(requestId: "lost", botId: "bot", text: "Lost message", attachments: [], reviewedInterruption: false)
        value.draft = Draft(text: "", attachments: [], dirty: false, baseRevision: 2); value.draftReady = false
        value.discardUnconfirmedSubmission()
        await value.select("bot")
        XCTAssertEqual(value.draft.text, "Lost message")
        try await until { UserDefaults.standard.data(forKey: value.key(.recovered, "bot")!) == nil }
        XCTAssertEqual(server.draftSaves(), [.init(text: "Lost message", baseRevision: 3)])
        XCTAssertNil(UserDefaults.standard.data(forKey: value.key(.recovered, "bot")!))
    }

    func testDelayedUploadDoesNotAttachToNewIdentity() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("native-contract-\(UUID().uuidString).txt")
        try Data("Synthetic attachment".utf8).write(to: file); defer { try? FileManager.default.removeItem(at: file) }
        let path = "/api/bots/bot/uploads"; server.hold(path)
        let operation = Task { await value.uploads.attach(urls: [file]) }
        try await server.waitForHeld(path)
        server.user = "two"; await value.refreshBootstrap()
        XCTAssertFalse(value.uploads.uploading, "An old identity's delayed upload must not block the new person")
        server.release(path); await operation.value
        XCTAssertEqual(value.bootstrap?.user.id, "two"); XCTAssertTrue(value.draft.attachments.isEmpty)
        XCTAssertEqual(value.draft.text, "server draft for two")
    }

    func testUploadFinishingWhileReturningDraftLoadsKeepsTheFile() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        server.versionDrafts("bot")
        // A dirty cached draft is ready immediately and schedules a PUT that can consume the held read.
        // Start clean so the returning GET keeps this test in the loading state.
        value.draft = Draft()
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("native-loading-\(UUID().uuidString).txt")
        try Data("Keep this file".utf8).write(to: file); defer { try? FileManager.default.removeItem(at: file) }
        let uploadPath = "/api/bots/bot/uploads", draftPath = "/api/bots/bot/draft"
        server.hold(uploadPath)
        let upload = Task { await value.uploads.attach(urls: [file]) }
        try await server.waitForHeld(uploadPath)
        await value.select("other")
        value.editComposer { $0.text = "No attachment here" }
        XCTAssertTrue(value.canSend, "An upload elsewhere cannot block a separate message")
        server.holdNext(draftPath)
        let returning = Task { await value.select("bot") }
        try await server.waitForHeld(draftPath)
        XCTAssertFalse(value.draftReady)
        server.release(uploadPath); await upload.value
        let cached = UserDefaults.standard.data(forKey: value.key(.draft, "bot")!).flatMap { try? JSONDecoder().decode(Draft.self, from: $0) }
        XCTAssertEqual(cached?.attachments.map(\.id), ["file.signature"])
        server.release(draftPath); await returning.value
        XCTAssertEqual(value.draft.attachments.map(\.id), ["file.signature"])
        XCTAssertTrue(value.uploads.items.isEmpty)
    }
    func testQueuedUploadStartsAfterConnectionReturnsWithoutSendingMessage() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("native-queued-\(UUID().uuidString).txt")
        try Data("Queued attachment".utf8).write(to: file); defer { try? FileManager.default.removeItem(at: file) }
        value.bootstrap?.connection.connected = false
        await value.uploads.attach(urls: [file])
        XCTAssertEqual(value.uploads.items.count, 1); XCTAssertNil(value.uploads.items.first?.error)
        XCTAssertEqual(server.requestCount("/api/bots/bot/uploads"), 0)
        // The next poll finds the connection back and starts the queued file without being asked.
        let polling = await value.pollOnce(); XCTAssertTrue(polling)
        try await until { value.uploads.items.isEmpty }
        XCTAssertTrue(value.uploads.items.isEmpty); XCTAssertEqual(value.draft.attachments.count, 1)
        XCTAssertEqual(server.requestCount("/api/bots/bot/messages"), 0)
    }

    func testAttachNamesEveryRefusedFileInOneNoticeAndSendsAnyTextFormatAsPlainText() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("native-kinds-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true); defer { try? FileManager.default.removeItem(at: directory) }
        let names = ["server.log", "script.py", "data.json", "big.txt"]
        for name in names { try Data("text".utf8).write(to: directory.appendingPathComponent(name)) }
        let big = try FileHandle(forWritingTo: directory.appendingPathComponent("big.txt"))
        try big.truncate(atOffset: UInt64(UploadRules.maxBytes + 1)); try big.close()
        let path = "/api/bots/bot/uploads"; server.hold(path)
        let attaching = Task { await value.uploads.attach(urls: names.map { directory.appendingPathComponent($0) }) }
        try await server.waitForHeld(path)
        XCTAssertEqual(value.uploads.notice, [
            "data.json can't be attached. Use PNG, JPEG, WebP or GIF images, PDFs, or plain text.",
            "big.txt is 20 MB. Each attachment can be up to 20 MB.",
        ])
        XCTAssertEqual(value.uploads.items.map(\.name), ["server.log", "script.py"])
        XCTAssertEqual(value.uploads.items.map(\.mime), ["text/plain", "text/plain"])
        // One file at a time, in order: the first is on its way, the second waits.
        XCTAssertEqual(value.uploads.items.map(\.caption), ["Uploading 0%", "Waiting…"])
        XCTAssertFalse(value.canSend, "A message never goes out while its files are still uploading")
        server.release(path); await attaching.value
        XCTAssertTrue(value.uploads.items.isEmpty)
        XCTAssertEqual(value.draft.attachments.count, 2)
        XCTAssertEqual(value.draft.attachments.first?.size, 4, "The tray shows the size of what was uploaded")
    }
    func testUploadProgressReadsLikeTheWebUntilTheServerFinishes() {
        var upload = AttachmentUpload(botId: "bot", url: URL(fileURLWithPath: "/tmp/a.png"), name: "a.png", mime: "image/png")
        XCTAssertEqual(upload.caption, "Waiting…")
        upload.record(sent: 0.5)
        XCTAssertEqual(upload.caption, "Waiting…", "Progress for a file not yet started is ignored")
        upload.status = .uploading
        upload.record(sent: 0.426); XCTAssertEqual(upload.caption, "Uploading 43%")
        upload.record(sent: 1); XCTAssertEqual(upload.caption, "Finishing…")
        upload.status = .failed; upload.record(sent: 0.2)
        XCTAssertEqual(upload.caption, "Didn't upload")
    }
    func testAttachingIsRefusedWithTheReasonWhenUploadsAreUnavailableOrTheDraftIsFull() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("native-refused-\(UUID().uuidString).txt")
        try Data("Refused".utf8).write(to: file); defer { try? FileManager.default.removeItem(at: file) }
        XCTAssertNil(value.attachUnavailable("bot"))
        value.draftReady = false
        XCTAssertEqual(value.attachUnavailable("bot"), "Your draft is still loading.")
        value.draftReady = true
        value.draft.attachments = (0..<10).map { FileRef(id: "file-\($0)", name: "File.txt", mime: "text/plain") }
        await value.uploads.attach(urls: [file])
        XCTAssertEqual(value.uploads.notice, ["A message can carry up to 10 attachments."])
        value.bootstrap?.capabilities["uploads"] = Capability(supported: false, reason: "This server cannot store files.")
        XCTAssertEqual(value.attachUnavailable("bot"), "This server cannot store files.")
        XCTAssertEqual(server.requestCount("/api/bots/bot/uploads"), 0)
    }
    func testPastedAndPhotographedImagesGetReadableNames() {
        var parts = DateComponents(); parts.year = 2026; parts.month = 10; parts.day = 17; parts.hour = 9; parts.minute = 3; parts.second = 7
        let date = Calendar.current.date(from: parts)!
        XCTAssertEqual(UploadRules.imageName("Pasted image", at: date, index: 0, ext: "png"), "Pasted image 09.03.07.png")
        XCTAssertEqual(UploadRules.imageName("Photo", at: date, index: 2, ext: "jpg"), "Photo 09.03.07 (3).jpg")
    }
    func testEachAssistantKeepsItsOwnUnconfirmedSendAndEveryOneIsReconciled() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        server.sendStatus = 503; await value.send()
        XCTAssertNotNil(value.pending)
        // Another assistant is not held up by this one's unconfirmed message, as on the web.
        value.selectedBotId = "other"
        value.draft = Draft(text: "For the other assistant", attachments: [], dirty: true); value.draftReady = true
        XCTAssertNil(value.pending); XCTAssertNil(value.receipt); XCTAssertTrue(value.canSend)
        await value.send()
        XCTAssertEqual(Set(value.pendings.keys), ["bot", "other"])
        XCTAssertNotNil(UserDefaults.standard.data(forKey: value.key(.pending, "bot")!))
        XCTAssertNotNil(UserDefaults.standard.data(forKey: value.key(.pending, "other")!))
        server.answerSubmissions("accepted")
        await value.reconcilePending()
        XCTAssertTrue(value.pendings.isEmpty)
        XCTAssertEqual(server.requests.filter { $0.url?.path.hasPrefix("/api/submissions/") == true }.count, 2)
        XCTAssertNil(UserDefaults.standard.data(forKey: value.key(.pending, "bot")!))
        let closed = UserDefaults.standard.data(forKey: value.key(.draft, "bot")!).flatMap { try? JSONDecoder().decode(Draft.self, from: $0) }
        XCTAssertEqual(closed?.text, "", "The accepted message clears the closed assistant's draft")
    }
    func testASingleUnconfirmedSendSavedByAnOlderVersionMovesToItsAssistant() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        let legacy = PendingSubmission(requestId: "legacy", botId: "bot", text: "Old send", attachments: [], reviewedInterruption: false)
        UserDefaults.standard.set(try JSONEncoder().encode(legacy), forKey: value.key(.pending)!)
        await value.refreshBootstrap()
        XCTAssertEqual(value.pending?.requestId, "legacy"); XCTAssertFalse(value.canSend)
        XCTAssertNil(UserDefaults.standard.data(forKey: value.key(.pending)!))
        XCTAssertNotNil(UserDefaults.standard.data(forKey: value.key(.pending, "bot")!))
        value.discardUnconfirmedSubmission()
        XCTAssertNil(value.pending); XCTAssertNil(UserDefaults.standard.data(forKey: value.key(.pending, "bot")!))
        XCTAssertTrue(value.draft.text.contains("Old send"))
    }
    func testTheDraftLoadNoticeClearsOnceALaterReadBringsTheDraft() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        value.draftReady = false
        value.error = "Your saved draft could not be loaded. Retrying. Can't reach the app server."
        await value.refreshConversation()
        XCTAssertNil(value.error); XCTAssertTrue(value.draftReady)
        value.error = "Something else went wrong"
        await value.refreshConversation()
        XCTAssertEqual(value.error, "Something else went wrong", "Only the draft notice is the draft's to clear")
    }
    func testMessageLengthIsCountedInUTF16LikeTheServer() throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        // Each emoji is one Character but two UTF-16 units, as JavaScript counts it.
        value.draft.text = String(repeating: "😀", count: 25_000)
        XCTAssertTrue(value.canSend)
        value.draft.text += "a"
        XCTAssertFalse(value.canSend)
    }
    func testHardwareReturnSendsUnlessShiftedOrComposing() {
        XCTAssertTrue(ComposerUITextView.sends(.keyboardReturnOrEnter, [], composing: false))
        XCTAssertTrue(ComposerUITextView.sends(.keypadEnter, [], composing: false))
        XCTAssertTrue(ComposerUITextView.sends(.keyboardReturnOrEnter, .alphaShift, composing: false), "Caps Lock is not Shift")
        XCTAssertFalse(ComposerUITextView.sends(.keyboardReturnOrEnter, .shift, composing: false))
        XCTAssertFalse(ComposerUITextView.sends(.keyboardReturnOrEnter, [], composing: true))
        XCTAssertFalse(ComposerUITextView.sends(.keyboardA, [], composing: false))
    }
    func testATranscriptJoinsTheDraftOnItsOwnLine() throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        XCTAssertTrue(value.appendTranscript("Check the gate", botId: "bot", scope: value.scope))
        XCTAssertEqual(value.draft.text, "Send this\nCheck the gate")
        value.draft.text = "  \n"
        value.appendTranscript("Only this", botId: "bot", scope: value.scope)
        XCTAssertEqual(value.draft.text, "Only this")
        XCTAssertFalse(value.appendTranscript("Wrong assistant", botId: "other", scope: value.scope))
        XCTAssertEqual(value.draft.text, "Only this")
    }
    func testListenToReplyUsesTheServersVoiceReadsOneReplyAtATimeAndRefusesLongReplies() async throws {
        let server = NativeMockServer(); defer { FakeExchange.remove(host: server.origin.host!) }
        let speech = SpeechController(); speech.api = client(server); speech.botId = "bot"
        defer { speech.cancel() }
        let long = Message(id: "long", role: "assistant", text: String(repeating: "a", count: SpeechController.maxSpokenText + 1))
        speech.toggle(long)
        XCTAssertEqual(speech.failure, .init(id: "long", text: "This reply is too long to read aloud. Ask for a shorter summary."))
        XCTAssertNil(speech.current); XCTAssertTrue(server.requests.isEmpty)
        speech.toggle(Message(id: "reply-1", role: "assistant", text: "The gate is closed."))
        XCTAssertEqual(speech.current, .init(id: "reply-1", phase: .preparing)); XCTAssertNil(speech.failure)
        try await until { speech.current?.phase != .preparing }
        XCTAssertEqual(speech.current, .init(id: "reply-1", phase: .speaking), speech.failure?.text ?? "")
        let speak = try XCTUnwrap(server.requests.first { $0.url?.path == "/api/bots/bot/voice/speak" })
        XCTAssertEqual(speak.httpMethod, "POST")
        XCTAssertEqual(FakeExchange.body(speak).flatMap { try? JSONDecoder().decode([String: String].self, from: $0) }, ["messageId": "reply-1"])
        XCTAssertTrue(server.requests.contains { $0.url?.path.hasPrefix("/api/voice/audio/") == true && $0.value(forHTTPHeaderField: "Authorization") != nil })
        // Any other reply takes over, so only one plays across the transcript.
        speech.toggle(Message(id: "reply-2", role: "assistant", text: "The latch is open."))
        XCTAssertEqual(speech.current, .init(id: "reply-2", phase: .preparing))
        try await until { speech.current?.phase != .preparing }
        XCTAssertEqual(speech.current, .init(id: "reply-2", phase: .speaking), speech.failure?.text ?? "")
        // Choosing the playing reply again pauses without discarding the prepared audio.
        speech.toggle(Message(id: "reply-2", role: "assistant", text: "The latch is open."))
        XCTAssertEqual(speech.current?.phase, .paused)
        XCTAssertEqual(speech.actionTitle(for: "reply-2"), "Resume speaking")
        speech.seek(to: speech.duration / 2)
        speech.setSpeed(1.5)
        XCTAssertEqual(speech.speed, 1.5)
        XCTAssertEqual(speech.position, speech.duration / 2, accuracy: 0.01)
        speech.toggle(Message(id: "reply-2", role: "assistant", text: "The latch is open."))
        XCTAssertGreaterThan(speech.position, speech.duration / 3)
        XCTAssertEqual(speech.actionTitle(for: "reply-2"), "Pause speaking")
        speech.cancel()
        XCTAssertNil(speech.current)
    }
    func testSpokenReplyPausesForAudioInterruptionsAndRouteChanges() async throws {
        let server = NativeMockServer(); defer { FakeExchange.remove(host: server.origin.host!) }
        let speech = SpeechController(); speech.api = client(server); speech.botId = "bot"
        defer { speech.cancel() }
        let reply = Message(id: "reply-1", role: "assistant", text: "The gate is closed.")
        speech.toggle(reply)
        try await until { speech.current?.phase == .speaking }
        let speakCount = server.requests.filter { $0.url?.path.hasSuffix("/voice/speak") == true }.count
        XCTAssertEqual(speakCount, 1)

        // An interruption pauses playback while keeping the prepared audio.
        NotificationCenter.default.post(
            name: AVAudioSession.interruptionNotification,
            object: AVAudioSession.sharedInstance(),
            userInfo: [AVAudioSessionInterruptionTypeKey: AVAudioSession.InterruptionType.began.rawValue]
        )
        try await until { speech.current == .init(id: "reply-1", phase: .paused) }

        // Ending the interruption with shouldResume resumes the kept player without another request.
        NotificationCenter.default.post(
            name: AVAudioSession.interruptionNotification,
            object: AVAudioSession.sharedInstance(),
            userInfo: [
                AVAudioSessionInterruptionTypeKey: AVAudioSession.InterruptionType.ended.rawValue,
                AVAudioSessionInterruptionOptionKey: AVAudioSession.InterruptionOptions.shouldResume.rawValue,
            ]
        )
        try await until { speech.current == .init(id: "reply-1", phase: .speaking) }
        XCTAssertEqual(server.requests.filter { $0.url?.path.hasSuffix("/voice/speak") == true }.count, 1)

        // Unplugging headphones pauses playback and keeps the prepared audio for replay.
        NotificationCenter.default.post(
            name: AVAudioSession.routeChangeNotification,
            object: AVAudioSession.sharedInstance(),
            userInfo: [AVAudioSessionRouteChangeReasonKey: AVAudioSession.RouteChangeReason.oldDeviceUnavailable.rawValue]
        )
        try await until { speech.current == .init(id: "reply-1", phase: .paused) }

        // An interruption ending with shouldResume does not resume audio paused by route change.
        NotificationCenter.default.post(
            name: AVAudioSession.interruptionNotification,
            object: AVAudioSession.sharedInstance(),
            userInfo: [
                AVAudioSessionInterruptionTypeKey: AVAudioSession.InterruptionType.ended.rawValue,
                AVAudioSessionInterruptionOptionKey: AVAudioSession.InterruptionOptions.shouldResume.rawValue,
            ]
        )
        // Absence: confirm the ended interruption does not resume playback.
        try await Task.sleep(for: .milliseconds(50))
        XCTAssertEqual(speech.current, .init(id: "reply-1", phase: .paused))

        // Tapping Resume continues the kept audio without requesting speech from the server again.
        speech.toggle(reply)
        XCTAssertEqual(speech.current, .init(id: "reply-1", phase: .speaking))
        XCTAssertEqual(server.requests.filter { $0.url?.path.hasSuffix("/voice/speak") == true }.count, 1)
    }
    func testDelayedPreferencesCannotReplaceNewIdentityPreferencesAndFailedLogoutRetainsToken() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        var preferences = Preferences(); preferences.theme = "dark"
        server.hold("/api/preferences")
        let operation = Task { await value.setPreferences(preferences) }
        try await server.waitForHeld("/api/preferences")
        server.user = "two"; await value.refreshBootstrap()
        server.release("/api/preferences"); _ = await operation.value
        XCTAssertEqual(value.bootstrap?.preferences.theme, "system")
        server.failLogout(); let signedOut = await value.signOut()
        XCTAssertFalse(signedOut); XCTAssertEqual(value.api?.token, "synthetic-native-session")
        XCTAssertEqual(value.bootstrap?.user.id, "two")
    }

    func testSelectedAppleSnapshotUsesUploadAndPreservesExistingDraft() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        let snapshot = AppleDeviceSnapshot(capturedAt: Date(), windowStart: Date(), windowEnd: Date(), events: [], reminders: [])
        let data = try snapshot.data()
        XCTAssertTrue(String(data: data, encoding: .utf8)?.contains("snapshot, not a live connection") == true)
        try await value.attachAppleSnapshot(data, botId: "bot")
        XCTAssertEqual(value.draft.text, "Send this")
        XCTAssertEqual(value.draft.attachments.last?.id, "file.signature")
        XCTAssertTrue(server.requests.contains { $0.url?.path == "/api/bots/bot/uploads" })
        XCTAssertFalse(server.requests.contains { $0.url?.path == "/api/bots/bot/messages" })
    }

    func testSelectedReminderWindowExcludesTheDayAfterThroughDate() {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(secondsFromGMT: 0)!
        let start = calendar.date(from: DateComponents(year: 2026, month: 10, day: 1))!
        let nextDay = calendar.date(byAdding: .day, value: 1, to: start)!
        XCTAssertTrue(AppleSnapshotDates.includes(start, start: start, exclusiveEnd: nextDay, undated: false))
        XCTAssertTrue(AppleSnapshotDates.includes(nextDay.addingTimeInterval(-1), start: start, exclusiveEnd: nextDay, undated: false))
        XCTAssertFalse(AppleSnapshotDates.includes(nextDay, start: start, exclusiveEnd: nextDay, undated: false))
        XCTAssertFalse(AppleSnapshotDates.includes(nil, start: start, exclusiveEnd: nextDay, undated: false))
        XCTAssertTrue(AppleSnapshotDates.includes(nil, start: start, exclusiveEnd: nextDay, undated: true))
    }

    func testConditionalGetsReuseTheValidatedBodyOnlyForTheSamePathAndIdentity() async throws {
        let server = NativeMockServer(), api = client(server); defer { clean(server) }
        server.serveETags()
        let first: Bootstrap = try await api.get("/bootstrap")
        XCTAssertNil(server.requests.last?.value(forHTTPHeaderField: "If-None-Match"))
        let second: Bootstrap = try await api.get("/bootstrap")
        XCTAssertTrue(server.requests.last?.value(forHTTPHeaderField: "If-None-Match")?.hasPrefix("W/\"") == true)
        XCTAssertEqual(server.requests.last?.cachePolicy, .reloadIgnoringLocalCacheData)
        XCTAssertEqual(server.notModified, 1); XCTAssertEqual(second.user.id, first.user.id)
        let _: Conversation = try await api.get("/bots/bot/conversation")
        XCTAssertNil(server.requests.last?.value(forHTTPHeaderField: "If-None-Match"), "Each path validates only its own body")
        let _: EmptyResponse = try await api.write("/auth/logout", [String: String]())
        XCTAssertNil(server.requests.last?.value(forHTTPHeaderField: "If-None-Match"), "Writes never send validators")
        server.user = "two"
        let changed: Bootstrap = try await api.get("/bootstrap")
        XCTAssertEqual(changed.user.id, "two"); XCTAssertEqual(server.notModified, 1)
        let _: Bootstrap = try await api.get("/bootstrap")
        XCTAssertEqual(server.notModified, 2, "The changed body replaced the cached one")
        api.token = "another-native-session"
        let _: Bootstrap = try await api.get("/bootstrap")
        XCTAssertNil(server.requests.last?.value(forHTTPHeaderField: "If-None-Match"), "A new identity never reuses the previous body")
    }

    func testAChatReadFromItsFirstMessageOffersTheFirstPagesValidator() async throws {
        let server = NativeMockServer(), api = client(server); defer { clean(server) }
        server.serveETags()
        let opened = "/bots/bot/conversation?turns=20", again = "/bots/bot/conversation?start=message-one"
        let first: (value: Conversation?, etag: String?) = try await api.changed(opened, since: nil)
        let unchanged: (value: Conversation?, etag: String?) = try await api.changed(again, since: first.etag, sameBodyAs: opened)
        XCTAssertEqual(server.requests.last?.value(forHTTPHeaderField: "If-None-Match"), first.etag)
        XCTAssertNil(unchanged.value, "Nothing to decode or draw again")
        XCTAssertEqual(server.notModified, 1)
        // Without a first page named, a path never borrows another's validator.
        let _: Conversation = try await api.get("/bots/bot/conversation?start=other")
        XCTAssertNil(server.requests.last?.value(forHTTPHeaderField: "If-None-Match"))
    }

    func testAResponseThatArrivesAfterAnIdentityChangeIsNotCached() async throws {
        let server = NativeMockServer(), api = client(server); defer { clean(server) }
        server.serveETags()
        let path = "/api/bootstrap"; server.hold(path)
        let operation = Task { () async throws -> Bootstrap in try await api.get("/bootstrap") }
        try await server.waitForHeld(path)
        api.token = "another-native-session"
        server.release(path)
        _ = try await operation.value
        let _: Bootstrap = try await api.get("/bootstrap")
        XCTAssertNil(server.requests.last?.value(forHTTPHeaderField: "If-None-Match"), "The previous identity's late body must not become the new identity's validator")
    }

    func testConditionalGetStartOrderFencingRetainsNewerStartedETag() async throws {
        final class OrderedHost: FakeHost, @unchecked Sendable {
            let origin = URL(string: "https://order-\(UUID().uuidString.lowercased()).example.test")!
            private let lock = NSLock()
            private var seen: [URLRequest] = []
            private var exchanges: [FakeExchange] = []
            private var waiters: [(Int, CheckedContinuation<Void, Never>)] = []
            var requests: [URLRequest] { lock.withLock { seen } }
            func receive(_ exchange: FakeExchange) {
                let toResume: [CheckedContinuation<Void, Never>] = lock.withLock {
                    seen.append(exchange.request)
                    exchanges.append(exchange)
                    let ready = waiters.filter { exchanges.count >= $0.0 }
                    waiters.removeAll { exchanges.count >= $0.0 }
                    return ready.map(\.1)
                }
                for continuation in toResume { continuation.resume() }
            }
            func waitForRequests(_ count: Int) async {
                await withCheckedContinuation { continuation in
                    let ready = lock.withLock { () -> Bool in
                        if exchanges.count >= count { return true }
                        waiters.append((count, continuation))
                        return false
                    }
                    if ready { continuation.resume() }
                }
            }
            func answer(_ index: Int, etag: String?, userId: String) {
                let exchange = lock.withLock { exchanges[index] }
                let body = Data(minimalBootstrapJSON(user: userId) { $0.user.name = userId }.utf8)
                exchange.respond(status: 200, data: body, headers: etag.map { ["ETag": $0] } ?? [:])
            }
        }

        let host = OrderedHost()
        let api = FakeExchange.client(for: host, token: "synthetic-native-session")
        defer { FakeExchange.remove(host: host.origin.host!) }

        // Start GET #1 before GET #2 on the exact same path.
        let first = Task { () async throws -> Bootstrap in try await api.get("/bootstrap") }
        await host.waitForRequests(1)
        let second = Task { () async throws -> Bootstrap in try await api.get("/bootstrap") }
        await host.waitForRequests(2)

        // GET #2 completes first with ETag B; GET #1 completes second with ETag A.
        host.answer(1, etag: "W/\"etag-b\"", userId: "two")
        let secondUserId = try await second.value.user.id
        XCTAssertEqual(secondUserId, "two")
        host.answer(0, etag: "W/\"etag-a\"", userId: "one")
        let firstUserId = try await first.value.user.id
        XCTAssertEqual(firstUserId, "one")

        // GET #3 must send ETag B, not the stale ETag A from the slower older read.
        let third = Task { () async throws -> Bootstrap in try await api.get("/bootstrap") }
        await host.waitForRequests(3)
        XCTAssertEqual(host.requests[2].value(forHTTPHeaderField: "If-None-Match"), "W/\"etag-b\"")
        host.answer(2, etag: "W/\"etag-c\"", userId: "three")
        _ = try await third.value

        // A slower earlier GET with no ETag header must not clear the newer GET's cached ETag either.
        let fourth = Task { () async throws -> Bootstrap in try await api.get("/bootstrap") }
        await host.waitForRequests(4)
        let fifth = Task { () async throws -> Bootstrap in try await api.get("/bootstrap") }
        await host.waitForRequests(5)
        host.answer(4, etag: "W/\"etag-d\"", userId: "five")
        _ = try await fifth.value
        host.answer(3, etag: nil, userId: "four")
        _ = try await fourth.value
        let sixth = Task { () async throws -> Bootstrap in try await api.get("/bootstrap") }
        await host.waitForRequests(6)
        XCTAssertEqual(host.requests[5].value(forHTTPHeaderField: "If-None-Match"), "W/\"etag-d\"")
        host.answer(5, etag: "W/\"etag-d\"", userId: "five")
        _ = try await sixth.value
    }

    func testNotModifiedWithoutAValidatedBodyRetriesOnceInFull() async throws {
        let server = NativeMockServer(), api = client(server); defer { clean(server) }
        server.serveETags(); server.replyNotModified(times: 1)
        let value: Bootstrap = try await api.get("/bootstrap")
        XCTAssertEqual(value.user.id, "one")
        XCTAssertEqual(server.requests.count, 2)
        XCTAssertTrue(server.requests.allSatisfy { $0.value(forHTTPHeaderField: "If-None-Match") == nil })
        server.replyNotModified(times: 2)
        do { let _: Conversation = try await api.get("/bots/bot/conversation"); XCTFail("A repeated 304 must not loop") }
        catch let error as APIError { XCTAssertEqual(error.status, 304) }
        XCTAssertEqual(server.requests.count, 4)
    }

    /// Signing out retires the client: a read it was still waiting for ends as cancelled, and nothing more,
    /// such as a read again without the signed-out person's cached body, is sent through it.
    func testSignOutDuringAConditionalGetDropsItsAnswerAndSendsNothingMore() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        let api = try XCTUnwrap(value.api)
        server.serveETags()
        let _: Bootstrap = try await api.get("/bootstrap")
        let path = "/api/bootstrap"; server.hold(path)
        let operation = Task { () async throws -> Bootstrap in try await api.get("/bootstrap") }
        try await server.waitForHeld(path)
        XCTAssertNotNil(server.requests.last?.value(forHTTPHeaderField: "If-None-Match"))
        let signedOut = await value.signOut(); XCTAssertTrue(signedOut)
        server.release(path)
        do { _ = try await operation.value; XCTFail("The signed-out person's read must not answer") } catch { XCTAssertTrue(error is CancellationError, "\(error)") }
        XCTAssertEqual(server.requests.map { $0.url!.path }, [path, path, "/api/auth/logout"], "Nothing more goes out for the signed-out person")
        XCTAssertNil(api.token)
    }

    func testUnreadableResponseKeepsTheFriendlyMessageAndAddsTheCodingPath() async throws {
        let server = NativeMockServer(), api = client(server); defer { clean(server) }
        do { let _: Bootstrap = try await api.get("/auth/config"); XCTFail("Expected a decoding failure") }
        catch let error as APIError {
            XCTAssertEqual(error.code, "INVALID_RESPONSE"); XCTAssertEqual(error.status, 502)
            XCTAssertTrue(error.message.contains("unreadable response")); XCTAssertEqual(error.detail, "user is missing")
        }
    }
}
