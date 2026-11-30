import Foundation

// The profile learning controls use a different contract from the household /automations overview.
struct HermesAutomationOverview: Decodable {
  var botId: String
  var owner: String
  var canManageLearningPolicy: Bool?
  var skills: Skills
  struct Skills: Decodable {
    var supported: Bool
    var reason: String?
    var installed: [HermesInstalledSkill]
    var pending: [HermesPendingSkill]
    var approvalRequired: Bool
  }
}

struct HermesInstalledSkill: Decodable, Identifiable {
  var name: String
  var description: String
  var id: String { name }
}

struct HermesPendingSkill: Decodable, Identifiable {
  var id: String
  var summary: String
  var origin: String
  var revision: String
}

struct HermesSkillContent: Decodable {
  var name: String
  var content: String
  var truncated: Bool
}

struct HermesSkillDiff: Decodable {
  var id: String
  var diff: String
  var revision: String
  var truncated: Bool
  /// A decision always names the revision of the actual displayed diff, never the list row.
  func decision(_ value: HermesSkillDecision.Choice) -> HermesSkillDecision? {
    guard value != .approve || !truncated else { return nil }
    return HermesSkillDecision(revision: revision, decision: value)
  }
}

struct HermesSkillDecision: Encodable {
  enum Choice: String, Encodable { case approve, reject }
  var revision: String
  var decision: Choice
}

struct HermesPolicyInput: Encodable {
  var approvalRequired: Bool
}
