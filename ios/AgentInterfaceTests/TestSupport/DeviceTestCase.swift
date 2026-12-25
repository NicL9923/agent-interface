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

  func sampleBootstrap(pinned: [String] = ["kitchen"], main: String? = nil) throws -> Bootstrap {
    let mainJSON = main.map { #""mainBotId":"\#($0)","# } ?? ""
    let favJSON = pinned.map { #""\#($0)""# }.joined(separator: ",")
    return try JSONDecoder().decode(Bootstrap.self, from: Data("""
      {"user":{"id":"one","name":"One","email":"one@example.test"},"household":[],
       "preferences":{"presentation":"simple","theme":"system",\(mainJSON)"favorites":[\(favJSON)],"sections":[],"followBots":[]},
       "bots":[{"id":"kitchen","name":"Kitchen","model":"m","shared":true,"activity":"waiting"},
               {"id":"ranch","name":"Ranch","model":"m","shared":false,"ownerId":"one","activity":"working"},
               {"id":"garden","name":"Garden","model":"m","shared":true,"activity":"idle"}],
       "capabilities":{},"connection":{"connected":true}}
      """.utf8))
  }
}
