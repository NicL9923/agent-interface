import Darwin
import XCTest

@testable import WildBotsMacCore

final class CommandRunnerTests: XCTestCase {
  var box: Sandbox!
  override func setUpWithError() throws { box = try Sandbox() }

  func run(_ command: String, timeout: TimeInterval = 30, runner: CommandRunner = CommandRunner(), policy: String? = nil,
    cancel: CancellationFlag = CancellationFlag(), cwd: String? = nil, cwdDescriptor: Int32? = nil) throws -> CommandOutput
  {
    let temp = box.tempRoot + "/" + UUID().uuidString
    mkdir(temp, 0o700)
    let generated = SandboxPolicy.build(
      SandboxConfig(home: box.home, grantedFolders: [box.granted], tempDir: temp, appDataDir: box.appData,
        developerDir: box.environment.developerDir))
    var env = box.environment.commandEnvironment(tempDir: temp)
    env["G"] = box.granted
    return try runner.run(
      command: command, cwd: cwd ?? box.granted, policy: policy ?? generated, environment: env, timeout: timeout, cancel: cancel,
      cwdDescriptor: cwdDescriptor)
  }

  /// The command starts in the directory the caller opened and checked, not wherever the path
  /// names by the time the child starts.
  func testStartsInTheOpenDirectoryNotThePathName() throws {
    let verified = box.granted + "/verified"
    try FileManager.default.createDirectory(atPath: verified, withIntermediateDirectories: true)
    let fd = open(verified, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
    XCTAssertGreaterThanOrEqual(fd, 0)
    defer { close(fd) }
    let output = try run("pwd -P", cwd: box.outside, cwdDescriptor: fd)
    XCTAssertEqual(output.exitCode, 0, output.stderr)
    XCTAssertEqual(output.stdout.trimmingCharacters(in: .whitespacesAndNewlines), verified)
  }

  func testAPolicyThatPassedIsNotProbedAgainAndAFailedOneIsNotRemembered() throws {
    let runner = CommandRunner()
    let good = "(version 1)(allow default)"
    try runner.checkSandbox(policy: good, template: "shape")
    // The same shape is accepted without a probe, so a changed per-command value costs nothing.
    XCTAssertNoThrow(try runner.checkSandbox(policy: "(this is not a policy", template: "shape"))
    assertActionError(.sandboxUnavailable) { try runner.checkSandbox(policy: "(this is not a policy", template: "other") }
    assertActionError(.sandboxUnavailable) { try runner.checkSandbox(policy: "(this is not a policy", template: "other") }
  }

  func pidIsAlive(_ path: String) -> Bool {
    guard let text = box.read(path)?.trimmingCharacters(in: .whitespacesAndNewlines), let pid = Int32(text) else { return false }
    return kill(pid, 0) == 0
  }

  func testReportsExitCodeAndBothStreams() throws {
    let output = try run("echo out; echo err >&2; exit 3")
    XCTAssertEqual(output.exitCode, 3)
    XCTAssertEqual(output.stdout, "out\n")
    XCTAssertEqual(output.stderr, "err\n")
    XCTAssertFalse(output.timedOut)
  }

  func testKeepsTheLast64KiBOfEachStream() throws {
    let output = try run("head -c 70000 /dev/zero | tr '\\0' a; printf END")
    XCTAssertEqual(output.stdout.utf8.count, 65_536)
    XCTAssertTrue(output.stdout.hasSuffix("aEND"))
    XCTAssertTrue(output.stdoutTruncated)
    XCTAssertFalse(output.stderrTruncated)
    let exact = try run("head -c 65536 /dev/zero | tr '\\0' b")
    XCTAssertEqual(exact.stdout.utf8.count, 65_536)
    XCTAssertFalse(exact.stdoutTruncated, "exactly 64 KiB is not truncated")
  }

  func testATimeoutEndsTheWholeProcessGroup() throws {
    let started = Date()
    let output = try run(#"sleep 60 & echo $! > "$G/child.pid"; sleep 60"#, timeout: 1)
    XCTAssertTrue(output.timedOut)
    XCTAssertEqual(output.exitCode, 128 + Int(SIGTERM))
    XCTAssertLessThan(Date().timeIntervalSince(started), 10)
    usleep(300_000)
    XCTAssertFalse(pidIsAlive(box.granted + "/child.pid"), "a background child outlived the timeout")
  }

  func testLeftoverBackgroundProcessesEndWithTheCommand() throws {
    let started = Date()
    let output = try run(#"sleep 60 & echo $! > "$G/child.pid"; echo done"#)
    XCTAssertEqual(output.stdout, "done\n")
    XCTAssertFalse(output.timedOut)
    XCTAssertLessThan(Date().timeIntervalSince(started), 10, "waited on a background child holding the pipe")
    usleep(300_000)
    XCTAssertFalse(pidIsAlive(box.granted + "/child.pid"))
  }

  func testCancelStopsARunningCommand() throws {
    let flag = CancellationFlag()
    DispatchQueue.global().asyncAfter(deadline: .now() + 0.5) { flag.cancel() }
    let started = Date()
    let output = try run("sleep 60", cancel: flag)
    XCTAssertTrue(output.cancelled)
    XCTAssertLessThan(Date().timeIntervalSince(started), 10)
  }

  func testPreCancelledCommandNeverProbesOrSpawns() throws {
    let flag = CancellationFlag()
    flag.cancel()
    let marker = box.granted + "/should-not-exist"
    let output = try run(
      #"touch "$G/should-not-exist""#,
      runner: CommandRunner(sandboxExec: box.root + "/no-sandbox-exec"),
      cancel: flag)
    XCTAssertTrue(output.cancelled)
    XCTAssertFalse(output.timedOut)
    XCTAssertFalse(FileManager.default.fileExists(atPath: marker))
  }

  func testCancelWhenCommandExitsNormallyPreservesRealExitCode() throws {
    let flag = CancellationFlag()
    let ready = box.granted + "/ready"
    DispatchQueue.global().async {
      let deadline = Date().addingTimeInterval(5)
      while Date() < deadline && !FileManager.default.fileExists(atPath: ready) {
        usleep(10_000)
      }
      flag.cancel()
    }
    // `wait` answers a signal at once. A foreground `sleep` can swallow it while it is starting.
    let output = try run(#"trap 'echo trapped; exit 7' TERM; sleep 10 & echo ready > "$G/ready"; wait"#, cancel: flag)
    XCTAssertFalse(output.cancelled, "normal exit (signal == 0) must report real output instead of cancelled")
    XCTAssertEqual(output.exitCode, 7)
    XCTAssertEqual(output.stdout, "trapped\n")
  }

  func testSweepTempRootRemovesLeftoverEntriesWithoutFollowingSymlinks() throws {
    let staleDir = box.tempRoot + "/stale-dir"
    let staleFile = box.tempRoot + "/stale.txt"
    let target = box.outside + "/keep.txt"
    let staleLink = box.tempRoot + "/link"
    try FileManager.default.createDirectory(atPath: staleDir, withIntermediateDirectories: true)
    box.write(staleDir + "/inner.txt", "stale")
    box.write(staleFile, "stale")
    box.write(target, "keep")
    try FileManager.default.createSymbolicLink(atPath: staleLink, withDestinationPath: target)

    HostEnvironment.sweepTempRoot(box.tempRoot)
    XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: box.tempRoot), [])
    XCTAssertEqual(box.read(target), "keep")
  }

  func testAMissingSandboxExecMeansTheCommandDoesNotRun() throws {
    assertActionError(.sandboxUnavailable, containing: "cannot be confined") {
      try run(#"touch "$G/ran""#, runner: CommandRunner(sandboxExec: box.root + "/no-sandbox-exec"))
    }
    XCTAssertFalse(FileManager.default.fileExists(atPath: box.granted + "/ran"))
  }

  func testAPolicyThatDoesNotCompileMeansTheCommandDoesNotRun() throws {
    assertActionError(.sandboxUnavailable, containing: "could not start") {
      try run(#"touch "$G/ran""#, policy: "(version 1)\n(allow no-such-operation)\n")
    }
    XCTAssertFalse(FileManager.default.fileExists(atPath: box.granted + "/ran"))
  }

  func testTheEnvironmentIsCleanAndNoAppDescriptorLeaks() throws {
    setenv("WILDBOTS_TEST_SECRET", "app-environment-secret", 1)
    defer { unsetenv("WILDBOTS_TEST_SECRET") }
    let opened = open(box.granted, O_RDONLY)
    // A high number that neither the shell nor ls would pick for itself.
    let leaked = fcntl(opened, F_DUPFD, 77)
    close(opened)
    defer { close(leaked) }
    let output = try run("env; ls /dev/fd")
    XCTAssertFalse(output.stdout.contains("app-environment-secret"))
    let fds = output.stdout.split(separator: "\n").compactMap { Int($0) }
    XCTAssertGreaterThanOrEqual(leaked, 77)
    XCTAssertFalse(fds.contains(Int(leaked)), "descriptor \(leaked) leaked: \(fds)")
  }
}
