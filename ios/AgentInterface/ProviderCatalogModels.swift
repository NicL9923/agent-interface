import Foundation

/// The model catalog for one assistant or all harnesses, as `/api/models` reports it.
struct ModelCatalog: Decodable, Sendable {
  var providers: [ModelProviderInfo]
  var harness: String? = nil
  var credentialId: String? = nil
}

struct ModelProviderConnection: Decodable, Equatable, Sendable {
  var state: String
  var accountId: String? = nil
  var accountLabel: String? = nil
  var sources: [String]? = nil
  var reason: String? = nil
}

struct ModelProviderInfo: Decodable, Identifiable, Sendable {
  var id: String
  var name: String
  var aliases: [String]?
  var harness: String? = nil
  var authenticated: Bool?
  var connection: ModelProviderConnection? = nil
  var warning: String?
  var models: [ModelInfo]
  var sectionKey: String { "\(harness ?? ""):\(id)" }
  /// Saved assistants may name a provider by an alias the server still accepts.
  func matches(_ provider: String?) -> Bool { provider == id || (provider.map { aliases?.contains($0) == true } ?? false) }
  func matches(_ choice: ModelChoice, fallbackHarness: String? = nil) -> Bool {
    guard matches(choice.provider) else { return false }
    let target = choice.harness ?? fallbackHarness
    if let harness, let target, !target.isEmpty { return harness == target }
    return true
  }
}

struct ModelReasoningSpec: Decodable, Equatable, Sendable {
  var levels: [String]
  var `default`: String? = nil
}

struct ModelSpeedSpec: Decodable, Equatable, Sendable {
  var tiers: [String]
  var `default`: String? = nil
}

struct ModelInfo: Decodable, Identifiable, Sendable {
  var id: String
  var name: String
  var available: Bool
  var reasoning: ModelReasoningSpec? = nil
  var speeds: ModelSpeedSpec? = nil
  var unavailableReason: String? = nil
}

struct ModelChoice: Codable, Equatable, Hashable, Sendable {
  var provider: String
  var model: String
  var harness: String? = nil
}

struct ModelFavorites: Codable, Sendable { var modelFavorites: [ModelChoice] }

struct InferenceOptions: Codable, Equatable, Sendable {
  var reasoning: [String]
  var speed: [String]
  var defaultReasoning: String? = nil
  var defaultSpeed: String? = nil
}

struct InferenceSettings: Codable, Equatable, Sendable {
  var reasoning: String
  var speed: String
  var options: InferenceOptions? = nil
  static let reasoningLevels = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]
  static let speeds = ["normal", "auto", "fast", "ultrafast"]
}

struct ProviderAccount: Decodable, Identifiable, Equatable, Sendable {
  var id: String
  var label: String
  var vendor: String
  var harnesses: [String]
  var source: String
  var useHostHome: Bool? = nil
  var scope: String
  var mine: Bool
  var state: String
  var detail: String? = nil
  var accountLabel: String? = nil
  var keyHint: String? = nil
  var envVar: String? = nil
  var checkedAt: String? = nil
  var usedBy: Int
  var canManage: Bool
  /// Under isolation, whose assistants the CLI sign-in was made for: "mine" or "shared".
  var signInFor: String? = nil
}

struct ProviderUpdateInfo: Decodable, Equatable, Sendable {
  var latestVersion: String? = nil
  var updateAvailable: Bool
  var canUpdate: Bool
  var state: String
  var message: String? = nil
  var startedAt: String? = nil
  var finishedAt: String? = nil
  var manualCommand: String? = nil
}

struct ProviderMethodInfo: Decodable, Identifiable, Equatable, Sendable {
  var harness: String
  var displayName: String
  var vendor: String
  var cliAvailable: Bool
  var cliVersion: String? = nil
  var cliReason: String? = nil
  var sources: [String]
  var defaultEnvVar: String? = nil
  var hostLoginDetected: Bool? = nil
  var hostLoginLabel: String? = nil
  /// Under isolation, whether this CLI can sign in to an assistant account from here.
  var accountSignIn: Bool? = nil
  var update: ProviderUpdateInfo? = nil
  var capabilities: ProviderCapabilities? = nil
  var id: String { harness }
}

struct ProviderUpdateResult: Decodable, Equatable, Sendable {
  var method: ProviderMethodInfo
  var message: String
}

struct ProviderAccountsOverview: Decodable, Equatable, Sendable {
  var accounts: [ProviderAccount]
  var methods: [ProviderMethodInfo]
  var canManageHousehold: Bool
  /// Present when assistants run as their own accounts on the server, so CLI sign-ins go there.
  var signInAccounts: ProviderSignInAccounts? = nil
  var routing: HouseholdRouting? = nil
}

struct ProviderSignInAccounts: Decodable, Equatable, Sendable {
  var mine: Bool
  var shared: Bool
}

/// One way to make a CLI sign-in while assistants run as their own accounts.
enum ProviderAccountChoice: String, CaseIterable, Identifiable {
  case own = "own_account"
  case shared = "shared_account"
  var id: String { rawValue }
  var title: String { self == .own ? "Sign in for my assistants" : "Sign in for shared assistants" }
  var audience: String {
    self == .own
      ? "Owned by you. Your own assistants can use this sign-in."
      : "Owned by you. Shared assistants can use this sign-in."
  }
  static func available(_ method: ProviderMethodInfo, _ accounts: ProviderSignInAccounts) -> [Self] {
    guard method.sources.contains("cli_login"), method.accountSignIn == true else { return [] }
    return allCases.filter { $0 == .own ? accounts.mine : accounts.shared }
  }
}

struct ProviderLoginFlow: Decodable, Equatable {
  var flowId: String
  var kind: String
  var status: String
  var url: String? = nil
  var userCode: String? = nil
  var command: String? = nil
  var message: String
  var expiresAt: String? = nil
  var accountId: String
}

struct CreateProviderAccountResponse: Decodable {
  var account: ProviderAccount
  var flow: ProviderLoginFlow? = nil
}

struct ProviderCapabilities: Decodable, Equatable, Sendable {
  let mcp: Bool
  let imageInput: Bool
  let reasoning: Bool
  let speed: Bool
  let nativeImages: String?
  let nativeVideo: String?
  let steering: Bool?
  let resume: Bool?
}

enum ImageRouting: String, Codable, CaseIterable {
  case preferNative = "prefer_native"
  case nativeOnly = "native_only"
  case openai

  var title: String {
    switch self {
    case .preferNative: "Prefer native tools"
    case .nativeOnly: "Native tools only"
    case .openai: "Prefer OpenAI API"
    }
  }

  var detail: String {
    switch self {
    case .preferNative: "Use native image tools when available. Otherwise, use the separately billed OpenAI API if configured."
    case .nativeOnly: "Only the harness's own image tools are available. WildBots won't offer its OpenAI image tool."
    case .openai: "Prefer the separately billed OpenAI API for image generation."
    }
  }
}

struct HouseholdRouting: Decodable, Equatable, Sendable {
  var fallbacks: FallbackSelection
  let serverDefault: ReportedFallback
  var images: ImageRouting
  let openaiConfigured: Bool
  let xaiConfigured: Bool

  var summary: String {
    let first = fallbacks == .serverDefault ? serverDefault.choice : fallbacks.targets.first?.choice
    guard let first else { return "Fallbacks off" }
    let more = fallbacks.targets.count - 1
    let suffix = more > 0 ? " and \(more) more" : ""
    return "Fallback · \(first.harness.map(Harness.label) ?? first.provider) · \(ModelNames.format(first.model))\(suffix)"
  }
}

/// Only changed fields are sent so editing images cannot overwrite an updated fallback order.
struct RoutingPatch: Encodable {
  let fallbacks: FallbackSelection?
  let images: ImageRouting?

  init(saved: HouseholdRouting, fallbacks: FallbackSelection?, images: ImageRouting) {
    self.fallbacks = fallbacks == saved.fallbacks ? nil : fallbacks
    self.images = images == saved.images ? nil : images
  }
  var isEmpty: Bool { fallbacks == nil && images == nil }
}
