import SwiftUI
import UIKit

extension Color {
  init(hex: String) {
    let (r, g, b) = ColorMath.parseHex(hex, requireHash: false) ?? (0x10, 0x84, 0xFE)
    self.init(red: Double(r) / 255, green: Double(g) / 255, blue: Double(b) / 255)
  }
  /// A color that follows the system light or dark appearance.
  static func adaptive(light: String, dark: String) -> Color {
    Color(
      uiColor: UIColor { traits in
        let (r, g, b) = ColorMath.parseHex(traits.userInterfaceStyle == .dark ? dark : light, requireHash: false) ?? (0, 0, 0)
        return UIColor(
          red: CGFloat(r) / 255, green: CGFloat(g) / 255, blue: CGFloat(b) / 255, alpha: 1)
      })
  }
}
/// The web client's design tokens (src/styles.css), light and dark.
enum Palette {
  static let accent = Color.adaptive(light: "#246F59", dark: "#8BD2B2")
  static let onAccent = Color.adaptive(light: "#FFFDF7", dark: "#1B211E")
  static let accentSoft = Color.adaptive(light: "#DCE9DF", dark: "#2A4435")
  /// Status text and marks that need a look. Light is darker than the web's old #9B6733, which fell to 3.83:1 on the
  /// soft accent; PaletteContrastTests checks every fill it sits on.
  static let attention = Color.adaptive(light: "#895B2D", dark: "#EBC188")
  static let danger = Color.adaptive(light: "#A33C32", dark: "#FAAFA0")
  static let muted = Color.adaptive(light: "#697268", dark: "#A6B4A7")
  static let messageMetadata = Color.adaptive(light: "#5F685E", dark: "#A6B4A7")
  /// Supporting text on any fill the app draws, in place of the system's `.secondary`, which reads at 3.0:1 to
  /// 4.0:1 on them. PaletteContrastTests checks each fill, and tests/presentation/ios-button-style.test.ts keeps `.secondary` out.
  static let secondaryText = messageMetadata
  static let line = Color.adaptive(light: "#D9DED2", dark: "#3A483D")
  static func surface(_ scheme: ColorScheme) -> Color {
    Color(hex: scheme == .dark ? "#1B211E" : "#FAF8F2")
  }
  static func raised(_ scheme: ColorScheme) -> Color {
    Color(hex: scheme == .dark ? "#222C25" : "#FFFDF7")
  }
  static func rail(_ scheme: ColorScheme) -> Color {
    Color(hex: scheme == .dark ? "#151C18" : "#EEEEE6")
  }
  static func user(_ scheme: ColorScheme) -> Color {
    Color(hex: scheme == .dark ? "#2A3A2E" : "#E7EEE4")
  }
  /// A reply bubble: the ink color at 7% over the surface, mixed in OKLab as the web's `color-mix`
  /// does (ink #282C27 over #FAF8F2, and #F1EFDF over #1B211E in dark).
  static let replyBubble = Color.adaptive(light: "#EAE8E2", dark: "#272D29")
  /// A bubble's edge with Increase Contrast on: at least 3:1 against the surface in both appearances.
  static let bubbleBorder = muted
  /// A block quote's text: at least 4.5:1 on the reply bubble's fill as well as on the surface, which
  /// `muted` misses in light (4.07:1 on #EAE8E2). ChatBubblesTests checks every color a bubble holds.
  static let quote = messageMetadata
  /// Secondary text inside a bubble, such as a file's size or a task's empty box. The system's secondary
  /// label reads at 3.2:1 on the bubble fills in light.
  static let bubbleSecondary = messageMetadata
}
