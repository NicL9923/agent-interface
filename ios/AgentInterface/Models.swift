import Foundation

enum ActivityState: String, Codable, CaseIterable {
  case idle, thinking, working, waiting, blocked, done, disconnected, failed, interrupted
  /// A state this app version does not know. A newer server's new state degrades to this
  /// instead of failing the whole response that carries it.
  case unknown
  /// The states the server defines. Pickers and specimens never offer `unknown`.
  static let allCases: [ActivityState] = [
    .idle, .thinking, .working, .waiting, .blocked, .done, .disconnected, .failed, .interrupted,
  ]
  init(from decoder: Decoder) throws {
    self = Self(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .unknown
  }
  var label: String {
    switch self {
    case .idle: return "Ready"
    case .thinking: return "Thinking"
    case .working: return "Working"
    case .waiting: return "Waiting"
    case .blocked: return "Needs your help"
    case .done: return "Done"
    case .disconnected: return "Reconnecting"
    case .failed: return "Failed"
    case .interrupted: return "Interrupted"
    case .unknown: return "Status unknown"
    }
  }
  var active: Bool { [.thinking, .working, .waiting, .blocked].contains(self) }
  /// Whether home captions an assistant with this state. A lost connection is said once, in the
  /// header; the assistants only dim, as on the web.
  var captioned: Bool { ![.idle, .done, .disconnected].contains(self) }
}

struct AvatarConfig: Codable, Equatable, Sendable {
  var mode = AvatarMode.geometric
  var shape: AvatarShape? = .blob
  var color: String? = "#1084FE"
  var eyes: AvatarEyes? = .oval
  var accessory: AvatarAccessory? = .plain
  var eyeWidth: Double? = 1
  var eyeHeight: Double? = 1
  var eyeSpacing: Double? = 1
  var src: String? = nil
  var origin: String? = nil
  // Geometric customization
  var finish: AvatarFinish? = nil
  var accentColor: String? = nil
  var pattern: AvatarPattern? = nil
  var mouth: AvatarMouth? = nil
  var eyeColor: String? = nil
  var headwear: AvatarHeadwear? = nil
  var eyewear: AvatarEyewear? = nil
  var flair: AvatarFlair? = nil
  var vibe: AvatarVibe? = nil
  // Wisp customization
  var variant: WispVariant? = nil
  var inkColor: String? = nil
  var strokeStyle: WispStrokeStyle? = nil
  var coreStyle: WispCoreStyle? = nil
  var seed: Int? = nil

  static let shapes = AvatarShape.all
  /// Creates a wisp-mode avatar configuration without geometric or portrait fields.
  static func wisp(
    variant: WispVariant = .loop,
    color: String = "#D97757",
    inkColor: String? = nil,
    strokeStyle: WispStrokeStyle? = nil,
    coreStyle: WispCoreStyle? = nil,
    seed: Int? = nil,
    eyes: WispEyes? = nil,
    vibe: AvatarVibe? = nil
  ) -> AvatarConfig {
    AvatarConfig(
      mode: .wisp,
      shape: nil,
      color: color,
      eyes: eyes.map { AvatarEyes(rawValue: $0.rawValue) },
      accessory: nil,
      eyeWidth: nil,
      eyeHeight: nil,
      eyeSpacing: nil,
      src: nil,
      origin: nil,
      vibe: vibe,
      variant: variant,
      inkColor: inkColor,
      strokeStyle: strokeStyle,
      coreStyle: coreStyle,
      seed: seed
    )
  }
  /// The wisp eyes choice read from the shared `eyes` field.
  var effectiveWispEyes: WispEyes { WispEyes(rawValue: eyes?.rawValue ?? "none") }
  /// Effective headwear, honoring legacy `accessory == .hat` when `headwear` is absent.
  var effectiveHeadwear: AvatarHeadwear { AvatarStyle.effectiveHeadwear(self) }
  /// Effective eyewear, honoring legacy `accessory == .glasses` when `eyewear` is absent.
  var effectiveEyewear: AvatarEyewear { AvatarStyle.effectiveEyewear(self) }
  /// Updates `headwear` and keeps the legacy `accessory` field synced for older clients.
  mutating func setHeadwear(_ value: AvatarHeadwear) {
    let currentEyewear = effectiveEyewear
    headwear = value
    if eyewear == nil && currentEyewear != .plain { eyewear = currentEyewear }
    accessory = AvatarStyle.legacyAccessory(headwear: value, eyewear: currentEyewear)
  }
  /// Updates `eyewear` and keeps the legacy `accessory` field synced for older clients.
  mutating func setEyewear(_ value: AvatarEyewear) {
    let currentHeadwear = effectiveHeadwear
    eyewear = value
    if headwear == nil && currentHeadwear != .plain { headwear = currentHeadwear }
    accessory = AvatarStyle.legacyAccessory(headwear: currentHeadwear, eyewear: value)
  }
  /// The outline this avatar draws and morphs to. A shape this build does not know, and a mode it
  /// does not know, draw as the blob.
  var drawnShape: AvatarShape { mode == .geometric ? shape ?? .blob : .blob }
  /// This avatar as `shape`'s picker tile shows it: a seasonal shape in its own color, every
  /// other shape in the color already chosen.
  func showingShape(_ shape: AvatarShape) -> AvatarConfig {
    var next = self
    next.shape = shape
    if let color = AvatarCatalog.seasonalColors[shape] { next.color = color }
    return next
  }
  /// This avatar with `shape` picked. Picking the shape it already has changes nothing, as a second
  /// click on a checked radio does on the web, so a recolored pumpkin stays recolored.
  func selectingShape(_ shape: AvatarShape) -> AvatarConfig {
    shape == self.shape ? self : showingShape(shape)
  }
  static let colors = [
    "#1084FE", "#FF6700", "#00BCA6", "#FF263C", "#FF309B", "#9159FE", "#FF9800", "#97683D",
    "#292929",
  ]
}

extension AvatarConfig {
  private enum CodingKeys: String, CodingKey {
    case mode, shape, color, eyes, accessory, eyeWidth, eyeHeight, eyeSpacing, src, origin
    case finish, accentColor, pattern, mouth, eyeColor, headwear, eyewear, flair, vibe
    case variant, inkColor, strokeStyle, coreStyle, seed
    /// Only a retired mascot carries it, and only decoding reads it.
    case family
  }
  /// Decodes an avatar as this build draws it. Mascots were retired in November 2026, but an older
  /// server, the offline cache and saved rosters still hold them. Like `currentAvatar` in
  /// src/shared/avatar-legacy.ts, a mascot becomes the shape that took its place and keeps its
  /// color, eyes, accessory and eye tuning; a seasonal mascot's fixed face color becomes its
  /// shape's. Its family is dropped, so the rest of the app only sees characters, wisps and portraits.
  init(from decoder: Decoder) throws {
    let values = try decoder.container(keyedBy: CodingKeys.self)
    mode = try values.decode(AvatarMode.self, forKey: .mode)
    let mascot = mode.rawValue == "mascot"
    // A mascot's shape is its family's, so whatever an older build stored there is never read: a
    // malformed one must not fail the bot, the roster and the offline library that carry it.
    shape = try mascot ? nil : values.decodeIfPresent(AvatarShape.self, forKey: .shape)
    color = try values.decodeIfPresent(String.self, forKey: .color)
    eyes = try values.decodeIfPresent(AvatarEyes.self, forKey: .eyes)
    accessory = try values.decodeIfPresent(AvatarAccessory.self, forKey: .accessory)
    eyeWidth = try values.decodeIfPresent(Double.self, forKey: .eyeWidth)
    eyeHeight = try values.decodeIfPresent(Double.self, forKey: .eyeHeight)
    eyeSpacing = try values.decodeIfPresent(Double.self, forKey: .eyeSpacing)
    src = try values.decodeIfPresent(String.self, forKey: .src)
    origin = try values.decodeIfPresent(String.self, forKey: .origin)
    finish = try values.decodeIfPresent(AvatarFinish.self, forKey: .finish)
    accentColor = try values.decodeIfPresent(String.self, forKey: .accentColor)
    pattern = try values.decodeIfPresent(AvatarPattern.self, forKey: .pattern)
    mouth = try values.decodeIfPresent(AvatarMouth.self, forKey: .mouth)
    eyeColor = try values.decodeIfPresent(String.self, forKey: .eyeColor)
    headwear = try values.decodeIfPresent(AvatarHeadwear.self, forKey: .headwear)
    eyewear = try values.decodeIfPresent(AvatarEyewear.self, forKey: .eyewear)
    flair = try values.decodeIfPresent(AvatarFlair.self, forKey: .flair)
    vibe = try values.decodeIfPresent(AvatarVibe.self, forKey: .vibe)
    variant = try values.decodeIfPresent(WispVariant.self, forKey: .variant)
    inkColor = try values.decodeIfPresent(String.self, forKey: .inkColor)
    strokeStyle = try values.decodeIfPresent(WispStrokeStyle.self, forKey: .strokeStyle)
    coreStyle = try values.decodeIfPresent(WispCoreStyle.self, forKey: .coreStyle)
    seed = try values.decodeIfPresent(Int.self, forKey: .seed)
    guard mascot else { return }
    let family = (try? values.decodeIfPresent(String.self, forKey: .family)) ?? nil
    // A family no build ever had drew as the plain mascot head; the plain shape is the blob.
    let known = family.flatMap { AvatarCatalog.legacyMascots[$0] } ?? (shape: AvatarShape.blob, was: nil, now: nil)
    mode = .geometric
    shape = known.shape
    if let color, let was = known.was, color.lowercased() == was.lowercased() { self.color = known.now }
  }
  func encode(to encoder: Encoder) throws {
    var values = encoder.container(keyedBy: CodingKeys.self)
    try values.encode(mode, forKey: .mode)
    switch mode {
    case .wisp:
      try values.encode(variant ?? .loop, forKey: .variant)
      try values.encode(color ?? "#D97757", forKey: .color)
      try values.encodeIfPresent(inkColor, forKey: .inkColor)
      try values.encodeIfPresent(strokeStyle, forKey: .strokeStyle)
      try values.encodeIfPresent(coreStyle, forKey: .coreStyle)
      try values.encodeIfPresent(seed, forKey: .seed)
      if let eyes, WispEyes.all.contains(WispEyes(rawValue: eyes.rawValue)) {
        try values.encode(eyes, forKey: .eyes)
      }
      try values.encodeIfPresent(vibe, forKey: .vibe)
    case .portrait:
      try values.encodeIfPresent(src, forKey: .src)
      try values.encodeIfPresent(origin, forKey: .origin)
    case .geometric:
      try values.encodeIfPresent(shape, forKey: .shape)
      try values.encodeIfPresent(color, forKey: .color)
      try values.encodeIfPresent(eyes, forKey: .eyes)
      try values.encodeIfPresent(accessory, forKey: .accessory)
      try values.encodeIfPresent(eyeWidth, forKey: .eyeWidth)
      try values.encodeIfPresent(eyeHeight, forKey: .eyeHeight)
      try values.encodeIfPresent(eyeSpacing, forKey: .eyeSpacing)
      try values.encodeIfPresent(finish, forKey: .finish)
      try values.encodeIfPresent(accentColor, forKey: .accentColor)
      try values.encodeIfPresent(pattern, forKey: .pattern)
      try values.encodeIfPresent(mouth, forKey: .mouth)
      try values.encodeIfPresent(eyeColor, forKey: .eyeColor)
      try values.encodeIfPresent(headwear, forKey: .headwear)
      try values.encodeIfPresent(eyewear, forKey: .eyewear)
      try values.encodeIfPresent(flair, forKey: .flair)
      try values.encodeIfPresent(vibe, forKey: .vibe)
    default:
      // Forward compatibility: preserve every non-nil field for unrecognized future modes.
      try values.encodeIfPresent(shape, forKey: .shape)
      try values.encodeIfPresent(color, forKey: .color)
      try values.encodeIfPresent(eyes, forKey: .eyes)
      try values.encodeIfPresent(accessory, forKey: .accessory)
      try values.encodeIfPresent(eyeWidth, forKey: .eyeWidth)
      try values.encodeIfPresent(eyeHeight, forKey: .eyeHeight)
      try values.encodeIfPresent(eyeSpacing, forKey: .eyeSpacing)
      try values.encodeIfPresent(src, forKey: .src)
      try values.encodeIfPresent(origin, forKey: .origin)
      try values.encodeIfPresent(finish, forKey: .finish)
      try values.encodeIfPresent(accentColor, forKey: .accentColor)
      try values.encodeIfPresent(pattern, forKey: .pattern)
      try values.encodeIfPresent(mouth, forKey: .mouth)
      try values.encodeIfPresent(eyeColor, forKey: .eyeColor)
      try values.encodeIfPresent(headwear, forKey: .headwear)
      try values.encodeIfPresent(eyewear, forKey: .eyewear)
      try values.encodeIfPresent(flair, forKey: .flair)
      try values.encodeIfPresent(vibe, forKey: .vibe)
      try values.encodeIfPresent(variant, forKey: .variant)
      try values.encodeIfPresent(inkColor, forKey: .inkColor)
      try values.encodeIfPresent(strokeStyle, forKey: .strokeStyle)
      try values.encodeIfPresent(coreStyle, forKey: .coreStyle)
      try values.encodeIfPresent(seed, forKey: .seed)
    }
  }
}

struct Member: Codable, Identifiable, Equatable {
  var id: String
  var name: String
  var email: String
  var picture: String?
}

struct BotSection: Codable, Identifiable, Equatable {
  var id: String
  var name: String
  var botIds: [String]
}

struct AssistantGroup: Identifiable {
  var id: String
  var title: String
  var bots: [Bot]
}

struct NotificationPreferences: Codable, Equatable {
  var timezone: String
  var quietStart: String?
  var quietEnd: String?
  var batchMinutes: Int
}

struct Preferences: Codable, Equatable {
  var startPage: String?
  var notifications: NotificationPreferences?
  var presentation = "simple"
  var theme = "system"
  var favorites: [String] = []
  var modelFavorites: [ModelChoice]?
  var defaultBotId: String?
  var sections: [BotSection] = []
  var followBots: [String] = []
  /// Routines whose runs this person keeps out of their assistant's chat. Older servers omit it.
  var hiddenRoutineRuns: [HiddenRoutineRun]?
  /// Server-owned: a preferences save never changes it, only PUT /preferences/main.
  var mainBotId: String?
  /// Server-owned like mainBotId: PUT /preferences/check-ins.
  var checkIns: CheckInSettings?
  /// Server-owned like mainBotId: PUT /preferences/morning-brief.
  var morningBrief: MorningBriefSettings?
  var mainSuggestionDismissed: Bool?
  /// "bubbles" or "classic", and "tint" or "solid". Servers before them omit both, and an absent or
  /// unknown value reads as the default; see `ChatStyle` and `OwnBubble` in ChatBubbles.swift.
  var chatStyle: String?
  var ownBubble: String?
}

extension Preferences {
  /// Pinned assistants appear once: the main assistant first (when present in `bots`), followed by
  /// saved favorites in pin order, deduplicated and excluding the main assistant.
  func pinnedAssistants(_ bots: [Bot]) -> [Bot] {
    var seen: Set<String> = []
    var result: [Bot] = []
    if let main = mainAssistant(bots) {
      seen.insert(main.id)
      result.append(main)
    }
    for id in favorites where seen.insert(id).inserted {
      if let bot = bots.first(where: { $0.id == id }) {
        result.append(bot)
      }
    }
    return result
  }
  /// The list below the pins follows the web's sections and original roster order.
  func assistantGroups(_ bots: [Bot]) -> [AssistantGroup] {
    let unpinned = bots.filter { !favorites.contains($0.id) && $0.id != mainBotId }
    var seen: Set<String> = []
    var groups: [AssistantGroup] = []
    for section in sections {
      let rows = unpinned.filter { section.botIds.contains($0.id) && seen.insert($0.id).inserted }
      if !rows.isEmpty { groups.append(AssistantGroup(id: "section:" + section.id, title: section.displayName, bots: rows)) }
    }
    let remaining = unpinned.filter { !seen.contains($0.id) }
    if !remaining.isEmpty {
      groups.append(AssistantGroup(id: "remaining", title: sections.isEmpty ? "" : "More assistants", bots: remaining))
    }
    return groups
  }
}

struct Capability: Codable, Equatable {
  var supported: Bool
  var reason: String?
}

/// The capability names the server reports, mirroring `CapabilityKey` in src/shared/types.ts.
/// Bootstrap keeps its capabilities keyed by raw name, so a name a newer server adds still
/// decodes and survives an offline-cache round trip; code asks by case, so a typo cannot compile.
/// ContractFixtureTests checks `allCases` against the server's own bootstrap fixture.
enum CapabilityKey: String, CaseIterable {
  case chat, steering, uploads, generatedFiles, botConfiguration, skills
  case routines, durableEvents, idempotency, imageGeneration, stop
  case avatarMetadata
  /// Live Talk: a spoken conversation through OpenAI's Realtime voice, on the web and in the app.
  case liveVoice
  /// Messages sent during a turn wait in a queue the person can see, reorder and cancel.
  case queueManagement
}

/// The bot settings tabs that load a catalog from the server; each is named for its capability.
enum CatalogKind: String, CaseIterable {
  case skills
  var capability: CapabilityKey { .skills }
}

struct RuntimeStatus: Codable, Equatable {
  var connected: Bool
  var code: String?
  var version: String?
  var detail: String?
  var address: String?
  var retryAt: String?
  var lastConnectedAt: String?
  /// When the running runtime revision was committed (ISO 8601). Older servers omit it.
  var revisionDate: String?
}

struct Bot: Codable, Identifiable, Equatable {
  var id: String
  var name: String
  var description: String?
  var instructions: String?
  var model: String
  /// A readable name for the model that the server fills. Older servers omit it, so show `model` then.
  var modelName: String? = nil
  var provider: String?
  var enabledMcpServers: [String]?
  /// Every MCP server configured for the assistant, enabled or not. Only the detail read sends it; older servers omit it.
  var availableMcpServers: [String]? = nil
  var shared: Bool
  var ownerId: String?
  /// Created as a topic channel under a main assistant, so it can't be chosen as one. Older servers omit it.
  var topicChannel: Bool? = nil
  var avatar: AvatarConfig?
  var enabledTools: [String]?
  var enabledSkills: [String]?
  var sessionId: String?
  var activity: ActivityState
  var lastMessage: LastMessage?
  /// Whether this person has read the chat before and `lastMessage` is newer than that read.
  /// Older servers omit it. `AppStore.unread(_:)` applies the chats read on this device since.
  var unread: Bool? = nil
  /// The Realtime voice it speaks with in live Talk. Unset means the default, marin. Older servers omit it.
  var voice: String? = nil
  /// The agent harness it runs on, such as "codex" or "claude-code". Older servers without multi-harness
  /// support omit it; see `Harness.of`.
  var harness: String? = nil
  /// Capabilities that differ from the bootstrap's for this bot's harness, keyed by raw name like
  /// `Bootstrap.capabilities`. Absent means the bootstrap's apply.
  var capabilities: [String: Capability]? = nil
  var fallbacks: FallbackSelection? = nil
  var fallbackDefault: ReportedFallback? = nil
  var fallbackCount: Int? = nil
}

/// The newest message in an assistant's canonical conversation, for list and widget previews.
struct LastMessage: Codable, Equatable {
  var text: String
  var at: String?
}

struct BotInput: Encodable, Equatable {
  var confirmModel = false
  var name = ""
  var description = ""
  var instructions = ""
  var model = ""
  var provider: String?
  var enabledMcpServers: [String]? = nil
  var shared = true
  /// Sent only after the person agrees that the assistant disappears for everyone else.
  var confirmPrivate: Bool?
  /// Sent only after the person agrees that sharing their main assistant ends it being main.
  var confirmMainCleared: Bool?
  /// The harness to run on. `init(bot:)` leaves it unset, so a save that does not choose one never
  /// sends it; on a new server, sending it starts a fresh session. An older server ignores it.
  var harness: String?
  var credentialId: String?
  var fallbacks: FallbackSelection?
  init(bot: Bot? = nil, fallback: Bot? = nil, newPersonal: Bool = false) {
    name = bot?.name ?? ""
    description = bot?.description ?? ""
    instructions = bot?.instructions ?? ""
    model = bot?.model ?? fallback?.model ?? ""
    provider = bot?.provider ?? fallback?.provider
    enabledMcpServers = bot?.enabledMcpServers
    shared = bot?.shared ?? !newPersonal
  }
  /// Whether saving makes an assistant everyone could see this person's personal one.
  func hidesFromHousehold(_ bot: Bot?) -> Bool {
    guard let bot else { return false }
    return !shared && (bot.shared || bot.ownerId == nil)
  }
}

/// The shared desktop's availability and who is driving it, from GET /api/computer.
struct ComputerStatus: Decodable, Equatable {
  struct Control: Decodable, Equatable {
    var kind: String
    var name: String?
    var mine: Bool?
    /// The screen that has the input, told only to the member who holds control. Absent from older servers.
    var viewerId: String? = nil
  }
  var available: Bool
  /// Absent from older servers; false means the desktop is installed but not running.
  var running: Bool? = nil
  var reason: String?
  var control: Control
  /// Absent from older servers. The system terminal, for terminal administrators.
  var terminal: Terminal? = nil
  struct Terminal: Decodable, Equatable {
    var available: Bool
    /// Blank when this person may not use the shell.
    var target: String = ""
    var reason: String? = nil
    /// The server wants a sign-in confirmed in the last 2 hours before it opens a shell.
    var confirmationRequired: Bool? = nil
    init(from decoder: Decoder) throws {
      let values = try decoder.container(keyedBy: CodingKeys.self)
      available = try values.decode(Bool.self, forKey: .available)
      target = try values.decodeIfPresent(String.self, forKey: .target) ?? ""
      reason = try values.decodeIfPresent(String.self, forKey: .reason)
      confirmationRequired = try values.decodeIfPresent(Bool.self, forKey: .confirmationRequired)
    }
    init(available: Bool, target: String = "", reason: String? = nil, confirmationRequired: Bool? = nil) {
      self.available = available; self.target = target; self.reason = reason; self.confirmationRequired = confirmationRequired
    }
    private enum CodingKeys: String, CodingKey { case available, target, reason, confirmationRequired }
  }
  /// Whether opening the Computer screen can reach the desktop or the terminal.
  var opensAnything: Bool { available || terminal?.available == true }
  /// What the Settings row says under "Computer", worded like the web panel.
  var detail: String {
    guard available else {
      if let reason, !reason.isEmpty { return reason }
      return "Desktop unavailable"
    }
    switch control.kind {
    case "human":
      return control.mine == true ? "Watching. Take over to control the desktop."
        : "\(control.name ?? "A household member") has control"
    case "bot": return "\(control.name ?? "An assistant") is using the computer"
    default: return "Watching. Assistants can use this computer."
    }
  }
}

struct WidgetLiveMetadata: Codable, Equatable, Sendable {
  var activeRuns: [String: String] = [:]
  var pendingApprovals: [String: String] = [:]
  var approvalTitles: [String: String] = [:]
}

/// Equatable so an unchanged poll leaves the published value, and every view reading it, alone.
struct Bootstrap: Codable, Equatable {
  var widgetActivity: WidgetLiveMetadata? = nil
  var user: Member
  var canManageHousehold: Bool? = nil
  var household: [Member]
  var preferences: Preferences
  var bots: [Bot]
  var capabilities: [String: Capability]
  subscript(capability key: CapabilityKey) -> Capability? { capabilities[key.rawValue] }
  var connection: RuntimeStatus
  var csrfToken: String?
  /// This person's private key for deriving form request IDs. A server from before form cards omits it.
  var formKey: String?
  /// Present when the host publishes the latest distributed iOS build.
  var nativeApp: NativeAppInfo?
  /// The native harnesses new bots can use. Older single-runtime servers omit it.
  var harnesses: [HarnessOption]? = nil
  /// Omitted when this member's main assistant has no topics.
  var channels: [TopicChannel]? = nil
}

extension Bootstrap {
  /// Whether `bots` is unconfirmed: the runtime is not connected, or a row is `disconnected` because the
  /// server is closing or that assistant's harness has no driver. An assistant such a roster leaves out
  /// has not been shown to leave. Read on the lean roster only: a full roster's detail rows are not marked.
  var servedFromCache: Bool {
    !connection.connected || bots.contains { $0.activity == .disconnected }
  }
}

struct NativeAppInfo: Codable, Equatable {
  var latestBuild: Int
  var updateUrl: String
}

struct CapabilityItem: Codable, Identifiable {
  var id: String
  var name: String
  var description: String
  var enabled: Bool
  var required: Bool?
}

struct AuthConfig: Codable {
  var googleClientId: String?
  var localDevAuth: Bool
  var nativeAuthVersion: Int?
}

struct TokenExchange: Codable {
  var token: String
  var expiresAt: String?
  var user: Member
}

/// `POST /api/auth/native/renew`: the same token, valid until this new expiry.
struct TokenRenewal: Codable {
  var expiresAt: String
}

/// When to ask the server to extend this device's sign-in. The server renews the same token in
/// place, because push registrations hang off it, and stops at 90 days after the Google sign-in.
enum SignInRenewal {
  /// Renewal starts once fewer than two days of the seven-day sign-in remain.
  static let window: TimeInterval = 2 * 24 * 3600
  /// A failed or capped renewal is asked again at most this often.
  static let retry: TimeInterval = 3600
  static func due(expiresAt: Date?, lastAttempt: Date?, now: Date) -> Bool {
    guard let expiresAt, expiresAt > now, expiresAt.timeIntervalSince(now) < window else { return false }
    // A clock set back past the last attempt counts as time passed, so renewal cannot stall.
    return lastAttempt.map { now.timeIntervalSince($0) >= retry || now < $0 } ?? true
  }
}

struct EmptyResponse: Codable { var ok: Bool? }

/// `POST /routines/:id/stop`: whether a run was in flight to stop.
struct StopRunResponse: Decodable { var stopped: Bool }

struct PushConfig: Codable {
  var available: Bool
  var environment: String?
}

struct PushDevice: Encodable {
  var deviceId: String
  var token: String
}

enum ServerDate {
  /// ISO8601DateFormatter is thread-safe, so one of each serves every parse instead of one per call.
  nonisolated(unsafe) private static let fractional: ISO8601DateFormatter = {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return formatter
  }()
  nonisolated(unsafe) private static let whole = ISO8601DateFormatter()
  static let cacheCapacity = 4_000
  private static let lock = NSLock()
  nonisolated(unsafe) private static var cache: [String: Date] = [:]

  static var cacheCount: Int { lock.withLock { cache.count } }
  static func clearCache() { lock.withLock { cache.removeAll() } }

  static func parse(_ value: String) -> Date? {
    if let cached = lock.withLock({ cache[value] }) { return cached }
    guard let parsed = fractional.date(from: value) ?? whole.date(from: value) else { return nil }
    lock.withLock {
      if cache.count >= cacheCapacity { cache.removeAll(keepingCapacity: true) }
      cache[value] = parsed
    }
    return parsed
  }
  static func string(_ date: Date) -> String { fractional.string(from: date) }
}

/// UserDefaults keys for this device rather than a household scope. `AppStore.StorageKind` holds
/// the scoped ones. Changing a value here forgets what installed apps saved under the old name.
enum DeviceDefaults {
  static let host = "connection.host"
  static let pushDeviceId = "push.deviceId"
  /// The account last signed in here, kept until sign-out, so a background launch can tell whose a
  /// pushed Live Activity is before the account loads.
  static let signedInScope = "connection.signedInScope"
  /// When the sign-in to `server` expires.
  static func expiry(_ server: URL) -> String { "connection.expiry.\(server.absoluteString)" }
  /// The LAN and tailnet routes `server` advertised last. Not secret: addresses and certificate pins.
  static func directRoutes(_ server: URL) -> String { "connection.directRoutes.\(server.absoluteString)" }
}

enum ConnectionAddress {
  static func parse(_ raw: String) throws -> URL {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard let url = URL(string: trimmed.contains("://") ? trimmed : "https://" + trimmed),
      let scheme = url.scheme,
      let host = url.host?.lowercased(), !host.isEmpty, url.user == nil, url.password == nil,
      url.query == nil, url.fragment == nil, ["", "/"].contains(url.path),
      scheme == "https"
        || (scheme == "http" && ["localhost", "127.0.0.1", "[::1]", "::1"].contains(host))
    else {
      throw APIError(
        message:
          "Enter the app server HTTPS address. HTTP is supported only for localhost development.",
        status: 0)
    }
    let normalizedHost = host.contains(":") && !host.hasPrefix("[") ? "[\(host)]" : host
    let port = url.port.flatMap {
      ($0 == 443 && scheme == "https") || ($0 == 80 && scheme == "http") ? nil : $0
    }
    guard let normalized = URL(string: "\(scheme)://\(normalizedHost)\(port.map { ":\($0)" } ?? "")") else {
      throw APIError(
        message:
          "Enter the app server HTTPS address. HTTP is supported only for localhost development.",
        status: 0)
    }
    return normalized
  }
}
