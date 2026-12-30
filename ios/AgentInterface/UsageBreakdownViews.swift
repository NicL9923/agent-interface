import SwiftUI

struct SourceUsage: Decodable, Equatable {
  var source: String
  var inputTokens: Int
  var cachedInputTokens: Int
  var outputTokens: Int

  private static let labels = [
    "chat": "Chat", "group": "Group chats", "routine": "Routines", "check-in": "Check-ins",
    "brief": "Morning brief", "learning": "Learning and memory", "handoff": "Between assistants",
  ]
  var label: String { Self.labels[source] ?? source }

  /// Tokens across the listed assistants by what started the work, most used first.
  static func totals(_ rows: [UsageSummary]) -> [SourceUsage] {
    var totals: [String: SourceUsage] = [:]
    for item in rows.flatMap({ $0.bySource ?? [] }) {
      var total = totals[item.source] ?? SourceUsage(source: item.source, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0)
      total.inputTokens += item.inputTokens
      total.cachedInputTokens += item.cachedInputTokens
      total.outputTokens += item.outputTokens
      totals[item.source] = total
    }
    return totals.values.sorted {
      let (left, right) = ($0.inputTokens + $0.outputTokens, $1.inputTokens + $1.outputTokens)
      return left == right ? $0.source < $1.source : left > right
    }
  }
}

struct BackgroundLimit: Decodable {
  var monthlyTokens: Int?
  var usedTokens: Int
  var paused: String?
  var canChange: Bool

  static let choices = [1_000_000, 5_000_000, 20_000_000, 50_000_000]
  /// A dictionary, so that no limit is sent as `null` rather than left out.
  static func change(_ monthlyTokens: Int?) -> [String: Int?] { ["monthlyTokens": monthlyTokens] }
}

struct UsageBySourceRows: View {
  let rows: [UsageSummary]
  var body: some View {
    let totals = SourceUsage.totals(rows)
    if !totals.isEmpty {
      Text("Where it went").font(.headline).accessibilityAddTraits(.isHeader)
      ForEach(totals, id: \.source) { total in
        VStack(alignment: .leading, spacing: 4) {
          Text(total.label)
          Text("\(total.inputTokens.formatted()) input, \(total.cachedInputTokens.formatted()) cached, \(total.outputTokens.formatted()) output")
            .foregroundStyle(Palette.muted)
        }.font(.footnote).accessibilityElement(children: .combine)
      }
    }
  }
}

struct BackgroundLimitRows: View {
  let limit: BackgroundLimit
  let busy: Bool
  let change: @MainActor (Int?) -> Void

  private var choices: [Int] {
    guard let current = limit.monthlyTokens, !BackgroundLimit.choices.contains(current) else { return BackgroundLimit.choices }
    return (BackgroundLimit.choices + [current]).sorted()
  }

  var body: some View {
    if limit.canChange || limit.monthlyTokens != nil {
      if let paused = limit.paused {
        Text(paused).font(.footnote).foregroundStyle(Palette.danger).accessibilityIdentifier("backgroundPaused")
      }
      if limit.canChange {
        Picker("Monthly limit for background work", selection: Binding(get: { limit.monthlyTokens }, set: change)) {
          Text("No limit").tag(Int?.none)
          ForEach(choices, id: \.self) { value in Text("\(value.formatted()) tokens").tag(Int?.some(value)) }
        }.disabled(busy).accessibilityIdentifier("backgroundLimit")
      } else if let monthly = limit.monthlyTokens {
        LabeledContent("Monthly limit for background work", value: "\(monthly.formatted()) tokens")
      }
      Text("Pauses routines, check-ins, the morning brief and learning once they use this many tokens in a month. Chats and Run now stay available. Run now counts toward this limit and can pause scheduled work. Used this month: \(limit.usedTokens.formatted()) tokens.")
        .font(.footnote).foregroundStyle(Palette.muted)
    }
  }
}
