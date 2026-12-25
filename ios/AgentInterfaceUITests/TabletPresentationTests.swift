import UIKit
import XCTest

@MainActor final class TabletPresentationTests: XCTestCase {
  private func fixture() -> XCUIApplication {
    let app = XCUIApplication()
    app.launchEnvironment["AGENT_INTERFACE_UI_FIXTURE"] = "1"
    app.launchEnvironment["AGENT_INTERFACE_UI_SCOPE"] = UUID().uuidString.lowercased()
    app.launch()
    return app
  }
  private func screenshot(_ app: XCUIApplication, _ name: String) {
    let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
    attachment.name = name
    attachment.lifetime = .keepAlways
    add(attachment)
  }
  func testIPadSplitNavigationSettingsAndAvatarStates() throws {
    guard UIDevice.current.userInterfaceIdiom == .pad else {
      throw XCTSkip("Tablet visual acceptance requires an iPad simulator.")
    }
    let app = fixture()
    XCTAssertTrue(app.textViews["messageComposer"].waitForExistence(timeout: 10))
    XCUIDevice.shared.orientation = .landscapeLeft
    if !app.buttons["bot.kitchen"].exists, app.buttons["Show Sidebar"].exists {
      app.buttons["Show Sidebar"].tap()
    }
    XCTAssertTrue(app.buttons["bot.kitchen"].waitForExistence(timeout: 10))
    XCTAssertTrue(app.textViews["messageComposer"].exists)
    screenshot(app, "Fixture iPad landscape split view")
    app.buttons["bot.kitchen"].tap()
    XCTAssertTrue(app.chatHeader("Kitchen companion").waitForExistence(timeout: 5))
    // Settings opens on its list of sections on iPad too; the name is in Profile.
    app.openAssistantSettings("Kitchen companion")
    app.selectSettingsTab("Profile")
    XCTAssertTrue(app.textFields["Name"].waitForExistence(timeout: 5))
    screenshot(app, "Fixture iPad native assistant settings")
    app.buttons["Close"].tap()
    if !app.profileMenu.exists, app.buttons["Show Sidebar"].exists {
      app.buttons["Show Sidebar"].tap()
    }
    app.openSettingsFromProfileMenu()
    XCTAssertTrue(app.navigationBars["Settings"].waitForExistence(timeout: 5))
    screenshot(app, "Fixture iPad personal preferences")
    let specimen = app.buttons["Avatar specimen"]
    for _ in 0..<8 {
      if specimen.exists { break }
      app.swipeUp()
    }
    XCTAssertTrue(specimen.exists)
    specimen.tap()
    XCTAssertTrue(app.switches["Reduced motion"].waitForExistence(timeout: 5))
    screenshot(app, "Fixture iPad nine avatar states")
    app.switches["Reduced motion"].tap()
    screenshot(app, "Fixture iPad reduced motion avatar states")
    XCUIDevice.shared.orientation = .portrait
    screenshot(app, "Fixture iPad portrait avatar states")
    XCTAssertFalse(
      app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "unreadable response"))
        .firstMatch.exists)
  }

  func testSecondaryIPadWindowRendersReplyCardsInsteadOfRawFenceSource() throws {
    guard UIDevice.current.userInterfaceIdiom == .pad else {
      throw XCTSkip("Secondary multi-window card check requires an iPad simulator.")
    }
    let app = XCUIApplication()
    app.launchEnvironment["AGENT_INTERFACE_UI_FIXTURE"] = "1"
    app.launchEnvironment["AGENT_INTERFACE_UI_RESET"] = "1"
    app.launchEnvironment["AGENT_INTERFACE_UI_CHAT_CARDS"] = "1"
    app.launchEnvironment["AGENT_INTERFACE_UI_SCOPE"] = UUID().uuidString.lowercased()
    app.launch()

    XCTAssertTrue(app.textViews["messageComposer"].waitForExistence(timeout: 10))
    XCUIDevice.shared.orientation = .landscapeLeft
    if !app.buttons["bot.kitchen"].exists, app.buttons["Show Sidebar"].exists {
      app.buttons["Show Sidebar"].tap()
    }
    let kitchen = app.buttons["bot.kitchen"]
    XCTAssertTrue(kitchen.waitForExistence(timeout: 10))
    kitchen.press(forDuration: 0.8)
    let openWindow = app.buttons["Open in new window"]
    XCTAssertTrue(openWindow.waitForExistence(timeout: 5))
    openWindow.tap()

    XCTAssertTrue(app.staticTexts["Hay delivery on Saturday"].waitForExistence(timeout: 10))
    XCTAssertTrue(app.staticTexts["Open this chat in the main window to answer"].waitForExistence(timeout: 10))
    XCTAssertFalse(
      app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "agent-ui")).firstMatch.exists,
      "Secondary window must render reply cards instead of raw agent-ui JSON fences"
    )
  }
}
