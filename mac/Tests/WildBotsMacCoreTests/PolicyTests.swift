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
    XCTAssertEqual(ProtectedPaths.match(["a", ".Codex", "auth.json"]), [".codex", "auth.json"])
    XCTAssertEqual(ProtectedPaths.match(["a", ".CLAUDE", ".credentials.json"]), [".claude", ".credentials.json"])
    XCTAssertEqual(ProtectedPaths.match(["a", ".config", "OP", "config"]), [".config", "op"])
    XCTAssertEqual(ProtectedPaths.match(["a", ".config", "rclone", "rclone.conf"]), [".config", "rclone"])
    XCTAssertEqual(ProtectedPaths.match(["a", ".config", "sops", "age", "keys.txt"]), [".config", "sops"])
    XCTAssertEqual(
      ProtectedPaths.match(["a", ".config", "Containers", "auth.json"]), [".config", "containers", "auth.json"])
    XCTAssertEqual(ProtectedPaths.match(["a", ".PGPASS"]), [".pgpass"])
    XCTAssertEqual(ProtectedPaths.match(["a", ".my.cnf"]), [".my.cnf"])
    XCTAssertEqual(ProtectedPaths.match(["a", ".pypirc"]), [".pypirc"])
    XCTAssertEqual(ProtectedPaths.match(["a", ".vault-token"]), [".vault-token"])
    XCTAssertEqual(
      ProtectedPaths.match(["a", ".terraform.d", "credentials.tfrc.json"]), [".terraform.d", "credentials.tfrc.json"])
    XCTAssertNil(ProtectedPaths.match(["a", ".sshd", "x"]))
    XCTAssertNil(ProtectedPaths.match(["a", ".config", "ghost"]))
    XCTAssertNil(ProtectedPaths.match(["a", ".config", "other"]))
    XCTAssertNil(ProtectedPaths.match(["a", ".claude", "settings.json"]))
    XCTAssertNil(ProtectedPaths.match(["a", ".codex", "config.toml"]))
    XCTAssertNil(ProtectedPaths.match(["a", ".npmrc"]))
    XCTAssertNil(ProtectedPaths.match(["a", ".gcloudignore"]))
    XCTAssertNil(ProtectedPaths.match(["a", ".cargo", "config.toml"]))
    XCTAssertNil(ProtectedPaths.match(["a", ".config", "git", "config"]))
    XCTAssertNil(ProtectedPaths.match(["a", ".config", "git", "credentials.example"]))
  }

  /// Every character outside ASCII that case-insensitive APFS treats as one or more ASCII letters.
  func testProtectedMatchFoldsNamesTheWayTheFileSystemDoes() {
    for name in [".\u{17F}sh", ".\u{DF}h", ".\u{1E9E}H", ".\u{17F}\u{17F}H"] {
      XCTAssertEqual(ProtectedPaths.match(["a", name, "id"]), [".ssh"], name)
    }
    XCTAssertEqual(ProtectedPaths.match(["a", ".\u{212A}ube", "config"]), [".kube"])
    XCTAssertEqual(ProtectedPaths.match(["a", ".con\u{FB01}g", "gh", "hosts.yml"]), [".config", "gh"])
    XCTAssertEqual(ProtectedPaths.match(["a", ".pgpa\u{DF}"]), [".pgpass"])
    let ligatures = [("\u{FB00}", "ff"), ("\u{FB01}", "fi"), ("\u{FB02}", "fl"), ("\u{FB03}", "ffi"),
      ("\u{FB04}", "ffl"), ("\u{FB05}", "st"), ("\u{FB06}", "st")]
    for (ligature, letters) in ligatures { XCTAssertEqual(ProtectedPaths.folded(ligature), letters) }
    // Mac OS Extended volumes skip these characters when they compare names.
    for ignored in ["\u{200C}", "\u{200D}", "\u{200F}", "\u{202E}", "\u{206A}", "\u{FEFF}"] {
      XCTAssertEqual(ProtectedPaths.match(["a", ".s\(ignored)sh"]), [".ssh"])
    }
    XCTAssertNil(ProtectedPaths.match(["a", ".s\u{301}sh"]), "an accented letter is another name")
  }

  /// A mark after a slash joins it in one Swift `Character`, but the file system still sees a slash.
  func testPathComponentsSplitAtEverySlash() {
    XCTAssertEqual(pathComponents("/a//b/"), ["a", "b"])
    for mark in ["\u{301}", "\u{200D}", "\u{FE0F}"] {
      XCTAssertEqual(pathComponents("/a/\(mark)b/c").map { Array($0.utf8) }, ["a", "\(mark)b", "c"].map { Array($0.utf8) })
    }
    XCTAssertEqual(ProtectedPaths.match(pathComponents("/a/.ssh/\u{301}x")), [".ssh"])
  }

  func testPolicyDocumentToleratesMissingKeysAndKeepsGrants() throws {
    let box = try Sandbox()
    let url = URL(fileURLWithPath: box.appData + "/policy.json")
    try Data(#"{"grants":[{"assistantId":"patch","assistantName":"Patch","abilities":["run"],"unattended":true}]}"#.utf8).write(to: url)
    guard case .loaded(let loaded) = PolicyDocument.load(from: url) else {
      return XCTFail("expected loaded policy")
    }
    XCTAssertEqual(loaded.grants.first?.abilities, [.run])
    XCTAssertEqual(loaded.folders, [])
    XCTAssertFalse(loaded.paused)
    try Data("garbage".utf8).write(to: url)
    guard case .unreadable = PolicyDocument.load(from: url) else {
      return XCTFail("expected unreadable policy")
    }
  }
}

final class PolicyTests: XCTestCase {
  /// Assistant IDs come from names, so another household can have an assistant with the same one.
  func testGrantsStayWithTheHouseholdTheyWereGivenTo() throws {
    let first = URL(string: "https://one.example.test")!, second = URL(string: "https://two.example.test")!
    var policy = PolicyDocument()
    policy.folders = [FolderGrant(name: "dev", path: "/Users/nic/dev")]
    policy.linked(to: first)
    policy.grants = [Grant(assistantId: "patch", assistantName: "Patch", abilities: [.run], unattended: true)]
    let saved = try JSONDecoder().decode(PolicyDocument.self, from: JSONEncoder().encode(policy))

    policy = saved
    policy.linked(to: first)
    XCTAssertEqual(policy.grants.count, 1, "linking to the same household again keeps them")
    policy.linked(to: second)
    XCTAssertEqual(policy.grants, [])
    XCTAssertEqual(policy.folders.count, 1)
    policy.linked(to: first)
    XCTAssertEqual(policy.grants, [], "they do not come back")
    XCTAssertTrue(PolicyStore.isRestrictiveOnly(from: saved, to: policy), "applies even when it cannot be saved")
  }

  func testGrantsFromASettingsFileThatNamesNoHousehold() throws {
    let old = try JSONDecoder().decode(
      PolicyDocument.self,
      from: Data(#"{"grants":[{"assistantId":"patch","assistantName":"Patch","abilities":["run"],"unattended":true}]}"#.utf8))
    let server = URL(string: "https://one.example.test")!, other = URL(string: "https://two.example.test")!

    var linkedAnew = old
    linkedAnew.linked(to: server)
    XCTAssertEqual(linkedAnew.grants, [], "nothing says which household they were given for")

    var stillLinked = old
    stillLinked.recordHousehold(server)
    XCTAssertEqual(stillLinked.grants.count, 1, "this Mac's own link says it")
    XCTAssertEqual(stillLinked.household, "https://one.example.test")
    stillLinked.recordHousehold(other)
    XCTAssertEqual(stillLinked.household, "https://one.example.test", "a recorded household stays")
    stillLinked.linked(to: other)
    XCTAssertEqual(stillLinked.grants, [])
  }

  func testOneHouseholdAddressInAnotherSpellingKeepsItsGrants() throws {
    // As an earlier version recorded it, before addresses had one spelling.
    var policy = try JSONDecoder().decode(
      PolicyDocument.self,
      from: Data(#"{"household":"https://One.Example.test:443","grants":[{"assistantId":"patch","abilities":["run"]}]}"#.utf8))
    policy.linked(to: URL(string: "https://one.example.test")!)
    XCTAssertEqual(policy.grants.count, 1)
    policy.linked(to: URL(string: "https://one.example.test:8443")!)
    XCTAssertEqual(policy.grants, [], "another port is another server")
  }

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

    let reloaded = PolicyDocument.load(from: url).document
    XCTAssertTrue(reloaded.paused)
    XCTAssertTrue(reloaded.folders.isEmpty)
    XCTAssertEqual(reloaded.grants.count, 1)
    XCTAssertEqual(reloaded.grant(for: "patch")?.abilities, [.filesRead])
    XCTAssertEqual(reloaded.grant(for: "patch")?.unattended, false)
  }

  func testMissingPolicyReportsNoProblem() throws {
    let box = try Sandbox()
    let url = URL(fileURLWithPath: box.appData + "/missing-policy.json")
    XCTAssertEqual(PolicyDocument.load(from: url), .missing)
    let store = PolicyStore(url: url)
    XCTAssertEqual(store.policy, PolicyDocument())
    XCTAssertNil(store.loadError)
    XCTAssertNil(store.damagedBackupURL)
  }

  func testUnreadablePolicyIsMovedAsideAndSurvivesLaterSave() throws {
    let box = try Sandbox()
    let url = URL(fileURLWithPath: box.appData + "/policy.json")
    try Data("garbage".utf8).write(to: url)

    let stamp = Date(timeIntervalSince1970: 1_700_000_000)
    let store = PolicyStore(url: url, now: { stamp })
    XCTAssertEqual(store.policy, PolicyDocument())
    let backup = try XCTUnwrap(store.damagedBackupURL)
    XCTAssertEqual(backup.lastPathComponent, "policy.damaged-1700000000.json")
    XCTAssertEqual(try String(contentsOf: backup, encoding: .utf8), "garbage")
    let loadError = try XCTUnwrap(store.loadError)
    XCTAssertTrue(loadError.contains("could not be read"))
    XCTAssertTrue(loadError.contains("nothing is allowed"))
    XCTAssertTrue(loadError.contains(backup.path))

    let save = store.apply { $0.knownAssistants = [KnownAssistant(id: "patch", name: "Patch")] }
    XCTAssertNil(save.saveError)
    XCTAssertEqual(try String(contentsOf: backup, encoding: .utf8), "garbage")
    XCTAssertEqual(PolicyDocument.load(from: url).document.knownAssistants, [KnownAssistant(id: "patch", name: "Patch")])
  }

  func testUnreadablePolicyIsNotOverwrittenWhenMoveAsideFails() throws {
    let box = try Sandbox()
    let dir = URL(fileURLWithPath: box.root + "/locked-corrupt")
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { chmod(dir.path, 0o700) }
    let url = dir.appendingPathComponent("policy.json")
    try Data("corrupt-bytes".utf8).write(to: url)
    XCTAssertEqual(chmod(dir.path, 0o500), 0)

    let store = PolicyStore(url: url)
    XCTAssertEqual(store.policy, PolicyDocument())
    XCTAssertNil(store.damagedBackupURL)
    let loadError = try XCTUnwrap(store.loadError)
    XCTAssertTrue(loadError.contains(url.path))

    let save = store.apply { $0.knownAssistants = [KnownAssistant(id: "patch", name: "Patch")] }
    XCTAssertNotNil(save.saveError)
    XCTAssertEqual(try String(contentsOf: url, encoding: .utf8), "corrupt-bytes")
  }

  func testUnknownAbilitiesAndMalformedEntriesAreDroppedWithoutLosingValidEntries() throws {
    let box = try Sandbox()
    let url = URL(fileURLWithPath: box.appData + "/policy.json")
    let json = """
      {
        "folders": [
          {"name": "dev", "path": "\(box.granted)"},
          {"broken": true}
        ],
        "grants": [
          {"assistantId": "patch", "assistantName": "Patch", "abilities": ["run", "teleport"], "unattended": true},
          {"assistantName": "MissingId"},
          {"assistantId": "sage", "assistantName": "Sage", "abilities": ["files_read"], "unattended": false}
        ],
        "paused": true
      }
      """
    try Data(json.utf8).write(to: url)
    guard case .loaded(let loaded) = PolicyDocument.load(from: url) else {
      return XCTFail("expected loaded policy")
    }
    XCTAssertEqual(loaded.folders, [FolderGrant(name: "dev", path: box.granted)])
    XCTAssertEqual(loaded.grants.count, 2)
    XCTAssertEqual(loaded.grant(for: "patch")?.abilities, [.run])
    XCTAssertEqual(loaded.grant(for: "patch")?.unattended, true)
    XCTAssertEqual(loaded.grant(for: "sage")?.abilities, [.filesRead])
    XCTAssertTrue(loaded.paused)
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
