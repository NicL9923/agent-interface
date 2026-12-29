import os
import XCTest
import Foundation
@testable import AgentInterface

@MainActor final class OfflineCacheContractTests: NativeContractTestCase {
    func testOfflineColdLaunchRestoresSessionBoundReadOnlyChatThenRevalidates() async throws {
        let server = NativeMockServer()
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root); clean(server) }
        server.addFamilyBot()
        let bootstrap = try JSONDecoder().decode(Bootstrap.self, from: server.bootstrapData())
        let chat = try JSONDecoder().decode(Conversation.self, from: server.conversationData())
        let url = OfflineLibrary.url(origin: server.origin.absoluteString, token: "synthetic-native-session", root: root)
        OfflineLibrary(savedAt: Date(), bootstrap: bootstrap, conversations: ["bot": chat], selected: "bot").write(url)
        let expiryKey = DeviceDefaults.expiry(server.origin)
        UserDefaults.standard.set(ISO8601DateFormatter().string(from: Date(timeIntervalSinceNow: 3600)), forKey: expiryKey)
        defer { UserDefaults.standard.removeObject(forKey: expiryKey) }
        server.setOffline(true)
        let launched = launchedStore(server, token: "synthetic-native-session"); launched.offlineLibraryRoot = root
        launched.offlineWriteDelay = .milliseconds(200)
        await launched.restore(); launched.suspend()
        XCTAssertNotNil(launched.offlineSavedAt)
        XCTAssertEqual(launched.conversation?.messages.map(\.id), OfflineLibrary.conversation(chat).messages.map(\.id))
        XCTAssertFalse(launched.canSend); XCTAssertFalse(launched.connected)
        XCTAssertFalse(launched.householdConnected); XCTAssertTrue(launched.householdConnectionLost(offline: false))
        await launched.select("family")
        XCTAssertNotNil(launched.offlineSavedAt, "An uncached assistant still belongs to the restored offline roster")
        XCTAssertNil(launched.conversation)
        await launched.select("bot")
        server.setOffline(false)
        await launched.refreshBootstrap()
        XCTAssertFalse(launched.connected, "A roster read cannot authorize an unrevalidated cached chat")
        // Home goes live with the roster, though the last chat opened still shows its saved copy.
        XCTAssertTrue(launched.householdConnected); XCTAssertFalse(launched.householdConnectionLost(offline: false))
        await launched.refreshConversation()
        XCTAssertTrue(launched.connected); XCTAssertNil(launched.offlineSavedAt)
        _ = await launched.signOut()
        // Absence check: outlasts the shortened offline write delay three times over.
        try await Task.sleep(for: .milliseconds(600))
        XCTAssertFalse(FileManager.default.fileExists(atPath: url.path), "A delayed write recreated a signed-out snapshot")
    }

    func testKeptChatOutsideTheRecentCacheOpensOfflineAndLosesItsCopyOnDeparture() async throws {
        let server = NativeMockServer(), value = try store(server)
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        value.offlineLibraryRoot = root
        defer { try? FileManager.default.removeItem(at: root); clean(server, value) }
        let chat = try JSONDecoder().decode(Conversation.self, from: server.conversationData())
        let disk = OfflineCopies(library: try XCTUnwrap(value.offlineURL), botId: chat.botId)
        let staged = try await OfflineCopies.stage(OfflineCopy(chat, at: Date()))
        try disk.install(staged)
        await value.select(nil)
        value.forgetEvictedChat(chat.botId)
        server.setOffline(true); value.deviceOffline = true
        await value.select(chat.botId)
        XCTAssertEqual(value.conversation?.messages, OfflineLibrary.conversation(chat).messages)
        XCTAssertFalse(value.connected)
        XCTAssertFalse(value.canSend)
        server.setOffline(false); value.deviceOffline = false
        server.hideBot(); await value.refreshBootstrap()
        XCTAssertNil(disk.read())
    }

    func testRosterAdditionKeepsOpenChatAndClipsWhileRemovalOnlyDeletesItsOwnClip() async throws {
        let server = NativeMockServer(), value = try store(server)
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        value.offlineLibraryRoot = root
        defer { try? FileManager.default.removeItem(at: root); clean(server, value) }
        let original = value.conversation
        let clip = try XCTUnwrap(value.voiceRecordingURL(botId: "bot"))
        try FileManager.default.createDirectory(at: clip.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data("first recording".utf8).write(to: clip)
        server.addFamilyBot(); await value.refreshBootstrap()
        let other = try XCTUnwrap(value.voiceRecordingURL(botId: "family"))
        try Data("other recording".utf8).write(to: other)
        XCTAssertEqual(value.selectedBotId, "bot"); XCTAssertEqual(value.conversation, original)
        XCTAssertTrue(FileManager.default.fileExists(atPath: clip.path))
        server.hideBot(); await value.refreshBootstrap()
        XCTAssertNil(value.voiceRecordingURL(botId: "bot"), "A disappearing composer must not recreate a removed assistant's clip")
        XCTAssertFalse(FileManager.default.fileExists(atPath: clip.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: other.path))
        _ = await value.signOut()
        XCTAssertFalse(FileManager.default.fileExists(atPath: other.path))
    }
    func testSnapshotWriterPersistsInBackgroundAndSkipsUnchangedPolls() async throws {
        let server = NativeMockServer(), value = try store(server)
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        value.offlineLibraryRoot = root; value.offlineWriteDelay = .milliseconds(200)
        defer { try? FileManager.default.removeItem(at: root); clean(server, value) }
        await value.refreshConversation(); value.suspend()
        let url = OfflineLibrary.url(origin: server.origin.absoluteString, token: "synthetic-native-session", root: root)
        try await until { FileManager.default.fileExists(atPath: url.path) }
        let original = try Data(contentsOf: url)
        XCTAssertNotNil(OfflineLibrary.read(url))
        await value.refreshBootstrap()
        // Absence check: outlasts the shortened offline write delay three times over.
        try await Task.sleep(for: .milliseconds(600))
        XCTAssertEqual(try Data(contentsOf: url), original, "An unchanged poll rewrote the snapshot")
        _ = await value.signOut()
        XCTAssertFalse(FileManager.default.fileExists(atPath: url.path))
    }
    /// Before this, a relaunch from the offline library marked the cached draft ready before its saved send loaded,
    /// so a held Ask joined the sent copy, which then survived the send's acceptance as an editable draft.
    func testAnOfflineRelaunchKeepsHeldTextOffTheSentCopyUntilItsSendSettles() async throws {
        let server = NativeMockServer()
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let expiryKey = DeviceDefaults.expiry(server.origin)
        UserDefaults.standard.set(ISO8601DateFormatter().string(from: Date(timeIntervalSinceNow: 3600)), forKey: expiryKey)
        defer { try? FileManager.default.removeItem(at: root); UserDefaults.standard.removeObject(forKey: expiryKey); clean(server) }
        let value = try store(server)
        server.sendStatus = 503; await value.send()
        XCTAssertNotNil(value.pendings["bot"])
        XCTAssertFalse(value.sendingDraft, "After an uncertain answer the composer takes edits again, as on main and the web")
        value.queueAsk(AskRequest(botId: "bot", text: "What is for dinner?", scope: value.scope ?? "", at: Date()))
        await value.deliverAdditions()
        XCTAssertEqual(value.draft.text, "Send this")
        value.suspend()
        let bootstrap = try JSONDecoder().decode(Bootstrap.self, from: server.bootstrapData())
        let chat = try JSONDecoder().decode(Conversation.self, from: server.conversationData())
        OfflineLibrary(savedAt: Date(), bootstrap: bootstrap, conversations: ["bot": chat], selected: "bot")
            .write(OfflineLibrary.url(origin: server.origin.absoluteString, token: "synthetic-native-session", root: root))
        // Relaunch while the server cannot be reached: the roster comes from the device and the bootstrap read fails.
        server.setOffline(true)
        let launched = launchedStore(server, token: "synthetic-native-session"); launched.offlineLibraryRoot = root
        defer { launched.suspend() }
        await launched.restore(); await launched.deliverAdditions()
        XCTAssertTrue(launched.draftReady)
        XCTAssertNotNil(launched.pendings["bot"], "The saved send is back before the draft is ready")
        XCTAssertEqual(launched.draft.text, "Send this", "The sent copy stays exactly as sent")
        XCTAssertFalse(launched.sendingDraft, "A relaunch leaves it as the same session's uncertain answer does")
        XCTAssertEqual(launched.additions.map(\.text), ["What is for dinner?"])
        // Back online the send is accepted: its text clears and the question arrives alone.
        server.setOffline(false); server.answerSubmissions("accepted")
        await launched.refreshBootstrap(); await launched.reconcilePending(); await launched.deliverAdditions()
        XCTAssertNil(launched.pendings["bot"])
        XCTAssertEqual(launched.draft.text, "What is for dinner?")
        XCTAssertTrue(launched.additions.isEmpty)
    }

    /// Before this, a second Ask for another assistant opened its chat before the first one's text landed,
    /// leaving that text queued until it lapsed.
    func testAsksForTwoAssistantsInARowEachLandInTheirOwnDraft() async throws {
        let server = NativeMockServer(); server.addFamilyBot()
        let value = try store(server); defer { clean(server, value) }
        server.versionDrafts(); server.versionDrafts("family", text: "Milk", revision: 1)
        let scope = value.scope ?? ""
        value.queueAsk(AskRequest(botId: "family", text: "For the family", scope: scope, at: Date()))
        value.queueAsk(AskRequest(botId: "bot", text: "For the bot", scope: scope, at: Date()))
        await value.deliverAdditions()
        XCTAssertTrue(value.additions.isEmpty, "Neither question is left waiting")
        XCTAssertEqual(value.selectedBotId, "bot", "Each chat opens in turn, and the last one asked stays open")
        XCTAssertTrue(value.draft.text.hasSuffix("For the bot")); XCTAssertFalse(value.draft.text.contains("For the family"))
        let family: Draft? = value.read(value.key(.draft, "family"))
        XCTAssertEqual(family?.text, "Milk\n\nFor the family")
        value.suspend()
    }
    /// Before this, an Ask held by an unsettled send kept its chat as the drain's destination, so a later Ask for
    /// another assistant never opened, even after the first one lapsed.
    func testAHeldAskNeverKeepsAnotherAssistantsAskFromOpening() async throws {
        let server = NativeMockServer(); server.addFamilyBot()
        let value = try store(server); defer { clean(server, value) }
        server.versionDrafts(); server.versionDrafts("family", text: "Milk", revision: 1)
        let scope = value.scope ?? ""
        value.pendings["bot"] = PendingSubmission(requestId: "r1", botId: "bot", text: "Send this", attachments: [], reviewedInterruption: false)
        value.queueAsk(AskRequest(botId: "bot", text: "For the bot", scope: scope, at: Date()))
        await value.deliverAdditions()
        XCTAssertEqual(value.draft.text, "Send this", "Held behind its unsettled send")
        value.queueAsk(AskRequest(botId: "family", text: "For the family", scope: scope, at: Date()))
        await value.deliverAdditions()
        XCTAssertEqual(value.selectedBotId, "family")
        XCTAssertEqual(value.draft.text, "Milk\n\nFor the family")
        XCTAssertEqual(value.additions.map(\.text), ["For the bot"], "The first question waits for its own draft")
        // Its send settles and the person returns to it: the question lands there.
        value.pendings = [:]
        await value.select("bot"); await value.deliverAdditions()
        XCTAssertTrue(value.draft.text.hasSuffix("For the bot"), value.draft.text)
        XCTAssertTrue(value.additions.isEmpty)
        value.suspend()
    }

    /// Before this, an Ask that lapsed while its chat opened landed anyway, because expiry was checked only
    /// before the opening's reads.
    func testAnAskThatLapsesWhileItsChatOpensIsDropped() async throws {
        let server = NativeMockServer(); server.addFamilyBot()
        let value = try store(server); defer { clean(server, value) }
        server.versionDrafts("family", text: "Milk", revision: 1)
        let path = "/api/bots/family/draft"; server.holdNext(path)
        value.queueAsk(AskRequest(botId: "family", text: "Too late", scope: value.scope ?? "", at: Date().addingTimeInterval(0.5 - AskRequest.patience)))
        let delivering = Task { await value.deliverAdditions() }
        try await server.waitForHeld(path)
        // Timer: the Ask's last half second of patience runs out while the chat's read is held.
        try await Task.sleep(for: .milliseconds(700))
        server.release(path); await delivering.value
        await value.deliverAdditions()
        XCTAssertEqual(value.selectedBotId, "family")
        XCTAssertEqual(value.draft.text, "Milk")
        XCTAssertTrue(value.additions.isEmpty)
        value.suspend()
    }

    /// Before this, a reply or shared text queued after an Ask for the open chat landed ahead of it.
    func testTextFromEverySourceLandsInTheOrderItArrived() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        value.queueAsk(AskRequest(botId: "bot", text: "First", scope: value.scope ?? "", at: Date()))
        XCTAssertTrue(value.addNotificationReply("Second", botId: "bot", account: one))
        XCTAssertTrue(value.holdShared(share("Third", for: value), botId: "bot"))
        await value.deliverAdditions()
        XCTAssertEqual(value.draft.text, "Send this\n\nFirst\n\nSecond\n\nThird")
        XCTAssertTrue(value.additions.isEmpty)
        value.suspend()
    }

    /// Added again after the relaunch, the text joined the draft twice.
    func testASharedTextRetriedAfterARelaunchJoinsItsDraftOnce() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        let blocked = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try Data().write(to: blocked); defer { try? FileManager.default.removeItem(at: blocked) }
        // A send is unsettled, so the text waits in the queue. Saving the emptied share then fails.
        value.pendings["bot"] = PendingSubmission(requestId: "request", botId: "bot", text: "Send this", attachments: [], reviewedInterruption: false)
        let saved = share("Bring rope", for: value)
        var importing = saved
        XCTAssertThrowsError(try ShareInbox.transferText(&importing, hold: { value.holdShared($0, botId: "bot") }, save: { try ShareInbox.save($0, in: blocked) }))
        XCTAssertEqual(value.savedAdditions().map(\.text), ["Bring rope"])
        // The relaunch reads the share as last saved, text and all, and the person adds it again.
        let relaunched = try store(server)
        XCTAssertTrue(relaunched.sharedTextAdded(saved), "The share opens knowing its text was taken")
        var retry = saved
        XCTAssertTrue(try ShareInbox.transferText(&retry, hold: { relaunched.holdShared($0, botId: "bot") }, save: { _ in }))
        XCTAssertEqual(relaunched.savedAdditions().map(\.text), ["Bring rope"], "Taken again without queuing it twice")
        await relaunched.deliverAdditions()
        XCTAssertEqual(relaunched.draft.text, "Send this\n\nBring rope")
        let landed: Draft? = relaunched.read(relaunched.key(.draft, "bot"))
        XCTAssertEqual(landed?.text, "Send this\n\nBring rope", "The draft on this device has the text before the queue lets it go")
        XCTAssertTrue(relaunched.savedAdditions().isEmpty)
        relaunched.suspend()
        // Once it landed the queue is empty; a later relaunch still finds the share's receipt.
        let later = try store(server)
        XCTAssertTrue(later.sharedTextAdded(saved))
        XCTAssertTrue(later.holdShared(saved, botId: "bot"))
        XCTAssertTrue(later.savedAdditions().isEmpty)
        await later.deliverAdditions()
        XCTAssertEqual(later.draft.text, "Send this", "Nothing joins twice")
        // Another share with the same words, and new words typed into this one, are new text.
        XCTAssertTrue(later.holdShared(share("Bring rope", for: later), botId: "bot"))
        var edited = saved; edited.text = "And a lantern"
        XCTAssertFalse(later.sharedTextAdded(edited))
        XCTAssertTrue(later.holdShared(edited, botId: "bot"))
        await later.deliverAdditions()
        XCTAssertEqual(later.draft.text, "Send this\n\nBring rope\n\nAnd a lantern")
        // A share saved for another account is refused and never matches this account's receipts.
        var other = saved; other.scope = Data((server.origin.absoluteString + "|two").utf8).base64URLEncoded
        XCTAssertFalse(later.sharedTextAdded(other))
        XCTAssertFalse(later.holdShared(other, botId: "bot"))
        XCTAssertTrue(later.savedAdditions().isEmpty)
        // The first copy's send settles: the text it held was taken by the relaunch, so nothing is left to add.
        value.pendings["bot"] = nil
        await value.deliverAdditions()
        XCTAssertEqual(value.draft.text, "Send this")
        later.suspend()
    }

    func testOfflineRelaunchPreservesRecentChatOrderWhenEvicting() async throws {
        let botIds = ["alpha", "victor", "whiskey", "xray", "yankee", "zulu"]
        let offline = OSAllocatedUnfairLock(initialState: false)
        let server = FakeServer { request in
            if offline.withLock({ $0 }) { return .init(status: 503, body: #"{"error":"offline"}"#) }
            let path = request.url?.path ?? ""
            if path == "/api/bootstrap" {
                let bots = botIds.map { fixtureBot($0, model: "test") }
                return .init(body: minimalBootstrapJSON(bots: bots, capabilities: ["chat": Capability(supported: true)]))
            }
            if path.hasPrefix("/api/bots/"), path.hasSuffix("/conversation") {
                let botId = path.split(separator: "/")[2]
                return .init(body: #"{"botId":"\#(botId)","messages":[{"id":"m-\#(botId)","role":"assistant","text":"Hello from \#(botId)"}],"activity":{"state":"idle"},"approvals":[],"files":[],"draft":{"text":"","attachments":[]}}"#)
            }
            if path.hasPrefix("/api/bots/"), path.hasSuffix("/draft") {
                return .init(body: #"{"text":"","attachments":[]}"#)
            }
            return .init(body: "{}")
        }
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("recent-order-\(UUID().uuidString)", isDirectory: true)
        let suite = "recent-order-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        let expiryKey = DeviceDefaults.expiry(server.origin)
        UserDefaults.standard.set(ISO8601DateFormatter().string(from: Date(timeIntervalSinceNow: 3600)), forKey: expiryKey)
        defer {
            try? FileManager.default.removeItem(at: root)
            defaults.removePersistentDomain(forName: suite)
            UserDefaults.standard.removeObject(forKey: expiryKey)
            FakeExchange.remove(host: server.origin.host!)
        }

        let firstAPI = server.api(token: "tok-recent")
        let first = AppStore(host: server.origin.absoluteString, offlineLibraryRoot: root, widgetSnapshotURL: nil,
            makeClient: { _ in firstAPI }, hydrateBootSnapshot: false)
        first.serverAddress = ServerAddressStore(defaults: defaults, copy: nil)
        first.offlineWriteDelay = .milliseconds(50)
        await first.restore()
        // Open 5 chats in reverse alphabetical order: "zulu" is oldest used, "victor" is most recent.
        for id in ["zulu", "yankee", "xray", "whiskey", "victor"] {
            await first.select(id)
        }
        first.suspend()
        let url = OfflineLibrary.url(origin: server.origin.absoluteString, token: "tok-recent", root: root)
        // An earlier write holds fewer chats, so wait for the one with all five.
        try await until { OfflineLibrary.read(url)?.conversations.count == 5 }

        // Relaunch offline so OfflineLibrary restores recentChats, then go online and open a 6th chat.
        offline.withLock { $0 = true }
        let relaunchedAPI = server.api(token: "tok-recent")
        let relaunched = AppStore(host: server.origin.absoluteString, offlineLibraryRoot: root, widgetSnapshotURL: nil,
            makeClient: { _ in relaunchedAPI }, hydrateBootSnapshot: false)
        relaunched.serverAddress = ServerAddressStore(defaults: defaults, copy: nil)
        defer { relaunched.suspend() }
        await relaunched.restore()
        offline.withLock { $0 = false }
        await relaunched.select("alpha")

        XCTAssertNil(relaunched.conversationCache["zulu"], "Oldest used chat must be evicted first")
        XCTAssertNotNil(relaunched.conversationCache["victor"], "Most recently used chat must stay cached")
        XCTAssertNotNil(relaunched.conversationCache["alpha"])
    }

    func testAbsorbingPrefetchedConversationReusesETagUnlessInflightWasMerged() async throws {
        let etag = "W/\"prefetch-etag-1\""
        let payload = Data(#"{"botId":"family","messages":[{"id":"pref-1","role":"assistant","text":"Prefetched reply"}],"activity":{"state":"idle"},"approvals":[],"files":[],"draft":{"text":"","attachments":[]}}"#.utf8)
        let seenIfNoneMatch = OSAllocatedUnfairLock(initialState: [String?]())
        let server = FakeServer { request in
            let path = request.url?.path ?? ""
            if path == "/api/bots/family/conversation" {
                let header = request.value(forHTTPHeaderField: "If-None-Match")
                seenIfNoneMatch.withLock { $0.append(header) }
                if header == etag {
                    return .init(status: 304, body: "", headers: ["ETag": etag])
                }
                return .init(status: 200, body: String(decoding: payload, as: UTF8.self), headers: ["ETag": etag])
            }
            if path == "/api/bots/family/draft" {
                return .init(body: #"{"text":"","attachments":[]}"#)
            }
            return .init(body: "{}")
        }
        let prefetchRoot = FileManager.default.temporaryDirectory.appendingPathComponent("prefetch-etag-\(UUID().uuidString)", isDirectory: true)
        defer {
            try? FileManager.default.removeItem(at: prefetchRoot)
            FakeExchange.remove(host: server.origin.host!)
        }

        let value = AppStore(host: server.origin.absoluteString, widgetSnapshotURL: nil, hydrateBootSnapshot: false)
        value.api = server.api(token: "tok-etag")
        value.prefetchRoot = prefetchRoot
        let bots = [fixtureBot("bot", model: "test"), fixtureBot("family", model: "test")]
        value.bootstrap = try minimalBootstrap(bots: bots, capabilities: ["chat": Capability(supported: true)])
        value.selectedBotId = "bot"
        defer { value.suspend() }

        let account = NotificationActions.accountMarker("one")
        let entry = PrefetchedConversation(botId: "family", account: account, fetchedAt: Date(), etag: etag, payload: payload)
        XCTAssertTrue(NotificationPrefetchStore.save(entry, root: prefetchRoot))

        // Absorb staged copy and open the chat: request carries If-None-Match and 304 leaves messages in place.
        XCTAssertTrue(value.absorbPrefetchedConversations(only: "family"))
        await value.select("family")
        XCTAssertEqual(seenIfNoneMatch.withLock { $0 }.last ?? nil, etag)
        XCTAssertEqual(value.conversation?.messages.map(\.text), ["Prefetched reply"])

        // When an in-flight turn is merged into the absorbed copy, no tag is recorded or sent.
        let activePayload = Data(#"{"botId":"family","messages":[{"id":"pref-1","role":"assistant","text":"Prefetched reply"}],"activity":{"state":"thinking","runId":"r1"},"approvals":[],"files":[],"draft":{"text":"","attachments":[]}}"#.utf8)
        let newerEntry = PrefetchedConversation(botId: "family", account: account, fetchedAt: Date().addingTimeInterval(5), etag: etag, payload: activePayload)
        XCTAssertTrue(NotificationPrefetchStore.save(newerEntry, root: prefetchRoot))
        value.latestInflight = Inflight(botId: "family", message: Message(id: "live-inflight", role: "assistant", text: "Streaming..."), activity: Activity(state: .thinking, runId: "r1"), toolCalls: [])
        XCTAssertTrue(value.absorbPrefetchedConversations(only: "family"))
        XCTAssertEqual(value.conversation?.messages.last?.text, "Streaming...")
        XCTAssertNil(value.appliedConversationTags["family"])
        value.latestInflight = nil
        await value.refreshConversation()
        XCTAssertNil(seenIfNoneMatch.withLock { $0 }.last ?? nil)
    }
}
