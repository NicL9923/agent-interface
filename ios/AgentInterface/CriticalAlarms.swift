import AppIntents
import Foundation
import SwiftUI
#if canImport(AlarmKit)
  import AlarmKit
#endif

/// Authorization status for opt-in critical alert alarms (AlarmKit on iOS 26+).
enum CriticalAlarmAuthorization: Equatable, Sendable {
  case unavailable
  case notDetermined
  case denied
  case authorized
}

/// Descriptor for an opt-in WildBots alarm escalation.
struct CriticalAlarmRequest: Equatable, Sendable {
  var id: UUID
  var title: String
  var botId: String
  var routineId: String?
  var scope: String
  var fireDate: Date?
}

/// Injectable AlarmKit boundary so unit tests verify opt-in defaults, deduping, account scoping,
/// and sign-out cancellation without scheduling real system alarms.
@MainActor protocol CriticalAlarmBackend {
  var isSupported: Bool { get }
  func authorizationState() -> CriticalAlarmAuthorization
  func requestAuthorization() async -> CriticalAlarmAuthorization
  func schedule(_ request: CriticalAlarmRequest) async throws
  func cancel(id: UUID)
  func currentAlarmIds() -> Set<UUID>
}

extension CriticalAlarmBackend {
  func currentAlarmIds() -> Set<UUID> { [] }
}

#if canImport(AlarmKit)
  @available(iOS 26.0, *)
  struct WildBotsAlarmMetadata: AlarmMetadata {
    var botId: String
    var routineId: String?
    var title: String
    var scope: String
  }

  /// Opens the assistant or routine in WildBots when the user taps Open on an escalated alarm.
  @available(iOS 26.0, *)
  struct OpenCriticalAlarmIntent: LiveActivityIntent {
    static var title: LocalizedStringResource { "Open in WildBots" }
    static var isDiscoverable: Bool { false }
    static var openAppWhenRun: Bool { true }
    @Parameter(title: "Assistant") var botId: String
    @Parameter(title: "Routine") var routineId: String?
    init() {}
    init(botId: String, routineId: String? = nil) {
      self.botId = botId
      self.routineId = routineId
    }
    @MainActor func perform() async throws -> some IntentResult {
      let url = routineId.map { DeepLink.routine(botId: botId, routineId: $0) } ?? DeepLink.bot(botId)
      await IntentLinks.open(url)
      return .result()
    }
  }
#endif

@MainActor struct SystemCriticalAlarmBackend: CriticalAlarmBackend {
  var isSupported: Bool {
    #if canImport(AlarmKit)
      if #available(iOS 26.0, *) { return true }
    #endif
    return false
  }

  func authorizationState() -> CriticalAlarmAuthorization {
    #if canImport(AlarmKit)
      if #available(iOS 26.0, *) {
        switch AlarmManager.shared.authorizationState {
        case .notDetermined: return .notDetermined
        case .denied: return .denied
        case .authorized: return .authorized
        @unknown default: return .unavailable
        }
      }
    #endif
    return .unavailable
  }

  func requestAuthorization() async -> CriticalAlarmAuthorization {
    #if canImport(AlarmKit)
      if #available(iOS 26.0, *) {
        do {
          switch try await AlarmManager.shared.requestAuthorization() {
          case .authorized: return .authorized
          case .denied: return .denied
          case .notDetermined: return .notDetermined
          @unknown default: return .unavailable
          }
        } catch {
          return .denied
        }
      }
    #endif
    return .unavailable
  }

  func schedule(_ request: CriticalAlarmRequest) async throws {
    #if canImport(AlarmKit)
      guard #available(iOS 26.0, *) else { return }
      let openButton = AlarmButton(text: "Open", textColor: .white, systemImageName: "arrow.up.forward.app")
      let alert: AlarmPresentation.Alert
      if #available(iOS 26.1, *) {
        alert = AlarmPresentation.Alert(
          title: LocalizedStringResource(stringLiteral: request.title),
          secondaryButton: openButton,
          secondaryButtonBehavior: .custom
        )
      } else {
        let stopButton = AlarmButton(text: "Dismiss", textColor: .white, systemImageName: "xmark")
        alert = AlarmPresentation.Alert(
          title: LocalizedStringResource(stringLiteral: request.title),
          stopButton: stopButton,
          secondaryButton: openButton,
          secondaryButtonBehavior: .custom
        )
      }
      let presentation = AlarmPresentation(alert: alert)
      let metadata = WildBotsAlarmMetadata(botId: request.botId, routineId: request.routineId, title: request.title, scope: request.scope)
      let attributes = AlarmAttributes(presentation: presentation, metadata: metadata, tintColor: Palette.accent)
      let openIntent = OpenCriticalAlarmIntent(botId: request.botId, routineId: request.routineId)
      let config: AlarmManager.AlarmConfiguration<WildBotsAlarmMetadata>
      if let fireDate = request.fireDate, fireDate > Date().addingTimeInterval(2) {
        config = .alarm(schedule: .fixed(fireDate), attributes: attributes, secondaryIntent: openIntent)
      } else {
        config = .timer(duration: 1, attributes: attributes, secondaryIntent: openIntent)
      }
      _ = try await AlarmManager.shared.schedule(id: request.id, configuration: config)
    #endif
  }

  func cancel(id: UUID) {
    #if canImport(AlarmKit)
      guard #available(iOS 26.0, *) else { return }
      try? AlarmManager.shared.cancel(id: id)
    #endif
  }

  func currentAlarmIds() -> Set<UUID> {
    #if canImport(AlarmKit)
      guard #available(iOS 26.0, *) else { return [] }
      return Set(((try? AlarmManager.shared.alarms) ?? []).map(\.id))
    #else
      return []
    #endif
  }
}

/// Manages strictly opt-in AlarmKit escalations for critical routine or waiting alerts on iOS 26+.
/// Never enabled by default: the user must enable critical alarms in Settings AND explicitly mark
/// specific routines or assistants as alarm-worthy.
/// Persists owned alarm IDs across launches and guards every async schedule with a monotonic epoch
/// so opt-out, sign-out, or concurrent schedules can never leak an orphaned system alarm.
@MainActor @Observable final class CriticalAlarmManager {
  static let shared = CriticalAlarmManager()

  private(set) var preferenceVersion = 0
  private(set) var authorization: CriticalAlarmAuthorization = .notDetermined
  private(set) var scheduledIds: [String: UUID] = [:]

  @ObservationIgnored var backend: CriticalAlarmBackend
  @ObservationIgnored var defaults: UserDefaults
  @ObservationIgnored private var escalatedKeys: Set<String> = []
  /// Monotonic epoch bumped on `cancelAll()` so an in-flight `schedule()` cancels itself if it finishes late.
  @ObservationIgnored private var epoch: UInt64 = 0
  /// Per-eventKey generation so concurrent schedules for the same key never clobber or orphan each other.
  @ObservationIgnored private var keyGeneration: [String: UInt64] = [:]

  private static let ownedStorageKey = "native.criticalAlarms.owned"
  private static let escalatedStorageKey = "native.criticalAlarms.escalated"
  private static let escalatedPerScopeLimit = 200
  private struct OwnedEntry: Codable {
    var scope: String
    var id: UUID
  }

  init(backend: CriticalAlarmBackend = SystemCriticalAlarmBackend(), defaults: UserDefaults = .standard) {
    self.backend = backend
    self.defaults = defaults
    self.authorization = backend.authorizationState()
    loadPersistedIds()
    loadPersistedEscalatedKeys()
  }

  var isSupported: Bool { backend.isSupported }

  private static func masterKey(_ scope: String) -> String { "native.\(scope).alarmKit.enabled" }
  private static func routinesKey(_ scope: String) -> String { "native.\(scope).alarmKit.routines" }
  private static func botsKey(_ scope: String) -> String { "native.\(scope).alarmKit.bots" }

  private func loadPersistedOwned() -> [String: OwnedEntry] {
    guard let data = defaults.data(forKey: Self.ownedStorageKey),
      let decoded = try? JSONDecoder().decode([String: OwnedEntry].self, from: data)
    else { return [:] }
    return decoded
  }

  private func savePersistedOwned(_ owned: [String: OwnedEntry]) {
    if owned.isEmpty {
      defaults.removeObject(forKey: Self.ownedStorageKey)
    } else if let data = try? JSONEncoder().encode(owned) {
      defaults.set(data, forKey: Self.ownedStorageKey)
    }
  }

  private func loadPersistedIds() {
    let owned = loadPersistedOwned()
    scheduledIds = owned.mapValues(\.id)
  }

  private func loadPersistedEscalated() -> [String: [String]] {
    guard let data = defaults.data(forKey: Self.escalatedStorageKey),
      let decoded = try? JSONDecoder().decode([String: [String]].self, from: data)
    else { return [:] }
    return decoded
  }

  private func savePersistedEscalated(_ escalated: [String: [String]]) {
    let cleaned = escalated.filter { !$0.value.isEmpty }
    if cleaned.isEmpty {
      defaults.removeObject(forKey: Self.escalatedStorageKey)
    } else if let data = try? JSONEncoder().encode(cleaned) {
      defaults.set(data, forKey: Self.escalatedStorageKey)
    }
  }

  private func loadPersistedEscalatedKeys() {
    let persisted = loadPersistedEscalated()
    escalatedKeys = Set(persisted.values.flatMap { $0 })
  }

  private func recordEscalated(_ fullKey: String, scope: String) {
    var persisted = loadPersistedEscalated()
    var list = (persisted[scope] ?? []).filter { $0 != fullKey }
    list.append(fullKey)
    if list.count > Self.escalatedPerScopeLimit {
      list = Array(list.suffix(Self.escalatedPerScopeLimit))
    }
    persisted[scope] = list
    savePersistedEscalated(persisted)
    escalatedKeys = Set(persisted.values.flatMap { $0 })
  }

  private func removeEscalated(_ fullKey: String, scope: String) {
    escalatedKeys.remove(fullKey)
    var persisted = loadPersistedEscalated()
    guard var list = persisted[scope], list.contains(fullKey) else { return }
    list.removeAll { $0 == fullKey }
    persisted[scope] = list
    savePersistedEscalated(persisted)
  }

  private func removeEscalated(containing needle: String) {
    if escalatedKeys.contains(where: { $0.contains(needle) }) {
      escalatedKeys = escalatedKeys.filter { !$0.contains(needle) }
    }
    var persisted = loadPersistedEscalated()
    var changed = false
    for (scope, list) in persisted {
      let filtered = list.filter { !$0.contains(needle) }
      if filtered.count != list.count {
        persisted[scope] = filtered
        changed = true
      }
    }
    if changed {
      savePersistedEscalated(persisted)
    }
  }

  private func reserve(eventKey: String, id: UUID, scope: String) -> (epoch: UInt64, gen: UInt64) {
    if let existing = scheduledIds[eventKey] {
      backend.cancel(id: existing)
    }
    scheduledIds[eventKey] = id
    var owned = loadPersistedOwned()
    owned[eventKey] = OwnedEntry(scope: scope, id: id)
    savePersistedOwned(owned)
    let nextGen = (keyGeneration[eventKey] ?? 0) &+ 1
    keyGeneration[eventKey] = nextGen
    return (epoch, nextGen)
  }

  private func unreserve(eventKey: String, id: UUID) {
    if scheduledIds[eventKey] == id {
      scheduledIds.removeValue(forKey: eventKey)
    }
    var owned = loadPersistedOwned()
    if owned[eventKey]?.id == id {
      owned.removeValue(forKey: eventKey)
      savePersistedOwned(owned)
    }
  }

  /// Master opt-in switch (always `false` by default).
  func isEnabled(for scope: String?) -> Bool {
    _ = preferenceVersion
    guard isSupported, let scope, !scope.isEmpty else { return false }
    return defaults.bool(forKey: Self.masterKey(scope))
  }

  /// Turns master alarm escalation on (requesting AlarmKit permission) or off (cancelling active alarms).
  @discardableResult func setEnabled(_ enabled: Bool, for scope: String?) async -> CriticalAlarmAuthorization {
    guard isSupported, let scope, !scope.isEmpty else { return .unavailable }
    if !enabled {
      defaults.set(false, forKey: Self.masterKey(scope))
      cancelAll()
      preferenceVersion += 1
      return backend.authorizationState()
    }
    let state = await backend.requestAuthorization()
    authorization = state
    if state == .authorized {
      defaults.set(true, forKey: Self.masterKey(scope))
      preferenceVersion += 1
    } else {
      defaults.set(false, forKey: Self.masterKey(scope))
      preferenceVersion += 1
    }
    return state
  }

  /// Whether a specific routine is explicitly marked alarm-worthy by the user.
  func routineEnabled(_ routineId: String, for scope: String?) -> Bool {
    _ = preferenceVersion
    guard let scope, !scope.isEmpty else { return false }
    return Set(defaults.stringArray(forKey: Self.routinesKey(scope)) ?? []).contains(routineId)
  }

  func setRoutineEnabled(_ enabled: Bool, routineId: String, for scope: String?) {
    guard let scope, !scope.isEmpty else { return }
    var ids = Set(defaults.stringArray(forKey: Self.routinesKey(scope)) ?? [])
    if enabled { ids.insert(routineId) } else {
      ids.remove(routineId)
      cancel(eventKey: "routine-failed:\(routineId)")
      cancel(eventKey: "routine-next:\(routineId)")
      cancel(eventKey: "routine:\(routineId)")
    }
    defaults.set(Array(ids).sorted(), forKey: Self.routinesKey(scope))
    preferenceVersion += 1
  }

  /// Whether a specific assistant's waiting/approval alerts are explicitly marked alarm-worthy.
  func botWaitingEnabled(_ botId: String, for scope: String?) -> Bool {
    _ = preferenceVersion
    guard let scope, !scope.isEmpty else { return false }
    return Set(defaults.stringArray(forKey: Self.botsKey(scope)) ?? []).contains(botId)
  }

  func setBotWaitingEnabled(_ enabled: Bool, botId: String, for scope: String?) {
    guard let scope, !scope.isEmpty else { return }
    var ids = Set(defaults.stringArray(forKey: Self.botsKey(scope)) ?? [])
    if enabled { ids.insert(botId) } else {
      ids.remove(botId)
      cancel(eventKey: "waiting:\(botId)")
    }
    defaults.set(Array(ids).sorted(), forKey: Self.botsKey(scope))
    preferenceVersion += 1
  }

  /// Current cancellation epoch, captured by callers before queuing async alarm tasks so a
  /// sign-out (`cancelAll`) occurring before the task starts drops the stale batch immediately.
  var currentEpoch: UInt64 { epoch }

  /// Escalates a batch of waiting/blocked assistants for `scope`, capturing the cancellation epoch
  /// once at batch start so sign-out or opt-out mid-batch stops remaining assistants immediately.
  func escalateWaitingBatch(
    _ assistants: [WidgetSnapshot.Assistant],
    scope: String,
    expectedEpoch: UInt64? = nil
  ) async {
    let startEpoch = expectedEpoch ?? epoch
    guard epoch == startEpoch, isEnabled(for: scope) else { return }
    for assistant in assistants {
      guard epoch == startEpoch, isEnabled(for: scope) else { return }
      guard assistant.needsAttention else {
        cancel(eventKey: "waiting:\(assistant.id)")
        continue
      }
      let dedup = assistant.approvalId ?? assistant.lastMessage ?? assistant.activity
      let reason = assistant.activity == "waiting" ? "Needs your approval" : "Needs your input"
      _ = await escalateWaitingIfOptedIn(
        botId: assistant.id,
        botName: assistant.name,
        reason: reason,
        dedupKey: dedup,
        scope: scope,
        expectedEpoch: startEpoch
      )
    }
  }

  /// Escalates a waiting/approval alert for an assistant if and only if both the master opt-in and
  /// that assistant's opt-in flag are enabled, deduplicated per `dedupKey`.
  @discardableResult func escalateWaitingIfOptedIn(
    botId: String,
    botName: String,
    reason: String,
    dedupKey: String,
    scope: String?,
    expectedEpoch: UInt64? = nil
  ) async -> Bool {
    if let expectedEpoch, epoch != expectedEpoch { return false }
    guard let scope, isEnabled(for: scope), botWaitingEnabled(botId, for: scope) else { return false }
    let fullKey = "\(scope)|waiting|\(botId)|\(dedupKey)"
    guard !escalatedKeys.contains(fullKey) else { return false }
    guard backend.authorizationState() == .authorized else { return false }
    let eventKey = "waiting:\(botId)"
    let id = UUID()
    let token = reserve(eventKey: eventKey, id: id, scope: scope)
    recordEscalated(fullKey, scope: scope)
    let request = CriticalAlarmRequest(
      id: id,
      title: "\(botName): \(reason)",
      botId: botId,
      routineId: nil,
      scope: scope,
      fireDate: nil
    )
    do {
      try await backend.schedule(request)
      guard epoch == token.epoch,
        keyGeneration[eventKey] == token.gen,
        isEnabled(for: scope),
        botWaitingEnabled(botId, for: scope)
      else {
        backend.cancel(id: id)
        unreserve(eventKey: eventKey, id: id)
        removeEscalated(fullKey, scope: scope)
        return false
      }
      return true
    } catch {
      unreserve(eventKey: eventKey, id: id)
      removeEscalated(fullKey, scope: scope)
      return false
    }
  }

  /// Schedules or escalates alarms for a routine the user explicitly marked alarm-worthy,
  /// tracking failure escalations and upcoming scheduled runs under separate event keys.
  @discardableResult func scheduleRoutineAlarmIfOptedIn(
    routine: Routine,
    scope: String?,
    now: Date = Date(),
    expectedEpoch: UInt64? = nil
  ) async -> Bool {
    if let expectedEpoch, epoch != expectedEpoch { return false }
    let failedKey = "routine-failed:\(routine.id)"
    let nextKey = "routine-next:\(routine.id)"
    guard let scope, isEnabled(for: scope), routineEnabled(routine.id, for: scope), routine.enabled else {
      cancel(eventKey: failedKey)
      cancel(eventKey: nextKey)
      return false
    }
    guard backend.authorizationState() == .authorized else { return false }
    let failed = routine.lastStatus == "failed" || routine.lastStatus == "error" || routine.lastStatus == "delivery_failed"
    var scheduledAny = false
    if failed {
      let dedupKey = "failed:\(routine.lastRunAt ?? routine.id)"
      let scheduled = await scheduleRoutineEvent(
        eventKey: failedKey,
        fullKey: "\(scope)|routine-failed|\(routine.id)|\(dedupKey)",
        title: "\(routine.name) failed",
        fireDate: nil,
        routine: routine,
        scope: scope,
        expectedEpoch: expectedEpoch
      )
      scheduledAny = scheduledAny || scheduled
    } else {
      cancel(eventKey: failedKey)
    }
    if let expectedEpoch, epoch != expectedEpoch { return scheduledAny }
    if let next = routine.nextRunAt.flatMap(ServerDate.parse), next > now {
      let dedupKey = "next:\(routine.nextRunAt ?? "")"
      let scheduled = await scheduleRoutineEvent(
        eventKey: nextKey,
        fullKey: "\(scope)|routine-next|\(routine.id)|\(dedupKey)",
        title: "\(routine.name) starting",
        fireDate: next,
        routine: routine,
        scope: scope,
        expectedEpoch: expectedEpoch
      )
      scheduledAny = scheduledAny || scheduled
    } else {
      cancel(eventKey: nextKey)
    }
    return scheduledAny
  }

  private func scheduleRoutineEvent(
    eventKey: String,
    fullKey: String,
    title: String,
    fireDate: Date?,
    routine: Routine,
    scope: String,
    expectedEpoch: UInt64?
  ) async -> Bool {
    if let expectedEpoch, epoch != expectedEpoch { return false }
    guard !escalatedKeys.contains(fullKey) else { return false }
    // This alarm replaces the one for an earlier next run, so a schedule changed back sets that one again.
    if fireDate != nil { removeEscalated(containing: "\(scope)|routine-next|\(routine.id)|") }
    let id = UUID()
    let token = reserve(eventKey: eventKey, id: id, scope: scope)
    recordEscalated(fullKey, scope: scope)
    let request = CriticalAlarmRequest(id: id, title: title, botId: routine.botId, routineId: routine.id, scope: scope, fireDate: fireDate)
    do {
      try await backend.schedule(request)
      guard epoch == token.epoch,
        keyGeneration[eventKey] == token.gen,
        isEnabled(for: scope),
        routineEnabled(routine.id, for: scope)
      else {
        backend.cancel(id: id)
        unreserve(eventKey: eventKey, id: id)
        removeEscalated(fullKey, scope: scope)
        return false
      }
      return true
    } catch {
      unreserve(eventKey: eventKey, id: id)
      removeEscalated(fullKey, scope: scope)
      return false
    }
  }

  /// Reconciles routine alarms against the full account routine list: cancels alarms for routines
  /// that were deleted, paused, or opted out, and schedules alarms for enabled opted-in routines.
  /// Captures the cancellation epoch once so a sign-out mid-batch stops scheduling immediately.
  func reconcile(
    routines: [Routine],
    scope: String?,
    now: Date = Date(),
    expectedEpoch: UInt64? = nil
  ) async {
    let startEpoch = expectedEpoch ?? epoch
    guard epoch == startEpoch else { return }
    guard let scope, isEnabled(for: scope) else {
      cancelAll()
      return
    }
    let liveKeys = Set(routines.flatMap { ["routine-failed:\($0.id)", "routine-next:\($0.id)"] })
    let trackedRoutineKeys = Set(scheduledIds.keys).union(loadPersistedOwned().keys).filter {
      $0.hasPrefix("routine:") || $0.hasPrefix("routine-failed:") || $0.hasPrefix("routine-next:")
    }
    for staleKey in trackedRoutineKeys where !liveKeys.contains(staleKey) {
      cancel(eventKey: staleKey)
    }
    for routine in routines {
      guard epoch == startEpoch, isEnabled(for: scope) else { return }
      _ = await scheduleRoutineAlarmIfOptedIn(routine: routine, scope: scope, now: now, expectedEpoch: startEpoch)
    }
  }

  /// Reconciles on initial account load (`nil -> scope`) without dropping scheduled alarms, and
  /// cancels everything on sign-out or account switch (`scope -> nil` or `scopeA -> scopeB`).
  func handleScopeChange(from old: String?, to new: String?) {
    if old == nil {
      reconcileOnLaunch(activeScope: new)
    } else {
      cancelAll()
    }
  }

  /// Reconciles durable alarm ownership on launch or account switch against AlarmKit's live list.
  /// Cancels any alarms owned by another account or belonging to an opted-out account.
  func reconcileOnLaunch(activeScope: String?) {
    let owned = loadPersistedOwned()
    let systemIds = backend.currentAlarmIds()
    guard let activeScope, isEnabled(for: activeScope) else {
      cancelAll()
      return
    }
    var kept: [String: OwnedEntry] = [:]
    for (key, entry) in owned {
      if entry.scope != activeScope {
        backend.cancel(id: entry.id)
      } else if systemIds.isEmpty || systemIds.contains(entry.id) {
        kept[key] = entry
      }
    }
    savePersistedOwned(kept)
    scheduledIds = kept.mapValues(\.id)
    let persistedEscalated = loadPersistedEscalated()
    let keptEscalated = persistedEscalated[activeScope].map { [activeScope: $0] } ?? [:]
    if persistedEscalated != keptEscalated {
      savePersistedEscalated(keptEscalated)
    }
    escalatedKeys = Set(keptEscalated[activeScope] ?? [])
  }

  func cancel(eventKey: String) {
    keyGeneration[eventKey] = (keyGeneration[eventKey] ?? 0) &+ 1
    // Clear matching dedup keys so re-enabling the same routine/assistant occurrence reschedules cleanly.
    let parts = eventKey.split(separator: ":", maxSplits: 1)
    if parts.count == 2 {
      let needle = "|\(parts[0])|\(parts[1])|"
      removeEscalated(containing: needle)
    }
    var owned = loadPersistedOwned()
    if let id = scheduledIds.removeValue(forKey: eventKey) {
      backend.cancel(id: id)
    }
    if let persisted = owned.removeValue(forKey: eventKey) {
      backend.cancel(id: persisted.id)
      savePersistedOwned(owned)
    }
  }

  /// Cancels all scheduled WildBots alarms (in-memory, persisted across relaunch, and system-owned),
  /// invalidates in-flight schedules, and clears dedup tracking (called on sign-out, account switch, or opt-out).
  func cancelAll() {
    epoch &+= 1
    let owned = loadPersistedOwned()
    var idsToCancel = Set(scheduledIds.values)
    for entry in owned.values { idsToCancel.insert(entry.id) }
    for id in backend.currentAlarmIds() { idsToCancel.insert(id) }
    for id in idsToCancel { backend.cancel(id: id) }
    scheduledIds.removeAll()
    escalatedKeys.removeAll()
    keyGeneration.removeAll()
    savePersistedOwned([:])
    savePersistedEscalated([:])
  }
}
