import XCTest
@testable import AgentInterface

@MainActor final class FakeWatchTransport: WatchTransport {
  var isSupported = true
  var contexts: [[String: Any]] = []
  var handler: (@MainActor ([String: Any]) async -> [String: Any])?
  func activate(delegate: @escaping @MainActor ([String: Any]) async -> [String: Any]) { handler = delegate }
  func updateApplicationContext(_ context: [String: Any]) { contexts.append(context) }
}
