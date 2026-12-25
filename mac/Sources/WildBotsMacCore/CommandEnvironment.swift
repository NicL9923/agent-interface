import Darwin
import Foundation

/// Version managers and other tool folders in the home folder. Commands may read and run what is in
/// them, never change it. Settings and download caches beside them stay closed.
public enum ToolFolders {
  static let readable = [
    ".cargo", ".rustup", ".nvm", ".pyenv", ".local/bin", ".gitconfig", ".config/git", ".bun/bin",
    ".bun/install/global", ".volta", ".local/share/mise/installs", ".local/share/fnm/aliases",
    ".local/share/fnm/node-versions", "Library/Application Support/fnm/aliases",
    "Library/Application Support/fnm/node-versions",
  ]

  /// The PATH folders of the managers that are installed, looked up for each command.
  static func pathEntries(home: String) -> [String] {
    var entries = [home + "/.local/bin", home + "/.cargo/bin"]
    var optional = [
      ".bun/bin", ".volta/bin", ".pyenv/shims", ".pyenv/bin", ".local/share/fnm/aliases/default/bin",
      "Library/Application Support/fnm/aliases/default/bin",
    ].map { home + "/" + $0 }
    if let node = nvmDefault(home: home) { optional.append(node) }
    let mise = home + "/.local/share/mise/installs"
    optional += subfolders(mise).map { mise + "/" + $0 + "/latest/bin" }
    entries += optional.filter { FileManager.default.fileExists(atPath: $0) }
    return entries
  }

  private static func subfolders(_ path: String) -> [String] {
    ((try? FileManager.default.contentsOfDirectory(atPath: path)) ?? []).sorted()
  }

  /// nvm chooses a version in shell startup files, which commands do not run, so follow its
  /// `default` alias here, or take the newest version installed.
  private static func nvmDefault(home: String) -> String? {
    let versions = home + "/.nvm/versions/node"
    let installed = subfolders(versions).sorted { $0.compare($1, options: .numeric) == .orderedAscending }
    var alias = "default"
    for _ in 0..<4 {
      guard !alias.contains(".."),
        let next = try? String(contentsOfFile: home + "/.nvm/alias/" + alias, encoding: .utf8)
      else { break }
      alias = next.trimmingCharacters(in: .whitespacesAndNewlines)
    }
    let wanted = alias.hasPrefix("v") ? alias : "v" + alias
    let match = installed.last { $0 == wanted || $0.hasPrefix(wanted + ".") }
    return (match ?? installed.last).map { versions + "/" + $0 + "/bin" }
  }
}

/// A public CA bundle commands can read, because the sandbox denies the service macOS would
/// otherwise ask about roots that `/etc/ssl/cert.pem` lacks (#516). It holds Apple's system roots,
/// exported outside the sandbox at each launch. The person's own keychain is not read.
public struct CertificateBundle: Equatable, Sendable {
  public let path: String
  var exporter = [
    "/usr/bin/security", "find-certificate", "-a", "-p", "/System/Library/Keychains/SystemRootCertificates.keychain",
  ]
  /// The variables that point curl, OpenSSL, Python, pip, Git, Node and Cargo at the bundle.
  /// Apple's own python3 is the exception: its `ssl` module reads only `/etc/ssl/cert.pem`, whatever these
  /// say, though `requests` and pip under it do use theirs. Python built on OpenSSL, such as Homebrew's, honors them.
  static let variables = [
    "CURL_CA_BUNDLE", "SSL_CERT_FILE", "REQUESTS_CA_BUNDLE", "PIP_CERT", "GIT_SSL_CAINFO", "NODE_EXTRA_CA_CERTS",
    "CARGO_HTTP_CAINFO",
  ]

  private static let exportLock = NSLock()

  public init(path: String) { self.path = path }

  /// Starts exporting the bundle off the calling thread, so app launch never blocks on `security`.
  public func exportInBackground() {
    DispatchQueue.global(qos: .utility).async {
      _ = self.export()
    }
  }

  /// Writes the bundle atomically via a temporary file. On failure, an earlier valid bundle is kept;
  /// any corrupt or partial file is removed.
  @discardableResult
  public func export() -> Bool {
    Self.exportLock.withLock { exportLocked() }
  }

  private func exportLocked() -> Bool {
    let url = URL(fileURLWithPath: path)
    guard
      let output = try? CommandRunner().spawnAndWait(
        arguments: exporter, environment: [:], cwd: "/", timeout: 20, cancel: CancellationFlag(), capture: 4 << 20),
      output.exitCode == 0, !output.timedOut, !output.stdoutTruncated, Self.isBundle(output.stdout)
    else {
      pruneIfInvalid(url)
      return false
    }
    let directory = url.deletingLastPathComponent()
    let temp = directory.appendingPathComponent(".ca-roots-\(UUID().uuidString).pem")
    do {
      try FileManager.default.createDirectory(
        at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
      try Data(output.stdout.utf8).write(to: temp)
      chmod(temp.path, 0o644)
      guard Darwin.rename(temp.path, url.path) == 0 else {
        try? FileManager.default.removeItem(at: temp)
        pruneIfInvalid(url)
        return false
      }
      return true
    } catch {
      try? FileManager.default.removeItem(at: temp)
      pruneIfInvalid(url)
      return false
    }
  }

  private func pruneIfInvalid(_ url: URL) {
    guard FileManager.default.fileExists(atPath: url.path) else { return }
    if let existing = try? String(contentsOf: url, encoding: .utf8), Self.isBundle(existing) { return }
    try? FileManager.default.removeItem(at: url)
  }

  /// The path when a valid bundle is there, waiting for any in-flight export or exporting again if missing.
  func available() -> String? {
    Self.exportLock.withLock {
      if let existing = try? String(contentsOfFile: path, encoding: .utf8), Self.isBundle(existing) {
        return path
      }
      return exportLocked() ? path : nil
    }
  }

  static func isBundle(_ text: String) -> Bool {
    let begun = text.components(separatedBy: "-----BEGIN CERTIFICATE-----").count
    return begun > 1 && begun == text.components(separatedBy: "-----END CERTIFICATE-----").count
  }
}
