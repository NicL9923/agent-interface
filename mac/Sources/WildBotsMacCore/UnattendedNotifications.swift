import Foundation

/// Coalesces unattended action notifications per assistant within a sliding 10-minute window.
public final class UnattendedNotificationBatcher: @unchecked Sendable {
  public struct Notice: Equatable, Sendable {
    public let identifier: String
    public let threadIdentifier: String
    public let title: String
    public let body: String
    public let count: Int
  }

  private struct Bucket {
    var count: Int
    var lastAt: Date
  }

  public let window: TimeInterval
  private let lock = NSLock()
  private var buckets: [String: Bucket] = [:]

  public init(window: TimeInterval = 600) {
    self.window = window
  }

  public func record(
    assistantId: String, assistantName: String?, summary: String, at: Date = Date()
  ) -> Notice {
    let count: Int = lock.withLock {
      if let existing = buckets[assistantId], at.timeIntervalSince(existing.lastAt) < window {
        let next = existing.count + 1
        buckets[assistantId] = Bucket(count: next, lastAt: at)
        return next
      }
      buckets[assistantId] = Bucket(count: 1, lastAt: at)
      return 1
    }
    let identifier = "unattended-\(assistantId)"
    let name = assistantName ?? assistantId
    let body = count == 1 ? summary : "\(count) actions. Latest: \(summary)"
    return Notice(
      identifier: identifier, threadIdentifier: identifier, title: "\(name) acted unattended", body: body, count: count)
  }
}
