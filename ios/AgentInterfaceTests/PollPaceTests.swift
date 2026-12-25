import SwiftUI
import XCTest
@testable import AgentInterface

/// How long the foreground poll loop waits between passes: its working pace while anything is in
/// hand, the read-retry backoff after failed bootstraps, and a long idle wait while both change
/// streams are live, ended early by anything a pass acts on.
@MainActor final class PollPaceTests: NativeContractTestCase {
  func testWaitsTheRetryBackoffAfterFailuresTheWorkingPaceWhenBusyAndUntilTheNextDueRefreshWhenIdle() {
    let cases: [(String, Int, Bool, Duration?, Duration)] = [
      ("a failure outranks idle", 2, true, .seconds(30), .seconds(2)),
      ("busy", 0, false, .seconds(30), .milliseconds(1_500)),
      ("idle with nothing due", 0, true, nil, .seconds(12)),
      ("idle with a refresh due later than the ceiling", 0, true, .seconds(45), .seconds(12)),
      ("idle until a refresh falls due", 0, true, .seconds(5), .seconds(5)),
      ("idle with a refresh due at once keeps the working pace", 0, true, .milliseconds(200), .milliseconds(1_500)),
      ("idle with a refresh already overdue", 0, true, .seconds(-3), .milliseconds(1_500)),
    ]
    for (name, failures, idle, due, expected) in cases {
      XCTAssertEqual(AppStore.pollDelay(failures: failures, idle: idle, nextDue: due), expected, name)
    }
  }

  /// A store whose household and chat streams are both connected and just heard, with nothing waiting.
  private func idleStore(_ server: NativeMockServer, at time: ContinuousClock.Instant) throws -> AppStore {
    let value = try store(server)
    value.now = { time }
    value.rosterStreamLive = true
    value.eventTask = Task {}
    value.eventBotId = "bot"
    value.streamHeardAt = time
    value.conversationRefreshedAt = time
    value.bootstrapRefreshedAt = time
    return value
  }

  func testSlowsToTheIdleCeilingOnlyWhileBothStreamsAreLiveAndNothingWaits() throws {
    let time = ContinuousClock.now
    let server = NativeMockServer(), value = try idleStore(server, at: time); defer { clean(server, value) }
    XCTAssertEqual(value.bootstrap?.connection.connected, true, "The fixture's roster is connected")
    XCTAssertTrue(value.pollIdle)
    XCTAssertEqual(value.nextPollDelay, .seconds(12))
    // Home, with no chat on screen, needs only the household stream.
    value.conversationShown("bot", false)
    value.eventTask = nil; value.streamHeardAt = nil
    XCTAssertTrue(value.pollIdle)
    XCTAssertEqual(value.nextPollDelay, .seconds(12))
  }

  func testKeepsTheWorkingPaceWhileAnythingNeedsAPass() throws {
    let time = ContinuousClock.now
    let busy: [(String, (AppStore) -> Void)] = [
      ("the household stream is down", { $0.rosterStreamLive = false }),
      ("the chat's stream is not connected", { $0.eventTask = nil }),
      ("the chat's stream follows another chat", { $0.eventBotId = "other" }),
      ("the chat's stream went silent", { $0.streamHeardAt = time - .seconds(61) }),
      ("the chat was never read", { $0.conversationRefreshedAt = nil }),
      ("a send waits to be confirmed", {
        $0.pending = PendingSubmission(requestId: "r1", botId: "bot", text: "hi", attachments: [], reviewedInterruption: false)
      }),
      ("a file waits to upload", {
        $0.uploads.items.append(AttachmentUpload(botId: "bot", url: URL(fileURLWithPath: "/dev/null"), name: "a.txt", mime: "text/plain"))
      }),
      ("the app is unavailable", { $0.appUnavailable = true }),
      ("the device is offline", { $0.deviceOffline = true }),
      ("the bootstrap was never read", { $0.bootstrapRefreshedAt = nil }),
    ]
    for (name, change) in busy {
      let server = NativeMockServer(), value = try idleStore(server, at: time)
      change(value)
      XCTAssertFalse(value.pollIdle, name)
      XCTAssertEqual(value.nextPollDelay, .milliseconds(1_500), name)
      clean(server, value)
    }
  }

  func testAFailedBootstrapWaitsItsBackoffEvenWithBothStreamsLive() throws {
    let time = ContinuousClock.now
    let server = NativeMockServer(), value = try idleStore(server, at: time); defer { clean(server, value) }
    value.failures = 3
    XCTAssertEqual(value.nextPollDelay, .seconds(4))
  }

  func testAnIdleWaitEndsWhenTheBootstrapOrTheChatFallbackReadFallsDue() throws {
    var time = ContinuousClock.now
    let server = NativeMockServer(), value = try idleStore(server, at: time); defer { clean(server, value) }
    value.now = { time }
    // While the household stream is live, bootstrap falls back every 5 minutes: 296 s on, it is due in four.
    time += .seconds(296)
    value.streamHeardAt = time; value.conversationRefreshedAt = time
    XCTAssertEqual(value.nextPollDue, .seconds(4))
    XCTAssertEqual(value.nextPollDelay, .seconds(4))
    // The open chat's fallback read comes every 2 minutes while its stream is live.
    value.bootstrapRefreshedAt = time
    value.conversationRefreshedAt = time - .seconds(113)
    XCTAssertEqual(value.nextPollDelay, .seconds(7))
  }

  func testBootstrapFallsBackEvery45SecondsWhenTheHouseholdStreamIsDown() async throws {
    var time = ContinuousClock.now
    let server = NativeMockServer(), value = try idleStore(server, at: time); defer { clean(server, value) }
    value.now = { time }
    value.rosterStreamLive = false
    XCTAssertEqual(value.currentBootstrapInterval, .seconds(45))
    let before = server.requestCount("/api/bootstrap")
    time += .seconds(44)
    await value.refreshBootstrap(ifDue: true)
    XCTAssertEqual(server.requestCount("/api/bootstrap"), before)
    time += .seconds(1)
    await value.refreshBootstrap(ifDue: true)
    XCTAssertEqual(server.requestCount("/api/bootstrap"), before + 1)
  }

  func testASignInAboutToNeedRenewingKeepsTheWorkingPace() throws {
    let time = ContinuousClock.now
    let server = NativeMockServer(), value = try idleStore(server, at: time); defer { clean(server, value) }
    let key = DeviceDefaults.expiry(server.origin)
    defer { UserDefaults.standard.removeObject(forKey: key) }
    UserDefaults.standard.set(ServerDate.string(Date().addingTimeInterval(7 * 24 * 3600)), forKey: key)
    XCTAssertTrue(value.pollIdle, "A week left is nothing to renew")
    UserDefaults.standard.set(ServerDate.string(Date().addingTimeInterval(30)), forKey: key)
    XCTAssertFalse(value.pollIdle, "Inside the critical window the next pass renews or expires the sign-in")
    UserDefaults.standard.set(ServerDate.string(Date().addingTimeInterval(24 * 3600)), forKey: key)
    XCTAssertFalse(value.pollIdle, "Inside the renewal window the next pass renews")
  }

  @MainActor private final class Finished { var done = false }

  /// Starts a long wait as the loop would, ends it with `end`, and checks it ended without waiting it out.
  private func pause(_ value: AppStore, endedBy end: (Task<Void, Never>) -> Void,
                     file: StaticString = #filePath, line: UInt = #line) async throws {
    let finished = Finished()
    let pause = Task { await value.pollPause(.seconds(600)); finished.done = true }
    try await until({ value.pollSleep != nil }, file: file, line: line)
    end(pause)
    try await until({ finished.done }, file: file, line: line)
    XCTAssertNil(value.pollSleep, file: file, line: line)
    // A wait that did not end has failed above; cancelling it keeps the test from sitting out 600 seconds.
    pause.cancel()
    await pause.value
  }

  func testWakingEndsTheWaitAtOnce() async throws {
    let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
    try await pause(value) { _ in value.wakePoll() }
  }

  func testASendThatNeedsConfirmingWakesAnIdleLoop() async throws {
    let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
    try await pause(value) { _ in
      value.pending = PendingSubmission(requestId: "r1", botId: "bot", text: "hi", attachments: [], reviewedInterruption: false)
    }
  }

  func testOpeningAChatWakesAnIdleLoop() async throws {
    let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
    value.conversationShown("bot", false)
    // `followChanged` acts only while polling runs; a handle stands in for the loop.
    value.pollTask = Task {}
    try await pause(value) { _ in value.conversationShown("bot", true) }
  }

  func testCancellingTheLoopEndsTheWait() async throws {
    let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
    // `stopPolling` cancels the loop's task, which must not sit out the rest of an idle wait.
    try await pause(value) { loop in loop.cancel() }
  }

  func testAnUnconfirmedRosterStillReadsAChatWhoseStreamIsDown() throws {
    let time = ContinuousClock.now
    let server = NativeMockServer(), value = try idleStore(server, at: time); defer { clean(server, value) }
    // One assistant reports `disconnected`, while the runtime answers for the rest.
    value.unwellBootstrapCount = 6
    XCTAssertEqual(value.nextPollDelay, .seconds(45), "The live stream follows the chat")
    value.streamHeardAt = nil
    XCTAssertEqual(value.nextPollDelay, .milliseconds(1_500))
  }

  func testUnwellBootstrapAnswersBackOffAndResetOnceConnected() async throws {
    let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
    var time = ContinuousClock.now
    value.now = { time }
    value.pollTask = Task {}
    server.disconnect(true)

    let expected: [Duration] = [.seconds(1), .seconds(2), .seconds(4), .seconds(8), .seconds(16), .seconds(45), .seconds(45)]
    var count = server.requestCount("/api/bootstrap")
    for delay in expected {
      _ = await value.pollOnce()
      count += 1
      XCTAssertEqual(server.requestCount("/api/bootstrap"), count, "Bootstrap should run when due")
      XCTAssertEqual(value.nextPollDelay, delay)
      time += delay - .milliseconds(500)
      _ = await value.pollOnce()
      XCTAssertEqual(server.requestCount("/api/bootstrap"), count, "Bootstrap must wait out \(delay)")
      time += .milliseconds(500)
    }

    // One healthy answer resets the backoff.
    server.disconnect(false)
    _ = await value.pollOnce()
    count += 1
    XCTAssertEqual(server.requestCount("/api/bootstrap"), count)

    // Disconnecting again starts from 1 second, not 45.
    server.disconnect(true)
    await value.refreshBootstrap()
    XCTAssertEqual(value.nextPollDelay, .seconds(1))

    // Network path change resets the backoff and makes bootstrap due at once.
    time += .seconds(1)
    _ = await value.pollOnce()
    XCTAssertEqual(value.nextPollDelay, .seconds(2))
    value.handleNetworkPathChanged()
    _ = await value.pollOnce()
    XCTAssertEqual(value.nextPollDelay, .seconds(1))

    // Reconnect resets the backoff.
    time += .seconds(1)
    _ = await value.pollOnce()
    XCTAssertEqual(value.nextPollDelay, .seconds(2))
    await value.reconnect()
    XCTAssertEqual(value.nextPollDelay, .seconds(1))

    // Resume resets the backoff as well.
    time += .seconds(1)
    _ = await value.pollOnce()
    XCTAssertEqual(value.nextPollDelay, .seconds(2))
    value.suspend(forBackground: true)
    await value.resume()
    value.stopPolling()
    _ = await value.pollOnce()
    XCTAssertEqual(value.nextPollDelay, .seconds(1))
  }

  func testInactiveTransitionKeepsBothStreamsOpenAndSkipsFullResume() async throws {
    let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
    server.serveEventStreams()
    _ = await value.pollOnce()
    try await until {
      server.requestCount("/api/events") == 1 && server.requestCount("/api/bots/bot/events") == 1
        && server.requestCount("/api/bootstrap") == 1 && value.conversationReadsInFlight == 0
    }
    server.sendHousehold("ping", raw: "10")
    try await until { value.rosterStreamLive && value.streamingChanges(of: "bot") }

    let eventsBefore = server.requestCount("/api/events")
    let chatEventsBefore = server.requestCount("/api/bots/bot/events")
    let bootstrapsBefore = server.requestCount("/api/bootstrap")

    let controller = ScenePhaseController()
    var foregrounds = 0, backgrounds = 0, liveForegrounds = 0, liveBackgrounds = 0, locks = 0, scheduled = 0, syncs = 0
    var openedLinks: [URL] = []
    var pendingLink: IntentLinks.Pending? = IntentLinks.Pending(url: URL(string: "agentinterface://open?view=today")!, at: Date())
    controller.tickMinuteClock = {}
    controller.deviceForegrounded = { foregrounds += 1 }
    controller.deviceBackgrounded = { backgrounds += 1 }
    controller.refreshWidgets = {}
    controller.takePendingIntentLink = { defer { pendingLink = nil }; return pendingLink }
    controller.openIntentLink = { url, _ in openedLinks.append(url) }
    controller.synchronizeNotifications = { syncs += 1 }
    controller.liveActivityForeground = { liveForegrounds += 1 }
    controller.liveActivityBackground = { liveBackgrounds += 1 }
    controller.refreshFocus = { _ in }
    controller.refreshSavedRoutines = { _ in }
    controller.lockBiometricGate = { locks += 1 }
    controller.scheduleBackgroundRefresh = { scheduled += 1 }

    // Going inactive (Control Center / banner) keeps streams warm and skips background teardown.
    controller.handle(from: .active, to: .inactive, store: value)
    XCTAssertFalse(value.suspended)
    XCTAssertFalse(value.leftForBackground)
    XCTAssertTrue(value.rosterStreamLive)
    XCTAssertTrue(value.streamingChanges(of: "bot"))
    XCTAssertEqual(backgrounds, 0)
    XCTAssertEqual(liveBackgrounds, 0)
    XCTAssertEqual(locks, 0)

    // Returning from plain inactive opens any pending Control Center link without reconnecting streams.
    if let task = controller.handle(from: .inactive, to: .active, store: value) { await task.value }
    XCTAssertEqual(openedLinks.map(\.absoluteString), ["agentinterface://open?view=today"])
    XCTAssertTrue(value.rosterStreamLive)
    XCTAssertTrue(value.streamingChanges(of: "bot"))
    XCTAssertEqual(server.requestCount("/api/events"), eventsBefore)
    XCTAssertEqual(server.requestCount("/api/bots/bot/events"), chatEventsBefore)
    XCTAssertEqual(server.requestCount("/api/bootstrap"), bootstrapsBefore)
    XCTAssertEqual(foregrounds, 0)
    XCTAssertEqual(liveForegrounds, 0)
    XCTAssertEqual(syncs, 0)

    // Going to background performs the full teardown including locking BiometricGate.
    controller.handle(from: .active, to: .inactive, store: value)
    controller.handle(from: .inactive, to: .background, store: value)
    XCTAssertTrue(value.suspended)
    XCTAssertTrue(value.leftForBackground)
    XCTAssertFalse(value.rosterStreamLive)
    XCTAssertEqual(backgrounds, 1)
    XCTAssertEqual(liveBackgrounds, 1)
    XCTAssertEqual(locks, 1)
    XCTAssertEqual(scheduled, 1)

    // Returning from background passes through inactive then active and runs full resume.
    controller.handle(from: .background, to: .inactive, store: value)
    if let task = controller.handle(from: .inactive, to: .active, store: value) { await task.value }
    XCTAssertFalse(value.suspended)
    XCTAssertEqual(foregrounds, 1)
    XCTAssertEqual(liveForegrounds, 1)
    XCTAssertEqual(syncs, 1)

    // A scene launched in the background never moved there, and still resumes in full.
    controller.handle(from: .background, to: .inactive, store: value)
    if let task = controller.handle(from: .inactive, to: .active, store: value) { await task.value }
    XCTAssertEqual(foregrounds, 2)
    XCTAssertEqual(syncs, 2)
  }
}
