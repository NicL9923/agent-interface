import SwiftUI

// The open draft: editing, saving to this device and the server, and merging what the server sends back.
extension AppStore {
  func updateDraft(_ value: Draft) {
    // Callers change the words and files. The revision bookkeeping stays this copy's, and each
    // edit gets the next sequence, so a response to an older save is never taken for this one.
    // One assignment, so a keystroke publishes once.
    var next = draft
    next.text = value.text
    next.attachments = value.attachments
    next.dirty = true
    next.seq = nextDraftSeq(selectedBotId)
    draft = next
    persistDraftSoon()
    draftTask?.cancel()
    scheduledDraftSave = nil
    guard draftReady, draft.awaitingRemote != true, draft.otherDraft == nil, let botId = selectedBotId else { return }
    let token = UUID()
    scheduledDraftSave = token
    draftTask = Task {
      try? await Task.sleep(for: self.draftSaveDelay)
      guard !Task.isCancelled, self.scheduledDraftSave == token else { return }
      self.startDraftSave(botId: botId)
    }
  }
  /// Sends the open draft's save now, unless it is the text being sent. One save at a time: a
  /// save in flight checks again when its response is merged, and is never cancelled, because it
  /// may already have reached the server. Leaving (`force`) sends anyway.
  @discardableResult private func startDraftSave(botId: String, force: Bool = false) -> Task<Void, Never>? {
    scheduledDraftSave = nil
    if !force, !settled(botId) { return nil }
    let snapshot = draft
    guard snapshot.awaitingRemote != true, snapshot.otherDraft == nil else { return nil }
    let sent = pendings[botId]
    guard sent == nil || !snapshot.isSentCopy || sent?.text != snapshot.text || sent?.attachments != snapshot.attachments
    else { return nil }
    let currentGeneration = generation
    // The client is taken now, with the copy: a later sign-in retires it, and the save does not go out.
    let client = api
    return Task {
      do { try await self.saveDraft(snapshot, botId: botId, via: client) } catch is CancellationError {} catch {
        if currentGeneration == self.generation { self.report(error) }
      }
    }
  }
  /// Sends a waiting edit now, when switching assistants or leaving the app, instead of
  /// dropping it. Leaving gets a short background task to finish the saves in flight. The task it returns, if
  /// it started a save, ends when that save does.
  @discardableResult func flushDraft(inBackground: Bool = false) -> Task<Void, Never>? {
    draftTask?.cancel()
    var started: Task<Void, Never>?
    // The latest edit always goes, unless a save of exactly that edit is already in flight.
    if draftReady, draft.dirty == true, let botId = selectedBotId, let localKey = key(.draft, botId),
      draftSavesInFlight[localKey]?.contains(where: { $0.seq == draft.seq }) != true
    {
      started = startDraftSave(botId: botId, force: true)
    }
    scheduledDraftSave = nil
    guard inBackground, started != nil || !draftSavesInFlight.isEmpty, draftBackgroundTask == .invalid else { return started }
    draftBackgroundTask = UIApplication.shared.beginBackgroundTask(withName: "Save draft") { [weak self] in
      self?.endDraftBackgroundTask()
    }
    return started
  }
  private func endDraftBackgroundTask() {
    guard draftBackgroundTask != .invalid else { return }
    UIApplication.shared.endBackgroundTask(draftBackgroundTask)
    draftBackgroundTask = .invalid
  }
  private func nextDraftSeq(_ botId: String?) -> Int {
    let localKey = botId.flatMap { key(.draft, $0) } ?? ""
    let next = max(draftSeqs[localKey] ?? 0, draft.seq ?? 0) + 1
    draftSeqs[localKey] = next
    return next
  }
  func settled(_ botId: String) -> Bool { key(.draft, botId).map { draftSavesInFlight[$0] == nil } ?? true }
  private func echoesSave(_ server: SavedDraft?, botId: String) -> Bool {
    guard let server, let revision = server.revision, let localKey = key(.draft, botId) else { return false }
    return draftSavesInFlight[localKey]?.contains {
      ($0.baseRevision ?? 0) + 1 == revision && $0.text == server.text && $0.attachments == server.attachments
    } == true
  }
  /// Saves a draft on its base revision, then merges the response into the open and cached copies.
  /// `client` is the one the save was queued under, when it was queued before this runs.
  func saveDraft(_ snapshot: Draft, botId: String, retries: Int = 3, via client: APIClient? = nil) async throws {
    guard snapshot.awaitingRemote != true, snapshot.otherDraft == nil, let api = client ?? self.api, let localKey = key(.draft, botId) else { return }
    let currentGeneration = generation
    draftSavesInFlight[localKey, default: []].append(snapshot)
    let server: SavedDraft
    var conflict = false
    do {
      defer {
        var left = draftSavesInFlight[localKey] ?? []
        if let index = left.firstIndex(of: snapshot) { left.remove(at: index) }
        draftSavesInFlight[localKey] = left.isEmpty ? nil : left
        if draftSavesInFlight.isEmpty { endDraftBackgroundTask() }
      }
      do {
        server = try await api.write(
          "/bots/\(APIClient.component(botId))/draft", DraftSave(snapshot), method: "PUT")
      } catch let error as APIError where error.code == DraftConflict.code {
        guard let body = error.body, let refused = try? JSONDecoder().decode(DraftConflict.self, from: body)
        else { throw error }
        server = refused.draft
        conflict = true
      }
    } catch is CancellationError {
      throw CancellationError()
    } catch let error as APIError where error.code == "assistant_not_found" {
      guard currentGeneration == generation else { throw error }
      draftRetryTasks[localKey]?.cancel()
      draftRetryTasks[localKey] = nil
      draftSaveFailures[localKey] = nil
      draftRetryAt[localKey] = nil
      throw error
    } catch {
      // A failed or timed-out save leaves the copy unsaved: check the rule again after a backoff.
      guard currentGeneration == generation else { throw error }
      let count = (draftSaveFailures[localKey] ?? 0) + 1
      draftSaveFailures[localKey] = count
      let delay = Duration.seconds(min(30, pow(2, Double(count - 1))))
      draftRetryAt[localKey] = now() + delay
      draftRetryTasks[localKey]?.cancel()
      if !suspended && !deviceOffline {
        draftRetryTasks[localKey] = Task { [weak self] in
          try? await Task.sleep(for: delay)
          guard !Task.isCancelled, let self, currentGeneration == self.generation else { return }
          self.draftRetryTasks[localKey] = nil
          self.ensureDraftSaved(botId)
        }
      } else {
        draftRetryTasks[localKey] = nil
      }
      throw error
    }
    draftRetryTasks[localKey]?.cancel()
    draftRetryTasks[localKey] = nil
    draftSaveFailures[localKey] = nil
    draftRetryAt[localKey] = nil
    guard currentGeneration == generation else { return }
    let settled = draftSavesInFlight[localKey] == nil
    let ownSave = !conflict || echoesSave(server, botId: botId)
    // A 409 answering the latest edit is the server's word, even if older than the copy.
    let update = { (local: Draft) in
      Draft.merge(local, with: server,
        authoritative: conflict && settled && local.seq == snapshot.seq && local.baseRevision == snapshot.baseRevision,
        settled: settled, ownSave: ownSave).draft
    }
    var next: Draft?
    if let cached: Draft = read(localKey) {
      next = update(cached)
      save(next, localKey)
    }
    if selectedBotId == botId {
      draft = update(draft)
      persistDraft()
      if draftReady { next = draft }
    }
    // The server now has this text, or a send made it obsolete.
    if !conflict || next?.dirty != true { save(Optional<Bool>.none, key(.recovered, botId)) }
    ensureDraftSaved(botId, retries: retries - 1)
  }
  /// Cancels all scheduled draft retry tasks, optionally clearing failure counts and backoff deadlines.
  func cancelDraftRetries(clearBackoff: Bool = false) {
    for task in draftRetryTasks.values { task.cancel() }
    draftRetryTasks.removeAll()
    if clearBackoff {
      draftSaveFailures.removeAll()
      draftRetryAt.removeAll()
    }
  }
  /// Retries dirty drafts after returning to the foreground or regaining network connectivity.
  func flushDirtyDrafts() {
    guard !suspended, !deviceOffline, api != nil, !sessionExpired else { return }
    var botIds: Set<String> = []
    if let id = selectedBotId { botIds.insert(id) }
    for bot in knownBots { botIds.insert(bot.id) }
    for botId in botIds.sorted() {
      guard let localKey = key(.draft, botId) else { continue }
      draftRetryTasks[localKey]?.cancel()
      draftRetryTasks[localKey] = nil
      draftRetryAt[localKey] = nil
      ensureDraftSaved(botId)
    }
  }
  /// The one rule after every response or merge: a copy left unsaved, with no save in flight or
  /// waiting, saves again while the app is active and online.
  func ensureDraftSaved(_ botId: String, retries: Int = 3) {
    guard !suspended, !deviceOffline, settled(botId), let localKey = key(.draft, botId) else { return }
    // A failing save retries on its backoff, however often the conversation polls.
    if let retryAt = draftRetryAt[localKey], now() < retryAt { return }
    if selectedBotId == botId && draftReady {
      if draft.dirty == true, scheduledDraftSave == nil { startDraftSave(botId: botId) }
    } else if let cached: Draft = read(localKey), cached.dirty == true, cached.otherDraft == nil, retries > 0 {
      let client = api
      Task { try? await self.saveDraft(cached, botId: botId, retries: retries, via: client) }
    }
  }
  /// Writes the open draft to this device now. Leaving, switching, signing out, every merge and text
  /// landing from outside the composer call it, which also writes a typing pause's pending copy at once.
  func persistDraft() {
    draftPersistTask?.cancel()
    draftPersistTask = nil
    if draftReady, let botId = selectedBotId { save(draft, key(.draft, botId)) }
  }
  /// Typing writes the local copy after a short pause instead of encoding it on every keystroke.
  private func persistDraftSoon() {
    draftPersistTask?.cancel()
    draftPersistTask = Task { [weak self] in
      try? await Task.sleep(for: Self.draftPersistDelay)
      guard !Task.isCancelled else { return }
      self?.persistDraft()
    }
  }
  static let draftPersistDelay: Duration = .milliseconds(300)
  /// A typing pause this long saves the open draft to the server.
  static let defaultDraftSaveDelay: Duration = .milliseconds(600)
  /// The open chat's message on its way, if any. Accepted ones read as ordinary messages.
  var outgoing: SentEcho.Delivery? { echoes.lazy.filter { $0.request.botId == self.selectedBotId }.compactMap(\.delivery).first }
  /// Whether the open draft is the message on its way. The transcript shows it, so the composer
  /// reads empty, and read-only: until the server answers, a draft and its send are told apart only by
  /// their content, so the draft must stay the sent copy.
  var sendingDraft: Bool { SentEcho.sendingDraft(draft, pending: pending, sending: sending) }
  /// The draft as the composer shows it: empty while its message is on its way.
  var composerDraft: Draft {
    guard sendingDraft else { return draft }
    var shown = draft
    shown.text = ""
    shown.attachments = []
    return shown
  }
  /// An edit in the composer. One made while its draft is on its way is ignored: the composer is
  /// read-only then, and this keeps any other path from changing the sent copy.
  func editComposer(_ edit: (inout Draft) -> Void) {
    guard !sendingDraft else { return }
    var next = draft
    edit(&next)
    updateDraft(next)
  }
  static let draftLoadFailure = "Your saved draft could not be loaded."
  /// The web drops its "could not be loaded" notice once a later read of the draft succeeds.
  func clearDraftLoadFailure() {
    if error?.hasPrefix(Self.draftLoadFailure) == true { error = nil }
  }
  /// Adds a voice transcript to the open assistant's draft on its own line, as the web does.
  /// `scope` is the account the recording started under: words dictated for one member never join
  /// the next member's draft, even for the same assistant.
  @discardableResult func appendTranscript(_ text: String, botId: String, scope: String?) -> Bool {
    guard scope == self.scope, selectedBotId == botId, draftReady else { return false }
    editComposer {
      $0.text = $0.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? text : $0.text + "\n" + text
    }
    return true
  }
  /// Shows the draft once a read returns, merged with this device's copy. Unsaved edits that
  /// survive the merge, such as a draft recovered by Discard, then save on their base revision,
  /// so the server refuses them if it moved on.
  func loadDraft(_ remote: SavedDraft?, botId: String) {
    let merged = Draft.merge(draftReady ? draft : read(key(.draft, botId)) ?? draft, with: remote,
      settled: settled(botId), ownSave: echoesSave(remote, botId: botId))
    let changed = merged.draft != draft
    if changed { draft = merged.draft }
    if !draftReady { draftReady = true }
    clearDraftLoadFailure()
    if changed { persistDraft() }
    if draft.dirty != true { save(Optional<Bool>.none, key(.recovered, botId)) }
    ensureDraftSaved(botId)
  }
  /// A refresh or account switch during review makes the previous choice stale.
  func chooseDraft(_ reviewed: Draft, useOther: Bool, botId: String, scope: String?) {
    guard selectedBotId == botId, self.scope == scope, draftReady, !sending, pending == nil,
      draft == reviewed, let other = reviewed.otherDraft else { return }
    draftTask?.cancel()
    scheduledDraftSave = nil
    if useOther {
      draft = Draft(text: other.text, attachments: other.attachments, dirty: false,
        baseRevision: other.revision, baseHash: Draft.contentHash(other.text, other.attachments), sentSeq: draft.sentSeq)
      save(Optional<Bool>.none, key(.recovered, botId))
    } else {
      draft.otherDraft = nil
    }
    persistDraft()
    ensureDraftSaved(botId)
  }
  /// Puts a pending message back in front of whatever the person has typed since, unless the
  /// draft still holds it, as the web's `restoreSent` does.
  static func draft(restoring old: PendingSubmission, into current: Draft) -> Draft {
    var next = current
    if !next.text.contains(old.text) {
      next.text = [old.text, next.text].filter { !$0.isEmpty }.joined(separator: "\n\n")
    }
    let missing = old.attachments.filter { file in !current.attachments.contains { $0.id == file.id } }
    next.attachments = missing + current.attachments
    return next
  }
  func moveProblem(files: [FileRef], botId: String) -> String? {
    let needed = Set(files.map(\.id)).subtracting(draft.attachments.map(\.id)).count - max(0, attachmentSlots(botId))
    guard needed > 0 else { return nil }
    return "Free \(needed) attachment slot\(needed == 1 ? "" : "s") to move this message."
  }
  /// Restores a cancelled queued message into its assistant's draft, appending cleanly after
  /// existing text and attachments up to `UploadRules.maxAttachments`. When that assistant is no
  /// longer open, not ready, or currently sending, stages the message durably via `DraftAddition`
  /// (`hold(_:)`) so the cancelled queued message is never silently lost.
  @discardableResult func moveQueuedMessageToDraft(
    _ item: QueuedMessage,
    botId: String? = nil,
    scope: String? = nil
  ) -> Int? {
    let targetBotId = botId ?? selectedBotId
    let targetScope = scope ?? self.scope
    guard let targetBotId else { return nil }
    let files = item.attachments ?? []
    let hasText = !item.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    guard hasText || !files.isEmpty else { return 0 }
    if targetBotId == selectedBotId,
      targetScope == self.scope,
      draftReady, !sendingDraft, !sending, !holdsAdditions(targetBotId), moveProblem(files: files, botId: targetBotId) == nil
    {
      var seen = Set(draft.attachments.map(\.id))
      let added = files.filter { seen.insert($0.id).inserted }
      editComposer { draft in
        let incoming = item.text
        if hasText {
          let kept = String(draft.text.reversed().drop(while: \.isWhitespace).reversed())
          draft.text = kept.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? incoming : kept + "\n\n" + incoming
        }
        draft.attachments += added.filter { file in !draft.attachments.contains { $0.id == file.id } }
      }
      return 0
    }
    guard let targetScope else { return nil }
    let staged = hold(
      DraftAddition(
        source: .queue,
        botId: targetBotId,
        text: item.text,
        attachments: files.isEmpty ? nil : files,
        scope: targetScope
      ))
    return staged ? 0 : nil
  }
}
