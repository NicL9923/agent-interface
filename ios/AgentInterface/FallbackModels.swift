import Foundation

struct FallbackTarget: Codable, Equatable {
  let harness: String
  let provider: String
  let model: String
  let credentialId: String

  var choice: ModelChoice { ModelChoice(provider: provider, model: model, harness: harness) }
}

/// An omitted default means the server hasn't reported one. A reported null means fallback is off.
struct ReportedFallback: Codable, Equatable {
  let choice: ModelChoice?

  init(from decoder: Decoder) throws {
    let value = try decoder.singleValueContainer()
    choice = value.decodeNil() ? nil : try value.decode(ModelChoice.self)
  }

  func encode(to encoder: Encoder) throws {
    var value = encoder.singleValueContainer()
    try value.encode(choice)
  }
}

extension KeyedDecodingContainer {
  func decodeIfPresent(_ type: FallbackSelection.Type, forKey key: Key) throws -> FallbackSelection? {
    contains(key) ? try decode(type, forKey: key) : nil
  }

  func decodeIfPresent(_ type: ReportedFallback.Type, forKey key: Key) throws -> ReportedFallback? {
    contains(key) ? try decode(type, forKey: key) : nil
  }
}

/// Settings sends a null to resume inheritance, an empty list to opt out, or a list in retry order.
/// A save from another screen leaves this field nil and therefore omits it.
enum FallbackSelection: Codable, Equatable {
  case serverDefault
  case ordered([FallbackTarget])

  static let limit = 3

  init(from decoder: Decoder) throws {
    let value = try decoder.singleValueContainer()
    self = value.decodeNil() ? .serverDefault : .ordered(try value.decode([FallbackTarget].self))
  }

  var targets: [FallbackTarget] {
    if case .ordered(let targets) = self { return targets }
    return []
  }

  func encode(to encoder: Encoder) throws {
    var value = encoder.singleValueContainer()
    switch self {
    case .serverDefault: try value.encodeNil()
    case .ordered(let targets): try value.encode(targets)
    }
  }
}

extension BotInput {
  var repeatsPrimary: Bool {
    fallbacks?.targets.contains { $0.harness == harness && $0.model == model } == true
  }

  func introducesDuplicate(comparedTo saved: BotInput) -> Bool {
    repeatsPrimary && (harness != saved.harness || model != saved.model || fallbacks != saved.fallbacks)
  }

  func patch(from saved: BotInput) -> BotInput {
    var value = self
    if harness == saved.harness { value.harness = nil }
    if credentialId == saved.credentialId { value.credentialId = nil }
    if fallbacks == saved.fallbacks { value.fallbacks = nil }
    return value
  }
}

struct FallbackAccount: Identifiable, Equatable {
  let account: ProviderAccount
  let harness: String
  var id: String { "\(harness):\(account.id)" }

  var label: String {
    let suffix = account.scope == "personal" ? " · Personal" : ""
    return "\(Harness.label(harness)) · \(account.label)\(suffix)"
  }

  func permits(_ provider: ModelProviderInfo) -> Bool {
    guard provider.harness == harness, provider.connection?.accountId == account.id,
      provider.connection?.state == "connected" else { return false }
    if harness == "opencode" { return provider.id == "openrouter" && account.vendor == "openrouter" }
    return harness != "pi" || account.vendor == "custom" || provider.id == account.vendor
  }

  static func choices(_ overview: ProviderAccountsOverview, shared: Bool) -> [FallbackAccount] {
    overview.methods.filter(\.cliAvailable).flatMap { method in
      overview.accounts.compactMap { account -> FallbackAccount? in
        guard account.state == "connected", account.harnesses.contains(method.harness) else { return nil }
        let household = account.scope == "household"
        if shared {
          guard household && account.signInFor != "mine" else { return nil }
        } else {
          guard account.signInFor != "shared",
            household ? account.source != "cli_login" : account.mine else { return nil }
        }
        return FallbackAccount(account: account, harness: method.harness)
      }
    }
  }
}
