import XCTest

/// The transcript's chat UX catch-up with the Debug fixture: the question card, Retry, find in chat
/// across unloaded history, folded work, code and tables, quoting, and holding a sent message at the top.
@MainActor final class TranscriptFlowTests: XCTestCase {
  private func launch(_ environment: [String: String] = [:]) -> XCUIApplication {
    XCUIApplication.fixture(values: environment)
  }
  /// Chooses a context menu item. A menu can ignore a tap while it is still opening, so the choice
  /// is repeated only while the menu stays open.
  private func choose(_ item: XCUIElement, file: StaticString = #filePath, line: UInt = #line) {
    for _ in 0..<3 {
      item.tapWhenReady(file: file, line: line)
      if item.waitForDisappearance(timeout: 3) { return }
    }
    XCTFail("\(item) stayed open after three taps", file: file, line: line)
  }
  /// Waits until `condition` holds, for values a predicate on the element cannot read, such as its frame.
  private func waitFor(_ timeout: TimeInterval = 10, _ condition: @escaping () -> Bool) -> Bool {
    let expectation = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in condition() }, object: nil)
    return XCTWaiter.wait(for: [expectation], timeout: timeout) == .completed
  }

  func testDivergingDraftsCanBeComparedAndSelectedBeforeSending() throws {
    let app = launch(["DRAFT_CONFLICT": "1"])
    let composer = app.textViews["messageComposer"]
    XCTAssertTrue(composer.waitForExistence(timeout: 15), app.debugDescription)
    composer.typeWhenFocused("Phone draft")
    let compare = app.buttons["compareDrafts"]
    XCTAssertTrue(compare.waitForExistence(timeout: 10))
    XCTAssertFalse(app.buttons["sendMessage"].isEnabled)
    compare.tapWhenReady()
    XCTAssertTrue(app.staticTexts["Phone draft"].waitForExistence(timeout: 5))
    XCTAssertTrue(app.staticTexts["Saved on my laptop"].exists)
    try capture("draft-comparison", of: app)
    app.buttons["useOtherDraft"].tapWhenReady()
    XCTAssertTrue(composer.wait(until: "value == %@", "Saved on my laptop"))
    XCTAssertTrue(app.buttons["sendMessage"].isEnabled)
  }

  func testATypedStopPhraseKeepsTheDraftAndSaysNothingWasSent() throws {
    let app = launch(["STOP_PHRASE": "1"])
    let composer = app.textViews["messageComposer"]
    XCTAssertTrue(composer.waitForExistence(timeout: 15), app.debugDescription)
    composer.typeWhenFocused("stop")
    app.buttons["sendMessage"].tapWhenReady()
    let notice = app.staticTexts["sendNotAdmitted"]
    XCTAssertTrue(notice.waitForExistence(timeout: 10), app.debugDescription)
    XCTAssertEqual(notice.label, "Voice chat ended. Nothing was sent to the assistant.")
    XCTAssertTrue(composer.wait(until: "value == %@", "stop"), "The words are still in the draft: \(composer.value ?? "")")
    XCTAssertFalse(app.staticTexts["stop"].exists, "No sent copy of them is drawn in the transcript")
  }

  func testQuestionOptionsAdvanceAndSendEveryAnswer() throws {
    let app = launch(["QUESTION": "2"])
    let send = app.buttons["Send answers"]
    XCTAssertTrue(send.waitForExistence(timeout: 10))
    XCTAssertFalse(send.isEnabled)
    try capture("question-options", of: app)
    let second = app.buttons["questionOption-plan-1"]
    second.tapWhenReady()
    XCTAssertTrue(second.wait(until: "isSelected == true"), "VoiceOver reads the chosen option as selected")
    XCTAssertFalse(app.buttons["questionOption-plan-0"].isSelected)
    // Several choices toggle and stay on the question.
    app.buttons["questionOption-extras-0"].tapWhenReady()
    app.buttons["questionOption-extras-2"].tapWhenReady()
    app.buttons["questionOption-extras-1"].tapWhenReady()
    app.buttons["questionOption-extras-1"].tapWhenReady()
    XCTAssertTrue(app.buttons["questionOption-extras-2"].wait(until: "isSelected == true"))
    XCTAssertTrue(app.buttons["questionOption-extras-1"].wait(until: "isSelected == false"))
    XCTAssertFalse(send.isEnabled, "The written question still needs an answer")
    // The written answer is the card's last field, and the decisions bar over the message box can cover it.
    let note = app.descendants(matching: .any).matching(identifier: "questionAnswer-note").firstMatch
    note.revealAboveComposer()
    note.typeWhenFocused("Bring gloves")
    try capture("question-answered", of: app)
    if !send.canTap { app.scrollViews["conversationTranscript"].swipeUp() }
    XCTAssertTrue(send.wait(until: "isEnabled == true"))
    send.tapWhenReady()
    XCTAssertTrue(app.staticTexts[#"extras: ["Hay","Feed"]; note: Bring gloves; plan: Second"#].waitForExistence(timeout: 10),
      "Several choices go to the server as one JSON array")
  }

  func testAFailedTurnRetriesAndLeavesTheDraftAlone() throws {
    let app = launch(["RETRY": "1"])
    let retry = app.buttons["retryTurn"]
    XCTAssertTrue(retry.waitForExistence(timeout: 15), app.debugDescription)
    let composer = app.textViews["messageComposer"]
    composer.typeWhenFocused("Keep this draft")
    app.buttons["hideKeyboard"].tapWhenReady()
    XCTAssertTrue(composer.waitForKeyboardFocus(false))
    try capture("retry-offered", of: app)
    retry.tapWhenReady()
    XCTAssertTrue(app.staticTexts["Retried retry-prompt: the north gate is closed and the battery reads 80%."].waitForExistence(timeout: 10))
    XCTAssertTrue(retry.waitForDisappearance(), "An answered turn offers no Retry")
    XCTAssertEqual(composer.value as? String, "Keep this draft", "Retry never touches the draft")
    try capture("retry-answered", of: app)
  }

  func testARefusedRetryExplainsItselfAndPutsTheMessageBackOnRequest() throws {
    let app = launch(["RETRY": "refused"])
    let retry = app.buttons["retryTurn"]
    XCTAssertTrue(retry.waitForExistence(timeout: 15), app.debugDescription)
    let composer = app.textViews["messageComposer"]
    composer.typeWhenFocused("My note")
    app.buttons["hideKeyboard"].tapWhenReady()
    XCTAssertTrue(composer.waitForKeyboardFocus(false))
    retry.tapWhenReady()
    let refused = app.staticTexts["retryRefused"]
    XCTAssertTrue(refused.waitForExistence(timeout: 10))
    XCTAssertEqual(refused.label, "WildBots didn't take the retry. The gate service is offline.")
    XCTAssertTrue(retry.waitForDisappearance(), "A refused retry stays refused")
    XCTAssertEqual(composer.value as? String, "My note", "Nothing changes the draft by itself")
    try capture("retry-refused", of: app)
    app.buttons["retryPutBack"].tapWhenReady()
    XCTAssertTrue(composer.wait(until: "value == %@", "My note\n\nIs the north gate closed?"), String(describing: composer.value))
  }

  func testJumpToFirstUnreadTurn() {
    let app = launch(["LONG_HISTORY": "1", "READ_THROUGH": "reply-44"])
    let button = app.buttons["catchUpReading"]
    XCTAssertTrue(button.waitForExistence(timeout: 15))
    button.tapWhenReady()
    XCTAssertTrue(app.staticTexts["Fixture question 45"].waitUntilHittable(timeout: 10))
  }

  func testFindStepsBetweenOccurrencesInCollapsedCode() {
    let app = launch(["CODE_FIGURES": "1"])
    XCTAssertTrue(app.buttons["codeCollapseToggle"].waitForExistence(timeout: 15))
    app.openBotProfile("Ranch hand")
    app.buttons["profileFind"].tapWhenReady()
    app.textFields["findConversation"].typeWhenFocused("checkGate")
    let status = app.staticTexts["findStatus"]
    XCTAssertTrue(status.wait(until: "label == %@", "1 of 25"))
    app.buttons["Previous match"].tapWhenReady()
    XCTAssertTrue(status.wait(until: "label == %@", "25 of 25"))
    let passage = app.staticTexts["findPassage"]
    XCTAssertTrue(passage.waitUntilHittable(timeout: 10))
    XCTAssertTrue(passage.label.contains("step25"))
  }

  func testFindCountsUnloadedHistoryAndOpensTheChatThere() throws {
    let app = launch(["LONG_HISTORY": "1"])
    XCTAssertTrue(app.staticTexts["Fixture answer 60."].waitForExistence(timeout: 15))
    app.openBotProfile("Ranch hand")
    app.buttons["profileFind"].tapWhenReady()
    let find = app.textFields["findConversation"]
    XCTAssertTrue(find.waitForExistence(timeout: 5))
    // Turns 41 to 60 are loaded, so nothing matches at once; the server finds 3 and 30 to 39.
    find.typeWhenFocused("question 3")
    let status = app.staticTexts["findStatus"]
    XCTAssertTrue(status.wait(until: "label == %@", "11 matches"), status.label)
    XCTAssertFalse(app.staticTexts["Fixture question 30"].exists, "Turn 30 is not loaded yet")
    try capture("find-merged", of: app)
    app.buttons["Next match"].tapWhenReady()
    let three = app.staticTexts["Fixture question 3"]
    XCTAssertTrue(three.waitUntilHittable(timeout: 15), "The chat reloads at the unloaded match and shows it")
    XCTAssertTrue(status.wait(until: "label == %@", "1 of 11"), status.label)
    try capture("find-opened-earlier", of: app)
    // Loaded from turn 3 on, the next match is already there.
    app.buttons["Next match"].tapWhenReady()
    XCTAssertTrue(status.wait(until: "label == %@", "2 of 11"), status.label)
    XCTAssertTrue(app.staticTexts["Fixture question 30"].waitUntilHittable(timeout: 10))
  }

  func testQuietHoursExplainASkippedRunAndShowItsNextOccurrence() {
    let app = launch(["ROUTINE_RUNS": "1", "SKIPPED_RUN": "1"])
    let skipped = app.buttons["routineRun-rr-quiet"]
    XCTAssertTrue(skipped.waitForExistence(timeout: 15))
    XCTAssertTrue(skipped.label.hasPrefix("Feed inventory, Skipped"), skipped.label)
    skipped.tapWhenReady()
    XCTAssertTrue(app.staticTexts["Quiet hours prevented this run."].waitForExistence(timeout: 5))
    XCTAssertTrue(app.staticTexts["routineRunNext"].waitForExistence(timeout: 5))
  }

  func testRoutineRunsSitAmongTurnsAndOpenToTheirOutput() throws {
    let app = launch(["ROUTINE_RUNS": "1", "THEME": "light"])
    let valid = app.buttons["routineRun-rr-cert-2"]
    XCTAssertTrue(valid.waitForExistence(timeout: 15), app.debugDescription)
    XCTAssertTrue(app.buttons["routineRun-rr-cert-1"].exists)
    XCTAssertTrue(app.buttons["routineRun-rr-feed"].exists)
    XCTAssertFalse(app.buttons["routineRun-rr-brief"].exists, "The delivered run shows once, as its message")
    XCTAssertTrue(app.buttons["routineRun-rr-cert-1"].label.hasPrefix("Certificate check, Failed"), app.buttons["routineRun-rr-cert-1"].label)
    XCTAssertTrue(valid.label.hasPrefix("Certificate check, Succeeded"), valid.label)
    let collapsed = "Collapsed. All 3 certificates are valid for at least 60 days."
    XCTAssertEqual(valid.value as? String, collapsed)
    assertTouchHeight(valid, "valid")
    XCTAssertTrue(app.staticTexts["All 3 certificates are valid for at least 60 days."].exists)
    try capture("routine-runs-collapsed", of: app)

    valid.tapWhenReady()
    XCTAssertTrue(valid.wait(until: "value == %@", "Expanded"))
    XCTAssertTrue(app.descendants(matching: .any)["routineRunStatus"].waitForExistence(timeout: 5))
    XCTAssertTrue(app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "home.ranch.example")).firstMatch.waitForExistence(timeout: 10))
    XCTAssertTrue(app.buttons["routineRunSave"].waitUntilHittable())
    XCTAssertTrue(app.buttons["routineRunResults"].exists)
    assertTouchHeight(app.buttons["routineRunHide"], "routineRunHide")
    XCTAssertFalse(app.staticTexts["All 3 certificates are valid for at least 60 days."].exists, "Opened, the output replaces the preview")
    try capture("routine-runs-expanded", of: app)
    valid.tapWhenReady()
    XCTAssertTrue(valid.wait(until: "value == %@", collapsed))
    XCTAssertTrue(app.buttons["routineRunSave"].waitForDisappearance())

    // Hiding the routine takes both its runs out of this chat, and Undo brings them back.
    valid.tapWhenReady()
    app.buttons["routineRunHide"].tapWhenReady()
    XCTAssertTrue(valid.waitForDisappearance())
    XCTAssertFalse(app.buttons["routineRun-rr-cert-1"].exists)
    XCTAssertTrue(app.buttons["routineRun-rr-feed"].exists)
    app.buttons["undoToastAction"].tapWhenReady()
    XCTAssertTrue(valid.waitForExistence(timeout: 10))
    XCTAssertTrue(app.buttons["routineRun-rr-cert-1"].exists)

    app.terminate()
    guard ProcessInfo.processInfo.environment["AGENT_INTERFACE_SCREENSHOT_DIR"] != nil else { return }
    let dark = launch(["ROUTINE_RUNS": "1", "THEME": "dark"])
    let failed = dark.buttons["routineRun-rr-cert-1"]
    XCTAssertTrue(failed.waitForExistence(timeout: 15))
    // The first run sits above the first message, so it can open under the header; bring it into view.
    let header = dark.buttons["botProfile"]
    for _ in 0..<4 where header.exists && failed.frame.minY < header.frame.maxY { dark.scrollViews["conversationTranscript"].swipeDown() }
    try capture("routine-runs-dark-collapsed", of: dark)
    failed.tapWhenReady()
    XCTAssertTrue(dark.buttons["routineRunSave"].waitUntilHittable())
    try capture("routine-runs-dark-expanded", of: dark)
  }

  func testFinishedWorkFoldsAndCodeAndTablesOfferTheirCopies() throws {
    let app = launch(["WORK": "1"])
    let work = app.buttons["turnWork"]
    XCTAssertTrue(work.waitForExistence(timeout: 15), app.debugDescription)
    XCTAssertEqual(work.label, "Worked for 2m 14s · 1 tool call, 1 subagent")
    XCTAssertEqual(work.value as? String, "Collapsed")
    XCTAssertFalse(app.buttons["Tool calls"].exists, "Tool calls stay inside the fold")
    XCTAssertTrue(app.buttons["Copy code"].exists)
    try capture("work-folded", of: app)
    work.tapWhenReady()
    XCTAssertTrue(app.buttons["Tool calls"].waitForExistence(timeout: 5))
    XCTAssertTrue(app.buttons["Subagents"].exists)
    XCTAssertTrue(work.wait(until: "value == %@", "Expanded"))
    try capture("work-expanded", of: app)
    let cell = app.staticTexts["North"]
    for _ in 0..<4 where !cell.canTap { app.swipeUp() }
    cell.press(forDuration: 1)
    XCTAssertTrue(app.buttons["Copy as Markdown"].waitForExistence(timeout: 5))
    XCTAssertTrue(app.buttons["Copy as CSV"].exists)
    try capture("table-copy-menu", of: app)
    choose(app.buttons["Copy as CSV"])
  }

  func testCodeAndFigureHeaderButtonsMeetMinimumTouchTarget() {
    let app = launch(["CODE_FIGURES": "1"])
    let copyButton = app.buttons["codeCopyButton"]
    XCTAssertTrue(copyButton.waitForExistence(timeout: 15), app.debugDescription)
    for id in ["codeCopyButton", "codeWrapToggle", "codeCollapseToggle", "figureSourceToggle"] {
      let button = app.buttons[id]
      XCTAssertTrue(button.waitForExistence(timeout: 5), "Missing \(id)")
      assertTouchHeight(button, id)
    }
  }

  func testProgressLinesStayAboveTheFoldedWorkAndTheAnswer() throws {
    let app = launch(["PROGRESS": "1"])
    let work = app.buttons["turnWork"]
    XCTAssertTrue(work.waitForExistence(timeout: 15), app.debugDescription)
    let progress = { (prefix: String) in app.staticTexts.containing(NSPredicate(format: "label BEGINSWITH %@", prefix)).firstMatch }
    let first = progress("I'll look up Saturday's forecast"), second = progress("Both links are created and reachable.")
    let answer = progress("Saturday looks good")
    XCTAssertTrue(first.exists, "A progress line shows without opening the work")
    XCTAssertTrue(second.exists)
    XCTAssertTrue(answer.exists, "The answer shows below its work")
    // In order: both lines, then the folded work, then the answer. A line moved below the answer fails here.
    XCTAssertLessThan(first.frame.minY, second.frame.minY)
    XCTAssertLessThan(second.frame.maxY, work.frame.minY)
    XCTAssertLessThan(work.frame.maxY, answer.frame.minY)
    XCTAssertTrue(work.label.contains("3 tool calls"), work.label)
    XCTAssertFalse(app.buttons["Tool calls"].exists, "Tool calls stay inside the fold")
    try capture("progress-folded", of: app)
    work.tapWhenReady()
    XCTAssertTrue(app.buttons["Tool calls"].waitForExistence(timeout: 5))
    try capture("progress-expanded", of: app)
  }

  /// Chat style is a saved setting that applies at once: Bubbles sets the answer's prose inside its
  /// bubble, Classic lays it flat at the column edge, and the choice is still there when Settings reopens.
  func testChatStyleSettingSwitchesTheTranscript() throws {
    let app = launch(["PROGRESS": "1"])
    let answer = app.staticTexts.containing(NSPredicate(format: "label BEGINSWITH %@", "It will be")).firstMatch
    XCTAssertTrue(answer.waitForExistence(timeout: 15), app.debugDescription)
    let bubbled = answer.frame.minX
    if !app.profileMenu.exists { app.navigationBars.buttons.firstMatch.tap() }
    app.openSettingsFromProfileMenu()
    let style = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Chat style")).firstMatch
    for _ in 0..<6 where !style.canTap { app.swipeUp() }
    style.tapWhenReady()
    app.buttons["Classic"].tapWhenReady()
    XCTAssertTrue(waitFor { style.label.contains("Classic") || (style.value as? String) == "Classic" }, style.debugDescription)
    app.buttons["Close"].tapWhenReady()
    if !answer.waitForExistence(timeout: 3) { app.buttons["bot.ranch"].tapWhenReady() }
    XCTAssertTrue(answer.waitForExistence(timeout: 10), app.debugDescription)
    XCTAssertTrue(waitFor { answer.frame.minX < bubbled - 8 }, "Classic moves the prose out of the bubble: \(answer.frame.minX) vs \(bubbled)")
    if !app.profileMenu.exists { app.navigationBars.buttons.firstMatch.tap() }
    app.openSettingsFromProfileMenu()
    for _ in 0..<6 where !style.canTap { app.swipeUp() }
    XCTAssertTrue(style.label.contains("Classic") || (style.value as? String) == "Classic", "The saved choice comes back: \(style.label)")
  }

  /// A scheduled delivery reads as flat Markdown at the full column width, labeled at the leading edge, as on
  /// the web. Only words a person sent sit in the person's bubble at the trailing edge.
  func testAScheduledDeliveryStaysOutOfThePersonsBubble() throws {
    let app = launch(["BUBBLE_REVIEW": "1"])
    let tables = app.scrollViews.matching(NSPredicate(format: "label == %@", "Table"))
    XCTAssertTrue(waitFor { tables.count == 2 }, app.debugDescription)
    let ordered = tables.allElementsBoundByIndex.sorted { $0.frame.minY < $1.frame.minY }
    let delivery = ordered[0].frame, reply = ordered[1].frame
    XCTAssertEqual(delivery.minX, reply.minX, accuracy: 2, "The delivery starts at the column edge, as a reply's table does")
    XCTAssertGreaterThanOrEqual(delivery.width, reply.width - 2, "The delivery's table gets the full column: \(delivery.width) vs \(reply.width)")
    let label = app.staticTexts["Scheduled"]
    XCTAssertTrue(label.exists)
    XCTAssertLessThan(label.frame.minX, app.frame.midX, "Its label sits at the leading edge: \(label.frame)")
    let ask = app.staticTexts["Which one first?"]
    XCTAssertGreaterThan(ask.frame.minX, app.frame.midX, "A person's words keep their bubble at the trailing edge: \(ask.frame)")
  }

  /// A person who changes a chat style choice and changes it back while the first save is still out ends on
  /// what they chose last, though the change back matches what the server held before. Each save takes 15
  /// seconds here, and reopening a menu takes XCTest about 5.
  func testAChoiceChangedBackWhileItsSaveIsOutStays() throws {
    let app = launch(["PROGRESS": "1", "CHAT_STYLE": "bubbles", "OWN_BUBBLE": "tint",
      "PREFERENCES_DELAY_MS": "15000"])
    XCTAssertTrue(app.staticTexts.containing(NSPredicate(format: "label BEGINSWITH %@", "It will be")).firstMatch.waitForExistence(timeout: 15), app.debugDescription)
    if !app.profileMenu.exists { app.navigationBars.buttons.firstMatch.tap() }
    app.openSettingsFromProfileMenu()
    let saving = app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", "Saving…")).firstMatch
    func control(_ title: String) -> XCUIElement { app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", title)).firstMatch }
    func shows(_ element: XCUIElement, _ choice: String) -> Bool { element.label.hasSuffix(choice) || (element.value as? String) == choice }
    for (title, away, back) in [("Chat style", "Classic", "Bubbles"), ("Your messages", "Solid color", "Tinted")] {
      let picker = control(title)
      for _ in 0..<6 where !picker.canTap { app.swipeUp() }
      picker.tapWhenReady()
      app.buttons[away].tapWhenReady()
      let sent = Date()
      XCTAssertTrue(saving.waitForExistence(timeout: 3), "\(title): the first save is out")
      picker.tapWhenReady()
      app.buttons[back].tapWhenReady()
      XCTAssertLessThan(Date().timeIntervalSince(sent), 12, "\(title): the change back must land while the first save is out")
      XCTAssertTrue(saving.waitForDisappearance(timeout: 40), "\(title): every save finished")
      XCTAssertTrue(shows(picker, back), "\(title) shows the last choice once the saves are in: \(picker.debugDescription)")
    }
    app.buttons["Close"].tapWhenReady()
    if !app.profileMenu.exists { app.navigationBars.buttons.firstMatch.tap() }
    app.openSettingsFromProfileMenu()
    for (title, back) in [("Chat style", "Bubbles"), ("Your messages", "Tinted")] {
      let picker = control(title)
      for _ in 0..<6 where !picker.canTap { app.swipeUp() }
      XCTAssertTrue(shows(picker, back), "\(title) reopens on what the server saved: \(picker.debugDescription)")
    }
  }

  /// A reply that streams and is then saved, in Bubbles and in Classic, captured as fast as XCTest allows
  /// with the reply's position, so a flicker or jump when the saved copy replaces the streamed one shows.
  /// Each style must catch the reply at least once while it streams and once saved. A frame counts for a
  /// phase only when that phase's row, and not the other's, is there both before and after the capture, so
  /// a frame taken while the saved copy lands is never counted as either. Runs only when screenshots are
  /// written.
  func testStreamedReplySettlesForReview() throws {
    try XCTSkipIf(ProcessInfo.processInfo.environment["AGENT_INTERFACE_SCREENSHOT_DIR"] == nil, "Set AGENT_INTERFACE_SCREENSHOT_DIR to capture")
    let directory = URL(fileURLWithPath: ProcessInfo.processInfo.environment["AGENT_INTERFACE_SCREENSHOT_DIR"]!).appendingPathComponent("stream")
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    for style in ["bubbles", "classic"] {
      let app = launch(["STREAM_SETTLE": "1", "CHAT_STYLE": style, "THEME": "light"])
      XCTAssertTrue(app.textViews["messageComposer"].waitForExistence(timeout: 15))
      let reply = app.staticTexts.containing(NSPredicate(format: "label BEGINSWITH %@", "Checking the gates")).firstMatch
      let last = app.staticTexts.containing(NSPredicate(format: "label BEGINSWITH %@", "I'll remind you")).firstMatch
      let table = app.scrollViews.matching(NSPredicate(format: "label == %@", "Table"))
      let streamedRow = app.descendants(matching: .any)["message-stream-session-inflight"]
      let savedRow = app.descendants(matching: .any)["message-stream-saved"]
      // The rows around the reply: the question's time above it, and below it the working line or the saved time.
      let askTime = app.descendants(matching: .any)["messageTime-stream-ask"]
      let activity = app.descendants(matching: .any)["liveActivity"]
      let savedTime = app.descendants(matching: .any)["messageTime-stream-saved"]
      func phase() -> String? {
        let streamed = streamedRow.exists, saved = savedRow.exists
        return streamed == saved ? nil : streamed ? "streaming" : "saved"
      }
      func minY(_ element: XCUIElement) -> CGFloat { element.exists ? element.frame.minY : -1 }
      let start = Date()
      var log = "ms,phase,firstMinY,tableMinY,lastMinY,askTimeMinY,activityMinY,activityHeight,savedTimeMinY\n"
      var index = 0, streaming = 0, settled = 0
      while Date().timeIntervalSince(start) < 14 {
        let before = phase()
        let ms = Int(Date().timeIntervalSince(start) * 1000)
        let tables = table.allElementsBoundByIndex.map(\.frame.minY).max() ?? 0
        let first = minY(reply)
        let row = "\(first),\(tables),\(minY(last)),\(minY(askTime)),\(minY(activity)),\(activity.exists ? activity.frame.height : -1),\(minY(savedTime))"
        let shot = XCUIScreen.main.screenshot()
        let counted = before != nil && phase() == before && first >= 0 ? before : nil
        if counted == "streaming" { streaming += 1 } else if counted == "saved" { settled += 1 }
        log += "\(ms),\(counted ?? "unsure"),\(row)\n"
        try shot.pngRepresentation.write(to: directory.appendingPathComponent(String(format: "%@-%03d-%05d-%@.png", style, index, ms, counted ?? "unsure")))
        index += 1
      }
      try log.write(to: directory.appendingPathComponent("\(style).csv"), atomically: true, encoding: .utf8)
      XCTAssertGreaterThan(streaming, 0, "\(style): no sample caught the reply while it streamed; saved samples: \(settled)")
      XCTAssertGreaterThan(settled, 0, "\(style): no sample caught the saved reply; streaming samples: \(streaming)")
      app.terminate()
    }
  }

  /// The chat styles for visual review: Bubbles and Classic, tinted and solid own messages, light and
  /// dark, and one at an accessibility text size. Runs only when screenshots are written.
  func testChatBubbleScreens() throws {
    try XCTSkipIf(ProcessInfo.processInfo.environment["AGENT_INTERFACE_SCREENSHOT_DIR"] == nil, "Set AGENT_INTERFACE_SCREENSHOT_DIR to capture")
    func shoot(_ name: String, _ environment: [String: String], arguments: [String] = [], ready: String = "turnWork") throws {
      let app = XCUIApplication.fixture(values: environment, arguments: arguments)
      let device = app.frame.width > 700 ? "ipad" : "iphone"
      XCTAssertTrue(app.descendants(matching: .any)[ready].waitForExistence(timeout: 15), app.debugDescription)
      try capture("\(device)-\(name)", of: app)
      app.scrollViews["conversationTranscript"].swipeDown()
      try capture("\(device)-\(name)-start", of: app)
      app.scrollViews["conversationTranscript"].swipeUp(); app.scrollViews["conversationTranscript"].swipeUp()
      try capture("\(device)-\(name)-end", of: app)
      app.terminate()
    }
    // The app's own theme setting, which every simulator honors, rather than the device appearance.
    for theme in ["light", "dark"] {
      for (style, own) in [("bubbles", "tint"), ("bubbles", "solid"), ("classic", "tint"), ("classic", "solid")] {
        try shoot("progress-\(style)-\(own)-\(theme)", ["PROGRESS": "1", "THEME": theme,
          "CHAT_STYLE": style, "OWN_BUBBLE": own])
      }
      try shoot("work-bubbles-solid-\(theme)", ["WORK": "1", "THEME": theme,
        "CHAT_STYLE": "bubbles", "OWN_BUBBLE": "solid"])
      // The end of the chat against the floating composer, and a list that holds a code block.
      for style in ["bubbles", "classic"] {
        try shoot("nested-code-\(style)-\(theme)", ["NESTED_CODE": "1", "THEME": theme,
          "CHAT_STYLE": style], ready: "Copy code")
      }
    }
    // The crowded cases: a quote in a bubble with a table after it, a scheduled delivery holding a table, and solid
    // bubbles with Increase Contrast on and while a message is on its way.
    for theme in ["light", "dark"] {
      try shoot("review-solid-\(theme)", ["BUBBLE_REVIEW": "1", "THEME": theme,
        "OWN_BUBBLE": "solid"], ready: "Which one first?")
      try shoot("review-contrast-\(theme)", ["BUBBLE_REVIEW": "1", "THEME": theme,
        "OWN_BUBBLE": "solid", "INCREASE_CONTRAST": "1"], ready: "Which one first?")
      let app = launch(["BUBBLE_REVIEW": "1", "THEME": theme, "OWN_BUBBLE": "solid",
        "SEND_HOLD": "1"])
      let composer = app.textViews["messageComposer"]
      XCTAssertTrue(composer.waitForExistence(timeout: 15))
      composer.tapWhenReady()
      composer.typeText("Thanks, heading out now.")
      app.buttons["sendMessage"].tapWhenReady()
      XCTAssertTrue(app.staticTexts["Thanks, heading out now."].waitForExistence(timeout: 5))
      try capture("iphone-review-sending-\(theme)", of: app)
      app.terminate()
    }
    try shoot("progress-bubbles-accessibility-xl", ["PROGRESS": "1"],
      arguments: ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXL"])
  }

  func testAdvancedWorkKeepsReasoningInsideTheFold() throws {
    let app = launch(["WORK": "1", "WORK_PRESENTATION": "advanced"])
    let work = app.buttons["turnWork"]
    XCTAssertTrue(work.waitForExistence(timeout: 15), app.debugDescription)
    XCTAssertFalse(app.buttons["Reasoning"].exists, "Reasoning folds with the rest of the work")
    try capture("work-advanced", of: app)
    work.tapWhenReady()
    app.buttons["Reasoning"].tapWhenReady()
    XCTAssertTrue(app.staticTexts.containing(NSPredicate(format: "label BEGINSWITH %@", "The gate log shows a low battery.")).firstMatch
      .waitForExistence(timeout: 5))
    XCTAssertTrue(app.buttons["Tool calls"].exists)
  }

  func testTheRunningTurnShowsOneLiveRowBesideTheAvatar() throws {
    let app = launch(["LIVE_ACTIVITY": "1"])
    XCTAssertTrue(app.staticTexts["Ranch hand is checking the latest forecast..."].waitForExistence(timeout: 15))
    XCTAssertTrue(app.staticTexts["liveReceipt"].waitForExistence(timeout: 5))
    XCTAssertEqual(app.staticTexts["liveReasoning"].label, "Fixture exposed reasoning: current weather needs a fresh forecast.")
    XCTAssertFalse(app.buttons["Tool calls"].exists, "The running turn's tool calls stay in its fold")
    XCTAssertFalse(app.buttons["retryTurn"].exists, "Work in progress offers no Retry")
    try capture("working-live", of: app)
  }

  func testQuoteInReplyAddsTheReplyToTheDraft() throws {
    let app = launch()
    let composer = app.textViews["messageComposer"]
    XCTAssertTrue(composer.waitForExistence(timeout: 15))
    app.staticTexts["Your household assistant"].press(forDuration: 1)
    choose(app.buttons["Quote in reply"])
    XCTAssertTrue(composer.wait(until: "value BEGINSWITH %@", "> # Your household assistant\n>\n> I can help"), String(describing: composer.value))
    try capture("quote-in-draft", of: app)
  }

  /// The edit menu's item: a menu item on iPhone, a button in some iOS releases' compact menu.
  private func editMenuItem(_ app: XCUIApplication, _ label: String) -> XCUIElement {
    app.descendants(matching: .any).matching(NSPredicate(format: "label == %@ AND (elementType == %d OR elementType == %d)",
      label, XCUIElement.ElementType.menuItem.rawValue, XCUIElement.ElementType.button.rawValue)).firstMatch
  }
  func testSelectTextOpensTheReplyInASelectableSheet() throws {
    let app = launch()
    XCTAssertTrue(app.textViews["messageComposer"].waitForExistence(timeout: 15))
    app.staticTexts["Your household assistant"].press(forDuration: 1)
    choose(app.buttons["Select text"])
    let text = app.textViews["selectableMessage"]
    XCTAssertTrue(text.waitForExistence(timeout: 5))
    XCTAssertTrue(text.wait(until: "value BEGINSWITH %@", "Your household assistant\n\nI can help"), String(describing: text.value))
    // A double tap on the first word selects only that word, which SwiftUI's Text cannot do for part of a reply.
    text.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: 30, dy: 30)).doubleTap()
    let copy = editMenuItem(app, "Copy")
    XCTAssertTrue(copy.waitForExistence(timeout: 5), app.debugDescription)
    try capture("select-text", of: app)
    copy.tap()
    app.navigationBars["Select text"].buttons["Done"].tapWhenReady()
    XCTAssertTrue(text.waitForDisappearance(timeout: 5))
    let composer = app.textViews["messageComposer"]
    composer.tapWhenReady()
    composer.press(forDuration: 1)
    let paste = editMenuItem(app, "Paste")
    XCTAssertTrue(paste.waitForExistence(timeout: 5), app.debugDescription)
    paste.tap()
    XCTAssertTrue(composer.wait(until: "value == %@", "Your"), "Only the selected word was copied: \(String(describing: composer.value))")
  }

  func testASentMessageStaysNearTheTopWhileItsReplyGrows() throws {
    let app = launch(["LONG_HISTORY": "1"])
    XCTAssertTrue(app.staticTexts["Fixture answer 60."].waitForExistence(timeout: 15))
    let composer = app.textViews["messageComposer"]
    composer.typeWhenFocused("Anchor this message")
    app.buttons["sendMessage"].tapWhenReady()
    app.buttons["hideKeyboard"].tapWhenReady()
    let sent = app.staticTexts["Anchor this message"]
    XCTAssertTrue(sent.waitForExistence(timeout: 10))
    let transcript = app.scrollViews["conversationTranscript"]
    XCTAssertTrue(waitFor { sent.hasFrame && sent.frame.minY < transcript.frame.minY + transcript.frame.height * 0.3 },
      "The sent message sits near the top: \(sent.frame) in \(transcript.frame)")
    XCTAssertFalse(app.buttons["Jump to latest"].exists, "Nothing is below it to jump to")
    try capture("send-anchored", of: app)
    // Reading back stops following and lets go of the sent message: the reader stays where they went.
    transcript.swipeDown()
    XCTAssertTrue(app.buttons["Jump to latest"].waitForExistence(timeout: 5))
    XCTAssertTrue(waitFor(5) { !sent.hasFrame || sent.frame.minY > transcript.frame.midY }, "The swipe moved back through history: \(sent.frame)")
    Thread.sleep(forTimeInterval: 1.5) // Absence: nothing pulls the reader back to the sent message.
    XCTAssertTrue(!sent.hasFrame || sent.frame.minY > transcript.frame.midY, "The reader was pulled back to the sent message: \(sent.frame)")
    // Returning to the end puts the sent message back near the top, with its room still below it.
    app.buttons["Jump to latest"].tapWhenReady()
    XCTAssertTrue(app.buttons["Jump to latest"].waitForDisappearance())
    XCTAssertTrue(waitFor { sent.hasFrame && sent.frame.minY < transcript.frame.minY + transcript.frame.height * 0.3 },
      "Jumping back returns to the sent message near the top: \(sent.frame) in \(transcript.frame)")
  }

  /// A reader who drags back through history with the keyboard still up stays where they went: the
  /// keyboard leaving afterwards grows the room below the sent message, and that must not pull them
  /// back to it.
  func testADraggedAwayReaderStaysWhereTheyWentAsTheKeyboardDrops() throws {
    let app = launch(["LONG_HISTORY": "1"])
    XCTAssertTrue(app.staticTexts["Fixture answer 60."].waitForExistence(timeout: 15))
    let composer = app.textViews["messageComposer"]
    composer.typeWhenFocused("Keep my place")
    app.buttons["sendMessage"].tapWhenReady()
    let sent = app.staticTexts["Keep my place"]
    let transcript = app.scrollViews["conversationTranscript"]
    XCTAssertTrue(waitFor { sent.hasFrame && sent.frame.minY < transcript.frame.minY + transcript.frame.height * 0.3 },
      "The sent message sits near the top: \(sent.frame) in \(transcript.frame)")
    XCTAssertTrue(app.keyboards.firstMatch.exists, "The keyboard is still up as the reader drags")
    transcript.swipeDown()
    // Measured against the window: the transcript's own frame changes as the keyboard leaves.
    let middle = app.frame.midY
    XCTAssertTrue(waitFor(5) { !sent.hasFrame || sent.frame.minY > middle }, "The swipe moved back through history: \(sent.frame), middle \(middle)")
    app.buttons["hideKeyboard"].tapWhenReady()
    XCTAssertTrue(app.keyboards.firstMatch.waitForDisappearance(timeout: 5), "The keyboard left")
    Thread.sleep(forTimeInterval: 2) // Absence: the room regrows as the keyboard leaves without pulling the reader back.
    XCTAssertTrue(!sent.hasFrame || sent.frame.minY > middle, "The reader was pulled back to the sent message: \(sent.frame), middle \(middle)")
    XCTAssertTrue(app.buttons["jumpToLatest"].exists, "The way back to the sent message stays offered")
  }

  /// Someone who changes the text size after scrolling a chat still sees the chat, not an empty stretch below its
  /// last message. The audit makes the text large and then normal again, as Control Center does.
  func testAScrolledChatStaysOnScreenAsTheTextSizeChanges() throws {
    let app = launch(["LONG_HISTORY": "1"])
    let last = app.staticTexts["Fixture answer 60."]
    XCTAssertTrue(last.waitForExistence(timeout: 15))
    let transcript = app.scrollViews["conversationTranscript"]
    transcript.swipeDown(velocity: .slow)
    transcript.swipeUp()
    let box = app.descendants(matching: .any)["composerArea"]
    let height = box.frame.height
    try app.performAccessibilityAudit(for: .dynamicType) { _ in true }
    let answers = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'Fixture answer'"))
    XCTAssertTrue(waitFor { answers.allElementsBoundByIndex.contains { $0.hasFrame && transcript.frame.intersects($0.frame) } },
      "The chat is blank: \(transcript.debugDescription)")
    XCTAssertTrue(waitFor { abs(box.frame.height - height) < 1 },
      "The empty message box is \(box.frame.height) points tall, not \(height), back at the first text size")
    try capture("text-size-changed", of: app)
  }

  /// A chat shorter than the screen that the reader pulled down follows a reply that grows past the
  /// screen, as the web does at the true end: the reply's last line shows above the message box, with
  /// no "new message" pill.
  func testAShortChatPulledDownFollowsAReplyTallerThanTheScreen() throws {
    let app = launch(["STREAM_SETTLE": "short"])
    let ask = app.staticTexts["How did the gates do overnight?"]
    XCTAssertTrue(ask.waitForExistence(timeout: 15))
    let transcript = app.scrollViews["conversationTranscript"]
    // The reply starts six seconds after the chat opens; the pull lands before it.
    XCTAssertFalse(app.staticTexts["Checking every gate on the ranch."].exists, "The pull must land before the reply starts")
    transcript.swipeDown()
    let last = app.staticTexts["That is every gate checked."]
    XCTAssertTrue(last.waitForExistence(timeout: 20), "The long reply arrived")
    let composer = app.descendants(matching: .any)["composerArea"]
    XCTAssertTrue(waitFor { last.canTap && last.frame.maxY <= composer.frame.minY + 4 },
      "The reply's last line shows above the message box: \(last.frame), box at \(composer.frame.minY)")
    XCTAssertFalse(app.buttons["jumpToLatest"].exists, "Following the reply leaves nothing new below it")
  }

  func testJumpToLatestRecoversAfterFirstUnreadFindKeyboardAndFastFlick() throws {
    let app = launch(["LONG_HISTORY": "1", "READ_THROUGH": "reply-45"])
    let latest = app.staticTexts["Fixture answer 60."]
    XCTAssertTrue(latest.waitUntilHittable(timeout: 15))
    let composer = app.descendants(matching: .any)["composerArea"]
    let transcript = app.scrollViews["conversationTranscript"]
    let jump = app.buttons["jumpToLatest"]

    // 1. First unread -> Jump to latest
    let catchUp = app.buttons["catchUpReading"]
    XCTAssertTrue(catchUp.waitForExistence(timeout: 5), "First unread pill should appear for READ_THROUGH")
    catchUp.tapWhenReady()
    XCTAssertTrue(jump.waitForExistence(timeout: 5), "Jump button should appear after First unread")
    jump.tapWhenReady()
    XCTAssertTrue(jump.waitForDisappearance(timeout: 5), "Jump button should disappear after First unread -> Jump")
    XCTAssertTrue(latest.waitUntilHittable(timeout: 5), "First unread -> Jump did not land at latest")

    // 2. Find in chat -> Jump to latest
    app.openBotProfile("Ranch hand")
    app.buttons["profileFind"].tapWhenReady()
    let field = app.textFields["findConversation"]
    XCTAssertTrue(field.waitForExistence(timeout: 5))
    field.typeWhenFocused("Fixture question 42")
    XCTAssertTrue(jump.waitForExistence(timeout: 5), "Jump button should appear after Find")
    jump.tapWhenReady()
    XCTAssertTrue(jump.waitForDisappearance(timeout: 5), "Jump button should disappear after Find -> Jump")
    XCTAssertTrue(latest.waitUntilHittable(timeout: 5), "Find -> Jump did not land at latest")
    app.buttons["Close find"].tapWhenReady()

    // 3. Keyboard open -> scroll up -> Jump to latest
    let box = app.textViews["messageComposer"]
    box.tapWhenReady()
    XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
    transcript.swipeDown()
    transcript.swipeDown()
    XCTAssertTrue(jump.waitForExistence(timeout: 5), "Jump button should appear after scrolling with keyboard open")
    jump.tapWhenReady()
    XCTAssertTrue(jump.waitForDisappearance(timeout: 5), "Jump button should disappear after keyboard scroll -> Jump")
    XCTAssertTrue(latest.waitUntilHittable(timeout: 5), "Keyboard scroll -> Jump did not land at latest: latest=\(latest.frame) composer=\(composer.frame)")

    // 4. Fast flick up -> tap Jump to latest immediately
    let start = transcript.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.25))
    let end = transcript.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.85))
    start.press(forDuration: 0.01, thenDragTo: end, withVelocity: .fast, thenHoldForDuration: 0)
    if jump.exists {
      jump.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
    } else {
      XCTAssertTrue(jump.waitForExistence(timeout: 5), "Jump button should appear after fast flick")
      jump.tap()
    }
    XCTAssertTrue(jump.waitForDisappearance(timeout: 5), "Jump button should disappear after fast-flick -> Jump")
    XCTAssertTrue(latest.waitUntilHittable(timeout: 5), "Fast-flick -> Jump did not land at latest: latest=\(latest.frame)")
  }

  func testJumpToLatestLandsAtEndInTallTailMixedHeightHistory() throws {
    let tail = launch(["TALL_TAIL_HISTORY": "1"])
    let tailLatest = tail.staticTexts["End of final tall reply."]
    XCTAssertTrue(tailLatest.waitUntilHittable(timeout: 15), "Tall-tail did not open at latest")
    let tailTranscript = tail.scrollViews["conversationTranscript"]
    let tailComposer = tail.descendants(matching: .any)["composerArea"]
    let tailJump = tail.buttons["jumpToLatest"]

    // Short trip (< 3 * viewport)
    for _ in 0..<2 { tailTranscript.swipeDown() }
    XCTAssertTrue(tailJump.waitForExistence(timeout: 5), "Tall-tail 2-swipe: jump button should appear")
    tailJump.tapWhenReady()
    XCTAssertTrue(tailJump.waitForDisappearance(timeout: 5), "Tall-tail 2-swipe: jump button should disappear")
    XCTAssertTrue(waitFor(5) { tailLatest.canTap && tailLatest.frame.maxY <= tailComposer.frame.minY + 4 && tailLatest.frame.maxY > tailComposer.frame.minY - 220 },
      "Tall-tail 2-swipe jump did not land at latest: latest=\(tailLatest.frame) composer=\(tailComposer.frame)")

    // Evict bottom turns far up, scroll partway back down (< 3 * viewport), then jump
    for _ in 0..<10 { tailTranscript.swipeDown(velocity: .fast) }
    for _ in 0..<4 { tailTranscript.swipeUp() }
    XCTAssertTrue(tailJump.waitForExistence(timeout: 5), "Tall-tail evicted-then-short: jump button should appear")
    tailJump.tapWhenReady()
    XCTAssertTrue(tailJump.waitForDisappearance(timeout: 5), "Tall-tail evicted-then-short: jump button should disappear")
    XCTAssertTrue(waitFor(5) { tailLatest.canTap && tailLatest.frame.maxY <= tailComposer.frame.minY + 4 && tailLatest.frame.maxY > tailComposer.frame.minY - 220 },
      "Tall-tail evicted-then-short jump did not land at latest: latest=\(tailLatest.frame) composer=\(tailComposer.frame)")
  }

  func testGroupChatShowsAndExecutesJumpToLatest() throws {
    let app = XCUIApplication.fixture(["GROUP", "LONG_GROUP", "CAPTURE_GROUP"])
    let latest = app.staticTexts["Final group message 30."]
    XCTAssertTrue(latest.waitForExistence(timeout: 15), "Group chat did not open at latest")
    let jump = app.buttons["groupJumpToLatest"]
    XCTAssertFalse(jump.exists, "Group jump button should stay hidden when opened at latest")
    for _ in 0..<4 { app.swipeDown() }
    XCTAssertTrue(jump.waitForExistence(timeout: 5), "Group jump button did not appear after scrolling up")
    let composer = app.textFields["groupComposer"]
    XCTAssertTrue(composer.waitForExistence(timeout: 5))
    XCTAssertLessThanOrEqual(jump.frame.maxY, composer.frame.minY + 4,
      "Group jump button must float above the composer: jump=\(jump.frame) composer=\(composer.frame)")
    jump.tapWhenReady()
    XCTAssertTrue(jump.waitForDisappearance(timeout: 5), "Group jump button did not disappear after tapping")
    XCTAssertTrue(latest.waitUntilHittable(timeout: 5), "Group jump did not land on latest message")
  }
}

extension XCUIApplication {
  /// Opens every folded work row in the transcript, scrolling to each one in turn.
  func expandWork(file: StaticString = #filePath, line: UInt = #line) {
    let folds = buttons.matching(identifier: "turnWork")
    XCTAssertTrue(folds.firstMatch.waitForExistence(timeout: 10), "The transcript has folded work", file: file, line: line)
    for _ in 0..<12 {
      guard let fold = folds.allElementsBoundByIndex.first(where: { $0.value as? String == "Collapsed" }) else { return }
      for _ in 0..<4 where !fold.canTap { swipeUp() }
      fold.tapWhenReady(file: file, line: line)
      fold.wait(until: "value == %@", "Expanded")
    }
  }
}
