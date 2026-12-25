import XCTest

@MainActor final class DailyFlowTests: XCTestCase {
  private func launch(missingTarget: Bool = false, liveVoice: Bool = true) -> XCUIApplication {
    XCUIApplication.fixture(missingTarget ? ["MISSING_SEARCH_TARGET"] : [], values: liveVoice ? [:] : ["LIVE_VOICE": "off"])
  }
  func testQuestionAcceptsACustomAnswer() throws {
    let app = XCUIApplication.fixture(["QUESTION"])
    let send = app.buttons["Send answers"]
    XCTAssertTrue(send.waitForExistence(timeout: 10))
    XCTAssertFalse(send.isEnabled)
    try capture("question-suggestions", of: app)
    app.buttons["questionOwn-plan"].tapWhenReady()
    let input = app.descendants(matching: .any).matching(identifier: "questionAnswer-plan").firstMatch
    input.typeWhenFocused("Handle both tomorrow")
    XCTAssertEqual(input.label, "Your answer: Your plan")
    try capture("question-custom-answer", of: app)
    send.tapWhenReady()
    XCTAssertTrue(app.staticTexts["Received plan: Handle both tomorrow"].waitForExistence(timeout: 10))
  }
  /// Back to home, the root of the iPhone's one navigation stack.
  private func home(_ app: XCUIApplication) {
    if app.buttons["openSettings"].canTap { return }
    let back = app.navigationBars.buttons.matching(identifier: "Your assistants").firstMatch
    if back.exists { back.tap() } else { app.navigationBars.buttons.firstMatch.tap() }
    XCTAssertTrue(app.buttons["openSettings"].waitForExistence(timeout: 5))
  }
  /// The transcript runs under the floating message box, so text scrolls beneath it.
  func testTranscriptRunsUnderTheMessageBox() throws {
    let app = launch()
    let composer = app.textViews["messageComposer"]
    XCTAssertTrue(composer.waitForExistence(timeout: 15), app.debugDescription)
    let transcript = app.scrollViews["conversationTranscript"]
    XCTAssertGreaterThan(transcript.frame.maxY, composer.frame.maxY, "The transcript reaches under the message box")
    // At the end, the latest message still rests above the box, not behind it. iOS 27 flattens the glass card
    // into the composer area, whose top is the card's, or higher when notices sit above it.
    let card = app.descendants(matching: .any)["composerArea"]
    let shown = transcript.staticTexts.allElementsBoundByIndex.filter { $0.frame.height > 0 && $0.frame.minY > 0 }
    let last = try XCTUnwrap(shown.max { $0.frame.maxY < $1.frame.maxY })
    XCTAssertLessThanOrEqual(last.frame.maxY, card.frame.minY, "\(last.label) sits behind the message box")
    try capture("daily-transcript-under-composer", of: app)
  }
  func testKeyboardHidesFromItsButtonAndFromATapOnTheTranscript() throws {
    let app = launch()
    let composer = app.textViews["messageComposer"]
    XCTAssertTrue(composer.waitForExistence(timeout: 15), app.debugDescription)
    XCTAssertFalse(app.buttons["hideKeyboard"].exists, "The control shows only while typing")
    composer.typeWhenFocused("Short chat")
    try capture("daily-keyboard-control", of: app)
    app.buttons["hideKeyboard"].tapWhenReady()
    XCTAssertTrue(composer.waitForKeyboardFocus(false))
    XCTAssertTrue(app.buttons["hideKeyboard"].waitForDisappearance())
    // The fixture chat is too short to drag, so a plain tap on it must be enough.
    composer.tap(); XCTAssertTrue(composer.waitForKeyboardFocus(true))
    // High enough to land on the transcript, not on the message box floating over its bottom.
    app.scrollViews["conversationTranscript"].coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.35)).tap()
    XCTAssertTrue(composer.waitForKeyboardFocus(false))
    XCTAssertEqual(composer.value as? String, "Short chat")
  }
  func testComposerFocusesOnFirstTapAcrossItsFullTouchArea() {
    let app = launch()
    let composer = app.textViews["messageComposer"]
    XCTAssertTrue(composer.waitForExistence(timeout: 15), app.debugDescription)
    composer.waitForStableFrame()
    assertTouchHeight(composer, "composer")
    let taps: [(String, CGVector)] = [
      ("top", CGVector(dx: 0.5, dy: 0.15)),
      ("center", CGVector(dx: 0.5, dy: 0.5)),
      ("bottom", CGVector(dx: 0.5, dy: 0.85)),
      ("leading", CGVector(dx: 0.08, dy: 0.5)),
    ]
    for (name, offset) in taps {
      composer.coordinate(withNormalizedOffset: offset).tap()
      XCTAssertTrue(composer.waitForKeyboardFocus(true, timeout: 5), "First tap on \(name) of composer focuses it")
      XCTAssertTrue(app.buttons["hideKeyboard"].waitForExistence(timeout: 5), "Keyboard controls appear on first tap (\(name))")
      app.buttons["hideKeyboard"].tapWhenReady()
      XCTAssertTrue(composer.waitForKeyboardFocus(false, timeout: 5), "Hide keyboard dismisses focus after \(name) tap")
      XCTAssertTrue(app.buttons["hideKeyboard"].waitForDisappearance(timeout: 5))
      composer.waitForStableFrame()
    }
  }
  func testHomePushesKeepDraftAndFindOpensMessageActions() throws {
    let app = launch()
    let composer = app.textViews["messageComposer"]
    XCTAssertTrue(composer.waitForExistence(timeout: 15), app.debugDescription)
    composer.typeWhenFocused("Keep this draft")
    home(app)
    app.buttons["openToday"].tap()
    XCTAssertTrue(app.staticTexts["Since you were away"].waitForExistence(timeout: 5))
    try capture("daily-today", of: app)
    home(app)
    app.buttons["openDiscovery"].tap()
    XCTAssertTrue(app.textFields["Search conversations"].waitForExistence(timeout: 5))
    app.textFields["Search conversations"].typeWhenFocused("Retain this query")
    XCUIDevice.shared.orientation = .landscapeLeft
    XCTAssertTrue(app.textFields["Search conversations"].waitForExistence(timeout: 5))
    XCTAssertEqual(app.textFields["Search conversations"].value as? String, "Retain this query")
    XCUIDevice.shared.orientation = .portrait
    home(app)
    app.buttons["bot.ranch"].tap()
    XCTAssertTrue(composer.waitForExistence(timeout: 5))
    XCTAssertEqual(composer.value as? String, "Keep this draft")
    app.openBotProfile("Ranch hand")
    app.buttons["profileFind"].tap()
    let find = app.textFields["findConversation"]
    XCTAssertTrue(find.waitForExistence(timeout: 5)); find.typeWhenFocused("household assistant")
    XCTAssertEqual(find.label, "Find in chat", "VoiceOver names the field once it holds text too")
    XCTAssertTrue(app.staticTexts["1 of 1"].waitForExistence(timeout: 5))
    try capture("daily-find", of: app)
    app.buttons["Close find"].tap()
    app.staticTexts["Your household assistant"].press(forDuration: 1)
    XCTAssertTrue(app.buttons["Copy answer"].waitForExistence(timeout: 5))
    XCTAssertTrue(app.buttons["Share answer"].exists)
    XCTAssertTrue(app.collectionViews.buttons["Save reply"].exists)
    try capture("daily-reply-actions", of: app)
    app.collectionViews.buttons["Save reply"].tapWhenReady()
    XCTAssertTrue(composer.waitForExistence(timeout: 5))
  }
  func testChatShowsHouseholdAndWaitsForTheTranscriptBeforeSending() {
    let app = launch()
    let header = app.chatHeader("Ranch hand")
    XCTAssertTrue(header.waitForExistence(timeout: 15))
    XCTAssertEqual(header.value as? String, "Household")
    let composer = app.textViews["messageComposer"]
    composer.typeWhenFocused("Please")
    app.buttons["Record voice"].tapWhenReady()
    let stop = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Stop recording")).firstMatch
    XCTAssertTrue(stop.waitForExistence(timeout: 5))
    XCTAssertFalse(app.buttons["sendMessage"].isEnabled)
    stop.tap()
    XCTAssertTrue(app.staticTexts["Added to your draft. Review it before sending."].waitForExistence(timeout: 5))
    XCTAssertTrue(app.buttons["sendMessage"].isEnabled)
    XCTAssertTrue((composer.value as? String)?.contains("Please") == true)
  }

  func testInterruptedVoiceCanBeTranscribedAfterReturning() throws {
    let app = launch()
    XCTAssertTrue(app.buttons["Record voice"].waitForExistence(timeout: 15)); app.buttons["Record voice"].tap()
    XCTAssertTrue(app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Stop recording")).firstMatch.waitForExistence(timeout: 5))
    XCUIDevice.shared.press(.home)
    app.activate()
    let transcribe = app.buttons["Transcribe recording"]
    XCTAssertTrue(transcribe.waitForExistence(timeout: 10), app.debugDescription)
    try capture("daily-voice-kept", of: app)
    transcribe.tap()
    XCTAssertTrue(app.staticTexts["Added to your draft. Review it before sending."].waitForExistence(timeout: 5))
    let composer = app.textViews["messageComposer"]
    composer.wait(until: "value == %@", "Fixture transcript: check the north gate.")
    XCTAssertEqual(composer.value as? String, "Fixture transcript: check the north gate.")
  }
  /// The Talk to assistant control's link where the server offers no live Talk: the chat opens from
  /// home and a voice message starts.
  func testTalkLinkOpensTheChatAndStartsRecording() throws {
    let app = launch(liveVoice: false)
    XCTAssertTrue(app.textViews["messageComposer"].waitForExistence(timeout: 15)); home(app)
    XCTAssertFalse(app.textViews["messageComposer"].exists)
    app.open(DeepLinkFixture.talk("ranch"))
    let stop = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Stop recording")).firstMatch
    XCTAssertTrue(stop.waitForExistence(timeout: 10), app.debugDescription)
    XCTAssertTrue(app.textViews["messageComposer"].exists)
    stop.tap()
    XCTAssertTrue(app.staticTexts["Added to your draft. Review it before sending."].waitForExistence(timeout: 5))
  }
  func testSearchOpensTheMatchingReply() throws {
    let app = launch()
    XCTAssertTrue(app.textViews["messageComposer"].waitForExistence(timeout: 15)); home(app); app.buttons["openDiscovery"].tap()
    let query = app.textFields["Search conversations"]
    XCTAssertTrue(query.waitForExistence(timeout: 5)); query.typeWhenFocused("brisket")
    app.buttons["nativeSearchSubmit"].tapWhenReady()
    app.buttons["nativeSearchResult-history-1"].tapWhenReady()
    let reply = app.staticTexts["Fixture saved reply: brisket on Sunday."]
    expectation(for: NSPredicate(format: "hittable == true"), evaluatedWith: reply)
    waitForExpectations(timeout: 10)
    try capture("daily-search-match", of: app)
  }
  func testRetiredSearchTargetStillOpensItsConversation() throws {
    let app = launch(missingTarget: true)
    XCTAssertTrue(app.textViews["messageComposer"].waitForExistence(timeout: 15)); home(app); app.buttons["openDiscovery"].tap()
    let query = app.textFields["Search conversations"]
    XCTAssertTrue(query.waitForExistence(timeout: 5)); query.typeWhenFocused("brisket")
    app.buttons["nativeSearchSubmit"].tapWhenReady()
    app.buttons["nativeSearchResult-history-1"].tapWhenReady()
    XCTAssertTrue(app.staticTexts["Fixture: five easy dinners."].waitForExistence(timeout: 10), app.debugDescription)
  }

}

/// The link the Talk to assistant control opens, spelled out because UI tests cannot import the app.
enum DeepLinkFixture {
  static func talk(_ botId: String) -> URL { URL(string: "agentinterface://open?bot=\(botId)&listen=1")! }
}
