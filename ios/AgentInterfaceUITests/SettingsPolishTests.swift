import XCTest

/// Settings' home sections and follow lists, the two-step New assistant flow, and Settings saves,
/// against the Debug-only transport. Set AGENT_INTERFACE_SCREENSHOT_DIR to keep PNGs.
@MainActor final class SettingsPolishTests: XCTestCase {
  override func setUp() async throws { continueAfterFailure = false }
  private func launch(_ switches: [String] = [], presentation: String? = nil, values: [String: String] = [:]) -> XCUIApplication {
    let app = XCUIApplication()
    if let presentation { app.launchEnvironment["AGENT_INTERFACE_UI_PRESENTATION"] = presentation }
    for (name, value) in values { app.launchEnvironment["AGENT_INTERFACE_UI_" + name] = value }
    app.launchEnvironment["AGENT_INTERFACE_UI_FIXTURE"] = "1"
    app.launchEnvironment["AGENT_INTERFACE_UI_RESET"] = "1"
    app.launchEnvironment["AGENT_INTERFACE_UI_HOME"] = "1"
    app.launchEnvironment["AGENT_INTERFACE_UI_SCOPE"] = UUID().uuidString.lowercased()
    for name in switches { app.launchEnvironment["AGENT_INTERFACE_UI_" + name] = "1" }
    app.launch()
    XCTAssertTrue(app.buttons["openSettings"].waitForExistence(timeout: 15))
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
  /// Scrolls the list until all of `element` is clear of the navigation bar and of Profile's sticky
  /// avatar preview and Save bars, with short drags in the list's leading gutter as NativeFlowTests does.
  /// A row partly under a bar still reads as hittable, but a tap on it lands on the bar. A swipe from the
  /// middle of Profile can start on an eye slider, which takes the drag: the setting changes and the list
  /// stays put, so every later swipe lands there too. Save turning on is how a changed setting shows, so
  /// a caller with an edit already waiting passes `unsaved` and gets no such check.
  private func reveal(_ app: XCUIApplication, _ element: XCUIElement, up: Bool = true, unsaved: Bool = false) {
    let save = app.buttons["saveChanges"]
    let preview = app.descendants(matching: .any)["avatarPreviewBar"].firstMatch
    let saveBar = app.descendants(matching: .any)["saveBar"].firstMatch
    // An edit made while Save is already on changes nothing this test can see, so the caller says which
    // state it starts in, and a wrong claim fails either way.
    if unsaved {
      XCTAssertTrue(save.wait(until: "enabled == true"), "Revealing \(element) as unsaved needs an edit waiting")
    } else {
      XCTAssertFalse(save.exists && save.isEnabled, "Revealing \(element) must start with nothing unsaved")
    }
    func band() -> (top: CGFloat, bottom: CGFloat) {
      let bars = app.navigationBars.allElementsBoundByIndex + [preview]
      let top = bars.filter(\.hasFrame).map(\.frame.maxY).max() ?? 0
      return (top, saveBar.hasFrame ? saveBar.frame.minY : app.frame.maxY)
    }
    for _ in 0..<25 {
      let (top, bottom) = band()
      if element.canTap && element.frame.minY >= top && element.frame.maxY <= bottom { break }
      let upward = element.hasFrame ? element.frame.maxY > bottom : up
      let surface = app.collectionViews.firstMatch
      let start = surface.coordinate(withNormalizedOffset: CGVector(dx: 0, dy: upward ? 0.7 : 0.3)).withOffset(CGVector(dx: 4, dy: 0))
      let distance = surface.frame.height * 0.35 * (upward ? -1 : 1)
      start.press(forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: 0, dy: distance)), withVelocity: .slow, thenHoldForDuration: 0.2)
      guard unsaved || !(save.exists && save.isEnabled) else { XCTFail("Scrolling to \(element) changed a setting"); return }
    }
    let (top, bottom) = band()
    XCTAssertTrue(element.canTap && element.frame.minY >= top && element.frame.maxY <= bottom, "\(element) never showed clear of the bars")
  }
  /// The shape picker shows one group's tiles at a time, as on the web, so a tile outside the open
  /// group does not exist until its tab is chosen.
  private func openShapeGroup(_ app: XCUIApplication, _ label: String) {
    let tab = app.segmentedControls["avatarShapeGroup"].buttons[label]
    reveal(app, tab)
    tab.tap()
    XCTAssertTrue(tab.wait(until: "selected == true"), "The \(label) shape group opens")
  }
  private func waitFor(_ format: String, _ element: XCUIElement, timeout: TimeInterval = 5) {
    expectation(for: NSPredicate(format: format), evaluatedWith: element)
    waitForExpectations(timeout: timeout)
  }
  private func section(_ app: XCUIApplication, _ name: String) -> XCUIElement {
    app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@ AND label BEGINSWITH %@", "homeSection.", name)).firstMatch
  }
  private func openSettings(_ app: XCUIApplication) {
    app.openSettingsFromProfileMenu()
    XCTAssertTrue(app.navigationBars["Settings"].waitForExistence(timeout: 5))
  }
  private func back(_ app: XCUIApplication) {
    app.navigationBars.buttons.firstMatch.tap()
    XCTAssertTrue(app.navigationBars["Settings"].waitForExistence(timeout: 5))
  }

  func testHostEnvironmentRequiresItsOwnSharingDecision() {
    let app = launch()
    openSettings(app)
    app.revealInSettings("modelAccounts").tapWhenReady()
    app.buttons["connectProvider.codex"].tapWhenReady()
    app.buttons["providerMethod.stored_key"].tapWhenReady()
    app.buttons["Household"].tapWhenReady()
    let audience = app.staticTexts["providerAudience"]
    XCTAssertTrue(audience.wait(until: "label CONTAINS %@", "Owned by the household"))
    app.buttons["providerMethod.host_env"].tapWhenReady()
    XCTAssertTrue(audience.wait(until: "label CONTAINS %@", "Owned by you"))
    XCTAssertTrue(app.buttons["Personal"].isSelected)
  }

  func testRetryFirstMacReadRestoresDeviceManagement() {
    let app = launch(["MAC_RETRY"])
    openSettings(app)
    app.buttons["retryMacs"].tapWhenReady()
    app.descendants(matching: .any)["macs"].tapWhenReady()
    XCTAssertTrue(app.staticTexts["Studio"].waitForExistence(timeout: 5))
    let revoke = app.buttons["revokeMac-mac-one"]
    XCTAssertTrue(revoke.isEnabled)
    XCTAssertGreaterThanOrEqual(revoke.frame.height, 44, "revokeMac-mac-one height \(revoke.frame.height) is under 44 pt")
    XCTAssertGreaterThanOrEqual(revoke.frame.width, 44, "revokeMac-mac-one width \(revoke.frame.width) is under 44 pt")
  }

  func testFailedSignOutStaysInSheetAndAllowsCancel() {
    let app = launch(["FAILED_LOGOUT"])
    app.profileMenu.tapWhenReady()
    app.profileMenuItem("Sign out").tapWhenReady()
    app.buttons["confirmSignOut"].tapWhenReady()
    XCTAssertTrue(app.staticTexts["You’re still signed in. Try again."].waitForExistence(timeout: 5))
    app.buttons["cancelSignOut"].tapWhenReady()
    XCTAssertTrue(app.profileMenu.waitUntilHittable())
  }

  func testFollowAndHomeSectionsUseOneListEach() throws {
    let app = launch()
    openSettings(app)
    let follow = app.buttons["followedAssistants"]
    reveal(app, follow)
    XCTAssertTrue(follow.label.contains("Not following any assistants"), follow.label)
    // The add row is an action, never a dimmed control: Add only appears with a name to add.
    let name = app.textFields["newSectionName"]
    reveal(app, name)
    XCTAssertFalse(app.buttons["addSection"].exists)
    try capture("after-settings-home")
    follow.tap()
    app.buttons["assistantCheck.ranch"].tapWhenReady()
    waitFor("selected == true", app.buttons["assistantCheck.ranch"])
    app.buttons["assistantCheck.kitchen"].tapWhenReady()
    waitFor("selected == true", app.buttons["assistantCheck.kitchen"])
    try capture("after-follow-list")
    back(app)
    waitFor("label CONTAINS 'Following 2 assistants'", follow)
    XCTAssertTrue(follow.label.contains("Following 2 assistants"), follow.label)

    reveal(app, name)
    name.typeWhenFocused("Around the house")
    XCTAssertTrue(app.buttons["addSection"].waitForExistence(timeout: 3))
    try capture("after-section-typed")
    app.buttons["addSection"].tap()
    XCTAssertTrue(section(app, "Around the house").waitForExistence(timeout: 5))
    // Return adds too.
    name.typeWhenFocused("Kids\n")
    XCTAssertTrue(section(app, "Kids").waitForExistence(timeout: 5))
    // The chat style rows make Settings taller, so the reorder row can start below the fold.
    reveal(app, app.buttons["reorderSections"])

    reveal(app, section(app, "Around the house"), up: false)
    section(app, "Around the house").tap()
    XCTAssertTrue(app.textFields["sectionName"].waitForExistence(timeout: 5))
    app.buttons["assistantCheck.ranch"].tap()
    app.buttons["assistantCheck.kitchen"].tap()
    waitFor("selected == true", app.buttons["assistantCheck.kitchen"])
    back(app)
    reveal(app, section(app, "Kids"))
    waitFor("label CONTAINS '2 assistants'", section(app, "Around the house"))

    // Choosing an assistant that is already elsewhere moves it; it is never in two sections.
    section(app, "Kids").tap()
    let ranch = app.buttons["assistantCheck.ranch"]
    XCTAssertTrue(ranch.waitForExistence(timeout: 5))
    XCTAssertTrue(ranch.label.contains("In Around the house"), ranch.label)
    try capture("after-section-detail")
    ranch.tap()
    waitFor("selected == true", ranch)
    back(app)
    reveal(app, section(app, "Kids"))
    waitFor("label CONTAINS '1 assistant'", section(app, "Around the house"))
    waitFor("label CONTAINS '1 assistant'", section(app, "Kids"))
    try capture("after-settings-sections")

    app.buttons["Close"].tap()
    XCTAssertTrue(app.staticTexts["Around the house"].waitForExistence(timeout: 5))
    XCTAssertTrue(app.staticTexts["Kids"].exists)
    try capture("after-home-sections")
  }

  func testCreationIsNameAndPurposeThenRoleAndSavesTheChosenAvatar() throws {
    let app = launch()
    app.tapNewAssistant()
    XCTAssertTrue(app.descendants(matching: .any)["creationStep"].waitForExistence(timeout: 5))
    // Sections that need an existing assistant are not offered while creating.
    XCTAssertFalse(app.collectionViews["settingsSections"].exists)
    XCTAssertFalse(app.descendants(matching: .any)["mcpServer.existing-calendar"].exists)
    XCTAssertFalse(app.buttons["Portrait"].exists)
    XCTAssertFalse(app.buttons["creationNext"].isEnabled)
    let name = app.textFields["Name"]
    name.typeWhenFocused("Barn cat\n")
    XCTAssertTrue(app.descendants(matching: .any)["assistantPurpose"].exists, "Step 1 asks what it is for")
    XCTAssertFalse(app.descendants(matching: .any)["avatarStyle"].exists, "The look waits behind Change look")
    app.buttons["changeLook"].tapWhenReady()
    openShapeGroup(app, "Creatures")
    let fox = app.buttons["avatarTile.shape.fox"]
    reveal(app, fox)
    fox.tap()
    for _ in 0..<3 { app.collectionViews.firstMatch.swipeDown() }
    try capture("after-create-look")
    app.buttons["creationNext"].tapWhenReady()
    XCTAssertTrue(app.buttons["creationCreate"].waitForExistence(timeout: 5))
    XCTAssertTrue(app.buttons["creationBack"].exists)
    XCTAssertTrue(app.staticTexts["Step 2 of 2"].canTap || app.descendants(matching: .any)["creationStep"].canTap, "Step 2 opens at its top")
    try capture("after-create-role")
    app.buttons["creationCreate"].tap()
    let created = app.buttons["bot.created-1"]
    XCTAssertTrue(created.waitForExistence(timeout: 10), app.debugDescription)
    try capture("after-create-home")
    created.tap()
    // An empty chat offers examples. One tap fills the message without sending it.
    let example = app.buttons["exampleRequest.0"]
    XCTAssertTrue(example.wait(until: "enabled == true"), app.debugDescription)
    example.tap()
    XCTAssertTrue(app.textViews["messageComposer"].wait(until: "value == %@", example.label), app.debugDescription)
    XCTAssertTrue(example.exists, "Nothing was sent, so the chat is still empty")
    try capture("after-create-example")
    app.openAssistantSettings("Barn cat")
    app.selectSettingsTab("Profile")
    // Profile opens on the saved shape's group, so the fox shows without choosing Creatures again.
    let savedFox = app.buttons["avatarTile.shape.fox"]
    reveal(app, savedFox)
    XCTAssertTrue(savedFox.wait(until: "selected == true"), "The look chosen while creating is the saved avatar")
  }

  func testAFailedAvatarSaveKeepsTheNewAssistantOpenWithRetry() throws {
    let app = launch(["AVATAR_FAILURE"])
    app.tapNewAssistant()
    let name = app.textFields["Name"]
    XCTAssertTrue(name.waitForExistence(timeout: 5))
    // Return closes the keyboard, which would otherwise hide the picker.
    name.typeWhenFocused("Feed tracker\n")
    app.buttons["changeLook"].tapWhenReady()
    let pebble = app.buttons["avatarTile.shape.pebble"]
    reveal(app, pebble)
    pebble.tap()
    app.buttons["creationNext"].tapWhenReady()
    app.buttons["creationCreate"].tapWhenReady()
    let failure = app.staticTexts["Feed tracker was created, but its avatar wasn't saved yet."]
    XCTAssertTrue(failure.waitForExistence(timeout: 10), app.debugDescription)
    XCTAssertTrue(app.staticTexts["Fixture avatar save failed"].exists, "The server's reason is shown too")
    // The sheet now edits the created assistant on its Profile, its chosen look intact.
    let profile = app.navigationBars["Profile"]
    XCTAssertTrue(profile.waitForExistence(timeout: 5))
    XCTAssertTrue(profile.buttons["All settings"].exists)
    reveal(app, pebble, unsaved: true)
    XCTAssertTrue(pebble.isSelected)
    try capture("after-create-avatar-failed")
    let retry = app.buttons["retryAvatar"]
    reveal(app, retry, up: false, unsaved: true)
    retry.tapWhenReady()
    XCTAssertTrue(profile.waitForDisappearance(), "Saving the avatar dismisses the creation sheet")
    let created = app.buttons["bot.created-1"]
    // Reopening shows what the server holds, so a retry that never sent the avatar fails here.
    let home = app.scrollViews["assistantHome"]
    XCTAssertTrue(home.waitUntilHittable(), app.debugDescription)
    for _ in 0..<6 {
      if created.canTap { break }
      home.swipeUp()
    }
    XCTAssertTrue(created.waitUntilHittable(), app.debugDescription)
    created.tap()
    app.openAssistantSettings("Feed tracker")
    app.selectSettingsTab("Profile")
    reveal(app, pebble)
    XCTAssertTrue(pebble.wait(until: "selected == true"), "The retried avatar was saved")
  }
  /// A new assistant that keeps the default look still owes its first avatar save after a failure.
  func testRetryingAFailedDefaultAvatarSendsItAgain() throws {
    let app = launch(values: ["AVATAR_FAILURE": "2"])
    app.tapNewAssistant()
    let name = app.textFields["Name"]
    XCTAssertTrue(name.waitForExistence(timeout: 5))
    name.typeWhenFocused("Gate keeper")
    app.buttons["creationNext"].tapWhenReady()
    app.buttons["creationCreate"].tapWhenReady()
    XCTAssertTrue(app.staticTexts["Fixture avatar save failed"].waitForExistence(timeout: 10), app.debugDescription)
    app.buttons["retryAvatar"].tapWhenReady()
    XCTAssertTrue(app.staticTexts["Fixture avatar save failed again"].waitForExistence(timeout: 10), "Retry sent the default avatar")
    app.buttons["retryAvatar"].tapWhenReady()
    XCTAssertTrue(app.buttons["bot.created-1"].waitForExistence(timeout: 10), app.debugDescription)
  }
  /// Retry is a way to save, so it refuses an empty name instead of sending it.
  func testRetryRefusesAnEmptyName() throws {
    let app = launch(["AVATAR_FAILURE"])
    app.tapNewAssistant()
    let name = app.textFields["Name"]
    XCTAssertTrue(name.waitForExistence(timeout: 5))
    name.typeWhenFocused("Hay")
    app.buttons["creationNext"].tapWhenReady()
    app.buttons["creationCreate"].tapWhenReady()
    XCTAssertTrue(app.staticTexts["Fixture avatar save failed"].waitForExistence(timeout: 10), app.debugDescription)
    let field = app.textFields["Name"]
    field.typeWhenFocused(String(repeating: XCUIKeyboardKey.delete.rawValue, count: 3))
    app.buttons["retryAvatar"].tapWhenReady()
    XCTAssertTrue(app.staticTexts["Give your assistant a name."].waitForExistence(timeout: 5), app.debugDescription)
    XCTAssertTrue(app.navigationBars["Profile"].exists, "The sheet stays on Profile")
    field.typeWhenFocused("Hay counter")
    app.buttons["retryAvatar"].tapWhenReady()
    XCTAssertTrue(app.buttons["bot.created-1"].waitForExistence(timeout: 10), app.debugDescription)
  }
  /// A failed settings load keeps its Retry after a visit to a section and back.
  func testSettingsLoadRetrySurvivesNavigation() throws {
    let app = launch(["DETAIL_FAILURE"])
    openRanchSettings(app)
    let retry = app.buttons["Retry settings"]
    XCTAssertTrue(retry.waitForExistence(timeout: 10), app.debugDescription)
    app.buttons["settingsSection.profile"].tapWhenReady()
    app.showSettingsSections()
    XCTAssertTrue(retry.waitForExistence(timeout: 5), "Navigation did not drop the load failure")
    XCTAssertTrue(app.staticTexts["Fixture settings unavailable"].exists)
    retry.tapWhenReady()
    XCTAssertTrue(retry.waitForDisappearance(), "Settings load on retry")
  }

  private func openRanchSettings(_ app: XCUIApplication) {
    app.buttons["bot.ranch"].tapWhenReady()
    app.openAssistantSettings("Ranch hand")
  }
  /// One Save sends the assistant's fields, then its avatar. A failed avatar keeps the saved name, and
  /// the next Save sends only the avatar, so it reads "Saved" rather than the sharing notice.
  func testOneSaveKeepsWhatSavedAndRetriesOnlyWhatFailed() throws {
    let app = launch(["AVATAR_FAILURE"])
    openRanchSettings(app)
    XCTAssertTrue(app.buttons["settingsSection.profile"].label.contains("Shared with your household"))
    app.selectSettingsTab("Profile")
    let save = app.buttons["saveChanges"]
    XCTAssertTrue(save.waitForExistence(timeout: 5)); XCTAssertFalse(save.isEnabled, "Nothing to save yet")
    let name = app.textFields["Name"]
    XCTAssertTrue(name.wait(until: "enabled == true"))
    name.typeWhenFocused(" two\n")
    let pebble = app.buttons["avatarTile.shape.pebble"]
    reveal(app, pebble, unsaved: true)
    pebble.tap()
    XCTAssertTrue(save.wait(until: "enabled == true"))
    save.tap()
    XCTAssertTrue(app.staticTexts["Fixture avatar save failed"].waitForExistence(timeout: 10), app.debugDescription)
    XCTAssertTrue(save.wait(until: "enabled == true"), "The avatar is still unsaved")
    try capture("after-save-partial-failure")
    save.tap()
    XCTAssertTrue(app.staticTexts["settingsNotice"].wait(until: "label == %@", "Saved"), "Only the avatar was sent again")
    XCTAssertTrue(save.wait(until: "enabled == false"))
    app.showSettingsSections()
    XCTAssertTrue(app.staticTexts["Ranch hand two"].waitForExistence(timeout: 5), "The name saved on the first try")
  }
  func testChoosingATalkVoiceSavesItAndSamplesPlayAndStop() throws {
    let app = launch()
    openRanchSettings(app)
    app.selectSettingsTab("Profile")
    let marin = app.buttons["voiceOption.marin"], cedar = app.buttons["voiceOption.cedar"]
    reveal(app, cedar)
    XCTAssertTrue(marin.wait(until: "selected == true"), "The default voice is chosen until one is saved")
    cedar.tap()
    XCTAssertTrue(cedar.wait(until: "selected == true"))
    XCTAssertTrue(marin.wait(until: "selected == false"))
    let play = app.buttons["Play Cedar sample"]
    play.tapWhenReady()
    XCTAssertTrue(app.buttons["Stop Cedar sample"].waitForExistence(timeout: 10))
    app.buttons["Stop Cedar sample"].tap()
    XCTAssertTrue(play.waitForExistence(timeout: 5))
    // What the server holds, not just what the row showed: close the sheet and reopen settings.
    app.buttons["Close"].tap()
    app.openAssistantSettings("Ranch hand")
    app.selectSettingsTab("Profile")
    reveal(app, app.buttons["voiceOption.cedar"])
    XCTAssertTrue(app.buttons["voiceOption.cedar"].wait(until: "selected == true"), "The saved voice survives reopening")
  }
  func testMcpServersAreSwitchesOnAccessInAdvancedAndSimple() throws {
    var app = launch(presentation: "advanced")
    openRanchSettings(app)
    app.selectSettingsTab("Access")
    let calendar = app.switches["mcpServer.existing-calendar"], files = app.switches["mcpServer.household-files"]
    XCTAssertTrue(calendar.waitForExistence(timeout: 10))
    XCTAssertTrue(calendar.wait(until: "value == %@", "1")); XCTAssertTrue(files.wait(until: "value == %@", "0"))
    XCTAssertFalse(app.buttons["saveChanges"].exists, "Access shows Save changes only while edits are unsaved")
    try capture("after-access-mcp")
    files.switches.firstMatch.tapWhenReady()
    XCTAssertTrue(files.wait(until: "value == %@", "1"))
    let save = app.buttons["saveChanges"]
    XCTAssertTrue(save.waitForExistence(timeout: 5)); save.tapWhenReady()
    XCTAssertTrue(app.staticTexts["settingsNotice"].wait(until: "label == %@", "Changes saved for both household members."))
    XCTAssertTrue(save.waitForDisappearance(), "Saved edits put the bar away on Access")
    app.terminate()

    app = launch()
    openRanchSettings(app)
    app.selectSettingsTab("Access")
    XCTAssertTrue(app.buttons["settingsPage.logins"].waitForExistence(timeout: 5))
    XCTAssertFalse(app.buttons["settingsPage.connections"].exists, "Access no longer lists the integrations manager")
    XCTAssertTrue(app.switches["mcpServer.existing-calendar"].waitForExistence(timeout: 5), "Configured MCP server switches stay accessible in Simple mode")
  }

}
