import Foundation
import WidgetKit

/// Whether any of this app's widgets is placed on a Home Screen, the Lock Screen, StandBy or Today
/// view. Reloading timelines wakes the widget extension and spends the app's WidgetKit budget, and a
/// background refresh that only feeds widgets wakes the whole app, so both wait for a widget to be
/// there. The answer is kept in memory and asked again at launch and on each return to the foreground.
@MainActor enum InstalledWidgets {
  /// The last answer. Yes until WidgetKit says otherwise, so a lookup that has not run or failed never
  /// leaves a widget showing old news.
  static var present = true
  /// Asks WidgetKit. Unit tests leave it unset, so the test host never queries the system.
  static var lookup: (@Sendable () async -> Bool)? =
    ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] == nil ? systemLookup : nil
  /// Tells WidgetKit the snapshot changed. Tests count the reloads instead.
  static var reload: @MainActor () -> Void = { WidgetCenter.shared.reloadAllTimelines() }
  static func refresh() async {
    guard let lookup else { return }
    present = await lookup()
  }
  /// Reloads widget timelines when a widget can show the change. Clearing the snapshot, as at sign-out,
  /// always reloads, so no widget keeps the last account's names however stale the answer is.
  static func reloadTimelines(clearing: Bool = false) {
    guard present || clearing else { return }
    reload()
  }
  /// Off the main actor: WidgetKit answers on a queue of its own, and a callback formed on the main
  /// actor would trap there under Swift 6's isolation checks. An error counts as a widget installed.
  nonisolated static func systemLookup() async -> Bool {
    await withCheckedContinuation { (continuation: CheckedContinuation<Bool, Never>) in
      WidgetCenter.shared.getCurrentConfigurations { result in
        switch result {
        case .success(let widgets): continuation.resume(returning: !widgets.isEmpty)
        case .failure: continuation.resume(returning: true)
        }
      }
    }
  }
}

extension WidgetSnapshot {
  /// What widgets and Apple Watch may show for this account: names, states, message previews,
  /// pending approval IDs, and active run IDs — never a sign-in token.
  init(
    bootstrap: Bootstrap,
    scope: String,
    at now: Date,
    activeRuns: [String: String] = [:]
  ) {
    let pinnedOrder = Dictionary(
      uniqueKeysWithValues: bootstrap.preferences.pinnedAssistants(bootstrap.bots).enumerated().map { ($1.id, $0) }
    )
    self.init(scope: scope, generatedAt: now, assistants: bootstrap.bots.map { bot in
      let working = bot.activity == .thinking || bot.activity == .working
      let pinnedRank = pinnedOrder[bot.id]
      return Assistant(
        id: bot.id, name: bot.name, activity: bot.activity.rawValue,
        lastMessage: bot.lastMessage.map { String($0.text.prefix(200)) },
        lastMessageAt: bot.lastMessage?.at.flatMap(ServerDate.parse),
        color: bot.avatar?.mode == .portrait ? nil : bot.avatar?.color, pinned: pinnedRank != nil,
        pinnedRank: pinnedRank,
        runId: working ? activeRuns[bot.id] : nil)
    })
  }
}
extension AppStore {
  /// Called whenever bootstrap changes. Signing out removes the snapshot. A roster `servedFromCache` marks,
  /// with the runtime not connected or a row `disconnected`, keeps the last good snapshot whole, with its real
  /// age: such a roster is unconfirmed, so an assistant it leaves out may not have left. A connected
  /// roster replaces the snapshot with a newer `generatedAt`, which a background read that started earlier
  /// cannot overwrite. Spotlight, Siri's assistant names, Quick Actions, Apple Watch, and notification
  /// sender pictures follow it.
  ///
  /// Each surface is handed only what changed for it (`publishedSurfaces`): Watch, Quick Actions,
  /// Spotlight, sender pictures and the notification extension's config skip a publish whose inputs
  /// for them are unchanged, as most polls are. A sign-out or account clear always goes through.
  func publishWidgetSnapshot(at now: Date = Date()) {
    // Frame 0 paints the saved roster these surfaces already show; the live bootstrap publishes.
    guard !hydratingBootSnapshot else { return }
    let next: WidgetSnapshot?
    if let bootstrap, !sessionExpired, !signingIn {
      guard let scope else { return }
      if !bootstrap.connection.connected || rosterFromCache {
        // Only this account's snapshot is kept. Signing in as somebody else must clear the previous
        // person's names and previews even while the runtime is not connected.
        if WidgetSnapshotStore.read(from: widgetSnapshotURL)?.scope != scope {
          if WidgetSnapshotStore.write(nil, to: widgetSnapshotURL) { WidgetCenter.shared.reloadAllTimelines() }
          RoutineSnapshotStore.write(nil)
          publishedSurfaces = PublishedSurfaces()
          WatchBridge.shared.sync(nil)
          QuickActions.sync(nil)
          syncSystemSearch(nil)
          syncSenderAvatars(nil)
        }
        clearOtherAccountPrefetch(bootstrap)
        return
      }
      var runs: [String: String] = [:]
      for (cachedBotId, cached) in conversationCache {
        if let runId = cached.activity.runId, !runId.isEmpty {
          runs[cachedBotId] = runId
        }
      }
      if let open = conversation {
        if let runId = open.activity.runId, !runId.isEmpty {
          runs[open.botId] = runId
        }
      }
      next = WidgetSnapshot(bootstrap: bootstrap, scope: scope, at: now, activeRuns: runs)
    } else {
      next = nil
    }
    // The file is written either way: Siri, Shortcuts, Controls and the Watch's refresh read it too.
    // Only the timelines wait for a widget, and a sign-out clear reloads them regardless.
    if WidgetSnapshotStore.write(next, to: widgetSnapshotURL) { InstalledWidgets.reloadTimelines(clearing: next == nil) }
    if next == nil {
      RoutineSnapshotStore.write(nil)
      // Every surface below clears now, and is given the next account's state in full.
      publishedSurfaces = PublishedSurfaces()
    }
    WatchBridge.shared.sync(next)
    QuickActions.sync(next == nil ? nil : bootstrap)
    syncSystemSearch(next)
    syncSenderAvatars(next == nil ? nil : bootstrap)
    syncNotificationPrefetch(next == nil ? nil : bootstrap)
    if let next {
      let targetScope = next.scope
      let assistants = next.assistants
      let startEpoch = CriticalAlarmManager.shared.currentEpoch
      Task {
        guard self.scope == targetScope else { return }
        await CriticalAlarmManager.shared.escalateWaitingBatch(
          assistants,
          scope: targetScope,
          expectedEpoch: startEpoch
        )
      }
    }
  }
  /// Publishes non-secret routine metadata for Shortcuts (`TryOnceIntent`), Core Spotlight, and
  /// opt-in AlarmKit escalations.
  func publishRoutinesSnapshot(_ routines: [Routine]) {
    guard let scope = publishableScope, let bootstrap else { return }
    let names = Dictionary(bootstrap.bots.map { ($0.id, $0.name) }, uniquingKeysWith: { first, _ in first })
    let items = routines.map {
      RoutineSnapshot.Item(id: $0.id, botId: $0.botId, botName: names[$0.botId] ?? "Assistant", name: $0.name, enabled: $0.enabled)
    }
    RoutineSnapshotStore.write(RoutineSnapshot(scope: scope, updatedAt: Date(), routines: items))
    if spotlight?.syncRoutines(routines, scope: scope) == true {
      WildBotsShortcuts.updateAppShortcutParameters()
    }
    let targetScope = scope
    let startEpoch = CriticalAlarmManager.shared.currentEpoch
    Task {
      guard self.publishableScope == targetScope else { return }
      await CriticalAlarmManager.shared.reconcile(
        routines: routines,
        scope: targetScope,
        expectedEpoch: startEpoch
      )
    }
  }
  /// Publishes saved-item titles to Core Spotlight only when the request's scope and credential
  /// are still active (never after sign-out or session expiry).
  func publishSavedSpotlight(_ items: [SavedItem], expectedScope: String?, expectedToken: String?) {
    guard let activeScope = publishableScope,
      activeScope == expectedScope,
      api?.token == expectedToken
    else { return }
    spotlight?.syncSaved(items, scope: activeScope)
  }
  /// Refreshes account routines on foreground/launch when opt-in AlarmKit escalation is enabled so
  /// recurring or paused/deleted routines reconcile without requiring the user to open Routine settings.
  /// Launch, returning to the foreground and an account change each ask; asks that overlap for the
  /// same account and sign-in share one read.
  func refreshRoutinesForAlarms() async {
    guard let scope = publishableScope, let api, supports(.routines), CriticalAlarmManager.shared.isEnabled(for: scope) else { return }
    if let running = routineAlarmRefresh, running.scope == scope, running.api === api {
      await running.task.value
      return
    }
    let task = Task { await self.readRoutinesForAlarms(scope: scope, api: api) }
    routineAlarmRefresh = (scope, api, task)
    await task.value
    if routineAlarmRefresh?.task == task { routineAlarmRefresh = nil }
  }
  private func readRoutinesForAlarms(scope: String, api: APIClient) async {
    let startScope = scope
    let startedToken = api.token
    do {
      let routines: [Routine] = try await api.get("/routines")
      guard self.publishableScope == startScope, self.api === api, api.token == startedToken else { return }
      publishRoutinesSnapshot(routines)
    } catch {
      handleSessionExpiryIfCurrent(error, client: api, token: startedToken)
    }
  }
  private func syncSystemSearch(_ snapshot: WidgetSnapshot?) {
    guard let spotlight else { return }
    guard let snapshot else {
      publishedSurfaces.spotlight = nil
      if spotlight.sync(nil) { WildBotsShortcuts.updateAppShortcutParameters() }
      return
    }
    let names = PublishedSurfaces.Names(
      scope: snapshot.scope,
      names: Dictionary(snapshot.assistants.map { ($0.id, $0.name) }, uniquingKeysWith: { first, _ in first }))
    guard names != publishedSurfaces.spotlight else { return }
    let changed = spotlight.sync(snapshot)
    // Settled only once Spotlight had nothing left to change, so a write that fails is tried again.
    publishedSurfaces.spotlight = changed ? nil : names
    if changed { WildBotsShortcuts.updateAppShortcutParameters() }
  }
}

/// What each system surface was last given by `publishWidgetSnapshot`, so a poll that changes
/// nothing a surface shows costs it nothing: no JSON, `UserDefaults`, file or SpringBoard work on
/// the main actor. Cleared whenever a surface is cleared, and per surface when its store changes.
struct PublishedSurfaces: Equatable {
  /// Spotlight lists assistant names per account, so their activity and previews are not its news.
  struct Names: Equatable {
    var scope: String
    var names: [String: String]
  }
  /// A sender picture follows an assistant's name and avatar only.
  struct Avatar: Equatable {
    var id: String
    var name: String
    var avatar: AvatarConfig?
  }
  struct Avatars: Equatable {
    var root: URL?
    var account: String?
    var bots: [Avatar]
  }
  var spotlight: Names?
  var avatars: Avatars?
  var prefetch: NotificationPrefetchConfig?
}
