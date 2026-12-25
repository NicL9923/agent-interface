import Darwin
import XCTest

@testable import WildBotsMacCore

/// What a command is given and what its sandbox profile says. The probes that run the real
/// `sandbox-exec` are in `SandboxProbeTests`.
final class CommandEnvironmentTests: XCTestCase {
  var box: Sandbox!

  override func setUpWithError() throws { box = try Sandbox() }

  func policy(bundle: String?) -> String {
    SandboxPolicy.build(
      SandboxConfig(
        home: box.home, grantedFolders: [box.granted], tempDir: box.tempRoot + "/t", appDataDir: box.appData,
        certificateBundle: bundle))
  }
  func additions(_ policy: String) -> [String] {
    Array(policy.components(separatedBy: "WildBots additions")[1].split(separator: "\n").map(String.init))
  }

  func testTheCertificateBundleIsReadableAsOneFileAndNothingElseIsAdded() {
    let bundle = box.home + "/Library/Caches/app/ca-roots.pem"
    let with = additions(policy(bundle: bundle)), without = additions(policy(bundle: nil))
    XCTAssertEqual(with.filter { $0.contains(bundle) }, ["(allow file-read* (literal \"\(bundle)\"))"])
    XCTAssertFalse(without.contains { $0.contains("Library/Caches") })
    for lines in [with, without] {
      XCTAssertFalse(lines.contains { $0.contains("mach-lookup") }, "WildBots adds no Mach service")
      XCTAssertFalse(lines.contains { $0.contains("TrustEvaluationAgent") })
    }
    XCTAssertFalse(policy(bundle: bundle).contains("com.apple.TrustEvaluationAgent"))
  }

  func testToolFoldersAreReadAndRunOnly() {
    let lines = additions(policy(bundle: nil))
    for folder in [".nvm", ".pyenv", ".bun/bin", ".volta", ".local/share/mise/installs", ".local/share/fnm/node-versions"] {
      let rules = lines.filter { $0.contains("(subpath \"\(box.home)/\(folder)\")") }
      XCTAssertEqual(rules.count, 1, folder)
      XCTAssertTrue(rules.first?.hasPrefix("(allow file-read* file-map-executable ") == true, folder)
    }
    // Neither the managers' settings nor Bun's download cache.
    for folder in [".config/mise", ".bun/install/cache", ".local/share/mise\")", ".bun\")"] {
      XCTAssertFalse(lines.contains { $0.contains(box.home + "/" + folder) && $0.contains("subpath") }, folder)
    }
  }

  func testCertificateVariablesAreSetOnlyWhenThereIsABundle() {
    let environment = box.environment
    let variables = [
      "CURL_CA_BUNDLE", "SSL_CERT_FILE", "REQUESTS_CA_BUNDLE", "PIP_CERT", "GIT_SSL_CAINFO", "NODE_EXTRA_CA_CERTS",
      "CARGO_HTTP_CAINFO",
    ]
    let with = environment.commandEnvironment(tempDir: "/t", certificateBundle: "/b.pem")
    for name in variables { XCTAssertEqual(with[name], "/b.pem", name) }
    let without = environment.commandEnvironment(tempDir: "/t")
    for name in variables { XCTAssertNil(without[name], name) }
  }

  func testInstalledVersionManagersAreOnPathAfterTheDeveloperToolsAndBeforeHomebrew() throws {
    func make(_ path: String) throws {
      try FileManager.default.createDirectory(atPath: box.home + "/" + path, withIntermediateDirectories: true)
    }
    func path() -> [String] {
      var environment = box.environment
      environment.developerDir = "/Developer"
      return environment.commandEnvironment(tempDir: "/t")["PATH"]!.split(separator: ":").map(String.init)
    }
    XCTAssertFalse(path().contains { $0.contains(".bun") || $0.contains(".nvm") || $0.contains("mise") })
    for folder in [
      ".bun/bin", ".volta/bin", ".pyenv/shims", ".local/share/fnm/aliases/default/bin",
      ".nvm/versions/node/v9.0.0/bin", ".nvm/versions/node/v22.3.0/bin", ".nvm/versions/node/v24.1.0/bin",
      ".local/share/mise/installs/node/latest/bin",
    ] { try make(folder) }
    box.write(box.home + "/.nvm/alias/default", "22\n")
    let entries = path()
    XCTAssertEqual(entries.first, "/Developer/usr/bin")
    let home = entries.filter { $0.hasPrefix(box.home) }.map { String($0.dropFirst(box.home.count + 1)) }
    XCTAssertEqual(
      home,
      [
        ".local/bin", ".cargo/bin", ".bun/bin", ".volta/bin", ".pyenv/shims", ".local/share/fnm/aliases/default/bin",
        ".nvm/versions/node/v22.3.0/bin", ".local/share/mise/installs/node/latest/bin",
      ])
    XCTAssertLessThan(entries.firstIndex(of: box.home + "/.bun/bin")!, entries.firstIndex(of: "/opt/homebrew/bin")!)
  }

  func testNvmsDefaultFollowsAliasesAndOtherwiseTakesTheNewest() throws {
    for version in ["v18.2.0", "v22.3.0", "v24.1.0"] {
      try FileManager.default.createDirectory(
        atPath: box.home + "/.nvm/versions/node/\(version)/bin", withIntermediateDirectories: true)
    }
    func chosen(_ alias: String?) -> String? {
      try? FileManager.default.removeItem(atPath: box.home + "/.nvm/alias")
      if let alias { box.write(box.home + "/.nvm/alias/default", alias) }
      return ToolFolders.pathEntries(home: box.home).first { $0.contains(".nvm") }.map {
        String($0.split(separator: "/").dropLast().last!)
      }
    }
    XCTAssertEqual(chosen(nil), "v24.1.0")
    XCTAssertEqual(chosen("v18.2.0"), "v18.2.0")
    XCTAssertEqual(chosen("2"), "v24.1.0", "2 is not a version anything starts with")
    XCTAssertEqual(chosen("node"), "v24.1.0")
    XCTAssertEqual(chosen("lts/jod"), "v24.1.0", "an alias file that is missing")
    box.write(box.home + "/.nvm/alias/lts/jod", "v22.3.0")
    box.write(box.home + "/.nvm/alias/default", "lts/jod")
    XCTAssertTrue(ToolFolders.pathEntries(home: box.home).contains(box.home + "/.nvm/versions/node/v22.3.0/bin"))
  }

  func testOnlyAWholeCertificateListIsABundle() {
    let certificate = "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n"
    XCTAssertTrue(CertificateBundle.isBundle(certificate + certificate))
    XCTAssertFalse(CertificateBundle.isBundle(""))
    XCTAssertFalse(CertificateBundle.isBundle("security: no certificates found"))
    XCTAssertFalse(CertificateBundle.isBundle(certificate + "-----BEGIN CERTIFICATE-----\nAA"))
  }

  /// A failed export keeps an earlier valid bundle, removes an invalid one, and leaves nothing when none existed.
  func testAFailedExportKeepsValidBundleAndRemovesInvalidBundle() {
    let validText = "-----BEGIN CERTIFICATE-----\nold\n-----END CERTIFICATE-----\n"
    let path = box.home + "/Library/Caches/app/ca-roots.pem"
    box.write(path, validText)
    var bundle = CertificateBundle(path: path)
    bundle.exporter = ["/nonexistent/security"]
    XCTAssertFalse(bundle.export())
    XCTAssertEqual(box.read(path), validText)
    XCTAssertEqual(bundle.available(), path)

    box.write(path, "corrupt-not-a-bundle")
    XCTAssertFalse(bundle.export())
    XCTAssertNil(box.read(path))
    XCTAssertNil(bundle.available())
  }
}
