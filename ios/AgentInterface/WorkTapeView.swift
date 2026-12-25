import SwiftUI

/// A request to open and scroll to a tool call (or the latest turn's work disclosure) from `WorkTapeView`.
struct InspectedToolCall: Equatable {
  var token = UUID()
  var turnId: String
  var callId: String
}

/// A previewed tool call's whole copy once read, and why an opened one still shows its preview.
/// `attempt` grows to read again, from Try again or a reconnect.
struct ToolCallLoader: Equatable {
  var whole: ToolCall?
  var load: ToolCallLoad?
  var attempt = 0
}

extension View {
  /// Reads `call` whole when it opens while it is a preview (`ToolCall.compacted`), as the web's `useToolCallDetails`:
  /// once per session through `AppStore.wholeToolCall`, again on Try again, and again on reconnecting after an offline
  /// failure. A call that arrived whole reads nothing.
  func toolCallLoading(_ call: ToolCall?, messageId: String?, open: Bool, loader: Binding<ToolCallLoader>) -> some View {
    modifier(ToolCallLoading(call: call, messageId: messageId, open: open, loader: loader))
  }
}

private struct ToolCallLoading: ViewModifier {
  struct Trigger: Equatable {
    var open: Bool
    var attempt: Int
    var callId: String?
    var messageId: String?
  }
  var call: ToolCall?
  var messageId: String?
  var open: Bool
  @Binding var loader: ToolCallLoader
  @Environment(AppStore.self) private var store
  @Environment(\.transcriptConnected) private var connected

  func body(content: Content) -> some View {
    content
      .task(id: Trigger(open: open, attempt: loader.attempt, callId: call?.id, messageId: messageId)) {
        guard open, let call, call.compacted == true else { return }
        let cached = store.shownToolCall(call, messageId: messageId)
        if cached.compacted != true {
          loader.whole = cached
          loader.load = nil
          return
        }
        guard loader.whole?.id != call.id else { return }
        loader.whole = nil
        loader.load = .loading
        // The read outlives a fold closed meanwhile, so its copy is kept for the next opening.
        switch await store.openToolCall(call, messageId: messageId) {
        case .success(let whole)?: loader.whole = whole; loader.load = nil
        case .failure(let load)?: loader.load = load
        case nil: loader.load = nil
        }
      }
      .onChange(of: connected) { _, now in
        if now, loader.load == .offline { loader.attempt += 1 }
      }
  }
}

/// What an opened tool call that arrived as a preview is waiting for, with Try again when its read failed.
struct ToolCallNoteView: View {
  var load: ToolCallLoad
  var retry: () -> Void
  var body: some View {
    HStack(spacing: 8) {
      if load == .loading { ProgressView().controlSize(.mini) }
      Text(load.note).font(.caption).foregroundStyle(Palette.muted).fixedSize(horizontal: false, vertical: true)
      if load.retryable {
        Button("Try again", action: retry).font(.caption.weight(.semibold)).buttonStyle(.borderless)
          .frame(minHeight: 44)
          .accessibilityIdentifier("toolCall.retry")
      }
    }
    .accessibilityElement(children: .combine)
    .accessibilityIdentifier("toolCall.note")
  }
}

/// Pure helpers for the live tool-step strip, mirroring `src/app/work-tape.ts` and `src/app/WorkTape.tsx`.
enum WorkTape {
  /// The most steps the tape draws; earlier ones fold into a `+N` count at its start.
  static let maxLength = 12
  /// A step's drawn chip, kept compact, inside a hit square that meets the 44pt touch minimum.
  static let chipSize: CGFloat = 28
  static let hitSize: CGFloat = 44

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

  /// A tool's name as people read it, mirroring `toolTitle` in `src/shared/tool-name.ts`:
  /// "mcp__wildbots__action_confirm" is "Action confirm".
  static func toolTitle(_ name: String) -> String {
    let own = name.trimmingCharacters(in: .whitespacesAndNewlines)
      .replacingOccurrences(of: #"^(?:mcp__\S+?__|mcp_[^_\s]+_|[^/\s]+/)(?=\S)"#, with: "", options: .regularExpression)
    // A dot joins words in "calendar.create_event", and belongs to one in "Read notes.txt".
    let joiners = own.contains(where: \.isWhitespace) ? "_+" : "[_.]+"
    let words = own.replacingOccurrences(of: joiners, with: " ", options: .regularExpression)
      .trimmingCharacters(in: .whitespacesAndNewlines)
    return words.isEmpty ? name : words.prefix(1).uppercased() + words.dropFirst()
  }

  static func stepAccessibilityLabel(_ call: ToolCall) -> String {
    "\(toolTitle(call.name)), \(statusLabel(call.status))"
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
      // Each step's 44pt hit square already holds the gap between chips, so the layout adds none.
      WrapLayout(spacing: 0, lineSpacing: 0) {
        if tape.folded > 0 {
          Text("+\(tape.folded)")
            .font(.caption2.monospacedDigit())
            .foregroundStyle(Palette.muted)
            .padding(.horizontal, 6)
            .frame(minWidth: WorkTape.chipSize, minHeight: WorkTape.chipSize)
            .background(Palette.rail(scheme), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .frame(minWidth: WorkTape.hitSize, minHeight: WorkTape.hitSize)
            .accessibilityLabel(WorkTape.foldedAccessibilityLabel(count: tape.folded))
            .accessibilityIdentifier("workTape.folded")
        }
        ForEach(tape.shown) { call in
          WorkTapeStepButton(call: call, reduceMotion: reduceMotion) {
            onSelect?(call.id)
          }
        }
      }
      .padding(.leading, -(WorkTape.hitSize - WorkTape.chipSize) / 2)
      .padding(.vertical, -(WorkTape.hitSize - WorkTape.chipSize) / 2 + 2)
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
  @ScaledMetric(relativeTo: .caption2) private var glyphSize = 12.0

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
        // Grows with Dynamic Type, capped so the glyph stays inside its fixed chip.
        .font(.system(size: min(glyphSize, 17), weight: .medium))
        .foregroundStyle(foregroundColor)
        .frame(width: WorkTape.chipSize, height: WorkTape.chipSize)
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
        .frame(width: WorkTape.hitSize, height: WorkTape.hitSize)
        .contentShape(Rectangle())
    }
    .buttonStyle(TactilePressButtonStyle(scale: 0.9, pressedOpacity: 0.8))
    .accessibilityLabel(WorkTape.stepAccessibilityLabel(call))
    .accessibilityHint("Shows details for this tool step")
    .accessibilityIdentifier("workTape.step.\(call.id)")
  }
}

private struct WorkTapeShimmer: View {
  @Environment(\.scenePhase) private var scenePhase
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  /// Stops drawing while the chip is off screen, as under a sheet or scrolled out of the stack.
  @State private var visible = false
  private var paused: Bool {
    scenePhase != .active || !visible || reduceMotion || ProcessInfo.processInfo.isLowPowerModeEnabled
  }
  var body: some View {
    TimelineView(.animation(minimumInterval: 1 / 30, paused: paused)) { context in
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
    .onAppear { visible = true }
    .onDisappear { visible = false }
  }
}
