import SwiftUI

/// Explicit submission lifecycle for one assistant, replacing parallel `pendings`, `receipts`,
/// and `sendingRequests` dictionaries so impossible combinations cannot be constructed.
enum BotSubmission: Equatable {
  case sending(PendingSubmission)
  case awaitingConfirmation(PendingSubmission, Receipt?)
  case settled(PendingSubmission, Receipt)

  var pending: PendingSubmission? {
    switch self {
    case .sending(let submission), .awaitingConfirmation(let submission, _): return submission
    case .settled: return nil
    }
  }

  var receipt: Receipt? {
    switch self {
    case .sending: return nil
    case .awaitingConfirmation(_, let receipt): return receipt
    case .settled(_, let receipt): return receipt
    }
  }

  var isSending: Bool {
    if case .sending = self { return true }
    return false
  }

  var sendingRequestId: String? {
    if case .sending(let submission) = self { return submission.requestId }
    return nil
  }
}

/// Classifies whether a failed message write may still have been accepted by the server.
/// Shared by the main chat, secondary windows, and Siri/Shortcuts senders.
enum SubmissionWriteOutcome {
  static func isDefinitiveRefusal(_ error: Error) -> Bool {
    guard let failure = error as? APIError else { return false }
    return (400..<500).contains(failure.status)
  }

  static func isCancellation(_ error: Error) -> Bool {
    error is CancellationError || (error as? URLError)?.code == .cancelled
  }

  static func isAmbiguous(_ error: Error) -> Bool {
    !isCancellation(error) && !isDefinitiveRefusal(error)
  }
}

// Sending messages and settling unconfirmed sends by their receipts.
extension AppStore {
  /// Sends the current draft as a new submission. Retrying an unconfirmed send must go through
  /// `retryPending(requestId:botId:)` so a settled request can never turn into a fresh send.
  func send() async {
    guard let api, let id = selectedBotId, submissions[id]?.isSending != true, connected, canSend else { return }
    let submission = PendingSubmission(
      requestId: UUID().uuidString.lowercased(), botId: id, text: draft.text,
      attachments: draft.attachments, reviewedInterruption: interruptionReviewed,
      draftBaseRevision: draft.baseRevision ?? 0)
    await submit(submission, via: api, botId: id, isRetry: false)
  }

  /// Retries one specific unconfirmed submission by its original `requestId`. Never falls through
  /// to a new send if reconciliation settled, replaced, or switched away from that request.
  func retryPending(requestId: String, botId: String) async {
    guard let api, selectedBotId == botId, submissions[botId]?.isSending != true, connected,
      case .awaitingConfirmation(var old, _) = submissions[botId],
      old.requestId == requestId
    else { return }
    old.reviewedUncertain = true
    await submit(old, via: api, botId: botId, isRetry: true)
  }

  private func submit(_ submission: PendingSubmission, via api: APIClient, botId id: String, isRetry: Bool) async {
    submissionChecks[submission.requestId] = nil
    save(submission, key(.pending, id))
    // Until the server shows the send, a save of the sent text from this copy is not new work.
    // A retry sends the same request again; the copy it came from is already marked, and a copy
    // edited since is not it.
    if !isRetry { markSent(submission, true) }
    submissions[id] = .sending(submission)
    error = nil
    let currentGeneration = generation
    defer {
      if currentGeneration == generation,
        case .sending(let active) = submissions[id],
        active.requestId == submission.requestId
      {
        submissions[id] = .awaitingConfirmation(active, nil)
      }
    }
    do {
      let value: Receipt = try await api.write(
        "/bots/\(APIClient.component(id))/messages", submission)
      guard currentGeneration == generation else { return }
      await handleReceipt(value, botId: id)
      // A typed stop phrase that ended the voice chat admitted nothing: no sent cue, no Live Activity
      // for work that never starts, and no error tone, since the dock says what happened.
      if value.admitted { buzz(.sent); Task { await LiveActivityController.shared.sent(to: id) } }
      else if value.status == "rejected" || value.status == "interrupted" { buzz(.failed) }
    } catch {
      guard currentGeneration == generation else { return }
      report(error)
      // As on the web, any answer below 500 is the server refusing the message. That includes 408:
      // the server stopped waiting for the request before handling it.
      if SubmissionWriteOutcome.isDefinitiveRefusal(error), let failure = error as? APIError {
        let rejected = Receipt(
          requestId: submission.requestId, status: "rejected", message: failure.message)
        clearPendingStorage(id)
        submissions[id] = .settled(submission, rejected)
        refused(submission)
        buzz(.failed)
      } else {
        let uncertain = Receipt(
          requestId: submission.requestId, status: "uncertain",
          message:
            "Checking whether WildBots accepted this message. The original request ID is preserved.")
        submissions[id] = .awaitingConfirmation(submission, uncertain)
      }
    }
    await refreshConversation()
  }
  /// Stops the open assistant's work, and answers whether a stop was sent. Rechecked here, not only by
  /// the button: a Stop confirmed in a dialog, or tapped as the connection goes, must not post after a loss.
  func stopWork(_ botId: String) async throws -> Bool {
    guard selectedBotId == botId, connected else { return false }
    try await perform("/bots/\(APIClient.component(botId))/stop", [String: String](), gate: .openChat)
    return true
  }
  /// Asks the server about every assistant's unconfirmed send, not only the open one, so a
  /// message that arrived clears that assistant's draft before it is opened again.
  /// Each check waits longer for an answer that stays uncertain, but never resubmits.
  func reconcilePending() async {
    guard let api else { return }
    let currentGeneration = generation
    let awaiting = submissions.values.compactMap { submission -> PendingSubmission? in
      if case .awaitingConfirmation(let pending, _) = submission { return pending }
      return nil
    }.sorted { $0.botId < $1.botId }
    for pending in awaiting {
      guard case .awaitingConfirmation(let active, _) = submissions[pending.botId],
        active.requestId == pending.requestId
      else { continue }
      if let check = submissionChecks[pending.requestId], now() < check.next { continue }
      do {
        let value: Receipt = try await api.get(
          "/submissions/\(APIClient.component(pending.requestId))")
        guard currentGeneration == generation else { return }
        guard case .awaitingConfirmation(let stillActive, _) = submissions[pending.botId],
          stillActive.requestId == pending.requestId
        else { continue }
        checkedSubmission(pending.requestId)
        pollSucceeded(.submissions)
        await handleReceipt(value, botId: pending.botId)
      } catch {
        guard currentGeneration == generation else { return }
        checkedSubmission(pending.requestId)
        reportPoll(error, .submissions)
        return
      }
    }
    let activeIds = Set(submissions.values.compactMap { $0.pending?.requestId })
    submissionChecks = submissionChecks.filter { id, _ in activeIds.contains(id) }
  }
  /// How long an unconfirmed send waits between checks: 1.5 s, 5 s, 15 s, then a minute. A new
  /// send, a retry of it, a change notice from its conversation or Reconnect asks again at once.
  static let submissionCheckDelays: [Duration] = [.seconds(1.5), .seconds(5), .seconds(15), .seconds(60)]
  private func checkedSubmission(_ requestId: String) {
    let count = (submissionChecks[requestId]?.count ?? 0) + 1
    submissionChecks[requestId] = (count, now() + Self.submissionCheckDelays[min(count, Self.submissionCheckDelays.count) - 1])
  }
  private func clearPendingStorage(_ botId: String) {
    save(Optional<PendingSubmission>.none, key(.pending, botId))
  }
  /// Reads each assistant's unconfirmed send. One saved by an older version, which held a single
  /// send for every assistant, moves to its own assistant.
  func loadPendings(_ bots: [Bot]) {
    if let legacy: PendingSubmission = read(key(.pending)) {
      let current: PendingSubmission? = read(key(.pending, legacy.botId))
      if current == nil { save(legacy, key(.pending, legacy.botId)) }
      save(Optional<PendingSubmission>.none, key(.pending))
    }
    for bot in bots where submissions[bot.id]?.pending == nil {
      if let stored: PendingSubmission = read(key(.pending, bot.id)) {
        submissions[bot.id] = .awaitingConfirmation(stored, nil)
      }
    }
  }
  private func handleReceipt(_ value: Receipt, botId: String) async {
    guard let current = submissions[botId] else { return }
    switch current {
    case .sending(let original), .awaitingConfirmation(let original, _):
      guard value.requestId == original.requestId else { return }
      guard ["accepted", "rejected", "interrupted"].contains(value.status) else {
        submissions[botId] = .awaitingConfirmation(original, value)
        return
      }
      if value.admitted {
        // The server clears its copy for this send, which a later save here must not mistake
        // for a send from another device.
        if selectedBotId == original.botId && draftReady {
          if draft.isSentCopy && draft.text == original.text && draft.attachments == original.attachments {
            draftTask?.cancel()
            scheduledDraftSave = nil
          }
          draft = draft.sent(original)
          persistDraft()
        } else {
          let draftKey = key(.draft, original.botId)
          if let cached: Draft = read(draftKey) { save(cached.sent(original), draftKey) }
        }
      }
      // The server keeps the draft for a send that admitted nothing, so it goes back as for a refusal.
      if value.status == "rejected" || value.status == "interrupted" || value.admittedNothing { refused(original) }
      clearPendingStorage(botId)
      submissions[botId] = .settled(original, value)
    case .settled(let original, let existing):
      if existing != value { submissions[botId] = .settled(original, value) }
    }
  }
  /// A refused message goes back into its draft, in front of anything that replaced it meanwhile,
  /// such as an edit from another device or the Share inbox, unless the draft still holds it, as
  /// on the web.
  func refused(_ submission: PendingSubmission) {
    markSent(submission, false)
    let open = selectedBotId == submission.botId
    if open && draftReady {
      let target = Self.draft(restoring: submission, into: draft)
      if target != draft { updateDraft(target) }
    } else if let localKey = key(.draft, submission.botId), let cached: Draft = read(localKey) {
      var target = Self.draft(restoring: submission, into: cached)
      guard target != cached else { return }
      target.dirty = true
      save(target, localKey)
      // While the open assistant's draft is still loading, its read merges this cached copy.
      if open { draft = target }
    }
  }
  /// Records or forgets, on the copy it came from, the text this device sent.
  private func markSent(_ submission: PendingSubmission, _ sent: Bool) {
    let hash = sent ? Draft.contentHash(submission.text, submission.attachments) : nil
    let base = sent ? submission.draftBaseRevision ?? 0 : nil
    // The copy's edit sequence identifies it as the sent copy until someone types in it again.
    if let localKey = key(.draft, submission.botId), var cached: Draft = read(localKey) {
      cached.sentHash = hash
      cached.sentBase = base
      if sent { cached.sentSeq = cached.seq ?? 0 }
      save(cached, localKey)
    }
    if selectedBotId == submission.botId {
      draft.sentHash = hash
      draft.sentBase = base
      if sent { draft.sentSeq = draft.seq ?? 0 }
      persistDraft()
    }
  }
  /// Gives up on a send the server never confirmed, for example one that was lost before it
  /// arrived. The message may still show up, so its text and attachments go back into the
  /// draft of the assistant it was written for, where the person decides whether to send again.
  /// Without an assistant, it is the open assistant's send.
  func discardUnconfirmedSubmission(botId: String? = nil) {
    guard let id = botId ?? selectedBotId,
      case .awaitingConfirmation(let old, _) = submissions[id],
      let localKey = key(.draft, old.botId)
    else { return }
    let open = selectedBotId == old.botId
    // While the open assistant's draft is still loading, the in-memory draft is not its draft.
    var target = Self.draft(
      restoring: old, into: open && draftReady ? draft : read(localKey) ?? Draft())
    target.dirty = true
    // Taken back: no longer text this device sent.
    target.sentHash = nil
    target.sentBase = nil
    // Durable first: a dirty local draft wins over any draft read still in flight.
    save(target, localKey)
    save(true, key(.recovered, old.botId))
    clearPendingStorage(id)
    submissions[id] = nil
    if open {
      if draftReady {
        draft.sentHash = nil
        draft.sentBase = nil
        updateDraft(target)
      } else { draft = target }
    } else {
      // Best effort: the dirty local draft already wins the next time that assistant opens.
      Task { try? await self.saveDraft(target, botId: old.botId) }
    }
  }
}
