import SwiftUI
import UIKit

/// A change that can be taken back for a few seconds: pinning or moving an assistant on home,
/// hiding a routine's runs, marking a task done, removing a saved item or cancelling a queued message.
struct UndoToast: Identifiable, Equatable {
  enum Change: Equatable {
    case pin(botId: String, pinned: Bool)
    case move(botId: String, from: String?)
    /// Runs of a routine hidden from its assistant's chat.
    case routineRuns(botId: String, routineId: String)
    /// A task marked done: the revision the server gave the done copy, and the status it had.
    case markedDone(path: String, revision: Int, status: String)
    case removedSaved(SavedItem)
    /// A queued message cancelled before it was sent. Undo returns it to that chat's draft.
    case cancelledQueued(QueuedMessage, botId: String, scope: String)
  }
  let id = UUID()
  var message: String
  var change: Change
  static let duration: Duration = .seconds(5)
  /// With VoiceOver on, reaching the toast and its button takes longer than a glance, so it stays twice as long.
  static let voiceOverDuration: Duration = .seconds(10)
  static func duration(voiceOver: Bool) -> Duration { voiceOver ? voiceOverDuration : duration }

  /// Nil when the server sent no revision, so there is nothing safe to take back.
  static func markedDone(_ before: TodayNativeTask, done: TodayNativeTask) -> UndoToast? {
    done.revision.map {
      UndoToast(message: "Marked done: \(before.title)", change: .markedDone(path: done.path, revision: $0, status: before.status))
    }
  }
  static func removedSaved(_ item: SavedItem) -> UndoToast {
    UndoToast(message: "Removed \(item.title)", change: .removedSaved(item))
  }
  static func cancelledQueued(_ message: QueuedMessage, botId: String, scope: String) -> UndoToast {
    UndoToast(message: "Cancelled. Undo puts it in your draft", change: .cancelledQueued(message, botId: botId, scope: scope))
  }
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
  /// Another person's change is not this one's to see or take back.
  mutating func clear() { current = nil }
}

extension AppStore {
  /// Reverses a change from an undo toast with the same save path the change took. Returns what to
  /// tell the person when it could not be taken back.
  @discardableResult func undo(_ change: UndoToast.Change) async -> String? {
    switch change {
    case .pin(let botId, let pinned):
      if homePreferences?.favorites.contains(botId) == pinned { await togglePin(botId) }
    case .move(let botId, let from):
      homeMove(botId, toSection: from)
    case .routineRuns(let botId, let routineId):
      setRunsShown(botId: botId, routineId: routineId, shown: true)
    case .markedDone(let path, let revision, let status):
      // Each step names the revision it saw, so a task someone else changed meanwhile is left alone.
      return await undoFailure("Couldn’t undo.") { context in
        let reopened: TrackedTaskResponse = try await context.api.write(path, TaskChange(revision: revision, reopen: true), method: "PATCH")
        // The server reopens a done task as working, so the earlier status goes back too.
        if reopened.task.status != status, let next = reopened.task.revision {
          let _: TrackedTaskResponse = try await context.api.write(path, TaskChange(revision: next, status: status), method: "PATCH")
        }
      }
    case .removedSaved(let item):
      return await undoFailure("Couldn’t restore “\(item.title)”.") { context in
        let _: SavedItem = try await context.api.write("/saved", SavedPointer(restoring: item))
      }
    case .cancelledQueued(let message, let botId, let scope):
      if moveQueuedMessageToDraft(message, botId: botId, scope: scope) == nil {
        return "Couldn’t put the message back in your draft."
      }
    }
    return nil
  }
  private func undoFailure(_ prefix: String, _ work: @MainActor (RequestContext) async throws -> Void) async -> String? {
    guard case .failure(let error)? = await attempt(work) else { return nil }
    return "\(prefix) \(error.localizedDescription)"
  }
  /// The name of an assistant's home section, for the toast.
  func homeSectionName(_ sectionId: String?) -> String? {
    sectionId.flatMap { id in homePreferences?.sections.first { $0.id == id } }.map { $0.name.isEmpty ? "Untitled section" : $0.name }
  }
}

/// Home's toast, at the bottom, with Undo. Five seconds, as on the web, or ten with VoiceOver on. Its
/// Dismiss button, or a swipe down or to either side, puts it away early.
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
    HStack(spacing: 4) {
      Text(toast.message).font(.subheadline).lineLimit(2).frame(maxWidth: .infinity, alignment: .leading)
      Button(action: undo) {
        Text("Undo").font(.subheadline.weight(.semibold)).padding(.horizontal, 6)
          .frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
      }.tint(Palette.accent).buttonStyle(TactilePressButtonStyle()).foregroundStyle(Palette.accent)
        .accessibilityIdentifier("undoToastAction").accessibilityHint(toast.message)
      if let dismiss {
        Button(action: dismiss) {
          Image(systemName: "xmark").font(.footnote.weight(.semibold)).frame(width: 44, height: 44).contentShape(Rectangle())
        }.buttonStyle(TactilePressButtonStyle()).foregroundStyle(Palette.secondaryText)
          .accessibilityLabel("Dismiss").accessibilityIdentifier("undoToastDismiss")
      }
    }.padding(.leading, 16).padding(.trailing, 4).padding(.vertical, 4)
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
  }
}

extension View {
  /// Shows home's undo toast at the bottom edge and clears it after five seconds, or ten with VoiceOver on.
  /// It insets the content, so a list can scroll its last rows clear of it.
  func undoToast(_ queue: Binding<UndoQueue>, undo: @escaping (UndoToast.Change) -> Void) -> some View {
    modifier(UndoToastHost(queue: queue, undo: undo))
  }
}
extension View {
  /// Drops the toast when another account signs in, or this one signs out, while its screen stays up.
  func endsWithTheAccount(_ queue: Binding<UndoQueue>) -> some View { modifier(UndoAccount(queue: queue)) }
}
private struct UndoAccount: ViewModifier {
  @Binding var queue: UndoQueue
  @Environment(AppStore.self) private var store
  func body(content: Content) -> some View {
    content.onChange(of: store.scope) { _, _ in queue.clear() }
  }
}
private struct UndoToastHost: ViewModifier {
  @Binding var queue: UndoQueue
  var undo: (UndoToast.Change) -> Void
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  /// Counts taps on Undo for the haptic, which the host plays because the toast leaves on the same tap.
  @State private var undone = 0
  func body(content: Content) -> some View {
    content.safeAreaInset(edge: .bottom, spacing: 0) { current }
      .endsWithTheAccount($queue)
      .animation(reduceMotion ? nil : .snappy(duration: 0.25), value: queue.current)
      .sensoryFeedback(.selection, trigger: undone)
  }
  @ViewBuilder private var current: some View {
    if let toast = queue.current {
      UndoToastView(toast: toast, undo: { if let change = queue.undo(toast.id) { undone += 1; undo(change) } },
        dismiss: { queue.expire(toast.id) })
        .transition(reduceMotion ? .opacity : .move(edge: .bottom).combined(with: .opacity))
        .task(id: toast.id) {
          let voiceOver = UIAccessibility.isVoiceOverRunning
          AccessibilityNotification.Announcement(toast.announcement(voiceOver: voiceOver)).post()
          try? await Task.sleep(for: UndoToast.duration(voiceOver: voiceOver))
          if !Task.isCancelled { queue.expire(toast.id) }
        }
    }
  }
}
