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

/// Scoped in-memory cache of active run IDs and pending confirmation IDs fetched asynchronously
/// to enrich lean bootstrap snapshots in the foreground app. Never stores tokens and is cleared on
/// sign-out or account change.
@MainActor enum WidgetSyncCache {
  /// Automatic foreground live-metadata HTTP fetches are disabled under XCTest by default so
  /// unrelated unit tests using fake servers do not receive unsolicited background requests.
  static var autoRefreshEnabled: Bool =
    ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] == nil
  private static var cachedScope: String?
  private static var metadata = WidgetLiveMetadata()
  private static var inFlightScope: String?
  private static var lastFetchedAt: Date?
  /// Run IDs the chat cache still holds for turns that are over. The cache keeps them, because Retry
  /// derives a failed turn's request ID from its run ID, so widgets ignore them here instead.
  private static var endedScope: String?
  private static var endedRuns: [String: Set<String>] = [:]
  private static let cooldown: TimeInterval = 10

  static func clear() {
    cachedScope = nil
    metadata = WidgetLiveMetadata()
    inFlightScope = nil
    lastFetchedAt = nil
    endedScope = nil
    endedRuns = [:]
  }

  static func noteEnded(runId: String?, botId: String, scope: String) {
    guard let runId, !runId.isEmpty else { return }
    if endedScope != scope { endedScope = scope; endedRuns = [:] }
    endedRuns[botId, default: []].insert(runId)
  }

  static func hasEnded(runId: String, botId: String, scope: String) -> Bool {
    endedScope == scope && endedRuns[botId]?.contains(runId) == true
  }

  static func value(for scope: String) -> WidgetLiveMetadata? {
    cachedScope == scope ? metadata : nil
  }

  static func store(_ value: WidgetLiveMetadata, for scope: String, at now: Date = Date()) {
    cachedScope = scope
    metadata = value
    lastFetchedAt = now
    // A run the server now calls active has not ended, whatever an earlier roster said.
    if endedScope == scope {
      for (botId, runId) in value.activeRuns { endedRuns[botId]?.remove(runId) }
    }
  }

  /// Drops cached `activeRuns` for bots that are no longer working or thinking so stale run IDs
  /// cannot survive an idle transition and block fetching the next run.
  static func pruneInactive(for bots: [Bot], scope: String) {
    guard cachedScope == scope else { return }
    let activeIds = Set(
      bots.filter { $0.activity == .thinking || $0.activity == .working }.map(\.id)
    )
    metadata.activeRuns = metadata.activeRuns.filter { activeIds.contains($0.key) }
  }

  static func isCooldownElapsed(for scope: String, at now: Date) -> Bool {
    guard cachedScope == scope, let lastFetchedAt else { return true }
    return now.timeIntervalSince(lastFetchedAt) >= cooldown
  }

  static func beginFetch(for scope: String, at now: Date) -> Bool {
    if cachedScope != scope {
      cachedScope = scope
      metadata = WidgetLiveMetadata()
      lastFetchedAt = nil
    }
    guard inFlightScope != scope else { return false }
    if let lastFetchedAt, now.timeIntervalSince(lastFetchedAt) < cooldown { return false }
    inFlightScope = scope
    return true
  }

  static func endFetch(for scope: String) {
    if inFlightScope == scope { inFlightScope = nil }
  }
}

extension WidgetSnapshot {
  /// What widgets and Apple Watch may show for this account: names, states, message previews,
  /// pending approval IDs, and active run IDs — never a sign-in token.
  init(
    bootstrap: Bootstrap,
    scope: String,
    at now: Date,
    activeRuns: [String: String] = [:],
    pendingApprovals: [String: String] = [:],
    approvalTitles: [String: String] = [:]
  ) {
    let pinnedOrder = Dictionary(
      uniqueKeysWithValues: bootstrap.preferences.pinnedAssistants(bootstrap.bots).enumerated().map { ($1.id, $0) }
    )
    self.init(scope: scope, generatedAt: now, assistants: bootstrap.bots.map { bot in
      let working = bot.activity == .thinking || bot.activity == .working
      let pinnedRank = pinnedOrder[bot.id]
      let approvalId = pendingApprovals[bot.id].flatMap { $0.isEmpty ? nil : $0 }
      let runId = working ? activeRuns[bot.id].flatMap { $0.isEmpty ? nil : $0 } : nil
      return Assistant(
        id: bot.id, name: bot.name, activity: bot.activity.rawValue,
        lastMessage: bot.lastMessage.map { String($0.text.prefix(200)) },
        lastMessageAt: bot.lastMessage?.at.flatMap(ServerDate.parse),
        color: bot.avatar?.mode == .portrait ? nil : bot.avatar?.color, pinned: pinnedRank != nil,
        pinnedRank: pinnedRank,
        approvalId: approvalId,
        runId: runId,
        approvalTitle: approvalId.flatMap { approvalTitles[$0] }.map { String($0.prefix(200)) },
        shared: bot.shared)
    })
  }
}
extension WidgetSnapshotStore {
  /// Marks what an unconfirmed roster could not vouch for in the stored snapshot, keeping its age.
  /// Returns the marked snapshot when that changed anything.
  static func markUnchecked(by bootstrap: Bootstrap, at url: URL?) -> WidgetSnapshot? {
    guard let stored = read(from: url) else { return nil }
    let marked = stored.marking(unchecked: bootstrap.connection.connected
      ? Set(bootstrap.bots.filter { $0.activity == .disconnected }.map(\.id)) : nil)
    guard marked != stored, write(marked, to: url) else { return nil }
    return marked
  }
}
extension AppStore {
  /// Called whenever bootstrap changes. Signing out removes the snapshot. A roster `servedFromCache` marks,
  /// with the runtime not connected or a row `disconnected`, keeps the last good snapshot whole, with its real
  /// age, marking what it could not check: such a roster is unconfirmed, so an assistant it leaves out may not
  /// have left. A connected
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
          WidgetSyncCache.clear()
          RoutineSnapshotStore.write(nil)
          publishedSurfaces = PublishedSurfaces()
          WatchBridge.shared.sync(nil)
          QuickActions.sync(nil)
          syncSystemSearch(nil)
          syncSenderAvatars(nil)
        } else {
          markUnchecked(by: bootstrap)
        }
        clearOtherAccountPrefetch(bootstrap)
        return
      }
      WidgetSyncCache.pruneInactive(for: bootstrap.bots, scope: scope)
      // A waiting or blocked turn is only paused, and a disconnected one is unconfirmed.
      for bot in bootstrap.bots where [.idle, .done, .failed, .interrupted].contains(bot.activity) {
        WidgetSyncCache.noteEnded(runId: conversationCache[bot.id]?.activity.runId, botId: bot.id, scope: scope)
      }
      let merged = widgetLiveMetadata(for: scope, bootstrap: bootstrap)
      next = WidgetSnapshot(
        bootstrap: bootstrap,
        scope: scope,
        at: now,
        activeRuns: merged.activeRuns,
        pendingApprovals: merged.pendingApprovals,
        approvalTitles: merged.approvalTitles
      )
    } else {
      WidgetSyncCache.clear()
      next = nil
    }
    // The file is written either way: Siri, Shortcuts, Controls and the Watch's refresh read it too.
    // Only the timelines wait for a widget, and a sign-out clear reloads them regardless.
    if WidgetSnapshotStore.write(next, to: widgetSnapshotURL) { InstalledWidgets.reloadTimelines(clearing: next == nil) }
    if let next, let bootstrap {
      refreshWidgetLiveMetadataIfNeeded(bootstrap: bootstrap, snapshot: next, scope: next.scope, at: now)
      LiveActivityController.shared.rosterDidUpdate(bootstrap.bots, scope: next.scope)
    }
    if next == nil {
      RoutineSnapshotStore.write(nil)
      LiveActivityController.shared.clearRosterActivities()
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
  /// An unconfirmed roster keeps the snapshot and its age, but the widgets, Watch and Siri must not
  /// go on saying all is well for an assistant it could not check.
  private func markUnchecked(by bootstrap: Bootstrap) {
    guard let marked = WidgetSnapshotStore.markUnchecked(by: bootstrap, at: widgetSnapshotURL) else { return }
    InstalledWidgets.reloadTimelines()
    WatchBridge.shared.sync(marked)
  }
  /// Merges `conversationCache` (lowest precedence), freshly fetched `WidgetSyncCache` metadata,
  /// and the live open `conversation` (highest precedence). Active run IDs are retained only for
  /// bots currently working or thinking.
  private func widgetLiveMetadata(for scope: String, bootstrap: Bootstrap) -> WidgetLiveMetadata {
    var result = WidgetLiveMetadata()
    for (cachedBotId, cached) in conversationCache {
      if let runId = cached.activity.runId, !runId.isEmpty,
        !WidgetSyncCache.hasEnded(runId: runId, botId: cachedBotId, scope: scope)
      {
        result.activeRuns[cachedBotId] = runId
      }
      if let confirmations = cached.confirmations {
        for item in confirmations { result.approvalTitles[item.id] = item.title }
        if let pending = confirmations.first(where: { $0.status == "pending" && !$0.id.isEmpty }) {
          result.pendingApprovals[cachedBotId] = pending.id
        } else {
          result.pendingApprovals.removeValue(forKey: cachedBotId)
        }
      }
    }
    if let fresh = WidgetSyncCache.value(for: scope) {
      result.approvalTitles.merge(fresh.approvalTitles) { _, new in new }
      for (botId, runId) in fresh.activeRuns where !runId.isEmpty {
        result.activeRuns[botId] = runId
      }
      // Fresh server confirmations override stale cached conversation entries.
      for bot in bootstrap.bots {
        if let approvalId = fresh.pendingApprovals[bot.id], !approvalId.isEmpty {
          result.pendingApprovals[bot.id] = approvalId
        } else {
          result.pendingApprovals.removeValue(forKey: bot.id)
        }
      }
    }
    if let open = conversation {
      if let runId = open.activity.runId, !runId.isEmpty {
        if !WidgetSyncCache.hasEnded(runId: runId, botId: open.botId, scope: scope) {
          result.activeRuns[open.botId] = runId
        }
      } else {
        result.activeRuns.removeValue(forKey: open.botId)
      }
      if let confirmations = open.confirmations {
        for item in confirmations { result.approvalTitles[item.id] = item.title }
        if let pending = confirmations.first(where: { $0.status == "pending" && !$0.id.isEmpty }) {
          result.pendingApprovals[open.botId] = pending.id
        } else {
          result.pendingApprovals.removeValue(forKey: open.botId)
        }
      }
    }
    let activeIds = Set(
      bootstrap.bots.filter { $0.activity == .thinking || $0.activity == .working }.map(\.id)
    )
    result.activeRuns = result.activeRuns.filter { activeIds.contains($0.key) }
    return result
  }
  /// Fetches fresh `runId` and pending confirmation `approvalId` values for working and waiting bots,
  /// at most once per cooldown, without stalling synchronous publishes. Only a widget, a Watch or
  /// Critical Alarms use them, so with none of those (`BackgroundRefresh.wanted`) nothing is read. The
  /// open chat already holds its own run ID, so that conversation is not read again.
  private func refreshWidgetLiveMetadataIfNeeded(
    bootstrap: Bootstrap,
    snapshot: WidgetSnapshot,
    scope: String,
    at now: Date
  ) {
    guard WidgetSyncCache.autoRefreshEnabled, BackgroundRefresh.wanted,
      let api, let token = api.token, !sessionExpired, !signingIn,
      snapshot.assistants.contains(where: { $0.isWorking || $0.needsAttention }),
      WidgetSyncCache.beginFetch(for: scope, at: now)
    else { return }
    let openRun = conversation.flatMap { open in (open.activity.runId?.isEmpty ?? true) ? nil : open.botId }
    let targetScope = scope
    let startedAPI = api
    let startedToken = token
    let prior = WidgetSnapshotStore.read(from: widgetSnapshotURL)
    let priorForScope = prior?.scope == targetScope ? prior : snapshot
    Task { @MainActor [weak self] in
      defer { WidgetSyncCache.endFetch(for: targetScope) }
      let fetched = await BackgroundRefresh.fetchLiveMetadata(
        for: bootstrap,
        using: startedAPI,
        prior: priorForScope,
        scope: targetScope,
        runKnown: openRun
      )
      guard let self else { return }
      if let expired = fetched.sessionExpired {
        self.handleSessionExpiryIfCurrent(expired, client: startedAPI, token: startedToken)
        return
      }
      guard self.scope == targetScope,
        self.api === startedAPI,
        startedAPI.token == startedToken,
        !self.sessionExpired,
        !self.signingIn,
        let currentBootstrap = self.bootstrap,
        currentBootstrap.connection.connected,
        !self.rosterFromCache
      else { return }
      let before = WidgetSyncCache.value(for: targetScope)
      WidgetSyncCache.store(fetched.metadata, for: targetScope, at: now)
      WidgetSyncCache.pruneInactive(for: currentBootstrap.bots, scope: targetScope)
      guard before != WidgetSyncCache.value(for: targetScope) else { return }
      let merged = self.widgetLiveMetadata(for: targetScope, bootstrap: currentBootstrap)
      let enriched = WidgetSnapshot(
        bootstrap: currentBootstrap,
        scope: targetScope,
        at: Date(),
        activeRuns: merged.activeRuns,
        pendingApprovals: merged.pendingApprovals,
        approvalTitles: merged.approvalTitles
      )
      guard enriched.assistants != snapshot.assistants else { return }
      if WidgetSnapshotStore.write(enriched, to: self.widgetSnapshotURL) {
        InstalledWidgets.reloadTimelines()
      }
      WatchBridge.shared.sync(enriched)
      let startEpoch = CriticalAlarmManager.shared.currentEpoch
      await CriticalAlarmManager.shared.escalateWaitingBatch(
        enriched.assistants,
        scope: targetScope,
        expectedEpoch: startEpoch
      )
    }
  }
  /// How old the saved routine list may get before the app reads it again.
  static let routineListAge: TimeInterval = 15 * 60

  /// Publishes non-secret routine metadata for Shortcuts (`TryOnceIntent`), Core Spotlight, and
  /// opt-in AlarmKit escalations.
  func publishRoutinesSnapshot(_ routines: [Routine]) {
    guard let scope = publishableScope, let bootstrap else { return }
    let names = Dictionary(bootstrap.bots.map { ($0.id, $0.name) }, uniquingKeysWith: { first, _ in first })
    let snapshot = RoutineSnapshot(scope: scope, routines: routines, names: names)
    let location = RoutineEntityQuery.snapshotURL
    let listChanged = RoutineSnapshotStore.read(from: location)?.routines != snapshot.routines
    RoutineSnapshotStore.write(snapshot, to: location)
    if spotlight?.syncRoutines(routines, scope: scope) == true || listChanged {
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
  /// Keeps the routines Shortcuts and Siri offer, and opt-in AlarmKit escalations, current without anyone
  /// opening Automations: reads when the saved list is missing, another account's or old, and always while
  /// Critical Alarms are on, so paused and deleted routines reconcile. Launch, returning to the foreground,
  /// signing in and an account change each ask; asks that overlap for the same account and sign-in share
  /// one read.
  func refreshSavedRoutines(now: Date = Date()) async {
    guard let scope = publishableScope, let api, supports(.routines) else { return }
    if !CriticalAlarmManager.shared.isEnabled(for: scope),
      let saved = RoutineSnapshotStore.read(from: RoutineEntityQuery.snapshotURL), saved.scope == scope,
      now.timeIntervalSince(saved.updatedAt) < Self.routineListAge
    { return }
    if let running = routineAlarmRefresh, running.scope == scope, running.api === api {
      await running.task.value
      return
    }
    let task = Task { await self.readSavedRoutines(scope: scope, api: api) }
    routineAlarmRefresh = (scope, api, task)
    await task.value
    if routineAlarmRefresh?.task == task { routineAlarmRefresh = nil }
  }
  private func readSavedRoutines(scope: String, api: APIClient) async {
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

extension RoutineSnapshot {
  init(scope: String, routines: [Routine], names: [String: String], updatedAt: Date = Date()) {
    self.init(
      scope: scope,
      updatedAt: updatedAt,
      routines: routines.map {
        Item(id: $0.id, botId: $0.botId, botName: names[$0.botId] ?? "Assistant", name: $0.name, enabled: $0.enabled)
      }
    )
  }
}
