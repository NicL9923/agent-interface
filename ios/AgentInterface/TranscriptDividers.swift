import SwiftUI

/// A calendar day divider placed before the first turn of each local calendar day.
struct TranscriptDateDivider: Equatable {
  /// Local calendar day key in `YYYY-MM-DD` format.
  var key: String
  /// Friendly label: "Today", "Yesterday", or localized "EEE, MMM d" / "MMM d, yyyy".
  var label: String
}

/// The initial unread boundary captured once when opening a chat, combining the server's saved
/// `readPosition` with any prior read-through timestamp from this session.
struct TranscriptUnreadAnchor: Equatable {
  var readAt: String?
  var readMessageId: String?
}

/// Planned day dividers and optional "New messages" divider index for a list of turns.
struct TranscriptDividerPlan: Equatable {
  var days: [TranscriptDateDivider?]
  var unreadIndex: Int?
}

/// Visit-scoped unread anchor paired with its catch-up dismissal flag so the "First unread" /
/// "Resume reading" button derives dynamically from live turns without reappearing after a jump.
struct TranscriptCatchUpState: Equatable, Sendable {
  private(set) var anchor: TranscriptUnreadAnchor?
  private(set) var dismissed = false
  mutating func open(anchor: TranscriptUnreadAnchor?) {
    self.anchor = anchor
    dismissed = false
  }
  mutating func clear() {
    anchor = nil
    dismissed = false
  }
  mutating func dismiss() {
    dismissed = true
  }
  func current(turns: [ConversationTurn], hasEarlier: Bool) -> TranscriptDividers.CatchUp? {
    guard !dismissed else { return nil }
    return TranscriptDividers.catchUp(turns: turns, anchor: anchor, hasEarlier: hasEarlier)
  }
}

/// Pure date and unread divider logic matching the web's `src/app/transcript-dates.ts`.
enum TranscriptDividers {
  static func calendarDayKey(_ date: Date, calendar: Calendar = .current) -> String {
    let parts = calendar.dateComponents([.year, .month, .day], from: date)
    return String(format: "%04d-%02d-%02d", parts.year ?? 0, parts.month ?? 0, parts.day ?? 0)
  }

  static func calendarDayKey(_ value: String?, calendar: Calendar = .current) -> String? {
    guard let value, let date = ServerDate.parse(value) else { return nil }
    return calendarDayKey(date, calendar: calendar)
  }

  static func dayLabel(
    _ date: Date,
    now: Date = .now,
    calendar: Calendar = .current,
    locale: Locale = .current
  ) -> String {
    let diff = calendar.dateComponents([.day], from: calendar.startOfDay(for: now), to: calendar.startOfDay(for: date)).day ?? 0
    if diff == 0 { return "Today" }
    if diff == -1 { return "Yesterday" }
    let template = calendar.component(.year, from: date) == calendar.component(.year, from: now)
      ? "EEEMMMd" : "yMMMd"
    return formatters.formatter(template, calendar: calendar, locale: locale).string(from: date)
  }

  /// Returns `id` only if it refers to a settled message (non-empty and not a temporary `-inflight` ID).
  static func settledMessageId(_ id: String?) -> String? {
    guard let id, !id.isEmpty, !id.hasSuffix("-inflight") else { return nil }
    return id
  }

  /// The reading position to record: the latest settled message while following, otherwise the top
  /// settled message in view.
  static func readingPosition(messages: [Message], following: Bool, visibleMessage: String?) -> String? {
    if following { return messages.last { settledMessageId($0.id) != nil }?.id }
    guard let id = settledMessageId(visibleMessage), messages.contains(where: { $0.id == id }) else { return nil }
    return id
  }

  static func captureAnchor(
    messages: [Message],
    readPosition: ReadPosition?,
    readThroughAt: String?
  ) -> TranscriptUnreadAnchor? {
    let readMessageId = settledMessageId(readPosition?.messageId)
    let positionedAt = readMessageId.flatMap { id in messages.first { $0.id == id }?.createdAt }
    let positionedDate = positionedAt.flatMap(ServerDate.parse)
    let throughDate = readThroughAt.flatMap(ServerDate.parse)
    let readAt: String?
    if let positionedDate, let throughDate {
      readAt = throughDate >= positionedDate ? readThroughAt : positionedAt
    } else {
      readAt = positionedAt ?? (throughDate != nil ? readThroughAt : nil)
    }
    guard readAt != nil || readMessageId != nil else { return nil }
    return TranscriptUnreadAnchor(readAt: readAt, readMessageId: readMessageId)
  }

  static func unreadTurnIndex(turns: [ConversationTurn], anchor: TranscriptUnreadAnchor?) -> Int? {
    guard let anchor, !turns.isEmpty else { return nil }
    let readDate = anchor.readAt.flatMap(ServerDate.parse)
    if let readMessageId = settledMessageId(anchor.readMessageId),
      let positionedTurn = turns.firstIndex(where: { turn in turn.messages.contains { $0.id == readMessageId } })
    {
      let nextIndex = positionedTurn + 1
      guard nextIndex < turns.count else { return nil }
      if let readDate {
        for index in nextIndex..<turns.count {
          guard let turnDate = turns[index].startedAt.flatMap(ServerDate.parse) else { return index }
          if turnDate > readDate { return index }
        }
        return nil
      }
      return nextIndex
    }
    guard let readDate else { return nil }
    return turns.firstIndex { turn in
      guard let turnDate = turn.startedAt.flatMap(ServerDate.parse) else { return false }
      return turnDate > readDate
    }
  }

  struct CatchUp: Equatable {
    let id: String
    let unread: Bool
  }
  static func catchUp(turns: [ConversationTurn], anchor: TranscriptUnreadAnchor?, hasEarlier: Bool) -> CatchUp? {
    if let index = unreadTurnIndex(turns: turns, anchor: anchor),
       let first = turns[index].visibleMessages.first {
      return CatchUp(id: first.id, unread: true)
    }
    let lastSettledVisible = turns.reversed().lazy
      .flatMap { $0.visibleMessages.reversed() }
      .first { settledMessageId($0.id) != nil }?.id
    guard let id = settledMessageId(anchor?.readMessageId), id != lastSettledVisible,
      hasEarlier || turns.contains(where: { turn in turn.visibleMessages.contains { $0.id == id } }) else { return nil }
    return CatchUp(id: id, unread: false)
  }

  static func plan(
    turns: [ConversationTurn],
    unreadAnchor: TranscriptUnreadAnchor?,
    now: Date = .now,
    calendar: Calendar = .current,
    locale: Locale = .current
  ) -> TranscriptDividerPlan {
    var previousDay: String?
    let days: [TranscriptDateDivider?] = turns.map { turn in
      guard let raw = turn.startedAt, let date = ServerDate.parse(raw) else { return nil }
      let key = calendarDayKey(date, calendar: calendar)
      guard key != previousDay else { return nil }
      previousDay = key
      return TranscriptDateDivider(
        key: key,
        label: dayLabel(date, now: now, calendar: calendar, locale: locale))
    }
    let unreadIndex = unreadTurnIndex(turns: turns, anchor: unreadAnchor)
    return TranscriptDividerPlan(days: days, unreadIndex: unreadIndex)
  }

  private static let formatters = Formatters()
  private final class Formatters: @unchecked Sendable {
    private let lock = NSLock()
    private var cache: [String: DateFormatter] = [:]
    init() {
      NotificationCenter.default.addObserver(
        forName: NSLocale.currentLocaleDidChangeNotification, object: nil, queue: nil
      ) { [weak self] _ in
        self?.lock.withLock { self?.cache.removeAll() }
      }
    }
    func formatter(_ template: String, calendar: Calendar, locale: Locale) -> DateFormatter {
      let key = "\(template)|\(locale.identifier)|\(calendar.identifier)|\(calendar.timeZone.identifier)"
      return lock.withLock {
        if let cached = cache[key] { return cached }
        let formatter = DateFormatter()
        formatter.calendar = calendar
        formatter.timeZone = calendar.timeZone
        formatter.locale = locale
        formatter.setLocalizedDateFormatFromTemplate(template)
        cache[key] = formatter
        return formatter
      }
    }
  }
}

/// Subtle centered pill/hairline calendar date separator matching the web's `.transcript-day-divider`.
struct TranscriptDayDividerView: View {
  var divider: TranscriptDateDivider
  @Environment(\.colorScheme) private var scheme
  var body: some View {
    HStack(spacing: 10) {
      Rectangle().fill(Palette.line).frame(height: 1)
      // The label takes the row's width first, so the hairlines shrink before it wraps or truncates.
      Text(divider.label)
        .font(.caption.weight(.medium))
        .foregroundStyle(Palette.muted)
        .lineLimit(1).minimumScaleFactor(0.75)
        .padding(.horizontal, 10)
        .padding(.vertical, 3)
        .background(Palette.raised(scheme), in: Capsule())
        .overlay(Capsule().strokeBorder(Palette.line))
        .layoutPriority(1)
      Rectangle().fill(Palette.line).frame(height: 1)
    }
    .padding(.vertical, 4)
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(divider.label)
    .accessibilityIdentifier("dayDivider-\(divider.key)")
  }
}

/// Inline "New messages" hairline matching the web's `.transcript-unread-divider`.
struct TranscriptUnreadDividerView: View {
  var body: some View {
    HStack(spacing: 10) {
      Rectangle().fill(Palette.accent.opacity(0.45)).frame(height: 1)
      Text("New messages")
        .font(.caption.weight(.semibold))
        .foregroundStyle(Palette.accent)
        .lineLimit(1).minimumScaleFactor(0.75)
        .layoutPriority(1)
      Rectangle().fill(Palette.accent.opacity(0.45)).frame(height: 1)
    }
    .padding(.vertical, 4)
    .accessibilityElement(children: .ignore)
    .accessibilityLabel("New messages")
    .accessibilityIdentifier("unreadDivider")
  }
}
