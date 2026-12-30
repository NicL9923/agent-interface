import XCTest

@testable import WildBotsMacCore

/// A screenshot provider that holds every capture until released, to fill the concurrency cap.
final class HeldScreenshots: ScreenshotProvider, @unchecked Sendable {
  private let lock = NSLock()
  private var waiting: [CheckedContinuation<Void, Never>] = []
  private var released = false
  var png = Data([0x89, 0x50, 0x4e, 0x47])
  var count: Int { lock.withLock { waiting.count } }
  func capture(maxWidth: Int) async throws -> Screenshot {
    await withCheckedContinuation { continuation in
      let resumeNow = lock.withLock { () -> Bool in
        if released { return true }
        waiting.append(continuation)
        return false
      }
      if resumeNow { continuation.resume() }
    }
    return Screenshot(png: png, width: maxWidth, height: 10)
  }
  func release() {
    let all = lock.withLock { () -> [CheckedContinuation<Void, Never>] in
      released = true
      defer { waiting = [] }
      return waiting
    }
    all.forEach { $0.resume() }
  }
}

final class LivePolicy: @unchecked Sendable {
  private let lock = NSLock()
  private var policy: PolicyDocument
  /// Applied once, right after the next read.
  var afterRead: ((inout PolicyDocument) -> Void)?
  init(_ policy: PolicyDocument) { self.policy = policy }
  func read() -> PolicyDocument {
    lock.withLock {
      defer {
        afterRead?(&policy)
        afterRead = nil
      }
      return policy
    }
  }
  func change(_ body: (inout PolicyDocument) -> Void) { lock.withLock { body(&policy) } }
}

final class DispatcherTests: XCTestCase {
  var box: Sandbox!
  var journal: InvocationJournal!
  var activity: ActivityLog!
  var policy = PolicyDocument()
  var screenshots = HeldScreenshots()

  override func setUpWithError() throws {
    box = try Sandbox()
    journal = try InvocationJournal(url: URL(fileURLWithPath: box.appData + "/journal.jsonl"))
    activity = ActivityLog(url: URL(fileURLWithPath: box.appData + "/activity.jsonl"))
    policy = PolicyDocument()
    policy.folders = [FolderGrant(name: "dev", path: box.granted)]
    policy.grants = [Grant(assistantId: "patch", assistantName: "Patch", abilities: Set(Ability.allCases), unattended: true)]
    screenshots = HeldScreenshots()
  }

  func dispatcher(
    journal: InvocationJournal? = nil, runner: CommandRunner = CommandRunner(), onSnapshot: @escaping @Sendable () -> Void = {}
  ) throws -> Dispatcher {
    let snapshot = LiveSnapshot(policy: policy, folders: [try box.folder()], screenLocked: false, screenPermission: .granted)
    return Dispatcher(
      journal: journal ?? self.journal, activity: activity, environment: box.environment, runner: runner,
      screenshots: screenshots,
      snapshot: {
        onSnapshot()
        return snapshot
      })
  }

  func invoke(_ id: String, _ action: String, _ args: [String: JSONValue], scheduled: Bool = false) -> Invocation {
    Invocation(id: id, assistantId: "patch", assistantName: "Patch", scheduled: scheduled, action: action, args: args)
  }

  func testARepeatedIdIsAnsweredFromTheJournalAndNeverRunsAgain() async throws {
    let dispatcher = try dispatcher()
    let write = invoke("w1", "write_file", ["path": "a.txt", "content": "first", "createOnly": true])
    let first = await dispatcher.handle(write)
    XCTAssertEqual(first.value?["created"], true)
    try "changed by the person".write(toFile: box.granted + "/a.txt", atomically: false, encoding: .utf8)
    // Running it again would fail with `exists`; the recorded result comes back instead.
    let again = await dispatcher.handle(write)
    XCTAssertEqual(again, first)
    XCTAssertEqual(box.read(box.granted + "/a.txt"), "changed by the person")
  }

  func testAReusedIdWithChangedArgumentsIsRefused() async throws {
    let dispatcher = try dispatcher()
    _ = await dispatcher.handle(invoke("w1", "write_file", ["path": "a.txt", "content": "first"]))
    let changed = await dispatcher.handle(invoke("w1", "write_file", ["path": "a.txt", "content": "second"]))
    assertFailure(changed, .invalidArguments, containing: "already used with different arguments")
    XCTAssertEqual(box.read(box.granted + "/a.txt"), "first")
  }

  func testAfterARestartAnUnfinishedIdIsUncertainAndDoesNotRun() async throws {
    let write = invoke("w1", "write_file", ["path": "a.txt", "content": "x"])
    _ = try journal.begin(id: write.id, fingerprint: write.fingerprint)
    let restarted = try dispatcher(journal: try InvocationJournal(url: URL(fileURLWithPath: box.appData + "/journal.jsonl")))
    assertFailure(await restarted.handle(write), .uncertain, containing: "may or may not have finished")
    XCTAssertNil(box.read(box.granted + "/a.txt"))
  }

  func testWithoutAJournalRecordNothingRuns() async throws {
    let journalPath = box.appData + "/journal.jsonl"
    FileManager.default.createFile(atPath: journalPath, contents: nil)
    chmod(journalPath, 0o400)
    defer { chmod(journalPath, 0o600) }
    let dispatcher = try dispatcher()
    let outcome = await dispatcher.handle(invoke("w1", "write_file", ["path": "a.txt", "content": "x"]))
    assertFailure(outcome, .failed, containing: "could not record")
    XCTAssertNil(box.read(box.granted + "/a.txt"))
  }

  func testAMalformedInvokeGetsAJournaledInvalidArgumentsResult() async throws {
    let dispatcher = try dispatcher()
    let message = LinkCodec.decode(#"{"type":"invoke","id":"bad","assistantId":"patch","action":"run"}"#)
    let response = await dispatcher.handle(message)
    let first = try XCTUnwrap(response)
    XCTAssertEqual(first.id, "bad")
    assertFailure(first.outcome, .invalidArguments, containing: "scheduled flag")
    XCTAssertEqual(journal.unacknowledged().map(\.id), ["bad"])
    let ackAnswer = await dispatcher.handle(.ack(id: "bad"))
    XCTAssertNil(ackAnswer)
  }

  func testAFifthConcurrentActionIsBusy() async throws {
    let dispatcher = try dispatcher()
    var running: [Task<ActionOutcome, Never>] = []
    for index in 0..<4 {
      let invocation = invoke("s\(index)", "screenshot", [:])
      running.append(Task { await dispatcher.handle(invocation) })
    }
    try await waitUntil { self.screenshots.count == 4 }
    XCTAssertEqual(dispatcher.activeCount, 4)
    assertFailure(await dispatcher.handle(invoke("s4", "screenshot", [:])), .busy, containing: "already running 4")
    screenshots.release()
    for task in running {
      let outcome = await task.value
      XCTAssertEqual(outcome.value?["width"], 1920)
    }
    XCTAssertEqual(dispatcher.activeCount, 0)
    // A refusal is journaled too, so the busy ID is not run later either.
    assertFailure(await dispatcher.handle(invoke("s4", "screenshot", [:])), .busy)
  }

  func testAResultTooLargeForTheLinkIsRefused() async throws {
    screenshots.png = Data(count: 7 * 1024 * 1024)
    screenshots.release()
    let dispatcher = try dispatcher()
    assertFailure(await dispatcher.handle(invoke("big", "screenshot", [:])), .tooLarge, containing: "larger than the link")
  }

  func testPauseStopsARunningCommand() async throws {
    let dispatcher = try dispatcher()
    let invocation = invoke("r1", "run", ["command": "sleep 60"])
    let task = Task { await dispatcher.handle(invocation) }
    try await waitUntil { dispatcher.activeCount == 1 }
    try await Task.sleep(nanoseconds: 300_000_000)
    dispatcher.cancelAll()
    assertFailure(await task.value, .paused, containing: "stopped")
    XCTAssertEqual(activity.entries.first { $0.id == "r1" }?.wasRefused, false)
  }

  func testCancelByIdStopsOnlyTheTargetedActionWithoutPausingTheMac() async throws {
    let dispatcher = try dispatcher()
    let firstInvocation = invoke("r1", "run", ["command": "sleep 60"])
    let secondInvocation = invoke("r2", "run", ["command": "sleep 0.6 && echo still-alive"])
    let first = Task { await dispatcher.handle(firstInvocation) }
    let second = Task { await dispatcher.handle(secondInvocation) }
    try await waitUntil { dispatcher.activeCount == 2 }
    dispatcher.cancel(id: "unknown")
    dispatcher.cancel(id: "r1")
    assertFailure(await first.value, .cancelled, containing: "cancelled")
    XCTAssertEqual(activity.entries.first { $0.id == "r1" }?.wasRefused, false)
    let secondOutcome = await second.value
    XCTAssertEqual(secondOutcome.value?["exitCode"], 0)
    XCTAssertEqual(secondOutcome.value?["stdout"], "still-alive\n")
    // Admission stays open for new actions without calling openAdmission().
    let third = await dispatcher.handle(invoke("r3", "run", ["command": "echo after"]))
    XCTAssertEqual(third.value?["stdout"], "after\n")
  }

  /// Pause lands after the invocation read an unpaused snapshot and before it was admitted. It
  /// must not start, though its authorization saw no pause.
  func testAnInvocationAuthorizedJustBeforePauseDoesNotStart() async throws {
    let late = LateDispatcher()
    let dispatcher = try dispatcher(onSnapshot: { late.value?.cancelAll() })
    late.value = dispatcher
    let outcome = await dispatcher.handle(invoke("w1", "write_file", ["path": "a.txt", "content": "x"]))
    assertFailure(outcome, .paused, containing: "did not start")
    XCTAssertNil(box.read(box.granted + "/a.txt"))
    XCTAssertEqual(journal.unacknowledged().first?.outcome, outcome)
  }

  /// A dispatcher whose policy the test changes while it works, as the app does.
  private func changing(_ live: LivePolicy) throws -> Dispatcher {
    let folder = try box.folder()
    return Dispatcher(
      journal: journal, activity: activity, environment: box.environment, screenshots: screenshots,
      snapshot: { LiveSnapshot(policy: live.read(), folders: [folder], screenPermission: .granted) })
  }

  func testTurningAnAbilityOffStopsOnlyWhatItAllowed() async throws {
    policy.grants.append(Grant(assistantId: "helper", assistantName: "Helper", abilities: [.run]))
    let live = LivePolicy(policy)
    let dispatcher = try changing(live)
    let stoppedInvocation = invoke("r1", "run", ["command": "sleep 5"])
    let stopped = Task { await dispatcher.handle(stoppedInvocation) }
    let kept = Task {
      await dispatcher.handle(
        Invocation(
          id: "r2", assistantId: "helper", assistantName: "Helper", scheduled: false, action: "run",
          args: ["command": "sleep 0.6 && echo still-alive"]))
    }
    try await waitUntil { dispatcher.activeCount == 2 }
    live.change { $0.grants[0].abilities.remove(.run) }
    dispatcher.policyChanged()
    assertFailure(await stopped.value, .notAllowed, containing: "stopped")
    XCTAssertNil(activity.entries.first { $0.id == "r1" }?.allowSuggestion, "the person just turned it off")
    let keptOutcome = await kept.value
    XCTAssertEqual(keptOutcome.value?["stdout"], "still-alive\n")
  }

  func testNarrowingAGrantStopsTheCommandThatReliedOnIt() async throws {
    let changes: [(String, (inout PolicyDocument) -> Void)] = [
      ("folder removed", { $0.folders = [] }), ("assistant removed", { $0.grants = [] }),
      ("unattended off", { $0.grants[0].unattended = false }),
    ]
    for (name, change) in changes {
      let live = LivePolicy(policy)
      let dispatcher = try changing(live)
      let invocation = invoke(name, "run", ["command": "sleep 5"], scheduled: true)
      let task = Task { await dispatcher.handle(invocation) }
      try await waitUntil { dispatcher.activeCount == 1 }
      live.change(change)
      dispatcher.policyChanged()
      assertFailure(await task.value, .notAllowed, containing: "stopped")
    }
  }

  /// A command's sandbox holds every folder; a file action only opens the one its path is in.
  func testRemovingAnotherFolderStopsACommandButNotAFileAction() async throws {
    policy.folders.append(FolderGrant(name: "other", path: box.outside))
    let folders = [try box.folder(), try box.folder(box.outside, name: "other")]
    for (action, args, allowed) in [
      ("write_file", ["path": "a.txt", "content": "x"], true), ("list_dir", [:], true),
      ("run", ["command": "true"], false),
    ] as [(String, [String: JSONValue], Bool)] {
      let live = LivePolicy(policy)
      live.afterRead = { $0.folders.removeLast() }
      let dispatcher = Dispatcher(
        journal: journal, activity: activity, environment: box.environment, screenshots: screenshots,
        snapshot: { LiveSnapshot(policy: live.read(), folders: folders, screenPermission: .granted) })
      let outcome = await dispatcher.handle(invoke(action, action, args))
      if allowed { XCTAssertNotNil(outcome.value, action) } else { assertFailure(outcome, .notAllowed) }
    }
  }

  func testAPauseInTheSettingsStopsActionsAsAPause() async throws {
    let live = LivePolicy(policy)
    let dispatcher = try changing(live)
    let runningInvocation = invoke("r1", "run", ["command": "sleep 5"])
    let running = Task { await dispatcher.handle(runningInvocation) }
    try await waitUntil { dispatcher.activeCount == 1 }
    live.change { $0.paused = true }
    dispatcher.policyChanged()
    assertFailure(await running.value, .paused)

    live.change { $0.paused = false }
    live.afterRead = { $0.paused = true }
    assertFailure(
      await dispatcher.handle(invoke("w1", "write_file", ["path": "a.txt", "content": "x"])), .paused,
      containing: "did not start")
    XCTAssertNil(box.read(box.granted + "/a.txt"))
  }

  /// The change lands after the invocation was authorized and before it is running.
  func testAnInvocationAuthorizedJustBeforeAGrantChangeDoesNotStart() async throws {
    let live = LivePolicy(policy)
    live.afterRead = { $0.grants[0].abilities = [] }
    let dispatcher = try changing(live)
    assertFailure(
      await dispatcher.handle(invoke("w1", "write_file", ["path": "a.txt", "content": "x"])), .notAllowed)
    XCTAssertNil(box.read(box.granted + "/a.txt"))
    XCTAssertNil(activity.entries.first { $0.id == "w1" }?.allowSuggestion, "the person just turned it off")
    XCTAssertEqual(dispatcher.activeCount, 0)
  }

  /// A cancel arriving after `prepareCancellation` and before `handle` enters admission
  /// must prevent the command from ever spawning or creating side effects.
  func testPreRegisteredCancelBeforeDispatchNeverStartsCommand() async throws {
    let dispatcher = try dispatcher()
    let marker = box.granted + "/should-not-exist"
    let flag = dispatcher.prepareCancellation(id: "r1")
    XCTAssertEqual(dispatcher.activeCount, 0)
    XCTAssertEqual(dispatcher.pendingCount, 1)
    dispatcher.cancel(id: "r1")
    XCTAssertTrue(flag.isCancelled)
    let outcome = await dispatcher.handle(invoke("r1", "run", ["command": .string("touch '\(marker)'")]), cancel: flag)
    assertFailure(outcome, .cancelled, containing: "cancelled")
    XCTAssertEqual(activity.entries.first { $0.id == "r1" }?.wasRefused, true)
    XCTAssertFalse(FileManager.default.fileExists(atPath: marker))
    XCTAssertEqual(dispatcher.activeCount, 0)
    XCTAssertEqual(dispatcher.pendingCount, 0)
    XCTAssertEqual(journal.unacknowledged().first { $0.id == "r1" }?.outcome, outcome)
  }

  func testCancelByIdDuringSnapshotPreventsCommandFromStarting() async throws {
    let late = LateDispatcher()
    let dispatcher = try dispatcher(onSnapshot: { late.value?.cancel(id: "r1") })
    late.value = dispatcher
    let marker = box.granted + "/should-not-exist"
    let flag = dispatcher.prepareCancellation(id: "r1")
    let outcome = await dispatcher.handle(invoke("r1", "run", ["command": .string("touch '\(marker)'")]), cancel: flag)
    assertFailure(outcome, .cancelled, containing: "cancelled")
    XCTAssertFalse(FileManager.default.fileExists(atPath: marker))
    XCTAssertEqual(dispatcher.activeCount, 0)
    XCTAssertEqual(dispatcher.pendingCount, 0)
  }

  func testPreRegisteredCancelWorksWithoutExplicitFlagAndCleansUp() async throws {
    let dispatcher = try dispatcher()
    let marker = box.granted + "/should-not-exist"
    _ = dispatcher.prepareCancellation(id: "r1")
    dispatcher.cancel(id: "r1")
    let outcome = await dispatcher.handle(invoke("r1", "run", ["command": .string("touch '\(marker)'")]))
    assertFailure(outcome, .cancelled, containing: "cancelled")
    XCTAssertFalse(FileManager.default.fileExists(atPath: marker))
    XCTAssertEqual(dispatcher.pendingCount, 0)
  }

  func testPendingCancellationCleansUpOnEarlyReturnsDuplicatesAndCloseAdmission() async throws {
    let dispatcher = try dispatcher()
    dispatcher.cancel(id: "unknown-before-invoke")
    XCTAssertEqual(dispatcher.pendingCount, 0)

    // Uncancelled pre-registered invocation runs normally and cleans up.
    let okFlag = dispatcher.prepareCancellation(id: "w-ok")
    let okOutcome = await dispatcher.handle(invoke("w-ok", "write_file", ["path": "ok.txt", "content": "hi"]), cancel: okFlag)
    XCTAssertNotNil(okOutcome.value)
    XCTAssertEqual(dispatcher.pendingCount, 0)

    // Authorization failure cleans up.
    let badFlag = dispatcher.prepareCancellation(id: "bad-action")
    let badOutcome = await dispatcher.handle(invoke("bad-action", "nope", [:]), cancel: badFlag)
    assertFailure(badOutcome, .invalidArguments)
    XCTAssertEqual(dispatcher.pendingCount, 0)

    // Duplicate pre-registrations share the flag, both observe cancel, and both release cleanly.
    let dup1 = dispatcher.prepareCancellation(id: "dup")
    let dup2 = dispatcher.prepareCancellation(id: "dup")
    XCTAssertTrue(dup1 === dup2)
    dispatcher.cancel(id: "dup")
    let dupMarker = box.granted + "/dup-should-not-exist"
    let dupOutcome1 = await dispatcher.handle(invoke("dup", "run", ["command": .string("touch '\(dupMarker)'")]), cancel: dup1)
    assertFailure(dupOutcome1, .cancelled, containing: "cancelled")
    XCTAssertEqual(dispatcher.pendingCount, 1)
    let dupOutcome2 = await dispatcher.handle(invoke("dup", "run", ["command": .string("touch '\(dupMarker)'")]), cancel: dup2)
    assertFailure(dupOutcome2, .cancelled, containing: "cancelled")
    XCTAssertFalse(FileManager.default.fileExists(atPath: dupMarker))
    XCTAssertEqual(dispatcher.pendingCount, 0)

    // closeAdmission cancels and clears pending entries without disturbing a later re-registration.
    let staleFlag = dispatcher.prepareCancellation(id: "reused")
    XCTAssertEqual(dispatcher.pendingCount, 1)
    dispatcher.closeAdmission()
    XCTAssertEqual(dispatcher.pendingCount, 0)
    XCTAssertTrue(staleFlag.isCancelled)
    dispatcher.openAdmission()
    let freshFlag = dispatcher.prepareCancellation(id: "reused")
    XCTAssertFalse(freshFlag === staleFlag)
    XCTAssertFalse(freshFlag.isCancelled)
    let staleOutcome = await dispatcher.handle(invoke("reused", "write_file", ["path": "stale.txt", "content": "no"]), cancel: staleFlag)
    assertFailure(staleOutcome, .paused, containing: "did not start")
    XCTAssertNil(box.read(box.granted + "/stale.txt"))
    XCTAssertEqual(dispatcher.pendingCount, 1, "stale release must not remove the newer flag for the same id")
    _ = await dispatcher.handle(invoke("reused", "write_file", ["path": "stale.txt", "content": "no"]), cancel: freshFlag)
    XCTAssertEqual(dispatcher.pendingCount, 0)
  }

  /// Unlink closes admission itself, so an invocation that reads its snapshot after Unlink, when
  /// the cancel epoch has already moved, still does not start. Linking again opens it.
  func testNothingStartsAfterUnlinkUntilLinkedAgain() async throws {
    let dispatcher = try dispatcher()
    dispatcher.closeAdmission()
    assertFailure(
      await dispatcher.handle(invoke("w1", "write_file", ["path": "a.txt", "content": "x"])), .paused, containing: "did not start")
    XCTAssertNil(box.read(box.granted + "/a.txt"))
    dispatcher.openAdmission()
    let reopened = await dispatcher.handle(invoke("w2", "write_file", ["path": "a.txt", "content": "x"]))
    XCTAssertNotNil(reopened.value)
    XCTAssertEqual(box.read(box.granted + "/a.txt"), "x")
  }

  func testPauseDuringAVersionedWriteOfALargeFileLeavesItUnchanged() async throws {
    let big = box.granted + "/big.bin"
    let size: Int64 = 512 << 20
    FileManager.default.createFile(atPath: big, contents: nil)
    XCTAssertEqual(truncate(big, off_t(size)), 0)
    let fd = open(big, O_RDONLY)
    let expected = try SafeFiles.sha256(fd: fd, size: size, display: "big.bin")
    close(fd)
    let dispatcher = try dispatcher()
    let invocation = invoke("w1", "write_file", ["path": "big.bin", "content": "small", "expectedSha256": .string(expected)])
    let task = Task {
      await dispatcher.handle(invocation)
    }
    try await waitUntil { dispatcher.activeCount == 1 }
    dispatcher.cancelAll()
    assertFailure(await task.value, .paused, containing: "stopped")
    XCTAssertEqual(try FileManager.default.attributesOfItem(atPath: big)[.size] as? Int64, size)
  }

  func testPauseDuringAScreenshotKeepsTheImageFromLeaving() async throws {
    let dispatcher = try dispatcher()
    let invocation = invoke("s1", "screenshot", [:])
    let task = Task { await dispatcher.handle(invocation) }
    try await waitUntil { self.screenshots.count == 1 }
    dispatcher.cancelAll()
    screenshots.release()
    assertFailure(await task.value, .paused, containing: "stopped")
  }

  /// A 4096-byte path is valid input; its error quotes it shortened and stays within the
  /// server's 2000-character limit, in the reply and in the journal.
  func testALongPathIsQuotedShortInItsError() async throws {
    let dispatcher = try dispatcher()
    let long = "/" + String(repeating: "a", count: 4095)
    let outcome = await dispatcher.handle(invoke("long", "read_file", ["path": .string(long)]))
    assertFailure(outcome, .outsideFolders, containing: "is outside the folders shared on this Mac")
    guard case .failure(let error) = outcome else { return }
    XCTAssertLessThanOrEqual(error.message.utf16.count, ActionError.maxMessageLength)
    XCTAssertTrue(error.message.hasPrefix("/aaa"), error.message)
    XCTAssertTrue(error.message.contains("a…a"), error.message)
    XCTAssertEqual(journal.unacknowledged().first { $0.id == "long" }?.outcome, outcome)
  }

  func testRunResolvesItsWorkingFolderInsideTheFolders() async throws {
    let dispatcher = try dispatcher()
    try FileManager.default.createDirectory(atPath: box.granted + "/sub", withIntermediateDirectories: true)
    try FileManager.default.createSymbolicLink(atPath: box.granted + "/away", withDestinationPath: box.outside)
    let inSub = await dispatcher.handle(invoke("r1", "run", ["command": "pwd", "cwd": "sub"]))
    XCTAssertEqual(inSub.value?["stdout"], .string(box.granted + "/sub\n"))
    XCTAssertEqual(inSub.value?["cwd"], .string(box.granted + "/sub"))
    let byDefault = await dispatcher.handle(invoke("r2", "run", ["command": "pwd"]))
    XCTAssertEqual(byDefault.value?["stdout"], .string(box.granted + "\n"))
    assertFailure(await dispatcher.handle(invoke("r3", "run", ["command": "pwd", "cwd": .string(box.outside)])), .outsideFolders)
    assertFailure(await dispatcher.handle(invoke("r4", "run", ["command": "pwd", "cwd": "away"])), .outsideFolders, containing: "symbolic link")
    assertFailure(await dispatcher.handle(invoke("r5", "run", ["command": "pwd", "cwd": "missing"])), .notFound)
    let leftovers = try FileManager.default.contentsOfDirectory(atPath: box.tempRoot)
    XCTAssertEqual(leftovers, [], "private temporary folders are removed after each command")
  }

  func testActivityKeepsCommandsAndPathsButNeverContentOrOutput() async throws {
    let dispatcher = try dispatcher()
    _ = await dispatcher.handle(invoke("w", "write_file", ["path": "notes.txt", "content": "TOP-SECRET-CONTENT"], scheduled: true))
    _ = await dispatcher.handle(invoke("r", "read_file", ["path": "notes.txt"]))
    let run = await dispatcher.handle(invoke("c", "run", ["command": "echo $((6*7))xyzzy"]))
    XCTAssertEqual(run.value?["stdout"], "42xyzzy\n")
    let text = try String(contentsOfFile: box.appData + "/activity.jsonl", encoding: .utf8)
    XCTAssertFalse(text.contains("TOP-SECRET-CONTENT"))
    XCTAssertFalse(text.contains("42xyzzy"))
    XCTAssertTrue(text.contains("echo $((6*7))xyzzy"))
    XCTAssertTrue(text.contains("notes.txt"))
    let entries = activity.entries
    XCTAssertEqual(entries.map(\.id), ["c", "r", "w"])
    XCTAssertEqual(entries.last?.scheduled, true)
    XCTAssertEqual(entries.last?.assistantName, "Patch")
    XCTAssertEqual(entries.first?.note, "exit code 0")
  }

  func testStopAndWaitKillsProcessGroupThatIgnoresSIGTERM() async throws {
    var runner = CommandRunner()
    runner.killGrace = 10
    let dispatcher = try dispatcher(runner: runner)
    let pgidFile = box.granted + "/stubborn.pgid"
    let invocation = invoke("stubborn", "run", ["command": .string("trap '' TERM; echo $$ > '\(pgidFile)'; sleep 30")])
    let task = Task {
      await dispatcher.handle(invocation)
    }
    try await waitUntil { self.box.read(pgidFile)?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false }
    let pgidText = try XCTUnwrap(box.read(pgidFile)).trimmingCharacters(in: .whitespacesAndNewlines)
    let pgid = try XCTUnwrap(pid_t(pgidText))
    XCTAssertEqual(kill(-pgid, 0), 0, "process group should be alive before stopAndWait")

    let started = Date()
    await Task.detached {
      dispatcher.stopAndWait(grace: 0.25)
    }.value
    let elapsed = Date().timeIntervalSince(started)
    XCTAssertLessThan(elapsed, 2.0)

    try await waitUntil(timeout: 2) {
      kill(-pgid, 0) == -1 && errno == ESRCH
    }
    _ = await task.value
  }

  func testScreenshotChecksFreshPermissionBeforeCapturing() async throws {
    final class PermissionBox: @unchecked Sendable {
      private let lock = NSLock()
      private var value: ScreenPermission = .denied
      var current: ScreenPermission {
        get { lock.withLock { value } }
        set { lock.withLock { value = newValue } }
      }
    }
    let snapshot = LiveSnapshot(policy: policy, folders: [try box.folder()], screenLocked: false, screenPermission: .denied)
    let permission = PermissionBox()
    screenshots.release()
    let dispatcher = Dispatcher(
      journal: journal, activity: activity, environment: box.environment, screenshots: screenshots,
      refreshScreenPermission: { permission.current }, snapshot: { snapshot })

    assertFailure(await dispatcher.handle(invoke("s-denied", "screenshot", [:])), .permissionNeeded)

    permission.current = .granted
    let allowed = await dispatcher.handle(invoke("s-granted", "screenshot", [:]))
    XCTAssertEqual(allowed.value?["width"], 1920)
  }
}

/// Lets a snapshot closure reach the dispatcher it is passed to.
final class LateDispatcher: @unchecked Sendable {
  var value: Dispatcher?
}

func waitUntil(timeout: TimeInterval = 10, _ condition: @escaping () async -> Bool) async throws {
  let deadline = Date().addingTimeInterval(timeout)
  while Date() < deadline {
    if await condition() { return }
    try await Task.sleep(nanoseconds: 10_000_000)
  }
  XCTFail("condition not met within \(timeout) s")
  throw CancellationError()
}

final class ActivityLogTests: XCTestCase {
  func testOnlyANotAllowedEntryOffersAllowAndRefusalsAreNotUnattendedActions() {
    func entry(_ action: String, _ outcome: String) -> ActivityEntry {
      ActivityEntry(id: "i", at: Date(), assistantId: "a", assistantName: nil, scheduled: true, action: action, detail: "", outcome: outcome)
    }
    XCTAssertEqual(entry("write_file", "not_allowed").allowSuggestion, .filesWrite)
    XCTAssertEqual(entry("list_dir", "not_allowed").allowSuggestion, .filesRead)
    XCTAssertNil(entry("run", "unattended_not_allowed").allowSuggestion, "unattended is never allowed in one click")
    XCTAssertNil(entry("bogus", "not_allowed").allowSuggestion)
    XCTAssertTrue(entry("run", "unattended_not_allowed").wasRefused)
    XCTAssertFalse(entry("run", "ok").wasRefused)
    XCTAssertFalse(entry("write_file", "conflict").wasRefused, "a conflict happened after the action started")
    XCTAssertTrue(entry("run", "cancelled").wasRefused)
    XCTAssertFalse(
      ActivityEntry(
        id: "s", at: Date(), assistantId: "a", assistantName: nil, scheduled: true, action: "run", detail: "",
        outcome: "cancelled", started: true
      ).wasRefused)
    XCTAssertFalse(
      ActivityEntry(
        id: "p", at: Date(), assistantId: "a", assistantName: nil, scheduled: true, action: "run", detail: "",
        outcome: "paused", started: true
      ).wasRefused)
  }

  func testOlderActivityLinesWithoutStartedStillDecode() throws {
    let box = try Sandbox()
    let url = URL(fileURLWithPath: box.appData + "/activity.jsonl")
    let legacy = #"{"action":"run","assistantId":"patch","at":"2026-01-01T00:00:00Z","detail":"ls","id":"1","outcome":"paused","scheduled":true}"# + "\n"
    try legacy.write(to: url, atomically: true, encoding: .utf8)
    let log = ActivityLog(url: url)
    XCTAssertEqual(log.entries.count, 1)
    XCTAssertNil(log.entries.first?.started)
    XCTAssertEqual(log.entries.first?.wasRefused, true)
  }

  func testKeepsTheNewestThousandAcrossRestarts() throws {
    let box = try Sandbox()
    let url = URL(fileURLWithPath: box.appData + "/activity.jsonl")
    let log = ActivityLog(url: url)
    for index in 0..<1250 {
      log.append(ActivityEntry(id: "\(index)", at: Date(), assistantId: "a", assistantName: nil, scheduled: false, action: "run",
        detail: "ls", outcome: "ok"))
    }
    XCTAssertEqual(log.entries.count, 1000)
    XCTAssertEqual(log.entries.first?.id, "1249")
    XCTAssertEqual(log.entries.last?.id, "250")
    let reopened = ActivityLog(url: url)
    XCTAssertEqual(reopened.entries.count, 1000)
    XCTAssertEqual(reopened.entries.first?.id, "1249")
  }
}
