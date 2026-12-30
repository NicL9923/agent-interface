import UIKit
import SwiftUI
import XCTest
@testable import AgentInterface

/// A timer the test releases by hand, standing in for `Task.sleep` in the read retry. Each
/// wait is recorded; `release` ends every wait asked for so far, and cancellation ends one early.
@MainActor final class HeldPauses {
  private(set) var waits: [Duration] = []
  private(set) var cancelled = 0
  /// Waits asked for and not yet over. Release only once the one to end is waiting.
  private(set) var waiting = 0
  private var released = 0
  func pause(_ duration: Duration) async throws {
    waits.append(duration)
    let ticket = waits.count
    waiting += 1
    defer { waiting -= 1 }
    do {
      // Timer: stands in for the production timer, so only `release` or cancellation ends it.
      while released < ticket { try await Task.sleep(for: .milliseconds(5)) }
    } catch {
      cancelled += 1
      throw error
    }
  }
  func release() { released = waits.count }
}

/// A timer on the test's clock: each wait ends once the test moves its time past the wait's end,
/// as `Task.sleep` does on the real one. A timer replaced meanwhile is cancelled, as in production.
@MainActor final class ClockPauses {
  /// Each wait's end, in the order the timers asked.
  private(set) var waits: [ContinuousClock.Instant] = []
  private let clock: () -> ContinuousClock.Instant
  init(clock: @escaping () -> ContinuousClock.Instant) { self.clock = clock }
  func pause(until end: ContinuousClock.Instant) async throws {
    waits.append(end)
    // Timer: stands in for the production timer, ending when the test's clock reaches its end.
    while clock() < end { try await Task.sleep(for: .milliseconds(5)) }
  }
}

// When a lost connection goes on screen, at the edges the web's tests/network/outage.test.ts covers: after a
// grace period that hides blips, at once when waiting cannot fix it, in more words once it lasts,
// and never as a flash. The state machine takes the time as an argument, so every edge is exact.
final class OutageTests: XCTestCase {
  private let start = ContinuousClock.now
  private func at(_ ms: Int) -> ContinuousClock.Instant { start + .milliseconds(ms) }
  private let grace = 3_000, lasting = 10_000, minimum = 1_000
  /// The owner's timer reaching `ms`: every step due by then is taken.
  private func tick(_ outage: inout Outage, _ ms: Int) { outage.advance(to: at(ms)) }

  func testShowsAfterTheGracePeriodNotAMillisecondSoonerAndClearsWhenItEnds() {
    var outage = Outage()
    outage.update(down: true, at: at(0))
    XCTAssertEqual(outage.deadline, at(grace), "The owner's timer is asked for the end of the grace period")
    tick(&outage, grace - 1)
    XCTAssertFalse(outage.shown); XCTAssertTrue(outage.pending)
    tick(&outage, grace)
    XCTAssertTrue(outage.shown); XCTAssertFalse(outage.lasting); XCTAssertFalse(outage.lingering)
    outage.update(down: false, at: at(grace + minimum))
    XCTAssertFalse(outage.shown); XCTAssertFalse(outage.lingering)
    XCTAssertNil(outage.deadline)
  }

  func testNeverShowsALossThatEndsInsideTheGracePeriodAndTimesTheNextFromItsOwnStart() {
    var outage = Outage()
    outage.update(down: true, at: at(0))
    outage.update(down: false, at: at(grace - 1))
    // A timer that was set for the grace period runs anyway, after the loss ended.
    tick(&outage, grace + 1)
    XCTAssertFalse(outage.shown); XCTAssertNil(outage.deadline)
    outage.update(down: true, at: at(5_000))
    tick(&outage, 5_000 + grace - 1)
    XCTAssertFalse(outage.shown)
    tick(&outage, 5_000 + grace)
    XCTAssertTrue(outage.shown)
  }

  func testCountsAsLastingTenSecondsAfterItBeganNotAMillisecondSooner() {
    var outage = Outage()
    outage.update(down: true, at: at(0))
    tick(&outage, grace)
    XCTAssertEqual(outage.deadline, at(lasting))
    tick(&outage, lasting - 1)
    XCTAssertTrue(outage.shown); XCTAssertFalse(outage.lasting)
    tick(&outage, lasting)
    XCTAssertTrue(outage.lasting)
    XCTAssertNil(outage.deadline, "Nothing waits on the clock once it explains itself")
  }

  func testShowsADefiniteLossAtOnceAndAsLastingWhetherItStartsOrBecomesDefinite() {
    var outage = Outage()
    outage.update(down: true, definite: true, at: at(0))
    XCTAssertTrue(outage.shown); XCTAssertTrue(outage.lasting)
    outage.update(down: false, at: at(minimum))
    XCTAssertFalse(outage.shown)
    // A loss still inside its grace period that turns out to need a person stops waiting.
    outage.update(down: true, at: at(5_000))
    tick(&outage, 5_000 + grace - 1)
    XCTAssertFalse(outage.shown)
    outage.update(down: true, definite: true, at: at(5_000 + grace - 1))
    XCTAssertTrue(outage.shown); XCTAssertTrue(outage.lasting)
  }

  // What made a loss certain can pass while the loss goes on. A notice already on screen must not
  // hide for the rest of a grace period and come back, or fall back to its one-line form.
  func testStaysAsItIsWhenALossThatWasDefiniteStopsBeingDefinite() {
    for after in [nil, 1_000] {
      var outage = Outage()
      if let after { outage.update(down: true, at: at(0)); tick(&outage, after) }
      let now = after ?? 0
      outage.update(down: true, definite: true, at: at(now))
      outage.update(down: true, definite: false, at: at(now))
      tick(&outage, now + grace)
      XCTAssertTrue(outage.shown, "definite from \(after.map { "\($0) ms" } ?? "its start")")
      XCTAssertTrue(outage.lasting, "definite from \(after.map { "\($0) ms" } ?? "its start")")
    }
  }

  // The minimum time is the notice's, from when it was drawn. Learning more about the loss later
  // does not start it again.
  func testClearsANoticeShownLongEnoughAtOnceThoughTheLossBecameDefiniteMeanwhile() {
    var outage = Outage()
    outage.update(down: true, at: at(0))
    tick(&outage, grace)
    outage.update(down: true, definite: true, at: at(grace + minimum))
    outage.update(down: false, at: at(grace + minimum + minimum / 2))
    XCTAssertFalse(outage.shown); XCTAssertFalse(outage.lingering)
  }

  func testKeepsANoticeThatJustAppearedForASecondAfterTheLossEndsThenClearsIt() {
    var outage = Outage()
    outage.update(down: true, at: at(0))
    tick(&outage, grace)
    outage.update(down: false, at: at(grace))
    XCTAssertTrue(outage.shown); XCTAssertTrue(outage.lingering); XCTAssertFalse(outage.spoken)
    XCTAssertEqual(outage.deadline, at(grace + minimum))
    tick(&outage, grace + minimum - 1)
    XCTAssertTrue(outage.shown)
    tick(&outage, grace + minimum)
    XCTAssertFalse(outage.shown); XCTAssertFalse(outage.lingering)
  }

  // A lingering notice keeps the words it had: one that named its reason does not shrink to one line.
  func testKeepsALingeringNoticeInTheFormItHad() {
    var outage = Outage()
    outage.update(down: true, definite: true, at: at(0))
    outage.update(down: false, at: at(minimum - 1))
    XCTAssertTrue(outage.shown); XCTAssertTrue(outage.lasting); XCTAssertTrue(outage.lingering)
  }

  // A timer held back, as in a suspended app, can draw the notice long after it was due. The second
  // counts from when it was drawn, or the next successful read would flash it.
  func testKeepsANoticeASecondFromWhenItWasFirstDrawnHoweverLateThatWas() {
    var outage = Outage()
    outage.update(down: true, at: at(0))
    let late = grace + 2 * minimum
    tick(&outage, late)
    XCTAssertTrue(outage.shown)
    outage.update(down: false, at: at(late))
    XCTAssertTrue(outage.shown)
    tick(&outage, late + minimum - 1)
    XCTAssertTrue(outage.shown)
    tick(&outage, late + minimum)
    XCTAssertFalse(outage.shown)
  }

  // The read that ends a loss can land before the grace period's timer runs, though after its
  // deadline. The loss was never on screen while it was one, so it is not drawn now, and is no recovery.
  func testShowsNothingAndCountsNoRecoveryWhenTheLossEndsAsItsGracePeriodDoes() {
    var outage = Outage()
    outage.update(down: true, at: at(0))
    outage.update(down: false, at: at(grace + 1))
    tick(&outage, grace + 1)
    XCTAssertFalse(outage.shown); XCTAssertEqual(outage.recoveries, 0)
  }

  // A loss belongs to what it was a loss of, such as one chat. Another chat neither inherits its
  // notice nor the time it had already been down.
  func testStartsOverForAnotherScopeNothingLingersAndItsOwnLossWaitsItsOwnGracePeriod() {
    var outage = Outage()
    outage.update(down: true, scope: "a", at: at(0))
    tick(&outage, grace)
    XCTAssertTrue(outage.shown)
    outage.update(down: false, scope: "b", at: at(grace + 10))
    XCTAssertFalse(outage.shown, "Nothing lingers over the other scope")
    outage.update(down: true, scope: "b", at: at(grace + 10))
    tick(&outage, grace + 10 + grace - 1)
    XCTAssertFalse(outage.shown)
    tick(&outage, grace + 10 + grace)
    XCTAssertTrue(outage.shown)
    // Still down, but for a third scope from the first moment: its own grace period again.
    outage.update(down: true, scope: "c", at: at(10_000))
    XCTAssertFalse(outage.shown)
  }

  func testCarriesALossThatReturnsWhileItsNoticeLingersAsTheSameOutage() {
    var outage = Outage()
    outage.update(down: true, at: at(0))
    tick(&outage, grace)
    outage.update(down: false, at: at(grace))
    outage.update(down: true, at: at(grace + minimum - 1))
    // No new grace period hides it, and it lasts from when it first began.
    XCTAssertTrue(outage.shown); XCTAssertFalse(outage.lingering)
    tick(&outage, lasting - 1)
    XCTAssertFalse(outage.lasting)
    tick(&outage, lasting)
    XCTAssertTrue(outage.lasting)
  }

  func testGivesALossThatFollowsAClearedNoticeItsOwnGracePeriod() {
    var outage = Outage()
    outage.update(down: true, at: at(0))
    tick(&outage, grace)
    outage.update(down: false, at: at(grace))
    tick(&outage, grace + minimum)
    outage.update(down: true, at: at(grace + minimum))
    tick(&outage, grace + minimum + grace - 1)
    XCTAssertFalse(outage.shown)
    tick(&outage, grace + minimum + grace)
    XCTAssertTrue(outage.shown)
  }

  // What tells VoiceOver the connection is back: a loss that was on screen ended because the
  // connection returned. One that never showed, or that ended by leaving its scope, is no recovery.
  func testCountsALossThatWasOnScreenAndCameBackAtTheMomentItDoes() {
    var outage = Outage()
    outage.update(down: true, at: at(0))
    tick(&outage, grace)
    XCTAssertEqual(outage.recoveries, 0)
    outage.update(down: false, at: at(grace))
    XCTAssertEqual(outage.recoveries, 1); XCTAssertTrue(outage.lingering)
    // The notice running out its minimum time is not a second recovery, whatever else changes meanwhile.
    outage.update(down: false, definite: true, at: at(grace + 10))
    tick(&outage, grace + minimum)
    XCTAssertEqual(outage.recoveries, 1); XCTAssertFalse(outage.shown)
  }

  func testCountsNoRecoveryForALossThatNeverShowedOrWasLeftWithItsScope() {
    var outage = Outage()
    outage.update(down: true, at: at(0))
    outage.update(down: false, at: at(grace - 1))
    XCTAssertEqual(outage.recoveries, 0)
    outage.update(down: true, scope: "a", at: at(5_000))
    tick(&outage, 5_000 + grace)
    outage.update(down: false, scope: "b", at: at(5_000 + grace))
    tick(&outage, 9_000 + minimum)
    XCTAssertEqual(outage.recoveries, 0)
  }
}

// How soon a failure is read again. The first retry comes a second after the failure, so most
// losses are over before their 3-second grace period ends and nothing ever shows.
final class ReadRetryTests: XCTestCase {
  func testReadsAgainAfterOneTwoFourEightSixteenThenEveryThirtySeconds() {
    XCTAssertEqual((1...8).map(ReadRetry.delay(after:)), [1, 2, 4, 8, 16, 30, 30, 30].map { .seconds($0) })
  }
  func testThePollWaitsTheSameAfterFailedBootstrapsAndItsUsualPaceOtherwise() {
    XCTAssertEqual(AppStore.pollDelay(failures: 0), .milliseconds(1_500))
    XCTAssertEqual((1...7).map(AppStore.pollDelay(failures:)), [1, 2, 4, 8, 16, 30, 30].map { .seconds($0) })
  }
}

// What the connection notice says, from the web's tests/network/connection-copy.test.ts.
final class ConnectionCopyTests: XCTestCase {

  /// Asserts `Vectors/connection-copy.json`, which tests/network/connection-copy.test.ts checks against the
  /// web's `connectionCopy`, so the two copies of the notice cannot drift.
  func testSaysWhatTheWebSaysForEveryConnectionState() throws {
    struct Case: Decodable {
      struct State: Decodable {
        var connected: Bool?; var code: String?; var offline: Bool?; var appUnavailable: Bool?
        var chatOnly: Bool?; var lasting: Bool?; var hasDraft: Bool?
      }
      struct Copy: Decodable { var title: String; var detail: String?; var setup: Bool? }
      var name: String; var state: State; var copy: Copy
    }
    struct Vectors: Decodable { var cases: [Case] }
    let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("Vectors/connection-copy.json")
    let vectors = try JSONDecoder().decode(Vectors.self, from: Data(contentsOf: url))
    XCTAssertFalse(vectors.cases.isEmpty)
    for item in vectors.cases {
      let state = item.state
      let connection = RuntimeStatus(connected: state.connected ?? false, code: state.code)
      let copy = ConnectionCopy.of(connection: connection, offline: state.offline ?? false, appUnavailable: state.appUnavailable ?? false,
        chatOnly: state.chatOnly ?? false, lasting: state.lasting ?? false, hasDraft: state.hasDraft ?? false)
      XCTAssertEqual(copy, ConnectionCopy(title: item.copy.title, detail: item.copy.detail, setup: item.copy.setup ?? false), item.name)
      if state.offline != true && state.appUnavailable != true && state.chatOnly != true {
        XCTAssertEqual(ConnectionCopy.needsSetup(connection), item.copy.setup ?? false, item.name)
      }
    }
    XCTAssertFalse(ConnectionCopy.needsSetup(nil))
  }

  func testSpeaksTheTitleAsASentenceAndAddsNoPeriodAfterAnEllipsis() {
    XCTAssertEqual(ConnectionCopy(title: "Reconnecting…").spoken, "Reconnecting…")
    XCTAssertEqual(ConnectionCopy(title: "Can't reach the app", detail: "We'll keep trying.").spoken, "Can't reach the app. We'll keep trying.")
    XCTAssertEqual(ConnectionCopy(title: "The server is reachable. One step remains.", detail: "More.").spoken, "The server is reachable. One step remains. More.")
  }
}

// The store's two outages, as the screen and VoiceOver see them: the household's and the open chat's.
// The clock and the timer are the test's, so each step happens exactly when the test moves time.
@MainActor final class ConnectionStateStoreTests: XCTestCase {
  private var time = ContinuousClock.now
  private var start = ContinuousClock.now
  private lazy var timers = ClockPauses { [unowned self] in self.time }
  private var said: [String] = []

  private func store(connection: String = #"{"connected":true}"#, worked: Bool = true) throws -> AppStore {
    let value = AppStore()
    value.widgetSnapshotURL = nil
    value.now = { [unowned self] in self.time }
    value.outagePause = { [timers] in try await timers.pause(until: $0) }
    value.announce = { [unowned self] in self.said.append($0) }
    let status = try JSONDecoder().decode(RuntimeStatus.self, from: Data(connection.utf8))
    value.bootstrap = try minimalBootstrap(bots: [fixtureBot("ranch", activity: .working), fixtureBot("barn")]) { $0.connection = status }
    // A session in which a household read has answered with the runtime connected, unless told otherwise.
    value.bootstrapAnswered = worked
    value.everConnected = worked
    value.selectedBotId = "ranch"
    value.conversationShown("ranch", true)
    value.draftReady = true
    value.updateActivity()
    return value
  }
  /// Moves the test's clock to `ms` after the start and lets every waiting timer run.
  /// Moves the test's clock to `ms` after the start and waits until every timer due by then has run.
  private func move(to ms: Int, _ value: AppStore) async throws {
    time = start + .milliseconds(ms)
    try await until { value.outageDeadline.map { $0 > time } ?? true }
  }
  override func setUp() async throws {
    start = ContinuousClock.now
    time = start
    said = []
  }

  /// A runtime needing setup shows at once. Leaving that account clears the loss without showing it again on the
  /// way out, so VoiceOver hears neither the loss nor a recovery during the change.
  func testLeavingAnAccountWhoseHouseholdNeedsSetupSaysNothing() throws {
    let value = try store(connection: #"{"connected":false,"code":"not_configured"}"#)
    XCTAssertTrue(value.appOutage.shown)
    said = []
    value.resetAccountContent()
    XCTAssertEqual(said, [])
    XCTAssertEqual(value.appOutage, Outage()); XCTAssertEqual(value.activity, .disconnected)
  }

  func testAHouseholdLossRefusesSendAtOnceAndShowsOnlyAfterItsGracePeriod() async throws {
    let value = try store()
    value.appUnavailable = true
    XCTAssertFalse(value.connected)
    XCTAssertEqual(value.connectionReason, AppStore.checkingConnection, "Send says why before anything shows")
    XCTAssertEqual(value.activity, .working, "The chat still shows what the server last said")
    XCTAssertFalse(value.connectionCardShown)
    try await until { timers.waits.count == 1 }
    XCTAssertEqual(timers.waits, [start + .seconds(3)], "The timer waits for the end of the grace period")
    try await move(to: 2_999, value)
    XCTAssertFalse(value.appOutage.shown); XCTAssertEqual(said, [])
    try await move(to: 3_000, value)
    XCTAssertTrue(value.connectionCardShown); XCTAssertEqual(value.activity, .disconnected)
    XCTAssertEqual(value.connectionCopy(hasDraft: value.hasDraft), ConnectionCopy(title: "Reconnecting…"))
    XCTAssertEqual(value.connectionReason, AppStore.waitingForConnection)
    XCTAssertEqual(said, ["Reconnecting…"])
    try await move(to: 9_999, value)
    XCTAssertFalse(value.appOutage.lasting)
    try await move(to: 10_000, value)
    XCTAssertEqual(value.connectionCopy(hasDraft: false).title, "Can't reach the app")
    XCTAssertEqual(said, ["Reconnecting…", "Can't reach the app. We'll keep trying."])
    value.appUnavailable = false
    XCTAssertFalse(value.connectionCardShown, "Shown for longer than its minimum, so it goes at once")
    XCTAssertEqual(value.activity, .working)
    XCTAssertEqual(said.last, AppStore.connectedAgain)
  }

  func testALossThatEndsInsideTheGracePeriodShowsAndSaysNothing() async throws {
    let value = try store()
    value.appUnavailable = true
    try await move(to: 2_999, value)
    value.appUnavailable = false
    try await move(to: 3_000, value)
    XCTAssertFalse(value.connectionShown); XCTAssertEqual(said, [])
    XCTAssertTrue(value.connected)
  }

  func testALaunchFromTheSavedCopyWaitsForItsFirstAnswerAndALossBeforeTheServerWasReachedShowsAtOnce() async throws {
    let value = try store(worked: false)
    // A cold launch shows the roster saved on the device before any household read has answered.
    value.appUnavailable = true
    XCTAssertFalse(value.connectionShown, "Nothing has failed yet, so nothing shows")
    value.bootstrapAnswered = true
    value.updateActivity()
    XCTAssertTrue(value.appOutage.shown); XCTAssertTrue(value.appOutage.lasting)
    XCTAssertEqual(said, ["Can't reach the app. We'll keep trying."])
  }

  func testASetupProblemShowsAtOnceAndOtherRuntimeLossesWait() async throws {
    let setup = try store(connection: #"{"connected":false,"code":"not_configured"}"#)
    XCTAssertTrue(setup.appOutage.shown)
    XCTAssertEqual(setup.connectionCopy(hasDraft: false).title, "Set up your assistants")
    let closed = try store(connection: #"{"connected":false,"code":"closed"}"#)
    XCTAssertFalse(closed.appOutage.shown); XCTAssertTrue(closed.appOutage.pending)
  }

  func testAnOfflineDeviceWaitsItsGracePeriodThenSaysSo() async throws {
    let value = try store()
    value.deviceOffline = true
    XCTAssertTrue(value.appOutage.pending); XCTAssertEqual(said, [])
    try await move(to: 3_000, value)
    XCTAssertTrue(value.connectionCardShown)
    XCTAssertEqual(value.connectionCopy(hasDraft: false), ConnectionCopy(title: "You're offline", detail: "We'll reconnect when you're back online."))
    XCTAssertEqual(said, ["You're offline. We'll reconnect when you're back online."])
  }

  func testAChatsSavedCopyWhileHomeIsLiveSaysSoItselfWithoutTheNotice() async throws {
    let value = try store()
    value.offlineSavedAt = Date()
    value.cachedChats = ["ranch"]
    value.readFailedFor = "ranch"
    try await move(to: 3_000, value)
    XCTAssertTrue(value.chatOutage.shown)
    XCTAssertFalse(value.connectionCardShown, "The saved copy's own line speaks for it")
  }

  func testSomethingThatComesBackWhileAnotherLossIsSaidIsNotAnnounced() async throws {
    let value = try store()
    value.readFailedFor = "ranch"
    value.appUnavailable = true
    try await move(to: 3_000, value)
    let heard = said
    value.readFailedFor = nil
    XCTAssertEqual(value.chatOutage.recoveries, 1)
    XCTAssertFalse(said.contains(AppStore.connectedAgain), "The app is still gone, so nothing is back")
    XCTAssertEqual(said, heard)
  }

  func testOneChatsFailedReadStaysInThatChat() async throws {
    let value = try store()
    value.readFailedFor = "ranch"
    XCTAssertFalse(value.connected, "Send is refused at once")
    try await move(to: 3_000, value)
    XCTAssertTrue(value.chatOutage.shown); XCTAssertFalse(value.appOutage.shown)
    XCTAssertEqual(value.activity, .disconnected, "The chat's own avatar dims")
    XCTAssertEqual(value.listedActivity, .working, "Home lists what the server last said")
    XCTAssertTrue(value.householdConnected, "Home, settings and other assistants stay live")
    try await move(to: 10_000, value)
    XCTAssertEqual(value.connectionCopy(hasDraft: false).title, "Can't refresh this chat")
    // Leaving the chat is not its recovery: nothing lingers and nothing says it is back.
    value.conversationShown("ranch", false)
    XCTAssertFalse(value.connectionShown)
    XCTAssertEqual(value.chatOutage.recoveries, 0)
    XCTAssertFalse(said.contains(AppStore.connectedAgain))
    // Off screen, its failed read is timed by nobody.
    try await move(to: 20_000, value)
    XCTAssertFalse(value.connectionShown)
    // Back on screen, it waits its own grace period again.
    value.conversationShown("ranch", true)
    XCTAssertFalse(value.connectionShown); XCTAssertTrue(value.chatOutage.pending)
  }

  /// Nothing reconnects without the person, so the sign-in prompt stands alone, and ending the notice is not good news.
  func testAnExpiredSignInEndsTheReconnectingNoticeWithoutSayingItIsBack() async throws {
    let value = try store()
    value.readFailedFor = "ranch"
    try await move(to: 3_000, value)
    XCTAssertTrue(value.connectionCardShown)
    value.sessionExpired = true
    XCTAssertFalse(value.connectionCardShown, "Reconnecting would promise what only a sign-in can do")
    XCTAssertEqual(said, ["Reconnecting…"])
    XCTAssertEqual(value.assistantName("ranch"), value.bootstrap?.bots.first?.name)
  }

  func testASignInThatExpiresDuringAnOutageIsNotARecovery() async throws {
    let value = try store()
    value.deviceOffline = true
    try await move(to: 3_000, value)
    XCTAssertTrue(value.appOutage.shown)
    let before = said
    value.sessionExpired = true
    XCTAssertFalse(value.connectionShown)
    XCTAssertEqual(value.appOutage.recoveries, 0)
    XCTAssertEqual(said, before, "Nothing came back")
  }

  func testAChatThatComesBackSaysSoAndItsNoticeStaysOutItsSecond() async throws {
    let value = try store()
    value.readFailedFor = "ranch"
    try await move(to: 3_000, value)
    value.readFailedFor = nil
    XCTAssertTrue(value.connectionCardShown, "It lingers for its minimum second")
    XCTAssertTrue(value.connected, "Send works from the first successful read, not when the notice goes")
    XCTAssertEqual(said, ["Reconnecting…", AppStore.connectedAgain])
    try await move(to: 4_000, value)
    XCTAssertFalse(value.connectionCardShown)
  }

  func testTheNoticeMentionsTheDraftOnlyWhenTheMessageBoxHoldsOneAndTypingDoesNotRepeatIt() async throws {
    let value = try store()
    value.draft.text = "   "
    value.appUnavailable = true
    try await move(to: 10_000, value)
    XCTAssertEqual(value.connectionCopy(hasDraft: value.hasDraft).detail, "We'll keep trying.", "Spaces are no draft")
    let heard = said
    value.draft.text = "Water the north field"
    XCTAssertEqual(value.connectionCopy(hasDraft: value.hasDraft).detail, "Your draft is kept. We'll keep trying.")
    XCTAssertEqual(value.connectionReason, AppStore.waitingWithDraft)
    value.updateActivity()
    XCTAssertEqual(said, heard, "The draft's first word is no news about the connection")
  }

  /// Going offline refuses writes at once, before any read has failed.
  func testAnOfflineDeviceRefusesWritesFromTheFirstMoment() async throws {
    let value = try store()
    value.deviceOffline = true
    XCTAssertFalse(value.connected, "Nothing can be written without a network")
    XCTAssertEqual(value.connectionReason, AppStore.checkingConnection, "Send says why before the notice shows")
    XCTAssertEqual(value.activity, .working, "The chat still shows what the server last said during the grace period")
    value.deviceOffline = false
    XCTAssertTrue(value.connected)
  }

  /// One chat's failed read is that chat's; the household's controls stay live.
  func testOneChatsFailedReadLeavesTheHouseholdReachable() async throws {
    let value = try store()
    value.readFailedFor = "ranch"
    XCTAssertFalse(value.connected, "The chat's own writes wait")
    XCTAssertTrue(value.householdReachable, "Group rooms and Settings read the household")
    value.deviceOffline = true
    XCTAssertFalse(value.householdReachable, "Offline, the household can take no write either")
  }

  /// The activity row of a chat that recovers right after its notice showed waits until the notice has had
  /// its minimum second.
  func testTheActivityRowWaitsForTheNoticeToGoAndTheComposerDoesNot() async throws {
    let value = try store()
    XCTAssertTrue(value.activityRowShown)
    value.readFailedFor = "ranch"
    XCTAssertTrue(value.activityRowShown, "During the grace period the chat shows what the server last said")
    try await move(to: 3_000, value)
    XCTAssertFalse(value.activityRowShown)
    value.readFailedFor = nil
    XCTAssertTrue(value.active, "The composer has the recovered activity at once")
    XCTAssertFalse(value.activityRowShown, "The row stays hidden while the notice lingers")
    try await move(to: 4_000, value)
    XCTAssertTrue(value.activityRowShown)
  }

  /// VoiceOver hears a failed poll from the notice only. The chat announces just the errors its banner shows.
  func testAFailedPollIsTheNoticesNewsAndOtherErrorsAreTheBanners() async throws {
    let value = try store()
    value.readFailedFor = "ranch"
    value.reportPoll(APIError(message: "The server timed out. Try again.", status: 502), .chat)
    XCTAssertNotNil(value.error)
    XCTAssertFalse(value.chatErrorShown, "Hidden with the loss during the grace period")
    try await move(to: 3_000, value)
    XCTAssertFalse(value.chatErrorShown, "The notice says it")
    value.report(APIError(message: "The file is too large.", status: 413))
    XCTAssertTrue(value.chatErrorShown, "A failed action is the banner's")
    value.error = nil
    value.readFailedFor = nil
    try await move(to: 4_000, value)
    value.reportPoll(APIError(message: "Checking a send failed.", status: 503), .submissions)
    XCTAssertTrue(value.chatErrorShown, "A failed poll with no loss being timed is the banner's")
  }

  /// A failed submission check hidden during a household loss comes into view when the loss ends, though
  /// `error` has not changed. The banner's message is what changes, so that is what VoiceOver watches.
  func testTheBannerMessageChangesWhenAHiddenErrorComesIntoViewThoughTheErrorDoesNot() async throws {
    let value = try store()
    value.appUnavailable = true
    try await move(to: 3_000, value)
    value.reportPoll(APIError(message: "Checking a send failed.", status: 503), .submissions)
    XCTAssertNil(value.chatErrorBanner, "Hidden behind the notice")
    value.appUnavailable = false
    XCTAssertTrue(value.connectionCardShown, "The notice stays out its second")
    try await move(to: 4_000, value)
    XCTAssertFalse(value.connectionCardShown)
    XCTAssertEqual(value.error, "Checking a send failed.", "The error itself never changed")
    XCTAssertEqual(value.chatErrorBanner, "Checking a send failed.", "The value the chat's onChange compares does")
  }

  /// With a send on its way the composer is empty, so the notice claims no kept draft.
  func testTheNoticeClaimsNoDraftWhileTheMessageBoxShowsItEmptyForASend() async throws {
    let value = try store()
    value.draft.text = "Water the north field"
    value.pendings["ranch"] = PendingSubmission(requestId: "request", botId: "ranch", text: "Water the north field", attachments: [], reviewedInterruption: false)
    value.sendingRequests["ranch"] = "request"
    XCTAssertEqual(value.composerDraft.text, "", "The composer shows the box empty while the message is on its way")
    XCTAssertFalse(value.hasDraft)
    // Words typed after the send are a draft again.
    value.sendingRequests["ranch"] = nil
    XCTAssertTrue(value.hasDraft)
  }

  func testAnErrorBannerOutsideAChatIsSaidOncePerMessage() async throws {
    let store = AppStore()
    var said: [String] = []
    store.announce = { said.append($0) }
    let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
    let window = UIWindow(windowScene: scene)
    let host = UIHostingController(rootView: ErrorBanner(message: "Couldn’t save the task.").appStore(store))
    window.rootViewController = host
    window.isHidden = false
    defer { window.isHidden = true }
    try await until { said == ["Couldn’t save the task."] }
    host.rootView = ErrorBanner(message: "The task changed.").appStore(store)
    try await until { said == ["Couldn’t save the task.", "The task changed."] }
  }
}

// What a lost connection does to an assistant's avatar and caption, and what a failed read says.
@MainActor final class ConnectionQuietingTests: XCTestCase {
  func testALostConnectionDimsAnAvatarWithoutABadgeAndLessThanAStoppedTask() {
    XCTAssertFalse(AvatarView.badged(.disconnected, portrait: false))
    XCTAssertFalse(AvatarView.badged(.disconnected, portrait: true))
    XCTAssertTrue(AvatarView.badged(.interrupted, portrait: false), "Other states keep their badge")
    let lost = AvatarView.dim(.disconnected), stopped = AvatarView.dim(.interrupted)
    XCTAssertLessThan(lost.saturation, 1); XCTAssertGreaterThan(lost.saturation, stopped.saturation)
    XCTAssertEqual(AvatarView.dim(.working).saturation, 1)
  }
  func testHomeSaysALostConnectionOnceAndCaptionsNoAssistantWithIt() {
    XCTAssertFalse(ActivityState.disconnected.captioned)
    XCTAssertTrue(ActivityState.working.captioned)
    XCTAssertFalse(ActivityState.idle.captioned)
  }
  func testAReadThatNeverReachedTheAppMentionsNoDraftAndAWriteDoes() {
    let read = APIClient.unreachable(URLError(.cannotConnectToHost), read: true).localizedDescription
    let write = APIClient.unreachable(URLError(.cannotConnectToHost), read: false).localizedDescription
    XCTAssertFalse(read.localizedCaseInsensitiveContains("draft"), read)
    XCTAssertTrue(write.contains("Your draft is kept"), write)
  }
}
