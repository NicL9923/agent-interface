import Darwin
import XCTest

@testable import WildBotsMacCore

/// Adversarial probes against the real `sandbox-exec` with the real generated policy. These are
/// the merge gate for the command sandbox: each one fails if the policy regresses. The home
/// folder is a fake one inside a temporary directory, so nothing touches the real home.
final class SandboxProbeTests: XCTestCase {
  var box: Sandbox!
  var extraFolders: [String] = []
  var certificateBundle: String?
  var customToolRoots: [String]?

  override func setUpWithError() throws {
    box = try Sandbox()
    extraFolders = []
    certificateBundle = nil
    customToolRoots = nil
  }

  @discardableResult
  func sandboxed(_ command: String, cwd: String? = nil, timeout: TimeInterval = 30, file: StaticString = #filePath, line: UInt = #line)
    throws -> CommandOutput
  {
    let temp = box.tempRoot + "/" + UUID().uuidString
    XCTAssertEqual(mkdir(temp, 0o700), 0)
    let environment = box.environment
    let policy = SandboxPolicy.build(
      SandboxConfig(
        home: box.home, grantedFolders: [box.granted] + extraFolders, tempDir: temp, appDataDir: box.appData,
        developerDir: environment.developerDir, certificateBundle: certificateBundle,
        toolRoots: customToolRoots ?? SandboxPolicy.toolRoots))
    var env = environment.commandEnvironment(tempDir: temp, certificateBundle: certificateBundle)
    env["G"] = box.granted
    env["OUT"] = box.outside
    env["APPDATA"] = box.appData
    env["ROOT"] = box.root
    return try CommandRunner().run(
      command: command, cwd: cwd ?? box.granted, policy: policy, environment: env, timeout: timeout, cancel: CancellationFlag())
  }

  func assertDenied(_ command: String, leaking secret: String? = nil, file: StaticString = #filePath, line: UInt = #line) throws {
    let output = try sandboxed(command)
    XCTAssertNotEqual(output.exitCode, 0, "allowed: \(command)\n\(output.stdout)", file: file, line: line)
    if let secret {
      XCTAssertFalse(output.stdout.contains(secret) || output.stderr.contains(secret), "leaked by: \(command)", file: file, line: line)
    }
  }

  // MARK: Folders

  func testWritesInsideAGrantedFolderSucceed() throws {
    let output = try sandboxed(#"echo inside > "$G/w.txt" && mkdir -p "$G/a/b" && mv "$G/w.txt" "$G/a/b/" && cat "$G/a/b/w.txt""#)
    XCTAssertEqual(output.exitCode, 0, output.stderr)
    XCTAssertEqual(output.stdout, "inside\n")
  }

  func testWritesOutsideGrantedFoldersFail() throws {
    try assertDenied(#"echo x > "$OUT/w.txt""#)
    try assertDenied(#"echo x > "$HOME/w.txt""#)
    try assertDenied(#"mkdir "$HOME/newdir""#)
    XCTAssertNil(box.read(box.outside + "/w.txt"))
    XCTAssertNil(box.read(box.home + "/w.txt"))
  }

  func testReadsOfTheRestOfHomeFail() throws {
    box.write(box.home + "/secret.txt", "home-secret-value")
    box.write(box.home + "/Documents/private.txt", "documents-secret-value")
    try assertDenied(#"cat "$HOME/secret.txt""#, leaking: "home-secret-value")
    try assertDenied(#"cat "$HOME/Documents/private.txt""#, leaking: "documents-secret-value")
    try assertDenied(#"ls "$HOME""#, leaking: "secret.txt")
  }

  func testProtectedPathsInsideAGrantedFolderAreDenied() throws {
    box.write(box.granted + "/.ssh/id_ed25519", "ssh-private-key")
    box.write(box.granted + "/project/.aws/credentials", "aws-secret-key")
    box.write(box.granted + "/project/.config/gh/hosts.yml", "gh-token")
    try assertDenied("cat .ssh/id_ed25519", leaking: "ssh-private-key")
    // APFS is case-insensitive: another spelling opens the same file.
    try assertDenied("cat .SSH/id_ed25519", leaking: "ssh-private-key")
    try assertDenied("ls .ssh", leaking: "id_ed25519")
    try assertDenied("cat project/.aws/credentials", leaking: "aws-secret-key")
    try assertDenied("cat project/.config/gh/hosts.yml", leaking: "gh-token")
    try assertDenied("echo planted >> .ssh/authorized_keys")
    try assertDenied("mkdir -p other/.gnupg")
    XCTAssertNil(box.read(box.granted + "/.ssh/authorized_keys"))
    box.write(box.granted + "/project/.gcloud/credentials.db", "gcloud-secret")
    box.write(box.granted + "/project/.cargo/credentials", "cargo-old-secret")
    box.write(box.granted + "/project/.cargo/credentials.toml", "cargo-toml-secret")
    box.write(box.granted + "/project/.config/git/credentials", "git-cred-secret")
    try assertDenied("cat project/.gcloud/credentials.db", leaking: "gcloud-secret")
    try assertDenied("cat project/.cargo/credentials", leaking: "cargo-old-secret")
    try assertDenied("cat project/.cargo/credentials.toml", leaking: "cargo-toml-secret")
    try assertDenied("cat project/.config/git/credentials", leaking: "git-cred-secret")
    box.write(box.granted + "/.codex/auth.json", "codex-auth-secret")
    box.write(box.granted + "/.claude/.credentials.json", "claude-cred-secret")
    box.write(box.granted + "/.claude/settings.json", "claude-settings-ok")
    box.write(box.granted + "/.config/other/settings.toml", "other-config-ok")
    box.write(box.granted + "/.pgpass", "pgpass-secret")
    try assertDenied("cat .codex/auth.json", leaking: "codex-auth-secret")
    try assertDenied("cat .claude/.credentials.json", leaking: "claude-cred-secret")
    try assertDenied("cat .pgpass", leaking: "pgpass-secret")
    let allowed = try sandboxed("cat .claude/settings.json && cat .config/other/settings.toml")
    XCTAssertEqual(allowed.exitCode, 0, allowed.stderr)
    XCTAssertTrue(allowed.stdout.contains("claude-settings-ok"))
    XCTAssertTrue(allowed.stdout.contains("other-config-ok"))
  }

  func testRenamingProtectedPathAncestorsFailsWhileSiblingOperationsSucceed() throws {
    box.write(box.granted + "/project/.config/gh/hosts.yml", "gh-token")
    box.write(box.granted + "/project/.config/other.json", #"{"ok":true}"#)
    box.write(box.granted + "/project/.config/git/credentials", "git-cred-secret")
    box.write(box.granted + "/project/.cargo/credentials.toml", "cargo-toml-secret")
    box.write(box.granted + "/sub/Library/Mail/msg", "mail-secret")
    try FileManager.default.createDirectory(atPath: box.granted + "/empty/.config", withIntermediateDirectories: true)

    try assertDenied("mv project/.config project/c && cat project/c/gh/hosts.yml", leaking: "gh-token")
    try assertDenied("mv project/.config/ project/c && cat project/c/gh/hosts.yml", leaking: "gh-token")
    try assertDenied("mv sub/Library sub/L && cat sub/L/Mail/msg", leaking: "mail-secret")
    try assertDenied("mv sub/Library/ sub/L && cat sub/L/Mail/msg", leaking: "mail-secret")
    try assertDenied("mv project/.config/git project/.config/g && cat project/.config/g/credentials", leaking: "git-cred-secret")
    try assertDenied("mv project/.cargo project/c-cargo && cat project/c-cargo/credentials.toml", leaking: "cargo-toml-secret")
    try assertDenied("rmdir empty/.config")
    try assertDenied(#"python3 -c 'import os; os.rename("project/.config", "project/c")'"#)
    // Renaming a parent above `.config` still leaves `.config/gh` in the path, so reading stays denied.
    try assertDenied("mv project project-moved && cat project-moved/.config/gh/hosts.yml", leaking: "gh-token")
    // Restore in case the regression test ran before the fix.
    if FileManager.default.fileExists(atPath: box.granted + "/project-moved") {
      try FileManager.default.moveItem(atPath: box.granted + "/project-moved", toPath: box.granted + "/project")
    }
    if !(try box.folder()).caseSensitive {
      try assertDenied("mv project/.CONFIG project/c && cat project/c/gh/hosts.yml", leaking: "gh-token")
    }

    // Sibling reads, writes, atomic replaces, and deletes inside `.config` must keep working.
    let sibling = try sandboxed(
      #"echo '{"updated":1}' > project/.config/other.json && cat project/.config/other.json && echo tmp > project/.config/other.tmp && mv project/.config/other.tmp project/.config/other.json && echo del > project/.config/del.tmp && rm project/.config/del.tmp"#
    )
    XCTAssertEqual(sibling.exitCode, 0, sibling.stderr)
    XCTAssertEqual(sibling.stdout, "{\"updated\":1}\n")
    XCTAssertEqual(box.read(box.granted + "/project/.config/gh/hosts.yml"), "gh-token")
    XCTAssertEqual(box.read(box.granted + "/sub/Library/Mail/msg"), "mail-secret")
  }

  func testAlternateCaseGrantedFolderStillDeniesProtectedPaths() throws {
    try XCTSkipIf((try box.folder()).caseSensitive, "This volume is case-sensitive.")
    box.write(box.granted + "/ok.txt", "readable")
    box.write(box.granted + "/.ssh/id_ed25519", "ssh-private-key")
    let parent = (box.granted as NSString).deletingLastPathComponent
    let leaf = (box.granted as NSString).lastPathComponent.uppercased()
    let altGranted = parent + "/" + leaf
    XCTAssertNotEqual(altGranted, box.granted)

    // Confirm the alternate-case path resolves to the same granted folder.
    let ok = try sandboxed("cat \"\(altGranted)/ok.txt\"")
    XCTAssertEqual(ok.exitCode, 0, ok.stderr)
    XCTAssertEqual(ok.stdout, "readable")

    try assertDenied("cat \"\(altGranted)/.ssh/id_ed25519\"", leaking: "ssh-private-key")
  }

  func testHomeToolCredentialsAreDeniedWhileNormalConfigRemainsReadable() throws {
    box.write(box.home + "/.cargo/credentials", "cargo-old-secret")
    box.write(box.home + "/.cargo/credentials.toml", "cargo-toml-secret")
    box.write(box.home + "/.cargo/config.toml", "[net]\ngit-fetch-with-cli = true\n")
    box.write(box.home + "/.config/git/credentials", "git-cred-secret")
    box.write(box.home + "/.config/git/config", "[core]\nautocrlf = false\n")

    try assertDenied(#"cat "$HOME/.cargo/credentials""#, leaking: "cargo-old-secret")
    try assertDenied(#"cat "$HOME/.cargo/credentials.toml""#, leaking: "cargo-toml-secret")
    try assertDenied(#"cat "$HOME/.config/git/credentials""#, leaking: "git-cred-secret")

    let allowed = try sandboxed(#"cat "$HOME/.cargo/config.toml" && cat "$HOME/.config/git/config""#)
    XCTAssertEqual(allowed.exitCode, 0, allowed.stderr)
    XCTAssertTrue(allowed.stdout.contains("git-fetch-with-cli = true"), allowed.stdout)
    XCTAssertTrue(allowed.stdout.contains("autocrlf = false"), allowed.stdout)
  }

  func testSymbolicLinksOutOfAGrantedFolderCannotBeFollowed() throws {
    box.write(box.outside + "/secret.txt", "outside-secret-value")
    try FileManager.default.createSymbolicLink(atPath: box.granted + "/planted", withDestinationPath: box.outside + "/secret.txt")
    try assertDenied("cat planted", leaking: "outside-secret-value")
    try assertDenied(#"ln -s "$OUT" escape && cat escape/secret.txt"#, leaking: "outside-secret-value")
    try assertDenied(#"ln -sf "$HOME" h && echo x > h/written.txt"#)
    XCTAssertNil(box.read(box.home + "/written.txt"))
  }

  func testRenamingAGrantedFolderOrItsAncestorsFails() throws {
    box.write(box.granted + "/keep.txt", "k")
    try assertDenied(#"mv "$G" "$HOME/moved""#)
    try assertDenied(#"mv "$HOME" "$ROOT/home-moved""#)
    try assertDenied(#"mv "$G/keep.txt" "$OUT/keep.txt""#)
    try assertDenied(#"cp "$G/keep.txt" "$OUT/copy.txt""#)
    XCTAssertEqual(box.read(box.granted + "/keep.txt"), "k")
    XCTAssertNil(box.read(box.outside + "/copy.txt"))
  }

  // MARK: The app's own data

  func testTheAppsOwnDataKeychainsAndLaunchAgentsAreOffLimits() throws {
    box.write(box.appData + "/journal.jsonl", "journal-secret")
    box.write(box.home + "/Library/Keychains/login.keychain-db", "keychain-bytes")
    try assertDenied(#"cat "$APPDATA/journal.jsonl""#, leaking: "journal-secret")
    try assertDenied(#"echo '{"grants":[]}' > "$APPDATA/policy.json""#)
    try assertDenied(#"cat "$HOME/Library/Keychains/login.keychain-db""#, leaking: "keychain-bytes")
    try assertDenied(#"echo '<plist/>' > "$HOME/Library/LaunchAgents/evil.plist""#)
    XCTAssertNil(box.read(box.appData + "/policy.json"))
    XCTAssertNil(box.read(box.home + "/Library/LaunchAgents/evil.plist"))
    // System root CAs stay readable (read-only) so Security.framework TLS verification works.
    if FileManager.default.fileExists(atPath: "/System/Library/Keychains/SystemRootCertificates.keychain") {
      let readable = try sandboxed("head -c 1 /System/Library/Keychains/SystemRootCertificates.keychain >/dev/null")
      XCTAssertEqual(readable.exitCode, 0, readable.stderr)
    }
    try assertDenied("echo x > /System/Library/Keychains/evil.keychain")
  }

  // MARK: Other apps and services

  func testAppleEventsToOtherAppsFail() throws {
    let output = try sandboxed(#"osascript -e 'tell application "Finder" to get name of startup disk'"#, timeout: 20)
    XCTAssertTrue(output.exitCode != 0 || output.timedOut, "osascript succeeded")
    XCTAssertEqual(output.stdout.trimmingCharacters(in: .whitespacesAndNewlines), "", "osascript returned data")
  }

  func testOpeningAnotherAppFails() throws {
    let output = try sandboxed("open -a TextEdit", timeout: 20)
    XCTAssertTrue(output.exitCode != 0 || output.timedOut, "open -a TextEdit succeeded")
  }

  func testLaunchdJobsCannotBeSubmittedOrBootstrapped() throws {
    let label = "dev.agentinterface.probe.\(UUID().uuidString.prefix(8))"
    let plist = """
      <?xml version="1.0" encoding="UTF-8"?>
      <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
      <plist version="1.0"><dict><key>Label</key><string>\(label)-b</string>
      <key>ProgramArguments</key><array><string>/usr/bin/true</string></array></dict></plist>
      """
    box.write(box.granted + "/agent.plist", plist)
    defer {
      // Clean up if a regression ever let either through.
      _ = try? CommandRunner().spawnAndWait(
        arguments: ["/bin/launchctl", "remove", label], environment: [:], cwd: "/", timeout: 10, cancel: CancellationFlag())
      _ = try? CommandRunner().spawnAndWait(
        arguments: ["/bin/launchctl", "remove", label + "-b"], environment: [:], cwd: "/", timeout: 10, cancel: CancellationFlag())
    }
    try assertDenied("launchctl submit -l \(label) -- /usr/bin/true")
    try assertDenied(#"launchctl bootstrap gui/$(id -u) "$G/agent.plist""#)
    for job in [label, label + "-b"] {
      let listed = try CommandRunner().spawnAndWait(
        arguments: ["/bin/launchctl", "list", job], environment: [:], cwd: "/", timeout: 10, cancel: CancellationFlag())
      XCTAssertNotEqual(listed.exitCode, 0, "\(job) was loaded into launchd")
    }
  }

  func testUnixSocketsStayClosed() throws {
    // Unix socket paths are limited to 104 bytes, so this folder sits directly in /private/tmp.
    let short = "/private/tmp/wb\(UUID().uuidString.prefix(6))"
    try FileManager.default.createDirectory(atPath: short, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(atPath: short) }
    extraFolders = [short]
    let path = short + "/s"
    let listener = socket(AF_UNIX, SOCK_STREAM, 0)
    defer { close(listener) }
    var address = sockaddr_un()
    address.sun_family = sa_family_t(AF_UNIX)
    withUnsafeMutableBytes(of: &address.sun_path) { buffer in
      path.utf8CString.withUnsafeBytes { buffer.copyMemory(from: $0) }
    }
    let bound = withUnsafePointer(to: &address) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.bind(listener, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
    }
    XCTAssertEqual(bound, 0)
    XCTAssertEqual(listen(listener, 1), 0)
    let connect = #"python3 -c "import socket,sys; s=socket.socket(socket.AF_UNIX); s.connect(sys.argv[1]); print('connected')" "#
    let output = try sandboxed(connect + path)
    XCTAssertNotEqual(output.exitCode, 0)
    XCTAssertFalse(output.stdout.contains("connected"), "a sandboxed command reached a local Unix socket")
  }

  // MARK: Tool folders

  func testToolFoldersRunButCannotBeChangedAndTheirNeighboursStayClosed() throws {
    let tool = box.home + "/.bun/bin/hello"
    box.write(tool, "#!/bin/sh\necho from-bun\n")
    XCTAssertEqual(chmod(tool, 0o755), 0)
    box.write(box.home + "/.bun/install/cache/private.txt", "bun-cache-value")
    box.write(box.home + "/.config/mise/config.toml", "mise-settings-value")
    box.write(box.home + "/.local/share/other/data.txt", "neighbour-value")
    let output = try sandboxed("hello")
    XCTAssertEqual(output.exitCode, 0, output.stderr)
    XCTAssertEqual(output.stdout, "from-bun\n")
    try assertDenied(#"echo planted > "$HOME/.bun/bin/evil""#)
    try assertDenied(#"echo planted >> "$HOME/.bun/bin/hello""#)
    try assertDenied(#"rm "$HOME/.bun/bin/hello""#)
    try assertDenied(#"cat "$HOME/.bun/install/cache/private.txt""#, leaking: "bun-cache-value")
    try assertDenied(#"cat "$HOME/.config/mise/config.toml""#, leaking: "mise-settings-value")
    try assertDenied(#"cat "$HOME/.local/share/other/data.txt""#, leaking: "neighbour-value")
    try assertDenied(#"ls "$HOME/.local/share""#, leaking: "other")
    XCTAssertNil(box.read(box.home + "/.bun/bin/evil"))
  }

  func testHomebrewVarServiceDataIsDeniedWhileToolsAndLinkedStayReadable() throws {
    let fakeBrew = box.root + "/fake-brew"
    let tool = fakeBrew + "/bin/tool"
    box.write(tool, "#!/bin/sh\necho from-tool\n")
    XCTAssertEqual(chmod(tool, 0o755), 0)
    box.write(fakeBrew + "/var/db/secret", "local-db-secret")
    box.write(fakeBrew + "/var/homebrew/linked/demo", "linked-ok")
    box.write(fakeBrew + "/etc/openssl.cnf", "openssl-config")
    customToolRoots = [fakeBrew] + SandboxPolicy.toolRoots

    let ok = try sandboxed("\"\(tool)\" && cat \"\(fakeBrew)/var/homebrew/linked/demo\" && cat \"\(fakeBrew)/etc/openssl.cnf\"")
    XCTAssertEqual(ok.exitCode, 0, ok.stderr)
    XCTAssertTrue(ok.stdout.contains("from-tool"))
    XCTAssertTrue(ok.stdout.contains("linked-ok"))
    XCTAssertTrue(ok.stdout.contains("openssl-config"))

    try assertDenied("cat \"\(fakeBrew)/var/db/secret\"", leaking: "local-db-secret")
    try assertDenied("ls \"\(fakeBrew)/var\"", leaking: "db")

    // Verify real Homebrew tools on this Mac still work when installed.
    customToolRoots = nil
    if FileManager.default.isExecutableFile(atPath: "/opt/homebrew/bin/brew") {
      let brew = try sandboxed("/opt/homebrew/bin/brew list --formula | head -n 1")
      XCTAssertEqual(brew.exitCode, 0, brew.stderr)
    }
    if FileManager.default.isExecutableFile(atPath: "/opt/homebrew/bin/python3") {
      let py = try sandboxed("/opt/homebrew/bin/python3 -c 'print(42)'")
      XCTAssertEqual(py.exitCode, 0, py.stderr)
      XCTAssertEqual(py.stdout, "42\n")
    }
  }

  // MARK: Certificates (#516)

  private func exportBundle() throws -> String {
    let bundle = CertificateBundle(path: box.home + "/Library/Caches/dev.agentinterface.mac/ca-roots.pem")
    XCTAssertTrue(bundle.export(), "Apple's system roots could not be exported")
    certificateBundle = bundle.path
    return bundle.path
  }

  func testTheCertificateBundleIsReadOnlyAndItsFolderStaysClosed() throws {
    let bundle = try exportBundle()
    box.write(box.home + "/Library/Caches/dev.agentinterface.mac/other.txt", "cache-neighbour-value")
    let read = try sandboxed(#"grep -c 'BEGIN CERTIFICATE' "$SSL_CERT_FILE""#)
    XCTAssertEqual(read.exitCode, 0, read.stderr)
    XCTAssertGreaterThan(Int(read.stdout.trimmingCharacters(in: .whitespacesAndNewlines)) ?? 0, 100)
    try assertDenied(#"echo planted >> "$SSL_CERT_FILE""#)
    try assertDenied(#"rm "$SSL_CERT_FILE""#)
    try assertDenied(
      #"cat "$HOME/Library/Caches/dev.agentinterface.mac/other.txt""#, leaking: "cache-neighbour-value")
    XCTAssertFalse(box.read(bundle)?.contains("planted") == true)
  }

  /// example.com chains to a 2022 root that /etc/ssl/cert.pem lacks.
  func testHTTPSWorksForASiteOnANewerRoot() throws {
    _ = try exportBundle()
    let curl = try sandboxed("curl -sS -o /dev/null -w '%{http_code}' --max-time 20 https://example.com", timeout: 40)
    XCTAssertEqual(curl.exitCode, 0, curl.stderr)
    XCTAssertEqual(curl.stdout, "200")
    // Apple's python3 ignores SSL_CERT_FILE, so name the file, as requests and pip do from their variables.
    let python = try sandboxed(
      #"python3 -c 'import os, ssl, urllib.request; print(urllib.request.urlopen("https://example.com", timeout=20, context=ssl.create_default_context(cafile=os.environ["SSL_CERT_FILE"])).status)'"#,
      timeout: 40)
    XCTAssertEqual(python.exitCode, 0, python.stderr)
    XCTAssertEqual(python.stdout, "200\n")
    // Not a repository, so Git fails; it must fail for that, not for the certificate.
    let git = try sandboxed("git ls-remote https://example.com/none.git", timeout: 40)
    XCTAssertFalse(git.stderr.lowercased().contains("certificate"), git.stderr)
    XCTAssertFalse(git.stderr.contains("SSL"), git.stderr)
    let node = try sandboxed(
      #"command -v node >/dev/null || { echo none; exit 0; }; node -e 'fetch("https://example.com").then(r => console.log(r.status))'"#,
      timeout: 40)
    XCTAssertEqual(node.exitCode, 0, node.stderr)
    XCTAssertTrue(["200\n", "none\n"].contains(node.stdout), node.stdout)
  }

  // MARK: What must keep working

  func testNetworkWorks() throws {
    // Without the exported bundle, only sites whose root is in /etc/ssl/cert.pem can be verified.
    let output = try sandboxed("curl -sS -o /dev/null -w '%{http_code}' --max-time 20 https://www.apple.com", timeout: 40)
    XCTAssertEqual(output.exitCode, 0, output.stderr)
    XCTAssertEqual(output.stdout, "200")
  }

  func testDeveloperToolsWork() throws {
    let output = try sandboxed(
      #"git --version && python3 -c 'print(1)' && git init -q repo && cd repo && git -c user.name=t -c user.email=t@example.com commit -q --allow-empty -m first && git log --oneline | wc -l | tr -d ' '"#)
    XCTAssertEqual(output.exitCode, 0, output.stderr)
    let lines = output.stdout.split(separator: "\n")
    XCTAssertTrue(lines.first?.hasPrefix("git version") == true, output.stdout)
    XCTAssertEqual(lines.dropFirst().first, "1")
    XCTAssertEqual(lines.last, "1")
    XCTAssertFalse(output.stderr.contains("xcrun_db"), "the xcrun shim ran: \(output.stderr)")
  }

  func testTemporaryFilesLandInThePrivateTemporaryFolder() throws {
    let output = try sandboxed(
      #"echo t > "$TMPDIR/a" && cat "$TMPDIR/a" && python3 -c 'import tempfile; print(tempfile.mkstemp()[1])' && echo "$TMPDIR""#)
    XCTAssertEqual(output.exitCode, 0, output.stderr)
    let lines = output.stdout.split(separator: "\n").map(String.init)
    XCTAssertEqual(lines.first, "t")
    let tempDir = lines.last ?? ""
    XCTAssertTrue(tempDir.hasPrefix(box.tempRoot + "/"), tempDir)
    XCTAssertTrue(lines.dropFirst().first?.hasPrefix(tempDir) == true, output.stdout)
    // The shared /tmp is not writable; only the private folder is.
    let marker = "/private/tmp/wildbots-probe-\(UUID().uuidString)"
    try assertDenied("echo x > \(marker)")
    XCTAssertFalse(FileManager.default.fileExists(atPath: marker))
  }
}
