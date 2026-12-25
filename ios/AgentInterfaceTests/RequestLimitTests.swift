import Network
import XCTest
@testable import AgentInterface

/// A server on this machine that answers a little at a time, so URLSession's real limits apply:
/// the answer keeps arriving, but takes about two and a half seconds in all.
private final class SlowServer: @unchecked Sendable {
  private let listener: NWListener
  private let queue = DispatchQueue(label: "slow-server")
  private let body = Data(#"{"id":"f1","name":"notes.txt","mime":"text/plain","size":1}"#.utf8)
  private let pieces = 6
  private let gap: DispatchTimeInterval = .milliseconds(400)

  init() throws { listener = try NWListener(using: .tcp, on: .any) }

  func start() async throws -> URL {
    listener.newConnectionHandler = { [weak self] connection in
      guard let self else { return }
      connection.start(queue: self.queue)
      self.read(connection, Data())
    }
    let port: UInt16 = try await withCheckedThrowingContinuation { continuation in
      listener.stateUpdateHandler = { [listener] state in
        switch state {
        case .ready: listener.stateUpdateHandler = nil; continuation.resume(returning: listener.port!.rawValue)
        case .failed(let error): listener.stateUpdateHandler = nil; continuation.resume(throwing: error)
        default: break
        }
      }
      listener.start(queue: queue)
    }
    return URL(string: "http://127.0.0.1:\(port)")!
  }
  func stop() { listener.cancel() }

  /// Reads the whole request, headers and body, before answering.
  private func read(_ connection: NWConnection, _ received: Data) {
    connection.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { [weak self] data, _, complete, error in
      guard let self else { return }
      let all = received + (data ?? Data())
      if let split = all.range(of: Data("\r\n\r\n".utf8)) {
        let head = String(decoding: all[..<split.lowerBound], as: UTF8.self).lowercased()
        let expected = head.split(separator: "\r\n").first { $0.hasPrefix("content-length:") }
          .flatMap { Int($0.dropFirst("content-length:".count).trimmingCharacters(in: .whitespaces)) } ?? 0
        if all.distance(from: split.upperBound, to: all.endIndex) >= expected { return self.answer(connection) }
      }
      if !complete && error == nil { self.read(connection, all) }
    }
  }
  private func answer(_ connection: NWConnection) {
    let head = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: \(body.count)\r\nConnection: close\r\n\r\n"
    connection.send(content: Data(head.utf8), completion: .contentProcessed { _ in })
    let size = body.count / pieces + 1
    for index in 0..<pieces {
      let start = min(index * size, body.count), end = min(start + size, body.count)
      let piece = body.subdata(in: start..<end)
      queue.asyncAfter(deadline: .now() + .milliseconds(400 * (index + 1))) {
        connection.send(content: piece, isComplete: index == self.pieces - 1, completion: .contentProcessed { _ in })
      }
    }
  }
}

/// Uploads and downloads are not cut off by the short limit that backstops an ordinary API call.
@MainActor final class RequestLimitTests: XCTestCase {
  private var server: SlowServer!
  private var origin: URL!

  override func setUp() async throws {
    server = try SlowServer()
    origin = try await server.start()
  }
  override func tearDown() async throws { server.stop() }

  func testAFileThatIsStillMovingOutlivesTheAPILimit() async throws {
    let api = APIClient(baseURL: origin, limits: RequestLimits(api: 1, file: 30))
    defer { api.retire() }
    async let download = api.file("/api/files/f1")
    async let upload = api.upload(botId: "ranch", name: "notes.txt", mime: "text/plain", data: Data("x".utf8))
    let (downloaded, uploaded) = try await (download, upload)
    XCTAssertFalse(downloaded.isEmpty, "A download")
    XCTAssertEqual(uploaded.id, "f1", "An upload")
  }

  func testAnAPICallAndAFileEachStopAtTheirOwnOverallLimit() async throws {
    let api = APIClient(baseURL: origin, limits: RequestLimits(api: 1, file: 1))
    defer { api.retire() }
    func code(for read: String) async throws -> String? {
      do {
        if read == "api" { _ = try await api.data(path: "/api/bootstrap", method: "GET") }
        else { _ = try await api.file("/api/files/f1") }
        XCTFail("The \(read) read ran past its limit")
        return nil
      } catch let error as APIError {
        return error.code
      }
    }
    async let apiCode = code(for: "api")
    async let fileCode = code(for: "file")
    let (apiResult, fileResult) = try await (apiCode, fileCode)
    XCTAssertEqual(apiResult, "CONNECTION_UNAVAILABLE", "api")
    XCTAssertEqual(fileResult, "CONNECTION_UNAVAILABLE", "file")
  }

  func testTheDefaultFileLimitIsFarLongerThanTheAPILimit() {
    let api = APIClient(baseURL: URL(string: "https://limits.example.test")!)
    defer { api.retire() }
    XCTAssertEqual(api.session.configuration.timeoutIntervalForResource, 60)
    XCTAssertEqual(api.fileSession.configuration.timeoutIntervalForResource, 3600)
    api.evictConnections()
    XCTAssertEqual(api.fileSession.configuration.timeoutIntervalForResource, 3600, "A rotated connection keeps it")
    let next = api.successor(token: nil)
    defer { next.retire() }
    XCTAssertEqual(next.fileSession.configuration.timeoutIntervalForResource, 3600, "So does the next sign-in")
  }
}
