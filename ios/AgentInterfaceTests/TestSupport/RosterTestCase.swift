import XCTest
@testable import AgentInterface

/// Assistants and group rooms for rules that read the home roster.
@MainActor class RosterTestCase: XCTestCase {
  func bot(_ id: String, activity: String = "idle", unread: Bool = false, session: String? = nil, at: String? = nil) throws -> Bot {
    let last = at.map { #","lastMessage":{"text":"Hi","at":"\#($0)"}"# } ?? ""
    let sessionField = session.map { #","sessionId":"\#($0)""# } ?? ""
    let json = #"{"id":"\#(id)","name":"\#(id.capitalized)","model":"m","shared":true,"activity":"\#(activity)","unread":\#(unread)\#(sessionField)\#(last)}"#
    return try JSONDecoder().decode(Bot.self, from: Data(json.utf8))
  }

  let members = [
    GroupMember(member_id: "ranch", profile: "ranch", handle: "ranch", display_name: "Ranch hand"),
    GroupMember(member_id: "kitchen", profile: "kitchen", handle: "kitchen", display_name: "Kitchen companion"),
    GroupMember(member_id: "planner", profile: "planner", handle: "planner", display_name: "Meal planner"),
  ]

  func room(_ id: String, _ name: String, at: String? = nil, text: String = "Hello", author: String = "Planner") -> GroupRoom {
    GroupRoom(room_id: id, name: name, members: members, latest: at.map { GroupLatest(text: text, at: $0, author: author) })
  }
}
