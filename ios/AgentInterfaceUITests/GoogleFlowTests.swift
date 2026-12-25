import XCTest

/// Connect Google in Integrations. Debug fixtures stand in for the server and the sign-in window,
/// so this establishes native behavior and nothing about Google.
@MainActor final class GoogleFlowTests: XCTestCase {
  override func setUp() { continueAfterFailure = false }

  func testConnectingAndDisconnectingGmailAndReadingTheSetupSteps() throws {
    let app = XCUIApplication.fixture(home: true)
    app.openSettingsFromProfileMenu()
    app.revealInSettings("integrations").tapWhenReady()

    let connect = app.buttons["google.connect.gmail"]
    XCTAssertTrue(connect.waitForExistence(timeout: 10), app.debugDescription)
    try capture("ios-google")
    connect.tapWhenReady()
    let status = app.staticTexts["google.status.gmail"]
    XCTAssertTrue(status.wait(until: "label == %@", "Connected as test@localhost.invalid"), app.debugDescription)
    XCTAssertEqual(app.staticTexts["google.status.calendar"].label, "Not connected")
    try capture("ios-google-connected")
    app.buttons["google.disconnect.gmail"].tapWhenReady()
    XCTAssertTrue(status.wait(until: "label == %@", "Not connected"), app.debugDescription)

    app.buttons["google.setup"].tapWhenReady()
    XCTAssertTrue(app.staticTexts["google.copyText"].waitForExistence(timeout: 10), app.debugDescription)
    try capture("ios-google-setup")
  }

  func testPendingIntegrationSignInOffersCopyCodeButton() throws {
    let app = XCUIApplication.fixture(home: true)
    app.openSettingsFromProfileMenu()
    app.revealInSettings("integrations").tapWhenReady()
    XCTAssertTrue(app.buttons["google.setup"].waitForExistence(timeout: 10), app.debugDescription)
    // The list sits under the Google section, below the first screen, and a row off screen does not exist yet.
    let summary = app.staticTexts["0 connected"]
    for _ in 0..<8 where !summary.exists { app.swipeUp() }
    XCTAssertTrue(summary.waitForExistence(timeout: 5), app.debugDescription)

    for id in ["integration.connect.workspace", "integration.disconnect.workspace"] {
      let button = app.buttons[id]
      for _ in 0..<8 {
        if button.canTap { break }
        app.swipeUp()
      }
      XCTAssertTrue(button.waitForExistence(timeout: 5), "Missing \(id)")
      assertTouchTarget(button, id)
    }

    let reconnect = app.buttons["integration.connect.github"]
    for _ in 0..<8 {
      if reconnect.canTap { break }
      app.swipeUp()
    }
    assertTouchTarget(reconnect, "integration.connect.github")
    reconnect.tapWhenReady()

    let copyCode = app.buttons["integration.copyCode"]
    for _ in 0..<8 {
      if copyCode.canTap { break }
      app.swipeDown()
    }
    XCTAssertTrue(copyCode.waitForExistence(timeout: 10), app.debugDescription)
    XCTAssertEqual(copyCode.label, "Copy code")
    copyCode.tapWhenReady()
    XCTAssertTrue(copyCode.wait(until: "label == %@", "Copied"), app.debugDescription)

    // The code opens above the row and can push it off screen, where the list drops it, so scroll back first.
    for _ in 0..<8 where !reconnect.exists { app.swipeUp() }
    XCTAssertTrue(reconnect.waitForExistence(timeout: 5), app.debugDescription)
    XCTAssertFalse(reconnect.isEnabled, "GitHub cannot be connected again while its sign-in waits")
  }
}
