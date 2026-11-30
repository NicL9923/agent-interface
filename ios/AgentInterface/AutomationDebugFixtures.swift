#if DEBUG
import Foundation

/// Synthetic transport state only. FixtureProtocol holds its lock for every access.
struct AutomationDebugFixture {
  private var pending = true
  private var approvalRequired = true
  private var policyFailures = ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_AUTOMATION_POLICY_FAILURE"] == "1" ? 1 : 0
  private var overviewFailures = ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_AUTOMATION_OVERVIEW_FAILURE"] == "1" ? 1 : 0
  private var readOnlyPolicy: Bool { ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_AUTOMATION_READONLY_POLICY"] == "1" }
  private let detailRevision = String(repeating: "d", count: 64)
  private let base = "/api/bots/ranch/automation"
  private var overview: [String: Any] {
    ["botId": "ranch", "owner": "WildBots", "canManageLearningPolicy": !readOnlyPolicy,
      "skills": ["supported": true,
        "installed": [["name": "ranch/fences", "description": "Fixture pasture inspection instructions"]],
        "pending": pending ? [["id": "deadbeef", "summary": "Add fixture gate check", "origin": "agent", "revision": String(repeating: "c", count: 64)]] : [],
        "approvalRequired": approvalRequired]]
  }
  mutating func response(path: String, method: String, body: [String: Any], url: URL) -> (status: Int, object: Any)? {
    guard ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_AUTOMATION"] == "1",
      path == base || path.hasPrefix(base + "/") else { return nil }
    if path == base {
      if overviewFailures > 0 { overviewFailures -= 1; return (503, ["error": "Fixture automation status unavailable"]) }
      return (200, overview)
    }
    if path == base + "/skills/content" {
      let name = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "name" }?.value ?? "ranch/fences"
      return (200, ["name": name, "content": "# Fixture fence inspection\nCheck the north gate.", "truncated": false])
    }
    if path == base + "/skills/pending/deadbeef" {
      if method == "GET" { return (200, ["id": "deadbeef", "diff": "+Check the north gate before opening the pasture.", "revision": detailRevision, "truncated": false]) }
      guard body["revision"] as? String == detailRevision else { return (409, ["error": "Use the loaded diff revision, not the list revision."]) }
      pending = false
      return (200, ["ok": true])
    }
    if path == base + "/skills/policy" {
      if readOnlyPolicy { return (403, ["error": "Only an integration administrator can change the skill write policy."]) }
      if policyFailures > 0 { policyFailures -= 1; return (503, ["error": "Fixture policy response lost."]) }
      approvalRequired = body["approvalRequired"] as? Bool ?? true
      return (200, ["ok": true])
    }
    return (404, ["error": "No synthetic automation response for this operation."])
  }
}
#endif
