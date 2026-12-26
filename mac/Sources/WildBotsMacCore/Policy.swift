import Darwin
import Foundation

public enum Ability: String, Sendable, Codable, CaseIterable, Hashable {
  case filesRead = "files_read"
  case filesWrite = "files_write"
  case run
  case screenshot
}

/// What one assistant may do on this Mac. Only the person changes this, in the app.
public struct Grant: Equatable, Sendable, Codable, Identifiable {
  public var assistantId: String
  /// The name the person or the server's assistant list gave it, for display only.
  public var assistantName: String
  public var abilities: Set<Ability>
  public var unattended: Bool
  public var id: String { assistantId }
  public init(assistantId: String, assistantName: String, abilities: Set<Ability> = [], unattended: Bool = false) {
    self.assistantId = assistantId
    self.assistantName = assistantName
    self.abilities = abilities
    self.unattended = unattended
  }
  enum CodingKeys: String, CodingKey { case assistantId, assistantName, abilities, unattended }
  public init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    assistantId = try container.decode(String.self, forKey: .assistantId)
    assistantName = try container.decodeIfPresent(String.self, forKey: .assistantName) ?? assistantId
    let rawAbilities = try container.decodeIfPresent([LossyElement<String>].self, forKey: .abilities) ?? []
    abilities = Set(rawAbilities.compactMap { $0.value.flatMap(Ability.init(rawValue:)) })
    unattended = try container.decodeIfPresent(Bool.self, forKey: .unattended) ?? false
  }
}

private struct LossyElement<T: Decodable>: Decodable {
  let value: T?
  init(from decoder: Decoder) throws {
    value = try? T(from: decoder)
  }
}

public enum PolicyLoadResult: Equatable, Sendable {
  case missing
  case loaded(PolicyDocument)
  case unreadable(reason: String)

  public var document: PolicyDocument {
    if case .loaded(let document) = self { return document }
    return PolicyDocument()
  }
}

/// A folder the person chose. `path` is its canonical (symlink-free) path at the time it was added.
public struct FolderGrant: Equatable, Sendable, Codable, Identifiable {
  public var name: String
  public var path: String
  public var id: String { path }
  public init(name: String, path: String) {
    self.name = name
    self.path = path
  }
}

/// The person's policy as saved in Application Support. The command sandbox cannot read or write it.
public struct PolicyDocument: Equatable, Sendable, Codable {
  public var folders: [FolderGrant] = []
  public var grants: [Grant] = []
  /// Personal assistants the server listed while linking, offered when adding a grant.
  public var knownAssistants: [KnownAssistant] = []
  public var paused = false
  /// The household address the grants were given for.
  public private(set) var household: String?
  public init() {}
  enum CodingKeys: String, CodingKey { case folders, grants, knownAssistants, paused, household }
  public init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    folders = (try container.decodeIfPresent([LossyElement<FolderGrant>].self, forKey: .folders) ?? []).compactMap(\.value)
    grants = (try container.decodeIfPresent([LossyElement<Grant>].self, forKey: .grants) ?? []).compactMap(\.value)
    knownAssistants =
      (try container.decodeIfPresent([LossyElement<KnownAssistant>].self, forKey: .knownAssistants) ?? []).compactMap(\.value)
    paused = try container.decodeIfPresent(Bool.self, forKey: .paused) ?? false
    household = try container.decodeIfPresent(String.self, forKey: .household)
  }

  /// A new link. Keeps only grants known to be for this household: an assistant's ID comes from its
  /// name, so a different one in another household can have the same ID.
  public mutating func linked(to server: URL) {
    let address = Self.address(server.absoluteString)
    if household.map(Self.address) != address { grants = [] }
    household = address
  }

  /// Names the household of a Mac that was linked before its policy recorded one.
  public mutating func recordHousehold(_ server: URL) {
    if household == nil { household = Self.address(server.absoluteString) }
  }

  private static func address(_ text: String) -> String { ServerAddress.normalize(text)?.absoluteString ?? text }

  public func grant(for assistantId: String) -> Grant? { grants.first { $0.assistantId == assistantId } }

  public static func load(from url: URL) -> PolicyLoadResult {
    let fd = open(url.path, O_RDONLY | O_CLOEXEC)
    if fd < 0 {
      let code = errno
      if code == ENOENT { return .missing }
      return .unreadable(reason: String(cString: strerror(code)))
    }
    defer { close(fd) }
    var data = Data()
    var buffer = [UInt8](repeating: 0, count: 1 << 16)
    while true {
      let count = buffer.withUnsafeMutableBytes { read(fd, $0.baseAddress, $0.count) }
      if count < 0 {
        if errno == EINTR { continue }
        return .unreadable(reason: String(cString: strerror(errno)))
      }
      if count == 0 { break }
      data.append(contentsOf: buffer[0..<count])
    }
    do {
      return .loaded(try JSONDecoder().decode(PolicyDocument.self, from: data))
    } catch {
      return .unreadable(reason: error.localizedDescription)
    }
  }
  public func save(to url: URL) throws {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
    try encoder.encode(self).write(to: url, options: [.atomic])
    chmod(url.path, 0o600)
  }
}

/// Manages the live policy on disk so restrictive changes take effect even when saving fails.
public final class PolicyStore {
  public static let unsavedRestrictionMessage =
    "This applies now, but it could not be saved and will be lost when the app restarts."

  public let url: URL
  public private(set) var policy: PolicyDocument
  public private(set) var dirty = false
  public private(set) var loadError: String?
  public private(set) var damagedBackupURL: URL?
  private var damagedFileUnmoved = false
  private let now: () -> Date

  public init(url: URL, initial: PolicyDocument? = nil, now: @escaping () -> Date = Date.init) {
    self.url = url
    self.now = now
    if let initial {
      self.policy = initial
      return
    }
    switch PolicyDocument.load(from: url) {
    case .missing:
      self.policy = PolicyDocument()
    case .loaded(let document):
      self.policy = document
    case .unreadable(let reason):
      self.policy = PolicyDocument()
      if let backup = Self.moveAside(url, now: now()) {
        self.damagedBackupURL = backup
        self.loadError =
          "Sharing settings could not be read (\(reason)), so nothing is allowed. The old file was kept at \(backup.path)."
      } else {
        self.damagedFileUnmoved = true
        self.loadError =
          "Sharing settings could not be read (\(reason)), so nothing is allowed. The old file at \(url.path) could not be moved aside."
      }
    }
  }

  @discardableResult
  public func apply(_ change: (inout PolicyDocument) -> Void) -> (policy: PolicyDocument, saveError: String?) {
    var next = policy
    change(&next)
    guard next != policy else { return (policy, nil) }
    let restrictiveOnly = Self.isRestrictiveOnly(from: policy, to: next)
    do {
      try persist(next)
      policy = next
      dirty = false
      return (policy, nil)
    } catch {
      if restrictiveOnly {
        policy = next
        dirty = true
        return (policy, Self.unsavedRestrictionMessage)
      }
      return (policy, "Your change could not be saved: \(error.localizedDescription)")
    }
  }

  @discardableResult
  public func retrySave() -> String? {
    guard dirty else { return nil }
    do {
      try persist(policy)
      dirty = false
      return nil
    } catch {
      return Self.unsavedRestrictionMessage
    }
  }

  private func persist(_ next: PolicyDocument) throws {
    if damagedFileUnmoved {
      guard let backup = Self.moveAside(url, now: now()) else {
        throw ActionError(.failed, "The damaged policy file at \(url.path) could not be moved aside.")
      }
      damagedBackupURL = backup
      damagedFileUnmoved = false
    }
    try next.save(to: url)
  }

  private static func moveAside(_ url: URL, now: Date) -> URL? {
    let dir = url.deletingLastPathComponent()
    let stamp = Int(now.timeIntervalSince1970)
    var candidate = dir.appendingPathComponent("policy.damaged-\(stamp).json")
    if FileManager.default.fileExists(atPath: candidate.path) {
      candidate = dir.appendingPathComponent("policy.damaged-\(stamp)-\(UUID().uuidString.prefix(8)).json")
    }
    do {
      try FileManager.default.moveItem(at: url, to: candidate)
      return candidate
    } catch {
      return nil
    }
  }

  static func isRestrictiveOnly(from old: PolicyDocument, to next: PolicyDocument) -> Bool {
    guard next != old else { return false }
    if old.paused && !next.paused { return false }
    var folderIndex = 0
    for folder in next.folders {
      while folderIndex < old.folders.count, old.folders[folderIndex] != folder {
        folderIndex += 1
      }
      if folderIndex == old.folders.count { return false }
      folderIndex += 1
    }
    var grantIndex = 0
    for grant in next.grants {
      while grantIndex < old.grants.count, old.grants[grantIndex].assistantId != grant.assistantId {
        grantIndex += 1
      }
      if grantIndex == old.grants.count { return false }
      let previous = old.grants[grantIndex]
      grantIndex += 1
      if !grant.abilities.isSubset(of: previous.abilities) { return false }
      if grant.unattended && !previous.unattended { return false }
      if grant.assistantName != previous.assistantName { return false }
    }
    if next.knownAssistants != old.knownAssistants { return false }
    return true
  }
}

public struct KnownAssistant: Equatable, Sendable, Codable, Identifiable, Hashable {
  public var id: String
  public var name: String
  public init(id: String, name: String) {
    self.id = id
    self.name = name
  }
}

/// Paths assistants never reach, even inside a granted folder. Each entry is a run of path
/// components matched anywhere in a path, under every spelling the file system accepts: APFS
/// volumes are usually case-insensitive, so `.SSH` opens `.ssh`.
public enum ProtectedPaths {
  public static let appSupportName = "dev.agentinterface.mac"
  public static let patterns: [[String]] = [
    [".ssh"], [".gnupg"], [".aws"], [".gcloud"], [".netrc"],
    [".config", "gh"], [".config", "gcloud"], [".config", "git", "credentials"],
    [".config", "op"], [".config", "rclone"], [".config", "sops"],
    [".config", "containers", "auth.json"],
    [".codex", "auth.json"], [".claude", ".credentials.json"],
    [".pgpass"], [".my.cnf"], [".pypirc"], [".vault-token"],
    [".terraform.d", "credentials.tfrc.json"],
    [".cargo", "credentials"], [".cargo", "credentials.toml"],
    [".azure"], [".kube"], [".docker"], [".git-credentials"], ["Keychains"], [".mozilla"],
    ["Library", "Mail"], ["Library", "Messages"], ["Library", "Safari"], ["Library", "Cookies"],
    ["Library", "LaunchAgents"], ["Library", "LaunchDaemons"],
    ["Library", "Application Support", "Google", "Chrome"],
    ["Library", "Application Support", "Chromium"],
    ["Library", "Application Support", "Firefox"],
    ["Library", "Application Support", "BraveSoftware"],
    ["Library", "Application Support", "Microsoft Edge"],
    ["Library", "Application Support", "Arc"],
    ["Library", "Application Support", appSupportName],
    ["Library", "Preferences", "\(appSupportName).plist"],
    ["Library", "Containers", "com.apple.mail"],
    ["Library", "Group Containers", "group.com.apple.mail"],
  ]

  /// The protected pattern a path falls under, or nil. `components` are the absolute path's components.
  public static func match(_ components: [String]) -> [String]? {
    let names = components.map(folded)
    for pattern in patterns {
      let target = pattern.map(folded)
      guard target.count <= names.count else { continue }
      for start in 0...(names.count - target.count) where Array(names[start..<start + target.count]) == target {
        return pattern
      }
    }
    return nil
  }

  /// One spelling for every name the file system may treat as the same. APFS compares names by
  /// full Unicode case folding, where `ſ` is `s`, `ß` is `ss` and `ﬁ` is `fi`, which lowercasing
  /// leaves alone. Mac OS Extended also skips characters that have no appearance.
  static func folded(_ name: String) -> String {
    var visible = String.UnicodeScalarView()
    visible.append(contentsOf: name.unicodeScalars.filter { !$0.properties.isDefaultIgnorableCodePoint })
    return String(visible).decomposedStringWithCompatibilityMapping.lowercased()
      .replacingOccurrences(of: "ß", with: "ss")
  }
}

/// Checks a folder the person picked before it becomes a grant.
public enum FolderValidator {
  public enum Refusal: Error, Equatable, CustomStringConvertible {
    case notADirectory(String)
    case homeFolder
    case containsHome
    case library
    case systemLocation(String)
    case volumeRoot
    case protected(String)
    case unsupportedCharacters
    case pathTooLong
    case nameTooLong

    public var description: String {
      switch self {
      case .notADirectory(let path): return "\(path) is not a folder."
      case .homeFolder: return "Your home folder itself cannot be added. Choose a folder inside it."
      case .containsHome: return "A folder that contains your home folder cannot be added."
      case .library: return "Folders in ~/Library cannot be added."
      case .systemLocation(let path): return "\(path) is a system or app location and cannot be added."
      case .volumeRoot: return "A whole disk cannot be added. Choose a folder on it."
      case .protected(let pattern): return "Folders under \(pattern) hold credentials and cannot be added."
      case .unsupportedCharacters: return "Folders whose path has quotes or control characters cannot be added."
      case .pathTooLong: return "Folder paths must be at most \(StateLimits.maxFolderPathLength) characters."
      case .nameTooLong: return "Folder names must be at most \(StateLimits.maxFolderNameLength) characters."
      }
    }
  }

  /// Top-level locations that are never grantable, nor anything inside them.
  static let systemRoots = [
    "/System", "/Library", "/Applications", "/usr", "/bin", "/sbin", "/private", "/etc", "/var", "/tmp", "/opt",
    "/cores", "/dev", "/Network",
  ]

  /// Returns the canonical path to store, or why it is refused. `home` is the person's home
  /// folder; tests pass a fake one.
  public static func validate(_ path: String, home: String) -> Result<String, Refusal> {
    guard let resolved = realpath(path) else { return .failure(.notADirectory(path)) }
    var isDirectory: ObjCBool = false
    guard FileManager.default.fileExists(atPath: resolved, isDirectory: &isDirectory), isDirectory.boolValue else {
      return .failure(.notADirectory(path))
    }
    return check(resolved, home: realpath(home) ?? home)
  }

  /// The checks on an already canonical path, separated so they can be tested without creating
  /// system folders.
  public static func check(_ resolved: String, home: String) -> Result<String, Refusal> {
    if resolved.unicodeScalars.contains(where: { $0 == "\"" || $0.value < 0x20 || $0.value == 0x7f }) {
      return .failure(.unsupportedCharacters)
    }
    if resolved.utf16.count > StateLimits.maxFolderPathLength {
      return .failure(.pathTooLong)
    }
    let name = (resolved as NSString).lastPathComponent
    if name.utf16.count > StateLimits.maxFolderNameLength {
      return .failure(.nameTooLong)
    }
    let components = pathComponents(resolved)
    let homeComponents = pathComponents(home)
    if components == homeComponents { return .failure(.homeFolder) }
    if components.count < homeComponents.count, Array(homeComponents.prefix(components.count)) == components {
      return .failure(.containsHome)
    }
    if components.isEmpty { return .failure(.containsHome) }
    if isInside(components, homeComponents + ["Library"]) { return .failure(.library) }
    if let pattern = ProtectedPaths.match(components) { return .failure(.protected(pattern.joined(separator: "/"))) }
    // Inside the home folder only ~/Library and credentials are off limits.
    if isInside(components, homeComponents) { return .success(resolved) }
    for root in systemRoots where isInside(components, pathComponents(root)) {
      return .failure(.systemLocation(root))
    }
    if components.first == "Users", components.count == 1 { return .failure(.containsHome) }
    if components.first == "Volumes", components.count <= 2 { return .failure(.volumeRoot) }
    return .success(resolved)
  }

  static func isInside(_ components: [String], _ root: [String]) -> Bool {
    components.count >= root.count
      && zip(components, root).allSatisfy { $0.lowercased() == $1.lowercased() }
  }

  static func realpath(_ path: String) -> String? {
    guard let pointer = Darwin.realpath(path, nil) else { return nil }
    defer { free(pointer) }
    return String(cString: pointer)
  }
}

/// The names between slashes, split where the file system splits them. A combining mark after a
/// slash joins it in one `Character`, so splitting the string itself would miss that slash.
func pathComponents(_ path: String) -> [String] {
  path.unicodeScalars.split(separator: "/", omittingEmptySubsequences: true).map { String($0) }
}
