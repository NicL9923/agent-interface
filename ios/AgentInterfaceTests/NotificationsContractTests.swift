import XCTest
import UserNotifications
import Foundation
@testable import AgentInterface

@MainActor final class NotificationsContractTests: NativeContractTestCase {
    func testNotificationPermissionIsAskedOnlyAfterEnableThenRegisters() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        let notifications = NotificationHarness(store: value), controller = notifications.controller
        await controller.synchronize()
        XCTAssertEqual(notifications.requests, 0, "Signing in must not ask iOS for permission")
        XCTAssertEqual(value.deviceNotifications, .ready(prompt: true))
        await controller.enable()
        XCTAssertEqual(notifications.requests, 1); XCTAssertEqual(notifications.registrations, 1)
        XCTAssertEqual(value.deviceNotifications, .registering)
        controller.token = String(repeating: "ab", count: 32)
        await controller.synchronize()
        XCTAssertEqual(notifications.requests, 1); XCTAssertEqual(notifications.devicePuts(server), 1)
        XCTAssertEqual(value.deviceNotifications, .enabledState)
        notifications.status = .denied
        await controller.synchronize()
        XCTAssertEqual(server.requests.last?.httpMethod, "DELETE"); XCTAssertNil(controller.token)
        XCTAssertTrue(value.deviceNotifications.blockedInSettings); XCTAssertFalse(value.deviceNotifications.enabled)
        notifications.status = .authorized
        await controller.synchronize()
        XCTAssertEqual(notifications.registrations, 2, "Re-enabling in iOS Settings registers with APNs again")
        XCTAssertEqual(notifications.requests, 1)
    }
    func testDeclinedPermissionBlocksAndDeniedOrUnavailableNeverPrompts() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        let notifications = NotificationHarness(store: value), controller = notifications.controller
        server.configurePush(false)
        await controller.synchronize()
        XCTAssertEqual(value.deviceNotifications, .unconfigured)
        await controller.enable()
        XCTAssertEqual(notifications.requests, 0, "A server without push never triggers the iOS prompt")
        server.configurePush(true)
        notifications.grant = false
        await controller.synchronize()
        await controller.enable()
        XCTAssertEqual(notifications.requests, 1); XCTAssertEqual(notifications.registrations, 0)
        XCTAssertTrue(value.deviceNotifications.blockedInSettings)
        await controller.synchronize(); await controller.enable()
        XCTAssertEqual(notifications.requests, 1, "A denial is final until iOS Settings changes it")
    }
    func testNotificationPermissionAnswerCannotRegisterAnotherAccount() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        let controller = NotificationController(permissions: NotificationPermissions(status: { .notDetermined }, request: {
            server.user = "two"; await value.refreshBootstrap(); return true
        }), register: { XCTFail("Old permission answer must not register another account") }, unregister: {})
        controller.store = value
        await controller.synchronize()
        await controller.enable()
        XCTAssertFalse(server.requests.contains { $0.url?.path == "/api/native/push/device" })
    }

    func testANotificationReplyWaitsForTheSendOnItsWayThenJoinsTheDraft() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        server.versionDrafts(text: "Send this", revision: 1)
        value.draft = Draft(text: "Send this", attachments: [], dirty: false, baseRevision: 1)
        let notifications = NotificationHarness(.authorized, store: value), controller = notifications.controller
        let sendPath = "/api/bots/bot/messages"; server.delayResponse(sendPath)
        let sending = Task { await value.send() }
        try await server.waitForDelayed(sendPath)
        await controller.handle(.reply(NotificationReply(botId: "bot", account: one, text: "Also bring rope", url: "/?bot=bot")))
        XCTAssertEqual(value.selectedBotId, "bot")
        XCTAssertFalse(value.draft.text.contains("rope"), "The draft stays the sent copy while its send is unsettled")
        XCTAssertTrue(value.holdsText(for: "bot"), "The composer says why")
        server.releaseResponse(sendPath); await sending.value
        await value.deliverAdditions()
        XCTAssertEqual(value.draft.text, "Also bring rope")
        XCTAssertFalse(value.holdsText(for: "bot"))
        XCTAssertEqual(server.requests.filter { $0.httpMethod == "POST" && $0.url?.path == sendPath }.count, 1, "The reply is never sent for the person")
        // The draft write is debounced; a slower host gets time without a fixed sleep.
        try await until { server.draftRecord()?["text"] as? String == "Also bring rope" }
    }
    func testAHeldNotificationReplySurvivesARelaunchAndRefusesAnotherAccount() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        value.pendings["bot"] = PendingSubmission(requestId: "request", botId: "bot", text: "Send this", attachments: [], reviewedInterruption: false)
        XCTAssertFalse(value.addNotificationReply("Written for two", botId: "bot", account: NotificationActions.accountMarker("two")))
        XCTAssertNotNil(value.error)
        XCTAssertTrue(value.addNotificationReply("Bring rope", botId: "bot", account: one))
        XCTAssertEqual(value.draft.text, "Send this")
        let relaunched = try store(server)
        await relaunched.deliverAdditions()
        XCTAssertEqual(relaunched.draft.text, "Send this\n\nBring rope", "Without the unsettled send it joins the draft")
        XCTAssertFalse(relaunched.draft.text.contains("two"))
        // Taken once: the first copy finds nothing left to add when its send settles.
        value.pendings["bot"] = nil
        await value.deliverAdditions()
        XCTAssertEqual(value.draft.text, "Send this")
        relaunched.suspend()
    }
    /// Before the unified hold, a second Ask while the first opened its chat replaced the first and was never delivered.
    func testAsksAndRepliesArrivingWhileTheFirstOpensItsChatAllLandInOrder() async throws {
        for source in ["ask", "reply"] {
            let server = NativeMockServer(); server.addFamilyBot()
            let value = try store(server); defer { clean(server, value) }
            server.versionDrafts("family", text: "Milk", revision: 1)
            let notifications = NotificationHarness(.authorized, store: value), controller = notifications.controller
            let account = one
            let arrive = { (text: String) -> Task<Void, Never> in
                if source == "ask" {
                    value.queueAsk(AskRequest(botId: "family", text: text, scope: value.scope ?? "", at: Date()))
                    return Task {}
                }
                return Task { await controller.handle(.reply(NotificationReply(botId: "family", account: account, text: text, url: "/?bot=family"))) }
            }
            // Only the first read waits: a notification opening the chat again reads it once more.
            let path = "/api/bots/family/draft"; server.holdNext(path)
            let first = arrive("First")
            try await server.waitForHeld(path)
            XCTAssertEqual(value.selectedBotId, "family", source)
            let second = arrive("Second")
            // The second arrives while the first chat open still waits on its read.
            try await until { value.additions.count >= 2 || value.draft.text.contains("Second") }
            server.release(path)
            await first.value; await second.value
            await value.deliverAdditions()
            XCTAssertEqual(value.draft.text, "Milk\n\nFirst\n\nSecond", source)
            XCTAssertTrue(value.additions.isEmpty, source)
            value.suspend()
        }
    }
    /// Before this, discarding a send whose assistant held text applied the text inside `pendings.didSet`, then
    /// the discard's own restore wrote over it and the saved copy was already gone.
    func testDiscardingAnUnconfirmedSendRestoresItsDraftThenAddsHeldText() async throws {
        for source in ["reply", "ask"] {
            let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
            server.sendStatus = 503; await value.send()
            XCTAssertNotNil(value.pending, source)
            if source == "reply" {
                XCTAssertTrue(value.addNotificationReply("Also bring rope", botId: "bot", account: one))
            } else {
                value.queueAsk(AskRequest(botId: "bot", text: "Also bring rope", scope: value.scope ?? "", at: Date()))
            }
            await value.deliverAdditions()
            XCTAssertEqual(value.draft.text, "Send this", source)
            value.discardUnconfirmedSubmission()
            XCTAssertEqual(value.draft.text, "Send this", "The discarded send's draft is restored first")
            await value.deliverAdditions()
            XCTAssertEqual(value.draft.text, "Send this\n\nAlso bring rope", source)
            XCTAssertTrue(value.additions.isEmpty, source)
            XCTAssertNil(UserDefaults.standard.data(forKey: value.key(.draftAdditions)!), source)
            let saved = { server.draftSaves().last?.text }
            try await until { saved() == "Send this\n\nAlso bring rope" }
            XCTAssertEqual(saved(), "Send this\n\nAlso bring rope", "It saves like any draft edit")
            value.suspend()
        }
    }
    func testNotNowIsRememberedPerAccountAndNeverReasks() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        let notifications = NotificationHarness(store: value), controller = notifications.controller
        await controller.synchronize()
        XCTAssertTrue(value.deviceNotifications.prompt)
        controller.dismissPrompt()
        XCTAssertFalse(value.deviceNotifications.prompt)
        await controller.synchronize()
        XCTAssertFalse(value.deviceNotifications.prompt, "Not now holds across launches")
        XCTAssertTrue(value.deviceNotifications.canEnable, "Settings can still turn notifications on")
        XCTAssertEqual(notifications.requests, 0)
        server.user = "two"; await value.refreshBootstrap()
        await controller.synchronize()
        XCTAssertTrue(value.deviceNotifications.prompt, "Another account has its own answer")
    }
    func testSettingsSwitchUnregistersThisDeviceAndStaysOffAcrossSyncs() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        let notifications = NotificationHarness(store: value), controller = notifications.controller
        controller.token = String(repeating: "cd", count: 32)
        await controller.synchronize()
        await controller.enable()
        XCTAssertEqual(notifications.devicePuts(server), 1); XCTAssertTrue(value.deviceNotifications.enabled)
        await controller.disable()
        XCTAssertEqual(notifications.deviceDeletes(server), 1); XCTAssertEqual(notifications.unregistrations, 1)
        XCTAssertNil(controller.token); XCTAssertEqual(value.deviceNotifications, .disabledByChoice)
        await controller.synchronize()
        XCTAssertEqual(notifications.devicePuts(server), 1, "A person who turned it off is not registered again by a sync")
        XCTAssertEqual(notifications.registrations, 0)
        XCTAssertEqual(value.deviceNotifications, .disabledByChoice)
        await controller.enable()
        XCTAssertEqual(notifications.registrations, 1, "The switch registers again without asking iOS twice")
        XCTAssertEqual(notifications.requests, 1)
    }
    func testPreviouslyAllowedDeviceKeepsNotificationsUntilTurnedOff() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        let notifications = NotificationHarness(.authorized, store: value), controller = notifications.controller
        controller.token = String(repeating: "ef", count: 32)
        await controller.synchronize()
        XCTAssertEqual(notifications.devicePuts(server), 1); XCTAssertEqual(value.deviceNotifications, .enabledState)
        XCTAssertEqual(notifications.requests, 0)
    }
    func testSynchronizeSkipsUnchangedRegistrationUntilTokenOrAgeChanges() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        let notifications = NotificationHarness(.authorized, store: value), controller = notifications.controller
        var currentTime = Date(timeIntervalSince1970: 1_800_000_000)
        controller.now = { currentTime }
        controller.token = String(repeating: "aa", count: 32)
        await controller.synchronize()
        let configsAfterFirst = server.requestCount("/api/native/push/config")
        XCTAssertEqual(notifications.devicePuts(server), 1)
        XCTAssertEqual(value.deviceNotifications, .enabledState)

        // Second synchronize with nothing changed skips both config and device PUT.
        await controller.synchronize()
        XCTAssertEqual(notifications.devicePuts(server), 1)
        XCTAssertEqual(server.requestCount("/api/native/push/config"), configsAfterFirst)

        // New APNs token invalidates cached acknowledgement and registers again.
        controller.token = String(repeating: "bb", count: 32)
        await controller.synchronize()
        XCTAssertEqual(notifications.devicePuts(server), 2)

        // After 24 hours the cached acknowledgement expires and registers again.
        currentTime = currentTime.addingTimeInterval(NotificationController.registrationRefreshAge)
        await controller.synchronize()
        XCTAssertEqual(notifications.devicePuts(server), 3)

        // The same member signs in again. The server tied the registration to the sign-in that ended, so it is sent again.
        value.replaceClient(token: "second-sign-in")
        await controller.synchronize()
        XCTAssertEqual(notifications.devicePuts(server), 4)
    }
    func testTurningOffDuringAnInFlightRegistrationEndsUnregistered() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        let notifications = NotificationHarness(.authorized, store: value), controller = notifications.controller
        controller.token = String(repeating: "ab", count: 32)
        let path = "/api/native/push/device"
        server.holdNext(path)
        let sync = Task { await controller.synchronize() }
        try await server.waitForHeld(path)
        await controller.disable()
        XCTAssertEqual(notifications.deviceDeletes(server), 1)
        server.release(path); await sync.value
        XCTAssertEqual(server.requests.last { $0.url?.path == path }?.httpMethod, "DELETE", "The late registration is removed again")
        XCTAssertEqual(value.deviceNotifications, .disabledByChoice)
    }
    func testAnAccountSwitchDuringTurnOffSyncsTheNewAccountWhenItEnds() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        let notifications = NotificationHarness(.authorized, store: value), controller = notifications.controller
        controller.token = String(repeating: "ab", count: 32)
        await controller.synchronize()
        let path = "/api/native/push/device"
        server.holdNext(path)
        let turningOff = Task { await controller.disable() }
        try await server.waitForHeld(path)
        server.user = "two"; await value.refreshBootstrap()
        value.deviceNotifications = DeviceNotificationState()
        await controller.synchronize()
        server.release(path); await turningOff.value
        try await until { value.deviceNotifications == .enabledState }
        XCTAssertEqual(value.deviceNotifications, .enabledState, "The new account's own state replaces Checking")
    }
    func testEnableDuringACleanupSyncEndsRegistered() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        let notifications = NotificationHarness(.authorized, store: value), controller = notifications.controller
        controller.token = String(repeating: "ab", count: 32)
        await controller.synchronize(); await controller.disable()
        controller.token = String(repeating: "ab", count: 32)
        let path = "/api/native/push/device"
        server.holdNext(path)
        let cleanup = Task { await controller.synchronize() }
        try await server.waitForHeld(path)
        await controller.enable()
        server.release(path); await cleanup.value
        XCTAssertEqual(server.requests.last { $0.url?.path == path }?.httpMethod, "PUT", "The late removal is followed by registering again")
        XCTAssertEqual(value.deviceNotifications, .enabledState)
    }
    func testFailedTurnOffKeepsSwitchOnAndRetryRecovers() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        let notifications = NotificationHarness(.authorized, store: value), controller = notifications.controller
        controller.token = String(repeating: "ab", count: 32)
        await controller.synchronize()
        server.setOffline(true)
        await controller.disable()
        XCTAssertTrue(value.deviceNotifications.enabled, "The server may still deliver here")
        XCTAssertNotNil(value.deviceNotifications.error); XCTAssertFalse(value.deviceNotifications.busy)
        server.setOffline(false)
        await controller.retry()
        XCTAssertNil(value.deviceNotifications.error); XCTAssertEqual(value.deviceNotifications, .enabledState)
    }
    func testColdLaunchWithSavedSignInStaysConnectingThroughAnOutageAndRecovers() async throws {
        let server = NativeMockServer(), value = launchedStore(server, token: "saved-session"); defer { clean(server, value) }
        server.failBootstrap(status: 503)
        await value.restore()
        XCTAssertTrue(value.connectingToHousehold, "An outage keeps the connecting screen, not the sign-in controls")
        XCTAssertTrue(value.appUnavailable)
        server.failBootstrap(status: 200)
        await value.restore()
        XCTAssertFalse(value.connectingToHousehold); XCTAssertNotNil(value.bootstrap)
    }
    func testFailedAttachmentBlocksSendUntilRetryOrRemovalAndNeverSendsAutomatically() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("native-upload-\(UUID().uuidString).txt")
        try Data("Attachment to keep".utf8).write(to: file); defer { try? FileManager.default.removeItem(at: file) }
        server.failUploads(true)
        // As on the web, a message on its way must finish sending before files can be attached.
        value.sendingRequests[value.selectedBotId ?? "bot"] = "test-request"
        await value.uploads.attach(urls: [file])
        XCTAssertEqual(value.uploads.notice, [AppStore.attachWhileSending]); XCTAssertTrue(value.uploads.items.isEmpty)
        value.sendingRequests = [:]
        await value.uploads.attach(urls: [file])
        XCTAssertEqual(value.uploads.items.count, 1); XCTAssertNotNil(value.uploads.items.first?.error)
        XCTAssertFalse(value.canSend); XCTAssertTrue(value.draft.attachments.isEmpty)
        server.failUploads(false)
        await value.uploads.retry(try XCTUnwrap(value.uploads.items.first?.id))
        XCTAssertTrue(value.uploads.items.isEmpty); XCTAssertEqual(value.draft.attachments.count, 1)
        XCTAssertTrue(value.canSend); XCTAssertEqual(server.requestCount("/api/bots/bot/messages"), 0)
        server.failUploads(true)
        await value.uploads.attach(urls: [file])
        value.uploads.remove(try XCTUnwrap(value.uploads.items.first?.id))
        XCTAssertTrue(value.canSend)
    }
    func testAttachmentBatchKeepsAvailableFilesAndExplainsOverflow() async throws {
        let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("native-slots-\(UUID().uuidString).txt")
        try Data("Next attachment".utf8).write(to: file); defer { try? FileManager.default.removeItem(at: file) }
        value.draft.attachments = (0..<9).map { FileRef(id: "existing-\($0)", name: "Existing.txt", mime: "text/plain") }
        await value.uploads.attach(urls: [file, file])
        XCTAssertEqual(value.draft.attachments.count, 10)
        XCTAssertEqual(value.uploads.notice, ["A message can carry up to 10 attachments, so 1 of these wasn't added."])
        XCTAssertTrue(value.uploads.items.isEmpty)
    }
}
