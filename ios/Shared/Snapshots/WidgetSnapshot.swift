import Foundation

/// What the widgets know: the app's last view of the signed-in person's assistants. The widget
/// extension never receives a sign-in token, so it only ever shows this snapshot and its age.
struct WidgetSnapshot: Codable, Equatable {
  struct Assistant: Codable, Equatable, Identifiable {
    var id: String
    var name: String
    /// The bootstrap activity state's raw value.
    var activity: String
    var lastMessage: String?
    var lastMessageAt: Date?
    var color: String?
    var pinned: Bool
    /// Home pinned order (0 for the main assistant, then favorite order), so widgets and Watch
    /// keep main first within the pinned tier. Nil in snapshots written by older builds.
    var pinnedRank: Int? = nil
    /// Pending approval ID when the assistant is waiting on an approval that widgets/Watch can decline.
    var approvalId: String? = nil
    /// Active run ID when the assistant is working so widgets/Watch only stop the exact run displayed.
    var runId: String? = nil
    /// Set when the app could not confirm this state, as while the server or the assistant is out of
    /// reach. Nil in snapshots written by older builds.
    var unchecked: Bool? = nil
    /// What the pending approval asks for. Nil in snapshots written by older builds.
    var approvalTitle: String? = nil
    /// Whether the household shares this assistant, so Siri can say who will see a message. Nil in
    /// snapshots written by older builds.
    var shared: Bool? = nil
    /// The only request a glance may decline: one it can name.
    var declinable: DeclinableRequest? {
      guard let approvalId, !approvalId.isEmpty, let approvalTitle, !approvalTitle.isEmpty else { return nil }
      return DeclinableRequest(approvalId: approvalId, title: approvalTitle)
    }
    var hasPendingApproval: Bool { approvalId.map { !$0.isEmpty } ?? false }
    var needsAttention: Bool { activity == "waiting" || activity == "blocked" || hasPendingApproval }
    var isWorking: Bool { (activity == "thinking" || activity == "working") && unchecked != true }
    /// Where the assistant stands, most pressing first. Only `quiet` may count towards "All caught up".
    var standing: Standing {
      if needsAttention { return .needsYou }
      if activity == "failed" { return .failed }
      if activity == "interrupted" { return .interrupted }
      let known = activity == "idle" || ActivityPhase(rawValue: activity).map { $0 != .unknown } == true
      if unchecked == true || !known { return .unchecked }
      return isWorking ? .working : .quiet
    }
    /// Idle and disconnected have no phase of their own; the row shows the last message instead.
    var phase: ActivityPhase? {
      if activity == "disconnected" { return nil }
      if standing == .unchecked { return .unknown }
      return activity == "idle" ? nil : ActivityPhase(rawValue: activity) ?? .unknown
    }
    var status: String? {
      if hasPendingApproval && isWorking { return "Needs approval" }
      if standing == .unchecked && activity != "disconnected" && unchecked == true { return "Not checked" }
      return switch activity {
      case "idle": nil
      case "thinking": "Thinking"
      case "working": "Working"
      case "waiting": "Needs approval"
      case "blocked": "Needs your input"
      case "done": "Done"
      case "failed": "Failed"
      case "interrupted": "Interrupted"
      case "disconnected": "Connection lost"
      default: "Status unknown"
      }
    }
  }
  struct DeclinableRequest: Equatable {
    var approvalId: String
    var title: String
  }
  /// How an assistant stands, in the order widgets, the Watch and Siri show them.
  enum Standing: Equatable { case needsYou, failed, interrupted, unchecked, working, quiet }
  /// What a glance too small for words shows: one symbol, a count, and the sentence VoiceOver reads.
  struct Glance: Equatable {
    var symbol: String
    var count: Int?
    var label: String
    /// Nothing needs a look. The only case that may say "OK".
    var allClear: Bool
  }
  var scope: String
  var generatedAt: Date
  var assistants: [Assistant]

  /// Past this age the widgets ask the person to open the app instead of implying it is current.
  static let freshness: TimeInterval = 30 * 60
  func isStale(at date: Date) -> Bool { date.timeIntervalSince(generatedAt) >= Self.freshness }
  /// Entries for now and for the moment the snapshot goes stale, so widgets degrade on their
  /// own when the app is not opened.
  func timelineDates(now: Date) -> [Date] {
    let stale = generatedAt.addingTimeInterval(Self.freshness)
    return stale > now ? [now, stale] : [now]
  }
  /// Needing the person first, then failed, then interrupted or not checked, then working, then pinned
  /// (main first, then pin order), then the most recent conversation.
  var ordered: [Assistant] {
    func rank(_ value: Assistant) -> Int {
      switch value.standing {
      case .needsYou: 0
      case .failed: 1
      case .interrupted, .unchecked: 2
      case .working: 3
      case .quiet: value.pinned ? 4 : 5
      }
    }
    return assistants.enumerated().sorted { a, b in
      let (left, right) = (a.element, b.element)
      let leftRank = rank(left), rightRank = rank(right)
      if leftRank != rightRank { return leftRank < rightRank }
      if leftRank == 4, left.pinnedRank != right.pinnedRank {
        return (left.pinnedRank ?? Int.max) < (right.pinnedRank ?? Int.max)
      }
      let (leftAt, rightAt) = (left.lastMessageAt ?? .distantPast, right.lastMessageAt ?? .distantPast)
      return leftAt != rightAt ? leftAt > rightAt : a.offset < b.offset
    }.map(\.element)
  }
  var attentionCount: Int { count(.needsYou) }
  var workingCount: Int { count(.working) }
  private func count(_ standing: Standing) -> Int { assistants.filter { $0.standing == standing }.count }
  private var summaryParts: [String] {
    let attention = attentionCount, failed = count(.failed), interrupted = count(.interrupted)
    let unchecked = count(.unchecked), working = workingCount
    return [
      attention > 0 ? "\(attention) \(attention == 1 ? "needs" : "need") you" : nil,
      failed > 0 ? "\(failed) had a problem" : nil,
      interrupted > 0 ? "\(interrupted) interrupted" : nil,
      unchecked > 0 ? "\(unchecked) not checked" : nil,
      working > 0 ? "\(working) working" : nil,
    ].compactMap { $0 }
  }
  /// The most pressing part alone, for headers too narrow for `summary`.
  var shortSummary: String { summaryParts.first ?? "All caught up" }
  /// "1 needs you · 2 working", for widget headers and the Lock Screen.
  var summary: String { summaryParts.isEmpty ? "All caught up" : summaryParts.joined(separator: " · ") }
  /// An old snapshot shows a clock: no count and no "OK", since neither may still be true.
  func glance(at date: Date) -> Glance {
    if isStale(at: date) {
      return Glance(symbol: "clock.arrow.circlepath", count: nil, label: "Open WildBots to refresh", allClear: false)
    }
    let kinds: [(Int, String)] = [
      (attentionCount, ActivityPhase.waiting.symbol),
      (count(.failed), ActivityPhase.failed.symbol),
      (count(.interrupted), "pause.circle.fill"),
      (count(.unchecked), ActivityPhase.unknown.symbol),
      (workingCount, ActivityPhase.working.symbol),
    ]
    guard let first = kinds.first(where: { $0.0 > 0 }) else {
      return Glance(symbol: "checkmark.circle", count: nil, label: summary, allClear: true)
    }
    return Glance(symbol: first.1, count: first.0, label: summary, allClear: false)
  }
  /// The same snapshot, at its real age, saying which assistants the server could not vouch for.
  /// `nil` marks every one, as when the runtime is not connected.
  func marking(unchecked ids: Set<String>?) -> WidgetSnapshot {
    var next = self
    for index in next.assistants.indices where ids?.contains(next.assistants[index].id) ?? true {
      next.assistants[index].unchecked = true
    }
    return next
  }
}

/// In an extension so the memberwise initializer stays.
extension WidgetSnapshot.Assistant {
  private enum CodingKeys: String, CodingKey {
    case id, name, activity, lastMessage, lastMessageAt, color, pinned, pinnedRank, runId, unchecked, approvalTitle, shared
    /// Written under a new key: a Watch app from before approval titles reads only `approvalId`, and
    /// must not offer to decline a request it cannot show.
    case approvalId = "pendingApprovalId"
    case earlierApprovalId = "approvalId"
  }
  init(from decoder: Decoder) throws {
    let values = try decoder.container(keyedBy: CodingKeys.self)
    self.init(
      id: try values.decode(String.self, forKey: .id),
      name: try values.decode(String.self, forKey: .name),
      activity: try values.decode(String.self, forKey: .activity),
      lastMessage: try values.decodeIfPresent(String.self, forKey: .lastMessage),
      lastMessageAt: try values.decodeIfPresent(Date.self, forKey: .lastMessageAt),
      color: try values.decodeIfPresent(String.self, forKey: .color),
      pinned: try values.decode(Bool.self, forKey: .pinned),
      pinnedRank: try values.decodeIfPresent(Int.self, forKey: .pinnedRank),
      approvalId: try values.decodeIfPresent(String.self, forKey: .approvalId)
        ?? values.decodeIfPresent(String.self, forKey: .earlierApprovalId),
      runId: try values.decodeIfPresent(String.self, forKey: .runId),
      unchecked: try values.decodeIfPresent(Bool.self, forKey: .unchecked),
      approvalTitle: try values.decodeIfPresent(String.self, forKey: .approvalTitle),
      shared: try values.decodeIfPresent(Bool.self, forKey: .shared))
  }
  func encode(to encoder: Encoder) throws {
    var values = encoder.container(keyedBy: CodingKeys.self)
    try values.encode(id, forKey: .id)
    try values.encode(name, forKey: .name)
    try values.encode(activity, forKey: .activity)
    try values.encodeIfPresent(lastMessage, forKey: .lastMessage)
    try values.encodeIfPresent(lastMessageAt, forKey: .lastMessageAt)
    try values.encodeIfPresent(color, forKey: .color)
    try values.encode(pinned, forKey: .pinned)
    try values.encodeIfPresent(pinnedRank, forKey: .pinnedRank)
    try values.encodeIfPresent(approvalId, forKey: .approvalId)
    try values.encodeIfPresent(runId, forKey: .runId)
    try values.encodeIfPresent(unchecked, forKey: .unchecked)
    try values.encodeIfPresent(approvalTitle, forKey: .approvalTitle)
    try values.encodeIfPresent(shared, forKey: .shared)
  }
}

enum WidgetSnapshotWriteResult: Equatable, Sendable {
  case changed
  case unchanged
  case failed
}

/// The snapshot file in the App Group the share extension already uses.
enum WidgetSnapshotStore {
  static var defaultURL: URL? {
    FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: ShareInbox.group)?
      .appendingPathComponent("Widgets", isDirectory: true).appendingPathComponent("snapshot.json")
  }
  /// How old the stored time may get before an unchanged snapshot is written again. Rewriting on
  /// every bootstrap would reload timelines every minute; never rewriting would let the widget
  /// say "Open WildBots to refresh" while the app is in use.
  static let rewriteAge: TimeInterval = 10 * 60
  static func read(from url: URL? = defaultURL) -> WidgetSnapshot? {
    guard let url, let data = try? Data(contentsOf: url) else { return nil }
    return try? JSONDecoder().decode(WidgetSnapshot.self, from: data)
  }
  /// Writes or, for `nil`, removes the snapshot, distinguishing changed, unchanged, and failed I/O.
  @discardableResult static func writeResult(_ value: WidgetSnapshot?, to url: URL? = defaultURL) -> WidgetSnapshotWriteResult {
    guard let url else { return .unchanged }
    guard let value else {
      guard FileManager.default.fileExists(atPath: url.path) else { return .unchanged }
      do {
        try FileManager.default.removeItem(at: url)
        return .changed
      } catch {
        return .failed
      }
    }
    if var stored = read(from: url), value.generatedAt.timeIntervalSince(stored.generatedAt) < rewriteAge {
      stored.generatedAt = value.generatedAt
      if stored == value { return .unchanged }
    }
    guard let data = try? JSONEncoder().encode(value) else { return .failed }
    do {
      try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
      // Readable while the device is locked after its first unlock, for Lock Screen widgets.
      try data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
      return .changed
    } catch {
      return .failed
    }
  }
  /// Writes or, for `nil`, removes the snapshot. Returns whether widgets should reload.
  @discardableResult static func write(_ value: WidgetSnapshot?, to url: URL? = defaultURL) -> Bool {
    writeResult(value, to: url) == .changed
  }
}

/// Non-secret list of the signed-in account's routines for Shortcuts (`TryOnceIntent`) and Spotlight.
/// Never stores sign-in tokens or prompts; cleared immediately on sign-out or account switch.
struct RoutineSnapshot: Codable, Equatable, Sendable {
  struct Item: Codable, Equatable, Identifiable, Sendable {
    var id: String
    var botId: String
    var botName: String
    var name: String
    var enabled: Bool
  }
  var scope: String
  var updatedAt: Date
  var routines: [Item]
}

enum RoutineSnapshotStore {
  static var defaultURL: URL? {
    FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: ShareInbox.group)?
      .appendingPathComponent("Widgets", isDirectory: true).appendingPathComponent("routines.json")
  }
  static func read(from url: URL? = defaultURL) -> RoutineSnapshot? {
    guard let url, let data = try? Data(contentsOf: url) else { return nil }
    return try? JSONDecoder().decode(RoutineSnapshot.self, from: data)
  }
  static func write(_ value: RoutineSnapshot?, to url: URL? = defaultURL) {
    guard let url else { return }
    guard let value else {
      try? FileManager.default.removeItem(at: url)
      return
    }
    guard let data = try? JSONEncoder().encode(value) else { return }
    try? FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
    try? data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
  }
}
