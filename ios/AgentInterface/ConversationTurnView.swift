import CryptoKit
import SwiftUI

/// Whether the server is reachable, for rows that show "Last seen running".
private struct TranscriptConnectedKey: EnvironmentKey { static let defaultValue = true }
/// The open assistant's name, for agent exchanges. An environment value, so a roster change that
/// keeps the name renders no message again.
private struct TranscriptRecipientKey: EnvironmentKey { static let defaultValue = "Assistant" }
private struct FindTargetKey: EnvironmentKey { static let defaultValue: FindMatches.Target? = nil }
private struct FoundMessageKey: EnvironmentKey { static let defaultValue: String? = nil }
private struct TranscriptUserKey: EnvironmentKey { static let defaultValue: String? = nil }
private struct SharedChatKey: EnvironmentKey { static let defaultValue = false }
private struct OwnRowsKey: EnvironmentKey { static let defaultValue: Set<String> = [] }
private struct DraftRevisionsKey: EnvironmentKey { static let defaultValue: [String: DraftRevision] = [:] }
private struct TranscriptHasSessionKey: EnvironmentKey { static let defaultValue = false }
extension EnvironmentValues {
  /// The signed-in person, so only another member's message carries a name.
  var transcriptUserId: String? {
    get { self[TranscriptUserKey.self] }
    set { self[TranscriptUserKey.self] = newValue }
  }
  /// Whether another member can write in the open chat, so a row with no sender could be theirs.
  var transcriptSharedChat: Bool {
    get { self[SharedChatKey.self] }
    set { self[SharedChatKey.self] = newValue }
  }
  /// The open chat's no-sender rows that are the signed-in person's own sends; see `SentEcho.ownRows`.
  var transcriptOwnRows: Set<String> {
    get { self[OwnRowsKey.self] }
    set { self[OwnRowsKey.self] = newValue }
  }
  var findPassageTarget: FindMatches.Target? {
    get { self[FindTargetKey.self] }
    set { self[FindTargetKey.self] = newValue }
  }
  var foundMessage: String? {
    get { self[FoundMessageKey.self] }
    set { self[FoundMessageKey.self] = newValue }
  }
  /// The turn's revised email drafts, by `DraftDiff.key`.
  var draftRevisions: [String: DraftRevision] {
    get { self[DraftRevisionsKey.self] }
    set { self[DraftRevisionsKey.self] = newValue }
  }
  var transcriptConnected: Bool {
    get { self[TranscriptConnectedKey.self] }
    set { self[TranscriptConnectedKey.self] = newValue }
  }
  var transcriptRecipient: String {
    get { self[TranscriptRecipientKey.self] }
    set { self[TranscriptRecipientKey.self] = newValue }
  }
  /// Whether the open conversation has a server session ID, so save controls do not observe `store.conversation`.
  var transcriptHasSession: Bool {
    get { self[TranscriptHasSessionKey.self] }
    set { self[TranscriptHasSessionKey.self] = newValue }
  }
}
extension View {
  /// Provides the store to a screen or sheet. Views render again only for the properties they
  /// read, so transcript rows read none while rendering: they take the connection and the
  /// assistant's name from the environment and use the store only in actions.
  func appStore(_ store: AppStore) -> some View { environment(store) }
}

/// Reads `store.turns`, `store.outgoing`, `store.replyFiles`, `store.draftRevisions` and routine
/// run slots so streamed turn patches stay out of `ConversationView.body`.
struct TranscriptTurnsHost: View {
  var botId: String
  var advanced: Bool
  var inspectedToolCall: InspectedToolCall?
  var unreadAnchor: TranscriptUnreadAnchor?
  var routineRuns: RoutineRunsFeed
  var runPlacement: RoutineRunPlacement
  @Environment(AppStore.self) private var store

  private var runSlots: [[RoutineRun]] {
    guard !routineRuns.runs.isEmpty, store.supports(.routines),
      let request = RoutineRunsRequest(scope: store.scope, botId: botId, conversation: store.conversation),
      request.window == routineRuns.window,
      let conversation = store.conversation
    else { return [] }
    let hidden = Set((store.currentPreferences?.hiddenRoutineRuns ?? []).filter { $0.botId == botId }.map(\.routineId))
    return runPlacement.slots(runs: routineRuns.runs, conversation: conversation, hidden: hidden, turnTimes: store.turns.map(\.startedAt))
  }

  var body: some View {
    DayKeyedTranscriptTurns(
      turns: store.turns, advanced: advanced, delivery: store.outgoing,
      liveTurn: store.activity.active ? store.turns.last?.id : nil, runSlots: runSlots, botId: botId,
      replyFiles: store.replyFiles, revisions: store.draftRevisions, inspectedToolCall: inspectedToolCall,
      unreadAnchor: unreadAnchor)
  }
}

/// Polls routine runs for the open conversation in a child view so `ConversationView.body` does
/// not observe `store.conversation`.
struct RoutineRunsPoller: View {
  var botId: String
  var feed: RoutineRunsFeed
  @Environment(AppStore.self) private var store
  @Environment(\.scenePhase) private var scenePhase
  /// From entering the background until the app is active again. The app passes through inactive on the way
  /// back, before it has dropped the connections that died while it was away.
  @State private var away = false

  private struct Reading: Equatable {
    var request: RoutineRunsRequest?
    var away: Bool
  }
  private var request: RoutineRunsRequest? {
    guard store.supports(.routines) else { return nil }
    return RoutineRunsRequest(scope: store.scope, botId: botId, conversation: store.conversation)
  }

  var body: some View {
    let reading = Reading(request: request, away: away || scenePhase == .background)
    Color.clear
      .task(id: reading) {
        // The runs already shown stay; coming back reads them again.
        guard !reading.away else { return }
        await feed.poll(store, request: reading.request)
      }
      .onChange(of: scenePhase, initial: true) { _, phase in
        if phase == .background { away = true } else if phase == .active { away = false }
      }
  }
}

/// Reads only `MinuteClock.shared.dayKey` so day rollovers re-render the transcript without invalidating `ConversationView`.
struct DayKeyedTranscriptTurns: View {
  var turns: [ConversationTurn]
  var advanced: Bool
  var delivery: SentEcho.Delivery?
  var liveTurn: String? = nil
  var runSlots: [[RoutineRun]] = []
  var botId = ""
  var replyFiles: [String: [Artifact]] = [:]
  var revisions: [String: DraftRevision] = [:]
  var inspectedToolCall: InspectedToolCall? = nil
  var unreadAnchor: TranscriptUnreadAnchor? = nil
  var body: some View {
    TranscriptTurns(
      turns: turns, advanced: advanced, delivery: delivery, liveTurn: liveTurn, runSlots: runSlots,
      botId: botId, replyFiles: replyFiles, revisions: revisions, inspectedToolCall: inspectedToolCall,
      unreadAnchor: unreadAnchor, today: MinuteClock.shared.dayKey)
  }
}

/// The loaded turns. Equatable, so the transcript renders again only when they change.
struct TranscriptTurns: View, Equatable {
  var turns: [ConversationTurn]
  var advanced: Bool
  /// The person's sent message still shown from this device, and how far it got.
  var delivery: SentEcho.Delivery?
  /// The turn the assistant is still working on, whose work reads as live.
  var liveTurn: String? = nil
  /// Routine runs before each turn and after the last; see `RoutineRunRules.place`.
  var runSlots: [[RoutineRun]] = []
  var botId = ""
  /// Each reply's file chips and each revised email draft, by message; see AppStore.replyFiles.
  var replyFiles: [String: [Artifact]] = [:]
  var revisions: [String: DraftRevision] = [:]
  /// When a step in `WorkTapeView` is tapped, opens the matching turn's work disclosure and tool call.
  var inspectedToolCall: InspectedToolCall? = nil
  /// Visit-stable unread boundary captured when opening the chat; nil when nothing is unread.
  var unreadAnchor: TranscriptUnreadAnchor? = nil
  /// Local calendar day key (`YYYY-MM-DD`) so "Today" and "Yesterday" refresh after midnight.
  var today: String = TranscriptDividers.calendarDayKey(.now)
  nonisolated static func == (a: Self, b: Self) -> Bool {
    a.turns == b.turns && a.advanced == b.advanced && a.delivery == b.delivery && a.liveTurn == b.liveTurn
      && a.runSlots == b.runSlots && a.botId == b.botId && a.replyFiles == b.replyFiles
      && a.revisions == b.revisions && a.inspectedToolCall == b.inspectedToolCall
      && a.today == b.today
      && TranscriptDividers.unreadTurnIndex(turns: a.turns, anchor: a.unreadAnchor)
        == TranscriptDividers.unreadTurnIndex(turns: b.turns, anchor: b.unreadAnchor)
  }
  /// One keyed list, so an opened run card stays open when a new turn lands after it.
  private enum Row: Identifiable {
    case run(RoutineRun), day(TranscriptDateDivider), unread, turn(ConversationTurn)
    var id: String {
      switch self {
      case .run(let run): run.key
      case .day(let divider): "day-" + divider.key
      case .unread: "unread-divider"
      case .turn(let turn): turn.id
      }
    }
  }
  private var rows: [Row] {
    let plan = TranscriptDividers.plan(turns: turns, unreadAnchor: unreadAnchor)
    var rows: [Row] = []
    for (index, turn) in turns.enumerated() {
      if index < runSlots.count { rows += runSlots[index].map(Row.run) }
      if index < plan.days.count, let divider = plan.days[index] { rows.append(.day(divider)) }
      if plan.unreadIndex == index { rows.append(.unread) }
      rows.append(.turn(turn))
    }
    if turns.count < runSlots.count { rows += runSlots[turns.count].map(Row.run) }
    return rows
  }
  var body: some View {
    // Only the turn holding the message on its way renders again as it goes.
    ForEach(rows) { row in
      switch row {
      case .turn(let turn):
        let ids = Set(turn.messages.map(\.id))
        ConversationTurnView(turn: turn, advanced: advanced,
          delivery: turn.messages.contains { $0.id == delivery?.id } ? delivery : nil, live: turn.id == liveTurn,
          files: replyFiles.filter { ids.contains($0.key) },
          revisions: revisions.filter { ids.contains(String($0.key.prefix { $0 != "\n" })) },
          inspectedCall: inspectedToolCall?.turnId == turn.id ? inspectedToolCall : nil)
      case .day(let divider):
        TranscriptDayDividerView(divider: divider)
      case .unread:
        TranscriptUnreadDividerView()
      case .run(let run):
        RoutineRunCard(run: run, botId: botId).id(run.key)
      }
    }
  }
}

struct ConversationTurnView: View, Equatable {
  var turn: ConversationTurn
  var advanced: Bool
  var delivery: SentEcho.Delivery? = nil
  var live = false
  /// File chips by reply, and revised email drafts, for this turn's messages only.
  var files: [String: [Artifact]] = [:]
  var revisions: [String: DraftRevision] = [:]
  var inspectedCall: InspectedToolCall? = nil
  @State private var workExpanded = false
  @Environment(\.transcriptConnected) private var connected
  @Environment(\.transcriptRecipient) private var recipient
  nonisolated static func == (a: Self, b: Self) -> Bool {
    a.turn == b.turn && a.advanced == b.advanced && a.delivery == b.delivery && a.live == b.live && a.files == b.files && a.revisions == b.revisions && a.inspectedCall == b.inspectedCall
  }
  var body: some View {
    let presentation = TurnPresentation(turn: turn, advanced: advanced)
    VStack(alignment: .leading, spacing: 18) {
      ForEach(presentation.rows) { row in
        switch row {
        case .work:
          work(presentation)
          // A T3 Code thread the work started stays in view, so Open is one tap away.
          ForEach(presentation.threads) { T3ThreadCardView(thread: $0) }
        case .message(let index, let message):
          let run = turn.replyRun(at: index, in: presentation.visible)
          MessageView(message: message, continued: run.continued, endsRun: run.endsRun, when: run.when,
            delivery: delivery?.id == message.id ? delivery?.status : nil, replyFiles: files[message.id]).id(message.id)
        case .exchanges(let messages):
          AgentExchangeGroupView(messages: messages, recipient: recipient) {
            ForEach(messages) { message in MessageView(message: message).id(message.id) }
          }
        }
      }
    }.environment(\.draftRevisions, revisions)
  }
  /// All of a turn's intermediate work behind one row, so the conversation reads as messages.
  /// Expanded, it shows the grouped views as they were: reasoning, tool calls and each activity group.
  private func work(_ presentation: TurnPresentation) -> some View {
    let hasSpecificCall = inspectedCall.map { target in
      presentation.groups.contains { group in group.messages.contains { $0.toolCall?.id == target.callId } }
    } ?? false
    return DisclosureGroup(isExpanded: $workExpanded) {
      VStack(alignment: .leading, spacing: 12) {
        if advanced && !presentation.reasoning.isEmpty { ReasoningDisclosure(parts: presentation.reasoning) }
        ForEach(presentation.groups) { group in
          ActivityGroupDisclosure(
            group: group,
            advanced: advanced,
            connected: connected,
            recipient: recipient,
            inspectedCall: inspectedCall,
            expandAllFallback: inspectedCall != nil && !hasSpecificCall
          )
        }
      }
    } label: {
      WorkLabel(summary: presentation.summary, live: live, connected: connected)
    }.font(.subheadline).disclosureIdentifier("turnWork")
      .id("turn-work-\(turn.id)")
      .onChange(of: inspectedCall, initial: true) { _, target in
        if target?.turnId == turn.id { workExpanded = true }
      }
  }
}

private struct ActivityGroupDisclosure: View {
  var group: CoordinationGroup
  var advanced: Bool
  var connected: Bool
  var recipient: String
  var inspectedCall: InspectedToolCall?
  var expandAllFallback: Bool
  @State private var expanded = false

  var body: some View {
    DisclosureGroup(isExpanded: $expanded) {
      ForEach(group.messages) { message in
        activityRow(message)
        ForEach(message.files ?? []) { FileAttachmentView(file: $0) }
      }
    } label: {
      HStack(spacing: 8) {
        Text(group.id)
        Text("\(group.messages.count)").font(.caption).foregroundStyle(Palette.muted)
        if group.messages.contains(where: { $0.toolCall?.status == "running" }) {
          Text(connected ? "Running" : "Last seen running").font(.caption).foregroundStyle(Palette.muted)
        }
      }
    }.disclosureIdentifier(group.id)
      .onChange(of: inspectedCall, initial: true) { _, target in
        guard let target else { return }
        if expandAllFallback || group.messages.contains(where: { $0.toolCall?.id == target.callId }) {
          expanded = true
        }
      }
  }
  /// As the web's ToolCalls: an agent exchange first, then a tool call, then other activity.
  @ViewBuilder private func activityRow(_ message: Message) -> some View {
    if message.isAgentExchange {
      AgentExchangeView(message: message, recipient: recipient)
    } else if let call = message.toolCall {
      if advanced {
        ToolActivityView(message: message, inspectedCall: inspectedCall)
      } else {
        ActionReceiptView(call: call, inspectedCall: inspectedCall, messageId: message.id)
      }
    } else {
      DisclosureGroup(activityTitle(message)) {
        ToolOutputView(text: message.text.isEmpty ? "The tool exposed no result." : message.text)
          .font(.footnote)
      }
    }
  }
  private func activityTitle(_ message: Message) -> String {
    let title = message.presentationOrigin?.title ?? message.toolName.map(WorkTape.toolTitle) ?? message.activityGroup
    let time = message.createdAt.map { When.format($0, inline: true) } ?? ""
    return time.isEmpty ? title : "\(title) · \(time)"
  }
}
/// A turn's reasoning parts in one disclosure, as plain paragraphs, counted when there are several.
struct ReasoningDisclosure: View {
  var parts: [String]
  var body: some View {
    DisclosureGroup {
      VStack(alignment: .leading, spacing: 10) {
        ForEach(Array(parts.enumerated()), id: \.offset) { _, part in
          Text(part).font(.footnote).foregroundStyle(Palette.muted).textSelection(.enabled)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
      }.padding(.top, 4)
    } label: {
      HStack(spacing: 8) {
        Text("Reasoning")
        if parts.count > 1 { Text("\(parts.count)").font(.caption).foregroundStyle(Palette.muted) }
      }
    }.disclosureIdentifier("Reasoning")
  }
}

/// A turn's rows as the transcript shows them: its messages, with all intermediate work folded into
/// one `work` row where the first of it would have been.
enum TranscriptRow: Identifiable, Equatable {
  case message(Int, Message)
  case exchanges([Message])
  case work
  var id: String {
    switch self {
    case .message(_, let message): "message-" + message.id
    case .exchanges(let messages): "exchange-" + (messages.first?.id ?? "")
    case .work: "work"
    }
  }
}

/// All derived structure for one `ConversationTurn`, built once per render so each message's
/// `presentationOrigin` is evaluated at most once.
struct TurnPresentation {
  var visible: [Message]
  var rows: [TranscriptRow]
  var groups: [CoordinationGroup]
  var activityGroups: [CoordinationGroup]
  var reasoning: [String]
  var summary: WorkSummary
  var threads: [T3Thread]

  init(turn: ConversationTurn, advanced: Bool) {
    let messages = turn.messages
    var origins: [MessageOrigin?] = []
    origins.reserveCapacity(messages.count)
    var baseVisible: [Message] = []
    var rawActivity: [(id: String, items: [(Message, MessageOrigin?)])] = []
    var rawActivityIndex: [String: Int] = [:]
    var reasoning: [String] = []
    var threads: [T3Thread] = []
    var minTime: Date?
    var maxTime: Date?
    var firstMessageTime: Date?

    for (idx, message) in messages.enumerated() {
      let origin = message.presentationOrigin
      origins.append(origin)
      let isInternal = message.isInternalActivity(origin: origin)
      if message.isConversationVisible(origin: origin) {
        baseVisible.append(message)
      }
      if !isInternal && message.role == "assistant", let raw = message.reasoning {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty { reasoning.append(trimmed) }
      }
      if isInternal || message.isToolActivity || message.toolCall != nil {
        let label = isInternal ? message.activityGroup(origin: origin) : "Tool calls"
        if let index = rawActivityIndex[label] {
          rawActivity[index].items.append((message, origin))
        } else {
          rawActivityIndex[label] = rawActivity.count
          rawActivity.append((label, [(message, origin)]))
        }
      }
      if let call = message.toolCall, let thread = T3Thread.from(call) {
        threads.append(thread)
      }
      if let created = message.createdAt.flatMap(ServerDate.parse) {
        if idx == 0 { firstMessageTime = created }
        if minTime == nil || created < minTime! { minTime = created }
        if maxTime == nil || created > maxTime! { maxTime = created }
      }
      if let started = message.toolCall?.startedAt.flatMap(ServerDate.parse) {
        if minTime == nil || started < minTime! { minTime = started }
        if maxTime == nil || started > maxTime! { maxTime = started }
      }
      if let completed = message.toolCall?.completedAt.flatMap(ServerDate.parse) {
        if minTime == nil || completed < minTime! { minTime = completed }
        if maxTime == nil || completed > maxTime! { maxTime = completed }
      }
    }

    let activityGroups = rawActivity.map { CoordinationGroup(id: $0.id, messages: $0.items.map(\.0)) }

    var groups: [CoordinationGroup] = []
    var groupIndex: [String: Int] = [:]
    for bucket in rawActivity {
      for (message, origin) in bucket.items {
        guard let work = AgentHandoff.workMessage(message, origin: origin) else { continue }
        let workOrigin = work.origin == message.origin && work.role == message.role ? origin : work.presentationOrigin
        let label = work.isInternalActivity(origin: workOrigin) ? work.activityGroup(origin: workOrigin) : "Tool calls"
        if let index = groupIndex[label] {
          groups[index].messages.append(work)
        } else {
          groupIndex[label] = groups.count
          groups.append(CoordinationGroup(id: label, messages: [work]))
        }
      }
    }

    let hasActivity = !activityGroups.isEmpty
    var needsReasoning = advanced && !reasoning.isEmpty
    var anchor: String?
    var sawWork = false
    for message in baseVisible {
      if needsReasoning && message.role != "user" {
        needsReasoning = false
        sawWork = true
      }
      if hasActivity && message.id == turn.replyStart {
        sawWork = true
      }
      if sawWork {
        anchor = message.id
        break
      }
    }

    let hasWork = !groups.isEmpty || (advanced && !reasoning.isEmpty)
    let shown = AgentHandoff.displayMessages(messages, origins: origins)
    var visible: [Message] = []
    var visibleIndex: [String: Int] = [:]
    for (message, origin) in shown {
      if message.isConversationVisible(origin: origin) || message.isAgentExchange(origin: origin) {
        let offset = visible.count
        visible.append(message)
        if visibleIndex[message.id] == nil { visibleIndex[message.id] = offset }
      }
    }

    var rows: [TranscriptRow] = []
    var placedWork = false
    var precedingExchange = false
    for (message, origin) in shown {
      if hasWork && message.id == anchor {
        rows.append(.work)
        placedWork = true
      }
      let isExchange = message.isAgentExchange(origin: origin)
      if isExchange {
        if precedingExchange, case .exchanges(let previous) = rows.last {
          rows[rows.count - 1] = .exchanges(previous + [message])
        } else {
          rows.append(.exchanges([message]))
        }
      } else if let index = visibleIndex[message.id] {
        rows.append(.message(index, message))
      }
      precedingExchange = isExchange
    }
    if hasWork && !placedWork { rows.append(.work) }

    self.visible = visible
    self.rows = rows
    self.groups = groups
    self.activityGroups = activityGroups
    self.reasoning = reasoning
    self.summary = WorkSummary(
      counts: groups.map { WorkSummary.Count(group: $0.id, count: $0.messages.count) },
      reasoning: !reasoning.isEmpty,
      started: firstMessageTime ?? minTime,
      ended: maxTime
    )
    self.threads = threads
  }
}

extension ConversationTurn {
  var intermediateGroups: [CoordinationGroup] {
    TurnPresentation(turn: self, advanced: false).groups
  }
  var displayMessages: [Message] {
    AgentHandoff.displayMessages(messages)
  }
  func transcriptRows(advanced: Bool) -> [TranscriptRow] {
    TurnPresentation(turn: self, advanced: advanced).rows
  }
}

/// Where a message sits among consecutive reply parts. Parts read as one reply, so the time goes under
/// the last, taken from an earlier part when the last has none, as on the web.
struct ReplyRun: Equatable {
  var continued: Bool
  var endsRun: Bool
  var when: String?
}
extension ConversationTurn {
  func replyRun(at index: Int, in visible: [Message]) -> ReplyRun {
    func joins(_ earlier: Int, _ later: Int) -> Bool {
      visible.indices.contains(earlier) && visible.indices.contains(later)
        && visible[earlier].role == "assistant" && visible[later].role == "assistant" && visible[later].id != replyStart
        && !visible[earlier].isAgentExchange && !visible[later].isAgentExchange
        // A progress line stands apart from the answer around it.
        && !visible[earlier].isProgressLine && !visible[later].isProgressLine
    }
    var when = visible[index].createdAt
    var at = index
    while when == nil, joins(at - 1, at) { at -= 1; when = visible[at].createdAt }
    return ReplyRun(continued: joins(index - 1, index), endsRun: !joins(index, index + 1), when: when)
  }
}

/// What the work row says: how long the turn worked, when its messages carry times, and what it did.
struct WorkSummary: Equatable {
  struct Count: Equatable { var group: String; var count: Int }
  var counts: [Count]
  var reasoning: Bool
  var started: Date?
  var ended: Date?
  init(counts: [Count], reasoning: Bool, started: Date?, ended: Date?) {
    self.counts = counts
    self.reasoning = reasoning
    self.started = started
    self.ended = ended
  }
  init(_ turn: ConversationTurn) {
    self = TurnPresentation(turn: turn, advanced: false).summary
  }
  /// The groups in words, such as "3 tool calls, 1 subagent".
  var detail: String {
    counts.map { "\($0.count) \(Self.noun($0.group, $0.count))" }.joined(separator: ", ")
  }
  static func noun(_ group: String, _ count: Int) -> String {
    let one = count == 1
    switch group {
    case "Subagents": return one ? "subagent" : "subagents"
    case "Bot messages": return one ? "bot message" : "bot messages"
    case "Scheduled jobs": return one ? "scheduled handoff" : "scheduled handoffs"
    case "Background processes": return one ? "background process" : "background processes"
    case "Diagnostics": return one ? "diagnostic" : "diagnostics"
    default: return one ? "tool call" : "tool calls"
    }
  }
  /// "Worked for 2m 14s · 3 tool calls, 1 subagent"; while working, the time so far.
  func label(live: Bool, now: Date = Date()) -> String {
    let end = live ? now : ended
    let seconds = started.flatMap { start in end.map { $0.timeIntervalSince(start) } }.flatMap { $0 >= 1 ? $0 : nil }
    let lead = seconds.map { "\(live ? "Working" : "Worked") for \(Self.duration($0))" } ?? (live ? "Working" : nil)
    let what = detail.isEmpty ? (reasoning && lead == nil ? "Reasoning" : nil) : detail
    return [lead, what].compactMap { $0 }.joined(separator: " · ")
  }
  static func duration(_ seconds: TimeInterval) -> String {
    let total = Int(seconds.rounded(.down))
    if total < 60 { return "\(total)s" }
    if total < 3600 { return total % 60 == 0 ? "\(total / 60)m" : "\(total / 60)m \(total % 60)s" }
    let minutes = total / 60 % 60
    return minutes == 0 ? "\(total / 3600)h" : "\(total / 3600)h \(minutes)m"
  }
}
/// The work row's label. While the turn works, its time ticks each second.
private struct WorkLabel: View {
  var summary: WorkSummary
  var live: Bool
  var connected: Bool
  var body: some View {
    if live && summary.started != nil && connected {
      TimelineView(.periodic(from: .now, by: 1)) { context in text(summary.label(live: true, now: context.date)) }
    } else {
      text(summary.label(live: live && connected))
    }
  }
  private func text(_ value: String) -> some View {
    Text(value).foregroundStyle(Palette.muted).frame(maxWidth: .infinity, alignment: .leading)
  }
}

/// The transcript's disclosures: a small chevron before the label that turns as it opens, a plain
/// label in the row's own color, and the content indented under it.
struct TranscriptDisclosureStyle: DisclosureGroupStyle {
  func makeBody(configuration: Configuration) -> some View { Disclosure(configuration: configuration) }
  private struct Disclosure: View {
    let configuration: DisclosureGroupStyleConfiguration
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.disclosureIdentifier) private var identifier
    @Environment(\.disclosureNested) private var nested
    /// How far a row's 44 points reach past its place in the text. Open and nested rows sit 8 points from the
    /// next one, so each takes half that gap and they never cover each other.
    private var reachUp: CGFloat { nested ? 4 : 9 }
    private var reachDown: CGFloat { nested || configuration.isExpanded ? 4 : 9 }
    var body: some View {
      VStack(alignment: .leading, spacing: 8) {
        Button {
          withAnimation(reduceMotion ? nil : .easeOut(duration: 0.2)) { configuration.isExpanded.toggle() }
        } label: {
          HStack(alignment: .firstTextBaseline, spacing: 8) {
            Image(systemName: "chevron.right").font(.caption2.weight(.bold)).foregroundStyle(Palette.secondaryText)
              .rotationEffect(.degrees(configuration.isExpanded ? 90 : 0)).accessibilityHidden(true)
            configuration.label.frame(maxWidth: .infinity, alignment: .leading)
          }.padding(.vertical, 13).contentShape(Rectangle())
        }.buttonStyle(.plain)
          .padding(.top, -reachUp).padding(.bottom, -reachDown)
          .accessibilityIdentifier(identifier ?? "")
          .accessibilityValue(configuration.isExpanded ? "Expanded" : "Collapsed")
          .accessibilityHint(configuration.isExpanded ? "Hides the details" : "Shows the details")
        if configuration.isExpanded {
          // A disclosure's content starts again from the system style, so nested ones are styled here.
          configuration.content.padding(.leading, 18).frame(maxWidth: .infinity, alignment: .leading)
            .environment(\.disclosureIdentifier, nil).environment(\.disclosureNested, true).disclosureGroupStyle(TranscriptDisclosureStyle())
        }
      }
    }
  }
}

extension Message {
  /// A person's message, as the web's `isHumanMessage` reads it: a user row whose origin is absent
  /// or explicitly `human`, never activity. Retry and prompt recall both use it.
  var isHumanMessage: Bool {
    guard role == "user", !isInternalActivity else { return false }
    let kind = presentationOrigin?.kind
    return kind == nil || kind == "human"
  }
}

/// Whether the latest turn offers Retry (contract C1): its run failed, and the person's latest
/// message has no reply text after it. Activity rows and empty assistant rows do not count as a reply.
enum RetryTurn {
  static func target(_ conversation: Conversation) -> Message? {
    guard conversation.activity.state == .failed, let index = conversation.messages.lastIndex(where: \.isHumanMessage) else { return nil }
    let replied = conversation.messages[(index + 1)...].contains {
      $0.role == "assistant" && !$0.isProgressLine && !$0.isInternalActivity && !$0.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }
    let message = conversation.messages[index]
    // Only a saved message can be retried; a live row never counts.
    guard !replied, !message.id.hasSuffix("-inflight"), !message.text.isEmpty || !(message.files ?? []).isEmpty else { return nil }
    return message
  }
  /// The request ID for retrying one failed turn, the same on every device as the web's
  /// `src/shared/retry-id.ts` derives it: a version 8 UUID from SHA-256 over `wildbots-retry`, the
  /// assistant, the retried message and the failed run (empty without one), joined with NUL.
  static func requestId(botId: String, retryOf: String, runId: String) -> String {
    var bytes = Array(SHA256.hash(data: Data(["wildbots-retry", botId, retryOf, runId].joined(separator: "\u{0}").utf8)).prefix(16))
    bytes[6] = (bytes[6] & 0x0F) | 0x80
    bytes[8] = (bytes[8] & 0x3F) | 0x80
    let hex = bytes.map { String(format: "%02x", $0) }.joined()
    return [hex.prefix(8), hex.dropFirst(8).prefix(4), hex.dropFirst(12).prefix(4), hex.dropFirst(16).prefix(4), hex.dropFirst(20)]
      .map(String.init).joined(separator: "-")
  }
  static let refusedNotice = "WildBots didn't take the retry."
  static let checkingNotice = "Checking whether the retry arrived…"
  static let unconfirmedNotice = "The server hasn't confirmed the retry yet. It's being checked and won't be sent again. If it never arrives, send the message again from the message box."
}

/// The latest settled assistant reply that can be regenerated ("Try again"), paired with the
/// preceding human prompt, matching `regenerateTarget` in `src/app/transcript-logic.ts`.
enum RegenerateReply {
  struct Target: Equatable {
    var replyId: String
    var prompt: Message
  }
  static func target(_ conversation: Conversation) -> Target? {
    guard conversation.activity.state == .idle || conversation.activity.state == .done else { return nil }
    var replyIndex: Int?
    for index in conversation.messages.indices.reversed() {
      let message = conversation.messages[index]
      if message.role == "tool" || message.isProgressLine || message.isInternalActivity || message.isToolActivity { continue }
      if message.id.hasSuffix("-inflight") { return nil }
      if message.role == "assistant", !message.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        replyIndex = index
        break
      }
      if message.isHumanMessage { return nil }
    }
    guard let replyIndex else { return nil }
    for index in (0..<replyIndex).reversed() {
      let candidate = conversation.messages[index]
      if candidate.isHumanMessage, !candidate.id.hasSuffix("-inflight"),
        !candidate.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !(candidate.files ?? []).isEmpty
      {
        return Target(replyId: conversation.messages[replyIndex].id, prompt: candidate)
      }
    }
    return nil
  }
}

/// Lightweight message and context size summary for the open conversation, matching
/// `conversationContextSummary` in `src/app/transcript-logic.ts`.
struct ConversationContextSummary: Equatable {
  var loaded: Int
  var total: Int
  var earlier: Int
  var words: Int
  var chars: Int
  init(_ conversation: Conversation) {
    var loaded = 0
    var words = 0
    var chars = 0
    for message in conversation.messages {
      if message.role == "tool" || message.isProgressLine || message.isInternalActivity || message.isToolActivity
        || message.id.hasSuffix("-inflight")
      { continue }
      loaded += 1
      let text = message.text.trimmingCharacters(in: .whitespacesAndNewlines)
      if !text.isEmpty {
        chars += text.utf16.count
        words += text.split(whereSeparator: \.isWhitespace).count
      }
    }
    let earlier = conversation.earlier ?? 0
    self.loaded = loaded
    self.earlier = earlier
    self.total = loaded + earlier
    self.words = words
    self.chars = chars
  }
}

private struct DisclosureIdentifierKey: EnvironmentKey { static let defaultValue: String? = nil }
private struct DisclosureNestedKey: EnvironmentKey { static let defaultValue = false }
extension EnvironmentValues {
  /// The identifier a transcript disclosure gives its toggle, and not the rows inside it.
  var disclosureIdentifier: String? {
    get { self[DisclosureIdentifierKey.self] }
    set { self[DisclosureIdentifierKey.self] = newValue }
  }
  /// Whether a transcript disclosure lies inside another.
  var disclosureNested: Bool {
    get { self[DisclosureNestedKey.self] }
    set { self[DisclosureNestedKey.self] = newValue }
  }
}
extension View {
  func disclosureIdentifier(_ identifier: String) -> some View { environment(\.disclosureIdentifier, identifier) }
}
