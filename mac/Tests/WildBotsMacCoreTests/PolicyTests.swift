import XCTest

@testable import WildBotsMacCore

final class FolderValidatorTests: XCTestCase {
  let home = "/Users/nic"

  func testRefusesHomeSystemAndCredentialLocationsWithTheReason() {
    let cases: [(String, FolderValidator.Refusal)] = [
      ("/", .containsHome),
      ("/Users", .containsHome),
      ("/Users/nic", .homeFolder),
      ("/Users/nic/Library", .library),
      ("/Users/nic/library/Mobile Documents", .library),
      ("/Applications", .systemLocation("/Applications")),
      ("/Applications/Utilities", .systemLocation("/Applications")),
      ("/System/Volumes/Data", .systemLocation("/System")),
      ("/Library/Fonts", .systemLocation("/Library")),
      ("/Library/LaunchDaemons", .protected("Library/LaunchDaemons")),
      ("/usr/local/bin", .systemLocation("/usr")),
      ("/private/etc", .systemLocation("/private")),
      ("/opt/homebrew", .systemLocation("/opt")),
      ("/Volumes/DevSSD", .volumeRoot),
      ("/Users/nic/.ssh", .protected(".ssh")),
      ("/Users/nic/dev/.config/gh", .protected(".config/gh")),
      ("/Volumes/Backup/Users/nic/Library/Keychains", .protected("Keychains")),
      ("/Users/nic/dev/\"x\"", .unsupportedCharacters),
      ("/Users/nic/dev/a\nb", .unsupportedCharacters),
    ]
    for (path, refusal) in cases {
      XCTAssertEqual(FolderValidator.check(path, home: home), .failure(refusal), path)
    }
  }

  func testAcceptsOrdinaryFolders() {
    for path in ["/Users/nic/dev", "/Users/nic/Documents/Taxes", "/Volumes/DevSSD/dev", "/Users/Shared/Projects"] {
      XCTAssertEqual(FolderValidator.check(path, home: home), .success(path))
    }
  }

  func testEnforcesServerPathAndNameLengthCaps() {
    let maxName = String(repeating: "f", count: StateLimits.maxFolderNameLength)
    let okNamePath = home + "/dev/" + maxName
    XCTAssertEqual(FolderValidator.check(okNamePath, home: home), .success(okNamePath))
    let tooLongNamePath = home + "/dev/" + String(repeating: "f", count: StateLimits.maxFolderNameLength + 1)
    XCTAssertEqual(FolderValidator.check(tooLongNamePath, home: home), .failure(.nameTooLong))

    // Split into <=100-char segments so only the full path length cap is exercised.
    var parts = [home, "dev"]
    var remaining = StateLimits.maxFolderPathLength - (home + "/dev").utf16.count
    while remaining > 0 {
      let chunk = min(100, remaining - 1)
      parts.append(String(repeating: "p", count: chunk))
      remaining -= chunk + 1
    }
    let exactPath = parts.joined(separator: "/")
    XCTAssertEqual(exactPath.utf16.count, StateLimits.maxFolderPathLength)
    XCTAssertEqual(FolderValidator.check(exactPath, home: home), .success(exactPath))
    let tooLongPath = exactPath + "q"
    XCTAssertEqual(tooLongPath.utf16.count, StateLimits.maxFolderPathLength + 1)
    XCTAssertEqual(FolderValidator.check(tooLongPath, home: home), .failure(.pathTooLong))
  }

  func testValidateResolvesSymbolicLinksBeforeChecking() throws {
    let box = try Sandbox()
    let link = box.home + "/looks-harmless"
    try FileManager.default.createSymbolicLink(atPath: link, withDestinationPath: box.home + "/Library")
    XCTAssertEqual(FolderValidator.validate(link, home: box.home), .failure(.library))
    XCTAssertEqual(FolderValidator.validate(box.granted, home: box.home), .success(box.granted))
    box.write(box.home + "/file.txt", "x")
    XCTAssertEqual(FolderValidator.validate(box.home + "/file.txt", home: box.home), .failure(.notADirectory(box.home + "/file.txt")))
    XCTAssertEqual(FolderValidator.validate(box.home + "/missing", home: box.home), .failure(.notADirectory(box.home + "/missing")))
  }

  func testProtectedMatchIgnoresCaseAndNeedsWholeComponents() {
    XCTAssertEqual(ProtectedPaths.match(["Users", "nic", "dev", ".SSH", "id"]), [".ssh"])
    XCTAssertEqual(ProtectedPaths.match(["a", ".Config", "GH", "hosts.yml"]), [".config", "gh"])
    XCTAssertEqual(ProtectedPaths.match(["a", ".GCloud", "credentials.db"]), [".gcloud"])
    XCTAssertEqual(ProtectedPaths.match(["a", ".Cargo", "Credentials"]), [".cargo", "credentials"])
    XCTAssertEqual(ProtectedPaths.match(["a", ".cargo", "CREDENTIALS.TOML"]), [".cargo", "credentials.toml"])
    XCTAssertEqual(ProtectedPaths.match(["a", ".config", "GIT", "credentials"]), [".config", "git", "credentials"])
    XCTAssertNil(ProtectedPaths.match(["a", ".sshd", "x"]))
    XCTAssertNil(ProtectedPaths.match(["a", ".config", "ghost"]))
    XCTAssertNil(ProtectedPaths.match(["a", ".gcloudignore"]))
    XCTAssertNil(ProtectedPaths.match(["a", ".cargo", "config.toml"]))
    XCTAssertNil(ProtectedPaths.match(["a", ".config", "git", "config"]))
    XCTAssertNil(ProtectedPaths.match(["a", ".config", "git", "credentials.example"]))
  }

  func testPolicyDocumentToleratesMissingKeysAndKeepsGrants() throws {
    let box = try Sandbox()
    let url = URL(fileURLWithPath: box.appData + "/policy.json")
    try Data(#"{"grants":[{"assistantId":"patch","assistantName":"Patch","abilities":["run"],"unattended":true}]}"#.utf8).write(to: url)
    let loaded = PolicyDocument.load(from: url)
    XCTAssertEqual(loaded.grants.first?.abilities, [.run])
    XCTAssertEqual(loaded.folders, [])
    XCTAssertFalse(loaded.paused)
    try Data("garbage".utf8).write(to: url)
    // A corrupt file allows nothing rather than guessing.
    XCTAssertEqual(PolicyDocument.load(from: url), PolicyDocument())
  }
}

final class PolicyTests: XCTestCase {
  func testRestrictiveChangesApplyInMemoryWhenUnwritableAndRetryLater() throws {
    let box = try Sandbox()
    let dir = URL(fileURLWithPath: box.root + "/locked-policy")
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { chmod(dir.path, 0o700) }

    let url = dir.appendingPathComponent("policy.json")
    var initial = PolicyDocument()
    initial.folders = [FolderGrant(name: "dev", path: box.granted)]
    initial.grants = [
      Grant(assistantId: "patch", assistantName: "Patch", abilities: [.filesRead, .run], unattended: true),
      Grant(assistantId: "sage", assistantName: "Sage", abilities: [.filesRead], unattended: false),
    ]
    try initial.save(to: url)

    let store = PolicyStore(url: url)
    XCTAssertEqual(chmod(dir.path, 0o500), 0)

    let paused = store.apply { $0.paused = true }
    XCTAssertTrue(paused.policy.paused)
    XCTAssertEqual(paused.saveError, PolicyStore.unsavedRestrictionMessage)
    XCTAssertTrue(store.dirty)

    let removedAbility = store.apply { $0.grants[0].abilities.remove(.run) }
    XCTAssertEqual(removedAbility.policy.grant(for: "patch")?.abilities, [.filesRead])
    XCTAssertEqual(removedAbility.saveError, PolicyStore.unsavedRestrictionMessage)

    let disabledUnattended = store.apply { $0.grants[0].unattended = false }
    XCTAssertEqual(disabledUnattended.policy.grant(for: "patch")?.unattended, false)
    XCTAssertEqual(disabledUnattended.saveError, PolicyStore.unsavedRestrictionMessage)

    let removedGrant = store.apply { $0.grants.removeAll { $0.assistantId == "sage" } }
    XCTAssertNil(removedGrant.policy.grant(for: "sage"))
    XCTAssertEqual(removedGrant.saveError, PolicyStore.unsavedRestrictionMessage)

    let removedFolder = store.apply { $0.folders.removeAll() }
    XCTAssertTrue(removedFolder.policy.folders.isEmpty)
    XCTAssertEqual(removedFolder.saveError, PolicyStore.unsavedRestrictionMessage)

    XCTAssertNotNil(store.retrySave())
    XCTAssertTrue(store.dirty)

    XCTAssertEqual(chmod(dir.path, 0o700), 0)
    XCTAssertNil(store.retrySave())
    XCTAssertFalse(store.dirty)

    let reloaded = PolicyDocument.load(from: url)
    XCTAssertTrue(reloaded.paused)
    XCTAssertTrue(reloaded.folders.isEmpty)
    XCTAssertEqual(reloaded.grants.count, 1)
    XCTAssertEqual(reloaded.grant(for: "patch")?.abilities, [.filesRead])
    XCTAssertEqual(reloaded.grant(for: "patch")?.unattended, false)
  }

  func testAddingOrMixedChangesAreRefusedWhenUnwritable() throws {
    let box = try Sandbox()
    let dir = URL(fileURLWithPath: box.root + "/locked-add")
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { chmod(dir.path, 0o700) }

    let url = dir.appendingPathComponent("policy.json")
    var initial = PolicyDocument()
    initial.paused = true
    initial.grants = [Grant(assistantId: "patch", assistantName: "Patch", abilities: [.filesRead], unattended: false)]
    try initial.save(to: url)

    let store = PolicyStore(url: url)
    XCTAssertEqual(chmod(dir.path, 0o500), 0)

    let addFolder = store.apply { $0.folders.append(FolderGrant(name: "dev", path: box.granted)) }
    XCTAssertEqual(addFolder.policy, initial)
    XCTAssertNotNil(addFolder.saveError)
    XCTAssertFalse(store.dirty)

    let unpause = store.apply { $0.paused = false }
    XCTAssertEqual(unpause.policy, initial)
    XCTAssertNotNil(unpause.saveError)

    let addAbility = store.apply { $0.grants[0].abilities.insert(.run) }
    XCTAssertEqual(addAbility.policy, initial)
    XCTAssertNotNil(addAbility.saveError)

    let mixed = store.apply {
      $0.grants[0].abilities.remove(.filesRead)
      $0.folders.append(FolderGrant(name: "dev", path: box.granted))
    }
    XCTAssertEqual(mixed.policy, initial)
    XCTAssertNotNil(mixed.saveError)
    XCTAssertFalse(store.dirty)
  }
}
