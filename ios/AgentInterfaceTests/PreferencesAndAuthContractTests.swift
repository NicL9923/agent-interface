import XCTest
import Foundation
import CryptoKit
@testable import AgentInterface

@MainActor final class PreferencesAndAuthContractTests: NativeContractTestCase {
    func testPreferencesQueueFinishesAfterSheetClosureAndSerializesNewerEdits() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        var first = try XCTUnwrap(value.bootstrap?.preferences); first.theme = "dark"
        server.hold("/api/preferences")
        value.queuePreferences(first)
        try await server.waitForHeld("/api/preferences")
        var second = first; second.presentation = "advanced"
        value.queuePreferences(second)
        XCTAssertTrue(value.preferencesSaving)
        server.release("/api/preferences")
        try await until { !value.preferencesSaving }
        XCTAssertFalse(value.preferencesSaving); XCTAssertFalse(value.preferencesSaveFailed)
        XCTAssertEqual(value.bootstrap?.preferences.theme, "dark")
        XCTAssertEqual(value.bootstrap?.preferences.presentation, "advanced")
        XCTAssertEqual(server.requestCount("/api/preferences"), 2)
        XCTAssertNil(value.preferencesDraft)
    }
    func testSettingsSaveDoesNotResendStaleModelFavorites() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        var preferences = try XCTUnwrap(value.bootstrap?.preferences)
        preferences.modelFavorites = [ModelChoice(provider: "old", model: "stale")]
        let saved = await value.setPreferences(preferences)
        XCTAssertTrue(saved)
        let request = try XCTUnwrap(server.requests.last { $0.url?.path == "/api/preferences" })
        XCTAssertEqual(request.value(forHTTPHeaderField: "Content-Type"), "application/merge-patch+json")
        let body = try XCTUnwrap(FakeExchange.body(request))
        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])
        XCTAssertNil(object["modelFavorites"])
    }

    func testPreferencesSaveUsesRFC7396MergePatchWithOnlyChangedFieldsAndExplicitNulls() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        // Seed initial optional values on server so clearing them exercises explicit JSON `null`.
        var seeded = try XCTUnwrap(value.bootstrap?.preferences)
        seeded.defaultBotId = "bot"
        seeded.startPage = "today"
        seeded.notifications = NotificationPreferences(
            timezone: "America/Chicago", quietStart: "22:00", quietEnd: "07:00", batchMinutes: 15)
        let seededSaved = await value.setPreferences(seeded)
        XCTAssertTrue(seededSaved)

        // 1. Changing only `theme` sends Content-Type: application/merge-patch+json and only `theme`.
        var themeOnly = try XCTUnwrap(value.bootstrap?.preferences)
        themeOnly.theme = "dark"
        let themeSaved = await value.setPreferences(themeOnly)
        XCTAssertTrue(themeSaved)
        var request = try XCTUnwrap(server.requests.last { $0.url?.path == "/api/preferences" })
        XCTAssertEqual(request.value(forHTTPHeaderField: "Content-Type"), "application/merge-patch+json")
        var object = try XCTUnwrap(JSONSerialization.jsonObject(with: try XCTUnwrap(FakeExchange.body(request))) as? [String: Any])
        XCTAssertEqual(Set(object.keys), ["theme"])
        XCTAssertEqual(object["theme"] as? String, "dark")
        XCTAssertEqual(value.bootstrap?.preferences.defaultBotId, "bot")
        XCTAssertEqual(value.bootstrap?.preferences.startPage, "today")

        // 2. Clearing `defaultBotId` and `startPage` emits explicit JSON `null` for only those keys.
        var cleared = try XCTUnwrap(value.bootstrap?.preferences)
        cleared.defaultBotId = nil
        cleared.startPage = nil
        let clearedSaved = await value.setPreferences(cleared)
        XCTAssertTrue(clearedSaved)
        request = try XCTUnwrap(server.requests.last { $0.url?.path == "/api/preferences" })
        object = try XCTUnwrap(JSONSerialization.jsonObject(with: try XCTUnwrap(FakeExchange.body(request))) as? [String: Any])
        XCTAssertEqual(Set(object.keys), ["defaultBotId", "startPage"])
        XCTAssertTrue(object["defaultBotId"] is NSNull)
        XCTAssertTrue(object["startPage"] is NSNull)
        XCTAssertNil(value.bootstrap?.preferences.defaultBotId)
        XCTAssertNil(value.bootstrap?.preferences.startPage)

        // 3. Clearing quiet hours inside `notifications` emits ONLY the cleared keys as explicit JSON `null`.
        var quietCleared = try XCTUnwrap(value.bootstrap?.preferences)
        quietCleared.notifications?.quietStart = nil
        quietCleared.notifications?.quietEnd = nil
        let quietClearedSaved = await value.setPreferences(quietCleared)
        XCTAssertTrue(quietClearedSaved)
        request = try XCTUnwrap(server.requests.last { $0.url?.path == "/api/preferences" })
        object = try XCTUnwrap(JSONSerialization.jsonObject(with: try XCTUnwrap(FakeExchange.body(request))) as? [String: Any])
        XCTAssertEqual(Set(object.keys), ["notifications"])
        var notifications = try XCTUnwrap(object["notifications"] as? [String: Any])
        XCTAssertEqual(Set(notifications.keys), ["quietStart", "quietEnd"])
        XCTAssertTrue(notifications["quietStart"] is NSNull)
        XCTAssertTrue(notifications["quietEnd"] is NSNull)
        XCTAssertEqual(value.bootstrap?.preferences.notifications?.timezone, "America/Chicago")
        XCTAssertEqual(value.bootstrap?.preferences.notifications?.batchMinutes, 15)
        XCTAssertNil(value.bootstrap?.preferences.notifications?.quietStart)
        XCTAssertNil(value.bootstrap?.preferences.notifications?.quietEnd)

        // 3b. Changing only `batchMinutes` omits `timezone`, `quietStart`, and `quietEnd`.
        var batchOnly = try XCTUnwrap(value.bootstrap?.preferences)
        batchOnly.notifications?.batchMinutes = 30
        let batchOnlySaved = await value.setPreferences(batchOnly)
        XCTAssertTrue(batchOnlySaved)
        request = try XCTUnwrap(server.requests.last { $0.url?.path == "/api/preferences" })
        object = try XCTUnwrap(JSONSerialization.jsonObject(with: try XCTUnwrap(FakeExchange.body(request))) as? [String: Any])
        XCTAssertEqual(Set(object.keys), ["notifications"])
        notifications = try XCTUnwrap(object["notifications"] as? [String: Any])
        XCTAssertEqual(Set(notifications.keys), ["batchMinutes"])
        XCTAssertEqual(notifications["batchMinutes"] as? Int, 30)
        XCTAssertNil(notifications["timezone"])
        XCTAssertNil(notifications["quietStart"])
        XCTAssertNil(notifications["quietEnd"])
        XCTAssertEqual(value.bootstrap?.preferences.notifications?.timezone, "America/Chicago")
        XCTAssertEqual(value.bootstrap?.preferences.notifications?.batchMinutes, 30)

        // 4. Clearing `notifications` itself emits `"notifications": null`.
        var noNotifications = try XCTUnwrap(value.bootstrap?.preferences)
        noNotifications.notifications = nil
        let noNotificationsSaved = await value.setPreferences(noNotifications)
        XCTAssertTrue(noNotificationsSaved)
        request = try XCTUnwrap(server.requests.last { $0.url?.path == "/api/preferences" })
        object = try XCTUnwrap(JSONSerialization.jsonObject(with: try XCTUnwrap(FakeExchange.body(request))) as? [String: Any])
        XCTAssertEqual(Set(object.keys), ["notifications"])
        XCTAssertTrue(object["notifications"] is NSNull)
        XCTAssertNil(value.bootstrap?.preferences.notifications)

        // 4b. Initial creation from absent `notifications` with nil quiet hours omits `quietStart`/`quietEnd`
        // so concurrently enabled quiet hours on another device are not erased.
        var initialNotifications = try XCTUnwrap(value.bootstrap?.preferences)
        initialNotifications.notifications = NotificationPreferences(
            timezone: "America/Chicago", quietStart: nil, quietEnd: nil, batchMinutes: 10)
        let initialSaved = await value.setPreferences(initialNotifications)
        XCTAssertTrue(initialSaved)
        request = try XCTUnwrap(server.requests.last { $0.url?.path == "/api/preferences" })
        object = try XCTUnwrap(JSONSerialization.jsonObject(with: try XCTUnwrap(FakeExchange.body(request))) as? [String: Any])
        XCTAssertEqual(Set(object.keys), ["notifications"])
        notifications = try XCTUnwrap(object["notifications"] as? [String: Any])
        XCTAssertEqual(Set(notifications.keys), ["timezone", "batchMinutes"])
        XCTAssertNil(notifications["quietStart"])
        XCTAssertNil(notifications["quietEnd"])

        // 5. Unknown chat style value explicitly passed in `choices` is omitted rather than sent or cleared.
        var unknown = try XCTUnwrap(value.bootstrap?.preferences)
        unknown.chatStyle = "compact"
        unknown.ownBubble = "gradient"
        let unknownPatch = unknown.patch(changedFrom: value.bootstrap?.preferences, choices: [.chatStyle, .ownBubble])
        XCTAssertTrue(unknownPatch.isEmpty)
    }

    func testQueuedPreferencePatchesSurviveConcurrentBootstrapAndFailureWithoutClobbering() async throws {
        // Pure state-machine coverage for all mutable fields across concurrent bootstrap & failure.
        var base = Preferences()
        base.theme = "system"
        base.presentation = "simple"
        base.defaultBotId = "bot-a"
        base.startPage = "today"
        base.favorites = ["a"]

        var first = base
        first.theme = "dark"
        first.defaultBotId = "bot-b"

        var second = first
        second.startPage = nil

        var sync = PreferencesSyncState.clean
        XCTAssertTrue(sync.enqueue(first, changed: [], patch: first.patch(changedFrom: base, choices: [])))
        XCTAssertFalse(sync.enqueue(second, changed: [], patch: second.patch(changedFrom: first, choices: [])))

        // Concurrent bootstrap updates untouched fields (`presentation`, `favorites`).
        var concurrent = base
        concurrent.presentation = "advanced"
        concurrent.favorites = ["remote-pin"]
        let overlaid = sync.reconcile(with: concurrent)
        XCTAssertEqual(overlaid.presentation, "advanced")
        XCTAssertEqual(overlaid.favorites, ["remote-pin"])
        XCTAssertEqual(overlaid.theme, "dark")
        XCTAssertEqual(overlaid.defaultBotId, "bot-b")
        XCTAssertNil(overlaid.startPage)

        // If the first save fails, queued patch merges with in-flight patch across all dirty fields.
        _ = sync.finishInFlight(saved: false, failureMessage: "offline")
        let merged = try XCTUnwrap(sync.inFlightPatch)
        XCTAssertEqual(merged.fields, [.theme, .defaultBotId, .startPage])
        XCTAssertEqual(merged.theme, .set("dark"))
        XCTAssertEqual(merged.defaultBotId, .set("bot-b"))
        XCTAssertEqual(merged.startPage, .clear)
        XCTAssertEqual(merged.presentation, .unchanged)
        XCTAssertEqual(merged.favorites, .unchanged)

        // End-to-end queued PATCH requests send only dirty keys and survive a held in-flight save.
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        var initial = try XCTUnwrap(value.bootstrap?.preferences)
        initial.defaultBotId = "bot"
        let initialSaved = await value.setPreferences(initial)
        XCTAssertTrue(initialSaved)

        server.hold("/api/preferences")
        var editOne = try XCTUnwrap(value.bootstrap?.preferences)
        editOne.theme = "dark"
        value.queuePreferences(editOne)
        try await server.waitForHeld("/api/preferences")

        var editTwo = editOne
        editTwo.defaultBotId = nil
        value.queuePreferences(editTwo)

        server.release("/api/preferences")
        try await until { !value.preferencesSaving }

        let patchRequests = server.requests.filter { $0.url?.path == "/api/preferences" }
        XCTAssertEqual(patchRequests.count, 3)
        for req in patchRequests {
            XCTAssertEqual(req.value(forHTTPHeaderField: "Content-Type"), "application/merge-patch+json")
        }
        let bodyOne = try XCTUnwrap(JSONSerialization.jsonObject(with: try XCTUnwrap(FakeExchange.body(patchRequests[1]))) as? [String: Any])
        let bodyTwo = try XCTUnwrap(JSONSerialization.jsonObject(with: try XCTUnwrap(FakeExchange.body(patchRequests[2]))) as? [String: Any])
        XCTAssertEqual(Set(bodyOne.keys), ["theme"])
        XCTAssertEqual(bodyOne["theme"] as? String, "dark")
        XCTAssertEqual(Set(bodyTwo.keys), ["defaultBotId"])
        XCTAssertTrue(bodyTwo["defaultBotId"] is NSNull)
        XCTAssertEqual(value.bootstrap?.preferences.theme, "dark")
        XCTAssertNil(value.bootstrap?.preferences.defaultBotId)
    }

    func testDiscardPreferenceChangesRestoresCleanServerPreferencesAfterFailedSaveAndBootstrap() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        var edited = try XCTUnwrap(value.bootstrap?.preferences)
        edited.theme = "dark"
        server.hold("/api/preferences")
        value.queuePreferences(edited)
        try await server.waitForHeld("/api/preferences")
        server.failHeld("/api/preferences")
        try await until { value.preferencesSaveFailed }
        XCTAssertEqual(value.preferencesDraft?.theme, "dark")

        // Server returns a changed clean copy while the failed edit is still pending.
        server.theme = "light"
        await value.refreshBootstrap()
        XCTAssertEqual(value.bootstrap?.preferences.theme, "light")
        XCTAssertEqual(value.preferencesDraft?.theme, "dark")

        // Discarding removes the local draft and leaves only the authoritative server copy.
        value.discardPreferenceChanges()
        XCTAssertNil(value.preferencesDraft)
        XCTAssertEqual(value.bootstrap?.preferences.theme, "light")
    }

    /// Chat style choices go out with the settings save and come back as what the server saved.
    func testSettingsSaveSendsChatStyleChoices() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        var preferences = try XCTUnwrap(value.bootstrap?.preferences)
        XCTAssertEqual(preferences.chatStyleChoice, .bubbles)
        preferences.chatStyleChoice = .classic
        preferences.ownBubbleChoice = .solid
        value.queuePreferences(preferences)
        try await until { !value.preferencesSaving }
        let request = try XCTUnwrap(server.requests.last { $0.url?.path == "/api/preferences" })
        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: try XCTUnwrap(FakeExchange.body(request))) as? [String: Any])
        XCTAssertEqual(object["chatStyle"] as? String, "classic")
        XCTAssertEqual(object["ownBubble"] as? String, "solid")
        XCTAssertEqual(value.bootstrap?.preferences.chatStyleChoice, .classic)
        XCTAssertEqual(value.bootstrap?.preferences.ownBubbleChoice, .solid)
    }

    private func lastPreferencesSave(_ server: NativeMockServer) throws -> [String: Any] {
        let request = try XCTUnwrap(server.requests.last { $0.url?.path == "/api/preferences" })
        return try XCTUnwrap(JSONSerialization.jsonObject(with: try XCTUnwrap(FakeExchange.body(request))) as? [String: Any])
    }
    /// Changing one chat style choice sends only that one. This device last read Tinted while another device
    /// has since chosen Solid, so sending the stale Tinted would undo that choice.
    func testASettingsSaveSendsOnlyTheChatStyleChoiceThePersonChanged() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        value.bootstrap?.preferences.ownBubble = "tint"
        var preferences = try XCTUnwrap(value.bootstrap?.preferences)
        preferences.chatStyleChoice = .classic
        value.queuePreferences(preferences)
        try await until { !value.preferencesSaving }
        var sent = try lastPreferencesSave(server)
        XCTAssertEqual(sent["chatStyle"] as? String, "classic")
        XCTAssertNil(sent["ownBubble"], "The choice the person left alone stays the server's")
        preferences = try XCTUnwrap(value.bootstrap?.preferences)
        preferences.ownBubbleChoice = .solid
        value.queuePreferences(preferences)
        try await until { !value.preferencesSaving }
        sent = try lastPreferencesSave(server)
        XCTAssertEqual(sent["ownBubble"] as? String, "solid")
        XCTAssertNil(sent["chatStyle"])
        XCTAssertEqual(value.bootstrap?.preferences.chatStyleChoice, .classic, "The server kept the earlier choice")
    }
    /// A person who changes a choice and changes it back while the first save is still out ends on what they
    /// chose last.
    func testAChoiceChangedBackDuringASaveGoesOutAgain() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        var preferences = try XCTUnwrap(value.bootstrap?.preferences)
        server.hold("/api/preferences")
        preferences.chatStyleChoice = .classic
        value.queuePreferences(preferences)
        try await server.waitForHeld("/api/preferences")
        preferences.chatStyleChoice = .bubbles
        value.queuePreferences(preferences)
        server.release("/api/preferences")
        try await until { !value.preferencesSaving }
        XCTAssertEqual(try lastPreferencesSave(server)["chatStyle"] as? String, "bubbles")
        XCTAssertEqual(value.bootstrap?.preferences.chatStyleChoice, .bubbles)
    }
    /// A value from a newer client is never sent back, whatever else the person changes.
    func testAnUnknownChatStyleChoiceIsNeverSentBack() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        value.bootstrap?.preferences.chatStyle = "compact"
        value.bootstrap?.preferences.ownBubble = "gradient"
        var preferences = try XCTUnwrap(value.bootstrap?.preferences)
        preferences.theme = "dark"
        value.queuePreferences(preferences)
        try await until { !value.preferencesSaving }
        var sent = try lastPreferencesSave(server)
        XCTAssertNil(sent["chatStyle"], "A server whose schema rejects it would refuse the whole save")
        XCTAssertNil(sent["ownBubble"])
        preferences.ownBubbleChoice = .solid
        value.queuePreferences(preferences)
        try await until { !value.preferencesSaving }
        sent = try lastPreferencesSave(server)
        XCTAssertEqual(sent["ownBubble"] as? String, "solid")
        XCTAssertNil(sent["chatStyle"])
    }

    /// In Settings, a choice changed and changed back while the first save is out ends on the last choice, though
    /// the change back equals what the server held before.
    func testSettingsSavesAChoiceChangedBackToTheSavedOneWhileASaveIsOut() async throws {
        let cases: [(key: String, path: WritableKeyPath<Preferences, String?>, choice: PreferenceChoice, saved: String, away: String)] = [
            ("chatStyle", \.chatStyle, .chatStyle, "bubbles", "classic"), ("ownBubble", \.ownBubble, .ownBubble, "tint", "solid")]
        for (key, path, choice, saved, away) in cases {
            let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
            value.bootstrap?.preferences[keyPath: path] = saved
            let form = SettingsForm(); form.load(value)
            server.hold("/api/preferences")
            var next = form.shown; next[keyPath: path] = away
            form.edit(next, changed: [choice], store: value)
            try await server.waitForHeld("/api/preferences")
            next[keyPath: path] = saved
            form.edit(next, changed: [choice], store: value)
            server.release("/api/preferences")
            try await until { !value.preferencesSaving }
            // What the view's observers do once the saves are in.
            form.resync(value)
            XCTAssertEqual(try lastPreferencesSave(server)[key] as? String, saved, "\(key): the change back goes out")
            XCTAssertEqual(value.bootstrap?.preferences[keyPath: path], saved, key)
            XCTAssertEqual(form.shown[keyPath: path], saved, "\(key): Settings shows the last choice")
        }
    }
    /// A picker edit and a change to the server's copy can reach Settings in the same view update, here a refresh
    /// that brings another device's theme. The form keeps the edit and saves it.
    func testSettingsKeepsAnEditWhenTheServersCopyChangesInTheSameUpdate() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        let form = SettingsForm(); form.load(value)
        var next = form.shown; next.chatStyleChoice = .classic
        form.edit(next, changed: [.chatStyle], store: value)
        value.bootstrap?.preferences.theme = "dark"
        form.resync(value)
        XCTAssertEqual(form.shown.chatStyleChoice, .classic, "The edit stays on screen")
        try await until { server.requestCount("/api/preferences") > 0 && !value.preferencesSaving }
        form.resync(value)
        XCTAssertEqual(try lastPreferencesSave(server)["chatStyle"] as? String, "classic", "The edit is saved")
        XCTAssertEqual(form.shown.chatStyleChoice, .classic)
    }

    func testAdvancedRoutineOverridesRoundTripAndClearExplicitly() throws {
        let source = Data(#"{"id":"abc123","botId":"bot","name":"Morning","prompt":"","schedule":"1h","enabled":false,"skills":["weather"],"model":"saved","provider":"configured","script":"reports/morning.py","noAgent":true,"enabledToolsets":[],"contextFrom":["self","def456"]}"#.utf8)
        var routine = try JSONDecoder().decode(Routine.self, from: source)
        let roundTrip = try JSONDecoder().decode(Routine.self, from: JSONEncoder().encode(routine))
        XCTAssertEqual(roundTrip.skills, ["weather"])
        XCTAssertEqual(roundTrip.model, "saved")
        XCTAssertEqual(roundTrip.provider, "configured")
        XCTAssertEqual(roundTrip.script, "reports/morning.py")
        XCTAssertEqual(roundTrip.noAgent, true)
        XCTAssertEqual(roundTrip.enabledToolsets, [])
        XCTAssertEqual(roundTrip.contextFrom, ["self", "def456"])
        routine.model = nil
        routine.provider = nil
        routine.script = nil
        routine.enabledToolsets = nil
        routine.contextFrom = []
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(routine)) as? [String: Any])
        for key in ["model", "provider", "script", "enabledToolsets"] { XCTAssertTrue(json[key] is NSNull, key) }
        XCTAssertEqual(json["contextFrom"] as? [String], [])
        XCTAssertEqual(Routine.empty(botId: "bot").contextFrom, ["self"])
    }

    func testBackendJSONContractsIncludeNullableCSRFAndISOExpiry() throws {
        let server = NativeMockServer()
        let bootstrap = try JSONDecoder().decode(Bootstrap.self, from: server.bootstrapData())
        XCTAssertNil(bootstrap.csrfToken)
        let exchange = try JSONDecoder().decode(TokenExchange.self, from: NativeMockServer.json(["token": "opaque", "expiresAt": "2026-10-07T09:08:21.125Z", "user": ["id": "one", "name": "One", "email": "one@example.test"]]))
        XCTAssertEqual(exchange.expiresAt, "2026-10-07T09:08:21.125Z")
        let conversation = try JSONDecoder().decode(Conversation.self, from: server.conversationData())
        XCTAssertEqual(conversation.draft?.text, "server draft for one")
        XCTAssertEqual(conversation.readPosition?.scrollTop, 12.5)
        let routines = try JSONDecoder().decode([Routine].self, from: NativeMockServer.json([["id": "routine", "botId": "bot", "name": "Morning", "prompt": "Weather", "schedule": "0 8 * * *", "enabled": true, "recipientIds": ["one", "two"]]]))
        XCTAssertEqual(routines.first?.recipientIds, ["one", "two"])
    }

    func testConnectionOriginAndPKCERejectUnrelatedSignInAndFileURLs() throws {
        XCTAssertEqual(try ConnectionAddress.parse(" EXAMPLE.test:443/ ").absoluteString, "https://example.test")
        for address in ["http://example.test", "https://user:pass@example.test", "https://example.test/path", "https://example.test?token=x", "https://example.test#fragment"] { XCTAssertThrowsError(try ConnectionAddress.parse(address)) }
        XCTAssertNoThrow(try ConnectionAddress.parse("http://127.0.0.1:3000"))
        let pkce = try PKCE()
        XCTAssertEqual(pkce.challenge, Data(SHA256.hash(data: Data(pkce.verifier.utf8))).base64URLEncoded)
        XCTAssertEqual(try pkce.code(from: URL(string: "agentinterface://auth/callback?code=one-time&state=\(pkce.state)")!), "one-time")
        for callback in ["https://auth/callback?code=x&state=\(pkce.state)", "agentinterface://evil/callback?code=x&state=\(pkce.state)", "agentinterface://auth/other?code=x&state=\(pkce.state)", "agentinterface://auth/callback?code=x&state=wrong"] { XCTAssertThrowsError(try pkce.code(from: URL(string: callback)!)) }
        let server = NativeMockServer(), api = client(server); defer { clean(server) }
        for path in ["//evil.test/file", "https://evil.test/file", "file:///tmp/file"] { XCTAssertThrowsError(try api.url(path)) }
        XCTAssertEqual(try api.url("/api/files/file.signature").host, server.origin.host)
    }

    func testPublicConfigurationOmitsCachedBearerAndNativeWritesOmitBrowserHeaders() async throws {
        let server = NativeMockServer(), api = client(server); defer { clean(server) }
        let config: AuthConfig = try await api.publicGet("/auth/config")
        XCTAssertEqual(config.nativeAuthVersion, 1)
        XCTAssertNil(server.requests.first?.value(forHTTPHeaderField: "Authorization"))
        let _: EmptyResponse = try await api.write("/auth/logout", [String: String]())
        XCTAssertEqual(server.requests.last?.value(forHTTPHeaderField: "Authorization"), "Bearer synthetic-native-session")
        XCTAssertNil(server.requests.last?.value(forHTTPHeaderField: "Origin"))
        XCTAssertNil(server.requests.last?.value(forHTTPHeaderField: "X-CSRF-Token"))
        api.token = "expired-native-session"
        let replacement: TokenExchange = try await api.publicWrite("/auth/native/exchange", ["code": "one-time", "state": "state", "codeVerifier": "verifier"])
        XCTAssertEqual(replacement.token, "replacement-session")
        XCTAssertNil(server.requests.last?.value(forHTTPHeaderField: "Authorization"))
    }
}
