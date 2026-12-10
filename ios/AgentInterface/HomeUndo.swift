import SwiftUI
import UIKit

/// A home change that can be taken back for a few seconds: pinning, unpinning or moving an
/// assistant to another section from its row's swipe or long-press menu.
struct UndoToast: Identifiable, Equatable {
  enum Change: Equatable {
    case pin(botId: String, pinned: Bool)
    case move(botId: String, from: String?)
    /// Runs of a routine hidden from its assistant's chat.
    case routineRuns(botId: String, routineId: String)
  }
  let id = UUID()
  var message: String
  var change: Change
  static let duration: Duration = .seconds(5)
  /// With VoiceOver on, reaching the toast and its button takes longer than a glance, so it stays twice as long.
  static let voiceOverDuration: Duration = .seconds(10)
  static func duration(voiceOver: Bool) -> Duration { voiceOver ? voiceOverDuration : duration }

  static func pin(_ bot: Bot, pinned: Bool) -> UndoToast {
    UndoToast(message: pinned ? "Pinned \(bot.name)" : "Unpinned \(bot.name)", change: .pin(botId: bot.id, pinned: pinned))
  }
  static func move(_ bot: Bot, from: String?, to section: String?) -> UndoToast {
    UndoToast(message: section.map { "Moved \(bot.name) to \($0)" } ?? "Removed \(bot.name) from its section",
      change: .move(botId: bot.id, from: from))
  }
  /// What VoiceOver hears when the toast appears, since it may not land on it.
  var announcement: String { announcement(voiceOver: false) }
  func announcement(voiceOver: Bool) -> String {
    message + ". Undo is available for \(Self.duration(voiceOver: voiceOver).components.seconds) seconds."
  }
}

/// The toast on screen, if any. A new change replaces the last one, whose undo then lapses;
/// a timer only clears the toast it was started for.
struct UndoQueue: Equatable {
  private(set) var current: UndoToast?
  mutating func show(_ toast: UndoToast) { current = toast }
  /// The change to reverse, once. A second tap, or a tap after it lapsed, does nothing.
  mutating func undo(_ id: UUID) -> UndoToast.Change? {
    guard let current, current.id == id else { return nil }
    self.current = nil
    return current.change
  }
  mutating func expire(_ id: UUID) { if current?.id == id { current = nil } }
}

extension AppStore {
  /// Reverses a change from home's undo toast with the same save path the change took.
  func undo(_ change: UndoToast.Change) async {
    switch change {
    case .pin(let botId, let pinned):
      if homePreferences?.favorites.contains(botId) == pinned { await togglePin(botId) }
    case .move(let botId, let from):
      homeMove(botId, toSection: from)
    case .routineRuns(let botId, let routineId):
      setRunsShown(botId: botId, routineId: routineId, shown: true)
    }
  }
  /// The name of an assistant's home section, for the toast.
  func homeSectionName(_ sectionId: String?) -> String? {
    sectionId.flatMap { id in homePreferences?.sections.first { $0.id == id } }.map { $0.name.isEmpty ? "Untitled section" : $0.name }
  }
}

/// Home's toast, at the bottom, with Undo. Five seconds, as on the web, or ten with VoiceOver on. A swipe down or to
/// either side puts it away early.
struct UndoToastView: View {
  var toast: UndoToast
  var undo: () -> Void
  var dismiss: (() -> Void)? = nil
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @GestureState private var fling: CGSize = .zero
  /// How far a swipe carries the toast before letting go puts it away.
  static let dismissDistance: CGFloat = 44
  static func dismisses(_ translation: CGSize) -> Bool {
    translation.height >= dismissDistance || abs(translation.width) >= dismissDistance * 2
  }
  var body: some View {
    HStack(spacing: 12) {
      Text(toast.message).font(.subheadline).lineLimit(2).frame(maxWidth: .infinity, alignment: .leading)
      Button(action: undo) {
        Text("Undo").font(.subheadline.weight(.semibold)).padding(.horizontal, 6)
          .frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
      }.tint(Palette.accent).buttonStyle(TactilePressButtonStyle()).foregroundStyle(Palette.accent)
        .accessibilityIdentifier("undoToastAction").accessibilityHint(toast.message)
    }.padding(.leading, 16).padding(.trailing, 10).padding(.vertical, 4)
      .glassSurface(Capsule())
      .offset(x: fling.width, y: max(0, fling.height))
      .opacity(1 - min(0.6, max(abs(fling.width) / 240, max(0, fling.height) / 120)))
      .transaction(value: fling) { transaction in
        transaction.animation = fling == .zero && !reduceMotion ? .snappy(duration: 0.2) : nil
      }
      .gesture(
        DragGesture(minimumDistance: 12)
          .updating($fling) { value, fling, _ in fling = value.translation }
          .onEnded { value in if Self.dismisses(value.translation) { dismiss?() } }
      )
      .padding(.horizontal, 16).padding(.bottom, 12).frame(maxWidth: 520)
      .accessibilityElement(children: .contain).accessibilityIdentifier("undoToast")
      .accessibilityAction(named: "Dismiss") { dismiss?() }
  }
}

extension View {
  /// Shows home's undo toast over the bottom edge, above anything floating there, and clears it
  /// after five seconds, or ten with VoiceOver on.
  func undoToast(_ queue: Binding<UndoQueue>, above floating: CGFloat = 0, undo: @escaping (UndoToast.Change) -> Void) -> some View {
    modifier(UndoToastHost(queue: queue, floating: floating, undo: undo))
  }
}
private struct UndoToastHost: ViewModifier {
  @Binding var queue: UndoQueue
  var floating: CGFloat
  var undo: (UndoToast.Change) -> Void
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  /// Counts taps on Undo for the haptic, which the host plays because the toast leaves on the same tap.
  @State private var undone = 0
  func body(content: Content) -> some View {
    content.overlay(alignment: .bottom) {
      if let toast = queue.current {
        UndoToastView(toast: toast, undo: { if let change = queue.undo(toast.id) { undone += 1; undo(change) } },
          dismiss: { queue.expire(toast.id) })
          .padding(.bottom, floating)
          .transition(reduceMotion ? .opacity : .move(edge: .bottom).combined(with: .opacity))
          .task(id: toast.id) {
            let voiceOver = UIAccessibility.isVoiceOverRunning
            AccessibilityNotification.Announcement(toast.announcement(voiceOver: voiceOver)).post()
            try? await Task.sleep(for: UndoToast.duration(voiceOver: voiceOver))
            if !Task.isCancelled { queue.expire(toast.id) }
          }
      }
    }.animation(reduceMotion ? nil : .snappy(duration: 0.25), value: queue.current)
      .sensoryFeedback(.selection, trigger: undone)
  }
}
