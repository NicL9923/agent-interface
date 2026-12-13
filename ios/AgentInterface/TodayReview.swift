import SwiftUI

struct TodayReadyDraft: Decodable, Identifiable {
  struct ID: Encodable, Hashable {
    let botId: String
    let messageId: String
    let cardId: String
  }
  let botId: String
  let botName: String
  let messageId: String
  let createdAt: String?
  let card: ReplyCard
  let previous: ReplyCard?

  var id: ID { ID(botId: botId, messageId: messageId, cardId: card.id) }
  var revisions: [String: DraftRevision] {
    guard card.type == "email", let previous, previous.type == "email" else { return [:] }
    return [DraftDiff.key(messageId, card.id): DraftRevision(
      previousTitle: previous.title, changes: DraftDiff.changes(from: previous, to: card)
    )]
  }
}

extension APIClient {
  func markReviewed(_ draft: TodayReadyDraft.ID) async throws {
    let receipt: EmptyResponse = try await write("/today/reviewed", draft, method: "PUT")
    guard receipt.ok == true else { throw APIError(message: "Couldn’t mark this item reviewed. Try again.", status: 0) }
  }
}

extension TodayMorningBrief {
  /// Keep prose on both sides of a card. Even a malformed or unfinished card belongs in the source.
  var prose: String {
    let source = text.replacingOccurrences(of: "\r\n", with: "\n")
    var result = "", cursor = source.startIndex
    for block in ReplyCards.fencedBlocks(source, includeUnclosed: true)
    where block.language == "agent-ui" || block.language == "wildbots-html" {
      result += source[cursor..<block.whole.lowerBound]
      cursor = block.whole.upperBound
    }
    result += source[cursor...]
    return result.trimmingCharacters(in: .whitespacesAndNewlines)
  }
}

/// Due tasks take priority over decisions, both in the counts and the next-action list.
struct TodayAgenda {
  enum Destination: Hashable { case task(String), more, confirmations, attention, learning, drafts, results }
  let attention: [TodayItem]
  let working: [TodayItem]
  let drafts: [TodayReadyDraft]
  let due: [TodayNativeTask]
  let decisions: [TodayNativeTask]
  let remaining: [TodayNativeTask]
  let nextFollowUp: Date?
  let decisionCount: Int
  let openCount: Int
  let completedCount: Int?
  let dueCount: Int
  let moreTasks: Bool
  let resultCount: Int
  let caughtUp: Bool
  let firstDecision: Destination?

  init(_ value: TodayOverview, now: Date) {
    attention = value.items.filter {
      $0.error != nil || !$0.attention.isEmpty || [.blocked, .interrupted, .failed].contains($0.activity.state)
    }
    working = value.items.filter {
      $0.error == nil && $0.attention.isEmpty && [.thinking, .working, .waiting].contains($0.activity.state)
    }
    drafts = (value.readyDrafts ?? []).filter { $0.card.type == "email" || $0.card.type == "event" }
    var deadlines: [(date: Date, task: TodayNativeTask)] = []
    var pending: [TodayNativeTask] = [], other: [TodayNativeTask] = []
    var next: Date?
    for task in value.tasks ?? [] where task.status != "done" {
      if let date = task.followUp {
        if date <= now { deadlines.append((date, task)); continue }
        next = min(next ?? date, date)
      }
      if task.needsDecision { pending.append(task) } else { other.append(task) }
    }
    due = deadlines.sorted { $0.date < $1.date }.map(\.task)
    decisions = pending
    remaining = other
    nextFollowUp = next
    let confirmations = value.confirmations?.count ?? 0
    let learning = value.learningProposals?.count ?? 0
    moreTasks = value.nextTaskOffset != nil
    let partial = moreTasks ? value.taskCounts : nil
    openCount = value.taskCounts?.open ?? (due.count + decisions.count + remaining.count)
    completedCount = value.taskCounts?.completed
    dueCount = max(partial?.due ?? 0, due.count)
    let generated = ServerDate.parse(value.generatedAt) ?? now
    let becameDue = deadlines.filter { $0.task.needsDecision && $0.date > generated }.count
    let taskDecisions = max((partial?.decisions ?? 0) - becameDue, decisions.count)
    decisionCount = attention.count + drafts.count + confirmations + learning + taskDecisions
    resultCount = value.events.count
    caughtUp = resultCount == 0 && !value.hasMore && decisionCount == 0 && dueCount == 0 && working.isEmpty && openCount == 0
    if let task = decisions.first { firstDecision = .task(task.id) }
    else if confirmations > 0 { firstDecision = .confirmations }
    else if !attention.isEmpty { firstDecision = .attention }
    else if learning > 0 { firstDecision = .learning }
    else if !drafts.isEmpty { firstDecision = .drafts }
    else { firstDecision = decisionCount > 0 ? .more : nil }
  }
}

struct TodaySummary: View {
  let agenda: TodayAgenda
  let checkedAll: Bool
  let scroll: ScrollViewProxy

  @Environment(\.dynamicTypeSize) private var typeSize

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      if typeSize.isAccessibilitySize {
        VStack(alignment: .leading, spacing: 8) { counts }
      } else {
        HStack(alignment: .top, spacing: 8) { counts }
      }
      if agenda.caughtUp {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
          Image(systemName: "checkmark").accessibilityHidden(true)
          Text(checkedAll ? "All clear" : "No requests in checked assistants")
            .lineLimit(nil)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .font(.subheadline.weight(.medium)).foregroundStyle(Palette.accent)
      }
    }
  }

  @ViewBuilder private var counts: some View {
    count(agenda.decisionCount, agenda.decisionCount == 1 ? "decision" : "decisions", agenda.firstDecision)
    count(agenda.dueCount, agenda.dueCount == 1 ? "follow-up due" : "follow-ups due",
      agenda.due.first.map { .task($0.id) } ?? .more)
    count(agenda.resultCount, agenda.resultCount == 1 ? "recap result" : "recap results", .results)
  }

  @ViewBuilder private func count(_ number: Int, _ label: String, _ destination: TodayAgenda.Destination?) -> some View {
    // When each count already has its own row, keep its number beside its wrapping label.
    let stacked = typeSize.isAccessibilitySize
    let layout = stacked ? AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 10)) : AnyLayout(VStackLayout(spacing: 2))
    let content = layout {
      Text("\(number)").font(.headline).monospacedDigit().layoutPriority(1)
        .foregroundStyle(number == 0 ? Palette.muted : Palette.accent)
      Text(label).font(.caption.weight(.medium)).foregroundStyle(Palette.muted)
        .lineLimit(nil).fixedSize(horizontal: false, vertical: true)
    }.frame(maxWidth: .infinity, minHeight: 44, alignment: stacked ? .leading : .center)
    if number > 0, let destination {
      Button {
        scroll.scrollTo(destination, anchor: .top)
      } label: {
        content.contentShape(Rectangle())
      }.buttonStyle(.plain).accessibilityLabel("\(number) \(label)")
    } else {
      // A disabled button dims the count even though it is still useful information.
      content.accessibilityElement(children: .ignore).accessibilityLabel("\(number) \(label)")
        .accessibilityAddTraits(.isStaticText)
    }
  }
}

struct TodayDraftRow: View {
  let draft: TodayReadyDraft
  let open: () -> Void
  let reviewed: (TodayReadyDraft.ID) async -> Void
  @Environment(AppStore.self) private var store
  @State private var busy = false
  @State private var error: String?

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      Text([draft.botName, draft.createdAt.map { When.format($0) }].compactMap { $0 }.joined(separator: " · "))
        .font(.subheadline.weight(.medium)).foregroundStyle(Palette.muted)
      // Today has no composer. Never offer to put feedback in a different assistant's chat.
      InteractiveReplyCard(card: draft.card, messageId: draft.messageId)
        .environment(nil as AppStore?)
        .environment(\.draftRevisions, draft.revisions)
      if let error { ErrorBanner(message: error) }
      ViewThatFits(in: .horizontal) {
        HStack(spacing: 16) { actions }
        VStack(alignment: .leading, spacing: 8) { actions }
      }
    }.padding(.vertical, 4)
  }

  @ViewBuilder private var actions: some View {
    Button("Mark reviewed") {
      guard !busy else { return }
      busy = true
      error = nil
      Task {
        defer { busy = false }
        let saved: Void? = await store.run(error: $error) { try await $0.api.markReviewed(draft.id) }
        if saved != nil { store.buzz(.decided); await reviewed(draft.id) }
      }
    }.buttonStyle(.bordered).disabled(busy || !store.connected)
      .accessibilityHint("Removes this item from Today. Nothing is sent or scheduled.")
      .accessibilityIdentifier("markReviewed." + draft.card.id)
    if busy { ProgressView().controlSize(.small) }
    Button("Open source", action: open).buttonStyle(.borderless)
      .accessibilityIdentifier("openDraftSource." + draft.card.id)
  }
}
