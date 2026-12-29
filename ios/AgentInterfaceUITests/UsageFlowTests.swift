import UIKit
import XCTest

/// The profile menu on home and the Usage sheet it opens. Debug fixtures stand in for the server
/// and its harnesses; they establish native behavior, not a provider's real limits.
@MainActor final class UsageFlowTests: XCTestCase {
  override func setUp() { continueAfterFailure = false }
  private func launch(dark: Bool = false) -> XCUIApplication {
    XCUIApplication.fixture(values: dark ? ["THEME": "dark"] : [:], home: true)
  }
  func testProfileMenuListsUsageSettingsAndSignOutAndUsageShowsTheAccounts() throws {
    let app = launch()
    app.profileMenu.tapWhenReady(timeout: 15)
    XCTAssertTrue(app.profileMenuItem("Usage").waitForExistence(timeout: 5), app.debugDescription)
    XCTAssertTrue(app.profileMenuItem("Settings").exists)
    XCTAssertTrue(app.profileMenuItem("Sign out").exists)
    // The subtitle names the account closest to a limit once the accounts have loaded.
    XCTAssertTrue(app.profileMenuItem("Usage").label.contains("ChatGPT"), app.profileMenuItem("Usage").label)
    try capture("usage-menu")
    app.profileMenuItem("Usage").tapWhenReady()
    XCTAssertTrue(app.staticTexts["ChatGPT"].waitForExistence(timeout: 10), app.debugDescription)
    XCTAssertTrue(app.staticTexts["Pro"].exists)
    XCTAssertTrue(app.staticTexts["100% used"].exists); XCTAssertTrue(app.staticTexts["63% used"].exists)
    XCTAssertTrue(app.staticTexts["Not reported"].exists, "A window with no percentage says so instead of drawing a bar")
    XCTAssertTrue(app.staticTexts["Fallback"].exists)
    XCTAssertTrue(app.staticTexts["Credits balance: $4.00"].exists)
    try capture("usage-sheet")
    // The footer is the end of a lazy list, so it is reached by scrolling.
    let footer = app.staticTexts["Usage unavailable for 1 assistant."]
    for _ in 0..<6 where !footer.canTap { app.collectionViews["usage.list"].swipeUp() }
    XCTAssertTrue(footer.waitForExistence(timeout: 5), app.debugDescription)
    let refresh = app.buttons["usage.refresh"]
    XCTAssertTrue(refresh.exists)
    assertTouchTarget(refresh, "usage.refresh")
    try capture("usage-sheet-footer")
  }

  func testUsageSheetInDarkAppearance() throws {
    try XCTSkipIf(ProcessInfo.processInfo.environment["AGENT_INTERFACE_SCREENSHOT_DIR"] == nil, "Set AGENT_INTERFACE_SCREENSHOT_DIR to capture")
    let app = launch(dark: true)
    app.profileMenu.tapWhenReady(timeout: 15)
    XCTAssertTrue(app.profileMenuItem("Usage").waitForExistence(timeout: 5))
    try capture("usage-menu-dark")
    app.profileMenuItem("Usage").tapWhenReady()
    XCTAssertTrue(app.staticTexts["ChatGPT"].waitForExistence(timeout: 10), app.debugDescription)
    try capture("usage-sheet-dark")
  }

  func testSignOutFromTheProfileMenuAsksBeforeSigningOut() throws {
    let app = launch()
    app.profileMenu.tapWhenReady(timeout: 15)
    app.profileMenuItem("Sign out").tapWhenReady()
    XCTAssertTrue(app.staticTexts["Sign out on this device? Main chat drafts stay saved for your next sign-in."].waitForExistence(timeout: 5), app.debugDescription)
    XCTAssertFalse(app.staticTexts["signOutPrimaryWarning"].exists)
    XCTAssertFalse(app.staticTexts["signOutSecondaryWarning"].exists)
    XCTAssertFalse(app.staticTexts["signOutBrainDumpWarning"].exists)
    XCTAssertEqual(app.buttons["cancelSignOut"].label, "Stay signed in")
    app.buttons["cancelSignOut"].tapWhenReady()
    XCTAssertTrue(app.profileMenu.waitUntilHittable(), "Cancelling stays signed in on home")
  }

  func testSignOutShowsPrimaryOnlyWarningAndReturnsToWork() {
    let app = XCUIApplication.fixture(values: ["SIGN_OUT_WORK": "primary"], home: true)
    app.profileMenu.tapWhenReady(timeout: 15)
    app.profileMenuItem("Sign out").tapWhenReady()
    XCTAssertTrue(app.staticTexts["signOutPrimaryWarning"].waitForExistence(timeout: 5), app.debugDescription)
    XCTAssertFalse(app.staticTexts["signOutSecondaryWarning"].exists)
    XCTAssertFalse(app.staticTexts["signOutBrainDumpWarning"].exists)
    XCTAssertEqual(app.buttons["cancelSignOut"].label, "Back to work")
    app.buttons["cancelSignOut"].tapWhenReady()
    XCTAssertTrue(app.profileMenu.waitUntilHittable(), "Back to work stays signed in on home")
  }

  func testSignOutShowsSecondaryWindowWarningAndReviewsChat() {
    let app = XCUIApplication.fixture(values: ["SIGN_OUT_WORK": "secondary"], home: true)
    app.profileMenu.tapWhenReady(timeout: 15)
    app.profileMenuItem("Sign out").tapWhenReady()
    let warning = app.staticTexts["signOutSecondaryWarning"]
    XCTAssertTrue(warning.waitForExistence(timeout: 5), app.debugDescription)
    XCTAssertTrue(warning.label.contains("Kitchen companion"), warning.label)
    XCTAssertFalse(app.staticTexts["signOutPrimaryWarning"].exists)
    XCTAssertFalse(app.staticTexts["signOutBrainDumpWarning"].exists)
    XCTAssertEqual(app.buttons["cancelSignOut"].label, "Back to work")
    let review = app.buttons["signOutReviewSecondary.kitchen"]
    XCTAssertEqual(review.label, "Review Kitchen companion")
    review.tapWhenReady()
    if UIDevice.current.userInterfaceIdiom == .pad {
      XCTAssertTrue(app.navigationBars["Kitchen companion"].waitForExistence(timeout: 10), app.debugDescription)
    } else {
      XCTAssertTrue(app.chatHeader("Kitchen companion").waitForExistence(timeout: 10), app.debugDescription)
    }
  }

  func testSignOutShowsBrainDumpWarningAndCanSignOut() {
    let app = XCUIApplication.fixture(values: ["SIGN_OUT_WORK": "brain_dump"], home: true)
    app.profileMenu.tapWhenReady(timeout: 15)
    app.profileMenuItem("Sign out").tapWhenReady()
    XCTAssertTrue(app.staticTexts["signOutBrainDumpWarning"].waitForExistence(timeout: 5), app.debugDescription)
    XCTAssertFalse(app.staticTexts["signOutPrimaryWarning"].exists)
    XCTAssertFalse(app.staticTexts["signOutSecondaryWarning"].exists)
    XCTAssertEqual(app.buttons["cancelSignOut"].label, "Back to work")
    app.buttons["confirmSignOut"].tapWhenReady()
    XCTAssertTrue(app.buttons["householdSignIn"].waitForExistence(timeout: 10), app.debugDescription)
  }
}
