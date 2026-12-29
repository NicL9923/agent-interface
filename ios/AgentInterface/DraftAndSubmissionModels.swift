import CryptoKit
import Foundation

/// This device's copy of a draft, as cached on the device.
struct Draft: Codable, Equatable {
  var text = ""
  var attachments: [FileRef] = []
  var dirty: Bool? = nil
  /// The server revision this copy was loaded from or last saved as. Missing means 0.
  var baseRevision: Int? = nil
  /// Fingerprint of the content at `baseRevision`, to tell whether this copy changed since.
  var baseHash: String? = nil
  /// Increases with every local edit; a save records the one it carries.
  var seq: Int? = nil
  /// Fingerprint of the text this device sent from this copy, until the server shows the send.
  var sentHash: String? = nil
  /// The revision that send was written on; a `sentRevision` past it shows the send completed.
  var sentBase: Int? = nil
  /// The edit sequence of the copy this device last sent. A copy whose `seq` still matches, while
  /// `sentHash` marks the send as open, is that copy. Anything typed since, or the server's copy
  /// adopted since, is new work even in the same words. Kept after the send completes.
  var sentSeq: Int? = nil
  /// A competing server edit, cached with this account's draft until the person chooses.
  var otherDraft: SavedDraft? = nil
  /// A fresh note started without seeing the server copy. Reconcile it before saving or sending.
  var awaitingRemote: Bool? = nil

  /// Whether this copy may be the one this device sent, untouched since. Drafts are compared by
  /// content on the server, so only the edit sequence can tell the sent copy from the same words
  /// typed again. A copy from an older version has no sequence and keeps the content-only check.
  /// The web client's `isSentCopy` in src/app/storage.ts applies the same rule.
  var isSentCopy: Bool { sentSeq == nil || sentHash != nil && (seq ?? 0) == sentSeq }

  /// A fingerprint of draft content, kept with a cached copy.
  static func contentHash(_ text: String, _ attachments: [FileRef]) -> String {
    struct Content: Encodable { var text: String; var attachments: [FileRef] }
    let encoder = JSONEncoder()
    encoder.outputFormatting = .sortedKeys
    let data = (try? encoder.encode(Content(text: text, attachments: attachments))) ?? Data(text.utf8)
    return SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
  }

  /// Reconciles this copy with a server draft: a load, a save's acknowledgment, or the current
  /// draft from a 409. Every response goes through here and is applied to the copy as it is now,
  /// never as it was when the request went out. The web client's `mergeDraft` in
  /// src/app/draft-merge.ts applies the same rule.
  ///
  /// - A server read older than the copy is ignored, unless `authoritative`: the 409 answering
  ///   the copy's latest save, with no other save in flight, as after a database restore.
  /// - A clean copy adopts the server draft. While this device's sent text is still on the
  ///   server, not yet cleared, the copy keeps waiting for that clear.
  /// - A send cleared the server draft after this copy's base, and the copy still holds its base
  ///   content or the text this device sent: that text was sent, so adopt the server draft.
  /// - Matching content is clean, but only once no other save is in flight (`settled`): an older
  ///   save may still land and change the server copy.
  /// - A differing remote edit pauses saves until the person chooses. Our own earlier
  ///   saves and clears after sends let newer typing continue to sync.
  static func merge(_ local: Draft, with server: SavedDraft?, authoritative: Bool = false,
    settled: Bool = true, ownSave: Bool = false)
    -> (draft: Draft, push: Bool)
  {
    let server = server ?? SavedDraft()
    var local = local
    if local.awaitingRemote == true {
      local.awaitingRemote = nil
      if local.dirty == true, (!server.text.isEmpty || !server.attachments.isEmpty),
        local.text != server.text || local.attachments != server.attachments {
        local.baseRevision = server.revision ?? 0
        local.baseHash = contentHash(server.text, server.attachments)
        local.otherDraft = server
        return (local, false)
      }
      // An empty remote draft may have a positive revision after a clear.
      local.baseRevision = server.revision ?? 0
      local.baseHash = contentHash(server.text, server.attachments)
    }
    let base = local.baseRevision ?? 0
    let revision = server.revision ?? 0
    if !authoritative && revision < base { return (local, false) }
    let hash = contentHash(server.text, server.attachments)
    // The server's copy is never this device's sent copy, so the send's sequence comes along to say so.
    let adopt = Draft(text: server.text, attachments: server.attachments, dirty: false, baseRevision: revision, baseHash: hash,
      sentSeq: local.sentSeq)
    // The guard for this device's send lasts until the server shows that send completed.
    let sendShown = local.sentHash != nil && (server.sentRevision ?? 0) > (local.sentBase ?? 0)
    if local.dirty != true {
      if local.sentHash == hash && !sendShown { return (local, false) }
      return (adopt, false)
    }
    let mine = contentHash(local.text, local.attachments)
    // Typed since this device's send, the copy is new work whatever words it shares with the send.
    let untouched = local.sentHash == nil || local.isSentCopy
    if untouched && (server.sentRevision ?? 0) > base && (mine == local.baseHash || sendShown && mine == local.sentHash) {
      return (adopt, false)
    }
    var current = local
    if sendShown {
      current.sentHash = nil
      current.sentBase = nil
    }
    var kept = current
    kept.baseRevision = revision
    kept.baseHash = hash
    if local.text == server.text && local.attachments == server.attachments {
      guard settled else { return (kept, false) }
      // Saved as it is: the copy stays this device's sent copy until the server shows the send.
      if sendShown || local.sentHash == nil { return (adopt, false) }
      var saved = adopt
      saved.seq = local.seq
      saved.sentHash = local.sentHash
      saved.sentBase = local.sentBase
      return (saved, false)
    }
    if revision == base { return (current, false) }
    let diverged = !ownSave && server.reason != "sent" &&
      (local.otherDraft != nil || hash != local.baseHash && (sendShown || hash != local.sentHash))
    kept.otherDraft = diverged ? server : nil
    return (kept, !diverged)
  }
  /// This copy once its send was accepted: emptied if it is still the sent copy.
  func sent(_ submission: PendingSubmission) -> Draft {
    guard isSentCopy && text == submission.text && attachments == submission.attachments else { return self }
    return Draft(dirty: false, baseRevision: baseRevision, baseHash: baseHash, seq: seq, sentHash: sentHash, sentBase: sentBase,
      sentSeq: sentSeq)
  }
}

/// The server's copy of a draft. Older servers omit the revision fields, which read as 0.
struct SavedDraft: Codable, Equatable {
  var text = ""
  var attachments: [FileRef] = []
  var revision: Int? = nil
  /// `edit`, or `sent` when the latest change was the clear after an accepted message.
  var reason: String? = nil
  /// The revision of the latest send clear, or 0.
  var sentRevision: Int? = nil
}

/// A draft save. Sending the base revision lets the server refuse an edit made on a stale copy.
struct DraftSave: Encodable {
  var text: String
  var attachments: [FileRef]
  var baseRevision: Int
  init(_ draft: Draft) {
    text = draft.text
    attachments = draft.attachments
    baseRevision = draft.baseRevision ?? 0
  }
}

/// The 409 body for a stale draft save, carrying the server's current copy.
struct DraftConflict: Decodable {
  static let code = "draft_conflict"
  var draft: SavedDraft
}

struct Receipt: Codable, Equatable {
  var requestId: String
  var status: String
  var runId: String?
  var messageId: String?
  var message: String?
  /// The text the server recorded under this request ID, sent only to its sender by `GET /submissions/:id`.
  var text: String? = nil
  /// Whether the message was steered into the running task. The server sets it only on a steer.
  var steered: Bool? = nil
  /// What the runtime did with an accepted new task's turn (src/shared/types.ts AdmissionTurn): `started` or
  /// `queued` (its busy queue, no separate later turn promised). `joined` (put into the running turn),
  /// `none` (a typed stop phrase ended the voice chat) and `unknown` appear only on receipts the retired
  /// runtime recorded. Nil for a steer or a receipt that is not accepted.
  var turn: String? = nil
  /// The server's structural version when the runtime's admission answer reached it. This client has no early
  /// "thinking" row to end with it, so it is only decoded, as the web's `SubmissionReceipt` carries it.
  var admittedVersion: String? = nil

  /// `turn: none`, which only the retired runtime recorded for a typed stop phrase: accepted, but
  /// nothing reached the assistant, so no
  /// copy of the message is coming and its words belong back in the draft.
  var admittedNothing: Bool { status == "accepted" && turn == "none" }
  /// The runtime took the message into the assistant's turn: accepted and not a stop phrase.
  var admitted: Bool { status == "accepted" && turn != "none" }
  /// The message went into work already running, by a steer or, on a retired runtime's receipt, a `joined` turn.
  var joinedRunningWork: Bool { steered == true || turn == "joined" }
}

/// A failed turn's retry as the server records it: the receipt of the request that claimed the turn.
struct RetryClaim: Codable, Equatable {
  var requestId: String
  var status: String
  var runId: String?
  var messageId: String?
  var message: String?
  /// As `Receipt.turn`: a retry whose words were a typed stop phrase is accepted with `none`.
  var turn: String? = nil
  var retryOf: String
}

struct PendingSubmission: Codable, Equatable {
  var requestId: String
  var botId: String
  var text: String
  var attachments: [FileRef]
  var reviewedInterruption: Bool
  var reviewedUncertain = false
  /// The draft revision this message was written on, so the server clears a draft whose final
  /// edits were never saved.
  var draftBaseRevision: Int? = nil
  var draft: Draft { Draft(text: text, attachments: attachments) }
}

/// A sent message shown in the transcript at once, until the runtime's own copy arrives. It never
/// changes what was sent or saved: it is drawn only from the pending submission and its receipt.
/// Ported from the web's src/app/sent-echo.ts.
struct SentEcho: Equatable {
  /// Sending: the request is in flight. Unconfirmed: it ended without a receipt.
  enum Status: Equatable { case sending, unconfirmed, accepted }
  /// How long an accepted message may stay missing from a conversation that never shows its run.
  static let patience: TimeInterval = 30
  var request: PendingSubmission
  var sender: Sender
  var sentAt: String
  /// The last message shown when it was sent. A copy of the same words counts only after it.
  var after: String?
  var status: Status
  var messageId: String?
  var acceptedAt: Date?
  /// The conversation has shown activity since the runtime accepted it.
  var ran = false
  /// The runtime admitted it into the task that was already running.
  var steered = false
  /// The message drawn from an echo and how far it got.
  struct Delivery: Equatable {
    var id: String
    var status: Status
  }
  /// Accepted, it reads as any other message until the runtime's own copy takes its place.
  var delivery: Delivery? { status == .accepted ? nil : Delivery(id: request.requestId, status: status) }

  /// Whether the runtime's own copy of the message is in the conversation. Only a message the runtime accepted is
  /// matched by its words; see `copyIndex`.
  func shown(in conversation: Conversation) -> Bool {
    Self.copyIndex(requestId: request.requestId, messageId: messageId, text: status == .accepted ? request.text : "", after: after,
      senderId: sender.id, in: conversation.messages) != nil
  }
  /// The echo after the submission, its receipt or the conversation changed. Nil removes it.
  static func next(_ echo: SentEcho?, pending: PendingSubmission?, receipt: Receipt?, sending: Bool,
    conversation: Conversation?, sender: Sender?, now: Date) -> SentEcho?
  {
    // Another person signed in, or nobody is: nothing of the last one's stays on screen.
    var next = echo?.sender.id == sender?.id ? echo : nil
    if let pending, pending.requestId != next?.request.requestId {
      guard let sender else { return nil }
      // A live reply's row is replaced as it is saved, so it cannot anchor anything.
      let anchor: String? = conversation?.botId == pending.botId
        ? conversation?.messages.last(where: { !$0.id.hasSuffix("-inflight") })?.id : nil
      next = SentEcho(request: pending, sender: sender, sentAt: Self.timestamp(now), after: anchor, status: .sending)
    }
    guard var next else { return nil }
    if pending?.requestId == next.request.requestId {
      next.status = sending ? .sending : .unconfirmed
    } else if next.status != .accepted {
      // A refused, interrupted or abandoned send leaves only the draft it came from. So does a typed stop
      // phrase that ended the voice chat: it admitted nothing, so no copy is coming.
      guard let receipt, receipt.requestId == next.request.requestId, receipt.admitted else { return nil }
      next.status = .accepted
      next.messageId = receipt.messageId
      next.acceptedAt = now
      next.steered = receipt.joinedRunningWork
    }
    guard let conversation, conversation.botId == next.request.botId else { return next }
    if next.shown(in: conversation) { return nil }
    if next.status != .accepted { return next }
    // Some prompts are saved only when their run finishes, so the echo stands in until then.
    if conversation.activity.state.active {
      next.ran = true
      return next
    }
    return next.ran || now.timeIntervalSince(next.acceptedAt ?? now) > patience ? nil : next
  }
  /// The conversation with the echo at its end, as the person's own message. Its ID is the
  /// request ID, so the runtime's copy, which carries the same ID, takes its place without a flicker.
  static func transcript(_ conversation: Conversation?, _ echoes: [SentEcho]) -> Conversation? {
    guard let saved = conversation else { return nil }
    var conversation = saved
    // Checked against the runtime's messages only, so one echo never passes for another's copy.
    for echo in echoes where echo.request.botId == saved.botId && !echo.shown(in: saved) {
      conversation.messages.append(Message(
        id: echo.request.requestId, role: "user", text: echo.request.text, createdAt: echo.sentAt,
        sender: echo.sender, files: echo.request.attachments.isEmpty ? nil : echo.request.attachments,
        steered: echo.steered ? true : nil))
    }
    return conversation
  }
  /// Every echo of one chat after a change. A message the runtime accepted stays until its own copy arrives,
  /// even when another is sent meanwhile, such as guidance after a photo whose row is saved only when
  /// its run ends. `advance` steps the echoes of every chat, each with its own send.
  static func nextEchoes(_ echoes: [SentEcho], pending: PendingSubmission?, receipt: Receipt?, sending: Bool,
    conversation: Conversation?, sender: Sender?, now: Date) -> [SentEcho]
  {
    advance(echoes, [], chat: { _ in ChatSend(pending: pending, receipt: receipt, sending: sending) }, open: pending?.botId,
      conversation: conversation, sender: sender, now: now).echoes
  }
  /// Whether the composer is showing a draft that is on its way. The echo carries it in the
  /// transcript, so the composer reads empty, and read-only: the draft must stay the sent copy,
  /// because a draft and its send are told apart by content until the runtime answers.
  static func sendingDraft(_ draft: Draft, pending: PendingSubmission?, sending: Bool) -> Bool {
    guard sending, let pending, draft.isSentCopy else { return false }
    return draft.text == pending.text && draft.attachments == pending.attachments
  }
  static func trimmed(_ text: String) -> String { text.trimmingCharacters(in: .whitespacesAndNewlines) }
  private static func timestamp(_ date: Date) -> String { ServerDate.string(date) }
}
