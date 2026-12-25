import Foundation

/// A file staged on this device until upload succeeds or the person removes it.
struct AttachmentUpload: Identifiable {
  var id = UUID()
  var botId: String
  var url: URL
  var name: String
  var mime: String
  var size = 0
  var status = UploadStatus.queued
  /// The share of the file sent so far, from 0 to 1.
  var progress = 0.0
  var error: String?
  var uploading: Bool { status == .uploading || status == .processing }
  /// Records how much was sent. Once all of it is, the server is still storing the file.
  mutating func record(sent fraction: Double) {
    guard uploading else { return }
    if fraction >= 1 { progress = 1; status = .processing } else { progress = max(0, fraction) }
  }
  /// The web's chip caption for a file still on its way.
  var caption: String {
    switch status {
    case .failed: return "Didn't upload"
    case .queued: return "Waiting…"
    case .processing: return "Finishing…"
    case .uploading: return "Uploading \(Int((progress * 100).rounded()))%"
    }
  }
}

struct FileRef: Codable, Identifiable, Equatable, Hashable {
  var id: String
  var name: String
  var mime: String
  var size: Int?
  var url: String?
}

struct Sender: Codable, Equatable {
  var id: String
  var name: String
}

private let botHandoffToolPattern = try? NSRegularExpression(
  pattern: #"^(?:mcp__[^/\s]+__|mcp_[^/\s]+_|[^/\s]+/)?message_(?:bot|agent)$"#
)

/// Whether a tool name is WildBots' bot-to-bot handoff tool, bare or with a harness MCP prefix.
func isBotHandoffTool(_ name: String) -> Bool {
  guard let pattern = botHandoffToolPattern else { return false }
  let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
  return pattern.firstMatch(in: trimmed, range: NSRange(trimmed.startIndex..., in: trimmed)) != nil
}

/// Target assistant identifier from a `message_bot` / `message_agent` tool-call argument payload.
func handoffTarget(from rawArguments: String?) -> String? {
  guard let rawArguments,
    let data = rawArguments.data(using: .utf8),
    let args = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
  else { return nil }
  for key in ["botId", "target"] {
    if let value = args[key] as? String {
      let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
      if !trimmed.isEmpty { return trimmed }
    }
  }
  return nil
}

struct MessageOrigin: Codable, Equatable {
  var kind: String
  var visibility: String
  var title: String?
  var name: String?
  var handle: String?
  var routineId: String? = nil
  var runId: String? = nil
}

struct Message: Codable, Identifiable, Equatable {
  var id: String
  var role: String
  var text: String
  var createdAt: String?
  var sender: Sender?
  var files: [FileRef]?
  var reasoning: String?
  var toolName: String?
  var toolCall: ToolCall?
  var origin: MessageOrigin?
  /// The server steered this person's message into the task already running. Nil when unknown.
  var steered: Bool? = nil
  /// A progress line the assistant wrote before using tools, such as "I'll check the forecast first". It is the
  /// assistant talking but never the answer, as the web's `interim`. Nil on every other message.
  var interim: Bool? = nil
  /// As the web's `isProgressLine`: it is not read aloud, copied, counted as new, or taken for the reply.
  var isProgressLine: Bool {
    role == "assistant" && interim == true && !isInternalActivity && !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }
  var presentationOrigin: MessageOrigin? {
    if role == "user", sender != nil { return nil }
    if let origin { return origin }
    if role == "assistant", toolCall == nil, toolName == nil, let first = text.first, !first.isWhitespace, !first.isNewline {
      return nil
    }
    if let envelope = agentEnvelope { return MessageOrigin(kind: "agent", visibility: "activity", name: envelope.name, handle: envelope.handle) }
    if role == "user" {
      if let kind = Self.originPatterns.first(where: { Self.matches($0.pattern, text) }) {
        return MessageOrigin(kind: kind.kind, visibility: kind.visibility)
      }
    }
    let names = displayToolName.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }
    if role == "tool" || text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      if names.contains(where: isBotHandoffTool) { return MessageOrigin(kind: "agent", visibility: "activity") }
      if names.contains(where: { ["delegate_task", "spawn_agent", "subagent", "task"].contains($0) }) { return MessageOrigin(kind: "subagent", visibility: "activity") }
    }
    return nil
  }
  func isInternalActivity(origin: MessageOrigin?) -> Bool { origin?.visibility == "activity" }
  var isInternalActivity: Bool { isInternalActivity(origin: presentationOrigin) }
  func activityGroup(origin: MessageOrigin?) -> String {
    switch origin?.kind {
    case "agent": return "Bot messages"
    case "scheduled": return "Scheduled jobs"
    case "subagent": return "Subagents"
    case "process": return "Background processes"
    case "diagnostic": return "Diagnostics"
    default: return "Tool calls"
    }
  }
  var activityGroup: String { activityGroup(origin: presentationOrigin) }
  func isConversationVisible(origin: MessageOrigin?) -> Bool {
    !isInternalActivity(origin: origin) && role != "tool"
      && (role != "assistant" || isAgentExchange(origin: origin)
        || !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        || !(files?.isEmpty ?? true))
  }
  var isConversationVisible: Bool { isConversationVisible(origin: presentationOrigin) }
  var agentEnvelope: (name: String, body: String, handle: String?)? {
    guard role == "user", sender == nil else { return nil }
    guard text.hasPrefix("Message from ") || text.hasPrefix("[Message from agent "),
      let pattern = Self.envelopePattern,
      let match = pattern.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)),
      let bodyRange = Range(match.range(at: 4), in: text),
      let nameRange = Range(match.range(at: 1).location == NSNotFound ? match.range(at: 3) : match.range(at: 1), in: text)
    else { return nil }
    let handle = Range(match.range(at: 2), in: text).map { String(text[$0]) }
    return (String(text[nameRange]).trimmingCharacters(in: .whitespaces), String(text[bodyRange]), handle)
  }
  /// As the web's `isAgentExchange`: any message whose origin is another assistant, including an
  /// incoming "Message from" envelope and an outgoing `message_bot` / `message_agent` call.
  func isAgentExchange(origin: MessageOrigin?) -> Bool { origin?.kind == "agent" }
  var isAgentExchange: Bool { isAgentExchange(origin: presentationOrigin) }
  /// A reply renders as Markdown: the assistant's, and a scheduled delivery.
  var isReply: Bool { role == "assistant" || presentationOrigin?.kind == "scheduled" }
  var isToolActivity: Bool { role == "tool" || (toolCall != nil && text.isEmpty) }
  var displayToolName: String { toolCall?.name ?? toolName ?? "Tool" }
  var toolResult: String {
    let canonical = role == "tool" || toolCall == nil ? text : ""
    return toolCall?.result ?? canonical
  }
  // Compiled once. Rows read a message's origin on every render, so per-call compilation added up.
  private static func regex(_ pattern: String) -> NSRegularExpression? { try? NSRegularExpression(pattern: pattern) }
  private static func matches(_ regex: NSRegularExpression?, _ text: String) -> Bool {
    guard let regex else { return false }
    return regex.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) != nil
  }
  private static let originPatterns: [(pattern: NSRegularExpression?, kind: String, visibility: String)] = [
    (regex(#"^\[Cronjob "[^\n]+" output [—-] scheduled job,? not the user\. Review it, act on anything that needs action, and summarize for the chat\.\]"#), "scheduled", "activity"),
    (regex(#"^\[Cron delivery: [^\n\]]+\]"#), "scheduled", "conversation"),
    (regex(#"^(Subagent Tasks? (Completed|Failed|Interrupted|Incomplete):|\[IMPORTANT: (Background )?[Ss]ubagent|\[ASYNC (DELEGATION )?(BATCH )?COMPLETE\b|A background (subagent|fan-out of \d+ subagent\(s\)) you dispatched earlier has finished\.)"#), "subagent", "activity"),
    (regex(#"^(Background Process (Completed|Failed|Output|Interrupted)|\[IMPORTANT: Background process |\[Background process \S+ heartbeat #)"#), "process", "activity"),
  ]
  private static let envelopePattern = regex(#"^(?:Message from (?:🤖\s*)?([^:\n(]{1,64}?)(?:\s*\(@([a-z0-9][a-z0-9_-]{0,63})(?:@[a-zA-Z0-9][a-zA-Z0-9_-]{0,63})?\))?:\s*|\[Message from agent '([^']{1,64})'\]\s*)([\s\S]*)$"#)
}

struct ToolCall: Codable, Identifiable, Equatable {
  var id: String
  var name: String
  var arguments: String?
  var status: String
  var result: String?
  var error: String?
  var startedAt: String?
  var completedAt: String?
  /// The shared `compacted` field (src/shared/types.ts): a conversation read sent previews of this settled call's
  /// long arguments or result. `GET /bots/:id/tool-calls/:callId` answers it whole. Nil from older servers.
  var compacted: Bool? = nil
}

struct Activity: Codable, Equatable {
  var state: ActivityState
  var detail: String?
  var runId: String?
  var updatedAt: String?
  /// A short ID for a failed or cut-off reply, to quote when asking what went wrong.
  var reference: String?
}

struct Question: Codable, Identifiable, Equatable {
  var id: String
  var prompt: String
  var options: [String]?
  /// The shared `multiple` field (src/shared/types.ts): several options may be chosen. Absent means one.
  var multiple: Bool? = nil
  /// The one option the runtime marked " (Recommended)", by index (src/shared/recommended.ts). Nil when none or several.
  var recommended: Int? = nil
  /// What option `index` reads as. The recommended one drops its suffix, which a tag shows instead;
  /// its answer stays the raw option, which the runtime strips itself.
  func label(_ index: Int) -> String {
    guard let options, options.indices.contains(index) else { return "" }
    guard index == recommended else { return options[index] }
    let trimmed = options[index].trimmingCharacters(in: .whitespacesAndNewlines)
    let suffix = "(recommended)"
    guard trimmed.lowercased().hasSuffix(suffix) else { return options[index] }
    let label = String(trimmed.dropLast(suffix.count)).trimmingCharacters(in: .whitespacesAndNewlines)
    return label.isEmpty ? options[index] : label
  }
}

struct Attention: Codable, Identifiable, Equatable {
  var id: String
  var kind: String
  var title: String
  var detail: String
  var questions: [Question]?
  var secure: SecureRequest? = nil
  var computer: ComputerHandoff? = nil
}

/// How a question request reads, as src/shared/questions.ts. Harness drivers send the questions joined as
/// the detail and often "Question" as the title, so showing both asks everything twice.
extension Attention {
  /// The request's detail, or "" when all it does is repeat the questions shown below it.
  var questionDetail: String {
    guard let questions, !questions.isEmpty else { return detail }
    func flat(_ text: String) -> String { JS.trim(text.replacing(/\s+/, with: " ")) }
    var rest = flat(detail)
    for question in questions {
      if let range = rest.range(of: flat(question.prompt)) { rest.removeSubrange(range) }
    }
    return JS.trim(rest).isEmpty ? "" : detail
  }
  /// One line naming what is asked: the first question, and how many follow it.
  var questionSummary: String {
    guard let questions, let first = questions.first else { return title }
    return questions.count > 1 ? "\(first.prompt) (and \(questions.count - 1) more)" : first.prompt
  }
}

/// What this device reports about the chat on screen: reading it, or gone after reading it.
struct ChatPresenceReport: Codable, Equatable {
  var client: String
  var state: String
}

struct ReadPosition: Codable, Equatable {
  var messageId: String?
  var scrollTop: Double? = nil
}

/// The files of the history before a window, from `GET /bots/:id/files?before=`.
struct EarlierFiles: Decodable {
  struct Entry: Decodable {
    var id: String
    var role: String?
    var files: [FileRef]?
  }
  var messages: [Entry]
}

struct CoordinationGroup: Identifiable, Equatable {
  var id: String
  var messages: [Message]
}

enum ConversationTurnRow: Identifiable {
  case message(Int, Message)
  case activity(CoordinationGroup)
  case reasoning
  var id: String {
    switch self {
    case .message(_, let message): return "message-" + message.id
    case .activity(let group): return "activity-" + group.id
    case .reasoning: return "reasoning"
    }
  }
}

struct ConversationTurn: Identifiable, Equatable {
  var id: String
  var messages: [Message]
  var replyStart: String? = nil
  var visibleMessages: [Message] { messages.filter(\.isConversationVisible) }
  var reasoning: [String] { messages.filter { !$0.isInternalActivity && $0.role == "assistant" }.compactMap {
    let text = $0.reasoning?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    return text.isEmpty ? nil : text
  } }
  /// One identity scope preserves disclosure state when activity moves above the final reply.
  func rows(advanced: Bool) -> [ConversationTurnRow] {
    var rows: [ConversationTurnRow] = []
    var needsReasoning = advanced && !reasoning.isEmpty
    let groups = activityGroups.map(ConversationTurnRow.activity)
    for (index, message) in visibleMessages.enumerated() {
      if needsReasoning && message.role != "user" {
        rows.append(.reasoning); needsReasoning = false
      }
      if message.id == replyStart { rows += groups }
      rows.append(.message(index, message))
    }
    if needsReasoning { rows.append(.reasoning) }
    if replyStart == nil { rows += groups }
    return rows
  }
  var activityGroups: [CoordinationGroup] {
    var groups: [CoordinationGroup] = []
    for message in messages where message.isInternalActivity || message.isToolActivity || message.toolCall != nil {
      let label = message.isInternalActivity ? message.activityGroup : "Tool calls"
      if let index = groups.firstIndex(where: { $0.id == label }) { groups[index].messages.append(message) }
      else { groups.append(CoordinationGroup(id: label, messages: [message])) }
    }
    return groups
  }
  var coordinationGroups: [CoordinationGroup] {
    var groups: [CoordinationGroup] = []
    for message in messages where message.isInternalActivity {
      if let index = groups.firstIndex(where: { $0.id == message.activityGroup }) { groups[index].messages.append(message) }
      else { groups.append(CoordinationGroup(id: message.activityGroup, messages: [message])) }
    }
    return groups
  }
}

/// Structural conversation version (`boot:epoch:generation`), mirroring `versionBoot` and
/// `compareVersions` in src/shared/inflight.ts.
enum ConversationVersion {
  struct Parsed: Equatable {
    var boot: String
    var epoch: Int
    var generation: Int
  }
  static func parse(_ value: String?) -> Parsed? {
    guard let value else { return nil }
    let parts = value.split(separator: ":", omittingEmptySubsequences: false)
    guard parts.count == 3, !parts[0].isEmpty,
      let epoch = Int(parts[1]),
      let generation = Int(parts[2])
    else { return nil }
    return Parsed(boot: String(parts[0]), epoch: epoch, generation: generation)
  }
  /// The server process a structural version came from, or nil for a missing or malformed version.
  static func boot(_ version: String?) -> String? { parse(version)?.boot }
  /// Orders two structural versions: negative when `lhs` is older, zero when equal, positive when
  /// newer. Nil when either is missing, malformed, or from another server process.
  static func compare(_ lhs: String?, _ rhs: String?) -> Int? {
    guard let left = parse(lhs), let right = parse(rhs), left.boot == right.boot else { return nil }
    if left.epoch != right.epoch { return left.epoch < right.epoch ? -1 : 1 }
    if left.generation != right.generation { return left.generation < right.generation ? -1 : 1 }
    return 0
  }
}

/// Where a turn sits when its first message is not held yet, matching `TurnRows.after` in
/// src/shared/types.ts: `.after(id)` for a string ID, `.start` for an explicit JSON `null`
/// (the turn starts the conversation), and `nil` when the key is absent from JSON.
enum TurnAnchor: Equatable {
  case after(String)
  case start
}

/// The running turn's saved messages and anchor, matching `TurnRows` in src/shared/types.ts.
struct TurnRows: Codable, Equatable {
  var messages: [Message]
  var after: TurnAnchor? = nil
  init(messages: [Message], after: TurnAnchor? = nil) {
    self.messages = messages
    self.after = after
  }
  private enum CodingKeys: String, CodingKey { case messages, after }
  init(from decoder: Decoder) throws {
    let values = try decoder.container(keyedBy: CodingKeys.self)
    messages = try values.decode([Message].self, forKey: .messages)
    if values.contains(.after) {
      if try values.decodeNil(forKey: .after) {
        after = .start
      } else {
        after = .after(try values.decode(String.self, forKey: .after))
      }
    } else {
      after = nil
    }
  }
  func encode(to encoder: Encoder) throws {
    var values = encoder.container(keyedBy: CodingKeys.self)
    try values.encode(messages, forKey: .messages)
    switch after {
    case .after(let id): try values.encode(id, forKey: .after)
    case .start: try values.encodeNil(forKey: .after)
    case nil: break
    }
  }
}

/// What `event: turn` carries on a stream opened with `?inflight=3` (src/shared/types.ts
/// `TurnEvent`): the running turn whole, its saved messages and its live reply, both from one read
/// at `version`. Growth after it arrives as `inflight-delta` events based on `message`.
struct TurnEvent: Codable, Equatable {
  var botId: String
  var version: String
  var messages: [Message]
  var after: TurnAnchor? = nil
  var message: Message
  var activity: Activity
  var toolCalls: [ToolCall]
  init(
    botId: String,
    version: String,
    messages: [Message],
    after: TurnAnchor? = nil,
    message: Message,
    activity: Activity,
    toolCalls: [ToolCall]
  ) {
    self.botId = botId
    self.version = version
    self.messages = messages
    self.after = after
    self.message = message
    self.activity = activity
    self.toolCalls = toolCalls
  }
  private enum CodingKeys: String, CodingKey {
    case botId, version, messages, after, message, activity, toolCalls
  }
  init(from decoder: Decoder) throws {
    let values = try decoder.container(keyedBy: CodingKeys.self)
    botId = try values.decode(String.self, forKey: .botId)
    version = try values.decode(String.self, forKey: .version)
    messages = try values.decode([Message].self, forKey: .messages)
    if values.contains(.after) {
      if try values.decodeNil(forKey: .after) {
        after = .start
      } else {
        after = .after(try values.decode(String.self, forKey: .after))
      }
    } else {
      after = nil
    }
    message = try values.decode(Message.self, forKey: .message)
    activity = try values.decode(Activity.self, forKey: .activity)
    toolCalls = try values.decode([ToolCall].self, forKey: .toolCalls)
  }
  func encode(to encoder: Encoder) throws {
    var values = encoder.container(keyedBy: CodingKeys.self)
    try values.encode(botId, forKey: .botId)
    try values.encode(version, forKey: .version)
    try values.encode(messages, forKey: .messages)
    switch after {
    case .after(let id): try values.encode(id, forKey: .after)
    case .start: try values.encodeNil(forKey: .after)
    case nil: break
    }
    try values.encode(message, forKey: .message)
    try values.encode(activity, forKey: .activity)
    try values.encode(toolCalls, forKey: .toolCalls)
  }
  var rows: TurnRows { TurnRows(messages: messages, after: after) }
  /// The live reply carried by this turn event, stamped with its structural version.
  var inflight: Inflight {
    Inflight(botId: botId, message: message, activity: activity, toolCalls: toolCalls, version: version)
  }
  /// Continues this turn's live reply when `before` was its live reply, matching `grown` in
  /// src/app/use-conversation.ts.
  func growing(from before: Inflight, to after: Inflight) -> TurnEvent {
    guard botId == before.botId, version == before.version, message == before.message else { return self }
    var next = self
    next.message = after.message
    next.activity = after.activity
    next.toolCalls = after.toolCalls
    return next
  }
}

/// A turn event from another server process, waiting for a read asked after it to settle which
/// process the view shows.
struct PendingTurn: Equatable {
  var turn: TurnEvent
  var ask: Int
}

struct Inflight: Codable, Equatable {
  var botId: String
  var message: Message
  var activity: Activity
  var toolCalls: [ToolCall]
  /// The structural version of the read this live reply leaves saved text to, from a `turn` event.
  /// Nil on `?inflight=1` and `?inflight=2` events from older servers.
  var version: String? = nil
  /// This reply grown by a notice from a stream opened with `?inflight=2` or `?inflight=3`, as the
  /// web's `applyInflightDelta` (src/shared/inflight.ts) grows it. Nil when the notice does not
  /// continue exactly this reply, so the caller reloads instead of guessing. The server counts
  /// lengths in UTF-16 code units, as JavaScript's `String.length` does; `count` counts characters,
  /// which differs for emoji and combining marks.
  func extended(by delta: InflightDelta) -> Inflight? {
    guard botId == delta.botId, message.id == delta.messageId,
      message.text.utf16.count == delta.baseTextLength,
      (message.reasoning ?? "").utf16.count == delta.baseReasoningLength
    else { return nil }
    var value = self
    value.message.text = message.text + (delta.appendText ?? "")
    let reasoning = (message.reasoning ?? "") + (delta.appendReasoning ?? "")
    if !reasoning.isEmpty { value.message.reasoning = reasoning }
    value.activity = delta.activity
    // Absent means the tool calls did not change.
    if let toolCalls = delta.toolCalls { value.toolCalls = toolCalls }
    return value
  }
  func applying(to conversation: Conversation) -> Conversation {
    guard conversation.botId == botId,
      [.thinking, .working, .waiting, .blocked].contains(conversation.activity.state),
      conversation.activity.runId == activity.runId,
      // A versioned live reply leaves out exactly what its own read saved, so it shows only beside
      // that read's messages.
      version == nil || ConversationVersion.compare(version, conversation.version) == 0
    else { return conversation }
    var value = conversation
    value.messages.removeAll { $0.id.hasSuffix("-inflight") }
    if !message.text.isEmpty || !(message.reasoning ?? "").isEmpty { value.messages.append(message) }
    value.activity = activity
    value.toolCalls = toolCalls
    return value
  }
}

/// What `event: inflight-delta` carries (src/shared/types.ts `InflightDelta`): growth of the reply
/// the stream last sent whole. The base lengths are UTF-16 code units of the text and reasoning the
/// sender had already sent; `toolCalls` is present only when they changed.
struct InflightDelta: Codable, Equatable {
  var botId: String
  var messageId: String
  var baseTextLength: Int
  var baseReasoningLength: Int
  var appendText: String?
  var appendReasoning: String?
  var activity: Activity
  var toolCalls: [ToolCall]?
}

struct ActionConfirmationField: Codable, Equatable {
  var label: String
  var value: String
}

struct ActionConfirmation: Codable, Identifiable, Equatable {
  var id: String
  var botId: String
  var botName: String? = nil
  var kind: String? = nil
  var title: String
  var summary: String
  var target: String? = nil
  var fields: [ActionConfirmationField]? = nil
  var status: String
  /// The approving button, when the kind's usual wording would mislead.
  var approveLabel: String? = nil
  var approvalLabel: String {
    if let approveLabel { return approveLabel }
    return switch kind {
    case "send_email": "Approve email"
    case "delete_data": "Approve deletion"
    case "publish": "Approve publishing"
    case "payment": "Approve payment"
    default: "Approve external action"
    }
  }
  var kindLabel: String {
    switch kind {
    case "send_email": "Send email"
    case "delete_data": "Delete data"
    case "publish": "Publish"
    case "payment": "Payment"
    default: "External action"
    }
  }
}

struct Conversation: Codable, Equatable {
  var attention: [Attention]?
  var botId: String
  var sessionId: String?
  var messages: [Message]
  /// Turns before the first loaded message, present when the server windowed the history.
  var earlier: Int?
  /// Files only the unloaded earlier turns carry, present when the server windowed the history.
  var earlierFiles: Int?
  /// The message an earlier page was read before, present only when the server answered `?before=` for it
  /// (src/shared/api.ts). A message the history lost answers the latest page without it.
  var before: String?
  var activity: Activity
  var files: [FileRef]
  var draft: SavedDraft?
  var readPosition: ReadPosition?
  var toolCalls: [ToolCall]?
  /// After a failed turn: anyone's retry of it, as the server claimed it, with its current receipt.
  /// Older servers omit it.
  var retry: RetryClaim?
  /// The structural version this read reflects, at the least: the runtime's version when the read
  /// began. Compare with `ConversationVersion.compare`. Absent from an older server or a runtime
  /// that does not track one.
  var version: String? = nil
  /// Pending action confirmations for this assistant's conversation. Older servers omit it.
  var confirmations: [ActionConfirmation]? = nil
  /// The messages with a turn's saved messages in place of everything from the turn on, and no live
  /// reply. Matches `placeTurn` in src/shared/inflight.ts.
  static func placeTurn(_ messages: [Message], turn: TurnRows) -> [Message]? {
    let saved = messages.filter { !$0.id.hasSuffix("-inflight") }
    var end: Int? = turn.messages.first.flatMap { first in
      saved.firstIndex { $0.id == first.id }
    }
    if end == nil, let after = turn.after {
      switch after {
      case .after(let anchor):
        if let index = saved.firstIndex(where: { $0.id == anchor }) {
          end = index + 1
        }
      case .start:
        end = 0
      }
    }
    guard let end else { return nil }
    let kept = saved.prefix(end)
    let ids = Set(turn.messages.map(\.id))
    if kept.contains(where: { ids.contains($0.id) }) { return nil }
    return Array(kept) + turn.messages
  }
  /// This conversation with a turn event's saved messages, version, activity and tools, without its
  /// live reply (which `Inflight.applying(to:)` adds). Returns `self` unchanged when this
  /// conversation is newer than the event, or nil when the turn cannot be placed. Matches `withTurn`
  /// in src/shared/inflight.ts.
  func applying(turn: TurnEvent) -> Conversation? {
    if let order = ConversationVersion.compare(turn.version, version), order < 0 {
      return self
    }
    guard let placed = Self.placeTurn(messages, turn: turn.rows) else { return nil }
    var value = self
    value.messages = placed
    value.version = turn.version
    value.activity = turn.activity
    value.toolCalls = turn.toolCalls
    var known = Set(files.map(\.id))
    for message in turn.messages {
      for file in message.files ?? [] where known.insert(file.id).inserted {
        value.files.append(file)
      }
    }
    return value
  }
  /// The view with an earlier page in front of the message it was read `before`, or nil when the view no longer
  /// holds that message. Only the page's messages, files and earlier counts are taken: live state, the draft and
  /// the rest stay as the view's own reads left them. Files keep conversation order, each once.
  func prepending(_ page: Conversation, before id: String) -> Conversation? {
    guard let at = messages.firstIndex(where: { $0.id == id }) else { return nil }
    let known = Set(files.map(\.id))
    var value = self
    value.messages = page.messages + messages[at...]
    value.files = page.files.filter { !known.contains($0.id) } + files
    value.earlier = page.earlier
    value.earlierFiles = page.earlierFiles
    return value
  }
  var activityMessages: [Message] {
    let canonical = messages.filter { $0.isInternalActivity || $0.isToolActivity || $0.toolCall != nil }
    let known = Set(canonical.compactMap { $0.toolCall?.id })
    return canonical + (toolCalls ?? []).filter { !known.contains($0.id) }.map {
      Message(id: Message.activityRowPrefix + $0.id, role: "tool", text: $0.result ?? "", toolCall: $0)
    }
  }
  var presentationTurns: [ConversationTurn] {
    enum ToolRow {
      case unique(turn: Int, message: Int)
      case reused
    }
    var turns: [ConversationTurn] = []
    var tools: [String: ToolRow] = [:]
    var sawActivity = false
    for message in messages {
      if turns.isEmpty || message.role == "user" && !message.isAgentExchange {
        turns.append(ConversationTurn(id: message.id, messages: []))
        sawActivity = false
      }
      // A progress line says what the assistant is about to do, so the work still ahead is not folded above it.
      if message.isConversationVisible && message.role != "user" && !message.isProgressLine && sawActivity && turns[turns.count - 1].replyStart == nil {
        turns[turns.count - 1].replyStart = message.id
      }
      if message.isInternalActivity || message.isToolActivity || message.toolCall != nil {
        sawActivity = true
        turns[turns.count - 1].replyStart = nil
      }
      if let id = message.toolCall?.id, toolCalls?.isEmpty == false {
        let turn = turns.count - 1
        tools[id] = tools[id] == nil ? .unique(turn: turn, message: turns[turn].messages.count) : .reused
      }
      turns[turns.count - 1].messages.append(message)
    }
    for call in toolCalls ?? [] {
      if case let .unique(turn, message)? = tools[call.id],
        let previous = turns[turn].messages[message].toolCall
      {
        var merged = call
        merged.arguments = call.arguments ?? previous.arguments
        merged.result = call.result ?? previous.result
        merged.error = call.error ?? previous.error
        merged.startedAt = call.startedAt ?? previous.startedAt
        merged.completedAt = call.completedAt ?? previous.completedAt
        if call.status == "running" && previous.status != "running" { merged.status = previous.status }
        turns[turn].messages[message].toolCall = merged
      } else {
        if turns.isEmpty { turns.append(ConversationTurn(id: "live-activity", messages: [])) }
        let turn = turns.count - 1
        // A later receipt can update this live row only if the ID was absent, never if history reused it.
        if tools[call.id] == nil { tools[call.id] = .unique(turn: turn, message: turns[turn].messages.count) }
        turns[turn].messages.append(Message(id: Message.liveRowPrefix + call.id, role: "tool", text: "", toolCall: call))
      }
    }
    // Appended live calls must not become a new history position for the reply.
    for index in turns.indices where turns[index].messages.contains(where: { $0.toolCall?.status == "running" }) {
      turns[index].replyStart = nil
    }
    return turns
  }
  var visibleMessages: [Message] {
    messages.filter { $0.isConversationVisible }
  }
}

extension Message {
  /// Prefixes of the rows drawn for a running turn's calls that no saved message holds yet.
  static let liveRowPrefix = "live-"
  static let activityRowPrefix = "tool-call-"
  /// `id` when it names a saved message, as the web's `savedRowId`.
  static func savedId(_ id: String) -> String? {
    id.hasPrefix(liveRowPrefix) || id.hasPrefix(activityRowPrefix) ? nil : id
  }
}
