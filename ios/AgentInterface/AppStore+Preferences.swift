import SwiftUI

/// A chat style choice, which a settings save sends only when the person changed it here.
enum PreferenceChoice: Hashable { case chatStyle, ownBubble }

/// Every mutable field allowed in an RFC 7396 `PATCH /preferences` merge-patch, mirroring
/// `PREFERENCE_FIELDS` in `src/app/preference-queue.ts`.
enum PreferenceField: String, CaseIterable, Hashable {
  case presentation
  case theme
  case favorites
  case defaultBotId
  case sections
  case followBots
  case startPage
  case chatStyle
  case ownBubble
  case notifications
  case hiddenRoutineRuns
  case mainSuggestionDismissed
}

/// A partial RFC 7396 merge-patch value for one field: omitted when unchanged, explicit JSON `null`
/// when cleared, or the replacement value when set.
enum PatchField<Value: Equatable>: Equatable {
  case unchanged
  case clear
  case set(Value)
}

/// Partial RFC 7396 merge-patch for `NotificationPreferences`. Only dirty subfields are encoded;
/// `.clear` emits explicit JSON `null` so concurrent edits to untouched subfields are preserved.
struct NotificationPreferencesPatch: Encodable, Equatable {
  var timezone: PatchField<String> = .unchanged
  var quietStart: PatchField<String> = .unchanged
  var quietEnd: PatchField<String> = .unchanged
  var batchMinutes: PatchField<Int> = .unchanged

  enum CodingKeys: String, CodingKey { case timezone, quietStart, quietEnd, batchMinutes }

  var isEmpty: Bool {
    timezone == .unchanged && quietStart == .unchanged && quietEnd == .unchanged && batchMinutes == .unchanged
  }

  func merging(_ newer: NotificationPreferencesPatch) -> NotificationPreferencesPatch {
    var result = self
    if case .unchanged = newer.timezone {} else { result.timezone = newer.timezone }
    if case .unchanged = newer.quietStart {} else { result.quietStart = newer.quietStart }
    if case .unchanged = newer.quietEnd {} else { result.quietEnd = newer.quietEnd }
    if case .unchanged = newer.batchMinutes {} else { result.batchMinutes = newer.batchMinutes }
    return result
  }

  func applying(to base: NotificationPreferences?) -> NotificationPreferences? {
    var result = base ?? NotificationPreferences(timezone: TimeZone.current.identifier, batchMinutes: 0)
    if case .set(let value) = timezone { result.timezone = value }
    switch quietStart {
    case .unchanged: break
    case .clear: result.quietStart = nil
    case .set(let value): result.quietStart = value
    }
    switch quietEnd {
    case .unchanged: break
    case .clear: result.quietEnd = nil
    case .set(let value): result.quietEnd = value
    }
    if case .set(let value) = batchMinutes { result.batchMinutes = value }
    return result
  }

  func encode(to encoder: Encoder) throws {
    var container = encoder.container(keyedBy: CodingKeys.self)
    func encodeField<T: Encodable>(_ field: PatchField<T>, forKey key: CodingKeys) throws {
      switch field {
      case .unchanged: break
      case .clear: try container.encodeNil(forKey: key)
      case .set(let value): try container.encode(value, forKey: key)
      }
    }
    try encodeField(timezone, forKey: .timezone)
    try encodeField(quietStart, forKey: .quietStart)
    try encodeField(quietEnd, forKey: .quietEnd)
    try encodeField(batchMinutes, forKey: .batchMinutes)
  }

  static func full(_ value: NotificationPreferences) -> NotificationPreferencesPatch {
    NotificationPreferencesPatch(
      timezone: .set(value.timezone),
      quietStart: value.quietStart.map { .set($0) } ?? .unchanged,
      quietEnd: value.quietEnd.map { .set($0) } ?? .unchanged,
      batchMinutes: .set(value.batchMinutes)
    )
  }

  static func diff(_ value: NotificationPreferences, from earlier: NotificationPreferences) -> NotificationPreferencesPatch {
    var patch = NotificationPreferencesPatch()
    if value.timezone != earlier.timezone { patch.timezone = .set(value.timezone) }
    patch.quietStart = optionalPatch(value.quietStart, earlier: earlier.quietStart, hasEarlier: true)
    patch.quietEnd = optionalPatch(value.quietEnd, earlier: earlier.quietEnd, hasEarlier: true)
    if value.batchMinutes != earlier.batchMinutes { patch.batchMinutes = .set(value.batchMinutes) }
    return patch
  }
}

/// Partial RFC 7396 merge-patch body for `PATCH /preferences`. Only non-`.unchanged` fields are
/// encoded; `.clear` encodes as explicit JSON `null`.
struct PreferencesPatch: Encodable, Equatable {
  static let mediaType = "application/merge-patch+json"

  var presentation: PatchField<String> = .unchanged
  var theme: PatchField<String> = .unchanged
  var favorites: PatchField<[String]> = .unchanged
  var defaultBotId: PatchField<String> = .unchanged
  var sections: PatchField<[BotSection]> = .unchanged
  var followBots: PatchField<[String]> = .unchanged
  var startPage: PatchField<String> = .unchanged
  var chatStyle: PatchField<String> = .unchanged
  var ownBubble: PatchField<String> = .unchanged
  var notifications: PatchField<NotificationPreferencesPatch> = .unchanged
  var hiddenRoutineRuns: PatchField<[HiddenRoutineRun]> = .unchanged
  var mainSuggestionDismissed: PatchField<Bool> = .unchanged

  enum CodingKeys: String, CodingKey {
    case presentation, theme, favorites, defaultBotId, sections, followBots
    case startPage, chatStyle, ownBubble, notifications, hiddenRoutineRuns, mainSuggestionDismissed
  }

  /// Keys present in this patch (i.e. not `.unchanged`).
  var fields: Set<PreferenceField> {
    var result: Set<PreferenceField> = []
    if case .unchanged = presentation {} else { result.insert(.presentation) }
    if case .unchanged = theme {} else { result.insert(.theme) }
    if case .unchanged = favorites {} else { result.insert(.favorites) }
    if case .unchanged = defaultBotId {} else { result.insert(.defaultBotId) }
    if case .unchanged = sections {} else { result.insert(.sections) }
    if case .unchanged = followBots {} else { result.insert(.followBots) }
    if case .unchanged = startPage {} else { result.insert(.startPage) }
    if case .unchanged = chatStyle {} else { result.insert(.chatStyle) }
    if case .unchanged = ownBubble {} else { result.insert(.ownBubble) }
    if case .unchanged = notifications {} else { result.insert(.notifications) }
    if case .unchanged = hiddenRoutineRuns {} else { result.insert(.hiddenRoutineRuns) }
    if case .unchanged = mainSuggestionDismissed {} else { result.insert(.mainSuggestionDismissed) }
    return result
  }

  var isEmpty: Bool { fields.isEmpty }

  /// Overlays `newer` onto `self`: any field set or cleared in `newer` replaces this patch's value.
  func merging(_ newer: PreferencesPatch) -> PreferencesPatch {
    var result = self
    if case .unchanged = newer.presentation {} else { result.presentation = newer.presentation }
    if case .unchanged = newer.theme {} else { result.theme = newer.theme }
    if case .unchanged = newer.favorites {} else { result.favorites = newer.favorites }
    if case .unchanged = newer.defaultBotId {} else { result.defaultBotId = newer.defaultBotId }
    if case .unchanged = newer.sections {} else { result.sections = newer.sections }
    if case .unchanged = newer.followBots {} else { result.followBots = newer.followBots }
    if case .unchanged = newer.startPage {} else { result.startPage = newer.startPage }
    if case .unchanged = newer.chatStyle {} else { result.chatStyle = newer.chatStyle }
    if case .unchanged = newer.ownBubble {} else { result.ownBubble = newer.ownBubble }
    switch (result.notifications, newer.notifications) {
    case (_, .unchanged): break
    case (.set(let existing), .set(let overlay)): result.notifications = .set(existing.merging(overlay))
    default: result.notifications = newer.notifications
    }
    if case .unchanged = newer.hiddenRoutineRuns {} else { result.hiddenRoutineRuns = newer.hiddenRoutineRuns }
    if case .unchanged = newer.mainSuggestionDismissed {} else { result.mainSuggestionDismissed = newer.mainSuggestionDismissed }
    return result
  }

  func encode(to encoder: Encoder) throws {
    var container = encoder.container(keyedBy: CodingKeys.self)
    func encodeField<T: Encodable>(_ field: PatchField<T>, forKey key: CodingKeys) throws {
      switch field {
      case .unchanged: break
      case .clear: try container.encodeNil(forKey: key)
      case .set(let value): try container.encode(value, forKey: key)
      }
    }
    try encodeField(presentation, forKey: .presentation)
    try encodeField(theme, forKey: .theme)
    try encodeField(favorites, forKey: .favorites)
    try encodeField(defaultBotId, forKey: .defaultBotId)
    try encodeField(sections, forKey: .sections)
    try encodeField(followBots, forKey: .followBots)
    try encodeField(startPage, forKey: .startPage)
    try encodeField(chatStyle, forKey: .chatStyle)
    try encodeField(ownBubble, forKey: .ownBubble)
    try encodeField(notifications, forKey: .notifications)
    try encodeField(hiddenRoutineRuns, forKey: .hiddenRoutineRuns)
    try encodeField(mainSuggestionDismissed, forKey: .mainSuggestionDismissed)
  }
}

/// Explicit sync state for account preferences, preventing stranded queued edits on earlier failure
/// and making `preferencesSaveFailed == true` with `preferencesDraft == nil` unrepresentable.
enum PreferencesSyncState: Equatable {
  case clean
  case saving(
    draft: Preferences,
    inFlight: Preferences,
    inFlightChoices: Set<PreferenceChoice>,
    inFlightPatch: PreferencesPatch,
    queued: Preferences?,
    queuedChoices: Set<PreferenceChoice>,
    queuedPatch: PreferencesPatch
  )
  case failed(
    draft: Preferences,
    choices: Set<PreferenceChoice>,
    patch: PreferencesPatch,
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
    case .saving(let draft, _, _, _, _, _, _), .failed(let draft, _, _, _): return draft
    }
  }

  var inFlightPatch: PreferencesPatch? {
    if case .saving(_, _, _, let patch, _, _, _) = self { return patch }
    return nil
  }

  var failureMessage: String? {
    if case .failed(_, _, _, let message) = self { return message }
    return nil
  }

  /// Pure transition when the user queues a new preference value. Returns whether the caller
  /// should start a new drain loop.
  mutating func enqueue(
    _ value: Preferences,
    changed: Set<PreferenceChoice>,
    patch: PreferencesPatch? = nil
  ) -> Bool {
    let deltaPatch = patch ?? value.patch(changedFrom: draft, choices: changed)
    switch self {
    case .saving(_, let inFlight, let inFlightChoices, let inFlightPatch, _, var queuedChoices, let queuedPatch):
      queuedChoices.formUnion(changed)
      self = .saving(
        draft: value,
        inFlight: inFlight,
        inFlightChoices: inFlightChoices,
        inFlightPatch: inFlightPatch,
        queued: value,
        queuedChoices: queuedChoices,
        queuedPatch: queuedPatch.merging(deltaPatch)
      )
      return false
    case .failed(_, let failedChoices, let failedPatch, _):
      let choices = failedChoices.union(changed)
      let mergedPatch = failedPatch.merging(deltaPatch)
      self = .saving(
        draft: value,
        inFlight: value,
        inFlightChoices: choices,
        inFlightPatch: mergedPatch,
        queued: nil,
        queuedChoices: [],
        queuedPatch: PreferencesPatch()
      )
      return true
    case .clean:
      self = .saving(
        draft: value,
        inFlight: value,
        inFlightChoices: changed,
        inFlightPatch: deltaPatch,
        queued: nil,
        queuedChoices: [],
        queuedPatch: PreferencesPatch()
      )
      return true
    }
  }

  /// Pure transition when the current in-flight save finishes. When `server` is provided after a
  /// successful save, any queued local dirty patch is overlaid on top of `server` so concurrent
  /// updates to untouched fields are preserved. Returns the next `(preferences, choices)` to save
  /// immediately, or `nil` when the drain loop should stop.
  mutating func finishInFlight(
    saved: Bool,
    failureMessage: String?,
    server: Preferences? = nil
  ) -> (Preferences, Set<PreferenceChoice>)? {
    guard case .saving(
      let draft,
      _,
      let inFlightChoices,
      let inFlightPatch,
      let queued,
      let queuedChoices,
      let queuedPatch
    ) = self else {
      return nil
    }
    if saved {
      if let queued {
        let nextDraft = server.map { $0.applying(queuedPatch) } ?? draft
        self = .saving(
          draft: nextDraft,
          inFlight: queued,
          inFlightChoices: queuedChoices,
          inFlightPatch: queuedPatch,
          queued: nil,
          queuedChoices: [],
          queuedPatch: PreferencesPatch()
        )
        return (queued, queuedChoices)
      }
      self = .clean
      return nil
    }
    if let queued {
      // Newer edits arrived while the earlier save failed: carry forward unsaved choices and patch fields and keep draining.
      let merged = inFlightChoices.union(queuedChoices)
      let mergedPatch = inFlightPatch.merging(queuedPatch)
      self = .saving(
        draft: draft,
        inFlight: queued,
        inFlightChoices: merged,
        inFlightPatch: mergedPatch,
        queued: nil,
        queuedChoices: [],
        queuedPatch: PreferencesPatch()
      )
      return (queued, merged)
    }
    self = .failed(draft: draft, choices: inFlightChoices, patch: inFlightPatch, message: failureMessage)
    return nil
  }

  /// Preserves queued local dirty patches over a fresh server snapshot from a concurrent bootstrap
  /// read, so untouched fields update while local unsaved edits stay intact.
  mutating func reconcile(with server: Preferences) -> Preferences {
    switch self {
    case .clean:
      return server
    case .saving(_, let inFlight, let inFlightChoices, let inFlightPatch, let queued, let queuedChoices, let queuedPatch):
      let overlaid = server.applying(inFlightPatch.merging(queuedPatch))
      self = .saving(
        draft: overlaid,
        inFlight: inFlight,
        inFlightChoices: inFlightChoices,
        inFlightPatch: inFlightPatch,
        queued: queued,
        queuedChoices: queuedChoices,
        queuedPatch: queuedPatch
      )
      return overlaid
    case .failed(_, let choices, let patch, let message):
      let overlaid = server.applying(patch)
      self = .failed(draft: overlaid, choices: choices, patch: patch, message: message)
      return overlaid
    }
  }
}

private func chatChoicePatch<Raw: RawRepresentable>(
  _ raw: String?,
  included: Bool,
  as _: Raw.Type
) -> PatchField<String> where Raw.RawValue == String {
  guard included else { return .unchanged }
  guard let raw else { return .clear }
  return Raw(rawValue: raw).map { .set($0.rawValue) } ?? .unchanged
}

private func optionalPatch<T: Equatable>(_ value: T?, earlier: T?, hasEarlier: Bool) -> PatchField<T> {
  if hasEarlier && value == earlier { return .unchanged }
  if let value { return .set(value) }
  return hasEarlier ? .clear : .unchanged
}

extension Preferences {
  /// The chat style choices that differ from `earlier`.
  func choices(changedFrom earlier: Preferences?) -> Set<PreferenceChoice> {
    var changed: Set<PreferenceChoice> = []
    if chatStyle != earlier?.chatStyle { changed.insert(.chatStyle) }
    if ownBubble != earlier?.ownBubble { changed.insert(.ownBubble) }
    return changed
  }

  /// Builds an RFC 7396 merge-patch containing only mutable fields that differ from `earlier`.
  /// When `choices` is non-nil, `chatStyle` and `ownBubble` follow that explicit set; otherwise
  /// they are included when they differ from `earlier`. Unknown chat style values are omitted so
  /// a newer client's setting is never overwritten or rejected.
  func patch(changedFrom earlier: Preferences?, choices: Set<PreferenceChoice>? = nil) -> PreferencesPatch {
    let hasEarlier = earlier != nil
    let selectedChoices = choices ?? self.choices(changedFrom: earlier)
    var patch = PreferencesPatch()
    if !hasEarlier || presentation != earlier?.presentation { patch.presentation = .set(presentation) }
    if !hasEarlier || theme != earlier?.theme { patch.theme = .set(theme) }
    if !hasEarlier || favorites != earlier?.favorites { patch.favorites = .set(favorites) }
    patch.defaultBotId = optionalPatch(defaultBotId, earlier: earlier?.defaultBotId, hasEarlier: hasEarlier)
    if !hasEarlier || sections != earlier?.sections { patch.sections = .set(sections) }
    if !hasEarlier || followBots != earlier?.followBots { patch.followBots = .set(followBots) }
    patch.startPage = optionalPatch(startPage, earlier: earlier?.startPage, hasEarlier: hasEarlier)
    patch.chatStyle = chatChoicePatch(chatStyle, included: selectedChoices.contains(.chatStyle), as: ChatStyle.self)
    patch.ownBubble = chatChoicePatch(ownBubble, included: selectedChoices.contains(.ownBubble), as: OwnBubble.self)
    switch (earlier?.notifications, notifications) {
    case (nil, nil):
      patch.notifications = .unchanged
    case (nil, .some(let value)):
      patch.notifications = .set(.full(value))
    case (.some, nil):
      patch.notifications = .clear
    case (.some(let old), .some(let value)):
      let diff = NotificationPreferencesPatch.diff(value, from: old)
      patch.notifications = diff.isEmpty ? .unchanged : .set(diff)
    }
    patch.hiddenRoutineRuns = optionalPatch(hiddenRoutineRuns, earlier: earlier?.hiddenRoutineRuns, hasEarlier: hasEarlier)
    patch.mainSuggestionDismissed = optionalPatch(mainSuggestionDismissed, earlier: earlier?.mainSuggestionDismissed, hasEarlier: hasEarlier)
    return patch
  }

  /// Returns a copy with `patch` applied following RFC 7396 semantics.
  func applying(_ patch: PreferencesPatch) -> Preferences {
    var result = self
    func apply<T>(_ field: PatchField<T>, to keyPath: WritableKeyPath<Preferences, T>) {
      if case .set(let value) = field { result[keyPath: keyPath] = value }
    }
    func applyOptional<T>(_ field: PatchField<T>, to keyPath: WritableKeyPath<Preferences, T?>) {
      switch field {
      case .unchanged: break
      case .clear: result[keyPath: keyPath] = nil
      case .set(let value): result[keyPath: keyPath] = value
      }
    }
    apply(patch.presentation, to: \.presentation)
    apply(patch.theme, to: \.theme)
    apply(patch.favorites, to: \.favorites)
    applyOptional(patch.defaultBotId, to: \.defaultBotId)
    apply(patch.sections, to: \.sections)
    apply(patch.followBots, to: \.followBots)
    applyOptional(patch.startPage, to: \.startPage)
    applyOptional(patch.chatStyle, to: \.chatStyle)
    applyOptional(patch.ownBubble, to: \.ownBubble)
    switch patch.notifications {
    case .unchanged: break
    case .clear: result.notifications = nil
    case .set(let subpatch): result.notifications = subpatch.applying(to: result.notifications)
    }
    applyOptional(patch.hiddenRoutineRuns, to: \.hiddenRoutineRuns)
    applyOptional(patch.mainSuggestionDismissed, to: \.mainSuggestionDismissed)
    return result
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
  /// Sends a partial RFC 7396 `application/merge-patch+json` update to `PATCH /preferences`.
  @discardableResult func savePreferencesPatch(
    _ patch: PreferencesPatch,
    expectedEpoch: Int? = nil
  ) async -> Bool {
    guard let api else { return false }
    let currentGeneration = generation
    do {
      let saved: Preferences = try await savingPreferences {
        try await api.write(
          "/preferences",
          patch,
          method: "PATCH",
          contentType: PreferencesPatch.mediaType
        )
      }
      guard currentGeneration == generation else { return false }
      bootstrap?.preferences = saved
      if expectedEpoch == nil || expectedEpoch == preferencesEditEpoch {
        // A server from before chat styles saves the rest and answers without the choice.
        var sent: [(String, String?)] = []
        if case .set(let value) = patch.chatStyle { sent.append((value, saved.chatStyle)) }
        if case .set(let value) = patch.ownBubble { sent.append((value, saved.ownBubble)) }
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
  /// Saves `value` as a partial RFC 7396 merge-patch containing only changed mutable fields. Of
  /// the chat style choices, only those in `choices` go out, and only as a value this app knows:
  /// the server keeps one left out, so neither a stale copy nor a newer client's value overwrites
  /// another device's pick. Without `choices`, the ones that differ from the last copy read are sent.
  @discardableResult func setPreferences(
    _ value: Preferences,
    choices: Set<PreferenceChoice>? = nil,
    expectedEpoch: Int? = nil
  ) async -> Bool {
    let patch = value.patch(changedFrom: bootstrap?.preferences, choices: choices)
    return await savePreferencesPatch(patch, expectedEpoch: expectedEpoch)
  }
  /// Account-owned queue survives closing Settings. A slow earlier save cannot win over a later edit.
  /// `changed` names the chat style choices this edit made, as Settings knows them from the control. Without
  /// it, the choices that differ from what the person was shown go out: the draft while saves are out.
  func queuePreferences(_ value: Preferences, changed: Set<PreferenceChoice>? = nil) {
    if preferencesSync.hasFailed && error == preferencesSync.failureMessage { error = nil }
    let base = preferencesSync.draft ?? bootstrap?.preferences
    let deltaChoices = changed ?? value.choices(changedFrom: base)
    let deltaPatch = value.patch(changedFrom: base, choices: changed)
    let shouldStart = preferencesSync.enqueue(value, changed: deltaChoices, patch: deltaPatch)
    guard shouldStart else { return }
    let currentGeneration = generation
    let currentEpoch = preferencesEditEpoch
    Task {
      var currentPatch = preferencesSync.inFlightPatch
      while let patch = currentPatch,
        currentGeneration == generation,
        currentEpoch == preferencesEditEpoch
      {
        let saved = await savePreferencesPatch(patch, expectedEpoch: currentEpoch)
        guard currentGeneration == generation, currentEpoch == preferencesEditEpoch else { return }
        _ = preferencesSync.finishInFlight(
          saved: saved,
          failureMessage: error,
          server: saved ? bootstrap?.preferences : nil
        )
        currentPatch = preferencesSync.inFlightPatch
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
