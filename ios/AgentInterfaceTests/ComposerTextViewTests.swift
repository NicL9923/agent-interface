import SwiftUI
import UIKit
import XCTest
@testable import AgentInterface

/// The composer's focus sync and height.
@MainActor final class ComposerTextViewTests: XCTestCase {
  func testComposerFocusSyncIgnoresStaleBindingUpdatesAfterUIKitFocusOrBlur() {
    var sync = ComposerTextView.FocusSync()
    // Initial render while unfocused does nothing.
    XCTAssertEqual(sync.update(binding: false, editable: true, isFirstResponder: false), .none)
    // User taps the text view directly: UIKit becomes first responder before SwiftUI flushes focused = true.
    sync.didBeginEditing()
    let tapGeneration = sync.generation
    // An intermediate updateUIView carrying stale focused = false must NOT resign first responder.
    XCTAssertEqual(sync.update(binding: false, editable: true, isFirstResponder: true), .none)
    // Once SwiftUI flushes focused = true, it syncs lastBinding without touching first responder.
    XCTAssertEqual(sync.update(binding: true, editable: true, isFirstResponder: true), .none)
    XCTAssertEqual(sync.lastBinding, true)
    XCTAssertEqual(sync.generation, tapGeneration)

    // User dismisses keyboard via UIKit (e.g. interactive scroll) before SwiftUI flushes focused = false.
    sync.didEndEditing()
    // A stale updateUIView carrying focused = true must NOT re-open the keyboard.
    XCTAssertEqual(sync.update(binding: true, editable: true, isFirstResponder: false), .none)
    // Once SwiftUI flushes focused = false, lastBinding updates cleanly.
    XCTAssertEqual(sync.update(binding: false, editable: true, isFirstResponder: false), .none)
    XCTAssertEqual(sync.lastBinding, false)

    // Programmatic focus and blur still dispatch with advancing generations.
    guard case .focus(let focusGen) = sync.update(binding: true, editable: true, isFirstResponder: false) else {
      return XCTFail("Programmatic focused = true should request focus")
    }
    XCTAssertGreaterThan(focusGen, tapGeneration)
    XCTAssertEqual(sync.update(binding: true, editable: true, isFirstResponder: true), .none)
    guard case .blur(let blurGen) = sync.update(binding: false, editable: true, isFirstResponder: true) else {
      return XCTFail("Programmatic focused = false should request blur")
    }
    XCTAssertGreaterThan(blurGen, focusGen)
  }

  func testComposerFocusSyncAppliesPendingFocusOnceEditable() {
    var sync = ComposerTextView.FocusSync()
    // Programmatic focus requested while draft is still loading (editable == false).
    XCTAssertEqual(sync.update(binding: true, editable: false, isFirstResponder: false), .none)
    XCTAssertTrue(sync.pendingFocus)
    // Once draft finishes loading (editable == true), pending focus fires without needing another toggle.
    guard case .focus = sync.update(binding: true, editable: true, isFirstResponder: false) else {
      return XCTFail("Pending focus should fire as soon as the composer becomes editable")
    }
    XCTAssertFalse(sync.pendingFocus)
  }

  func testComposerHeightKeepsFullTouchTargetAndGrowsUntilMaximumLines() {
    let single = ComposerTextView.fittedHeight(fitted: 42.3, line: 20.29, maximumLines: 6)
    XCTAssertEqual(single, 44, "Single-line composer keeps a full 44pt touch target")
    let smallFont = ComposerTextView.fittedHeight(fitted: 36, line: 16, maximumLines: 6)
    XCTAssertEqual(smallFont, 44, "Smaller Dynamic Type still keeps a 44pt touch target")
    let twoLines = ComposerTextView.fittedHeight(fitted: 62.6, line: 20.29, maximumLines: 6)
    XCTAssertEqual(twoLines, 63)
    let clamped = ComposerTextView.fittedHeight(fitted: 300, line: 20.29, maximumLines: 6)
    XCTAssertEqual(clamped, (20.29 * 6 + 22).rounded(.up))
  }

  /// The box is measured with the font of the text size it is drawn at, so it neither cuts text off after the
  /// size grows nor stays tall and empty after it shrinks.
  func testComposerIsMeasuredAtTheCurrentTextSize() async throws {
    func content(_ size: DynamicTypeSize) -> some View {
      VStack(spacing: 0) {
        ComposerTextView(text: .constant(""), label: "Message", editable: true, focused: .constant(false), onReturn: {}, onPasteImages: { _ in })
        Spacer(minLength: 0)
      }.dynamicTypeSize(size)
    }
    func box(in view: UIView) -> ComposerUITextView? {
      (view as? ComposerUITextView) ?? view.subviews.lazy.compactMap { box(in: $0) }.first
    }
    let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
    let host = UIHostingController(rootView: content(.large))
    let window = UIWindow(windowScene: scene)
    window.rootViewController = host
    window.isHidden = false
    defer { window.isHidden = true }
    for size in [DynamicTypeSize.large, .accessibility5, .large] {
      host.rootView = content(size)
      let line = UIFont.preferredFont(
        forTextStyle: .body, compatibleWith: UITraitCollection(preferredContentSizeCategory: UIContentSizeCategory(size))).lineHeight
      let expected = ComposerTextView.fittedHeight(fitted: 0, line: line, maximumLines: 1)
      let settled = try await eventually { abs((box(in: host.view)?.frame.height ?? 0) - expected) <= 1 }
      XCTAssertTrue(settled, "\(size): \(box(in: host.view)?.frame.height ?? 0) points tall, not \(expected)")
    }
  }
}
