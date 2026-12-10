import SwiftUI

/// A trailing swipe action for a row in a scroll view, which has no `swipeActions`: drag left past
/// the threshold and let go. The same action stays in the context menu and, for VoiceOver, in the
/// row's action list. Mostly vertical drags are left to scrolling.
struct SwipeAction: ViewModifier {
  var title: String
  var symbol: String
  var enabled = true
  var action: () -> Void
  /// How far a row travels before letting go commits. Fixed in points: it is a distance for the finger, which does not
  /// grow with the text size, so a large text size never pushes the commit point past the edge of a phone.
  static let threshold: CGFloat = 96
  /// The fill behind the label before the commit point. Lighter than the armed fill so arming reads, yet dark enough
  /// that the label keeps 4.5:1 on it in light and dark (PaletteContrastTests).
  static let restingOpacity = 0.9
  /// Where a drag stands: the direction it settled on in its first movement, so a drag that started as a scroll stays a
  /// scroll, and the row's offset.
  struct Track: Equatable {
    var axis: Axis?
    var offset: CGFloat = 0
  }
  /// Non-observable box holding the locked axis for the active drag across `@GestureState`'s reset
  /// into `.onEnded`, keyed by `startLocation` so a cancelled drag's axis can never leak into another.
  private final class LockedAxis {
    var axis: Axis?
    var startLocation: CGPoint?
  }
  /// Reset by the gesture itself when it ends or the scroll view takes it over, so an interrupted drag never leaves a row
  /// stuck to one side.
  @GestureState private var track = Track()
  @State private var lockedAxis = LockedAxis()
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  static func shouldTrack(_ translation: CGSize) -> Bool { translation.width < 0 && abs(translation.width) > abs(translation.height) }
  /// The row's offset for a leftward travel of `distance` points: one to one up to the threshold, then with resistance so
  /// the commit point is felt.
  static func offset(forTravel distance: CGFloat) -> CGFloat {
    let travel = max(0, distance)
    return -(min(travel, threshold) + max(0, travel - threshold) * 0.25)
  }
  /// The next state for a drag that has moved `translation` so far. The first movement locks the axis.
  static func next(_ translation: CGSize, enabled: Bool, from previous: Track) -> Track {
    let axis = previous.axis ?? (shouldTrack(translation) ? .horizontal : .vertical)
    return Track(axis: axis, offset: enabled && axis == .horizontal ? offset(forTravel: -translation.width) : 0)
  }
  /// Commits only when the drag locked onto the horizontal axis and ended past the threshold, matching
  /// the armed visual state regardless of vertical drift later in the gesture.
  static func commits(_ translation: CGSize, axis: Axis?, enabled: Bool) -> Bool {
    enabled && axis == .horizontal && -translation.width >= threshold
  }
  func body(content: Content) -> some View {
    let drag = track.offset
    let armed = drag <= -Self.threshold
    content.offset(x: drag)
      .background(alignment: .trailing) {
        if drag < 0 {
          Label(title, systemImage: symbol).labelStyle(.titleAndIcon).font(.footnote.weight(.semibold)).lineLimit(1)
            .foregroundStyle(Palette.onAccent).frame(width: -drag, height: nil, alignment: .center).frame(maxHeight: .infinity)
            .background(armed ? Palette.accent : Palette.accent.opacity(Self.restingOpacity), in: RoundedRectangle(cornerRadius: 16))
            .clipped().accessibilityHidden(true)
        }
      }
      // The snap back when the gesture ends or is taken over; Reduce Motion puts the row back at once.
      .transaction(value: drag) { transaction in
        transaction.animation = drag == 0 && !reduceMotion ? .snappy(duration: 0.2) : nil
      }
      .simultaneousGesture(
        DragGesture(minimumDistance: 24)
          .updating($track) { value, track, _ in
            track = Self.next(value.translation, enabled: enabled, from: track)
            lockedAxis.axis = track.axis
            lockedAxis.startLocation = value.startLocation
          }
          .onEnded { value in
            let axis = lockedAxis.startLocation == value.startLocation ? lockedAxis.axis : nil
            lockedAxis.axis = nil
            lockedAxis.startLocation = nil
            if Self.commits(value.translation, axis: axis, enabled: enabled) { action() }
          }
      )
      .sensoryFeedback(.selection, trigger: armed) { _, now in now }
      .accessibilityAction(named: title) { if enabled { action() } }
  }
}
extension View {
  func swipeAction(_ title: String, symbol: String, enabled: Bool = true, perform: @escaping () -> Void) -> some View {
    modifier(SwipeAction(title: title, symbol: symbol, enabled: enabled, action: perform))
  }
}
