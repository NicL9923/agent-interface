import Darwin
import XCTest

@testable import WildBotsMacCore

final class InstanceLockTests: XCTestCase {
  func testSecondLockFailsUntilFirstIsReleased() throws {
    let box = try Sandbox()
    let lockURL = URL(fileURLWithPath: box.appData + "/lock")

    let first = try InstanceLock(url: lockURL)
    XCTAssertThrowsError(try InstanceLock(url: lockURL)) { error in
      XCTAssertEqual(error as? InstanceLock.LockError, .alreadyRunning)
    }

    first.release()
    let second = try InstanceLock(url: lockURL)
    second.release()
  }

  func testSpawnedChildDoesNotInheritLockDescriptor() throws {
    let box = try Sandbox()
    let lockURL = URL(fileURLWithPath: box.appData + "/lock")

    let first = try InstanceLock(url: lockURL)
    let argv: [UnsafeMutablePointer<CChar>?] = [strdup("/bin/sleep"), strdup("5"), nil]
    defer { argv.forEach { free($0) } }
    var pid: pid_t = 0
    // Intentionally omit POSIX_SPAWN_CLOEXEC_DEFAULT so the lock's own O_CLOEXEC flag is tested.
    XCTAssertEqual(posix_spawn(&pid, "/bin/sleep", nil, nil, argv, nil), 0)
    defer {
      kill(pid, SIGKILL)
      var status: Int32 = 0
      while waitpid(pid, &status, 0) < 0 && errno == EINTR {}
    }

    XCTAssertEqual(kill(pid, 0), 0, "child should still be running")
    first.release()

    let second = try InstanceLock(url: lockURL)
    XCTAssertEqual(kill(pid, 0), 0, "child should still be running when second lock succeeds")
    second.release()
  }
}
