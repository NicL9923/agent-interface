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
    // The bootstrap is read every 45 seconds: 41 seconds on, it is due in four.
    time += .seconds(41)
    value.streamHeardAt = time; value.conversationRefreshedAt = time
    XCTAssertEqual(value.nextPollDue, .seconds(4))
    XCTAssertEqual(value.nextPollDelay, .seconds(4))
    // The open chat's fallback read comes every 30 seconds while its stream is live.
    value.bootstrapRefreshedAt = time
    value.conversationRefreshedAt = time - .seconds(23)
    XCTAssertEqual(value.nextPollDelay, .seconds(7))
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
}
