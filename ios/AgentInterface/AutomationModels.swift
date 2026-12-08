import Foundation

// Native server-owned memory & skill learning contracts (`/api/bots/:id/learning*`),
// matching `src/shared/memory.ts` and `src/server/memory-routes.ts`.

struct LearningSettings: Decodable, Equatable {
  var autoApply: Bool
  var sharePersonalMemory: Bool?
  var memoryCharBudget: Int
  var skillCountBudget: Int
  var lastPrunedAt: String?
}

struct LearningMemoryEntry: Decodable, Identifiable, Equatable {
  var id: String
  var kind: String
  var key: String
  var content: String
  var sourceTaskId: String?
  var status: String
  var version: Int
  var createdAt: String
  var updatedAt: String
}

struct LearningSkill: Decodable, Identifiable, Equatable {
  var id: String
  var slug: String
  var title: String
  var description: String
  var bodyMarkdown: String
  var status: String
  var version: Int
  var createdAt: String
  var updatedAt: String

  var displayTitle: String {
    let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? slug : trimmed
  }
}

struct LearningRevisionState: Decodable, Equatable {
  var status: String
  var text: String
  var title: String?
  var description: String?
}

struct LearningRevision: Decodable, Identifiable, Equatable {
  var id: String
  var target: String
  var itemId: String
  var name: String
  var version: Int
  var action: String
  var status: String
  var previous: LearningRevisionState?
  var next: LearningRevisionState
  var reason: String
  var sourceTaskId: String?
  var actor: String
  var createdAt: String
  var decidedAt: String?
  var decidedBy: String?
  var undoes: String?
  var undoneBy: String?

  var targetLabel: String { target == "skill" ? "Skill" : "Memory" }

  var previewDiff: String {
    var lines: [String] = []
    if let prev = previous?.text, !prev.isEmpty {
      lines.append("- \(prev)")
    }
    if !next.text.isEmpty {
      lines.append("+ \(next.text)")
    } else {
      lines.append("(retire)")
    }
    return lines.joined(separator: "\n")
  }
}

struct LearningOverview: Decodable, Equatable {
  var settings: LearningSettings
  var entries: [LearningMemoryEntry]
  var skills: [LearningSkill]
  var pending: [LearningRevision]
}

struct LearningRevisionList: Decodable, Equatable {
  var revisions: [LearningRevision]
}

struct LearningDecisionResponse: Decodable, Equatable {
  var revision: LearningRevision
}

struct LearningSettingsUpdate: Encodable, Equatable {
  var autoApply: Bool
  var sharePersonalMemory: Bool?
}

struct LearningEmptyBody: Encodable {}
