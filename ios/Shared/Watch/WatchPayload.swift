import Foundation

/// Wire contract between the iPhone app and the Apple Watch companion over `WatchConnectivity`.
/// Never carries sign-in tokens, Keychain credentials, or vault secrets.
enum WatchPayload {
  static let snapshotKey = "snapshot"
  static let signedOutKey = "signedOut"
  static let actionKey = "action"

  /// Strips any non-property-list values so `WatchConnectivity` dictionaries cross concurrency
  /// domains safely in Swift 6.
  nonisolated static func sanitize(_ raw: [String: Any]) -> [String: Any] {
    var clean: [String: Any] = [:]
    if let data = raw[actionKey] as? Data { clean[actionKey] = data }
    if let data = raw[snapshotKey] as? Data { clean[snapshotKey] = data }
    if let signedOut = raw[signedOutKey] as? Bool { clean[signedOutKey] = signedOut }
    return clean
  }

  /// Decides whether an incoming application context replaces the Watch's current snapshot.
  /// Sign-out always clears, another account scope always replaces, and a same-scope snapshot
  /// older than the current one is ignored so a stale context never overwrites a newer refresh.
  nonisolated static func resolveContext(
    current: WidgetSnapshot?,
    signedOut: Bool,
    snapshotData: Data?
  ) -> WatchContextDecision {
    if signedOut { return .clear }
    guard let snapshotData,
      let decoded = try? JSONDecoder().decode(WidgetSnapshot.self, from: snapshotData)
    else { return .ignore }
    if let current, current.scope == decoded.scope, decoded.generatedAt < current.generatedAt {
      return .ignore
    }
    return .replace(decoded)
  }

  /// Decides whether an asynchronous message reply from iPhone may replace the Watch's snapshot.
  /// Rejects replies overtaken by a pushed context change, another account's scope, or an older
  /// snapshot for the same scope.
  nonisolated static func resolveReply(
    current: WidgetSnapshot?,
    expectedScope: String,
    startEpoch: UInt64,
    currentEpoch: UInt64,
    snapshotData: Data?
  ) -> WatchContextDecision {
    guard currentEpoch == startEpoch,
      let snapshotData,
      let decoded = try? JSONDecoder().decode(WidgetSnapshot.self, from: snapshotData),
      decoded.scope == expectedScope
    else { return .ignore }
    if let current, current.scope == decoded.scope, decoded.generatedAt < current.generatedAt {
      return .ignore
    }
    return .replace(decoded)
  }
}

enum WatchContextDecision: Equatable, Sendable {
  case ignore
  case clear
  case replace(WidgetSnapshot)
}

/// Holds a WatchConnectivity background task open until the session has activated, any pending
/// WatchConnectivity content has been delivered, and in-flight snapshot writes have finished.
@MainActor final class WatchBackgroundDeliveryCoordinator {
  private var waiters: [UUID: CheckedContinuation<Void, Never>] = [:]
  private var activationFailed = false

  func waitUntilSettled(
    isSupported: Bool,
    activate: () -> Void,
    isReady: () -> Bool
  ) async {
    activate()
    guard isSupported else { return }
    if activationFailed || isReady() { return }
    let id = UUID()
    await withTaskCancellationHandler {
      await withCheckedContinuation { continuation in
        if Task.isCancelled || activationFailed || isReady() {
          continuation.resume()
        } else {
          waiters[id] = continuation
        }
      }
    } onCancel: {
      Task { @MainActor [weak self] in
        self?.resumeWaiter(id: id)
      }
    }
  }

  func noteStateChanged(isReady: Bool, activationFailed: Bool = false) {
    if isReady {
      self.activationFailed = false
    } else if activationFailed {
      self.activationFailed = true
    }
    guard self.activationFailed || isReady else { return }
    let pending = Array(waiters.values)
    waiters.removeAll()
    for continuation in pending {
      continuation.resume()
    }
  }

  private func resumeWaiter(id: UUID) {
    waiters.removeValue(forKey: id)?.resume()
  }
}

/// Command sent from Apple Watch to the paired iPhone. Always carries `scope` so the iPhone
/// rejects stale commands after an account switch or sign-out.
struct WatchAction: Codable, Equatable, Sendable {
  enum Kind: Codable, Equatable, Sendable {
    case stop(botId: String, name: String, runId: String)
    case decline(botId: String, name: String, approvalId: String)
    case review(botId: String)
    case queueDraft(botId: String, text: String)
    case refresh
  }

  var id = UUID()
  var scope: String
  var kind: Kind
  var sentAt = Date()
}
