import XCTest
@testable import AgentInterface

/// Throwaway device state, and the small household the device surfaces are tested against.
@MainActor class DeviceTestCase: XCTestCase {
  func isolatedDefaults() -> UserDefaults {
    let suite = "ecosystem-upgrade-" + UUID().uuidString
    let defaults = UserDefaults(suiteName: suite)!
    addTeardownBlock { defaults.removePersistentDomain(forName: suite) }
    return defaults
  }

  func temporaryDirectory() -> URL {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("ecosystem-" + UUID().uuidString, isDirectory: true)
    try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    addTeardownBlock { try? FileManager.default.removeItem(at: url) }
    return url
  }

  func sampleBootstrap(user: String = "one", pinned: [String] = ["kitchen"], main: String? = nil) throws -> Bootstrap {
    let bots = [
      fixtureBot("kitchen", activity: .waiting), fixtureBot("ranch", shared: false, owner: "one", activity: .working), fixtureBot("garden"),
    ]
    return try minimalBootstrap(user: user, bots: bots) {
      $0.preferences.favorites = pinned
      $0.preferences.mainBotId = main
    }
  }
}
