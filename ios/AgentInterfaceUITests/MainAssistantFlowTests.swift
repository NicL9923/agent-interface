import XCTest

/// The main assistant on home, in its card and in a chat. Debug fixtures stand in for the server;
/// they establish native behavior, not real check-in runs or hand-offs.
@MainActor final class MainAssistantFlowTests: XCTestCase {
  override func setUp() { continueAfterFailure = false }
  private func launch(_ main: String, theme: String = "light") -> XCUIApplication {
    let app = XCUIApplication()
    app.launchEnvironment["AGENT_INTERFACE_UI_FIXTURE"] = "1"
    app.launchEnvironment["AGENT_INTERFACE_UI_RESET"] = "1"
    app.launchEnvironment["AGENT_INTERFACE_UI_SCOPE"] = UUID().uuidString.lowercased()
    app.launchEnvironment["AGENT_INTERFACE_UI_HOME"] = "1"
    app.launchEnvironment["AGENT_INTERFACE_UI_MAIN"] = main
    app.launchEnvironment["AGENT_INTERFACE_UI_THEME"] = theme
    app.launch()
    return app
  }
  private func capture(_ name: String) throws {
    let screenshot = XCUIScreen.main.screenshot()
    let attachment = XCTAttachment(screenshot: screenshot); attachment.name = name; attachment.lifetime = .keepAlways; add(attachment)
    if let directory = ProcessInfo.processInfo.environment["AGENT_INTERFACE_SCREENSHOT_DIR"] {
      try FileManager.default.createDirectory(atPath: directory, withIntermediateDirectories: true)
      try screenshot.pngRepresentation.write(to: URL(fileURLWithPath: directory).appendingPathComponent(name + ".png"))
    }
  }

  func testCreatingFromSetupReturnsToTheNewPersonalAssistant() {
    let app = launch("suggest")
    app.buttons["chooseMain"].tapWhenReady()
    app.buttons["createPersonal"].tapWhenReady()
    app.textFields["Name"].typeWhenFocused("Sage\n")
    app.buttons["creationNext"].tapWhenReady()
    app.buttons["creationCreate"].tapWhenReady()
    let created = app.buttons["makeMain.created-1"]
    XCTAssertTrue(created.waitForExistence(timeout: 10) && created.isSelected, app.debugDescription)
    created.tapWhenReady()
    let createdMain = app.buttons["bot.created-1"]
    XCTAssertTrue(createdMain.waitForExistence(timeout: 10))
    XCTAssertTrue(createdMain.label.contains("main assistant"), createdMain.label)
    XCTAssertTrue(app.buttons["bot.ranch"].exists)
  }

  func testChoosingAMainAssistantFromTheHomeSuggestion() throws {
    for theme in ["light", "dark"] {
      let app = launch("suggest", theme: theme)
      XCTAssertTrue(app.descendants(matching: .any)["mainSuggestion"].waitForExistence(timeout: 15), app.debugDescription)
      try capture("ios-home-suggestion-\(theme)")
      app.buttons["chooseMain"].tapWhenReady()
      // Only the member's own personal assistant can be chosen; shared ones say why and offer Make it personal.
      XCTAssertTrue(app.buttons["makeMain.personal"].waitForExistence(timeout: 10), app.debugDescription)
      XCTAssertFalse(app.buttons["makeMain.ranch"].exists)
      XCTAssertFalse(app.buttons["makePersonal.ranch"].exists)
      app.buttons["Make a shared assistant personal"].tapWhenReady()
      XCTAssertTrue(app.buttons["makePersonal.ranch"].waitForExistence(timeout: 5))
      try capture("ios-main-picker-\(theme)")
      app.buttons["makeMain.personal"].tap()
      let personalMain = app.buttons["bot.personal"]
      XCTAssertTrue(personalMain.waitForExistence(timeout: 10), app.debugDescription)
      XCTAssertTrue(personalMain.label.contains("main assistant"), personalMain.label)
      XCTAssertFalse(app.descendants(matching: .any)["mainSuggestion"].exists)
      // It appears once in the pinned grid, never duplicated as a separate featured row or regular row.
      XCTAssertEqual(app.buttons.matching(identifier: "bot.personal").count, 1)
      XCTAssertFalse(app.buttons["mainBot.personal"].exists)
      app.terminate()
    }
  }

  func testChangingTheMainAssistantSaysWhatTurnsOffAndCancelChangesNothing() throws {
    for theme in ["light", "dark"] {
      let app = launch("switch", theme: theme)
      app.buttons["bot.helper"].tapWhenReady()
      app.openBotProfile("Errand helper")
      let choose = app.buttons["profileMain"]
      choose.tapWhenReady()
      let turnsOff = app.descendants(matching: .any).matching(identifier: "mainChangeTurnsOff").firstMatch
      XCTAssertTrue(turnsOff.waitForExistence(timeout: 10), app.debugDescription)
      XCTAssertTrue(turnsOff.label.contains("Check-ins from My assistant"), turnsOff.label)
      XCTAssertTrue(turnsOff.label.contains("morning brief"), turnsOff.label)
      XCTAssertTrue(app.switches["keepCheckIns"].exists)
      XCTAssertTrue(app.buttons["confirmMainChange"].canTap, "Switch is on screen without scrolling")
      try capture("ios-main-change-\(theme)")
      app.buttons["cancelMainChange"].tapWhenReady()
      XCTAssertTrue(turnsOff.waitForNonExistence(timeout: 5), app.debugDescription)
      // Nothing was saved, so this assistant can still be chosen.
      choose.tapWhenReady()
      app.buttons["confirmMainChange"].tapWhenReady()
      XCTAssertTrue(turnsOff.waitForNonExistence(timeout: 10), app.debugDescription)
      app.buttons["closeBotProfile"].tapWhenReady()
      app.navigationBars.buttons.element(boundBy: 0).tapWhenReady()
      let main = app.buttons["bot.helper"]
      XCTAssertTrue(main.wait(until: "label CONTAINS %@", "main assistant"), app.debugDescription)
      app.terminate()
    }
  }

  func testTheMainAssistantLeadsHomeChecksInAndHandsOff() throws {
    for theme in ["light", "dark"] {
      let app = launch("1", theme: theme)
      let main = app.buttons["bot.personal"]
      XCTAssertTrue(main.waitForExistence(timeout: 15), app.debugDescription)
      XCTAssertTrue(main.label.contains("main assistant"), main.label)
      XCTAssertEqual(app.buttons.matching(identifier: "bot.personal").count, 1)
      XCTAssertFalse(app.buttons["mainBot.personal"].exists)
      try capture("ios-home-main-\(theme)")
      main.tap()
      // A check-in that found something is a message in the chat.
      XCTAssertTrue(app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "dentist moved to 4 PM")).firstMatch.waitForExistence(timeout: 15), app.debugDescription)
      // A single handoff is readable directly in chat.
      let open = app.buttons["openExchangeChat.ranch"]
      XCTAssertTrue(open.waitForExistence(timeout: 10), app.debugDescription)
      open.revealAboveComposer()
      XCTAssertTrue(app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", "My assistant to Ranch hand")).firstMatch.exists, "The route names both assistants")
      XCTAssertTrue(app.staticTexts["Can you fix the north gate on Tuesday morning?"].exists)
      XCTAssertEqual(open.label, "Open Ranch hand's chat")
      try capture("ios-chat-checkin-handoff-\(theme)")
      app.openBotProfile("My assistant")
      // Main assistant hides Pin/Unpin and Move to section; clearing main uses MainAssistantSection.
      XCTAssertFalse(app.buttons["profilePin"].exists)
      XCTAssertFalse(app.descendants(matching: .any)["homeSection"].exists)
      let checkIns = app.switches["checkIns"]
      XCTAssertTrue(checkIns.waitForExistence(timeout: 10), app.debugDescription)
      XCTAssertEqual(checkIns.value as? String, "1")
      XCTAssertTrue(app.buttons["checkInFrequency"].exists || app.descendants(matching: .any)["checkInFrequency"].exists)
      // Check-ins may only read until the member says otherwise.
      let unattended = app.switches["checkInsUnattended"]
      XCTAssertTrue(unattended.waitForExistence(timeout: 5), app.debugDescription)
      XCTAssertEqual(unattended.value as? String, "0")
      try capture("ios-details-checkins-\(theme)")
      if theme == "light" {
        // A tap on an iOS 27 list switch row lands on its label, so drag the thumb.
        let control = checkIns.switches.firstMatch
        XCTAssertTrue(control.waitForExistence(timeout: 5) && control.waitUntilHittable(), checkIns.debugDescription)
        control.coordinate(withNormalizedOffset: CGVector(dx: 0.8, dy: 0.5)).press(forDuration: 0.1, thenDragTo: control.coordinate(withNormalizedOffset: CGVector(dx: 0.2, dy: 0.5)))
        if !checkIns.wait(until: "value == %@", "0") { try capture("ios-details-checkins-off-failed"); XCTFail("Check-ins turn off: \(app.debugDescription)") }
        XCTAssertFalse(app.descendants(matching: .any)["checkInFrequency"].exists)
        app.buttons["closeBotProfile"].tapWhenReady()
        open.tapWhenReady()
        // The handoff opens the other assistant's chat.
        XCTAssertTrue(app.staticTexts["Ranch hand"].waitForExistence(timeout: 10), app.debugDescription)
      }
      app.terminate()
    }
  }
}
