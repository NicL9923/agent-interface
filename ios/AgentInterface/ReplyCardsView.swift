import EventKit
import EventKitUI
import SwiftUI

enum ReplyCardLimits {
  static let note = 2_000
  static let formAnswer = 4_000
}

struct ReplyCardItem: Decodable, Identifiable {
  var id: String
  var text: String?
  var title: String?
  var time: String?
  var detail: String?
  var url: String?
}
struct ReplyCard: Decodable, Identifiable {
  var id: String
  var type: String
  var title: String
  var items: [ReplyCardItem]?
  var start: String?
  var end: String?
  var location: String?
  /// An event's details, or a form's introduction.
  var description: String?
  // An email draft.
  var to: [String]?
  var cc: [String]?
  var subject: String?
  var body: String?
  // A form.
  var submitLabel: String?
  var fields: [FormField]?
}
struct ReplyCardDocument: Decodable { var version: Int; var cards: [ReplyCard] }
struct ReplyCardState: Codable, Equatable {
  var checkedIds: [String] = []
  var notes: [String: String] = [:]

  /// Applies only the checks, unchecks and note edits made between `base` and `self` onto `current`.
  func merged(onto current: ReplyCardState, from base: ReplyCardState) -> ReplyCardState {
    let baseChecked = Set(base.checkedIds)
    let nextChecked = Set(checkedIds)
    var mergedChecked = current.checkedIds.filter { !(baseChecked.contains($0) && !nextChecked.contains($0)) }
    var seen = Set(mergedChecked)
    for id in checkedIds where !baseChecked.contains(id) && seen.insert(id).inserted {
      mergedChecked.append(id)
    }
    var mergedNotes = current.notes
    for key in Set(base.notes.keys).union(notes.keys) where base.notes[key] != notes[key] {
      if let value = notes[key] { mergedNotes[key] = value }
      else { mergedNotes.removeValue(forKey: key) }
    }
    return ReplyCardState(checkedIds: mergedChecked, notes: mergedNotes)
  }
}

struct ReplyCardStateSave: Encodable, Equatable {
  var checkedIds: [String]
  var notes: [String: String]
  var base: ReplyCardState?

  init(_ state: ReplyCardState, base: ReplyCardState? = nil) {
    checkedIds = state.checkedIds
    notes = state.notes
    self.base = base
  }

  /// Retries without `base` when an older strict server rejects the unknown field with 400.
  @MainActor static func save(
    _ state: ReplyCardState,
    base: ReplyCardState?,
    path: String,
    api: APIClient
  ) async throws -> ReplyCardState {
    do {
      return try await api.write(path, Self(state, base: base), method: "PUT")
    } catch let failure as APIError where failure.status == 400 && failure.code == nil && base != nil {
      return try await api.write(path, Self(state, base: nil), method: "PUT")
    }
  }
}
enum PendingCardKind: Equatable {
  case card
  case interactiveView
  var label: String {
    switch self {
    case .card: "Preparing card…"
    case .interactiveView: "Building interactive view…"
    }
  }
}
struct ReplyContentPart: Identifiable {
  var id: Int
  var markdown: String?
  var cards: [ReplyCard]?
  var inline: InlineDocument?
  var pending: PendingCardKind?
}
enum ReplyCards {
  static func spokenText(_ text: String) -> String {
    parse(text).map { part in
      if let prose = part.markdown { return prose }
      if let inline = part.inline { return inline.title }
      if part.pending != nil { return "" }
      return (part.cards ?? []).map { card in
        ([card.title] + (card.items ?? []).map { $0.text ?? $0.title ?? "" } + [card.subject].compactMap { $0 }
          + (card.fields ?? []).map(\.label)).joined(separator: ". ")
      }.joined(separator: "\n")
    }.joined(separator: "\n")
  }
  /// Splits a reply into prose, cards and, when `inlineUi` allows it, inline UI. Without it a
  /// wildbots-html fence stays a code block, as the web shows it outside assistant replies.
  /// When `readOnlyOnly` is true (e.g. group assistant messages), only stateless read-only cards
  /// (`event` and `email`) render as cards; stateful cards remain code blocks.
  /// Messages render on every update, so results are reused like MarkdownCache's blocks. A reply
  /// still streaming changes with every patch, so it is not `cached`, and unclosed `agent-ui` /
  /// `wildbots-html` fences emit `.pending` placeholders instead of flashing raw JSON/HTML.
  static func parse(
    _ text: String,
    inlineUi: Bool = true,
    cached: Bool = true,
    streaming: Bool = false,
    readOnlyOnly: Bool = false
  ) -> [ReplyContentPart] {
    guard cached && !streaming else {
      return parseFresh(text, inlineUi: inlineUi, streaming: streaming, readOnlyOnly: readOnlyOnly)
    }
    let key = ((inlineUi ? "1" : "0") + (readOnlyOnly ? "R" : "A") + text) as NSString
    if let cached = parsed.object(forKey: key) { return cached.parts }
    let parts = parseFresh(text, inlineUi: inlineUi, streaming: false, readOnlyOnly: readOnlyOnly)
    // A large reply still renders, but cannot evict every ordinary answer from the cache.
    if text.utf16.count <= 100_000 { parsed.setObject(Parsed(parts), forKey: key, cost: text.utf16.count * 2) }
    return parts
  }
  private final class Parsed: NSObject {
    let parts: [ReplyContentPart]
    init(_ parts: [ReplyContentPart]) { self.parts = parts }
  }
  /// NSCache is thread-safe, and its entries are immutable.
  nonisolated(unsafe) private static let parsed: NSCache<NSString, Parsed> = {
    let cache = NSCache<NSString, Parsed>()
    cache.countLimit = 512
    cache.totalCostLimit = 8 * 1024 * 1024
    return cache
  }()
  static func clearCache() { parsed.removeAllObjects() }
  private static let readOnlyCardTypes: Set<String> = ["event", "email"]
  static func parseFresh(
    _ text: String,
    inlineUi: Bool = true,
    streaming: Bool = false,
    readOnlyOnly: Bool = false
  ) -> [ReplyContentPart] {
    guard text.utf16.count <= 200_000 else { return [.init(id: 0, markdown: text)] }
    var parts: [ReplyContentPart] = []
    var cursor = text.startIndex
    for block in fencedBlocks(text, includeUnclosed: streaming) {
      let whole = block.whole, payload = block.payload
      if !block.closed {
        if block.language == "wildbots-html" && inlineUi {
          if cursor < whole.lowerBound { parts.append(.init(id: parts.count, markdown: String(text[cursor..<whole.lowerBound]))) }
          parts.append(.init(id: parts.count, pending: .interactiveView)); cursor = whole.upperBound
        } else if block.language == "agent-ui" && text[whole.lowerBound] != " " {
          if cursor < whole.lowerBound { parts.append(.init(id: parts.count, markdown: String(text[cursor..<whole.lowerBound]))) }
          parts.append(.init(id: parts.count, pending: .card)); cursor = whole.upperBound
        }
        continue
      }
      if block.language == "wildbots-html" {
        guard inlineUi, let doc = InlineDocument.parse(String(text[payload])) else { continue }
        if cursor < whole.lowerBound { parts.append(.init(id: parts.count, markdown: String(text[cursor..<whole.lowerBound]))) }
        parts.append(.init(id: parts.count, inline: doc)); cursor = whole.upperBound
        continue
      }
      // A card fence starts at the margin, as the server and the web read one (`replyCardsFromText`). An
      // indented one may sit in a list item, which keeps it as code, so the list stays whole.
      guard block.language == "agent-ui", text[whole.lowerBound] != " " else { continue }
      guard
        let data = String(text[payload]).data(using: .utf8), strictJSON(data),
        let doc = try? JSONDecoder().decode(ReplyCardDocument.self, from: data), valid(doc) else { continue }
      if readOnlyOnly && !doc.cards.allSatisfy({ readOnlyCardTypes.contains($0.type) }) { continue }
      if cursor < whole.lowerBound { parts.append(.init(id: parts.count, markdown: String(text[cursor..<whole.lowerBound]))) }
      if streaming && doc.cards.contains(where: { ["form", "checklist", "itinerary"].contains($0.type) }) {
        // Answers, receipts and checks belong to the durable message, never the inflight ID.
        parts.append(.init(id: parts.count, pending: .card))
      } else {
        parts.append(.init(id: parts.count, cards: doc.cards.map(normalizedCard)))
      }
      cursor = whole.upperBound
    }
    if cursor < text.endIndex || parts.isEmpty { parts.append(.init(id: parts.count, markdown: String(text[cursor...]))) }
    let cards = parts.flatMap { $0.cards ?? [] }
    guard cards.count <= 8, Set(cards.map(\.id)).count == cards.count else { return [.init(id: 0, markdown: text)] }
    return parts
  }
  struct Fence { var whole: Range<String.Index>; var payload: Range<String.Index>; var language: String; var closed: Bool = true }
  // Scan all code fences so an example nested inside a longer fence stays code.
  static func fencedBlocks(_ text: String, includeUnclosed: Bool = false) -> [Fence] {
    // Most replies have no fence at all, and every opening needs three of a kind.
    guard text.contains("```") || text.contains("~~~") else { return [] }
    var result: [Fence] = []
    var active: (start: String.Index, payload: String.Index, language: String, closing: NSRegularExpression)?
    var cursor = text.startIndex
    while cursor < text.endIndex {
      let end = text[cursor...].firstIndex(of: "\n") ?? text.endIndex
      let next = end < text.endIndex ? text.index(after: end) : end
      let line = String(text[cursor..<end]).trimmingCharacters(in: .newlines)
      let range = NSRange(line.startIndex..., in: line)
      if let current = active {
        if current.closing.firstMatch(in: line, range: range) != nil {
          result.append(Fence(whole: current.start..<next, payload: current.payload..<cursor, language: current.language, closed: true))
          active = nil
        }
      } else if let match = opening.firstMatch(in: line, range: range), let delimiterRange = Range(match.range(at: 1), in: line), let languageRange = Range(match.range(at: 2), in: line) {
        let delimiter = String(line[delimiterRange])
        active = (cursor, next, String(line[languageRange]).trimmingCharacters(in: .whitespaces), closing(delimiter))
      }
      cursor = next
    }
    if includeUnclosed, let current = active {
      result.append(Fence(whole: current.start..<text.endIndex, payload: current.payload..<text.endIndex, language: current.language, closed: false))
    }
    return result
  }
  private static let opening = try! NSRegularExpression(pattern: "^ {0,3}(`{3,}|~{3,})(.*)$")
  /// Closing patterns by opening fence, compiled once each. NSRegularExpression is thread-safe.
  nonisolated(unsafe) private static let closings = NSCache<NSString, NSRegularExpression>()
  private static func closing(_ delimiter: String) -> NSRegularExpression {
    if let cached = closings.object(forKey: delimiter as NSString) { return cached }
    let pattern = "^ {0,3}" + String(delimiter.first!) + "{" + String(delimiter.count) + ",}[ \t]*$"
    let compiled = try! NSRegularExpression(pattern: pattern)
    closings.setObject(compiled, forKey: delimiter as NSString)
    return compiled
  }
  /// Whether a JSON value is a number and not a switch, which JSONSerialization also hands back as NSNumber.
  private static func isNumber(_ value: Any) -> Bool {
    guard let number = value as? NSNumber else { return false }
    return CFGetTypeID(number) != CFBooleanGetTypeID()
  }
  static func strictJSON(_ data: Data) -> Bool {
    guard data.count <= 100_000, let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any], Set(object.keys) == ["version", "cards"], let cards = object["cards"] as? [[String: Any]] else { return false }
    // An explicit null is not an absent field: the web rejects it, while Swift's decoding would read
    // it as absent. A JSON number may start only a number field.
    func clean(_ value: [String: Any]) -> Bool { !value.values.contains { $0 is NSNull } }
    return cards.allSatisfy { card in
      guard clean(card) else { return false }
      let type = card["type"] as? String ?? ""
      let allowed: Set<String> = switch type {
      case "event": ["id", "type", "title", "start", "end", "location", "description"]
      // Released clients refuse any other email field, so revision lineage lives in `id`; see DraftDiff.
      case "email": ["id", "type", "title", "to", "cc", "subject", "body"]
      case "form": ["id", "type", "title", "description", "submitLabel", "fields"]
      default: ["id", "type", "title", "items"]
      }
      guard Set(card.keys).isSubset(of: allowed) else { return false }
      switch type {
      case "event", "email": return true
      case "form":
        guard let fields = card["fields"] as? [[String: Any]] else { return false }
        return fields.allSatisfy { field in
          Set(field.keys).isSubset(of: ["id", "label", "kind", "required", "help", "placeholder", "options", "value"]) && clean(field)
            && (field["value"].map { !isNumber($0) || field["kind"] as? String == "number" } ?? true)
        }
      default:
        guard let items = card["items"] as? [[String: Any]] else { return false }
        let itemKeys: Set<String> = type == "checklist" ? ["id", "text"] : ["id", "title", "time", "detail", "url"]
        return items.allSatisfy { Set($0.keys).isSubset(of: itemKeys) && clean($0) }
      }
    }
  }
  static func validId(_ id: String) -> Bool { !id.isEmpty && JS.length(id) <= 80 && id.range(of: "^[a-zA-Z0-9_-]+$", options: .regularExpression) != nil }
  static func valid(_ doc: ReplyCardDocument) -> Bool {
    guard doc.version == 1, !doc.cards.isEmpty, doc.cards.count <= 8, Set(doc.cards.map(\.id)).count == doc.cards.count else { return false }
    return doc.cards.allSatisfy { card in
      guard validId(card.id), ReplyActionRules.title(card.title, 200) else { return false }
      switch card.type {
      case "checklist", "itinerary":
        guard let items = card.items, !items.isEmpty, items.count <= 60, Set(items.map(\.id)).count == items.count else { return false }
        return items.allSatisfy { item in
          guard validId(item.id) else { return false }
          if let url = item.url, !safeLink(url) { return false }
          if card.type == "checklist" {
            guard let text = item.text else { return false }
            return ReplyActionRules.title(text, 500)
          }
          guard let title = item.title, ReplyActionRules.title(title, 200) else { return false }
          return JS.length(item.time ?? "") <= 100 && JS.length(item.detail ?? "") <= 2000
        }
      case "event":
        guard JS.length(card.location ?? "") <= 500, JS.length(card.description ?? "") <= 4000 else { return false }
        guard let raw = card.start, absoluteDate(raw), let start = ServerDate.parse(raw) else { return false }
        if let end = card.end { guard absoluteDate(end), let date = ServerDate.parse(end), date > start else { return false } }
        return true
      case "email": return ReplyActionRules.validEmail(card)
      case "form": return ReplyActionRules.validForm(card)
      default: return false
      }
    }
  }
  static func absoluteDate(_ value: String) -> Bool {
    value.range(of: "(?:Z|[+-][0-9]{2}:[0-9]{2})$", options: .regularExpression) != nil && ServerDate.parse(value) != nil
  }
  /// Matches `link` in `src/shared/reply-cards.ts`: trims, strips tabs/CR/LF, checks HTTP(S) URL and <= 2000 UTF-16 code units.
  static func cleanedLink(_ value: String) -> String? {
    let stripped = JS.trim(value).replacingOccurrences(of: #"[\t\n\r]"#, with: "", options: .regularExpression)
    guard JS.length(stripped) <= 2000,
      let url = URL(string: stripped),
      let host = url.host, !host.isEmpty,
      ["http", "https"].contains(url.scheme?.lowercased() ?? "")
    else { return nil }
    return stripped
  }
  static func safeLink(_ value: String) -> Bool { cleanedLink(value) != nil }
  static func normalizedCard(_ card: ReplyCard) -> ReplyCard {
    var normalized = ReplyActionRules.normalized(card)
    if let items = normalized.items {
      normalized.items = items.map { item in
        var copy = item
        if let text = copy.text { copy.text = JS.trim(text) }
        if let title = copy.title { copy.title = JS.trim(title) }
        if let url = copy.url { copy.url = cleanedLink(url) ?? url }
        return copy
      }
    }
    return normalized
  }
  /// Whether the person has checked at least one item or added a non-empty note on this card.
  static func hasProgress(card: ReplyCard, state: ReplyCardState) -> Bool {
    let items = card.items ?? []
    if card.type == "checklist" {
      let ids = Set(items.map(\.id))
      return state.checkedIds.contains { ids.contains($0) }
    }
    if card.type == "itinerary" {
      return items.contains { !(state.notes[$0.id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    }
    return false
  }
  /// Formats checked/unchecked items or itinerary notes for sharing back to the assistant in the composer.
  static func progressText(card: ReplyCard, state: ReplyCardState) -> String {
    let items = card.items ?? []
    if card.type == "checklist" {
      let checked = Set(state.checkedIds)
      let done = items.filter { checked.contains($0.id) }.count
      let lines = items.map { "- [\(checked.contains($0.id) ? "x" : " ")] \($0.text ?? "")" }
      return (["Update on \"\(card.title)\" (\(done)/\(items.count) done):"] + lines).joined(separator: "\n")
    }
    let notes: [String] = items.flatMap { item -> [String] in
      let note = (state.notes[item.id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
      guard !note.isEmpty else { return [] }
      let heading = item.time.map { "\(item.title ?? "") (\($0))" } ?? (item.title ?? "")
      if note.contains("\n") {
        let lines = note.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n").components(separatedBy: "\n")
        return ["- \(heading):"] + lines.map { "  " + $0 }
      }
      return ["- \(heading): \(note)"]
    }
    return (["Notes on \"\(card.title)\":"] + notes).joined(separator: "\n")
  }
}

/// Calm shimmer placeholder card shown while an `agent-ui` or `wildbots-html` fence streams in.
struct PendingCardPlaceholderView: View {
  var kind: PendingCardKind
  @Environment(\.colorScheme) private var scheme
  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      ShimmerText(text: kind.label, moving: true)
      RoundedRectangle(cornerRadius: 5).fill(Palette.line.opacity(0.55)).frame(height: 10).frame(maxWidth: 220)
        .accessibilityHidden(true)
      RoundedRectangle(cornerRadius: 5).fill(Palette.line.opacity(0.4)).frame(height: 10).frame(maxWidth: 140)
        .accessibilityHidden(true)
    }
    .padding(14)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(Palette.raised(scheme), in: RoundedRectangle(cornerRadius: 14))
    .overlay(RoundedRectangle(cornerRadius: 14).strokeBorder(Palette.line))
    .accessibilityElement(children: .combine)
    .accessibilityLabel(kind.label)
    .accessibilityIdentifier(kind == .card ? "pendingCardPlaceholder" : "pendingInlineUiPlaceholder")
  }
}

/// A message's text as the web's conversation shows it: replies, meaning the assistant's and
/// scheduled deliveries, are Markdown with reply cards, and only the assistant's may carry inline
/// UI. A person's own 1:1 message also renders Markdown inside `PersonBubble` (matching web & group chats).
struct ReplyContentView: View {
  var message: Message
  /// Set for an assistant answer in the bubbles style: whether this message ends the reply, so its
  /// last bubble carries the tail. Nil renders the reply flat, as the classic style does.
  var bubbles: Bool? = nil
  /// Identifies the assistant when rendered outside the main window's `selectedBotId`, such as in
  /// a secondary iPad conversation window, so card state saves against the right assistant.
  var outputSource: OutputSource? = nil
  var body: some View {
    if message.isReply {
      let streaming = message.id.hasSuffix("-inflight")
      let parts = ReplyCards.parse(
        message.text,
        inlineUi: message.role == "assistant" && !message.isProgressLine,
        cached: !streaming,
        streaming: streaming)
      if let endsReply = bubbles {
        BubbledReplyView(segments: ReplyBubbles.segments(parts, streaming: streaming), messageId: message.id, endsReply: endsReply)
      } else {
        ForEach(parts) { part in
          if let markdown = part.markdown { MarkdownView(text: markdown, streaming: streaming) }
          if let pending = part.pending { PendingCardPlaceholderView(kind: pending) }
          if let inline = part.inline { InlineUiView(document: inline, outputSource: outputSource) }
          if let cards = part.cards { ForEach(cards) { card in InteractiveReplyCard(card: card, messageId: message.id, source: outputSource) } }
        }
      }
    } else if !message.text.isEmpty {
      // Hugs its words, so the person's bubble does too, while rendering Markdown quotes, links, emphasis and code.
      MarkdownView(text: message.text, softBreaks: true, hugsContent: true)
    }
  }
}

/// One writer drains the latest edits. A reload replaces the writer, so its old
/// completion cannot erase a new account's draft or end a newer save.
struct ReplyCardEdits {
  enum Status { case loading, ready, saving, failed }
  enum Reload: Equatable { case none, quiet, full }
  var saved = ReplyCardState()
  var draft = ReplyCardState()
  var pendingSave: ReplyCardState?
  var status = Status.loading
  var error: String?
  var editing: String?
  private var writer: UUID?
  private var inFlight: ReplyCardState?

  /// Decides whether re-entering a lazy transcript stack should skip loading, refresh quietly, or reload in full.
  mutating func reappeared() -> Reload {
    if status == .loading { return .full }
    if status == .ready && pendingSave == nil && editing == nil && draft == saved {
      return .quiet
    }
    return .none
  }

  /// Applies a quiet refresh only when the card stayed untouched while the fetch ran.
  mutating func applyQuietLoad(_ value: ReplyCardState) {
    guard status == .ready, pendingSave == nil, editing == nil, draft == saved else { return }
    saved = value
    draft = value
  }

  mutating func enqueue(_ value: ReplyCardState) -> UUID? {
    guard status != .loading else { return nil }
    draft = value
    pendingSave = value
    guard writer == nil else { return nil }
    status = .saving
    error = nil
    writer = UUID()
    return writer
  }

  mutating func take(_ id: UUID, sameAccount: Bool) -> ReplyCardState? {
    guard writer == id else { return nil }
    guard sameAccount else { self = ReplyCardEdits(); return nil }
    let next = pendingSave
    pendingSave = nil
    inFlight = next
    return next
  }

  mutating func finish(_ id: UUID, _ result: Result<ReplyCardState, Error>?, sameAccount: Bool) {
    guard writer == id else { return }
    guard sameAccount else { self = ReplyCardEdits(); return }
    let sent = inFlight
    inFlight = nil
    switch result {
    case .success(let value)?:
      saved = value
      if let queued = pendingSave {
        let rebased = sent.map { queued.merged(onto: value, from: $0) } ?? queued
        pendingSave = rebased
        draft = rebased
        return
      }
      draft = value
      editing = nil
      status = .ready
    case .failure(_)?, nil:
      // Reauthentication can invalidate an in-flight response without returning an error.
      pendingSave = draft
      status = .failed
      if case .failure(let failure)? = result { error = "Changes not saved. " + failure.localizedDescription }
      else { error = "Couldn’t confirm the save. Try again." }
    }
    writer = nil
  }
}

struct InteractiveReplyCard: View {
  var card: ReplyCard
  var messageId: String
  var source: OutputSource? = nil
  @Environment(AppStore.self) private var store: AppStore?
  @Environment(\.transcriptConnected) private var connected
  @Environment(\.draftRevisions) private var revisions
  @Environment(\.colorScheme) private var scheme
  @State private var edits = ReplyCardEdits()
  @State private var loadedKey: String?
  @State private var eventOpen = false
  /// Counts checklist taps, so each plays one selection tick.
  @State private var checks = 0
  private var cardKey: String {
    "\(store?.scope ?? ""):\(source?.botId ?? store?.selectedBotId ?? ""):\(messageId):\(card.id)"
  }
  private var busy: Bool { edits.status == .loading || edits.status == .saving || !connected }
  private var typeLabel: String {
    switch card.type { case "event": "Calendar proposal"; case "itinerary": "Itinerary"; case "email": "Email draft"; case "form": "Questions"; default: "Checklist" }
  }
  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      HStack {
        Text(typeLabel).font(.caption2.weight(.semibold)).textCase(.uppercase).foregroundStyle(Palette.secondaryText)
        Spacer()
        if card.type == "checklist" { Text("\(edits.draft.checkedIds.count) / \(card.items?.count ?? 0)").font(.caption).foregroundStyle(Palette.secondaryText).monospacedDigit() }
      }
      Text(card.title).font(.headline)
      if card.type == "event" {
        if let start = card.start.flatMap(ServerDate.parse) {
          Text(When.format(start, relative: false) + (card.end.flatMap(ServerDate.parse).map { " to " + When.format($0, relative: false, from: start) } ?? ""))
        }
        if let location = card.location { Label(location, systemImage: "mappin") }
        if let description = card.description { Text(description).font(.footnote) }
        Button("Review calendar event", systemImage: "calendar.badge.plus") { eventOpen = true }.buttonStyle(.bordered)
        Text("Review and choose Save in Apple's event editor to add it to your calendar.").font(.caption).foregroundStyle(Palette.secondaryText)
      } else if card.type == "email" {
        EmailDraftCardView(card: card, revision: revisions[DraftDiff.key(messageId, card.id)], outputSource: source)
      } else if card.type == "form" {
        if source != nil {
          Text("Open this chat in the main window to answer")
            .font(.footnote).foregroundStyle(Palette.secondaryText)
        } else {
          FormReplyCardView(card: card, messageId: messageId)
        }
      } else {
        ForEach(card.items ?? []) { item in
          if card.type == "checklist" {
            Button {
              checks += 1
              var next = edits.draft
              if next.checkedIds.contains(item.id) { next.checkedIds.removeAll { $0 == item.id } } else { next.checkedIds.append(item.id) }
              // A failed write leaves a local draft. Keep collecting edits for Retry.
              if edits.status == .failed { edits.draft = next; edits.pendingSave = next }
              else { save(next) }
            } label: {
              Label(item.text ?? "", systemImage: edits.draft.checkedIds.contains(item.id) ? "checkmark.circle.fill" : "circle")
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading).padding(.vertical, 2).contentShape(Rectangle())
            }.buttonStyle(TactilePressButtonStyle(scale: 0.98, pressedOpacity: 0.8)).accessibilityIdentifier("checklist.\(card.id).\(item.id)").accessibilityValue(edits.draft.checkedIds.contains(item.id) ? "Checked" : "Unchecked").disabled(!connected || edits.status == .loading || (edits.status == .failed && edits.pendingSave == nil))
          } else { itineraryItem(item) }
        }
        if card.type == "checklist", store != nil {
          SaveToListButton(items: (card.items ?? []).compactMap { item in
            guard !edits.draft.checkedIds.contains(item.id), let text = item.text else { return nil }
            return ChecklistListItem(id: item.id, text: text)
          })
        }
        if ReplyCards.hasProgress(card: card, state: edits.draft), store != nil {
          Button {
            store?.addOutputDraft(ReplyCards.progressText(card: card, state: edits.draft), source: source, announcement: "Added your update to your draft.")
          } label: {
            Label("Share update", systemImage: "paperplane")
          }.buttonStyle(.bordered).accessibilityIdentifier("cardShareUpdate.\(card.id)")
        }
        Text("Checks and notes are saved for your account. The assistant's proposal stays in the conversation.").font(.caption).foregroundStyle(Palette.secondaryText)
        if edits.status == .saving { ProgressView("Saving…") }
        if edits.status == .loading && edits.error == nil { ProgressView("Loading saved choices…") }
      }
      if let error = edits.error {
        ErrorBanner(message: error)
        if edits.pendingSave != nil { Button("Retry saving") { save(edits.draft) }.buttonStyle(.bordered).disabled(!connected) }
        else { Button("Reload saved state") { Task { await load(key: cardKey, force: true) } }.buttonStyle(.bordered).disabled(!connected) }
      }
    }.padding(14).background(Palette.raised(scheme), in: RoundedRectangle(cornerRadius: 14))
      .sensoryFeedback(.selection, trigger: checks)
      .task(id: cardKey) { await load(key: cardKey, force: false) }
      .sheet(isPresented: $eventOpen) { CalendarProposalEditor(card: card) }
  }
  private func itineraryItem(_ item: ReplyCardItem) -> some View {
    let note = edits.draft.notes[item.id] ?? ""
    return VStack(alignment: .leading, spacing: 5) {
      if let time = item.time { Text(time).font(.caption.weight(.semibold)).textCase(.uppercase).foregroundStyle(Palette.secondaryText) }
      Text(item.title ?? "").font(.subheadline.bold())
      if let detail = item.detail { Text(detail).font(.footnote) }
      if !note.isEmpty && edits.editing != item.id { Text("Your note: \(note)").font(.footnote) }
      if let url = item.url.flatMap(URL.init(string:)) {
        Link(destination: url) {
          Label("Open details", systemImage: "arrow.up.right.square").font(.caption.weight(.semibold))
            .frame(minHeight: 44).contentShape(Rectangle())
        }
      }
      if edits.editing == item.id {
        HintField("Your itinerary note", text: Binding(get: { edits.draft.notes[item.id] ?? "" }, set: { edits.draft.notes[item.id] = Utf16Limit.clip($0, to: ReplyCardLimits.note) }), axis: .vertical)
          .lineLimit(3...8).textFieldStyle(.roundedBorder).disabled(busy)
        HStack {
          Button("Save note") { save(edits.draft) }.disabled(busy)
          Button("Cancel") { edits.draft = edits.saved; edits.pendingSave = nil; edits.status = .ready; edits.error = nil; edits.editing = nil }.disabled(busy)
        }.buttonStyle(.bordered)
      } else {
        Button(note.isEmpty ? "Add note" : "Edit note") { edits.editing = item.id }.buttonStyle(.bordered).disabled(busy || edits.status == .failed)
      }
    }
  }
  nonisolated static func statePath(
    source: OutputSource?, selectedBotId: String?, messageId: String, cardId: String
  ) -> String {
    "/bots/\(APIClient.component(source?.botId ?? selectedBotId ?? ""))/messages/\(APIClient.component(messageId))/cards/\(APIClient.component(cardId))/state"
  }
  private var path: String {
    Self.statePath(source: source, selectedBotId: store?.selectedBotId, messageId: messageId, cardId: card.id)
  }
  private func load(key: String, force: Bool) async {
    // Only checklists and itineraries save per-person state on the server.
    guard card.type == "checklist" || card.type == "itinerary", let store, store.api != nil else { return }
    let mode: ReplyCardEdits.Reload
    if force || loadedKey != key {
      loadedKey = key
      edits = ReplyCardEdits()
      mode = .full
    } else {
      mode = edits.reappeared()
    }
    switch mode {
    case .none:
      return
    case .full:
      switch await store.attempt(current: { (source?.isCurrent(store) ?? true) && loadedKey == key }, { (context) -> ReplyCardState in try await context.api.get(path) }) {
      case .success(let value)?:
        guard loadedKey == key else { return }
        edits.saved = value; edits.draft = value; edits.status = .ready; edits.error = nil
      case .failure(let failure)?:
        guard loadedKey == key else { return }
        edits.error = failure.localizedDescription; edits.status = .failed
      case nil: break
      }
    case .quiet:
      if case .success(let value)? = await store.attempt(current: { (source?.isCurrent(store) ?? true) && loadedKey == key }, { (context) -> ReplyCardState in try await context.api.get(path) }) {
        guard loadedKey == key else { return }
        edits.applyQuietLoad(value)
      }
    }
  }
  private func save(_ value: ReplyCardState) {
    guard let store, store.api != nil, connected, let scope = store.scope, let id = edits.enqueue(value) else { return }
    let route = path
    Task {
      while let next = edits.take(id, sameAccount: store.scope == scope) {
        let base = edits.saved
        let result = await store.attempt(current: { source?.isCurrent(store) ?? true }, { (context) -> ReplyCardState in
          try await ReplyCardStateSave.save(next, base: base, path: route, api: context.api)
        })
        edits.finish(id, result, sameAccount: store.scope == scope)
      }
    }
  }
}

struct CalendarProposalEditor: UIViewControllerRepresentable {
  var card: ReplyCard
  @Environment(\.dismiss) private var dismiss
  func makeCoordinator() -> Coordinator { Coordinator { dismiss() } }
  func makeUIViewController(context: Context) -> EKEventEditViewController {
    let controller = EKEventEditViewController()
    let store = EKEventStore()
    let event = EKEvent(eventStore: store)
    event.title = card.title; event.startDate = card.start.flatMap(ServerDate.parse)
    event.endDate = card.end.flatMap(ServerDate.parse) ?? event.startDate?.addingTimeInterval(3600)
    event.location = card.location; event.notes = card.description
    controller.eventStore = store; controller.event = event; controller.editViewDelegate = context.coordinator
    return controller
  }
  func updateUIViewController(_ uiViewController: EKEventEditViewController, context: Context) {}
  final class Coordinator: NSObject, EKEventEditViewDelegate {
    var close: () -> Void
    init(close: @escaping () -> Void) { self.close = close }
    func eventEditViewController(_ controller: EKEventEditViewController, didCompleteWith action: EKEventEditViewAction) { close() }
  }
}

let NativeInteractiveReplyInstructions = #"When a checklist, itinerary, or calendar proposal would help, include a fenced agent-ui JSON block alongside a short explanation. Use {"version":1,"cards":[...]}. Each card needs a unique stable id and title. A checklist is {"id":"groceries","type":"checklist","title":"Groceries","items":[{"id":"milk","text":"Milk"}]}. An itinerary is {"id":"trip","type":"itinerary","title":"Our trip","items":[{"id":"stop1","title":"First stop","time":"Saturday, 10 AM","detail":"Details","url":"https://example.com"}]}. An event is {"id":"dinner","type":"event","title":"Dinner","start":"2026-10-03T18:00:00-05:00","end":"2026-10-03T19:00:00-05:00","location":"Home","description":"Details"}. IDs use letters, digits, underscores or hyphens. Include only useful fields, at most 8 cards and 60 items per card. Event timestamps require a confirmed date and timezone offset; ask when those are unknown. Cards are proposals, never evidence that a calendar event or other external action was created."#
