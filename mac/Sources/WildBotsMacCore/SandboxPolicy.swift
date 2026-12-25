import Foundation

/// Inputs for one command's sandbox. Every path must already be canonical (no symbolic links),
/// because Seatbelt matches the resolved path: `/tmp` is `/private/tmp` to it.
public struct SandboxConfig: Equatable, Sendable {
  /// The person's home folder. Tests pass a fake one so they never touch the real home.
  public var home: String
  /// Canonical paths of the granted folders: read, write and execute.
  public var grantedFolders: [String]
  /// This command's private temporary folder: read and write.
  public var tempDir: String
  /// The app's own data folder (journal, policy, activity). Always denied.
  public var appDataDir: String
  /// The active developer directory from `xcode-select`, when it lies outside the usual places.
  public var developerDir: String?
  /// The exported public CA bundle: that one file, read only.
  public var certificateBundle: String?
  /// Developer tool roots allowed read/execute. Homebrew-style roots also deny `var` except `var/homebrew/linked`.
  public var toolRoots: [String]

  public init(
    home: String, grantedFolders: [String], tempDir: String, appDataDir: String, developerDir: String? = nil,
    certificateBundle: String? = nil, toolRoots: [String] = SandboxPolicy.toolRoots
  ) {
    self.home = home
    self.grantedFolders = grantedFolders
    self.tempDir = tempDir
    self.appDataDir = appDataDir
    self.developerDir = developerDir
    self.certificateBundle = certificateBundle
    self.toolRoots = toolRoots
  }
}

/// Builds the Seatbelt profile a command runs under. It starts from Codex's closed-by-default
/// base, its minimal platform read list and its network helpers (Sandbox/README.md), then adds
/// WildBots' own rules. Seatbelt applies the last matching rule, so the denies come last.
public enum SandboxPolicy {
  /// System tool roots that do not hold Homebrew-style `var` service databases.
  static let systemToolRoots = [
    "/Library/Developer", "/Library/Frameworks", "/System/Library", "/System/Cryptexes", "/private/var/select",
  ]
  /// Developer tools that commands may read and run, but never change.
  public static let toolRoots = ["/opt/homebrew", "/usr/local"] + systemToolRoots

  public static func build(_ config: SandboxConfig) -> String {
    var lines: [String] = [
      EmbeddedPolicies.base,
      EmbeddedPolicies.platformDefaults,
      EmbeddedPolicies.network,
      "",
      "; ---- WildBots additions (see mac/Sandbox/README.md) ----",
      "",
      "; Network: IP sockets only. Unix-domain sockets stay closed, so a command cannot reach",
      "; ssh-agent, Docker or other local daemons; DNS goes through mDNSResponder.",
      "(allow network-outbound (remote ip))",
      "(allow network-inbound (local ip))",
      "(allow network-bind (local ip))",
      "(allow network-outbound (literal \"/private/var/run/mDNSResponder\"))",
      "",
      "; Developer tools: read and execute, never write.",
    ]
    var tools = config.toolRoots.map { "(subpath \(quote($0)))" }
    tools.append("(regex #\"^/Applications/Xcode[^/]*\\.app(/|$)\")")
    if let developer = config.developerDir { tools.append("(subpath \(quote(developer)))") }
    lines.append("(allow file-read* file-map-executable \(tools.joined(separator: " ")))")
    let varRoots = config.toolRoots.filter { !systemToolRoots.contains($0) }
    if !varRoots.isEmpty {
      let deniedVars = varRoots.map { "(subpath \(quote($0 + "/var")))" }.joined(separator: " ")
      let linkedDirs = varRoots.map { "(subpath \(quote($0 + "/var/homebrew/linked")))" }.joined(separator: " ")
      let varAncestors = varRoots.flatMap { ["(literal \(quote($0 + "/var")))", "(literal \(quote($0 + "/var/homebrew")))"] }
        .joined(separator: " ")
      lines.append("; Homebrew service data under var stays closed; linked formula metadata stays readable.")
      lines.append("(deny file-read* \(deniedVars))")
      lines.append("(allow file-read-metadata file-test-existence \(varAncestors))")
      lines.append("(allow file-read* \(linkedDirs))")
    }
    let homeToolPaths = ToolFolders.readable.map { config.home + "/" + $0 }
    let homeTools = homeToolPaths.map { "(subpath \(quote($0)))" }
    lines.append("(allow file-read* file-map-executable \(homeTools.joined(separator: " ")))")
    if let bundle = config.certificateBundle {
      lines.append("; Apple's public system roots, exported by the app (#516).")
      lines.append("(allow file-read* (literal \(quote(bundle))))")
    }

    lines.append("")
    lines.append("; Stat (never list) the folders above granted folders and the home tool paths, so")
    lines.append("; tools that check their ancestors, such as Git looking for a repository, work.")
    var ancestors = Set<String>()
    let bundlePaths = config.certificateBundle.map { [$0] } ?? []
    for path in config.grantedFolders + [config.tempDir, config.home] + homeToolPaths + bundlePaths {
      var parts = pathComponents(path)
      while !parts.isEmpty {
        parts.removeLast()
        ancestors.insert("/" + parts.joined(separator: "/"))
      }
    }
    ancestors.insert(config.home)
    if !ancestors.isEmpty {
      let literals = ancestors.sorted().map { "(literal \(quote($0)))" }.joined(separator: " ")
      lines.append("(allow file-read-metadata file-test-existence \(literals))")
    }

    lines.append("")
    lines.append("; Granted folders and this command's private temporary folder.")
    for folder in config.grantedFolders {
      lines.append("(allow file-read* file-write* file-map-executable (subpath \(quote(folder))))")
    }
    lines.append("(allow file-read* file-write* file-map-executable (subpath \(quote(config.tempDir))))")

    lines.append("")
    lines.append("; Denies win over everything above.")
    lines.append("(deny appleevent-send)")
    let own = [
      config.appDataDir, config.home + "/Library/Application Support/" + ProtectedPaths.appSupportName,
      config.home + "/Library/Keychains", config.home + "/Library/LaunchAgents", "/Library/LaunchAgents",
      "/Library/LaunchDaemons", "/Library/Keychains",
    ]
    lines.append("(deny file-read* file-write* \(own.map { "(subpath \(quote($0)))" }.joined(separator: " ")))")
    lines.append(
      "(deny file-read* file-write* (literal \(quote(config.home + "/Library/Preferences/" + ProtectedPaths.appSupportName + ".plist"))))"
    )
    let homeToolSecrets = [
      config.home + "/.cargo/credentials",
      config.home + "/.cargo/credentials.toml",
      config.home + "/.config/git/credentials",
    ]
    lines.append("(deny file-read* file-write* \(homeToolSecrets.map { "(subpath \(quote($0)))" }.joined(separator: " ")))")
    for pattern in ProtectedPaths.patterns {
      let tail = pattern.map(caseInsensitive).joined(separator: "/")
      lines.append("(deny file-read* file-write* (regex #\"(^|/)\(tail)(/|$)\"))")
    }
    for prefix in protectedPrefixes {
      let prefixTail = prefix.map(caseInsensitive).joined(separator: "/")
      lines.append("(deny file-write-unlink (regex #\"(^|/)\(prefixTail)/?$\"))")
    }
    lines.append("(allow file-read* (subpath \"/System/Library/Keychains\"))")
    return lines.joined(separator: "\n") + "\n"
  }

  /// Strict prefixes of multi-component protected patterns (deduplicated case-insensitively),
  /// preventing rename or rmdir on an ancestor directory from moving a protected path out of
  /// its regex match while leaving sibling files inside that directory usable.
  static var protectedPrefixes: [[String]] {
    var seen = Set<[String]>()
    var prefixes: [[String]] = []
    for pattern in ProtectedPaths.patterns where pattern.count > 1 {
      for length in 1..<pattern.count {
        let prefix = Array(pattern.prefix(length))
        if seen.insert(prefix.map { $0.lowercased() }).inserted {
          prefixes.append(prefix)
        }
      }
    }
    return prefixes
  }

  /// An SBPL string literal. Folder validation refuses quotes and control characters; the
  /// escaping is a second line of defense.
  static func quote(_ value: String) -> String {
    "\"" + value.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\"") + "\""
  }

  /// Escapes POSIX extended regular expression metacharacters for a `#"…"` literal.
  static func regexEscape(_ value: String) -> String {
    var out = ""
    for character in value {
      if "\\.[](){}*+?|^$".contains(character) { out.append("\\") }
      if character == "\"" {
        out += "\\x22"
        continue
      }
      out.append(character)
    }
    return out
  }

  /// `[sS][sS][hH]` for `ssh`: Seatbelt regexes have no case-insensitive flag.
  static func caseInsensitive(_ component: String) -> String {
    var out = ""
    for character in component {
      let lower = character.lowercased(), upper = character.uppercased()
      if lower != upper, lower.count == 1, upper.count == 1 {
        out += "[\(lower)\(upper)]"
      } else {
        out += regexEscape(String(character))
      }
    }
    return out
  }
}
