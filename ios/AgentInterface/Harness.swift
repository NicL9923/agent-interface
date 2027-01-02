import Foundation

/// A harness the server can run bots on. An unavailable one carries the reason.
struct HarnessOption: Codable, Equatable {
  var id: String
  var available: Bool
  var reason: String?
}

/// The agent harnesses a bot can run on, mirroring `harnessIds` and `src/app/harness.ts` on the web.
enum Harness {
  static let native = ["antigravity", "codex", "claude-code", "grok", "pi", "opencode"]
  /// Maximum provider account label length, mirroring `MAX_ACCOUNT_LABEL` in src/shared/harness.ts.
  static let maxAccountLabel = 120
  private static let labels = ["antigravity": "Antigravity", "codex": "Codex", "claude-code": "Claude Code", "grok": "Grok", "pi": "Pi", "opencode": "OpenCode"]
  /// Whether this harness supports CLI sign-in by default when method metadata is not yet loaded,
  /// mirroring `PROVIDER_METHOD_DEFAULTS` in src/shared/harness.ts.
  static func supportsCliLogin(_ id: String) -> Bool { id != "pi" && id != "opencode" }
  /// Whether this harness supports interactive sign-in into a per-account isolated CLI home,
  /// mirroring `supportsIsolatedCliLogin` in src/shared/harness.ts.
  static func supportsIsolatedCliLogin(_ id: String) -> Bool { id == "codex" || id == "claude-code" }
  struct Choice: Equatable, Identifiable {
    var id: String
    var label: String
    var available: Bool
    var reason: String?
  }
  /// A readable name. An id this client does not know shows as sent.
  static func label(_ id: String) -> String { labels[id] ?? id }
  /// The harness a bot runs on, defaulting to Antigravity when omitted.
  static func of(_ bot: Bot) -> String { bot.harness.flatMap { $0.isEmpty ? nil : $0 } ?? "antigravity" }
  /// The native harnesses, with any the server cannot run marked unavailable, then any other harness
  /// the server advertises.
  static func choices(_ advertised: [HarnessOption]?, saved: String?) -> [Choice] {
    let offered = advertised ?? []
    var ids = native
    for option in offered where !ids.contains(option.id) { ids.append(option.id) }
    if let saved, !saved.isEmpty, !ids.contains(saved) { ids.append(saved) }
    return ids.map { id -> Choice in
      let option = offered.first { $0.id == id }
      return Choice(id: id, label: label(id), available: option?.available == true,
        reason: option == nil ? "Not set up on this server yet." : option?.reason)
    }
  }
  /// The harness a new bot starts on: the first native one available, else Antigravity.
  static func defaultChoice(_ advertised: [HarnessOption]?) -> String {
    choices(advertised, saved: nil).first(where: \.available)?.id ?? "antigravity"
  }
}

extension Bootstrap {
  /// A capability for one bot: its own value when its harness differs from the bootstrap's runtime,
  /// mirroring `botCapability` in src/app/harness.ts.
  func supports(_ key: CapabilityKey, for bot: Bot?) -> Bool {
    (bot?.capabilities?[key.rawValue] ?? self[capability: key])?.supported == true
  }
  /// Whether `bot`'s runtime keeps an editable queue of messages sent during a turn. A bot's own value
  /// wins over the bootstrap's.
  func supportsQueue(_ bot: Bot) -> Bool {
    supports(.queueManagement, for: bot)
  }
}
