import XCTest

@MainActor final class VaultFlowTests: XCTestCase {
  private func launch(uncertain: Bool = false, cancelledAdd: Bool = false) -> XCUIApplication {
    let app = XCUIApplication()
    app.launchEnvironment["AGENT_INTERFACE_UI_FIXTURE"] = "1"
    app.launchEnvironment["AGENT_INTERFACE_UI_RESET"] = "1"
    app.launchEnvironment["AGENT_INTERFACE_UI_VAULT"] = "1"
    app.launchEnvironment["AGENT_INTERFACE_UI_SCOPE"] = UUID().uuidString.lowercased()
    if cancelledAdd { app.launchEnvironment["AGENT_INTERFACE_UI_VAULT_ADD_CANCELLED"] = "1" }
    if uncertain { app.launchEnvironment["AGENT_INTERFACE_UI_SECURE_UNCERTAIN"] = "1" }
    app.launch(); return app
  }
  private func capture(_ app: XCUIApplication, name: String) {
    let attachment = XCTAttachment(screenshot: app.screenshot()); attachment.name = name; attachment.lifetime = .keepAlways; add(attachment)
  }
  private func field(_ id: String, app: XCUIApplication, value: String, secure: Bool = false) {
    let field = secure ? app.secureTextFields[id] : app.textFields[id]
    XCTAssertTrue(field.waitForExistence(timeout: 5)); field.typeWhenFocused(value)
  }
  private func reveal(_ button: XCUIElement, app: XCUIApplication, container: XCUIElement? = nil) {
    for _ in 0..<5 { if button.waitUntilHittable(timeout: 1) { return }; (container ?? app.scrollViews.firstMatch).swipeUp() }
  }
  func testProfileLoginAddAndRemove() {
    let app = launch()
    XCTAssertTrue(app.chatHeader("Ranch hand").waitForExistence(timeout: 10)); app.openAssistantSettings("Ranch hand")
    app.selectSettingsTab("Logins")
    XCTAssertTrue(app.staticTexts["Assistant: default"].waitForExistence(timeout: 5))
    XCTAssertTrue(app.staticTexts["Fixture school portal"].exists)
    capture(app, name: "Native WildBots profile logins")
    app.buttons["vault.add"].tapWhenReady()
    field("vault.loginLabel", app: app, value: "Fixture library")
    field("vault.loginOrigin", app: app, value: "https://library.example.test")
    field("vault.loginIdentifier", app: app, value: "fixture-reader")
    field("vault.loginPassword", app: app, value: "fixture-password", secure: true)
    let save = app.buttons["vault.saveLogin"]; reveal(save, app: app, container: app.collectionViews["vaultAddForm"]); save.tapWhenReady()
    XCTAssertTrue(app.staticTexts["Fixture library"].waitForExistence(timeout: 5))
    let remove = app.buttons["vault.remove.added-login"]; reveal(remove, app: app, container: app.collectionViews["vaultForm"]); remove.tapWhenReady()
    let confirm = app.sheets.buttons["Remove login"]; XCTAssertTrue(confirm.waitForExistence(timeout: 5)); confirm.tapWhenReady()
    let absent = NSPredicate(format: "exists == false"); expectation(for: absent, evaluatedWith: app.staticTexts["Fixture library"]); waitForExpectations(timeout: 5)
  }
  func testAddLoginExplainsABadAddressBeforeSaving() {
    let app = launch()
    XCTAssertTrue(app.chatHeader("Ranch hand").waitForExistence(timeout: 10)); app.openAssistantSettings("Ranch hand")
    app.selectSettingsTab("Logins")
    XCTAssertTrue(app.buttons["vault.add"].waitForExistence(timeout: 5)); app.buttons["vault.add"].tap()
    field("vault.loginOrigin", app: app, value: "library.example.test")
    XCTAssertTrue(app.staticTexts["vault.originError"].waitForExistence(timeout: 5))
    XCTAssertEqual(app.staticTexts["vault.originError"].label, "Enter the website address through the hostname, such as https://example.com.")
    let save = app.buttons["vault.saveLogin"]; reveal(save, app: app, container: app.collectionViews["vaultAddForm"])
    XCTAssertFalse(save.isEnabled)
  }
  func testCancelledAddRequiresReviewOfPotentiallySavedLogin() {
    let app = launch(cancelledAdd: true)
    XCTAssertTrue(app.chatHeader("Ranch hand").waitForExistence(timeout: 10)); app.openAssistantSettings("Ranch hand")
    app.selectSettingsTab("Logins")
    XCTAssertTrue(app.buttons["vault.add"].waitForExistence(timeout: 5)); app.buttons["vault.add"].tap()
    field("vault.loginLabel", app: app, value: "Fixture library")
    field("vault.loginOrigin", app: app, value: "https://library.example.test")
    field("vault.loginIdentifier", app: app, value: "fixture-reader")
    field("vault.loginPassword", app: app, value: "fixture-password", secure: true)
    let save = app.buttons["vault.saveLogin"]; reveal(save, app: app, container: app.collectionViews["vaultAddForm"]); save.tap()
    XCTAssertTrue(app.staticTexts["Close this form and refresh saved logins to review the result before adding again."].waitForExistence(timeout: 5))
    XCTAssertEqual(app.textFields["vault.loginIdentifier"].value as? String, "Username, email or phone")
    XCTAssertEqual(app.secureTextFields["vault.loginPassword"].value as? String, "Password")
    for _ in 0..<5 { if save.exists { break }; app.collectionViews["vaultAddForm"].swipeUp() }
    XCTAssertTrue(save.exists); XCTAssertFalse(save.isEnabled)
    capture(app, name: "Native cancelled add requires review")
    app.buttons["Cancel"].tap()
    XCTAssertTrue(app.staticTexts["Fixture library"].waitForExistence(timeout: 5))
    capture(app, name: "Native cancelled response reveals saved metadata after review")
  }
  func testSecureRequestsAdvanceWithoutSendingChatAndClearOnBackground() {
    let app = launch()
    XCTAssertTrue(app.textFields["secure.identifier"].waitForExistence(timeout: 10))
    field("secure.identifier", app: app, value: "fixture-parent")
    field("secure.value", app: app, value: "fixture-password", secure: true)
    capture(app, name: "Native secure login request")
    XCTAssertTrue(app.staticTexts["secure.replyHint"].exists, "The card says a message replaces the request")
    app.buttons["secure.submit"].tap()
    // The outcome stays as one line after the server moves on to the next request.
    XCTAssertTrue(app.descendants(matching: .any)["settledReceipt"].waitForExistence(timeout: 5), app.debugDescription)
    XCTAssertTrue(app.secureTextFields["secure.value"].waitForExistence(timeout: 5))
    XCTAssertTrue(app.staticTexts["The assistant says: Enter the fixture verification code."].waitForExistence(timeout: 5))
    XCTAssertEqual(app.staticTexts["secure.codeHost"].label, "https://school.example.test")
    XCTAssertFalse(app.textFields["secure.identifier"].exists)
    field("secure.value", app: app, value: "123456", secure: true)
    XCUIDevice.shared.press(.home); app.activate()
    XCTAssertTrue(app.secureTextFields["secure.value"].waitForExistence(timeout: 5))
    XCTAssertFalse(app.buttons["secure.submit"].isEnabled)
    field("secure.value", app: app, value: "123456", secure: true); app.buttons["secure.submit"].tap()
    XCTAssertTrue(app.staticTexts["FIXTURE_API_TOKEN"].waitForExistence(timeout: 5))
    field("secure.value", app: app, value: "fixture-token", secure: true); app.buttons["secure.submit"].tap()
    XCTAssertFalse(app.buttons["secure.submit"].waitForExistence(timeout: 2))
    XCTAssertFalse(app.staticTexts["fixture-parent"].exists)
    XCTAssertFalse(app.staticTexts["fixture-token"].exists)
    XCTAssertFalse(app.staticTexts["fixture-password"].exists)
    capture(app, name: "Native secure answers leave chat unchanged")
  }
  func testUncertainSecretAnswerOffersOnlyRefreshAndNoEcho() {
    let app = launch(uncertain: true)
    field("secure.identifier", app: app, value: "fixture-parent")
    field("secure.value", app: app, value: "fixture-password", secure: true); app.buttons["secure.submit"].tap()
    XCTAssertTrue(app.buttons["Refresh request"].waitForExistence(timeout: 5))
    XCTAssertFalse(app.buttons["secure.submit"].exists)
    XCTAssertFalse(app.secureTextFields["secure.value"].isEnabled); XCTAssertFalse(app.textFields["secure.identifier"].isEnabled)
    XCTAssertFalse(app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "fixture-password")).firstMatch.exists)
    app.buttons["Refresh request"].tap()
    XCTAssertTrue(app.buttons["Refresh request"].waitForExistence(timeout: 5)); XCTAssertFalse(app.buttons["secure.submit"].exists)
    capture(app, name: "Native uncertain secure request cannot replay")
  }

  private func launchHandoff(_ extra: [String: String] = [:]) -> XCUIApplication {
    let app = XCUIApplication()
    app.launchEnvironment["AGENT_INTERFACE_UI_FIXTURE"] = "1"
    app.launchEnvironment["AGENT_INTERFACE_UI_RESET"] = "1"
    app.launchEnvironment["AGENT_INTERFACE_UI_SCOPE"] = UUID().uuidString.lowercased()
    for (key, value) in extra { app.launchEnvironment[key] = value }
    app.launch(); return app
  }
  func testHandoffTakesOverInOneStepAndHandingBackAnswersIt() {
    let app = launchHandoff(["AGENT_INTERFACE_UI_HANDOFF": "1"])
    let take = app.buttons["handoff.take"]
    XCTAssertTrue(take.waitForExistence(timeout: 15), app.debugDescription)
    let card = app.descendants(matching: .any)["handoff"]
    XCTAssertTrue(card.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "The fixture bank wants a code from your phone.")).firstMatch.exists)
    XCTAssertTrue(card.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "Enter the code, then press Hand back.")).firstMatch.exists)
    capture(app, name: "Native computer handoff request")
    take.tapWhenReady()
    let control = app.buttons["computerControl"]
    XCTAssertTrue(control.wait(until: "label == %@", "Hand back", timeout: 20), "Take over takes control once the desktop connects: \(app.debugDescription)")
    capture(app, name: "Native handoff took control")
    control.tapWhenReady()
    XCTAssertTrue(control.wait(until: "label == %@", "Take over"), control.label)
    app.buttons["Done"].tapWhenReady()
    XCTAssertTrue(app.staticTexts["Thanks, I'll check the page again."].waitForExistence(timeout: 10), app.debugDescription)
    XCTAssertFalse(app.buttons["handoff.take"].exists)
  }
  func testHandoffNotNowLeavesOneLine() {
    let app = launchHandoff(["AGENT_INTERFACE_UI_HANDOFF": "1"])
    let decline = app.buttons["handoff.decline"]
    XCTAssertTrue(decline.waitForExistence(timeout: 15), app.debugDescription)
    XCTAssertGreaterThanOrEqual(decline.frame.height.rounded(), 44)
    XCTAssertGreaterThanOrEqual(app.buttons["handoff.take"].frame.height.rounded(), 44)
    decline.tapWhenReady()
    let receipt = app.descendants(matching: .any)["settledReceipt"]
    XCTAssertTrue(receipt.waitForExistence(timeout: 5), app.debugDescription)
    XCTAssertTrue(receipt.label.contains("You chose Not now."), receipt.label)
    XCTAssertFalse(app.buttons["handoff.take"].exists)
    capture(app, name: "Native handoff declined")
  }
  func testWatchOpensTheComputerWhileABrowserToolRuns() {
    let app = launchHandoff(["AGENT_INTERFACE_UI_LIVE_COMPUTER": "1"])
    let watch = app.buttons["liveWatch"]
    XCTAssertTrue(watch.waitForExistence(timeout: 15), app.debugDescription)
    XCTAssertGreaterThanOrEqual(watch.frame.height.rounded(), 44)
    watch.tapWhenReady()
    XCTAssertTrue(app.descendants(matching: .any)["computerStatus"].waitForExistence(timeout: 10), app.debugDescription)
    XCTAssertTrue(app.buttons["computerControl"].wait(until: "label == %@", "Take over", timeout: 15), "Watch does not take control")
  }
  func testComputerPreviewDocksWhileAComputerToolRunsAndOpensTheComputer() {
    let app = launchHandoff(["AGENT_INTERFACE_UI_LIVE_COMPUTER": "1"])
    let peek = app.buttons["computerPeek"]
    XCTAssertTrue(peek.waitForExistence(timeout: 15), app.debugDescription)
    XCTAssertEqual(peek.label, "Watch Ranch hand on the computer")
    XCTAssertGreaterThanOrEqual(app.buttons["computerPeekClose"].frame.height.rounded(), 44)
    peek.tapWhenReady()
    XCTAssertTrue(app.descendants(matching: .any)["computerStatus"].waitForExistence(timeout: 10), app.debugDescription)
    XCTAssertTrue(app.buttons["computerControl"].wait(until: "label == %@", "Take over", timeout: 15), "The preview must open the computer watching")
  }
  func testClosingTheComputerPreviewHidesItForTheTurn() {
    let app = launchHandoff(["AGENT_INTERFACE_UI_LIVE_COMPUTER": "1"])
    XCTAssertTrue(app.buttons["computerPeek"].waitForExistence(timeout: 15), app.debugDescription)
    app.buttons["computerPeekClose"].tapWhenReady()
    XCTAssertTrue(app.buttons["computerPeek"].waitForNonExistence(timeout: 5), "Close hides the preview")
    XCTAssertTrue(app.buttons["computerPeekRestore"].waitForExistence(timeout: 5), "Close leaves the restore pill")
    XCTAssertTrue(app.buttons["liveWatch"].exists)
    // Absence: the live-computer fixture polls every 1.5s with no refresh counter; outlast a refresh to prove the preview stays hidden.
    Thread.sleep(forTimeInterval: 3)
    XCTAssertFalse(app.buttons["computerPeek"].exists, "A dismissed preview stays hidden for the turn")
    XCTAssertTrue(app.buttons["computerPeekRestore"].exists, "The restore pill stays available through refreshes")
  }
}
