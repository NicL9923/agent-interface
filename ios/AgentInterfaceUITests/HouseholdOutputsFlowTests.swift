import XCTest
import UIKit

@MainActor final class HouseholdOutputsFlowTests: XCTestCase {
  override func setUp() { continueAfterFailure = false }

  private func launch(outputs: Bool = false) -> XCUIApplication {
    let app = XCUIApplication()
    app.launchEnvironment["AGENT_INTERFACE_UI_FIXTURE"] = "1"
    app.launchEnvironment["AGENT_INTERFACE_UI_RESET"] = "1"
    app.launchEnvironment["AGENT_INTERFACE_UI_SCOPE"] = UUID().uuidString.lowercased()
    app.launchEnvironment["AGENT_INTERFACE_UI_HOME"] = "1"
    app.launchEnvironment["AGENT_INTERFACE_UI_MAIN"] = "1"
    if outputs { app.launchEnvironment["AGENT_INTERFACE_UI_OUTPUTS_RETRY"] = "1" }
    app.launch()
    return app
  }

  func testFindAnItineraryByTypeAndOpenItsSourceWithoutKnowingTheAuthor() {
    let app = launch(outputs: true)
    app.buttons["openOutputs"].tapWhenReady(timeout: 15)
    app.buttons["Try again"].tapWhenReady()
    let file = app.buttons["output.map"]
    XCTAssertTrue(file.waitForExistence(timeout: 10))
    app.descendants(matching: .any)["outputKind"].tapWhenReady()
    app.buttons["Cards & drafts"].tapWhenReady()
    XCTAssertTrue(file.waitForDisappearance())
    let trip = app.buttons["output.trip"]
    XCTAssertTrue(trip.waitForExistence(timeout: 10))
    XCTAssertTrue(trip.label.contains("Itinerary"), trip.label)
    trip.tapWhenReady()
    XCTAssertTrue(app.staticTexts["Botanical garden"].waitForExistence(timeout: 10))
    XCTAssertTrue(app.buttons["Add note"].wait(until: "enabled == true"))
    app.buttons["openOutputSource"].tapWhenReady()
    XCTAssertTrue(app.chatHeader("My assistant").waitForExistence(timeout: 10))
    XCTAssertTrue(app.staticTexts["Start at the botanical garden before the crowds arrive."].waitForExistence(timeout: 10))
    if UIDevice.current.userInterfaceIdiom == .phone {
      app.navigationBars.buttons.firstMatch.tapWhenReady()
      XCTAssertTrue(app.buttons["openOutputSource"].waitForExistence(timeout: 10))
      XCTAssertFalse(file.exists)
    }
  }

  func testEmptyAssistantAndKindCombinationCanBeCleared() {
    let app = launch()
    app.buttons["openOutputs"].tapWhenReady(timeout: 15)
    app.descendants(matching: .any)["outputAssistant"].tapWhenReady()
    app.buttons["Ranch hand"].tapWhenReady()
    app.descendants(matching: .any)["outputKind"].tapWhenReady()
    app.buttons["Cards & drafts"].tapWhenReady()
    XCTAssertTrue(app.staticTexts["emptyOutputs"].waitForExistence(timeout: 10))
    app.buttons["clearOutputFilters"].tapWhenReady()
    XCTAssertTrue(app.buttons["output.trip"].waitForExistence(timeout: 10))
    XCTAssertTrue(app.buttons["output.map"].exists)
  }

  func testCaptureSurvivesClosingAndOpensTheMainChatAfterSubmission() {
    let app = launch()
    app.buttons["brainDump"].tapWhenReady(timeout: 15)
    let notes = app.descendants(matching: .any)["brainDumpNotes"]
    notes.typeWhenFocused("Call the vet")
    app.buttons["cancelMainAction"].tapWhenReady()
    app.buttons["brainDump"].tapWhenReady()
    XCTAssertTrue(notes.waitForExistence(timeout: 10))
    XCTAssertEqual(notes.value as? String, "Call the vet")
    app.buttons["Dictate notes"].tapWhenReady()
    let stop = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Stop recording")).firstMatch
    XCTAssertTrue(stop.waitForExistence(timeout: 5))
    XCTAssertFalse(app.buttons["cancelMainAction"].isEnabled)
    XCTAssertFalse(app.buttons["submitMainAction"].isEnabled)
    stop.tapWhenReady()
    XCTAssertTrue(notes.wait(until: "value CONTAINS %@", "check the north gate"))
    app.buttons["submitMainAction"].tapWhenReady()
    XCTAssertTrue(app.chatHeader("My assistant").waitForExistence(timeout: 10))
    let sent = app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "Call the vet")).firstMatch
    XCTAssertTrue(sent.waitForExistence(timeout: 10), app.debugDescription)
  }

  func testChannelConflictKeepsTheTopicForEditing() {
    let app = launch()
    app.buttons["newTopicChannel"].tapWhenReady(timeout: 15)
    let topic = app.textFields["channelTopic"]
    topic.typeWhenFocused("Ranch")
    app.buttons["submitMainAction"].tapWhenReady()
    XCTAssertTrue(app.staticTexts["An assistant already uses this name."].waitForExistence(timeout: 10))
    XCTAssertEqual(topic.value as? String, "Ranch")
    app.buttons["cancelMainAction"].tapWhenReady()
    XCTAssertTrue(app.buttons["mainBot.personal"].waitForExistence(timeout: 10))
  }

  func testCreateTopicAndReopenItOnlyUnderItsParent() {
    let app = launch()
    app.buttons["newTopicChannel"].tapWhenReady(timeout: 15)
    app.textFields["channelTopic"].typeWhenFocused("#Trips")
    app.buttons["submitMainAction"].tapWhenReady()
    XCTAssertTrue(app.chatHeader("#Trips").waitForExistence(timeout: 10), app.debugDescription)
    if UIDevice.current.userInterfaceIdiom == .phone { app.navigationBars.buttons.firstMatch.tapWhenReady() }
    let topic = app.buttons["channel.trips"]
    XCTAssertTrue(topic.waitForExistence(timeout: 10))
    XCTAssertTrue(app.buttons["mainBot.personal"].exists)
    XCTAssertFalse(app.buttons["bot.trips"].exists)
    topic.tapWhenReady()
    XCTAssertTrue(app.chatHeader("#Trips").waitForExistence(timeout: 10))
  }
}
