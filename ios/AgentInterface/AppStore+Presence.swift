import SwiftUI

// Which chat is on screen: what gets polled and streamed, and what other devices hear.
extension AppStore {
  /// The open assistant while its conversation is on screen, in the iPad detail pane or under a
  /// sheet. Only it is polled and streamed: home, Today and Search leave the conversation alone,
  /// and it is read again as soon as it returns.
  var followedBotId: String? { followed(selectedBotId) }
  func followed(_ id: String?) -> String? { id.flatMap { conversationScreens[$0] != nil ? $0 : nil } }
  func conversationShown(_ botId: String, _ shown: Bool) {
    let before = followedBotId
    let count = (conversationScreens[botId] ?? 0) + (shown ? 1 : -1)
    conversationScreens[botId] = count > 0 ? count : nil
    // The chat's own loss is timed only while it is on screen.
    if followedBotId != before { updateActivity() }
    followChanged(from: before)
  }
  func followChanged(from before: String?) {
    noteRead([before, followedBotId])
    guard followedBotId != before, pollTask != nil else { updateEcho(); return }
    watchConversation()
    // An idle poll loop's wait was sized for the chat that was on screen.
    wakePoll()
    // Back on screen without opening it again, after nothing was read while it was away. Like
    // opening it, the first read is the reply announcement baseline. Its echoes wait for that
    // read, so a message on its way is not retired against the copy from before.
    guard let id = followedBotId, openingBotId != id,
      conversationRefreshedAt.map({ now() - $0 >= .seconds(1.5) }) ?? true
    else { updateEcho(); return }
    replyWatch = nil
    appliedConversationTag = nil
    requestConversationRefresh()
  }
  func cover(_ shown: Bool) { chatCovers = max(0, chatCovers + (shown ? 1 : -1)) }
  func viewing(_ botId: String?) {
    // The same chat starts again under an account that loaded since it opened.
    guard botId != viewingBotId || botId != nil && presenceScope != scope else { return }
    if let previous = viewingBotId { reportPresence(previous, "left") }
    viewingBotId = botId
    presenceBeat?.cancel()
    presenceScope = scope
    guard let botId else { return }
    Task { await NotificationController.shared.removeDelivered(bots: [botId]) }
    // The server forgets a device 45 seconds after its last beat.
    presenceBeat = Task { [weak self] in
      while !Task.isCancelled {
        self?.reportPresence(botId, "active")
        try? await Task.sleep(for: .seconds(15))
      }
    }
  }
  /// The next chat can appear before this one disappears, so only the chat still on screen stops.
  func leave(_ botId: String) {
    if viewingBotId == botId { viewing(nil) }
  }
  /// The account changed: presence started for the last one ends without another word. The server records
  /// a presence report as a read for whoever sends it, so none goes out for the next account until its
  /// own chat appears.
  func endPresence() {
    presenceBeat?.cancel()
    presenceBeat = nil
    viewingBotId = nil
    presenceScope = nil
  }
  /// Reports for the account the chat was opened under only. A report already queued holds the client it
  /// was queued with, which a later sign-in retires.
  private func reportPresence(_ botId: String, _ state: String) {
    guard let api, !sessionExpired, let presenceScope, presenceScope == scope else { return }
    let report = ChatPresenceReport(client: NotificationController.shared.deviceId, state: state)
    // Presence is a hint, so a failed report stays quiet, as on the web. One goes at a time, so
    // leaving one chat can never land after arriving in the next.
    let previous = presenceReports
    presenceReports = Task {
      await previous?.value
      let _: EmptyResponse? = try? await api.write("/bots/\(APIClient.component(botId))/presence", report, method: "PUT")
    }
  }
  /// Where the person has read to in `botId`'s chat, with the client it was read under. Nil unless that chat is
  /// the one open now, so a message and a client from two accounts, or two chats, never meet in one place.
  /// Temporary `-inflight` streaming IDs are never recorded as a reading position.
  func readPlace(_ messageId: String, in botId: String) -> ReadPlace? {
    guard let id = TranscriptDividers.settledMessageId(messageId),
          let api, selectedBotId == botId, conversation?.botId == botId else { return nil }
    return ReadPlace(messageId: id, botId: botId, client: api, sessionId: conversationSessionId)
  }
  /// Keep only an ID, scoped to the server, member, assistant and conversation. While its `PUT` is
  /// unacknowledged it wins over older server responses; once acknowledged, the server's
  /// `readPosition` wins (including newer reads on other devices), with the synced local entry as
  /// fallback when a cached offline copy carries no server `readPosition`.
  func readingPosition(in botId: String) -> ReadPosition? {
    guard let chat = conversation, chat.botId == botId else { return nil }
    let local: ReadingPlace? = read(key(.readingPlace, botId))
    let validLocal: ReadPosition? = {
      guard let local, local.sessionId == chat.sessionId, local.savedAt.timeIntervalSinceNow > -7 * 86400,
            let messageId = TranscriptDividers.settledMessageId(local.messageId),
            chat.messages.contains(where: { $0.id == messageId }) || (chat.earlier ?? 0) > 0
      else { return nil }
      return ReadPosition(messageId: messageId)
    }()
    if let validLocal, local?.synced != true { return validLocal }
    if let serverId = TranscriptDividers.settledMessageId(chat.readPosition?.messageId) {
      return ReadPosition(messageId: serverId, scrollTop: chat.readPosition?.scrollTop)
    }
    return validLocal
  }
  /// Saves a place in its own chat, through its own client, whatever is open or signed in by now. The task ends
  /// once the position was saved or refused.
  @discardableResult func markRead(_ place: ReadPlace) -> Task<Void, Never> {
    guard let messageId = TranscriptDividers.settledMessageId(place.messageId) else { return Task {} }
    let storageKey = place.client === api ? key(.readingPlace, place.botId) : nil
    let saved: ReadingPlace?
    if let storageKey {
      let entry = ReadingPlace(sessionId: place.sessionId, messageId: messageId, savedAt: Date(), synced: false)
      save(entry, storageKey)
      saved = entry
    } else {
      saved = nil
    }
    return Task {
      let acknowledged: ReadPosition? = try? await place.client.write(
        "/bots/\(APIClient.component(place.botId))/read-position", ReadPosition(messageId: messageId), method: "PUT")
      // Acknowledge only the exact entry this request saved, and only for the same sign-in.
      guard let acknowledged, let storageKey, let saved,
            place.client === api, key(.readingPlace, place.botId) == storageKey,
            var current: ReadingPlace = read(storageKey),
            current.sessionId == saved.sessionId,
            current.messageId == saved.messageId,
            current.savedAt == saved.savedAt
      else { return }
      let next = ReadPosition(
        messageId: TranscriptDividers.settledMessageId(acknowledged.messageId) ?? messageId,
        scrollTop: acknowledged.scrollTop)
      if conversation?.botId == place.botId, conversation?.sessionId == place.sessionId,
         conversation?.readPosition != next {
        conversation?.readPosition = next
      }
      if conversationCache[place.botId]?.sessionId == place.sessionId,
         conversationCache[place.botId]?.readPosition != next {
        conversationCache[place.botId]?.readPosition = next
      }
      current.synced = true
      save(current, storageKey)
    }
  }
  /// `markRead` once the reader pauses. Cancelling it while it waits saves nothing.
  func markReadSoon(_ place: ReadPlace) -> Task<Void, Never> {
    Task {
      try? await readPause(.milliseconds(350))
      guard !Task.isCancelled else { return }
      await markRead(place).value
    }
  }
}

/// How far a person read in one chat, and the sign-in they read it under.
struct ReadPlace {
  var messageId: String
  var botId: String
  var client: APIClient
  var sessionId: String? = nil
}
private struct ReadingPlace: Codable {
  var sessionId: String?
  var messageId: String
  var savedAt: Date
  var synced: Bool?
}
