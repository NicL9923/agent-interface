import Foundation

/// The link socket over `URLSessionWebSocketTask`, with no cookies and no Origin header.
public struct URLSessionLinkConnector: LinkConnector {
  public init() {}

  public func connect(url: URL, authorization: String) async throws -> LinkSocket {
    let socket = WebSocketConnection()
    try await socket.open(url: url, authorization: authorization)
    return socket
  }
}

final class WebSocketConnection: NSObject, LinkSocket, URLSessionWebSocketDelegate, @unchecked Sendable {
  private let lock = NSLock()
  private var session: URLSession?
  private var task: URLSessionWebSocketTask?
  private var opening: CheckedContinuation<Void, Error>?
  private var openCancelled = false
  private var closeCode: Int?

  func open(url: URL, authorization: String) async throws {
    let config = URLSessionConfiguration.ephemeral
    config.httpCookieStorage = nil
    config.httpShouldSetCookies = false
    config.urlCache = nil
    config.timeoutIntervalForRequest = 30
    let session = URLSession(configuration: config, delegate: self, delegateQueue: nil)
    var request = URLRequest(url: url)
    request.setValue(authorization, forHTTPHeaderField: "Authorization")
    request.httpShouldHandleCookies = false
    let task = session.webSocketTask(with: request)
    task.maximumMessageSize = maxFrameBytes
    lock.withLock {
      self.session = session
      self.task = task
    }
    do {
      try await withTaskCancellationHandler {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
          let cancelNow: Bool = lock.withLock {
            if openCancelled {
              self.session = nil
              self.task = nil
              return true
            }
            opening = continuation
            return false
          }
          if cancelNow {
            session.invalidateAndCancel()
            continuation.resume(throwing: CancellationError())
            return
          }
          task.resume()
        }
      } onCancel: {
        self.cancelOpen()
      }
    } catch {
      let oldSession = lock.withLock { () -> URLSession? in
        defer {
          opening = nil
          self.session = nil
          self.task = nil
        }
        return self.session
      }
      oldSession?.invalidateAndCancel()
      throw error
    }
  }

  private func cancelOpen() {
    let (continuation, oldTask, oldSession) = lock.withLock {
      () -> (CheckedContinuation<Void, Error>?, URLSessionWebSocketTask?, URLSession?) in
      openCancelled = true
      guard let cont = opening else { return (nil, nil, nil) }
      opening = nil
      defer {
        self.task = nil
        self.session = nil
      }
      return (cont, self.task, self.session)
    }
    oldTask?.cancel(with: .normalClosure, reason: nil)
    oldSession?.invalidateAndCancel()
    continuation?.resume(throwing: CancellationError())
  }

  private func resolvedCloseCode(for task: URLSessionWebSocketTask) -> Int? {
    lock.withLock { closeCode } ?? (task.closeCode == .invalid ? nil : task.closeCode.rawValue)
  }

  func send(_ text: String) async throws {
    guard let task = lock.withLock({ task }) else { throw LinkClosed(code: nil) }
    do {
      try await task.send(.string(text))
    } catch {
      throw LinkClosed(code: resolvedCloseCode(for: task))
    }
  }

  func receive() async throws -> String {
    guard let task = lock.withLock({ task }) else { throw LinkClosed(code: nil) }
    while true {
      let message: URLSessionWebSocketTask.Message
      do {
        message = try await task.receive()
      } catch {
        throw LinkClosed(code: resolvedCloseCode(for: task))
      }
      switch message {
      case .string(let text): return text
      case .data(let data):
        if let text = String(data: data, encoding: .utf8) { return text }
      @unknown default:
        continue
      }
    }
  }

  func ping() async throws {
    guard let task = lock.withLock({ task }) else { throw LinkClosed(code: nil) }
    try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
      task.sendPing { error in
        if let error { continuation.resume(throwing: error) } else { continuation.resume() }
      }
    }
  }

  func close(code: Int) {
    let (task, session) = lock.withLock { () -> (URLSessionWebSocketTask?, URLSession?) in
      defer {
        self.task = nil
        self.session = nil
      }
      return (self.task, self.session)
    }
    task?.cancel(with: URLSessionWebSocketTask.CloseCode(rawValue: code) ?? .normalClosure, reason: nil)
    session?.finishTasksAndInvalidate()
  }

  // MARK: URLSessionWebSocketDelegate

  func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol protocol: String?) {
    let continuation = lock.withLock { () -> CheckedContinuation<Void, Error>? in
      defer { opening = nil }
      return opening
    }
    continuation?.resume()
  }

  func urlSession(
    _ session: URLSession, webSocketTask: URLSessionWebSocketTask, didCloseWith closeCode: URLSessionWebSocketTask.CloseCode,
    reason: Data?
  ) {
    lock.withLock { self.closeCode = closeCode.rawValue }
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    let (continuation, code, oldSession) = lock.withLock { () -> (CheckedContinuation<Void, Error>?, Int?, URLSession?) in
      defer {
        opening = nil
        self.session = nil
        self.task = nil
      }
      return (opening, closeCode, self.session)
    }
    // Break URLSession's strong retain on its delegate so failed reconnects do not leak.
    (oldSession ?? session).invalidateAndCancel()
    // Only a close code ends the link. An HTTP error before the upgrade, which a proxy may
    // produce for its own reasons, is retried and never deletes the credential.
    continuation?.resume(throwing: LinkClosed(code: code))
  }
}
