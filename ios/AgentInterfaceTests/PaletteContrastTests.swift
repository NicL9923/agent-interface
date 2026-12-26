import SwiftUI
import UIKit
import XCTest
@testable import AgentInterface

/// The palette's status colors on every fill the app puts them on, in light and dark. Text needs 4.5:1; a dot,
/// stripe, ring or icon that carries meaning needs 3:1. A palette change that lowers one fails here.
@MainActor final class PaletteContrastTests: XCTestCase {
  /// A fill the app draws, as a function of the appearance, so system colors resolve as the screen does.
  private struct Fill {
    var name: String
    var color: (_ dark: Bool) -> Contrast.RGBA
    static func palette(_ name: String, _ color: Color) -> Fill { Fill(name: name) { Contrast.resolved(color, dark: $0) } }
    static func scheme(_ name: String, _ color: @escaping (ColorScheme) -> Color) -> Fill {
      Fill(name: name) { Contrast.resolved(color($0 ? .dark : .light), dark: $0) }
    }
    /// A system color, on a base surface and, as in a sheet, an elevated one.
    static func system(_ name: String, _ color: UIColor, elevated: Bool = false, increased: Bool = false) -> Fill {
      Fill(name: name) { Contrast.resolved(color, dark: $0, elevated: elevated, increased: increased) }
    }
    /// `top` at `opacity` over `bottom`.
    static func mix(_ name: String, _ top: Color, _ opacity: Double, over bottom: Fill) -> Fill {
      Fill(name: name) { Contrast.over(Contrast.resolved(top, dark: $0), bottom.color($0), opacity: opacity) }
    }
  }
  private static let surface = Fill.scheme("surface", Palette.surface)
  private static let raised = Fill.scheme("raised card or row", Palette.raised)
  private static let rail = Fill.scheme("rail, the iPad home column", Palette.rail)
  private static let selected = Fill.palette("soft accent, a selected row", Palette.accentSoft)
  /// Settings, the Work list and assistant profiles leave rows on the system's grouped row color, which a sheet
  /// raises in dark and Increase Contrast changes.
  private static let systemRows: [Fill] = [false, true].flatMap { elevated in
    [false, true].map { increased in
      Fill.system("system grouped row\(elevated ? ", elevated" : "")\(increased ? ", Increase Contrast" : "")",
        .secondarySystemGroupedBackground, elevated: elevated, increased: increased)
    }
  }
  /// What a List row shows while a finger is on it: UIKit's own list cell background in its highlighted state.
  private static let pressedSystemRow = Fill(name: "a pressed list row") { dark in
    var state = UICellConfigurationState(traitCollection: Contrast.traits(dark: dark))
    state.isHighlighted = true
    let highlight = UIBackgroundConfiguration.listGroupedCell().updated(for: state)
    return Contrast.resolved(highlight.backgroundColor ?? .systemGray4, dark: dark)
  }

  private func check(_ ink: Color, _ uses: [(String, [Fill], Double)], file: StaticString = #filePath, line: UInt = #line) {
    for dark in [false, true] {
      for (use, fills, minimum) in uses {
        for fill in fills {
          let background = fill.color(dark)
          let value = Contrast.ratio(Contrast.over(Contrast.resolved(ink, dark: dark), background), background)
          XCTAssertGreaterThanOrEqual(value, minimum, "\(use) on \(fill.name) in \(dark ? "dark" : "light"): \(String(format: "%.2f", value)):1",
            file: file, line: line)
        }
      }
    }
  }

  /// A view over `backdrop` as the app draws it: whether it draws the attention color at full strength, and the color most of
  /// its area has, which is the fill its text sits on.
  private func rendered(_ view: some View, over backdrop: Color, dark: Bool) throws -> (ink: Bool, fill: Contrast.RGBA) {
    let renderer = ImageRenderer(content: view.frame(width: 340).background(backdrop).environment(\.colorScheme, dark ? .dark : .light))
    renderer.scale = 3
    let image = try XCTUnwrap(renderer.cgImage)
    var bytes = [UInt8](repeating: 0, count: image.width * image.height * 4)
    let context = try XCTUnwrap(CGContext(data: &bytes, width: image.width, height: image.height, bitsPerComponent: 8, bytesPerRow: image.width * 4,
      space: XCTUnwrap(CGColorSpace(name: CGColorSpace.sRGB)), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
    context.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
    var counts: [UInt32: Int] = [:]
    for i in stride(from: 0, to: bytes.count, by: 4) { counts[UInt32(bytes[i]) << 16 | UInt32(bytes[i + 1]) << 8 | UInt32(bytes[i + 2]), default: 0] += 1 }
    func channels(_ key: UInt32) -> Contrast.RGBA { (Double(key >> 16) / 255, Double(key >> 8 & 255) / 255, Double(key & 255) / 255, 1) }
    let attention = Contrast.resolved(Palette.attention, dark: dark)
    return (counts.keys.contains { Self.distance(channels($0), attention) < 4.0 / 255 }, channels(try XCTUnwrap(counts.max { $0.value < $1.value }).key))
  }
  private static func distance(_ a: Contrast.RGBA, _ b: Contrast.RGBA) -> Double { max(abs(a.r - b.r), abs(a.g - b.g), abs(a.b - b.b)) }
  /// The dock floats over the transcript, so its refused and interrupted lines bring their own fill. Rendered over a color the
  /// attention text cannot be read on, so a line without its card fails.
  func testTheDocksAttentionLinesBringTheirOwnFill() throws {
    let store = AppStore()
    store.selectedBotId = "bot"
    for status in ["rejected", "interrupted"] {
      store.receipt = Receipt(requestId: "r", status: status, message: "The server did not accept this message.")
      for dark in [false, true] {
        let dock = try rendered(StatusDock(botId: "bot", discardConfirm: .constant(false)).environment(store), over: Color(hex: "#FF00FF"), dark: dark)
        XCTAssertTrue(dock.ink, "\(status) in \(dark ? "dark" : "light") draws the attention color")
        let value = Contrast.ratio(Contrast.resolved(Palette.attention, dark: dark), dock.fill)
        XCTAssertGreaterThanOrEqual(value, 4.5, "\(status) in \(dark ? "dark" : "light"): \(String(format: "%.2f", value)):1")
      }
    }
  }
  /// A pressed Today row draws its own fill over the raised row rather than leaving it to the list, and its reason reads on it.
  func testAPressedTodayRowBringsItsOwnFill() throws {
    let json = #"{"botId":"bot","botName":"Ranch hand","activity":{"state":"blocked"},"approvals":[],"attention":[],"files":[]}"#
    let item = try JSONDecoder().decode(TodayItem.self, from: Data(json.utf8))
    let store = AppStore()
    for dark in [false, true] {
      let raised = Palette.raised(dark ? .dark : .light)
      let row = try rendered(TodayAttentionRow(item: item) {}.padding(8).environment(\.attentionRowPressed, true).environment(store), over: raised, dark: dark)
      XCTAssertTrue(row.ink, "The reason draws the attention color")
      let expected = Contrast.over(Contrast.resolved(Palette.accentSoft, dark: dark), Contrast.resolved(raised, dark: dark), opacity: AttentionRowStyle.pressedOpacity)
      XCTAssertLessThan(Self.distance(row.fill, expected), 3.0 / 255, "The pressed fill in \(dark ? "dark" : "light"): \(row.fill)")
      XCTAssertGreaterThanOrEqual(Contrast.ratio(Contrast.resolved(Palette.attention, dark: dark), row.fill), 4.5, dark ? "dark" : "light")
    }
  }

  /// Text and spinners drawn on the accent fill, such as a swipe action's label, the sign-in button's spinner and the
  /// Main badge, read in both appearances. White, which they once used, falls to 1.76:1 on the dark accent.
  func testOnAccentReadsOnEveryAccentFill() {
    let accent = Fill.palette("the accent", Palette.accent)
    let danger = Fill.palette("danger", Palette.danger)
    let resting = [Self.surface, Self.rail, Self.raised].map { under in
      Fill.mix("a swipe action's fill before it arms, over \(under.name)", Palette.accent, SwipeAction.restingOpacity, over: under)
    }
    check(Palette.onAccent, [
      ("a swipe action's label once armed, a prominent button's title and the Main badge", [accent], 4.5),
      ("the End talk button's label on danger", [danger], 4.5),
      ("a swipe action's label before it arms", resting, 4.5),
      ("the sign-in button's spinner", [accent], 3),
    ])
  }

  /// Captions, dates, hints and previews use one color wherever they sit, so it has to read on every fill.
  func testSecondaryAndDestructiveTextReadOnEveryFill() {
    let page = Fill.system("the system's grouped page", .systemGroupedBackground)
    check(Palette.secondaryText, [
      ("supporting text", [Self.surface, Self.raised, Self.rail, Self.selected, page, .palette("a reply bubble", Palette.replyBubble)] + Self.systemRows, 4.5)
    ])
    check(Palette.danger, [("a destructive button in a page", [Self.surface, Self.raised, page] + Self.systemRows, 4.5)])
  }

  /// The other places the attention color is text or a mark, each on the fill its view draws. These pairs are written here,
  /// so they follow a palette change but not a view that moves to another fill.
  func testAttentionKeepsItsContrastOnEveryFillItSitsOn() {
    let homeRows = [Self.surface, Self.rail, Self.selected,
      Fill.mix("main assistant row on the phone home", Palette.accentSoft, 0.45, over: Self.surface),
      Fill.mix("main assistant row on the iPad home", Palette.accentSoft, 0.45, over: Self.rail)]
    check(Palette.attention, [
      ("Settings notifications: Blocked and its notice", [Self.raised], 4.5),
      ("a request card's caption, its connection, handoff and terminal errors, and an integration error in it", [Self.raised], 4.5),
      ("an approval's Your decision needed", [Self.raised], 4.5),
      ("a Today attention reason at rest", [Self.raised], 4.5),
      ("a Work task's Blocked line", Self.systemRows, 4.5),
      ("a routine run's status word", [Self.raised], 4.5),
      ("an assistant's activity on home", homeRows, 4.5),
      ("an assistant's activity in its profile", Self.systemRows, 4.5),
      ("an integration's status", Self.systemRows, 4.5),
      ("the computer's notice and the terminal's, above its screen", [Self.surface], 4.5),
      ("an approval or request card's stripe", [Self.raised, Self.surface], 3),
      ("a Settings row's status dot", [Self.raised, Self.pressedSystemRow], 3),
      ("a routine run's dot", [Self.raised], 3),
      ("home's reconnecting dot, inside its ring", [Self.surface, Self.rail], 3),
      ("an avatar's blocked ring and badge", homeRows, 3),
      ("a goal callout's symbol and the dock's icons", Self.systemRows + [Self.raised], 3),
      ("the usage bar at its warning level", [Self.raised, Fill.mix("its track", Color(uiColor: .systemFill), 1, over: Self.raised)], 3),
    ])
    // The avatar's blocked badge draws a glyph in the surface color on the attention fill.
    for dark in [false, true] {
      let badge = Contrast.resolved(Palette.attention, dark: dark), glyph = Contrast.resolved(Palette.surface(dark ? .dark : .light), dark: dark)
      XCTAssertGreaterThanOrEqual(Contrast.ratio(glyph, badge), 3, "The blocked badge's glyph in \(dark ? "dark" : "light")")
    }
  }
}
