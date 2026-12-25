import XCTest

/// Live Talk against the fixture's scripted voice: the person asks one question, the assistant's
/// answer from the fixture server is spoken back, and End releases the microphone.
@MainActor final class TalkFlowTests: XCTestCase {
  private func launch(liveVoice: Bool = true) -> XCUIApplication {
    XCUIApplication.fixture(values: liveVoice ? [:] : ["LIVE_VOICE": "off"])
  }
  private func element(_ app: XCUIApplication, _ identifier: String) -> XCUIElement {
    app.descendants(matching: .any).matching(identifier: identifier).firstMatch
  }

  func testTalkAsksTheAssistantAndSpeaksItsAnswer() {
    let app = launch()
    let talk = app.buttons["talkButton"]
    XCTAssertTrue(talk.waitForExistence(timeout: 15), app.debugDescription)
    XCTAssertEqual(talk.label, "Talk live with Ranch hand")
    talk.tapWhenReady()
    let captions = element(app, "talkCaptions")
    XCTAssertTrue(captions.wait(until: "label CONTAINS %@", "The north gate is closed."), captions.debugDescription)
    XCTAssertTrue(captions.label.contains("Is the north gate closed?"), captions.label)
    XCTAssertTrue(element(app, "talkStatus").wait(until: "label == %@", "Listening"))
    // Talk owns the microphone: no recording while it runs.
    XCTAssertFalse(app.buttons["Record voice"].isEnabled)
    for id in ["talkMute", "talkEnd"] {
      let button = app.buttons[id]
      XCTAssertTrue(button.waitForExistence(timeout: 5), "Missing \(id)")
      assertTouchTarget(button, id)
    }
    attach("talk-live", of: app)
    app.buttons["End talk"].firstMatch.tapWhenReady()
    XCTAssertTrue(element(app, "talkStatus").waitForDisappearance())
    XCTAssertTrue(app.buttons["Record voice"].wait(until: "enabled == true"))
    XCTAssertEqual(app.buttons["talkButton"].label, "Talk live with Ranch hand")
  }

  func testTalkControlStartsLiveTalk() {
    let app = XCUIApplication.fixture(values: ["TALK_CONTROL": "ranch"])
    XCTAssertTrue(element(app, "talkCaptions").wait(until: "label CONTAINS %@", "The north gate is closed."), app.debugDescription)
    XCTAssertFalse(app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Stop recording")).firstMatch.exists,
      "With live Talk the control talks instead of recording")
  }

  func testTalkLinkFromOutsideOnlyOpensTheChat() {
    let app = launch()
    XCTAssertTrue(app.textViews["messageComposer"].waitForExistence(timeout: 15))
    let back = app.navigationBars.buttons.matching(identifier: "Your assistants").firstMatch
    if back.exists { back.tap() } else { app.navigationBars.buttons.firstMatch.tap() }
    XCTAssertTrue(app.buttons["openSettings"].waitForExistence(timeout: 5))
    app.open(DeepLinkFixture.talk("ranch"))
    XCTAssertTrue(app.textViews["messageComposer"].waitForExistence(timeout: 10), app.debugDescription)
    XCTAssertTrue(app.buttons["talkButton"].wait(until: "enabled == true"))
    XCTAssertFalse(element(app, "talkStatus").waitForExistence(timeout: 3), "A link from outside never starts the microphone")
  }

  func testUnavailableTalkSaysWhyWithoutStarting() {
    let app = launch(liveVoice: false)
    let talk = app.buttons["talkButton"]
    XCTAssertTrue(talk.waitForExistence(timeout: 15), app.debugDescription)
    talk.tapWhenReady()
    let message = element(app, "talkMessage")
    XCTAssertTrue(message.waitForExistence(timeout: 5))
    XCTAssertEqual(message.label, "Configure OPENAI_API_KEY or XAI_API_KEY for live voice.")
    XCTAssertFalse(element(app, "talkStatus").exists)
    app.buttons["Dismiss"].firstMatch.tapWhenReady()
    XCTAssertTrue(message.waitForDisappearance())
  }
}
