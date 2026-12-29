import Foundation

/// Text from outside the composer waiting to join an assistant's draft: a Siri or Shortcuts Ask, a
/// notification's Reply, or the Share inbox's text. None is ever sent for the person. One rule
/// covers them all:
/// - Each names the account it was written for and joins only that account's draft.
/// - An Ask lapses after five minutes; a reply or shared text, which the person typed, waits.
/// - They join in the order they arrived, as one edit.
/// - Only once the assistant's draft is loaded and no send to it is unsettled: until the server answers,
///   a draft and its send are told apart by content, so the draft must stay the sent copy.
/// They are saved per account, so a relaunch keeps them. Shared text joins once per share: a receipt is
/// saved before it leaves the queue, and a share already queued or received is taken again without
/// adding it. One drain at a time delivers them, after
/// the operation that made them deliverable has finished, never from inside a property observer:
/// a discarded send restores its draft first, and held text joins on top.
struct DraftAddition: Codable, Equatable, Identifiable {
  enum Source: String, Codable { case ask, reply, share, watch, queue }
  var id = UUID()
  var source: Source
  var botId: String
  var text: String
  var attachments: [FileRef]? = nil
  var scope: String
  var at = Date()
  /// The chat still opens for it, as it does once for an Ask.
  var opens = false
  /// The Share inbox share this text came from, so retrying that share adds it once.
  var capture: String? = nil
  func lapsed(at now: Date) -> Bool { source == .ask && now.timeIntervalSince(at) >= AskRequest.patience }
}

/// Single source of truth for combining draft text and attachments against server limits.
/// Counts the `"\n\n"` separator only when both sides are non-empty, deduplicates files by ID,
/// and accounts for occupied upload slots.
enum DraftComposition {
  static func combinedText(existing: String, adding: String) -> String {
    if existing.isEmpty { return adding }
    if adding.isEmpty { return existing }
    return existing + "\n\n" + adding
  }

  static func textLength(existing: String, adding: String) -> Int {
    combinedText(existing: existing, adding: adding).utf16.count
  }

  static func fits(
    existingText: String,
    existingAttachmentCount: Int,
    addingText: String,
    addingFileCount: Int,
    stagedUploads: Int,
    maxTextLength: Int = AppStore.maxMessageLength,
    maxAttachments: Int = UploadRules.maxAttachments
  ) -> Bool {
    Utf16Limit.fits(combinedText(existing: existingText, adding: addingText), maxTextLength)
      && existingAttachmentCount + addingFileCount + stagedUploads <= maxAttachments
  }

  static func prospectiveDraft(
    existing: Draft,
    addingText: String = "",
    addingFiles: [FileRef] = [],
    stagedUploads: Int = 0,
    maxTextLength: Int = AppStore.maxMessageLength,
    maxAttachments: Int = UploadRules.maxAttachments
  ) -> Draft? {
    let combined = combinedText(existing: existing.text, adding: addingText)
    guard Utf16Limit.fits(combined, maxTextLength) else { return nil }
    var seen = Set(existing.attachments.map(\.id))
    let uniqueNew = addingFiles.filter { seen.insert($0.id).inserted }
    let totalFiles = existing.attachments.count + uniqueNew.count + stagedUploads
    guard totalFiles <= maxAttachments else { return nil }
    var next = existing
    next.text = combined
    if !uniqueNew.isEmpty { next.attachments.append(contentsOf: uniqueNew) }
    return next
  }
}

extension AppStore {
  /// Whether additions wait for this assistant: while a send for it is unsettled. A saved send counts
  /// before it is loaded, as on a relaunch whose roster has not answered yet.
  func holdsAdditions(_ botId: String) -> Bool {
    submissions[botId]?.pending != nil || key(.pending, botId).map { UserDefaults.standard.object(forKey: $0) != nil } == true
  }
  /// Whether text waits for this assistant's send to settle, for the composer's note.
  func holdsText(for botId: String) -> Bool { holdsAdditions(botId) && additions.contains { $0.botId == botId } }
  /// Adds text or uploaded files to the open assistant's draft, unless it holds additions for now
  /// or the combined draft would exceed text or attachment limits.
  @discardableResult func addShared(
    text: String = "",
    file: FileRef? = nil,
    files: [FileRef] = [],
    botId: String,
    persistImmediately: Bool = false
  ) -> Bool {
    guard selectedBotId == botId, draftReady, !holdsAdditions(botId) else { return false }
    let incomingFiles = (file.map { [$0] } ?? []) + files
    let staged = uploads.items.filter { $0.botId == botId }.count
    guard let next = DraftComposition.prospectiveDraft(
      existing: draft,
      addingText: text,
      addingFiles: incomingFiles,
      stagedUploads: staged
    ) else { return false }
    updateDraft(next)
    if persistImmediately { persistDraft() }
    return true
  }
  /// Records that a shared inbox file was durably persisted into a draft, before the inbox shrinks.
  func recordSharedFile(_ captureId: String, fileName: String) {
    let receipt = SharedFileReceipt(capture: captureId, fileName: fileName)
    save(SharedFileReceipt.recording(receipt, in: sharedFileReceipts()), key(.sharedFileReceipts))
  }
  /// Whether this share's file was already persisted into a draft for this account.
  func sharedFileAdded(_ capture: SharedCapture, fileName: String) -> Bool {
    guard scope == capture.scope else { return false }
    return sharedFileReceipts().contains { $0.matches(capture: capture.id, fileName: fileName) }
  }
  private func sharedFileReceipts() -> [SharedFileReceipt] { read(key(.sharedFileReceipts)) ?? [] }
  /// Queues text for its draft. Returns false, dropping it, when it was written for another account
  /// than the one signed in. Before any sign-in has loaded, it waits to be checked.
  @discardableResult func hold(_ addition: DraftAddition) -> Bool {
    if scope == nil {
      if !earlyAdditions.contains(where: { $0.id == addition.id }) {
        earlyAdditions.append(addition)
      }
    } else {
      guard addition.scope == scope else { return false }
      let saved = savedAdditions()
      if !saved.contains(where: { $0.id == addition.id }) {
        storeAdditions(saved + [addition])
      }
    }
    scheduleAdditions()
    return true
  }
  /// A question from Siri or Shortcuts opens its chat and joins the draft for review.
  func queueAsk(_ request: AskRequest) {
    hold(DraftAddition(source: .ask, botId: request.botId, text: request.text, scope: request.scope, at: request.at, opens: true))
  }
  /// Text typed into a notification's Reply. Its chat is already opening. Returns false when the
  /// reply was written for another account.
  @discardableResult func addNotificationReply(_ text: String, botId: String, account: String) -> Bool {
    guard let user = bootstrap?.user.id, NotificationActions.accountMarker(user) == account, let scope,
      hold(DraftAddition(source: .reply, botId: botId, text: text, scope: scope))
    else {
      report(APIError(message: "That reply was written while another account was signed in, so it was not added to this draft.", status: 0))
      return false
    }
    return true
  }
  /// A share's text for an assistant's draft. Returns false when the share was saved for another
  /// account. A share whose text already joined, or waits to, is taken without adding it again: the
  /// app may have stopped before the emptied share was saved.
  func holdShared(_ capture: SharedCapture, botId: String) -> Bool {
    guard let scope, capture.scope == scope else { return false }
    if sharedTextAdded(capture) { return true }
    return hold(DraftAddition(source: .share, botId: botId, text: capture.text, scope: scope, capture: capture.id))
  }
  /// Whether this share's text is already in a draft or waiting for one, for this account.
  func sharedTextAdded(_ capture: SharedCapture) -> Bool {
    guard scope == capture.scope, !capture.text.isEmpty else { return false }
    return savedAdditions().contains { $0.capture == capture.id && $0.text == capture.text }
      || sharedTextReceipts().contains { $0.matches(capture) }
  }
  func savedAdditions() -> [DraftAddition] { read(key(.draftAdditions)) ?? [] }
  private func sharedTextReceipts() -> [SharedTextReceipt] { read(key(.sharedTextReceipts)) ?? [] }
  private func storeAdditions(_ value: [DraftAddition]) {
    save(value.isEmpty ? nil : value, key(.draftAdditions))
    if additions != value { additions = value }
  }
  /// Appends a queued addition directly to the account's persisted list when no store or scope is
  /// mounted yet, skipping duplicates by ID so retries never duplicate dictated text.
  @discardableResult static func appendSavedAddition(
    _ addition: DraftAddition,
    defaults: UserDefaults = .standard
  ) -> Bool {
    guard !addition.scope.isEmpty else { return false }
    let storageKey = "native.\(addition.scope).\(StorageKind.draftAdditions.rawValue)"
    var existing: [DraftAddition] = []
    if let data = defaults.data(forKey: storageKey),
      let decoded = try? JSONDecoder().decode([DraftAddition].self, from: data)
    {
      existing = decoded
    }
    if existing.contains(where: { $0.id == addition.id }) { return true }
    existing.append(addition)
    guard let encoded = try? JSONEncoder().encode(existing) else { return false }
    defaults.set(encoded, forKey: storageKey)
    return true
  }
  /// Starts a drain once the current operation is over, or asks the running one to look again.
  func scheduleAdditions() {
    if additionsDrain != nil { additionsAgain = true; return }
    guard !additions.isEmpty || !earlyAdditions.isEmpty else { return }
    additionsDrain = Task {
      await drainAdditions()
      additionsDrain = nil
    }
  }
  /// Delivers what can land now and waits for it. Tests and callers that just made something
  /// deliverable use it to see the result.
  func deliverAdditions() async {
    scheduleAdditions()
    await additionsDrain?.value
  }
  private func drainAdditions() async {
    repeat {
      additionsAgain = false
      guard let scope, bootstrap != nil else { return }
      // Text waiting for an assistant an unconfirmed roster left out waits on; a connected roster's removal drops it.
      let bots = knownBots
      let early = earlyAdditions.filter { $0.scope == scope }
      earlyAdditions = []
      var held = savedAdditions() + early
      let now = Date()
      held.removeAll { addition in addition.lapsed(at: now) || !bots.contains { $0.id == addition.botId } }
      storeAdditions(held)
      if let id = selectedBotId { landAdditions(for: id) }
      // The earliest Ask that still opens its chat goes next, and its chat takes its text at once. A
      // draft that cannot take it yet keeps it for when that chat can, and the next Ask opens meanwhile,
      // so no chat waits on another. Anything that changed during the opening is read again.
      held = savedAdditions()
      if let index = held.firstIndex(where: \.opens) {
        held[index].opens = false
        storeAdditions(held)
        let id = held[index].botId
        if selectedBotId == id && draftReady { conversationRequest = UUID() } else { await select(id) }
        landAdditions(for: id)
        additionsAgain = true
      }
    } while additionsAgain
  }
  /// Lands an assistant's waiting text in its open draft as one edit, in arrival order, up to the
  /// first Ask that still has to open its chat, so nothing that came later goes ahead of it. Waits
  /// while the draft cannot take text: not open, still loading, or holding a send. An Ask that lapsed
  /// meanwhile, such as while its chat opened, is dropped here rather than landed late.
  private func landAdditions(for id: String) {
    guard selectedBotId == id, draftReady, !holdsAdditions(id) else { return }
    let now = Date(), saved = savedAdditions()
    if saved.contains(where: { $0.lapsed(at: now) }) { storeAdditions(saved.filter { !$0.lapsed(at: now) }) }
    var ready: [DraftAddition] = []
    var prospectiveText = draft.text
    var occupied = Set(draft.attachments.map(\.id))
    let capacity = occupied.count + max(0, attachmentSlots(id))
    for addition in savedAdditions() where addition.botId == id {
      guard !addition.opens else { break }
      let candidateText = DraftComposition.combinedText(existing: prospectiveText, adding: addition.text)
      guard Utf16Limit.fits(candidateText, Self.maxMessageLength) else { break }
      var candidateOccupied = occupied
      candidateOccupied.formUnion((addition.attachments ?? []).map(\.id))
      guard candidateOccupied.count <= capacity else { break }
      prospectiveText = candidateText
      occupied = candidateOccupied
      ready.append(addition)
    }
    let combinedText = ready.map(\.text).filter { !$0.isEmpty }.joined(separator: "\n\n")
    let combinedFiles = ready.flatMap { $0.attachments ?? [] }
    guard !ready.isEmpty, !combinedText.isEmpty || !combinedFiles.isEmpty,
      addShared(text: combinedText, files: combinedFiles, botId: id)
    else { return }
    // Saved in this order, the text is never only in memory: the draft, then a receipt for each share,
    // then the queue without them. Stopping between them can add the text twice, never lose it.
    persistDraft()
    let shared = ready.compactMap { addition in addition.capture.map { SharedTextReceipt(capture: $0, text: addition.text) } }
    if !shared.isEmpty { save(SharedTextReceipt.recording(shared, in: sharedTextReceipts()), key(.sharedTextReceipts)) }
    storeAdditions(savedAdditions().filter { addition in !ready.contains { $0.id == addition.id } })
  }
}
