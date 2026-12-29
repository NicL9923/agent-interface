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
  /// Who answers for the script, as a sentence to show. Read only; only routines with a script have it.
  var scriptOwner: String? = nil
  /// Native scheduler timezone, quiet hours, and missed-run policy.
  var timezone: String? = nil
  var quietHours: RoutineQuietHours? = nil
  var missedPolicy: String? = nil
  /// Lets unattended runs fill saved logins and use tools that change things. Older servers omit it.
  var allowUnattendedActions: Bool? = nil
  /// The saved configuration this editor opened. Older servers omit it.
  var revision: Int? = nil
  var isCheckIn: Bool { managed == "check-in" }
  var isMorningBrief: Bool { managed == "morning-brief" }
  var isManaged: Bool { managed != nil }
  enum CodingKeys: String, CodingKey {
    case id, botId, name, prompt, schedule, enabled, recipientIds, roomIds, skills, model, provider
    case script, noAgent, contextFrom, nextRunAt, lastRunAt, lastStatus, lastError, lastDeliveryError, running, managed
    case timezone, quietHours, missedPolicy, allowUnattendedActions, scriptOwner, revision
  }
  // Explicit null releases an override; synthesized encodeIfPresent would omit it
  // and native PUT would retain the old value. Unknown native fields stay server-side.
  func encode(to encoder: Encoder) throws {
    var c = encoder.container(keyedBy: CodingKeys.self)
    try c.encode(id, forKey: .id)
    if !id.isEmpty { try c.encodeIfPresent(revision, forKey: .revision) }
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
    try c.encode(script, forKey: .script)
    try c.encodeIfPresent(noAgent, forKey: .noAgent)
    try c.encode(contextFrom, forKey: .contextFrom)
    try c.encode(timezone, forKey: .timezone)
    try c.encode(quietHours, forKey: .quietHours)
    try c.encode(missedPolicy, forKey: .missedPolicy)
    // Left out, the server keeps the stored choice.
    try c.encodeIfPresent(allowUnattendedActions, forKey: .allowUnattendedActions)
    try c.encodeIfPresent(nextRunAt, forKey: .nextRunAt)
    try c.encodeIfPresent(lastRunAt, forKey: .lastRunAt)
    try c.encodeIfPresent(lastStatus, forKey: .lastStatus)
    try c.encodeIfPresent(lastError, forKey: .lastError)
    try c.encodeIfPresent(lastDeliveryError, forKey: .lastDeliveryError)
  }
  static func empty(botId: String) -> Routine {
    Routine(
      id: "", botId: botId, name: "", prompt: "", schedule: "", enabled: false, recipientIds: [], roomIds: [], contextFrom: ["self"])
  }
}

/// Only the schedules the editor can round-trip. The server computes all actual run dates.
struct RoutineSchedule {
  enum Frequency: String, CaseIterable {
    case weekly = "Weekly", daily = "Daily", weekdays = "Weekdays"
    case hourly = "Every hour", sixHours = "Every 6 hours", custom = "Custom"
  }
  static let days = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]
  var frequency: Frequency = .custom
  var day = 1
  var hour = 8
  var minute = 0

  init(_ schedule: String) {
    if schedule == "every 1h" { frequency = .hourly; return }
    if schedule == "every 6h" { frequency = .sixHours; return }
    let text = schedule.trimmingCharacters(in: .whitespacesAndNewlines)
    guard let match = text.wholeMatch(of: #/([0-9]{1,2})\s+([0-9]{1,2})\s+\*\s+\*\s+(\*|1-5|[0-7]|[a-zA-Z]{3})/#),
      let m = Int(match.1), m < 60, let h = Int(match.2), h < 24 else { return }
    switch match.3 {
    case "*": frequency = .daily
    case "1-5": frequency = .weekdays
    default:
      guard let index = Int(match.3) ?? Self.days.firstIndex(where: { $0.prefix(3).lowercased() == match.3.lowercased() }) else { return }
      day = index % 7
      frequency = .weekly
    }
    minute = m
    hour = h
  }

  var expression: String? {
    switch frequency {
    case .custom: return nil
    case .hourly: return "every 1h"
    case .sixHours: return "every 6h"
    case .weekly: return "\(minute) \(hour) * * \(day)"
    case .daily: return "\(minute) \(hour) * * *"
    case .weekdays: return "\(minute) \(hour) * * 1-5"
    }
  }

  var label: String? {
    switch frequency {
    case .custom: return nil
    case .hourly, .sixHours: return frequency.rawValue
    default:
      let prefix = frequency == .weekly ? "Every \(Self.days[day])" : frequency.rawValue
      let clock = String(format: "%d:%02d", hour % 12 == 0 ? 12 : hour % 12, minute)
      return "\(prefix) at \(clock) \(hour < 12 ? "AM" : "PM")"
    }
  }

  // A clock reading, independent of today's date, the phone's zone and any local DST gap.
  var clock: Date {
    get { Date(timeIntervalSinceReferenceDate: TimeInterval((hour * 60 + minute) * 60)) }
    set {
      var calendar = Calendar(identifier: .gregorian)
      calendar.timeZone = .gmt
      hour = calendar.component(.hour, from: newValue)
      minute = calendar.component(.minute, from: newValue)
    }
  }
}

extension Routine {
  var oneTime: Bool {
    schedule.trimmingCharacters(in: .whitespacesAndNewlines).prefixMatch(of: #/(?:once\b|[0-9]{4}-[0-9]{2}-[0-9]{2}T)/#.ignoresCase()) != nil
  }
  var runImpact: String {
    if !enabled { return "This routine stays paused." }
    return oneTime ? "This replaces the scheduled one-time run." : "The next scheduled run stays in place."
  }
  var scheduleLabel: String { RoutineSchedule(schedule).label ?? schedule }
  func saveLabel(wasEnabled: Bool) -> String {
    if !enabled { return "Save paused routine" }
    if wasEnabled { return "Save routine" }
    return RoutineSchedule(schedule).frequency == .weekly ? "Enable weekly routine" : "Enable routine"
  }
}
