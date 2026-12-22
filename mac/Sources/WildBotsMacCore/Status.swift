import Foundation

/// Release versions are dot-separated numbers, as in mac/version.json.
public enum AppVersion {
  /// Whether `latest` is a later release than `current`. Unreadable versions are never called old.
  public static func isNewer(_ latest: String, than current: String) -> Bool {
    guard let to = numbers(latest), let from = numbers(current) else { return false }
    for index in 0..<max(to.count, from.count) {
      let new = index < to.count ? to[index] : 0, old = index < from.count ? from[index] : 0
      if new != old { return new > old }
    }
    return false
  }
  private static func numbers(_ version: String) -> [Int]? {
    let parts = version.split(separator: ".", omittingEmptySubsequences: false)
    guard (1...4).contains(parts.count) else { return nil }
    let values = parts.compactMap { $0.allSatisfy { "0"..."9" ~= $0 } ? Int($0) : nil }
    return values.count == parts.count ? values : nil
  }
}

/// What the menu bar shows: whether assistants can reach this Mac, and if not, why.
public enum MenuBarState: Equatable, Sendable {
  case connected, working, offline, paused, stopped

  public init(status: LinkStatus, linked: Bool, paused: Bool, activeCount: Int) {
    if case .stopped = status {
      self = .stopped
    } else if linked, paused {
      self = .paused
    } else if activeCount > 0 {
      self = .working
    } else if status == .linked {
      self = .connected
    } else {
      self = .offline
    }
  }

  public var symbol: String {
    switch self {
    case .connected: return "bolt.horizontal.circle"
    case .working: return "bolt.horizontal.circle.fill"
    case .offline: return "bolt.slash.circle"
    case .paused: return "pause.circle"
    case .stopped: return "exclamationmark.circle"
    }
  }

  /// Read by VoiceOver for the menu bar icon.
  public var label: String {
    switch self {
    case .connected: return "WildBots, connected"
    case .working: return "WildBots, an assistant is working"
    case .offline: return "WildBots, not connected"
    case .paused: return "WildBots, assistants paused"
    case .stopped: return "WildBots, stopped"
    }
  }
}
