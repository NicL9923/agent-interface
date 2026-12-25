import XCTest

@MainActor final class AppUpdateFlowTests: XCTestCase {
  func testBannerOffersTheUpdateOnHomeAndInPreferences() {
    let app = XCUIApplication.fixture(["APP_UPDATE"])
    XCTAssertTrue(app.textViews["messageComposer"].waitForExistence(timeout: 15))
    XCTAssertTrue(app.staticTexts["A new version of WildBots is available"].waitForExistence(timeout: 5))
    XCTAssertTrue(app.buttons["appUpdateButton"].waitUntilHittable())
    // Home keeps the banner too.
    if !app.profileMenu.exists { app.navigationBars.buttons.firstMatch.tap() }
    XCTAssertTrue(app.profileMenu.waitForExistence(timeout: 5))
    XCTAssertTrue(app.buttons["appUpdateButton"].waitUntilHittable())
    attach("Update banner on home", of: app)
    app.openSettingsFromProfileMenu()
    let update = app.buttons["preferencesUpdateButton"]
    for _ in 0..<8 where !update.canTap { app.swipeUp() }
    XCTAssertTrue(update.canTap)
    XCTAssertTrue(app.staticTexts["Update available"].exists)
  }
}
