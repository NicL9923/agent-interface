import Darwin
import Foundation

/// Prevents a second copy of the app from sweeping temp folders or rewriting the journal.
public final class InstanceLock: @unchecked Sendable {
  public enum LockError: Error, Equatable, LocalizedError {
    case alreadyRunning
    case failed(String)

    public var errorDescription: String? {
      switch self {
      case .alreadyRunning: return "WildBots for Mac is already running."
      case .failed(let reason): return "Could not lock the app data folder: \(reason)"
      }
    }
  }

  private let lock = NSLock()
  private var fd: Int32

  public init(url: URL) throws {
    try FileManager.default.createDirectory(
      at: url.deletingLastPathComponent(), withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    let descriptor = open(url.path, O_CREAT | O_RDWR | O_CLOEXEC, 0o600)
    guard descriptor >= 0 else {
      throw LockError.failed(String(cString: strerror(errno)))
    }
    var rc: Int32
    repeat {
      rc = flock(descriptor, LOCK_EX | LOCK_NB)
    } while rc != 0 && errno == EINTR
    if rc != 0 {
      let code = errno
      close(descriptor)
      if code == EWOULDBLOCK || code == EAGAIN {
        throw LockError.alreadyRunning
      }
      throw LockError.failed(String(cString: strerror(code)))
    }
    self.fd = descriptor
  }

  public func release() {
    lock.withLock {
      guard fd >= 0 else { return }
      close(fd)
      fd = -1
    }
  }

  deinit {
    release()
  }
}
