import os
import XCTest
import UserNotifications
import Foundation
@testable import AgentInterface

@MainActor final class SessionAccountContractTests: NativeContractTestCase {
    func testSignOutChecksOtherChatsForLocalOnlyChanges() throws {
        let server = NativeMockServer(), value = try store(server)
        defer { clean(server, value) }
        let draftKey = try XCTUnwrap(value.key(.draft, "other"))
        let formKey = try XCTUnwrap(value.key(.formReply, "other.message.form"))
        defer {
            UserDefaults.standard.removeObject(forKey: draftKey)
            UserDefaults.standard.removeObject(forKey: formKey)
        }
        value.save(Draft(text: "Saved", dirty: false), draftKey)
        value.save(SavedFormReply(attempt: 0, answers: [:], state: "sent"), formKey)
        XCTAssertFalse(value.hasLocalSignOutWork())
        value.save(SavedFormReply(attempt: 1, answers: [:], state: "checking"), formKey)
        XCTAssertTrue(value.hasLocalSignOutWork())
        UserDefaults.standard.removeObject(forKey: formKey)
        value.save(Draft(text: "Only here", dirty: true), draftKey)
        XCTAssertTrue(value.hasLocalSignOutWork())
    }

    func testAnExpiredSignInRemovesTheNotificationsStillOnScreen() throws {
        let server = NativeMockServer(), value = try store(server)
        let original = BackgroundRefresh.clearDelivered
        defer { clean(server, value); BackgroundRefresh.clearDelivered = original }
        var cleared = 0
        BackgroundRefresh.clearDelivered = { cleared += 1 }
        value.expireSession(message: "Sign in again.", serverEnded: true)
        XCTAssertEqual(cleared, 1)
    }

    func testUncertainLogoutOnlyClearsTheSessionAfterConfirmedExpiry() async throws {
        let server = NativeMockServer(), value = try store(server)
        defer { clean(server, value) }
        server.failLogout(status: 503, code: "CONNECTION_UNAVAILABLE")
        server.failBootstrap(status: 503)
        let unknown = await value.signOut()
        XCTAssertFalse(unknown)
        XCTAssertEqual(value.api?.token, "synthetic-native-session")
        XCTAssertEqual(value.error, "Couldn’t confirm sign-out. Reconnect and try again.")
        server.failBootstrap(status: 200)
        let active = await value.signOut()
        XCTAssertFalse(active)
        XCTAssertEqual(value.error, "You’re still signed in. Try again.")
        server.failBootstrap(status: 401, code: "session_expired")
        let ended = await value.signOut()
        XCTAssertTrue(ended)
        XCTAssertNil(value.bootstrap)
        XCTAssertNil(value.api?.token)
    }

    /// Issue #460: until another member's account loads, nothing of the last member's can be saved
    /// to the server under the new member's token.
    func testAnotherMemberSigningInWritesNothingOfTheLastMembersUnderTheirToken() async throws {
        let server = NativeMockServer(signIn: true), value = try await expiredWithUnsavedWork(server)
        defer { clean(server, value); forgetSignIn(server) }
        server.user = "two"; server.hold("/api/bootstrap")
        let signIn = Task { await value.signIn() }
        try await server.waitForHeld("/api/bootstrap")
        // What can run before member two's account loads: Retry in Settings, a typing pause or
        // leaving the app, a queued file, Retry on the unconfirmed send and the reading position.
        if value.preferencesSaveFailed, let draft = value.preferencesDraft { value.queuePreferences(draft, changed: []) }
        value.flushDraft()
        await value.uploads.drain()
        if let pendingId = value.pending?.requestId {
            await value.retryPending(requestId: pendingId, botId: value.pending?.botId ?? "bot")
        }
        if let place = value.readPlace("message-one", in: "bot") { value.markRead(place) }
        server.release("/api/bootstrap"); await signIn.value
        XCTAssertEqual(value.bootstrap?.user.id, "two"); XCTAssertFalse(value.sessionExpired)
        // Absence: the saves above run in their own tasks, so give any that started time to arrive.
        try await Task.sleep(for: .milliseconds(300))
        let asTwo = server.requests.filter { $0.value(forHTTPHeaderField: "Authorization") == "Bearer replacement-session" }
        let preferences = asTwo.filter { $0.url?.path == "/api/preferences" }.compactMap { FakeExchange.body($0).flatMap { String(data: $0, encoding: .utf8) } }
        XCTAssertEqual(preferences, [], "Member one's dark theme must not be saved to member two's account")
        XCTAssertEqual(asTwo.filter { $0.httpMethod != "GET" }.map { "\($0.httpMethod ?? "") \($0.url?.path ?? "")" }, [],
                       "Member two did nothing, so nothing is written as them")
        XCTAssertFalse(value.preferencesSaveFailed); XCTAssertNil(value.preferencesDraft)
        XCTAssertTrue(value.uploads.items.isEmpty); XCTAssertTrue(value.pendings.isEmpty)
        // Member one's draft stays on this device for when they sign in again.
        let oneScope = AppStore.scope(server: server.origin, userId: "one")
        let saved = try XCTUnwrap(UserDefaults.standard.data(forKey: "native.\(oneScope).draft.bot"))
        XCTAssertEqual(try JSONDecoder().decode(Draft.self, from: saved).text, "Send this")
    }

    /// A Calendar and Reminders snapshot started for an assistant member one does not have open uploads
    /// nothing once member two signs in, though its draft read answers after the switch.
    func testASnapshotStartedBeforeAnotherMemberSignsInUploadsNothing() async throws {
        let server = NativeMockServer(signIn: true); server.addFamilyBot()
        let value = try store(server); defer { clean(server, value); forgetSignIn(server) }
        let draft = "/api/bots/family/draft"; server.hold(draft)
        let attach = Task { () -> Error? in
            do { try await value.attachAppleSnapshot(Data("Member one's calendar".utf8), botId: "family"); return nil } catch { return error }
        }
        try await server.waitForHeld(draft)
        try await expireSoon(value)
        server.user = "two"; await value.signIn()
        XCTAssertEqual(value.bootstrap?.user.id, "two")
        server.release(draft)
        let failure = await attach.value
        XCTAssertNotNil(failure, "The snapshot stops once its account is gone")
        XCTAssertEqual(server.requests.filter { $0.url?.path == "/api/bots/family/uploads" }.map { $0.value(forHTTPHeaderField: "Authorization") ?? "none" }, [],
                       "Member one's calendar reaches no account")
    }

    /// Presence reports queued for member one go nowhere once member two signs in. The server records a
    /// presence report as a read for whoever sends it.
    func testPresenceQueuedForTheLastMemberIsNotSentAfterAnotherSignsIn() async throws {
        let server = NativeMockServer(signIn: true); server.addFamilyBot()
        let value = try store(server); defer { clean(server, value); forgetSignIn(server) }
        let path = "/api/bots/bot/presence"; server.holdNext(path)
        value.viewing("bot")
        try await server.waitForHeld(path)
        // Opening another chat queues "left" for this one and "active" for that one behind the held report.
        value.viewing("family")
        try await expireSoon(value)
        server.user = "two"; await value.signIn()
        let switched = try XCTUnwrap(server.requests.firstIndex { $0.url?.path == "/api/auth/native/exchange" })
        server.release(path)
        await value.presenceReports?.value
        let late = server.requests[(switched + 1)...].filter { $0.url?.path.hasSuffix("/presence") == true }
        XCTAssertEqual(late.map { "\($0.url?.path ?? "") \($0.value(forHTTPHeaderField: "Authorization") ?? "none")" }, [],
                       "No presence goes out after the switch, under either token")
    }

    /// A sign-out whose answer arrives after another member signed in leaves the new session.
    func testASignOutAnsweredAfterAnotherMemberSignsInLeavesTheirSession() async throws {
        let server = NativeMockServer(signIn: true), value = try store(server); defer { clean(server, value); forgetSignIn(server) }
        try await expireSoon(value)
        let path = "/api/auth/logout"; server.holdNext(path)
        let signOut = Task { await value.signOut() }
        try await server.waitForHeld(path)
        server.user = "two"; await value.signIn()
        XCTAssertEqual(value.bootstrap?.user.id, "two")
        server.release(path)
        let signedOut = await signOut.value
        XCTAssertFalse(signedOut, "The sign-out's session was already gone")
        XCTAssertEqual(value.api?.token, "replacement-session")
        XCTAssertEqual(SecureToken.read(host: server.origin.absoluteString), "replacement-session")
        XCTAssertEqual(value.bootstrap?.user.id, "two"); XCTAssertFalse(value.sessionExpired)
    }

    /// An expiry answered to a save sent under the last token does not expire the same member's new sign-in.
    func testALateExpiryFromTheLastSignInLeavesTheSameMembersNewOne() async throws {
        let server = NativeMockServer(signIn: true), value = try store(server); defer { clean(server, value); forgetSignIn(server) }
        let path = "/api/preferences"; server.hold(path)
        var dark = try XCTUnwrap(value.bootstrap?.preferences); dark.theme = "dark"
        let save = Task { await value.setPreferences(dark) }
        try await server.waitForHeld(path)
        try await expireSoon(value)
        await value.signIn()
        XCTAssertEqual(value.api?.token, "replacement-session"); XCTAssertFalse(value.sessionExpired)
        server.answerHeld(path, status: 401, code: "session_expired")
        _ = await save.value
        XCTAssertEqual(value.api?.token, "replacement-session", "The old token's expiry is not the new one's")
        XCTAssertEqual(SecureToken.read(host: server.origin.absoluteString), "replacement-session")
        XCTAssertFalse(value.sessionExpired)
        XCTAssertFalse(server.requests.contains { $0.url?.path == "/api/auth/logout" }, "The same member's session is not ended")
    }

    /// Another member's sign-in ends the last member's session while its token still works, before the new
    /// token sends anything. Ending the session also removes the last member's push registration.
    func testAnotherMembersSignInEndsTheLastMembersSessionFirst() async throws {
        let server = NativeMockServer(signIn: true), value = try store(server); defer { clean(server, value); forgetSignIn(server) }
        try await expireSoon(value)
        server.user = "two"; await value.signIn()
        let requests = server.requests
        let ends = requests.filter { $0.url?.path == "/api/auth/logout" }.map { $0.value(forHTTPHeaderField: "Authorization") ?? "none" }
        XCTAssertEqual(ends, ["Bearer synthetic-native-session"])
        let end = try XCTUnwrap(requests.firstIndex { $0.url?.path == "/api/auth/logout" })
        let first = try XCTUnwrap(requests.firstIndex { $0.value(forHTTPHeaderField: "Authorization") == "Bearer replacement-session" })
        XCTAssertLessThan(end, first)
        // Every request that names a sign-in: member one's up to and with the logout, member two's from then on.
        let tokens = requests.map { $0.value(forHTTPHeaderField: "Authorization") }
        XCTAssertEqual(Set(tokens[...end].compactMap { $0 }), ["Bearer synthetic-native-session"])
        XCTAssertEqual(Set(tokens[(end + 1)...].compactMap { $0 }), ["Bearer replacement-session"])
    }

    /// The assistant settings save, between two of its steps when member two signs in: the household is reachable
    /// and the gate lets the next step through, but its client is gone, so it goes out under neither token.
    func testTheLaterStepsOfASettingsSaveStopWhenAnotherMemberSignsIn() async throws {
        let server = NativeMockServer(signIn: true), value = try store(server); defer { clean(server, value); forgetSignIn(server) }
        var steps: [String] = []
        do {
            try await value.householdSave { save in
                let _: EmptyResponse = try await save.api.write("/bots/bot", ["name": "Member one's name"], method: "PATCH")
                steps.append("name")
                try await self.expireSoon(value)
                server.user = "two"; await value.signIn()
                XCTAssertEqual(value.bootstrap?.user.id, "two"); XCTAssertTrue(value.householdReachable)
                try await save.perform("/bots/bot/skills", ["ids": ["one"]], method: "PUT")
                steps.append("skills")
            }
            XCTFail("The save must stop")
        } catch { XCTAssertTrue(error is CancellationError, "\(error)") }
        XCTAssertEqual(steps, ["name"])
        XCTAssertEqual(server.requestCount("/api/bots/bot/skills"), 0)
    }

    /// A recording made by member one, still being read on the device when member two signs in, is not sent to the
    /// server when the device finds no words. No view is there to cancel it.
    func testARecordingStillBeingReadWhenAnotherMemberSignsInIsNotSent() async throws {
        let server = NativeMockServer(signIn: true), value = try store(server); defer { clean(server, value); forgetSignIn(server) }
        let voice = VoiceController()
        let (gate, finished) = AsyncStream.makeStream(of: Void.self)
        voice.api = value.api; voice.botId = "bot"
        let (reading, began) = AsyncStream.makeStream(of: Void.self)
        voice.localTranscriber = LocalTranscriber { _ in began.yield(); for await _ in gate { break }; return "" }
        voice.transcribe(Data("Member one's words".utf8))
        XCTAssertEqual(voice.state, .transcribing)
        for await _ in reading { break }
        try await expireSoon(value)
        server.user = "two"; await value.signIn()
        finished.yield(); finished.finish()
        try await until { voice.state == .idle }
        XCTAssertEqual(server.requestCount("/api/bots/bot/voice/transcribe"), 0)
    }

    /// A preferences save left over from member one never holds back member two's reads.
    func testASaveLeftFromTheLastAccountNeverHoldsBackTheNextAccountsPreferences() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        let path = "/api/preferences"; server.hold(path)
        var dark = try XCTUnwrap(value.bootstrap?.preferences); dark.theme = "dark"
        let save = Task { await value.setPreferences(dark) }
        try await server.waitForHeld(path)
        server.user = "two"; await value.refreshBootstrap()
        XCTAssertEqual(value.bootstrap?.user.id, "two")
        server.theme = "light"; await value.refreshBootstrap()
        XCTAssertEqual(value.bootstrap?.preferences.theme, "light", "Member two's change from another device arrives")
        server.answerHeld(path, status: 503, code: nil)
        _ = await save.value
        server.theme = "dark"; await value.refreshBootstrap()
        XCTAssertEqual(value.bootstrap?.preferences.theme, "dark", "It settled in member one's count, not member two's")
    }

    /// Once another member signs in, before their account loads, every stored property of the store matches a
    /// store where only that member signed in. A property this test never sets for member one matches whatever
    /// the switch does, so a property missing from `knownState` fails here until someone decides.
    func testAnotherMembersSignInKeepsNothingOfTheLastMember() async throws {
        let server = NativeMockServer(signIn: true), value = try await expiredWithUnsavedWork(server)
        let other = NativeMockServer(signIn: true), fresh = AppStore()
        defer { clean(server, value); forgetSignIn(server); clean(other, fresh); forgetSignIn(other) }
        // More of member one's state, in properties the switch must clear.
        value.brainDumpDrafts["bot", default: BrainDumpDraft()].notes = "Member one's private notes"
        value.leftBotId = "family"; value.deletedBotId = "family"
        value.notice = "Member one's notice"; value.earlierFilesFailure = "Member one's failure"
        value.openedFile = PreviewFile(url: FileManager.default.temporaryDirectory.appendingPathComponent("one.txt"))
        value.searchRequest = UUID(); value.savedRequest = UUID(); value.savedItemRequest = "saved-one"; value.openGroupRoomId = "room-one"
        value.automationsRequest = UUID(); value.outputsRequest = UUID(); value.listsRequest = UUID()
        value.todayRequest = UUID(); value.homeRequest = UUID()
        value.modelAccountsRequested = true
        // What the notification extension staged for member one. Its process reads the new token as soon as it is saved,
        // so both must be gone by then.
        let staged = FileManager.default.temporaryDirectory.appendingPathComponent("prefetch-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: staged) }
        let marker = NotificationActions.accountMarker("one")
        value.prefetchRoot = staged; fresh.prefetchRoot = staged
        var whenSaved: (config: NotificationPrefetchConfig?, chats: Int)?
        value.saveToken = { token, host in
            whenSaved = (NotificationPrefetchStore.readConfig(root: staged), NotificationPrefetchStore.readAll(account: marker, root: staged).count)
            try SecureToken.save(token, host: host)
        }
        NotificationPrefetchStore.writeConfig(NotificationPrefetchConfig(origin: server.origin.absoluteString, account: marker), root: staged)
        NotificationPrefetchStore.save(PrefetchedConversation(botId: "bot", account: marker, fetchedAt: Date(), etag: nil, payload: server.conversationData()), root: staged)
        XCTAssertNotNil(NotificationPrefetchStore.readConfig(root: staged)); XCTAssertEqual(NotificationPrefetchStore.readAll(account: marker, root: staged).count, 1)
        value.interruptionReviewed = true; value.stayHome = true; value.failures = 3; value.preferencesNotice = "Member one's notice"
        value.recentChats = ["bot"]; value.historyStarts = ["bot": "message-one"]; value.chatReadAt = ["bot": .now]
        value.conversationCache["bot"] = value.conversation; value.conversationCapturedAt = ["bot": Date()]
        value.setCachedModelCatalog(ModelCatalog(providers: []), botId: "bot", scopeAll: true)
        value.setCachedInferenceSettings(InferenceSettings(reasoning: "high", speed: "fast"), botId: "bot")
        value.conversationRefreshedAt = .now
        value.conversationRefreshStartedAt = .now
        value.conversationRefreshBotId = "bot"
        value.bootSnapshotHydrated = true
        value.appliedConversationTags = ["bot": "\"member-one-tag\""]
        value.voiceRecordingURLs = ["member-one": (token: "one-token", url: FileManager.default.temporaryDirectory.appendingPathComponent("one.m4a"))]
        value.publishedSurfaces.prefetch = NotificationPrefetchConfig(origin: server.origin.absoluteString, account: marker)
        value.leftForBackground = true
        value.lastRosterDigest = "member-one-digest"
        value.rosterStreamLive = true; value.rosterStreamHeardAt = .now
        value.bootstrapNoticeRefreshAgain = value.generation; value.groupsNoticeRefreshAgain = value.generation
        value.unwellBootstrapCount = 2
        value.toolCallDetails = ToolCallDetailCache(generation: value.generation, whole: [.init(botId: "bot", messageId: "m1", callId: "c1"): ToolCall(id: "c1", name: "read_file", status: "completed")])
        value.streamPingInterval = .seconds(10)
        value.unconfirmedDepartures = ["gone": Bot(id: "gone", name: "Gone", model: "m", shared: true, activity: .idle)]
        value.rosterFromCache = true; value.staleRosterSince = .now; value.bootstrapAnswered = true; value.everConnected = true
        value.draftSaveFailures = ["bot": 2]; value.draftRetryAt = ["bot": .now]; value.readFailures = 2; value.readFailedFor = "bot"; value.connectionNews = "Member one's loss"; value.announcedRecoveries = 1
        let memberOneTurn = TurnEvent(
            botId: "bot",
            version: "boot-one:1:2",
            messages: [Message(id: "u1", role: "user", text: "One")],
            message: Message(id: "sid-inflight", role: "assistant", text: "Live one"),
            activity: Activity(state: .thinking, runId: "run-one"),
            toolCalls: []
        )
        value.conversationBoot = "boot-one"
        value.heldTurn = memberOneTurn
        value.pendingTurn = PendingTurn(turn: memberOneTurn, ask: 1)
        server.user = "two"; server.hold("/api/bootstrap")
        let switching = Task { await value.signIn() }
        try await server.waitForHeld("/api/bootstrap")
        let moment = try XCTUnwrap(whenSaved)
        XCTAssertNil(moment.config, "Member one's config would pair with member two's token"); XCTAssertEqual(moment.chats, 0)
        XCTAssertNil(NotificationPrefetchStore.readConfig(root: staged))
        XCTAssertEqual(NotificationPrefetchStore.readAll(account: marker, root: staged).map(\.botId), [])
        other.user = "two"; other.hold("/api/bootstrap")
        let api = client(other); api.token = nil; fresh.api = api
        let signing = Task { await fresh.signIn() }
        try await other.waitForHeld("/api/bootstrap")
        // Kept on purpose: chat screens the views count, haptic and keyboard events, and request counters,
        // which only grow so that an answer to an older request is never taken for a newer one.
        let kept: Set<String> = ["conversationScreens", "haptic", "hapticCount", "commandCount", "bootstrapReads", "appliedBootstrapRead",
            "conversationReadAsks", "conversationReads", "appliedConversationRead", "conversationRefreshes", "openRequests", "selections", "accountUsageGeneration", "windowGeneration",
            "computerEpoch", "announcements", "preferencesEditEpoch", "queueNotices",
            // Whether a reader for stream notices is running; it clears these itself and checks each notice's session.
            "bootstrapNoticeRefreshing", "groupsNoticeRefreshing",
            // The device's: where the server is and whether it has been unlocked since it restarted.
            "awaitingUnlock", "serverAddress", "signInAccess", "draftSaveDelay"]
        let mine = Self.storedState(value), theirs = Self.storedState(fresh)
        let left = mine.keys.filter { !kept.contains($0) && mine[$0] != theirs[$0] }.sorted()
        XCTAssertEqual(left, [], left.map { "\($0): \(mine[$0] ?? "") instead of \(theirs[$0] ?? "")" }.joined(separator: "; "))
        XCTAssertGreaterThan(mine.count, 50, "The store's properties are readable")
        XCTAssertEqual(Set(mine.keys).subtracting(Self.knownState).sorted(), [],
            "New state on the store. If an account owns it, set it for member one above and clear it in resetAccountContent; "
                + "if the device owns it, name it in `kept`. Then add it to `knownState`.")
        server.release("/api/bootstrap"); other.release("/api/bootstrap")
        await switching.value; await signing.value
    }
    /// Every stored property decided on so far, computed ones included, which do no harm here.
    private static let knownState = Set("""
        accountUsage accountUsageGeneration accountUsageReadAt active activity activityHeld activityRowShown additions
        additionsAgain additionsDrain announce announcedRecoveries announcements api appOutage appUnavailable
        appliedBootstrapRead appliedBootstrapTag appliedConversationRead appliedConversationTags attentionScrollRequest
        automationsRequest authConfig authSession awaitingDesktopCleanup awaitingUnlock serverAddress signInAccess queueNotices bootSnapshotHydrated bootstrap bootstrapAnswered bootstrapReads
        bootstrapRefreshStartedAt bootstrapRefreshedAt bootstrapRefreshing bot brainDumpDrafts
        cachedArtifacts cachedChats canSend chatCovers chatOutage chatReadAt chatReadFailed commandCount computerEpoch
        computerStatus computerWrites confirmingIdentity connected connectionError connectionNews conversation
        conversationBoot conversationCache conversationCapturedAt conversationReadAsks conversationReads
        conversationReadsInFlight conversationRefreshAgain conversationRefreshBotId conversationRefreshStartedAt
        conversationRefreshedAt conversationRefreshes
        conversationRefreshing conversationRequest conversationScreens date deletedBotId
        desktopCleanup desktopCleanupWait deviceNotifications deviceOffline dismissedPolls draft draftBackgroundTask
        draftPersistTask draftReady draftRetryAt draftRevisions draftSaveDelay draftSaveFailures draftSavesInFlight draftSeqs draftTask
        earlierFileCache earlierFilesFailure earlyAdditions echoDeadline echoTimer echoes error eventBotId eventTask
        everConnected failures fileTask focus focusedMessage generation groupCatalog groupLoadId groupNoticeScope
        haptic hapticCount heldTurn historyStarts homeRequest host inferenceSettingsCache inferenceSettingsInflight interruptionReviewed keyboardCommand knownBots
        lastRosterDigest latestInflight leftBotId listedActivity listenRequest listsRequest loading loadingEarlier loadingEarlierFiles makeClient modelAccountsRequested modelCatalogCache modelCatalogInflight
        notice now offlineLibraryRoot offlineSavedAt offlineWriteDelay offlineWriter openComputer openGroupRoomId openRequests
        openTerminal outputsRequest openedFile openingBotId outageDeadline outagePause outageTimer ownRows ownSends pending
        pendingTurn pendings pollTask preferenceSaves preferencesDraft preferencesFailureMessage preferencesNotice
        preferencesSaveFailed preferencesSaving prefetchAgain prefetchRoot prefetchRun prefetchTask presenceBeat
        presenceReports presenceScope queuedChoices queuedPreferences readFailedFor readFailures readHere readRetry
        readRetryPause receipt receipts recentChats removeDeliveredChats renewalAttemptedAt replyAnnouncement replyFiles
        replyWatch requestedWindow restoredRosterAt restoring resyncPause retryAttempt retryCheckDelays retryCheckKey
        retryChecks revokeWait rosterFromCache rosterTask routineResult savedRequest savedItemRequest scheduledDraftSave scope searchFocusPending searchRequest
        selectedBotId selectionGeneration selections senderAvatars sending sendingRequests sessionExpired signingIn
        spotlight staleRosterSince stayHome streamHeardAt streamPingInterval submissionChecks suspended todayRequest transcript turns
        draftRetryTasks preferencesEditEpoch preferencesSync submissions unconfirmedDepartures uploads viewingBotId widgetSnapshotURL windowGeneration uploads.items
        waitingPlaceholder pendingDecisionCount lastVisibleMessageId hasConversation conversationBotId earlierCount
        conversationSessionId lastMessageId transcriptIsEmpty transcriptMessageCount attention confirmations
        voiceRecordingURLs conversationChangeChecked liveCoalescing liveFlush
        bootstrapNoticeRefreshAgain bootstrapNoticeRefreshing colorScheme groupsNoticeRefreshAgain groupsNoticeRefreshing rosterStreamHeardAt unwellBootstrapCount
        hydratingBootSnapshot leftForBackground publishedSurfaces routineAlarmRefresh rosterStreamLive toolCallDetails
        """.split(whereSeparator: \.isWhitespace).map(String.init))
    /// Each stored property of the store as text. Tasks and closures are handles, not state. Identities, clocks
    /// and dates differ between any two stores, so for those only whether one is set counts.
    private static func storedState(_ store: AppStore) -> [String: String] {
        var state: [String: String] = [:]
        for child in Mirror(reflecting: store).children {
            guard var label = child.label, !label.hasPrefix("_$") else { continue }
            if label.hasPrefix("_") { label.removeFirst() }
            let type = String(reflecting: Swift.type(of: child.value))
            if type.contains("Task<") || type.contains("->") { continue }
            var text = String(reflecting: child.value)
            if ["UUID", "Instant", "Date"].contains(where: { type.contains($0) }) { text = ["nil", "[:]", "[]"].contains(text) ? text : "set" }
            state[label] = text
        }
        state["uploads.items"] = String(reflecting: store.uploads.items.map(\.name))
        return state
    }

    func testTheSameMemberSigningBackInKeepsTheirDraftAndFailedSave() async throws {
        let server = NativeMockServer(signIn: true), value = try await expiredWithUnsavedWork(server)
        defer { clean(server, value); forgetSignIn(server) }
        await value.signIn()
        XCTAssertEqual(value.bootstrap?.user.id, "one"); XCTAssertFalse(value.sessionExpired)
        XCTAssertTrue(value.preferencesSaveFailed); XCTAssertEqual(value.preferencesDraft?.theme, "dark")
        XCTAssertEqual(value.selectedBotId, "bot"); XCTAssertEqual(value.draft.text, "Send this")
        XCTAssertEqual(value.pendings["bot"]?.requestId, "one-send")
        XCTAssertEqual(value.uploads.items.map(\.name), ["one.txt"])
    }

    /// A bootstrap read that sampled the preferences before a save cannot put the older ones back, as
    /// on the web (`preferenceQueue`'s `mark` and `fresh`). The rest of that read still applies, and
    /// the next read brings another device's change, even one that matches the held read's body.
    func testABootstrapReadThatOverlappedASaveKeepsTheSavedPreferences() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        server.serveETags(); server.hold("/api/bootstrap")
        let read = Task { await value.refreshBootstrap() }
        try await server.waitForHeld("/api/bootstrap")
        var dark = try XCTUnwrap(value.bootstrap?.preferences); dark.theme = "dark"
        let saved = await value.setPreferences(dark)
        XCTAssertTrue(saved); XCTAssertEqual(value.bootstrap?.preferences.theme, "dark")
        // The mock never stores a save, so the held read answers with the theme from before it.
        server.addFamilyBot(); server.release("/api/bootstrap"); await read.value
        XCTAssertEqual(value.bootstrap?.preferences.theme, "dark", "The read sampled the preferences before the save")
        XCTAssertEqual(value.bootstrap?.bots.map(\.id), ["bot", "family"], "The rest of the read still applies")
        // Another device then chooses the system theme again, which gives the held read's exact body.
        await value.refreshBootstrap()
        XCTAssertEqual(value.bootstrap?.preferences.theme, "system", "A clean read brings in another device's change")
    }

    func testDelayedSendAndReviewedRetryCannotClearAnotherPersonsDraft() async throws {
        for retry in [false, true] {
            let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
            let retryId = retry ? UUID().uuidString : nil
            if let retryId { value.pending = PendingSubmission(requestId: retryId, botId: "bot", text: "Send this", attachments: [], reviewedInterruption: false) }
            let path = "/api/bots/bot/messages"; server.hold(path)
            let operation = Task {
                if let retryId { await value.retryPending(requestId: retryId, botId: "bot") }
                else { await value.send() }
            }
            try await server.waitForHeld(path)
            server.user = "two"; await value.refreshBootstrap()
            XCTAssertEqual(value.bootstrap?.user.id, "two")
            XCTAssertFalse(value.sending, "An old identity's delayed submission must not block the new person")
            server.release(path); await operation.value
            XCTAssertEqual(value.draft.text, "server draft for two"); XCTAssertNil(value.pending); XCTAssertNil(value.receipt)
        }
    }

    func testOnlyTheServersSessionExpiredCodeSignsThePersonOut() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        server.failBootstrap(status: 401)
        await value.refreshBootstrap()
        XCTAssertEqual(value.api?.token, "synthetic-native-session")
        XCTAssertFalse(value.sessionExpired); XCTAssertEqual(value.error, "Sign in required")
        server.failBootstrap(status: 401, code: "other_failure")
        await value.refreshBootstrap()
        XCTAssertEqual(value.api?.token, "synthetic-native-session"); XCTAssertFalse(value.sessionExpired)
        server.failBootstrap(status: 403, code: "session_expired")
        await value.refreshBootstrap()
        XCTAssertFalse(value.sessionExpired, "The code only counts on a 401")
        server.failBootstrap(status: 401, code: "session_expired")
        await value.refreshBootstrap()
        XCTAssertNil(value.api?.token); XCTAssertTrue(value.sessionExpired)
    }

    func testStoredSignInOpensWithoutAuthConfigAndRetriesAfterAnOutage() async throws {
        let server = NativeMockServer(), value = launchedStore(server, token: "synthetic-native-session"); defer { clean(server, value) }
        server.failAuthConfig(); server.setOffline(true)
        await value.restore(); value.suspend()
        XCTAssertNotNil(value.api); XCTAssertNil(value.bootstrap); XCTAssertNotNil(value.error)
        XCTAssertEqual(server.requestCount("/api/auth/config"), 0, "A stored sign-in must not depend on auth config")
        server.setOffline(false)
        await value.resume(); value.suspend()
        XCTAssertEqual(value.bootstrap?.user.id, "one"); XCTAssertEqual(value.selectedBotId, "bot")
        XCTAssertNil(value.error); XCTAssertFalse(value.restoring)
        XCTAssertEqual(server.requestCount("/api/auth/config"), 0)
    }

    func testUnknownSubmissionStatusKeepsTheUnconfirmedSend() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        server.sendStatus = 503
        await value.send()
        let pending = value.pending
        XCTAssertNotNil(pending)
        server.answerSubmissions("future-status")
        await value.reconcilePending()
        XCTAssertEqual(value.pending?.requestId, pending?.requestId)
    }

    func testSuspendedStoreCannotRestartPollingUntilResume() throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        value.suspend()
        value.startPolling()
        XCTAssertTrue(value.suspended)
        XCTAssertNil(value.pollTask)
    }

    /// A registration refused because another member's session still holds the device asks again, once that
    /// session can have ended.
    func testARegistrationRefusedWhileAnotherMemberHoldsTheDeviceIsAskedAgain() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        let notifications = NotificationHarness(.authorized, store: value), controller = notifications.controller
        controller.conflictRetryDelay = .milliseconds(100)
        controller.token = String(repeating: "ab", count: 32)
        server.refuseDeviceRegistrations(1)
        await controller.synchronize()
        XCTAssertEqual(notifications.devicePuts(server), 1); XCTAssertNotEqual(value.deviceNotifications, .enabledState)
        try await until { value.deviceNotifications == .enabledState }
        XCTAssertEqual(notifications.devicePuts(server), 2)
    }

    /// Starring a model is a preferences save, so a bootstrap read sampled before it keeps the star.
    func testStarringAModelWhileAnOlderBootstrapReadIsOutKeepsTheStar() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        server.hold("/api/bootstrap")
        let read = Task { await value.refreshBootstrap() }
        try await server.waitForHeld("/api/bootstrap")
        let star = ModelChoice(provider: "openai", model: "gpt-6.1-terra")
        await value.saveModelFavorites([star], error: .constant(nil))
        XCTAssertEqual(value.bootstrap?.preferences.modelFavorites, [star])
        server.release("/api/bootstrap"); await read.value
        XCTAssertEqual(value.bootstrap?.preferences.modelFavorites, [star], "The read sampled the stars before the save")
    }

    func testADraftSaveQueuedAtTheSwitchIsNotSentForTheNextMember() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        let path = "/api/bots/bot/draft"
        func puts() -> Int { server.requests.filter { $0.httpMethod == "PUT" && $0.url?.path == path }.count }
        let one = try XCTUnwrap(value.flushDraft())
        try switchToMemberTwoNow(value, server)
        await one.value
        XCTAssertEqual(puts(), 0, "Member one's draft goes to no account")
        let two = try XCTUnwrap(value.flushDraft())
        await two.value
        XCTAssertEqual(puts(), 1)
        XCTAssertEqual(server.draftSaves().map(\.text), ["Member two's words"])
    }

    /// A reading position queued at the switch is refused the same way.
    func testAReadingPositionQueuedAtTheSwitchIsNotSentForTheNextMember() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        let queued = value.markRead(try XCTUnwrap(value.readPlace("message-one", in: "bot")))
        try switchToMemberTwoNow(value, server)
        await queued.value
        XCTAssertEqual(server.requestCount("/api/bots/bot/read-position"), 0)
        XCTAssertNil(value.readPlace("message-one", in: "bot"), "Member two's chat has not loaded, so nothing is read in it yet")
        value.conversation = try JSONDecoder().decode(Conversation.self, from: server.conversationData())
        await value.markRead(try XCTUnwrap(value.readPlace("message-two", in: "bot"))).value
        XCTAssertEqual(server.requestCount("/api/bots/bot/read-position"), 1, "Member two's own position still goes out")
    }

    /// The pause before a position is saved takes nothing from whoever is signed in, or whatever chat is open, when
    /// it ends. Two members in turn read the same assistant's chat, as on a shared iPad.
    func testAReadingPositionWaitsForAPauseInItsOwnChatAndSignIn() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        let (gate, pausing) = AsyncStream.makeStream(of: Void.self)
        value.readPause = { _ in for await _ in gate { break } }
        let one = value.markReadSoon(try XCTUnwrap(value.readPlace("message-one", in: "bot")))
        try switchToMemberTwoNow(value, server)
        value.conversation = try JSONDecoder().decode(Conversation.self, from: server.conversationData())
        pausing.yield(); await one.value
        XCTAssertEqual(server.requests.filter { $0.url?.path.hasSuffix("/read-position") == true }.count, 0, "Member one's position is refused")
        let two = value.markReadSoon(try XCTUnwrap(value.readPlace("message-two", in: "bot")))
        value.selectedBotId = "family"
        XCTAssertNil(value.readPlace("message-two", in: "bot"), "Another chat is open")
        pausing.yield(); await two.value
        let saved = server.requests.filter { $0.url?.path.hasSuffix("/read-position") == true }
        XCTAssertEqual(saved.map { "\($0.url?.path ?? "") \($0.value(forHTTPHeaderField: "Authorization") ?? "none")" },
                       ["/api/bots/bot/read-position Bearer replacement-session"], "In the chat it was read in")
    }

    func testNewerServerReadPositionWinsAfterSyncWhileUnsyncedSurvivesAndInflightIsIgnored() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        server.serveHistory(["m1", "m2", "m3"])
        server.serveReadAnchor("m1")
        value.conversation = try JSONDecoder().decode(Conversation.self, from: server.conversationData())

        // 1. After PUT succeeds, open + cached conversations reflect the acknowledged position,
        // a cold-launch offline copy (nil readPosition) still falls back to it, and a newer
        // server readPosition from another device still wins.
        value.conversationCache["bot"] = value.conversation
        await value.markRead(try XCTUnwrap(value.readPlace("m2", in: "bot"))).value
        XCTAssertEqual(value.conversation?.readPosition?.messageId, "m2")
        XCTAssertEqual(value.conversationCache["bot"]?.readPosition?.messageId, "m2")

        // Cold launch from OfflineLibrary strips readPosition; the synced local fallback preserves the anchor.
        var cachedCopy = try JSONDecoder().decode(Conversation.self, from: server.conversationData())
        cachedCopy.readPosition = nil
        value.conversation = cachedCopy
        XCTAssertEqual(value.readingPosition(in: "bot")?.messageId, "m2")

        // Once the network returns a newer server readPosition from another device, it wins.
        server.serveReadAnchor("m3")
        value.conversation = try JSONDecoder().decode(Conversation.self, from: server.conversationData())
        XCTAssertEqual(value.readingPosition(in: "bot")?.messageId, "m3")

        // 2. When PUT fails (offline/error), the unacknowledged local position survives over older server state.
        let path = "/api/bots/bot/read-position"
        server.hold(path)
        let failed = value.markRead(try XCTUnwrap(value.readPlace("m2", in: "bot")))
        try await server.waitForHeld(path)
        server.failHeld(path)
        await failed.value
        server.serveReadAnchor("m1")
        value.conversation = try JSONDecoder().decode(Conversation.self, from: server.conversationData())
        XCTAssertEqual(value.readingPosition(in: "bot")?.messageId, "m2")

        // 3. A stale PUT finishing after a newer local save does not clear the newer unacknowledged position.
        server.holdNext(path)
        let earlier = value.markRead(try XCTUnwrap(value.readPlace("m1", in: "bot")))
        try await server.waitForHeld(path)
        server.setOffline(true)
        let newer = value.markRead(try XCTUnwrap(value.readPlace("m3", in: "bot")))
        await newer.value
        server.setOffline(false)
        server.release(path)
        await earlier.value
        XCTAssertEqual(value.readingPosition(in: "bot")?.messageId, "m3")

        // 4. Temporary -inflight IDs are never accepted by readPlace, persisted by markRead, or returned by readingPosition.
        let requestsBefore = server.requestCount(path)
        XCTAssertNil(value.readPlace("run-1-inflight", in: "bot"))
        await value.markRead(ReadPlace(messageId: "run-1-inflight", botId: "bot", client: try XCTUnwrap(value.api), sessionId: value.conversationSessionId)).value
        XCTAssertEqual(server.requestCount(path), requestsBefore)
        let storageKey = try XCTUnwrap(value.key(.readingPlace, "bot"))
        let inflightEntry = try JSONSerialization.data(withJSONObject: ["messageId": "run-1-inflight", "savedAt": Date().timeIntervalSinceReferenceDate])
        UserDefaults.standard.set(inflightEntry, forKey: storageKey)
        server.serveReadAnchor("run-2-inflight")
        value.conversation = try JSONDecoder().decode(Conversation.self, from: server.conversationData())
        XCTAssertNil(value.readingPosition(in: "bot"))
    }

    /// The same member signing in again cuts off an upload on its way. Its file stays, ready for Retry, which
    /// goes through the new sign-in.
    func testTheSameMemberSigningInAgainKeepsAFileThatWasUploading() async throws {
        let server = NativeMockServer(signIn: true), value = try store(server); defer { clean(server, value); forgetSignIn(server) }
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        let file = folder.appendingPathComponent("note.txt"), path = "/api/bots/bot/uploads"
        try Data("Member one's note".utf8).write(to: file)
        server.hold(path)
        let attach = Task { await value.uploads.attach(urls: [file]) }
        try await server.waitForHeld(path)
        try await expireSoon(value)
        await value.signIn()
        server.release(path); await attach.value
        XCTAssertEqual(value.uploads.items.map(\.status), [.failed]); XCTAssertFalse(value.uploads.uploading)
        XCTAssertEqual(value.uploads.items.first?.error, AppStore.signInChanged)
        let kept = try XCTUnwrap(value.uploads.items.first)
        await value.uploads.retry(kept.id)
        XCTAssertEqual(value.uploads.items.map(\.name), [])
        XCTAssertEqual(value.draft.attachments.map(\.name), ["note.txt"])
        XCTAssertEqual(server.requests.last { $0.url?.path == path }?.value(forHTTPHeaderField: "Authorization"), "Bearer replacement-session")
    }

    /// Words dictated while one member was signed in never join the next member's draft, even for the same assistant.
    func testWordsDictatedForOneMemberNeverJoinTheNextMembersDraft() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        let one = value.scope
        server.user = "two"; await value.refreshBootstrap()
        XCTAssertEqual(value.selectedBotId, "bot"); XCTAssertTrue(value.draftReady)
        XCTAssertFalse(value.appendTranscript("Member one's words", botId: "bot", scope: one))
        XCTAssertFalse(value.draft.text.contains("Member one's words"))
        XCTAssertTrue(value.appendTranscript("Member two's words", botId: "bot", scope: value.scope))
    }

    /// A chat that was still opening for member one reads nothing more once member two has one open: member two's
    /// chat was opened by its own read. Member one's unsaved draft made the open wait for the draft first.
    func testAChatStillOpeningForTheLastMemberReadsNothingForTheNext() async throws {
        let server = NativeMockServer(signIn: true), value = try store(server); defer { clean(server, value); forgetSignIn(server) }
        // The unsaved copy is on the device only, so opening reads the draft without saving it first.
        value.persistDraft(); value.draftReady = false
        let draft = "/api/bots/bot/draft"; server.holdNext(draft)
        let opening = Task { await value.select("bot") }
        try await server.waitForHeld(draft)
        XCTAssertEqual(server.requests.last { $0.url?.path == draft }?.httpMethod, "GET")
        try await expireSoon(value)
        server.user = "two"; await value.signIn(); value.suspend()
        XCTAssertEqual(value.selectedBotId, "bot")
        let reads = server.requestCount("/api/bots/bot/conversation")
        server.release(draft); await opening.value
        XCTAssertEqual(server.requestCount("/api/bots/bot/conversation"), reads)
    }

    /// A bootstrap answers as another member while the poll renews the sign-in. What the notification extension staged
    /// for the last one goes, and the poll goes on for the new one.
    func testABootstrapAnsweringAsAnotherMemberClearsThePrefetchAndKeepsPolling() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        let staged = FileManager.default.temporaryDirectory.appendingPathComponent("prefetch-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: staged) }
        let one = NotificationActions.accountMarker("one"), renew = "/api/auth/native/renew", key = DeviceDefaults.expiry(server.origin)
        value.prefetchRoot = staged
        NotificationPrefetchStore.writeConfig(NotificationPrefetchConfig(origin: server.origin.absoluteString, account: one), root: staged)
        NotificationPrefetchStore.save(PrefetchedConversation(botId: "bot", account: one, fetchedAt: Date(), etag: nil, payload: server.conversationData()), root: staged)
        XCTAssertEqual(NotificationPrefetchStore.readAll(account: one, root: staged).count, 1)
        UserDefaults.standard.set(ServerDate.string(Date().addingTimeInterval(24 * 3600)), forKey: key)
        defer { UserDefaults.standard.removeObject(forKey: key) }
        server.holdNext(renew)
        value.startPolling()
        try await server.waitForHeld(renew)
        server.user = "two"; await value.refreshBootstrap()
        XCTAssertEqual(value.bootstrap?.user.id, "two")
        XCTAssertEqual(NotificationPrefetchStore.readConfig(root: staged)?.account, NotificationActions.accountMarker("two"))
        XCTAssertEqual(NotificationPrefetchStore.readAll(account: one, root: staged).map(\.botId), [])
        let reads = server.requestCount("/api/bootstrap")
        server.release(renew)
        try await until { server.requestCount("/api/bootstrap") > reads }
        XCTAssertNotNil(value.pollTask)
    }

    /// The same member signing in again while a chat opens still gets its conversation, and no draft error.
    func testAChatStillOpeningWhenTheSameMemberSignsInAgainStillLoads() async throws {
        let server = NativeMockServer(signIn: true), value = try store(server); defer { clean(server, value); forgetSignIn(server) }
        value.draft.dirty = false; value.persistDraft()
        let draft = "/api/bots/bot/draft", conversation = "/api/bots/bot/conversation"
        server.holdNext(draft); server.holdNext(conversation)
        let opening = Task { await value.select("bot") }
        try await server.waitForHeld(draft); try await server.waitForHeld(conversation)
        try await expireSoon(value)
        // Not polling yet, so nothing reads the draft or the conversation again and clears an error first.
        value.suspended = true
        await value.signIn()
        server.release(draft); server.release(conversation); await opening.value
        XCTAssertNil(value.error, "A read its sign-in ended is no failure to report"); XCTAssertNil(value.conversation)
        value.suspended = false; value.startPolling()
        try await until { value.conversation?.botId == "bot" }
    }

    /// The same member signing in again ends a download with its client. Each view waiting for it loads again on the
    /// new one, and a view that left the screen does not.
    func testAnImageLoadingWhenTheSameMemberSignsInAgainLoadsOnTheNewClient() async throws {
        let server = NativeMockServer(signIn: true), value = try store(server); defer { clean(server, value); forgetSignIn(server) }
        let path = "/api/files/image-\(UUID().uuidString)"; server.holdNext(path)
        let views = [Task { try await AuthenticatedImage.load(path, value) }, Task { try await AuthenticatedImage.load(path, value) }]
        let left = Task { try await AuthenticatedImage.load(path, value) }
        try await server.waitForHeld(path)
        try await until { AuthenticatedImage.waiting(path, value) == 3 }
        left.cancel()
        try await expireSoon(value)
        await value.signIn()
        server.release(path)
        for view in views { let image = try await view.value; XCTAssertNotNil(image) }
        do { _ = try await left.value; XCTFail("A view that left loads nothing") } catch { XCTAssertTrue(error is CancellationError, "\(error)") }
        XCTAssertEqual(server.requests.filter { $0.url?.path == path }.map { $0.value(forHTTPHeaderField: "Authorization") ?? "none" },
                       ["Bearer synthetic-native-session", "Bearer replacement-session"])
    }

    /// Another member's sign-in ends it for good: member one's file is not asked for under member two's token.
    func testAnImageLoadingWhenAnotherMemberSignsInIsNotLoadedForThem() async throws {
        let server = NativeMockServer(signIn: true), value = try store(server); defer { clean(server, value); forgetSignIn(server) }
        let path = "/api/files/image-\(UUID().uuidString)"; server.holdNext(path)
        let view = Task { try await AuthenticatedImage.load(path, value) }
        try await server.waitForHeld(path)
        try await expireSoon(value)
        server.user = "two"; await value.signIn()
        server.release(path)
        do { _ = try await view.value; XCTFail("Member one's picture must not load") } catch { XCTAssertTrue(error is CancellationError, "\(error)") }
        XCTAssertEqual(server.requestCount(path), 1)
    }

    /// Two clients never share a download, so a load a sign-in ended is never the one a new view joins.
    func testImageLoadsAreKeptApartByClient() async throws {
        let loads = AuthenticatedImage.ImageLoads(), old = NSObject(), new = NSObject()
        let (gate, finished) = AsyncStream.makeStream(of: Void.self)
        let key = "client:\(UUID().uuidString)" as NSString
        var fetches = 0
        let first = Task { try await loads.image(key, client: ObjectIdentifier(old)) { fetches += 1; for await _ in gate { break }; throw CancellationError() } }
        try await until { fetches == 1 }
        let second = Task { try await loads.image(key, client: ObjectIdentifier(new)) { fetches += 1; return NativeMockServer.png } }
        let apart = try await eventually(timeout: .seconds(3)) { fetches == 2 }
        XCTAssertTrue(apart, "The second load joined the first client's")
        // Opened before waiting for either, so one that joined the other ends with it.
        finished.yield(); finished.finish()
        _ = try? await first.value
        let image = try? await second.value
        XCTAssertNotNil(image ?? nil)
    }

    func testFailedConnectAndChangeConnectionRetireDiscardedClients() async throws {
        let configState = OSAllocatedUnfairLock(initialState: (status: 503, version: 1))
        let server = FakeServer { request in
            if request.url?.path == "/api/auth/config" {
                let current = configState.withLock { $0 }
                if current.status != 200 { return .init(status: current.status, body: #"{"error":"unavailable"}"#) }
                return .init(body: #"{"googleClientId":null,"localDevAuth":true,"nativeAuthVersion":\#(current.version)}"#)
            }
            if request.url?.path == "/api/auth/logout" { return .init(body: "{}") }
            return .init(body: "{}")
        }
        defer { FakeExchange.remove(host: server.origin.host!) }

        var created: [APIClient] = []
        let suite = "connect-retire-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let value = AppStore(host: server.origin.absoluteString, makeClient: { _ in
            let client = server.api()
            client.token = nil
            created.append(client)
            return client
        }, hydrateBootSnapshot: false)
        value.widgetSnapshotURL = nil
        value.serverAddress = ServerAddressStore(defaults: defaults, copy: nil)
        defer { value.suspend() }

        // Failed /auth/config retires the candidate client.
        await value.connect()
        XCTAssertEqual(created.count, 1)
        XCTAssertTrue(created.first?.retired == true)
        XCTAssertNil(value.api)

        // Unsupported nativeAuthVersion retires the candidate client.
        configState.withLock { $0 = (200, 2) }
        await value.connect()
        XCTAssertEqual(created.count, 2)
        XCTAssertTrue(created.last?.retired == true)
        XCTAssertNil(value.api)

        // Valid connect succeeds, and a second connect retires the previous client.
        configState.withLock { $0 = (200, 1) }
        await value.connect()
        XCTAssertEqual(created.count, 3)
        let firstConnected = try XCTUnwrap(value.api)
        XCTAssertFalse(firstConnected.retired)

        await value.connect()
        XCTAssertEqual(created.count, 4)
        XCTAssertTrue(firstConnected.retired)
        let secondConnected = try XCTUnwrap(value.api)
        XCTAssertFalse(secondConnected.retired)

        // changeConnection retires the active client before clearing api.
        let changed = await value.changeConnection(localOnly: true)
        XCTAssertTrue(changed)
        XCTAssertNil(value.api)
        XCTAssertTrue(secondConnected.retired)
    }
}
