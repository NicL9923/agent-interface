import Darwin
import XCTest

@testable import WildBotsMacCore

final class WebSocketTransportTests: XCTestCase {
  /// Returns an ephemeral loopback port and closes the socket immediately so connects fail fast.
  private func closedLoopbackPort() throws -> UInt16 {
    let fd = socket(AF_INET, SOCK_STREAM, 0)
    guard fd >= 0 else { throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno)) }
    defer { close(fd) }
    var addr = sockaddr_in()
    addr.sin_family = sa_family_t(AF_INET)
    addr.sin_port = 0
    addr.sin_addr = in_addr(s_addr: inet_addr("127.0.0.1"))
    let bound = withUnsafePointer(to: &addr) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) }
    }
    guard bound == 0 else { throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno)) }
    var len = socklen_t(MemoryLayout<sockaddr_in>.size)
    let got = withUnsafeMutablePointer(to: &addr) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { getsockname(fd, $0, &len) }
    }
    guard got == 0 else { throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno)) }
    return UInt16(bigEndian: addr.sin_port)
  }

  /// Opens a loopback listener that accepts one connection and never replies to the handshake.
  private func silentListener() throws -> (fd: Int32, port: UInt16) {
    let fd = socket(AF_INET, SOCK_STREAM, 0)
    guard fd >= 0 else { throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno)) }
    var addr = sockaddr_in()
    addr.sin_family = sa_family_t(AF_INET)
    addr.sin_port = 0
    addr.sin_addr = in_addr(s_addr: inet_addr("127.0.0.1"))
    let bound = withUnsafePointer(to: &addr) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) }
    }
    guard bound == 0, listen(fd, 1) == 0 else {
      close(fd)
      throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
    }
    var len = socklen_t(MemoryLayout<sockaddr_in>.size)
    let got = withUnsafeMutablePointer(to: &addr) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { getsockname(fd, $0, &len) }
    }
    guard got == 0 else {
      close(fd)
      throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
    }
    return (fd, UInt16(bigEndian: addr.sin_port))
  }

  func testFailedOpenReleasesConnectionAndSession() async throws {
    let port = try closedLoopbackPort()
    let url = URL(string: "ws://127.0.0.1:\(port)/api/mac/link")!
    weak var weakConnection: WebSocketConnection?
    do {
      let connection = WebSocketConnection()
      weakConnection = connection
      do {
        try await connection.open(url: url, authorization: "Device mac_1.secret")
        XCTFail("expected open to fail against a closed port")
      } catch let closed as LinkClosed {
        XCTAssertNil(closed.code)
      }
    }
    try await waitUntil(timeout: 5) { weakConnection == nil }
  }

  func testCancellingOpenAbortsHandshakeAndReleasesConnection() async throws {
    let listener = try silentListener()
    defer { close(listener.fd) }
    let accepted = DispatchSemaphore(value: 0)
    final class AcceptedFD: @unchecked Sendable {
      private let lock = NSLock()
      private var fd: Int32 = -1
      func set(_ value: Int32) { lock.withLock { fd = value } }
      func closeIfOpen() {
        let value = lock.withLock { fd }
        if value >= 0 { close(value) }
      }
    }
    let acceptedClient = AcceptedFD()
    DispatchQueue.global().async {
      acceptedClient.set(accept(listener.fd, nil, nil))
      accepted.signal()
    }
    defer { acceptedClient.closeIfOpen() }

    let url = URL(string: "ws://127.0.0.1:\(listener.port)/api/mac/link")!
    weak var weakConnection: WebSocketConnection?
    let task: Task<Error?, Never> = {
      let connection = WebSocketConnection()
      weakConnection = connection
      return Task {
        do {
          try await connection.open(url: url, authorization: "Device mac_1.secret")
          return nil
        } catch {
          return error
        }
      }
    }()
    XCTAssertEqual(accepted.wait(timeout: .now() + 5), .success)
    task.cancel()
    let error = await task.value
    XCTAssertTrue(error is CancellationError, "expected CancellationError, got \(String(describing: error))")
    try await waitUntil(timeout: 5) { weakConnection == nil }
  }
}
