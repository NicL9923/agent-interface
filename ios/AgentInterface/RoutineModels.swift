import Foundation

extension Bot {
  /// Only its owner can receive a private assistant's routine results.
  func routineRecipients(_ household: [Member]) -> [Member] {
    !shared && ownerId != nil ? household.filter { $0.id == ownerId } : household
  }
}

/// The exact settings a preview validated, shared by the request and the editor's save guard.
struct RoutineScheduleRequest: Encodable, Equatable {
  let botId: String
  let schedule: String
  let timezone: String?
  init(_ routine: Routine) {
    botId = routine.botId
    schedule = routine.schedule
    timezone = routine.timezone
  }
}

struct RoutineQuietHours: Codable, Equatable, Hashable {
  var start: String
  var end: String
}

struct Routine: Codable, Identifiable {
  var id: String
  var botId: String
  var name: String
  var prompt: String
  var schedule: String
  var enabled: Bool
  var recipientIds: [String]?
  /// Group chats this routine also posts its results in. Nil when the server could not say, and then never sent.
  var roomIds: [String]?
  var skills: [String]?
  var model: String?
  var provider: String?
  var enabledToolsets: [String]?
  var script: String?
  var noAgent: Bool?
  var contextFrom: [String]?
  var nextRunAt: String?
  var lastRunAt: String?
  var lastStatus: String?
  var lastError: String?
  var lastDeliveryError: String?
  /// A run is in flight now, which Stop run can end. Read only.
  var running: Bool?
  /// "check-in" or "morning-brief": managed main-assistant routines changed only from its details. Read only; older servers omit it.
  var managed: String? = nil
  /// Native scheduler timezone, quiet hours, and missed-run policy.
  var timezone: String? = nil
  var quietHours: RoutineQuietHours? = nil
  var missedPolicy: String? = nil
  var isCheckIn: Bool { managed == "check-in" }
  var isMorningBrief: Bool { managed == "morning-brief" }
  var isManaged: Bool { managed != nil }
  enum CodingKeys: String, CodingKey {
    case id, botId, name, prompt, schedule, enabled, recipientIds, roomIds, skills, model, provider
    case enabledToolsets, script, noAgent, contextFrom, nextRunAt, lastRunAt, lastStatus, lastError, lastDeliveryError, running, managed
    case timezone, quietHours, missedPolicy
  }
  // Explicit null releases an override; synthesized encodeIfPresent would omit it
  // and native PUT would retain the old value. Unknown native fields stay server-side.
  func encode(to encoder: Encoder) throws {
    var c = encoder.container(keyedBy: CodingKeys.self)
    try c.encode(id, forKey: .id)
    try c.encode(botId, forKey: .botId)
    try c.encode(name, forKey: .name)
    try c.encode(prompt, forKey: .prompt)
    try c.encode(schedule, forKey: .schedule)
    try c.encode(enabled, forKey: .enabled)
    try c.encodeIfPresent(recipientIds, forKey: .recipientIds)
    try c.encodeIfPresent(roomIds, forKey: .roomIds)
    try c.encodeIfPresent(skills, forKey: .skills)
    try c.encode(model, forKey: .model)
    try c.encode(provider, forKey: .provider)
    try c.encode(enabledToolsets, forKey: .enabledToolsets)
    try c.encode(script, forKey: .script)
    try c.encodeIfPresent(noAgent, forKey: .noAgent)
    try c.encode(contextFrom, forKey: .contextFrom)
    try c.encode(timezone, forKey: .timezone)
    try c.encode(quietHours, forKey: .quietHours)
    try c.encode(missedPolicy, forKey: .missedPolicy)
    try c.encodeIfPresent(nextRunAt, forKey: .nextRunAt)
    try c.encodeIfPresent(lastRunAt, forKey: .lastRunAt)
    try c.encodeIfPresent(lastStatus, forKey: .lastStatus)
    try c.encodeIfPresent(lastError, forKey: .lastError)
    try c.encodeIfPresent(lastDeliveryError, forKey: .lastDeliveryError)
  }
  static func empty(botId: String) -> Routine {
    Routine(
      id: "", botId: botId, name: "", prompt: "", schedule: "", enabled: true, recipientIds: [], roomIds: [], contextFrom: ["self"])
  }
}
