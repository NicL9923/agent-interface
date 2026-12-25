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
}
