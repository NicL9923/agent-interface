import SwiftUI

/// Why an assistant stopped, as home shows it beside its state (web's `use-home-reasons`).
struct HomeReason: Equatable {
  /// Something waits on this person, whatever the roster calls the state.
  var needs: Bool
  var text: String

  init?(_ page: Conversation) {
    if let asked = page.attention?.first {
      needs = true
      text = asked.kind == "clarify" ? asked.questionSummary : asked.title
    } else if let approval = page.confirmations?.first(where: { $0.status == "pending" }) {
      needs = true
      text = approval.title
    } else if page.activity.state == .failed, let detail = page.activity.detail, !detail.isEmpty {
      needs = false
      text = detail
    } else {
      return nil
    }
  }

  /// The states whose reason is worth reading.
  static func stopped(_ state: ActivityState) -> Bool { [.blocked, .waiting, .failed].contains(state) }
}

/// The reasons home has read, each tied to the state and latest message it was read for, so an old
/// reason never labels a new state.
struct HomeReasons {
  struct Wanted: Equatable {
    var botId: String
    var key: String
  }
  private var read: [String: (key: String, reason: HomeReason?)] = [:]

  static func wanted(_ bot: Bot, state: ActivityState) -> Wanted? {
    HomeReason.stopped(state) ? Wanted(botId: bot.id, key: "\(state.rawValue)|\(bot.lastMessage?.at ?? "")") : nil
  }

  func reason(_ wanted: Wanted?) -> HomeReason? {
    guard let wanted, let entry = read[wanted.botId], entry.key == wanted.key else { return nil }
    return entry.reason
  }

  func needsRead(_ wanted: Wanted) -> Bool { read[wanted.botId]?.key != wanted.key }

  mutating func record(_ page: Conversation, for wanted: Wanted) {
    read[wanted.botId] = (wanted.key, HomeReason(page))
  }
}

extension AppStore {
  /// The newest turn of a chat that is not on screen, for home's reason. It touches no chat's cache,
  /// and a read that fails leaves the state alone until the list changes again.
  func homeReasonPage(_ botId: String) async -> Conversation? {
    let path = conversationPath(botId, query: "turns=1")
    return await run(error: .constant(nil)) { context in try await context.api.get(path) }
  }
}
