import CryptoKit
import Foundation
import UserNotifications

/// The actions on WildBots notifications. The server picks REPLY for an assistant's finished reply
/// in a one-to-one chat, and none otherwise.
enum NotificationActions {
  static let replyCategory = "REPLY"
  static let reply = "REPLY"
  /// Reply opens the app, because the text only joins the draft.
  static var categories: Set<UNNotificationCategory> { [
    UNNotificationCategory(identifier: replyCategory, actions: [
      UNTextInputNotificationAction(identifier: reply, title: "Reply", options: [.foreground, .authenticationRequired],
        textInputButtonTitle: "Add to draft", textInputPlaceholder: "Review it in the chat before sending"),
    ], intentIdentifiers: [], options: []),
  ] }
  /// The server's `accountMarker`: names the account a notification went to without sending its ID through Apple.
  static func accountMarker(_ userId: String) -> String {
    String(SHA256.hash(data: Data("wildbots-account:\(userId)".utf8)).map { String(format: "%02x", $0) }.joined().prefix(16))
  }
  /// What a tap or an action on a notification asks for.
  static func route(action: String, userInfo: [AnyHashable: Any], text: String? = nil) -> NotificationRoute {
    let url = userInfo["url"] as? String
    let botId = userInfo["botId"] as? String, account = userInfo["account"] as? String
    switch action {
    case reply:
      guard let botId, let account, let text, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return .open(url) }
      return .reply(NotificationReply(botId: botId, account: account, text: text, url: url ?? "/?bot=\(APIClient.component(botId))"))
    case UNNotificationDismissActionIdentifier: return .none
    default: return .open(url)
    }
  }
}

enum NotificationRoute: Equatable {
  case open(String?)
  case reply(NotificationReply)
  case none
}

struct NotificationReply: Equatable {
  let botId: String, account: String, text: String, url: String
}
