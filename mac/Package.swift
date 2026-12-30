// swift-tools-version: 6.2
import PackageDescription

let warningSettings: [SwiftSetting] = [
  .treatAllWarnings(as: .error),
  // Keep SDK deprecations non-fatal so future macOS SDK updates do not break builds.
  .treatWarning("DeprecatedDeclaration", as: .warning),
]

let package = Package(
  name: "WildBotsMac",
  platforms: [.macOS(.v14)],
  products: [
    .executable(name: "WildBotsMac", targets: ["WildBotsMac"]),
    .library(name: "WildBotsMacCore", targets: ["WildBotsMacCore"]),
  ],
  targets: [
    // Everything that can run headlessly: protocol, policy, confinement, journal, link state machine.
    .target(name: "WildBotsMacCore", swiftSettings: warningSettings),
    // The menu bar app: SwiftUI screens and the macOS services that need a logged-in session.
    .executableTarget(
      name: "WildBotsMac", dependencies: ["WildBotsMacCore"], swiftSettings: warningSettings),
    .testTarget(
      name: "WildBotsMacCoreTests", dependencies: ["WildBotsMacCore"], exclude: ["Fixtures"],
      swiftSettings: warningSettings),
  ]
)
