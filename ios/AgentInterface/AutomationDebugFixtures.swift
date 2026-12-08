#if DEBUG
import Foundation

/// Synthetic transport state for `/api/bots/ranch/learning*`. FixtureProtocol holds its lock for every access.
struct AutomationDebugFixture {
  private var proposalStatus = "pending"
  private var autoApply = false
  private var policyFailures = ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_AUTOMATION_POLICY_FAILURE"] == "1" ? 1 : 0
  private var overviewFailures = ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_AUTOMATION_OVERVIEW_FAILURE"] == "1" ? 1 : 0
  private let base = "/api/bots/ranch/learning"
  private var pendingRevision: [String: Any] {
    let decided = proposalStatus != "pending"
    let previous: [String: Any] = [
      "status": "active",
      "text": "# Fence inspection",
      "title": "Fence inspection",
      "description": "Fixture pasture inspection instructions",
    ]
    let next: [String: Any] = [
      "status": "active",
      "text": "# Fence inspection\nCheck the north gate before opening the pasture.",
      "title": "Fence inspection",
      "description": "Fixture pasture inspection instructions",
    ]
    return [
      "id": "deadbeef",
      "target": "skill",
      "itemId": "skill-fences",
      "name": "ranch/fences",
      "version": 2,
      "action": "update",
      "status": proposalStatus,
      "previous": previous,
      "next": next,
      "reason": "Add fixture gate check",
      "sourceTaskId": NSNull(),
      "actor": "learning",
      "createdAt": "2026-10-01T12:00:00.000Z",
      "decidedAt": (decided ? "2026-10-01T12:05:00.000Z" : NSNull()) as Any,
      "decidedBy": (decided ? "user:local-one" : NSNull()) as Any,
      "undoes": NSNull(),
      "undoneBy": NSNull(),
    ]
  }
  private var settings: [String: Any] {
    [
      "autoApply": autoApply,
      "memoryCharBudget": 12000,
      "skillCountBudget": 20,
      "lastPrunedAt": NSNull(),
    ]
  }
  private var overview: [String: Any] {
    let pendingList: [[String: Any]] = proposalStatus == "pending" ? [pendingRevision] : []
    return [
      "settings": settings,
      "entries": [] as [[String: Any]],
      "skills": [
        [
          "id": "skill-fences",
          "slug": "ranch/fences",
          "title": "Fence inspection",
          "description": "Fixture pasture inspection instructions",
          "bodyMarkdown": "# Fixture fence inspection\nCheck the north gate.",
          "status": "active",
          "version": 1,
          "createdAt": "2026-10-01T10:00:00.000Z",
          "updatedAt": "2026-10-01T10:00:00.000Z",
        ] as [String: Any],
      ],
      "pending": pendingList,
    ]
  }
  mutating func response(path: String, method: String, body: [String: Any], url: URL) -> (status: Int, object: Any)? {
    guard ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_AUTOMATION"] == "1",
      path == base || path.hasPrefix(base + "/") else { return nil }
    if path == base {
      if overviewFailures > 0 { overviewFailures -= 1; return (503, ["error": "Fixture learning status unavailable"]) }
      return (200, overview)
    }
    if path == base + "/revisions" {
      return (200, ["revisions": [pendingRevision]])
    }
    if path == base + "/settings" {
      if policyFailures > 0 { policyFailures -= 1; return (503, ["error": "Fixture policy response lost."]) }
      autoApply = body["autoApply"] as? Bool ?? false
      return (200, settings)
    }
    if path == base + "/proposals/deadbeef/approve" {
      proposalStatus = "applied"
      return (200, ["revision": pendingRevision])
    }
    if path == base + "/proposals/deadbeef/reject" {
      proposalStatus = "rejected"
      return (200, ["revision": pendingRevision])
    }
    if path == base + "/revisions/deadbeef/undo" {
      return (200, ["revision": pendingRevision])
    }
    return (404, ["error": "No synthetic learning response for this operation."])
  }
}
#endif
