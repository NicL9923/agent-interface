import XCTest

/// Connect Google in Integrations. Debug fixtures stand in for the server and the sign-in window,
/// so this establishes native behavior and nothing about Google.
@MainActor final class GoogleFlowTests: XCTestCase {
  override func setUp() { continueAfterFailure = false }

  private func capture(_ name: String) throws {
    let screenshot = XCUIScreen.main.screenshot()
    let attachment = XCTAttachment(screenshot: screenshot); attachment.name = name; attachment.lifetime = .keepAlways; add(attachment)
    if let directory = ProcessInfo.processInfo.environment["AGENT_INTERFACE_SCREENSHOT_DIR"] {
      try FileManager.default.createDirectory(atPath: directory, withIntermediateDirectories: true)
      try screenshot.pngRepresentation.write(to: URL(fileURLWithPath: directory).appendingPathComponent(name + ".png"))
    }
  }

  func testConnectingAndDisconnectingGmailAndReadingTheSetupSteps() throws {
    let app = XCUIApplication()
    app.launchEnvironment["AGENT_INTERFACE_UI_FIXTURE"] = "1"
    app.launchEnvironment["AGENT_INTERFACE_UI_RESET"] = "1"
    app.launchEnvironment["AGENT_INTERFACE_UI_SCOPE"] = UUID().uuidString.lowercased()
    app.launchEnvironment["AGENT_INTERFACE_UI_HOME"] = "1"
    app.launch()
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
    let app = XCUIApplication()
    app.launchEnvironment["AGENT_INTERFACE_UI_FIXTURE"] = "1"
    app.launchEnvironment["AGENT_INTERFACE_UI_RESET"] = "1"
    app.launchEnvironment["AGENT_INTERFACE_UI_SCOPE"] = UUID().uuidString.lowercased()
    app.launchEnvironment["AGENT_INTERFACE_UI_HOME"] = "1"
    app.launch()
    app.openSettingsFromProfileMenu()
    app.revealInSettings("integrations").tapWhenReady()
    XCTAssertTrue(app.staticTexts["0 connected"].waitForExistence(timeout: 10), app.debugDescription)

    for id in ["integration.connect.workspace", "integration.disconnect.workspace"] {
      let button = app.buttons[id]
      for _ in 0..<8 {
        if button.canTap { break }
        app.swipeUp()
      }
      XCTAssertTrue(button.waitForExistence(timeout: 5), "Missing \(id)")
      XCTAssertGreaterThanOrEqual(button.frame.height, 44, "\(id) height \(button.frame.height) is under 44 pt")
      XCTAssertGreaterThanOrEqual(button.frame.width, 44, "\(id) width \(button.frame.width) is under 44 pt")
    }

    let reconnect = app.buttons["integration.connect.github"]
    for _ in 0..<8 {
      if reconnect.canTap { break }
      app.swipeUp()
    }
    XCTAssertGreaterThanOrEqual(reconnect.frame.height, 44, "integration.connect.github height \(reconnect.frame.height) is under 44 pt")
    XCTAssertGreaterThanOrEqual(reconnect.frame.width, 44, "integration.connect.github width \(reconnect.frame.width) is under 44 pt")
    reconnect.tapWhenReady()
    XCTAssertTrue(reconnect.wait(until: "isEnabled == false", timeout: 10), app.debugDescription)

    let copyCode = app.buttons["integration.copyCode"]
    for _ in 0..<8 {
      if copyCode.canTap { break }
      app.swipeDown()
    }
    XCTAssertTrue(copyCode.waitForExistence(timeout: 10), app.debugDescription)
    XCTAssertEqual(copyCode.label, "Copy code")
    copyCode.tapWhenReady()
    XCTAssertTrue(copyCode.wait(until: "label == %@", "Copied"), app.debugDescription)
  }
}
