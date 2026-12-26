import SwiftUI

/// A routine run's normalized status. Older servers omit it, and a newer word reads as unknown.
enum RoutineRunStatus: String, Equatable, Hashable {
  // stopped was cancelled on request and missed never ran while the server was off:
  // neither succeeded nor failed.
  case succeeded, failed, running, stopped, missed, skipped, unknown
}

/// A group chat a run could not post to. One the viewer can't open has no ID.
struct FailedRoom: Decodable, Equatable, Hashable { var id: String; var name: String }

/// One run of an assistant's routine, as `GET /bots/:botId/routine-runs` lists it.
struct RoutineRun: Decodable, Identifiable, Equatable, Hashable {
  var id: String
  var routineId: String
  var routineName: String
  var startedAt: String?
  var finishedAt: String?
  var status: RoutineRunStatus
  var skipReason: String?
  var nextRunAt: String?
  var deliveryFailed: Bool
  var error: String?
  var preview: String?
  var previewOnly: Bool
  var failedRooms: [FailedRoom]
  /// Result IDs are unique within a routine, so the card's identity names both.
  var key: String { "run:\(routineId):\(id)" }
  private enum CodingKeys: String, CodingKey { case id, routineId, routineName, startedAt, finishedAt, status, skipReason, nextRunAt, deliveryFailed, error, preview, previewOnly, failedRooms }
  init(id: String, routineId: String, routineName: String, startedAt: String? = nil, finishedAt: String? = nil, status: RoutineRunStatus = .unknown,
    skipReason: String? = nil, deliveryFailed: Bool = false, error: String? = nil, preview: String? = nil, previewOnly: Bool = false,
    failedRooms: [FailedRoom] = []) {
    self.id = id; self.routineId = routineId; self.routineName = routineName; self.startedAt = startedAt; self.finishedAt = finishedAt
    self.status = status; self.skipReason = skipReason; self.deliveryFailed = deliveryFailed; self.error = error
    self.preview = preview; self.previewOnly = previewOnly; self.failedRooms = failedRooms
  }
  init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    id = try container.decode(String.self, forKey: .id)
    routineId = try container.decode(String.self, forKey: .routineId)
    routineName = try container.decode(String.self, forKey: .routineName)
    startedAt = try container.decodeIfPresent(String.self, forKey: .startedAt)
    finishedAt = try container.decodeIfPresent(String.self, forKey: .finishedAt)
    status = RoutineRunStatus(rawValue: (try? container.decodeIfPresent(String.self, forKey: .status)) ?? "") ?? .unknown
    skipReason = try container.decodeIfPresent(String.self, forKey: .skipReason)
    nextRunAt = try container.decodeIfPresent(String.self, forKey: .nextRunAt)
    deliveryFailed = (try? container.decodeIfPresent(Bool.self, forKey: .deliveryFailed)) ?? false
    error = try container.decodeIfPresent(String.self, forKey: .error)
    preview = try container.decodeIfPresent(String.self, forKey: .preview)
    previewOnly = try container.decodeIfPresent(Bool.self, forKey: .previewOnly) ?? false
    failedRooms = try container.decodeIfPresent([FailedRoom].self, forKey: .failedRooms) ?? []
  }
}
struct RoutineRunPage: Decodable { var runs: [RoutineRun]; var unavailable: [String]? }
/// A routine whose runs this person keeps out of its assistant's chat.
struct HiddenRoutineRun: Codable, Equatable, Hashable { var botId: String; var routineId: String }

/// The web's src/shared/routine-runs.ts rules: window, delivered runs, placement among turns, words.
enum RoutineRunRules {
  static func preview(_ run: RoutineRun) -> String? {
    let raw = didNotRun(run) ? run.skipReason : run.status == .failed ? run.error ?? run.preview
      : failedRoomsText(run.failedRooms) ?? run.preview
    guard let raw else { return nil }
    let words = PlainTextTitle.preview(raw)
    return words.isEmpty ? nil : words
  }
  static func didNotRun(_ run: RoutineRun) -> Bool { run.status == .skipped || run.status == .missed }
  /// What a run says about group chats it could not post to.
  static func failedRoomsText(_ rooms: [FailedRoom]?) -> String? {
    guard let rooms, !rooms.isEmpty else { return nil }
    return "Couldn't post to \(rooms.map(\.name).joined(separator: ", "))."
  }
  /// It ran, but not everything it posts arrived.
  static func partlyDelivered(_ run: RoutineRun) -> Bool {
    run.status == .succeeded && (run.deliveryFailed || !run.failedRooms.isEmpty)
  }
  static func time(_ run: RoutineRun) -> Date? { (run.startedAt ?? run.finishedAt).flatMap(ServerDate.parse) }
  static func label(_ run: RoutineRun) -> String {
    if run.status == .succeeded && run.deliveryFailed { return "Finished, not delivered" }
    if run.status == .succeeded && !run.failedRooms.isEmpty { return "Finished, group post failed" }
    switch run.status {
    case .succeeded: return "Succeeded"
    case .failed: return "Failed"
    case .running: return "Running"
    case .stopped: return "Stopped"
    case .skipped: return "Skipped"
    case .missed: return "Didn't run"
    case .unknown: return "Status unknown"
    }
  }
  /// Whether the status word shows beside the name, because the run needs a look.
  static func flagged(_ run: RoutineRun) -> Bool {
    didNotRun(run) || run.status == .failed || run.status == .running || partlyDelivered(run)
  }
  /// The app's status colors, each 3:1 or better against the card in both themes.
  static func color(_ run: RoutineRun) -> Color {
    if partlyDelivered(run) { return Palette.attention }
    switch run.status {
    case .succeeded: return Palette.accent
    case .failed: return Palette.danger
    case .running, .missed: return Palette.attention
    case .skipped, .stopped, .unknown: return Palette.muted
    }
  }
  static func hidden(_ preferences: Preferences?, botId: String, routineId: String) -> Bool {
    preferences?.hiddenRoutineRuns?.contains(HiddenRoutineRun(botId: botId, routineId: routineId)) == true
  }
  static func withShown(_ preferences: Preferences, botId: String, routineId: String, shown: Bool) -> Preferences {
    var value = preferences
    var rest = (value.hiddenRoutineRuns ?? []).filter { $0.botId != botId || $0.routineId != routineId }
    if !shown { rest.append(HiddenRoutineRun(botId: botId, routineId: routineId)) }
    value.hiddenRoutineRuns = rest
    return value
  }
  /// Dated, not hidden, and no older than the oldest loaded message unless history reaches the start.
  static func inWindow(_ runs: [RoutineRun], oldest: String?, complete: Bool, hidden: Set<String>) -> [RoutineRun] {
    let start = oldest.flatMap(ServerDate.parse)
    if !complete && start == nil { return [] }
    return runs.filter { run in
      guard let at = time(run), !hidden.contains(run.routineId) else { return false }
      return complete || at >= start!
    }.sorted { time($0)! < time($1)! }
  }
  /// The routine name a scheduled delivery names, lowercased without a legacy "[bot:<id>] " prefix.
  static func deliveredName(_ text: String) -> String? {
    for pattern in [#"^\[Cronjob "([^\n]+)" output [—-] scheduled job"#, #"^\[Cron delivery: ([^\n\]]+)\]"#] {
      if let match = text.range(of: pattern, options: .regularExpression) {
        let head = String(text[match])
        let name: String
        if pattern.hasPrefix(#"^\[Cronjob"#) {
          let body = head.dropFirst("[Cronjob \"".count)
          name = body.range(of: "\" output ", options: .backwards).map { String(body[..<$0.lowerBound]) } ?? ""
        } else {
          name = String(head.dropFirst("[Cron delivery: ".count).dropLast())
        }
        return plain(name)
      }
    }
    return nil
  }
  private static func plain(_ name: String) -> String {
    name.replacingOccurrences(of: #"^\[bot:[^\]]+\]\s*"#, with: "", options: .regularExpression)
      .trimmingCharacters(in: .whitespaces).lowercased()
  }
  static let deliveryBefore: TimeInterval = 60
  static let deliveryAfter: TimeInterval = 30 * 60
  private static let routineRunMessagePrefix = "routine-run-"
  private static func canonicalRunId(for message: Message) -> String? {
    if let originRunId = message.origin?.runId?.trimmingCharacters(in: .whitespacesAndNewlines), !originRunId.isEmpty {
      return originRunId
    }
    if message.id.hasPrefix(routineRunMessagePrefix) {
      let suffix = String(message.id.dropFirst(routineRunMessagePrefix.count))
      if !suffix.isEmpty { return suffix }
    }
    return nil
  }
  private static func canonicalRoutineId(for message: Message) -> String? {
    guard let originRoutineId = message.origin?.routineId?.trimmingCharacters(in: .whitespacesAndNewlines),
      !originRoutineId.isEmpty else { return nil }
    return originRoutineId
  }
  /// Each delivery claims its run in priority order: canonical run ID, canonical routine ID inside the
  /// delivery window, and finally the legacy name-prefix heuristic when no canonical identity is present.
  static func delivered(_ runs: [RoutineRun], messages: [Message]) -> Set<String> {
    var claimed = Set<String>()
    // 1. Canonical run ID match.
    for message in messages {
      guard let runId = canonicalRunId(for: message) else { continue }
      let routineId = canonicalRoutineId(for: message)
      if let matched = runs.first(where: { run in
        !claimed.contains(run.key) && run.id == runId && (routineId == nil || run.routineId == routineId)
      }) {
        claimed.insert(matched.key)
      }
    }
    // 2. Canonical routine ID match within the delivery window (only when canonical run ID is absent).
    for message in messages {
      guard canonicalRunId(for: message) == nil, let routineId = canonicalRoutineId(for: message),
        let at = message.createdAt.flatMap(ServerDate.parse) else { continue }
      var best: (key: String, gap: TimeInterval)?
      for run in runs where !claimed.contains(run.key) && run.routineId == routineId {
        guard let start = time(run) else { continue }
        let end = run.finishedAt.flatMap(ServerDate.parse) ?? start
        guard at >= start - deliveryBefore, at <= end + deliveryAfter else { continue }
        let gap = abs(at.timeIntervalSince(end))
        if best == nil || gap < best!.gap { best = (run.key, gap) }
      }
      if let best { claimed.insert(best.key) }
    }
    // 3. Legacy name-prefix + timestamp heuristic only when no canonical run/routine identity is present.
    for message in messages {
      guard canonicalRunId(for: message) == nil, canonicalRoutineId(for: message) == nil,
        let name = deliveredName(message.text), let at = message.createdAt.flatMap(ServerDate.parse) else { continue }
      var best: (key: String, gap: TimeInterval)?
      for run in runs where !claimed.contains(run.key) && (plain(run.routineName) == name || run.routineId.lowercased() == name) {
        guard let start = time(run) else { continue }
        let end = run.finishedAt.flatMap(ServerDate.parse) ?? start
        guard at >= start - deliveryBefore, at <= end + deliveryAfter else { continue }
        let gap = abs(at.timeIntervalSince(end))
        if best == nil || gap < best!.gap { best = (run.key, gap) }
      }
      if let best { claimed.insert(best.key) }
    }
    // The chat has the message, but only the run says which group chats missed it.
    return claimed.subtracting(runs.filter { !$0.failedRooms.isEmpty }.map(\.key))
  }
  /// `slots[i]` precede turn `i`; the last slot follows the last turn. An undated turn keeps the previous time.
  static func place(turnTimes: [String?], runs: [RoutineRun]) -> [[RoutineRun]] {
    var slots = Array(repeating: [RoutineRun](), count: turnTimes.count + 1)
    var previous = Date.distantPast
    let times = turnTimes.map { value -> Date in
      if let at = value.flatMap(ServerDate.parse) { previous = max(previous, at) }
      return previous
    }
    for run in runs.sorted(by: { (time($0) ?? .distantPast) < (time($1) ?? .distantPast) }) {
      let at = time(run) ?? .distantPast
      slots[times.firstIndex { $0 > at } ?? turnTimes.count].append(run)
    }
    return slots
  }
  static func oldestSaved(_ conversation: Conversation) -> String? {
    conversation.messages.first { $0.createdAt != nil && !$0.id.hasSuffix("-inflight") }?.createdAt
  }
  /// The runs shown in a conversation: in its window and not already shown by a delivery.
  static func shown(_ runs: [RoutineRun], conversation: Conversation, hidden: Set<String>) -> [RoutineRun] {
    let window = inWindow(runs, oldest: oldestSaved(conversation),
      complete: (conversation.earlier ?? 0) == 0, hidden: hidden)
    let delivered = delivered(window, messages: conversation.messages)
    return window.filter { !delivered.contains($0.key) }
  }
  static let poll: Duration = .seconds(60)
  static let runningPoll: Duration = .seconds(15)
}

/// Where routine runs sit among the turns. Placing them parses dates and matches delivery messages, so
/// it is done again only when a run, a hidden routine, a turn's start or a saved message changes, not for
/// each piece of a streamed reply.
@MainActor final class RoutineRunPlacement {
  private struct Saved: Equatable { var id: String; var createdAt: String?; var origin: MessageOrigin?; var text: String }
  private struct Inputs: Equatable {
    var runs: [RoutineRun]
    var hidden: Set<String>
    var complete: Bool
    var turnTimes: [String?]
    var messages: [Saved]
  }
  private var inputs: Inputs?
  private var slots: [[RoutineRun]] = []
  /// How many times the runs were placed.
  private(set) var placements = 0

  /// `RoutineRunRules.place` of the runs `RoutineRunRules.shown` allows; empty when none show.
  func slots(runs: [RoutineRun], conversation: Conversation, hidden: Set<String>, turnTimes: [String?]) -> [[RoutineRun]] {
    // A reply still arriving grows its text, which names no delivery.
    let next = Inputs(runs: runs, hidden: hidden, complete: (conversation.earlier ?? 0) == 0, turnTimes: turnTimes,
      messages: conversation.messages.map {
        Saved(id: $0.id, createdAt: $0.createdAt, origin: $0.origin, text: $0.id.hasSuffix("-inflight") ? "" : $0.text)
      })
    if next == inputs { return slots }
    inputs = next
    placements += 1
    let shown = RoutineRunRules.shown(runs, conversation: conversation, hidden: hidden)
    slots = shown.isEmpty ? [] : RoutineRunRules.place(turnTimes: turnTimes, runs: shown)
    return slots
  }
}

extension ConversationTurn {
  /// When the turn started, for placing routine runs: its first dated message.
  var startedAt: String? { messages.first { $0.createdAt != nil }?.createdAt }
}

extension AppStore {
  /// Shows or hides a routine's runs in its assistant's chat for this person, with the same save queue as Settings.
  func setRunsShown(botId: String, routineId: String, shown: Bool) {
    guard let preferences = preferencesDraft ?? bootstrap?.preferences else { return }
    queuePreferences(RoutineRunRules.withShown(preferences, botId: botId, routineId: routineId, shown: shown))
  }
  var currentPreferences: Preferences? { preferencesDraft ?? bootstrap?.preferences }
}

/// One routine run in the transcript, collapsed by default, as the web's RoutineRunCard.
struct RoutineRunCard: View, Equatable {
  var run: RoutineRun
  var botId: String
  @Environment(AppStore.self) private var store
  @Environment(\.colorScheme) private var scheme
  /// Hides a routine's runs from the chat on screen; the conversation offers Undo.
  @Environment(\.transcriptActionsRelay) private var transcriptActions
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var open = false
  @State private var output: RoutineOutput?
  @State private var error: String?
  @State private var notice: String?
  nonisolated static func == (a: Self, b: Self) -> Bool { a.run == b.run && a.botId == b.botId }
  private var status: String { RoutineRunRules.label(run) }
  private var preview: String? { RoutineRunRules.preview(run) }
  private var path: String {
    "/bots/\(APIClient.component(botId))/routines/\(APIClient.component(run.routineId))/results/\(APIClient.component(run.id))"
  }
  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      Button {
        withAnimation(reduceMotion ? nil : .easeOut(duration: 0.2)) { open.toggle() }
      } label: { summary }
        .buttonStyle(.plain)
        .accessibilityLabel("\(run.routineName), \(status), \((run.startedAt ?? run.finishedAt).map { When.format($0) } ?? "")")
        .accessibilityValue(open ? "Expanded" : ["Collapsed", preview].compactMap { $0 }.joined(separator: ". "))
        .accessibilityHint(open ? "Hides the run's output" : "Shows the run's output")
        .accessibilityIdentifier("routineRun-\(run.id)")
      if open { details.padding(.horizontal, 14).padding(.bottom, 14).transition(.opacity) }
    }
    .background(Palette.raised(scheme), in: RoundedRectangle(cornerRadius: 14))
    .overlay(RoundedRectangle(cornerRadius: 14).stroke(Palette.line, lineWidth: 1))
    .contextMenu {
      Button("All results", systemImage: "list.bullet.rectangle") { openResults() }
      Button("Hide this routine in chat", systemImage: "eye.slash") { transcriptActions?.hideRoutineRuns(run) }
    }
    .task(id: open ? "\(store.scope ?? ""):\(run.key):\(run.status.rawValue):\(run.finishedAt ?? "")" : nil) { if open { await load() } }
  }
  private var summary: some View {
    HStack(alignment: .firstTextBaseline, spacing: 12) {
      RunDot(run: run).alignmentGuide(.firstTextBaseline) { $0[VerticalAlignment.center] + 5 }
      VStack(alignment: .leading, spacing: 2) {
        Text(run.routineName).font(.subheadline.weight(.semibold)).foregroundStyle(.primary)
        HStack(spacing: 8) {
          if RoutineRunRules.flagged(run) && !open { Text(status).fontWeight(.semibold).foregroundStyle(RoutineRunRules.color(run)) }
          if let at = run.startedAt ?? run.finishedAt { WhenText(value: at) }
        }.font(.caption).foregroundStyle(Palette.messageMetadata)
        if !open, let preview { Text(preview).font(.footnote).foregroundStyle(Palette.muted).lineLimit(2) }
      }.frame(maxWidth: .infinity, alignment: .leading)
      Image(systemName: "chevron.right").font(.caption2.weight(.bold)).foregroundStyle(Palette.secondaryText)
        .rotationEffect(.degrees(open ? 90 : 0)).accessibilityHidden(true)
    }.padding(.horizontal, 14).padding(.vertical, 11).frame(minHeight: 44).contentShape(Rectangle())
  }
  @ViewBuilder private var details: some View {
    VStack(alignment: .leading, spacing: 12) {
      HStack(spacing: 16) {
        HStack(spacing: 6) { RunDot(run: run, size: 8); Text(status) }
        if let started = run.startedAt { Text("Started \(When.format(started, inline: true))") }
      }.font(.caption).foregroundStyle(Palette.messageMetadata)
        .accessibilityElement(children: .combine).accessibilityIdentifier("routineRunStatus")
      if let rooms = RoutineRunRules.failedRoomsText(run.failedRooms) {
        Text(rooms).font(.footnote).accessibilityIdentifier("routineRunFailedRooms")
      }
      if RoutineRunRules.didNotRun(run) {
        if let reason = run.skipReason { Text(reason).font(.footnote) }
        if let next = run.nextRunAt { Text("Next run \(When.format(next, inline: true, relative: false))").font(.footnote).accessibilityIdentifier("routineRunNext") }
      }
      if run.status == .failed, let failure = run.error { Text(failure).font(.footnote).foregroundStyle(Palette.danger) }
      if run.deliveryFailed { Text("The server couldn't deliver this output where the routine sends it.").font(.footnote).foregroundStyle(Palette.muted) }
      if let error { Text(error).font(.footnote).foregroundStyle(Palette.danger) }
      else if let output {
        if output.previewOnly { Text("The server saved a preview of this script run. The full output stays in its cron output files.").font(.footnote).foregroundStyle(Palette.muted) }
        if output.messages.isEmpty { Text("No output was saved for this run.").font(.footnote).foregroundStyle(Palette.muted) }
        ForEach(output.messages) { message in
          MarkdownView(text: message.text)
          ForEach(message.files ?? []) { FileAttachmentView(file: $0) }
        }.accessibilityIdentifier("routineRunOutput")
      } else {
        HStack(spacing: 8) { ProgressView(); Text("Loading output…") }.font(.footnote).foregroundStyle(Palette.muted)
      }
      if let notice { Text(notice).font(.footnote).foregroundStyle(Palette.muted) }
      ViewThatFits(in: .horizontal) {
        HStack(spacing: 8) { actions }
        VStack(alignment: .leading, spacing: 8) { actions }
      }
    }
  }
  @ViewBuilder private var actions: some View {
    Button { Task { await save() } } label: { action("Save output", "bookmark") }
      .disabled(output == nil).accessibilityIdentifier("routineRunSave")
    Button { openResults() } label: { action("All results", "list.bullet.rectangle") }
      .accessibilityIdentifier("routineRunResults")
    Button { transcriptActions?.hideRoutineRuns(run) } label: { action("Hide this routine in chat", "eye.slash") }
      .accessibilityIdentifier("routineRunHide")
  }
  /// A 44-point target, as every phone control.
  private func action(_ title: String, _ symbol: String) -> some View {
    Label(title, systemImage: symbol).font(.subheadline).frame(minHeight: 44).contentShape(Rectangle())
  }
  private func openResults() { store.routineResult = RoutineResultDestination(botId: botId, routineId: run.routineId, resultId: run.id) }
  private func load() async {
    error = nil
    let key = run.key
    let value: RoutineOutput? = await store.run(error: $error, current: { open && run.key == key }) { try await $0.api.get(path) }
    if let value { output = value }
  }
  private func save() async {
    let pointer = SavedPointer(botId: botId, kind: "routine", routineId: run.routineId, resultId: run.id, title: Utf16Limit.clip(run.routineName, to: 120))
    let saved: SavedItem? = await store.run(error: $error) { try await $0.api.write("/saved", pointer) }
    if saved != nil { notice = "Saved to your saved items." }
  }
}

/// The status dot. Shape backs up color: unknown and running are outlines.
private struct RunDot: View {
  var run: RoutineRun
  var size: CGFloat = 10
  var body: some View {
    let color = RoutineRunRules.color(run)
    Group {
      if run.status == .succeeded && !RoutineRunRules.partlyDelivered(run) {
        Image(systemName: "checkmark").font(.system(size: size + 2, weight: .bold)).foregroundStyle(color)
      } else if run.status == .unknown || run.status == .running { Circle().strokeBorder(color, lineWidth: 2) }
      else { Circle().fill(color) }
    }.frame(width: size, height: size).accessibilityHidden(true)
  }
}

/// A new saved message refreshes the current page. A different window needs its own page.
struct RoutineRunsRequest: Equatable {
  struct Window: Equatable {
    let scope: String?
    let botId: String
    let since: String?
    var path: String {
      let base = "/bots/\(APIClient.component(botId))/routine-runs"
      return base + (since.map { "?since=\(APIClient.component($0))" } ?? "")
    }
  }
  let window: Window
  let lastSaved: String?

  init?(scope: String?, botId: String, conversation: Conversation?) {
    guard let conversation, conversation.botId == botId else { return nil }
    let complete = (conversation.earlier ?? 0) == 0
    let since = complete ? nil : RoutineRunRules.oldestSaved(conversation)
    guard complete || since != nil else { return nil }
    window = Window(scope: scope, botId: botId, since: since)
    lastSaved = conversation.messages.last { !$0.id.hasSuffix("-inflight") }?.id
  }
}

/// Reads the open assistant's routine runs while its chat is on screen.
@MainActor @Observable final class RoutineRunsFeed {
  private(set) var runs: [RoutineRun] = []
  private(set) var window: RoutineRunsRequest.Window?
  @ObservationIgnored var sleep: (Duration) async throws -> Void = { try await Task.sleep(for: $0) }

  func poll(_ store: AppStore, request: RoutineRunsRequest?) async {
    guard !Task.isCancelled else { return }
    if window != request?.window { runs = []; window = request?.window }
    guard let request else { return }
    if let since = request.window.since, ServerDate.parse(since) == nil { return }
    while !Task.isCancelled {
      let page: RoutineRunPage? = try? await store.api?.get(request.window.path)
      guard !Task.isCancelled, window == request.window,
        request == RoutineRunsRequest(scope: store.scope, botId: request.window.botId, conversation: store.conversation) else { return }
      if let page, runs != page.runs { runs = page.runs }
      let running = runs.contains { $0.status == .running }
      try? await sleep(running ? RoutineRunRules.runningPoll : RoutineRunRules.poll)
    }
  }
}
