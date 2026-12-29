import Foundation
import Observation
import XCTest
@testable import AgentInterface

extension AppStore {
  /// Every property of the store that views can observe, by name. `testTheObservedListNamesEveryTrackedProperty`
  /// keeps it complete, so a new property is either counted here or deliberately `@ObservationIgnored`.
  static var observedForTests: [String: PartialKeyPath<AppStore>] {
    [
      "host": \.host, "api": \.api, "bootstrap": \.bootstrap, "colorScheme": \.colorScheme, "scope": \.scope, "additions": \.additions,
      "haptic": \.haptic, "keyboardCommand": \.keyboardCommand, "searchFocusPending": \.searchFocusPending,
      "conversation": \.conversation, "transcript": \.transcript, "turns": \.turns, "replyFiles": \.replyFiles, "draftRevisions": \.draftRevisions, "echoes": \.echoes, "ownRows": \.ownRows,
      "selectedBotId": \.selectedBotId, "routineResult": \.routineResult, "todayRequest": \.todayRequest, "searchRequest": \.searchRequest, "savedRequest": \.savedRequest, "savedItemRequest": \.savedItemRequest, "automationsRequest": \.automationsRequest, "outputsRequest": \.outputsRequest, "listsRequest": \.listsRequest, "modelAccountsRequested": \.modelAccountsRequested, "openGroupRoomId": \.openGroupRoomId, "listenRequest": \.listenRequest, "focus": \.focus,
      "draft": \.draft, "draftReady": \.draftReady, "submissions": \.submissions, "brainDumpDrafts": \.brainDumpDrafts,
      "error": \.error, "notice": \.notice, "leftBotId": \.leftBotId, "signingIn": \.signingIn, "loading": \.loading,
      "appUnavailable": \.appUnavailable, "interruptionReviewed": \.interruptionReviewed,
      "authConfig": \.authConfig, "restoring": \.restoring, "sessionExpired": \.sessionExpired,
      "conversationRequest": \.conversationRequest, "preferencesSync": \.preferencesSync,
      "preferencesNotice": \.preferencesNotice, "groupCatalog": \.groupCatalog, "groupNoticeScope": \.groupNoticeScope, "homeRequest": \.homeRequest,
      "deviceNotifications": \.deviceNotifications, "openedFile": \.openedFile, "computerStatus": \.computerStatus,
      "replyAnnouncement": \.replyAnnouncement, "offlineSavedAt": \.offlineSavedAt, "cachedChats": \.cachedChats,
      "earlierFileCache": \.earlierFileCache, "loadingEarlierFiles": \.loadingEarlierFiles,
      "earlierFilesFailure": \.earlierFilesFailure, "loadingEarlier": \.loadingEarlier,
      "conversationScreens": \.conversationScreens, "chatCovers": \.chatCovers,
      "connectionError": \.connectionError, "activity": \.activity,
      // The connection's state: the open chat's failed read, the device's network, the two outages and home's activity.
      "readFailedFor": \.readFailedFor, "deviceOffline": \.deviceOffline, "appOutage": \.appOutage,
      "chatOutage": \.chatOutage, "listedActivity": \.listedActivity, "unconfirmedDepartures": \.unconfirmedDepartures,
      "readHere": \.readHere, "openComputer": \.openComputer, "openTerminal": \.openTerminal,
      // Transcript entry points (I1): Retry, opening at a message, and the attention scroll.
      "retryAttempt": \.retryAttempt, "focusedMessage": \.focusedMessage, "attentionScrollRequest": \.attentionScrollRequest,
      // Subscription limits and credits in the profile menu.
      "accountUsage": \.accountUsage,
      // Narrow reads of the open conversation, so a streamed reply re-renders only the transcript.
      "waitingPlaceholder": \.waitingPlaceholder, "pendingDecisionCount": \.pendingDecisionCount,
      "lastVisibleMessageId": \.lastVisibleMessageId, "hasConversation": \.hasConversation,
      "conversationBotId": \.conversationBotId, "earlierCount": \.earlierCount,
      "conversationSessionId": \.conversationSessionId, "lastMessageId": \.lastMessageId,
      "transcriptIsEmpty": \.transcriptIsEmpty, "transcriptMessageCount": \.transcriptMessageCount,
      "attention": \.attention, "confirmations": \.confirmations,
      // The queue panel reads again when this rises.
      "queueNotices": \.queueNotices,
      // The launch screen waits on this until the device is first unlocked.
      "awaitingUnlock": \.awaitingUnlock,
    ]
  }
  /// The names of the stored properties the Observation macro tracks, read from the backing storage it generates.
  static func trackedPropertyNames(of store: AppStore) -> Set<String> {
    Set(Mirror(reflecting: store).children.compactMap(\.label).filter { $0.hasPrefix("_") && !$0.hasPrefix("_$") }.map { String($0.dropFirst()) })
  }
}

/// How often each observed property of the store changed while `body` ran, as SwiftUI would see it.
/// Each property is tracked on its own and re-armed after every change, so three assignments count three.
@MainActor func observedChanges(of store: AppStore, during body: () async throws -> Void) async rethrows -> [String: Int] {
  /// Observation calls back from the setter, on the main actor here; the lock keeps the log safe regardless.
  final class Log: @unchecked Sendable {
    private let lock = NSLock()
    private var counts: [String: Int] = [:]
    private var recording = true
    var active: Bool {
      get { lock.withLock { recording } }
      set { lock.withLock { recording = newValue } }
    }
    func record(_ name: String) { lock.withLock { counts[name, default: 0] += 1 } }
    var value: [String: Int] { lock.withLock { counts } }
  }
  let log = Log()
  for name in AppStore.observedForTests.keys { arm(store, name, { log.record($0) }, while: { log.active }) }
  try await body()
  log.active = false
  return log.value
}
/// Key paths are not Sendable, so the change handler re-arms by name.
@MainActor private func arm(_ store: AppStore, _ name: String, _ record: @escaping @Sendable (String) -> Void,
  while active: @escaping @Sendable () -> Bool) {
  guard let path = AppStore.observedForTests[name] else { return }
  withObservationTracking { _ = store[keyPath: path] } onChange: {
    guard active() else { return }
    record(name)
    MainActor.assumeIsolated { arm(store, name, record, while: active) }
  }
}
