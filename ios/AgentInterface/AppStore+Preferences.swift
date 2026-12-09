import SwiftUI

/// A chat style choice, which a settings save sends only when the person changed it here.
enum PreferenceChoice: Hashable { case chatStyle, ownBubble }

/// Explicit sync state for account preferences, preventing stranded queued edits on earlier failure
/// and making `preferencesSaveFailed == true` with `preferencesDraft == nil` unrepresentable.
enum PreferencesSyncState: Equatable {
  case clean
  case saving(
    draft: Preferences,
    inFlight: Preferences,
    inFlightChoices: Set<PreferenceChoice>,
    queued: Preferences?,
    queuedChoices: Set<PreferenceChoice>
  )
  case failed(
    draft: Preferences,
    choices: Set<PreferenceChoice>,
    message: String?
  )

  var isSaving: Bool {
    if case .saving = self { return true }
    return false
  }

  var hasFailed: Bool {
    if case .failed = self { return true }
    return false
  }

  var draft: Preferences? {
    switch self {
    case .clean: return nil
    case .saving(let draft, _, _, _, _), .failed(let draft, _, _): return draft
    }
  }

  var failureMessage: String? {
    if case .failed(_, _, let message) = self { return message }
    return nil
  }

  /// Pure transition when the user queues a new preference value. Returns whether the caller
  /// should start a new drain loop.
  mutating func enqueue(
    _ value: Preferences,
    changed: Set<PreferenceChoice>
  ) -> Bool {
    switch self {
    case .saving(_, let inFlight, let inFlightChoices, _, var queuedChoices):
      queuedChoices.formUnion(changed)
      self = .saving(
        draft: value,
        inFlight: inFlight,
        inFlightChoices: inFlightChoices,
        queued: value,
        queuedChoices: queuedChoices
      )
      return false
    case .failed(_, let failedChoices, _):
      let choices = failedChoices.union(changed)
      self = .saving(
        draft: value,
        inFlight: value,
        inFlightChoices: choices,
        queued: nil,
        queuedChoices: []
      )
      return true
    case .clean:
      self = .saving(
        draft: value,
        inFlight: value,
        inFlightChoices: changed,
        queued: nil,
        queuedChoices: []
      )
      return true
    }
  }

  /// Pure transition when the current in-flight save finishes. Returns the next `(preferences, choices)`
  /// to save immediately, or `nil` when the drain loop should stop.
  mutating func finishInFlight(saved: Bool, failureMessage: String?) -> (Preferences, Set<PreferenceChoice>)? {
    guard case .saving(let draft, _, let inFlightChoices, let queued, let queuedChoices) = self else {
      return nil
    }
    if saved {
      if let queued {
        self = .saving(
          draft: draft,
          inFlight: queued,
          inFlightChoices: queuedChoices,
          queued: nil,
          queuedChoices: []
        )
        return (queued, queuedChoices)
      }
      self = .clean
      return nil
    }
    if let queued {
      // Newer edits arrived while the earlier save failed: carry forward unsaved choices and keep draining.
      let merged = inFlightChoices.union(queuedChoices)
      self = .saving(
        draft: draft,
        inFlight: queued,
        inFlightChoices: merged,
        queued: nil,
        queuedChoices: []
      )
      return (queued, merged)
    }
    self = .failed(draft: draft, choices: inFlightChoices, message: failureMessage)
    return nil
  }
}

extension Preferences {
  /// The chat style choices that differ from `earlier`.
  func choices(changedFrom earlier: Preferences?) -> Set<PreferenceChoice> {
    var changed: Set<PreferenceChoice> = []
    if chatStyle != earlier?.chatStyle { changed.insert(.chatStyle) }
    if ownBubble != earlier?.ownBubble { changed.insert(.ownBubble) }
    return changed
  }
}

/// Counts one account's preference saves starting and settling, so a bootstrap read can tell whether one
/// overlapped it, as the web's `preferenceQueue` does with `mark` and `fresh`. A read that did may hold
/// preferences from before the save, so it keeps the saved ones. Each account gets a new one, and a save
/// settles on the one it started on, so an old account's save never makes the next account's reads stale.
@MainActor final class PreferenceSaveOrder {
  private var generation = 0
  private var saving = 0
  func start() { generation += 1; saving += 1 }
  func settle() { saving -= 1; generation += 1 }
  /// Taken when a read starts.
  var mark: Int { generation }
  /// Whether no save was running when the read started, or started or settled since.
  func fresh(_ mark: Int) -> Bool { mark == generation && saving == 0 }
}

// Saving preferences, one queued save at a time.
extension AppStore {
  /// Every request that saves preferences goes through here, so bootstrap reads are ordered against it.
  func savingPreferences<T>(_ save: () async throws -> T) async throws -> T {
    let order = preferenceSaves
    order.start()
    defer { order.settle() }
    return try await save()
  }
  static let unsavedChoiceNotice = "This server cannot save that setting yet. Update WildBots on the server to use it."
  /// Saves `value`. Of the chat style choices, only those in `choices` go out, and only as a value this app
  /// knows: the server keeps one left out, so neither a stale copy nor a newer client's value overwrites
  /// another device's pick. Without `choices`, the ones that differ from the last copy read are sent.
  @discardableResult func setPreferences(
    _ value: Preferences,
    choices: Set<PreferenceChoice>? = nil,
    expectedEpoch: Int? = nil
  ) async -> Bool {
    guard let api else { return false }
    let currentGeneration = generation
    let choices = choices ?? value.choices(changedFrom: bootstrap?.preferences)
    do {
      var update = value
      update.modelFavorites = nil
      update.chatStyle = choices.contains(.chatStyle) ? value.chatStyle.flatMap(ChatStyle.init(rawValue:))?.rawValue : nil
      update.ownBubble = choices.contains(.ownBubble) ? value.ownBubble.flatMap(OwnBubble.init(rawValue:))?.rawValue : nil
      let saved: Preferences = try await savingPreferences { try await api.write("/preferences", update, method: "PATCH") }
      guard currentGeneration == generation else { return false }
      bootstrap?.preferences = saved
      if expectedEpoch == nil || expectedEpoch == preferencesEditEpoch {
        // A server from before chat styles saves the rest and answers without the choice.
        let sent = [(update.chatStyle, saved.chatStyle), (update.ownBubble, saved.ownBubble)].filter { $0.0 != nil }
        if sent.contains(where: { $0.0 != $0.1 }) { preferencesNotice = Self.unsavedChoiceNotice }
        else if !sent.isEmpty { preferencesNotice = nil }
      }
      return true
    } catch {
      if currentGeneration == generation, expectedEpoch == nil || expectedEpoch == preferencesEditEpoch {
        report(error)
      }
      return false
    }
  }
  /// Account-owned queue survives closing Settings. A slow earlier save cannot win over a later edit.
  /// `changed` names the chat style choices this edit made, as Settings knows them from the control. Without
  /// it, the choices that differ from what the person was shown go out: the draft while saves are out.
  func queuePreferences(_ value: Preferences, changed: Set<PreferenceChoice>? = nil) {
    if preferencesSync.hasFailed && error == preferencesSync.failureMessage { error = nil }
    let delta = changed ?? value.choices(changedFrom: preferencesSync.draft ?? bootstrap?.preferences)
    let shouldStart = preferencesSync.enqueue(value, changed: delta)
    guard shouldStart else { return }
    let currentGeneration = generation
    let currentEpoch = preferencesEditEpoch
    Task {
      var currentStep: (Preferences, Set<PreferenceChoice>)?
      if case .saving(_, let inFlight, let inFlightChoices, _, _) = preferencesSync {
        currentStep = (inFlight, inFlightChoices)
      }
      while let (next, choices) = currentStep,
        currentGeneration == generation,
        currentEpoch == preferencesEditEpoch
      {
        let saved = await setPreferences(next, choices: choices, expectedEpoch: currentEpoch)
        guard currentGeneration == generation, currentEpoch == preferencesEditEpoch else { return }
        currentStep = preferencesSync.finishInFlight(saved: saved, failureMessage: error)
      }
    }
  }
  func discardPreferenceChanges() {
    if error == preferencesSync.failureMessage { error = nil }
    preferencesEditEpoch += 1
    preferencesSync = .clean
  }
  func resetPreferenceSaves() {
    preferencesEditEpoch += 1
    preferencesSync = .clean
    preferencesNotice = nil
  }
  /// Saves the starred models. Like every preferences save, it is ordered against bootstrap reads, so a
  /// read that overlaps it keeps the saved stars instead of putting the older list back.
  func saveModelFavorites(_ favorites: [ModelChoice], busy: Binding<Bool>? = nil, error: Binding<String?>) async {
    let saved: ModelFavorites? = await run(busy: busy, error: error) { context in
      try await self.savingPreferences {
        try await context.api.write("/preferences/models", ModelFavorites(modelFavorites: favorites), method: "PUT")
      }
    }
    if let saved { bootstrap?.preferences.modelFavorites = saved.modelFavorites }
  }
  func togglePin(_ id: String) async {
    guard var preferences = preferencesDraft ?? bootstrap?.preferences else { return }
    if preferences.favorites.contains(id) { preferences.favorites.removeAll { $0 == id } }
    else { preferences.favorites.append(id) }
    queuePreferences(preferences)
  }
}
