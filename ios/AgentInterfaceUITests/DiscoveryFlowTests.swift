import XCTest
@MainActor final class DiscoveryFlowTests: XCTestCase {
  func testHouseholdAutomationsAndLargeTextTabSelection() {
    let app = XCUIApplication()
    app.launchEnvironment["AGENT_INTERFACE_UI_FIXTURE"] = "1"
    app.launchEnvironment["AGENT_INTERFACE_UI_RESET"] = "1"
    app.launchEnvironment["AGENT_INTERFACE_UI_HOME"] = "1"
    app.launchEnvironment["AGENT_INTERFACE_UI_SCOPE"] = UUID().uuidString
    app.launchArguments += ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"]
    app.launch()
    let link = app.buttons["openAutomations"]
    XCTAssertTrue(link.waitForExistence(timeout: 15))
    if !link.canTap { app.swipeUp() }
    link.tapWhenReady()
    XCTAssertTrue(app.buttons["refreshAutomations"].waitForExistence(timeout: 10))
    let automations = app.buttons["discoveryTab.automations"].firstMatch, saved = app.buttons["discoveryTab.saved"]
    XCTAssertTrue(automations.isSelected)
    XCTAssertGreaterThanOrEqual(automations.frame.minY, saved.frame.maxY)
    saved.tapWhenReady()
    XCTAssertTrue(saved.isSelected)
    XCTAssertTrue(app.buttons["savedItem-saved-1"].waitForExistence(timeout: 5))
  }

  func testSharedWebpageIsReviewedAndImportedWithoutSending() {
    let app=XCUIApplication();app.launchEnvironment["AGENT_INTERFACE_UI_FIXTURE"]="1";app.launchEnvironment["AGENT_INTERFACE_UI_RESET"]="1";app.launchEnvironment["AGENT_INTERFACE_UI_SHARE"]="1";app.launchEnvironment["AGENT_INTERFACE_UI_SCOPE"]=UUID().uuidString;app.launch()
    XCTAssertTrue(app.navigationBars["Review shared content"].waitForExistence(timeout:10),app.debugDescription)
    XCTAssertTrue(app.buttons["Add to draft"].exists)
    let attachment=XCTAttachment(screenshot:app.screenshot());attachment.name="Native shared draft review";attachment.lifetime = .keepAlways;add(attachment)
    app.buttons["Add to draft"].tap()
    let composer=app.textViews["messageComposer"];XCTAssertTrue(composer.waitForExistence(timeout:5),app.debugDescription)
    XCTAssertTrue((composer.value as? String)?.contains("https://example.invalid/shared-page") == true,app.debugDescription)
  }
  /// As the web's history view: a saved reply opens highlighted and in view, a person's text is
  /// not Markdown, and an assistant's exchange shows as its card.
  func testSavedReplyOpensHighlightedAndScrolledIntoView() {
    let app=XCUIApplication();app.launchEnvironment["AGENT_INTERFACE_UI_FIXTURE"]="1";app.launchEnvironment["AGENT_INTERFACE_UI_RESET"]="1";app.launchEnvironment["AGENT_INTERFACE_UI_SCOPE"]=UUID().uuidString;app.launch()
    if !app.buttons["openDiscovery"].waitForExistence(timeout:3) { app.navigationBars.buttons.firstMatch.tap() }
    app.buttons["openDiscovery"].tapWhenReady()
    XCTAssertTrue(app.buttons["discoveryTab.saved"].waitForExistence(timeout:5));app.buttons["discoveryTab.saved"].tap()
    XCTAssertTrue(app.buttons["savedItem-saved-2"].waitForExistence(timeout:5));app.buttons["savedItem-saved-2"].tap()
    let saved=app.staticTexts["Fixture saved reply: brisket on Sunday."]
    expectation(for:NSPredicate(format:"hittable == true"),evaluatedWith:saved);waitForExpectations(timeout:10)
    XCTAssertTrue(app.descendants(matching:.any)["savedReplyMarker-history-saved"].exists,app.debugDescription)
    XCTAssertEqual(app.descendants(matching:.any).matching(NSPredicate(format:"identifier BEGINSWITH %@","savedReplyMarker-")).count,1)
    for _ in 0..<20 where !app.staticTexts["Fixture: five easy dinners."].canTap { app.swipeDown() }
    XCTAssertTrue(app.staticTexts["Use **only** pantry staples"].exists,app.debugDescription)
    XCTAssertTrue(app.otherElements["Kitchen companion to Ranch hand"].exists,app.debugDescription)
    let attachment=XCTAttachment(screenshot:app.screenshot());attachment.name="Native saved reply history";attachment.lifetime = .keepAlways;add(attachment)
  }
  func testSearchSavedItemsAutomationAndEditableStarter() {
    let app=XCUIApplication();app.launchEnvironment["AGENT_INTERFACE_UI_FIXTURE"]="1";app.launchEnvironment["AGENT_INTERFACE_UI_RESET"]="1";app.launchEnvironment["AGENT_INTERFACE_UI_SCOPE"]=UUID().uuidString;app.launch()
    if !app.buttons["openDiscovery"].waitForExistence(timeout:3) { app.navigationBars.buttons.firstMatch.tap() }
    app.buttons["openDiscovery"].tapWhenReady()
    XCTAssertTrue(app.textFields["Search conversations"].waitForExistence(timeout:5),app.debugDescription)
    app.textFields["Search conversations"].typeWhenFocused("dinners")
    app.buttons["nativeSearchSubmit"].tapWhenReady()
    XCTAssertTrue(app.buttons["nativeSearchResult-history-1"].waitForExistence(timeout:5));app.buttons["nativeSearchResult-history-1"].tap()
    // The hit opens at its matching reply, below the fold; saving the conversation is at the top.
    let match=app.staticTexts["Fixture saved reply: brisket on Sunday."]
    expectation(for:NSPredicate(format:"hittable == true"),evaluatedWith:match);waitForExpectations(timeout:10)
    // The history toolbar floats over the list's top, and a button scrolled under it still reports hittable,
    // so a tap there lands on Back to results. Scroll until the button clears the toolbar's last line.
    let save=app.buttons["Save conversation"],toolbarEnd=app.staticTexts.matching(NSPredicate(format:"label ENDSWITH %@","· Read-only history")).firstMatch
    for _ in 0..<20 where !(save.canTap && toolbarEnd.exists && save.frame.minY >= toolbarEnd.frame.maxY) { app.swipeDown() }
    XCTAssertTrue(app.staticTexts["Fixture: five easy dinners."].exists,app.debugDescription);save.tap()
    XCTAssertTrue(app.staticTexts["Saved. Find it in Saved items."].waitForExistence(timeout:5));app.buttons["Back to results"].tap()
    app.buttons["discoveryTab.saved"].tap();XCTAssertTrue(app.buttons["savedItem-saved-1"].waitForExistence(timeout:5))
    XCTAssertTrue(app.buttons["savedItem-saved-1"].label.contains(" · Conversation · Saved "),app.buttons["savedItem-saved-1"].label);XCTAssertTrue(app.buttons["Remove Saved conversation"].exists)
    app.buttons["discoveryTab.automations"].tap();XCTAssertTrue(app.staticTexts["Morning report"].waitForExistence(timeout:5));XCTAssertTrue(app.buttons["Pause"].exists)
    XCTAssertTrue(app.buttons["refreshAutomations"].exists);XCTAssertTrue(app.staticTexts["Upcoming work, recent failures, recipients and 30-day usage."].exists)
    app.buttons["usageTimeframe"].tapWhenReady()
    app.buttons["Last 7 days"].tapWhenReady()
    let week = app.staticTexts["Upcoming work, recent failures, recipients and 7-day usage."]
    XCTAssertTrue(week.waitForExistence(timeout: 5))
    app.buttons["refreshAutomations"].tapWhenReady()
    XCTAssertTrue(week.waitForExistence(timeout: 5))
    let attachment=XCTAttachment(screenshot:app.screenshot());attachment.name="Native automation oversight";attachment.lifetime = .keepAlways;add(attachment)
  }
}
