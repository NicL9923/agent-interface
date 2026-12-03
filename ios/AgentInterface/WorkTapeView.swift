import SwiftUI

/// A request to open and scroll to a tool call (or the latest turn's work disclosure) from `WorkTapeView`.
struct InspectedToolCall: Equatable {
  var token = UUID()
  var turnId: String
  var callId: String
}

/// Pure helpers for the live tool-step strip, mirroring `src/app/work-tape.ts` and `src/app/WorkTape.tsx`.
enum WorkTape {
  /// The most steps the tape draws; earlier ones fold into a `+N` count at its start.
  static let maxLength = 12

  struct Steps: Equatable {
    var shown: [ToolCall]
    var folded: Int
  }

  /// The steps the tape shows, newest last, and how many earlier ones it folds away.
  static func steps(_ calls: [ToolCall], limit: Int = maxLength) -> Steps {
    let cap = max(0, limit)
    let shown = Array(calls.suffix(cap))
    return Steps(shown: shown, folded: calls.count - shown.count)
  }

  /// An SF Symbol for a tool, from the same families that choose the avatar's held prop.
  static func glyph(for toolName: String) -> String {
    if ComputerHandoff.usesComputer(toolName) { return "desktopcomputer" }
    switch AvatarProp.from(tool: toolName) {
    case .search: return "magnifyingglass"
    case .computer: return "terminal"
    case .read: return "doc.text"
    case .write: return "pencil"
    case nil:
      let lower = toolName.lowercased()
      if lower.contains("agent") || lower.contains("delegate") || lower.contains("subagent") {
        return "cpu"
      }
      return "sparkles"
    }
  }

  /// Screen-reader status wording matching `stepStatus` in `src/app/work-tape.ts`.
  static func statusLabel(_ status: String) -> String {
    switch status {
    case "running": return "running"
    case "completed": return "done"
    case "failed": return "failed"
    default: return status
    }
  }

  static func stepAccessibilityLabel(_ call: ToolCall) -> String {
    "\(call.name), \(statusLabel(call.status))"
  }

  static func tapeAccessibilityLabel(count: Int) -> String {
    "\(count) \(count == 1 ? "step" : "steps") so far"
  }

  static func foldedAccessibilityLabel(count: Int) -> String {
    "\(count) earlier \(count == 1 ? "step" : "steps")"
  }
}

/// The running turn's tools as a strip of inspectable chips that fill in as each one finishes.
/// The active step shimmers with an accent ring (still under Reduce Motion); a failed one turns red.
struct WorkTapeView: View {
  var calls: [ToolCall]
  var onSelect: ((String) -> Void)? = nil
  @Environment(\.colorScheme) private var scheme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    if !calls.isEmpty {
      let tape = WorkTape.steps(calls)
      WrapLayout(spacing: 4, lineSpacing: 4) {
        if tape.folded > 0 {
          Text("+\(tape.folded)")
            .font(.caption2.monospacedDigit())
            .foregroundStyle(Palette.muted)
            .padding(.horizontal, 6)
            .frame(minWidth: 24, minHeight: 24)
            .background(Palette.rail(scheme), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .accessibilityLabel(WorkTape.foldedAccessibilityLabel(count: tape.folded))
            .accessibilityIdentifier("workTape.folded")
        }
        ForEach(tape.shown) { call in
          WorkTapeStepButton(call: call, reduceMotion: reduceMotion) {
            onSelect?(call.id)
          }
        }
      }
      .padding(.vertical, 2)
      .accessibilityElement(children: .contain)
      .accessibilityLabel(WorkTape.tapeAccessibilityLabel(count: calls.count))
      .accessibilityIdentifier("workTape")
    }
  }
}

private struct WorkTapeStepButton: View {
  var call: ToolCall
  var reduceMotion: Bool
  var action: () -> Void
  @Environment(\.colorScheme) private var scheme

  private var isRunning: Bool { call.status == "running" }
  private var isCompleted: Bool { call.status == "completed" }
  private var isFailed: Bool { call.status == "failed" }

  private var backgroundColor: Color {
    if isCompleted { return Palette.accentSoft }
    if isFailed { return Palette.danger.opacity(0.14) }
    return Palette.rail(scheme)
  }

  private var foregroundColor: Color {
    if isCompleted { return Palette.accent }
    if isFailed { return Palette.danger }
    if isRunning { return .primary }
    return Palette.muted
  }

  var body: some View {
    let shape = RoundedRectangle(cornerRadius: 8, style: .continuous)
    Button(action: action) {
      Image(systemName: WorkTape.glyph(for: call.name))
        .font(.system(size: 12, weight: .medium))
        .foregroundStyle(foregroundColor)
        .frame(width: 24, height: 24)
        .background(backgroundColor, in: shape)
        .overlay {
          if isRunning && !reduceMotion {
            WorkTapeShimmer().clipShape(shape).allowsHitTesting(false).accessibilityHidden(true)
          }
        }
        .overlay {
          if isRunning {
            shape.strokeBorder(Palette.accent, lineWidth: 1.5)
          }
        }
        .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityLabel(WorkTape.stepAccessibilityLabel(call))
    .accessibilityHint("Shows details for this tool step")
    .accessibilityIdentifier("workTape.step.\(call.id)")
  }
}

private struct WorkTapeShimmer: View {
  var body: some View {
    TimelineView(.animation(minimumInterval: 1 / 30)) { context in
      let progress = context.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: 1.4) / 1.4
      GeometryReader { proxy in
        LinearGradient(
          colors: [.clear, Palette.accent.opacity(0.24), .clear],
          startPoint: .leading,
          endPoint: .trailing
        )
        .frame(width: proxy.size.width * 1.4)
        .offset(x: proxy.size.width * (2.2 * progress - 1.2))
      }
    }
  }
}
