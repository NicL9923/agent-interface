import SwiftUI

/// Functional-layer Liquid Glass helpers (iOS 26+) and native Zoom Transition helpers (iOS 18+).
/// Liquid Glass is applied strictly to the functional chrome layer (floating composer, controls,
/// status dock, jump pill, computer bar) while keeping the transcript content layer crisp and opaque.
extension View {
  /// A control floating over content: Liquid Glass on iOS 26+, and a material with a hairline edge
  /// on iOS 17–25. Both adapt automatically to Reduce Transparency.
  @ViewBuilder func glassSurface<S: Shape>(_ shape: S, interactive: Bool = false) -> some View {
    if #available(iOS 26, *) {
      glassEffect(interactive ? .regular.interactive() : .regular, in: shape)
    } else {
      background(.regularMaterial, in: shape).overlay(shape.stroke(Palette.line, lineWidth: 1))
    }
  }

  /// Groups sibling Liquid Glass controls into a shared `GlassEffectContainer` on iOS 26+ so their
  /// glass surfaces blend and morph cleanly during transitions.
  @ViewBuilder func glassContainer(spacing: CGFloat = 8) -> some View {
    if #available(iOS 26, *) {
      GlassEffectContainer(spacing: spacing) { self }
    } else {
      self
    }
  }

  /// Marks a thumbnail or header button as the origin of a native zoom transition
  /// on iOS 18+ when a namespace is active.
  @ViewBuilder func zoomSource<ID: Hashable>(id: ID, in namespace: Namespace.ID?) -> some View {
    if #available(iOS 18, *), let namespace {
      matchedTransitionSource(id: id, in: namespace)
    } else {
      self
    }
  }

  /// Applies the matching zoom navigation/sheet transition on iOS 18+ when both source ID and
  /// namespace are present.
  @ViewBuilder func zoomTransition<ID: Hashable>(sourceID: ID?, in namespace: Namespace.ID?) -> some View {
    if #available(iOS 18, *), let sourceID, let namespace {
      navigationTransition(.zoom(sourceID: sourceID, in: namespace))
    } else {
      self
    }
  }
}

private struct ZoomNamespaceKey: EnvironmentKey {
  static let defaultValue: Namespace.ID? = nil
}

extension EnvironmentValues {
  /// Shared zoom namespace connecting attachment thumbnails in the transcript to the root preview sheet.
  var zoomNamespace: Namespace.ID? {
    get { self[ZoomNamespaceKey.self] }
    set { self[ZoomNamespaceKey.self] = newValue }
  }
}

/// The palette's danger color for a destructive button drawn in a page. The system's red reads at 3.5:1 there.
/// Dialogs, menus and swipe actions keep `role: .destructive` alone, because iOS draws those itself.
struct DangerInk: ViewModifier {
  @Environment(\.isEnabled) private var enabled
  func body(content: Content) -> some View { content.foregroundStyle(Palette.danger.opacity(enabled ? 1 : 0.45)) }
}
extension Button where Label == ModifiedContent<TouchLabel, DangerInk> {
  init(danger title: String, action: @escaping @MainActor () -> Void) {
    self.init(role: .destructive, action: action) { TouchLabel(title).modifier(DangerInk()) }
  }
}

/// A text button's label with a full touch target. A frame outside a borderless button adds space, not reach: only the
/// label takes the tap.
struct TouchLabel: View {
  let title: String
  nonisolated init(_ title: String) { self.title = title }
  var body: some View { Text(title).frame(minWidth: 44, minHeight: 44).contentShape(Rectangle()) }
}
extension Button where Label == TouchLabel {
  init(touch title: String, action: @escaping @MainActor () -> Void) {
    self.init(action: action) { TouchLabel(title) }
  }
}

/// A text field with a name and a hint that reads at 4.5:1. The system draws an empty field's title at about 2:1 and
/// drops it once the field holds text, so VoiceOver would then read the text without saying what it is for.
/// The hint is the name unless one is given. An `accessibilityLabel` set on the field replaces the name.
struct HintField: View {
  private let name: String
  private let prompt: Text
  @Binding private var text: String
  private let axis: Axis
  private let isSecure: Bool
  init(_ name: String, hint: String? = nil, text: Binding<String>, axis: Axis = .horizontal, hintColor: Color = Palette.muted) {
    self.name = name; prompt = Text(hint ?? name).foregroundStyle(hintColor)
    _text = text; self.axis = axis; isSecure = false
  }
  init(secure name: String, hint: String? = nil, text: Binding<String>) {
    self.name = name; prompt = Text(hint ?? name).foregroundStyle(Palette.muted)
    _text = text; axis = .horizontal; isSecure = true
  }
  var body: some View {
    if isSecure { SecureField(name, text: $text, prompt: prompt).accessibilityLabel(name) }
    else if axis == .vertical { TextField(name, text: $text, prompt: prompt, axis: .vertical).accessibilityLabel(name) }
    else { TextField(name, text: $text, prompt: prompt).accessibilityLabel(name) }
  }
}

/// Touch-down feedback for tappable rows and tiles: a quick dim and a slight press-in that eases back out on release.
/// Reduce Motion keeps the dim and drops the scale and its animation.
struct TactilePressButtonStyle: ButtonStyle {
  var scale: CGFloat = 0.97
  var pressedOpacity: Double = 0.72
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  func makeBody(configuration: Configuration) -> some View {
    configuration.label
      .opacity(configuration.isPressed ? pressedOpacity : 1)
      .scaleEffect(configuration.isPressed && !reduceMotion ? scale : 1)
      .animation(reduceMotion ? nil : .easeOut(duration: 0.12), value: configuration.isPressed)
  }
}
