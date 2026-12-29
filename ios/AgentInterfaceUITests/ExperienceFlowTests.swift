import XCTest

@MainActor final class ExperienceFlowTests: XCTestCase {
  func testInlineHtmlRunsLocalControlsAndResets() {
    let app = XCUIApplication.fixture(["INLINE_UI"])
    let run = app.buttons["inlineUiRun"]
    XCTAssertTrue(run.waitForExistence(timeout: 15), app.debugDescription)
    XCTAssertFalse(app.webViews.firstMatch.exists, "Nothing runs before the tap")
    attach("Native inline UI before running", of: app)
    run.tapWhenReady()
    let compare = app.webViews.buttons["Compare supply"]
    // A web view's first load on CI's simulator can take well over 15 seconds.
    XCTAssertTrue(compare.waitForExistence(timeout: 40), app.debugDescription)
    // The sandboxed document resizes its host after its controls appear.
    compare.waitForStableFrame()
    compare.tapWhenReady()
    XCTAssertTrue(app.webViews.staticTexts["40 days"].waitForExistence(timeout: 5))
    attach("Native inline UI expanded", of: app)
    app.buttons["Reset view"].tap()
    XCTAssertTrue(app.webViews.staticTexts["24 days"].waitForExistence(timeout: 5))
  }
  private func launch(review: Bool = false, decisions: Bool = false, retryChecklist: Bool = false) -> XCUIApplication {
    var switches = ["EXPERIENCE"]
    if retryChecklist { switches.append("CHECKLIST_RETRY") }
    if decisions { switches.append("DECISIONS") }
    if review { switches.append("TODAY_REVIEW") }
    return XCUIApplication.fixture(switches)
  }
  private func tab(_ name: String, app: XCUIApplication) {
    app.selectSettingsTab(name)
  }
  func testChecklistRetainsBothChangesWhenTheFirstWriteFails() {
    let app = launch(retryChecklist: true)
    let milk = app.buttons["checklist.groceries.milk"], eggs = app.buttons["checklist.groceries.eggs"]
    milk.tapWhenReady()
    eggs.tapWhenReady()
    let retry = app.buttons["Retry saving"]
    XCTAssertTrue(retry.waitForExistence(timeout: 8))
    XCTAssertEqual(milk.value as? String, "Checked")
    XCTAssertEqual(eggs.value as? String, "Checked")
    retry.tap()
    XCTAssertTrue(retry.waitForNonExistence(timeout: 5))
    XCTAssertTrue(milk.isEnabled && eggs.isEnabled)
    XCTAssertEqual(eggs.value as? String, "Checked")
  }

  func testInteractiveChecklistMemoryAndRoutineSchedulePreview() {
    let app = launch()
    XCTAssertTrue(app.staticTexts["Grocery checklist"].waitForExistence(timeout: 10))
    let milk = app.buttons["checklist.groceries.milk"]
    XCTAssertTrue(milk.waitForExistence(timeout: 5)); XCTAssertTrue(milk.isEnabled)
    milk.tap(); XCTAssertTrue(milk.waitForExistence(timeout: 5));
    let checked = NSPredicate(format: "value == %@", "Checked")
    expectation(for: checked, evaluatedWith: milk); waitForExpectations(timeout: 5)
    attach("Native interactive checklist", of: app)
    app.openAssistantSettings("Ranch hand"); tab("Memory", app: app)
    XCTAssertTrue(app.staticTexts["What this assistant remembers"].waitForExistence(timeout: 5))
    XCTAssertTrue(app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "Assistant: Ranch hand")).firstMatch.exists)
    app.buttons["memoryForget.memory.1"].tap(); app.buttons["Forget entry"].tapWhenReady()
    XCTAssertTrue(app.staticTexts["Saved."].waitForExistence(timeout: 5))
    XCTAssertTrue(app.staticTexts["Nothing saved here yet. Add a fact you want this profile to remember."].exists)
    XCTAssertFalse(app.buttons["memorySave.memory"].isEnabled)
    app.buttons["memoryAdd.memory"].tap()
    let fact = app.descendants(matching: .any).matching(identifier: "memoryEntry.memory.1").firstMatch; fact.typeWhenFocused("Prefers the south pasture")
    app.buttons["memoryDiscard.memory"].tapWhenReady()
    XCTAssertTrue(app.staticTexts["Nothing saved here yet. Add a fact you want this profile to remember."].waitForExistence(timeout: 5))
    app.buttons["memoryAdd.memory"].tap()
    fact.typeWhenFocused("Prefers the south pasture")
    app.buttons["memorySave.memory"].tapWhenReady()
    XCTAssertTrue(app.staticTexts["Saved."].waitForExistence(timeout: 5))
    XCTAssertTrue(fact.exists); XCTAssertFalse(app.buttons["memoryDiscard.memory"].exists)
    XCTAssertFalse(app.staticTexts["Nothing saved here yet. Add a fact you want this profile to remember."].exists)
    attach("Native profile memory", of: app)
    tab("Routines", app: app)
    app.buttons["routineTemplate.meals"].tapWhenReady()
    let form = app.collectionViews["routineEditorForm"]
    XCTAssertTrue(form.staticTexts["Every Sunday at 4:00 PM"].waitForExistence(timeout: 5))
    let toggle = form.switches["Run on schedule"]
    if !toggle.canTap { form.swipeUp() }
    XCTAssertTrue(app.buttons["Save paused routine"].wait(until: "enabled == true"))
    XCTAssertTrue(form.staticTexts["Paused · No runs scheduled"].waitForExistence(timeout: 5))
    XCTAssertTrue(form.staticTexts["Server timezone: America/Chicago"].exists)
    (toggle.switches.firstMatch.exists ? toggle.switches.firstMatch : toggle).tapWhenReady()
    XCTAssertTrue(app.buttons["Enable weekly routine"].wait(until: "enabled == true"))
    XCTAssertTrue(form.staticTexts["Next runs"].waitForExistence(timeout: 5))
    form.swipeUp()
    attach("Native routine timezone preview", of: app)
  }
  func testClearingFilterRestoresMemoryAndKeepsNewDraftVisible() {
    let app = launch()
    XCTAssertTrue(app.chatHeader("Ranch hand").waitForExistence(timeout: 10))
    app.openAssistantSettings("Ranch hand"); tab("Memory", app: app)
    let first = app.descendants(matching: .any)["memoryEntry.memory.1"]
    app.textFields["memoryFilter"].typeWhenFocused("Dallas")
    XCTAssertTrue(first.waitForDisappearance())
    app.buttons["memoryAdd.memory"].tapWhenReady()
    let second = app.descendants(matching: .any)["memoryEntry.memory.2"]
    second.typeWhenFocused("Austin")
    app.buttons["Clear filter"].tapWhenReady()
    XCTAssertTrue(first.waitForExistence(timeout: 5))
    XCTAssertEqual(second.value as? String, "Austin")
  }

  func testLeavingUnsavedMemoryAsksBeforeGoingBack() {
    let app = launch()
    XCTAssertTrue(app.chatHeader("Ranch hand").waitForExistence(timeout: 10))
    app.openAssistantSettings("Ranch hand"); tab("Memory", app: app)
    app.buttons["memoryAdd.memory"].tapWhenReady()
    let fact = app.descendants(matching: .any).matching(identifier: "memoryEntry.memory.2").firstMatch
    fact.typeWhenFocused("Prefers the south pasture")
    let back = app.buttons["memoryBack"]
    XCTAssertTrue(back.waitForExistence(timeout: 5), "Unsaved memory guards the back button")
    back.tapWhenReady()
    XCTAssertTrue(app.staticTexts["Leave memory without saving?"].waitForExistence(timeout: 5))
    app.buttons["confirmationKeep"].tapWhenReady()
    XCTAssertTrue(fact.wait(until: "value == %@", "Prefers the south pasture"), "Keep editing stays on Memory with the edit")
    back.tapWhenReady()
    app.buttons["confirmationAccept"].tapWhenReady()
    XCTAssertTrue(app.buttons["settingsPage.learning"].waitForExistence(timeout: 5), "Discarding goes back to Memory & learning")
    XCTAssertFalse(back.exists)
  }
  private func openToday(_ app: XCUIApplication) {
    XCTAssertTrue(app.chatHeader("Ranch hand").waitForExistence(timeout: 10))
    if !app.buttons["openToday"].canTap {
      let back = app.navigationBars.buttons.matching(identifier: "Your assistants").firstMatch
      if back.exists { back.tap() } else { app.navigationBars.buttons.firstMatch.tap() }
    }
    app.buttons["openToday"].tapWhenReady()
  }

  func testReturnOnlyDismissesConfirmationNoteInChatAndToday() {
    let app = launch(decisions: true)
    let note = app.textFields["confirmationNote.invoice"]
    note.typeWhenFocused("Wait\n")
    XCTAssertTrue(note.waitForKeyboardFocus(false))
    XCTAssertTrue(app.buttons["Approve email"].exists)
    XCTAssertFalse(app.staticTexts["Unexpected decision"].exists)
    openToday(app)
    note.typeWhenFocused("Wait\n")
    XCTAssertTrue(note.waitForKeyboardFocus(false))
    XCTAssertTrue(app.buttons["Approve email"].exists)
    XCTAssertFalse(app.staticTexts["Unexpected decision"].exists)
    app.buttons["Decline"].tapWhenReady()
    XCTAssertTrue(note.waitForDisappearance())
  }

  func testTodayLearningOpensTheCompleteComparisonBeforeOfferingApproval() {
    let app = launch(decisions: true)
    openToday(app)
    let review = app.buttons["today.learning.gate"]
    if !review.waitUntilHittable(timeout: 3) { app.collectionViews["todayOverview"].swipeUp() }
    XCTAssertFalse(app.buttons["Approve"].exists)
    review.tapWhenReady()
    XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "Keep gate closed.")).firstMatch.waitForExistence(timeout: 5))
    let lastLine = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "Lock the shed.")).firstMatch
    if !lastLine.canTap { app.swipeUp() }
    XCTAssertTrue(lastLine.waitForExistence(timeout: 5))
    let approve = app.buttons["automation.approveSkill"]
    if !approve.canTap { app.swipeUp() }
    XCTAssertTrue(approve.wait(until: "enabled == true"))
    app.buttons["Done"].tapWhenReady()
    XCTAssertTrue(review.waitForExistence(timeout: 5))
  }

  func testTodayReviewsOneDraftAtATimeAndKeepsFailedReviewsRetryable() {
    let app = launch(review: true)
    openToday(app)
    XCTAssertTrue(app.buttons["2 things need you"].waitForExistence(timeout: 10))
    let id = "pickup2__revises__pickup"
    XCTAssertTrue(app.buttons["emailChanges." + id].waitForExistence(timeout: 5))
    XCTAssertFalse(app.buttons["emailRevise." + id].exists)
    let review = app.buttons["markReviewed." + id]
    if !review.canTap { app.collectionViews["todayOverview"].swipeUp() }
    review.tapWhenReady()
    XCTAssertTrue(app.staticTexts["Review unavailable. Try again."].waitForExistence(timeout: 5))
    review.tapWhenReady()
    XCTAssertTrue(review.waitForDisappearance())
    app.collectionViews["todayOverview"].swipeDown()
    XCTAssertTrue(app.buttons["1 thing needs you"].waitForExistence(timeout: 5))
    XCTAssertTrue(app.staticTexts["Farm visit"].exists)
    app.buttons["refreshToday"].tapWhenReady()
    app.buttons["openDraftSource.visit"].tapWhenReady()
    XCTAssertTrue(app.staticTexts["Grocery checklist"].waitForExistence(timeout: 10))
  }

  func testTodayCreatesCompletesAndReopensTask() {
    let app = launch()
    openToday(app)
    app.buttons["newTrackedTask"].tapWhenReady()
    app.textFields["taskTitle"].typeWhenFocused("Inspect the fence")
    XCTAssertTrue(app.buttons["saveTrackedTask"].wait(until: "label BEGINSWITH %@", "Assign to "))
    app.buttons["saveTrackedTask"].tapWhenReady()
    XCTAssertTrue(app.staticTexts["Inspect the fence"].waitForExistence(timeout: 10))
    let followUp = app.buttons["followUp.tracked-1"]
    followUp.tapWhenReady()
    XCTAssertTrue(app.staticTexts["taskFollowUpHint"].waitForExistence(timeout: 5))
    app.buttons["saveTrackedTask"].tapWhenReady()
    XCTAssertTrue(followUp.wait(until: "label == %@", "Reschedule"))
    followUp.tapWhenReady()
    app.buttons["clearTaskFollowUp"].tapWhenReady()
    XCTAssertTrue(followUp.wait(until: "label == %@", "Set follow-up"))
    let done = app.buttons["completeTask.tracked-1"]
    for (button, name) in [(done, "Mark done"), (followUp, "Set follow-up"), (app.buttons["taskMore.tracked-1"], "More")] {
      XCTAssertTrue(button.waitForFrame())
      assertTouchTarget(button, name)
    }
    done.tapWhenReady()
    XCTAssertTrue(done.waitForNonExistence(timeout: 10))
    app.buttons["undoToastAction"].tapWhenReady()
    XCTAssertTrue(done.waitForExistence(timeout: 10), "Undo brings the task back")
    done.tapWhenReady()
    XCTAssertTrue(done.waitForNonExistence(timeout: 10))
    // The toast sits over the end of the list until it goes, so put it away before using the rows there.
    app.buttons["undoToastDismiss"].tapWhenReady()
    app.buttons["showCompletedTasks"].tapWhenReady()
    app.buttons["Reopen"].tapWhenReady()
    XCTAssertTrue(done.waitForExistence(timeout: 10))
    XCTAssertFalse(app.staticTexts["Fixture resume sent"].exists)
    done.tapWhenReady()
    app.buttons["undoToastDismiss"].tapWhenReady()
    app.buttons["Ask to resume"].tapWhenReady()
    XCTAssertTrue(app.staticTexts["Fixture resume sent"].waitForExistence(timeout: 10))
    let more = app.buttons["taskMore.tracked-1"]
    more.tapWhenReady()
    app.buttons["Delete task"].tapWhenReady()
    let alert = app.alerts.firstMatch
    XCTAssertTrue(alert.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "Inspect the fence")).firstMatch.waitForExistence(timeout: 5))
    alert.buttons["Keep task"].tapWhenReady()
    XCTAssertTrue(done.waitForExistence(timeout: 5))
    more.tapWhenReady()
    app.buttons["Delete task"].tapWhenReady()
    alert.buttons["Delete task"].tapWhenReady()
    XCTAssertTrue(done.waitForDisappearance())
  }

  func testTodayOpensCanonicalAssistantAndVoiceTranscribesIntoTheDraft() {
    let app = launch()
    XCTAssertTrue(app.chatHeader("Ranch hand").waitForExistence(timeout: 10))
    if !app.buttons["openToday"].canTap {
      let back = app.navigationBars.buttons.matching(identifier: "Your assistants").firstMatch
      if back.exists { back.tap() } else { app.navigationBars.buttons.firstMatch.tap() }
    }
    app.buttons["openToday"].tap()
    XCTAssertTrue(app.staticTexts["Since you were away"].waitForExistence(timeout: 5))
    XCTAssertTrue(app.staticTexts["Fixture routine completed"].waitForExistence(timeout: 5))
    XCTAssertTrue(app.buttons["refreshToday"].exists)
    XCTAssertTrue(app.staticTexts["Your assistants, at a glance"].exists)
    attach("Native Today overview", of: app)
    app.buttons["today.event.fixture-completed"].tap()
    XCTAssertTrue(app.buttons["Record voice"].waitForExistence(timeout: 5)); app.buttons["Record voice"].tap()
    let stop = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Stop recording")).firstMatch
    XCTAssertTrue(stop.waitForExistence(timeout: 5)); XCTAssertTrue(app.buttons["Cancel voice"].exists)
    attach("Native voice recording", of: app)
    stop.tap()
    // As on the web, stopping transcribes at once and the text joins the draft, with no review step.
    XCTAssertTrue(app.staticTexts["Added to your draft. Review it before sending."].waitForExistence(timeout: 5))
    let composer = app.textViews["messageComposer"]
    composer.wait(until: "value == %@", "Fixture transcript: check the north gate.")
    XCTAssertEqual(composer.value as? String, "Fixture transcript: check the north gate.")
    XCTAssertTrue(app.buttons["Record voice"].exists)
  }
  func testStaleRoutineEditKeepsDraftAndRefreshesList() {
    let app = XCUIApplication.fixture(["EXPERIENCE", "ROUTINE_CONFLICT"])
    XCTAssertTrue(app.chatHeader("Ranch hand").waitForExistence(timeout: 10))
    app.openAssistantSettings("Ranch hand"); tab("Routines", app: app)
    let list = app.collectionViews["settings.automation"]
    let edit = list.buttons["Edit"].firstMatch
    for _ in 0..<5 { if edit.canTap { break }; list.swipeUp() }
    edit.tapWhenReady()
    let form = app.collectionViews["routineEditorForm"]
    let name = form.textFields.firstMatch
    name.typeWhenFocused(" edited")
    let save = app.buttons["Save paused routine"]
    XCTAssertTrue(save.wait(until: "enabled == true"))
    save.tapWhenReady()
    XCTAssertTrue(app.staticTexts["Reopen this routine to see the latest version."].waitForExistence(timeout: 5))
    XCTAssertTrue((name.value as? String)?.contains("edited") == true)
    app.buttons["Cancel"].tapWhenReady()
    app.buttons["Discard changes"].tapWhenReady()
    edit.tapWhenReady()
    XCTAssertTrue(name.wait(until: "value == %@", "Changed elsewhere"))
  }

  func testUncertainRoutineTrialChecksReceiptBeforeFreshRun() {
    let app = launch()
    XCTAssertTrue(app.chatHeader("Ranch hand").waitForExistence(timeout: 10))
    app.openAssistantSettings("Ranch hand"); tab("Routines", app: app)
    let message = { (text: String) in app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", text)).firstMatch }
    for _ in 0..<5 { if app.buttons["Run now"].canTap { break }; app.collectionViews.firstMatch.swipeUp() }
    app.buttons["Run now"].tap()
    XCTAssertTrue(app.buttons["Check run status"].waitForExistence(timeout: 5))
    XCTAssertFalse(app.buttons["Run now"].exists)
    app.buttons["Check run status"].tap()
    XCTAssertTrue(message("Run completed. Fixture first run completed").waitForExistence(timeout: 5))
    app.buttons["Run now"].tap()
    XCTAssertTrue(message("Fixture second run uses a fresh request ID").waitForExistence(timeout: 5))
    attach("Native routine trial recovery", of: app)
  }

  func testListenToReplyPlaysServerAudioWithAnExplicitStop() {
    let app = launch()
    // Each reply carries its own speaker button, so the one nearest the composer is the latest reply's.
    let listen = app.buttons.matching(identifier: "listenToReply")
    XCTAssertTrue(listen.firstMatch.waitForExistence(timeout: 10))
    attach("Native reply action row", of: app)
    listen.element(boundBy: listen.count - 1).tapWhenReady()
    XCTAssertTrue(app.buttons["Stop speaking"].waitForExistence(timeout: 3))
    app.buttons["Pause speaking"].firstMatch.tapWhenReady()
    XCTAssertTrue(app.buttons["Resume speaking"].firstMatch.waitForExistence(timeout: 3))
    XCTAssertTrue(app.sliders["Playback position"].firstMatch.exists)
    app.buttons["Resume speaking"].firstMatch.tapWhenReady()
    attach("Native reply speaking", of: app)
    app.buttons["Stop speaking"].tapWhenReady()
    XCTAssertTrue(app.buttons["Listen to reply"].firstMatch.waitForExistence(timeout: 3))
  }
  func testRoutineResultsAndGroupCreationMessaging() {
    var app = launch()
    XCTAssertTrue(app.chatHeader("Ranch hand").waitForExistence(timeout: 10))
    app.openAssistantSettings("Ranch hand"); tab("Routines", app: app)
    app.buttons["View results"].firstMatch.tapWhenReady()
    XCTAssertTrue(app.staticTexts["Fixture saved routine output: the pasture gate is closed."].waitForExistence(timeout: 5))
    attach("Native routine saved output", of: app)
    app.terminate(); app = launch()
    XCTAssertTrue(app.chatHeader("Ranch hand").waitForExistence(timeout: 10))
    if !app.buttons["newMenu"].canTap { app.navigationBars.buttons.firstMatch.tap() }
    app.buttons["newMenu"].tapWhenReady()
    let newGroup = app.buttons["newGroup"]
    XCTAssertTrue(newGroup.waitForExistence(timeout: 5))
    expectation(for: NSPredicate(format: "enabled == true"), evaluatedWith: newGroup); waitForExpectations(timeout: 5)
    newGroup.tap()
    XCTAssertTrue(app.textFields["Group name"].waitForExistence(timeout: 5), app.debugDescription)
    app.textFields["Group name"].typeWhenFocused("Gate planning")
    app.switches["Ranch hand"].switches.firstMatch.tap(); app.switches["Kitchen companion"].switches.firstMatch.tap()
    XCTAssertTrue(app.switches["Ranch hand"].wait(until: "value == %@", "1"), "Ranch hand joins the group")
    XCTAssertTrue(app.switches["Kitchen companion"].wait(until: "value == %@", "1"), "Kitchen companion joins the group")
    XCTAssertTrue(app.buttons["Create group"].wait(until: "enabled == true"))
    app.buttons["Create group"].tap()
    // The new room opens by itself, as on the web.
    let composer = app.descendants(matching: .any).matching(identifier: "groupComposer").firstMatch
    XCTAssertTrue(composer.waitForExistence(timeout: 5), app.debugDescription); composer.typeWhenFocused("Check the gate together")
    app.buttons["Send to group"].tap()
    XCTAssertTrue(app.staticTexts["Check the gate together"].waitForExistence(timeout: 5))
    attach("Native group discussion", of: app)
  }

  func testTodayAcknowledgesEachReturnedPageWithoutDroppingLateImports() {
    let app = launch()
    XCTAssertTrue(app.chatHeader("Ranch hand").waitForExistence(timeout: 10))
    if !app.buttons["openToday"].canTap {
      let back = app.navigationBars.buttons.matching(identifier: "Your assistants").firstMatch
      if back.exists { back.tap() } else { app.navigationBars.buttons.firstMatch.tap() }
    }
    app.buttons["openToday"].tap()
    XCTAssertTrue(app.staticTexts["Fixture routine completed"].waitForExistence(timeout: 5))
    let marker = app.buttons["markTodaySeen"]
    XCTAssertEqual(marker.label, "Mark this page caught up")
    XCTAssertTrue(app.staticTexts["More results are waiting. Mark this page caught up to see them."].exists)
    app.collectionViews["todayOverview"].swipeUp(); marker.tap()
    XCTAssertTrue(app.staticTexts["Fixture late imported completion"].waitForExistence(timeout: 5))
    XCTAssertTrue(marker.wait(until: "label == %@", "Mark caught up"), marker.label)
    attach("Native Today preserves late imported event", of: app)
    marker.tap()
    let cleared = NSPredicate(format: "exists == false")
    expectation(for: cleared, evaluatedWith: app.staticTexts["Fixture late imported completion"])
    waitForExpectations(timeout: 5)
    XCTAssertTrue(marker.waitForDisappearance())
    XCTAssertTrue(app.staticTexts["All clear"].waitForExistence(timeout: 5))
  }

}
