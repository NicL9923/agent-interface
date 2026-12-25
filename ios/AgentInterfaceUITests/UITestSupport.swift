import XCTest

/// Appearance passes for screenshot-producing flows: light only during normal runs, both when capturing.
var screenshotThemes: [String] {
  ProcessInfo.processInfo.environment["AGENT_INTERFACE_SCREENSHOT_DIR"] == nil ? ["light"] : ["light", "dark"]
}

// Waits and actions that hold up on a slow CI simulator, such as GitHub's macos-26 runner. A bare
// `tap()`, `typeText(_:)`, keyboard shortcut or `exists` check right after an action can race the
// app there while it passes on a fast Mac, so tests use these by default.

/// Polls `condition` until it holds or `timeout` passes, and returns whether it held.
@MainActor private func poll(_ timeout: TimeInterval, _ condition: () -> Bool) -> Bool {
  let deadline = Date().addingTimeInterval(timeout)
  while !condition() {
    guard Date() < deadline else { return false }
    Thread.sleep(forTimeInterval: 0.1)
  }
  return true
}

extension XCTestCase {
  /// Keeps a screenshot with the results: of `app` when given, of the whole screen otherwise.
  @MainActor @discardableResult
  func attach(_ name: String, of app: XCUIApplication? = nil) -> XCUIScreenshot {
    let screenshot = app?.screenshot() ?? XCUIScreen.main.screenshot()
    let attachment = XCTAttachment(screenshot: screenshot)
    attachment.name = name
    attachment.lifetime = .keepAlways
    add(attachment)
    return screenshot
  }
  /// `attach`, then writes the PNG where AGENT_INTERFACE_SCREENSHOT_DIR points, when it is set.
  @MainActor func capture(_ name: String, of app: XCUIApplication? = nil) throws {
    let screenshot = attach(name, of: app)
    if let directory = ProcessInfo.processInfo.environment["AGENT_INTERFACE_SCREENSHOT_DIR"] {
      try FileManager.default.createDirectory(atPath: directory, withIntermediateDirectories: true)
      try screenshot.pngRepresentation.write(to: URL(fileURLWithPath: directory).appendingPathComponent(name + ".png"))
    }
  }
}

/// Fails when a control is under the 44-point minimum. A frame read after scrolling can come back as
/// 43.99999999999994, so a hundredth of a point is allowed.
@MainActor func assertTouchHeight(_ element: XCUIElement, _ name: String, file: StaticString = #filePath, line: UInt = #line) {
  let height = element.frame.height
  XCTAssertGreaterThanOrEqual(height, 43.99, "\(name) height \(height) is under 44 pt", file: file, line: line)
}
@MainActor func assertTouchTarget(_ element: XCUIElement, _ name: String, file: StaticString = #filePath, line: UInt = #line) {
  assertTouchHeight(element, name, file: file, line: line)
  let width = element.frame.width
  XCTAssertGreaterThanOrEqual(width, 43.99, "\(name) width \(width) is under 44 pt", file: file, line: line)
}

extension XCUIElement {
  /// The message box floats over the chat's bottom, and XCUITest still calls what it covers
  /// hittable, so a tap there lands on the box. Drags the transcript until this element clears it.
  func revealAboveComposer(file: StaticString = #filePath, line: UInt = #line) {
    let app = XCUIApplication()
    let area = app.descendants(matching: .any)["composerArea"]
    let transcript = app.scrollViews["conversationTranscript"]
    for _ in 0..<12 {
      guard exists, area.exists, frame.maxY > area.frame.minY - 8 else { return }
      transcript.coordinate(withNormalizedOffset: CGVector(dx: 0.9, dy: 0.55))
        .press(forDuration: 0.05, thenDragTo: transcript.coordinate(withNormalizedOffset: CGVector(dx: 0.9, dy: 0.35)))
    }
    if exists, area.exists, frame.maxY > area.frame.minY - 8 { XCTFail("\(self) stayed behind the message box", file: file, line: line) }
  }
  /// Waits until `format`, an NSPredicate over this element such as `"value == %@"`, holds. Use it
  /// instead of reading `value`, `label` or `isSelected` right after the action that changes it.
  @discardableResult
  func wait(until format: String, _ arguments: Any..., timeout: TimeInterval = 10) -> Bool {
    let predicate = NSPredicate(format: format, argumentArray: arguments)
    return poll(timeout) { predicate.evaluate(with: self) }
  }
  /// Waits for the element to leave the screen, as after dismissing it.
  @discardableResult
  func waitForDisappearance(timeout: TimeInterval = 10) -> Bool { poll(timeout) { !exists } }
  /// Whether the element exists with a real frame. While a menu or sheet animates in, an item can
  /// exist with no frame yet, and asking whether it is hittable then fails the test outright.
  var hasFrame: Bool { exists && frame.minX.isFinite && !frame.isEmpty }
  @discardableResult
  func waitForFrame(timeout: TimeInterval = 10) -> Bool { poll(timeout) { hasFrame } }
  /// Whether a tap can land now. Use it instead of `isHittable`, which fails the test outright,
  /// rather than answering false, while the element has no hit point yet.
  var canTap: Bool { hasFrame && isHittable }
  /// Waits until a tap can land: the element exists, has a frame and is hittable.
  @discardableResult
  func waitUntilHittable(timeout: TimeInterval = 10) -> Bool { poll(timeout) { canTap } }
  /// Taps once the element has a frame and, within a short grace period, is hittable. Use it for
  /// anything that appears after an action, such as a menu item, a confirmation button or a row
  /// that loads. Some buttons, such as Discard edits beside a focused field, never report hittable
  /// though a tap lands, so a missing frame fails the test but a missing hittable flag does not.
  func tapWhenReady(timeout: TimeInterval = 10, file: StaticString = #filePath, line: UInt = #line) {
    guard waitForFrame(timeout: timeout) else {
      XCTFail("\(self) never appeared with a frame", file: file, line: line); return
    }
    waitUntilHittable(timeout: 2)
    tap()
  }
  @discardableResult
  func waitForKeyboardFocus(_ focused: Bool = true, timeout: TimeInterval = 10) -> Bool {
    wait(until: "hasKeyboardFocus == %@", NSNumber(value: focused), timeout: timeout)
  }
  /// Taps a text input once, waits for keyboard focus, types, then waits for the keyboard's layout.
  /// Typing before focus arrives fails on a slow simulator. Never tap twice: while the keyboard
  /// slides in, a second tap's position is stale and can land on the transcript, whose tap puts the
  /// keyboard away.
  func typeWhenFocused(_ text: String, timeout: TimeInterval = 15, file: StaticString = #filePath, line: UInt = #line) {
    if !waitForKeyboardFocus(true, timeout: 0) {
      // A field in a card that just replaced another one can jump for a frame as the transcript lays out.
      // One tap during that lands beside it, and the field never takes focus.
      waitForStableFrame()
      tapWhenReady(timeout: timeout, file: file, line: line)
    }
    guard waitForKeyboardFocus(true, timeout: timeout) else {
      XCTFail("\(self) never took keyboard focus", file: file, line: line); return
    }
    typeText(text)
    // Return submits, which can put the keyboard away or close the field's screen.
    if !text.hasSuffix("\n") { waitForKeyboardLayout() }
  }
  /// On the iOS 27 simulator, `typeText` hides the software keyboard while it types and shows it
  /// again as typing ends, and the layout moves with it. A tap aimed at a button's frame from the
  /// keyboard-less layout then lands beside the button. Waits for the keyboard and for this element
  /// to stop moving. A hardware keyboard shows no software keyboard; the wait ends after 3 seconds.
  func waitForKeyboardLayout() {
    guard XCUIApplication().keyboards.firstMatch.waitForExistence(timeout: 3) else { return }
    waitForStableFrame()
  }
  /// Waits, at most 2 seconds, until this element's frame reads the same three times in a row.
  func waitForStableFrame() {
    // Reading a missing element's frame fails the test, so a field that went away reads as null.
    var last = exists ? frame : .null
    var unchanged = 0
    _ = poll(2) {
      let current = exists ? frame : .null
      unchanged = current == last ? unchanged + 1 : 0
      last = current
      return unchanged >= 3
    }
  }
}

extension XCUIElementQuery {
  /// The first element labelled `label`, written with a straight or a typographic apostrophe. iOS 26
  /// system alerts write "Don’t Allow" with U+2019, so an exact match on "Don't Allow" never appears.
  func labeled(_ label: String) -> XCUIElement {
    let variants = Set([label, label.replacingOccurrences(of: "'", with: "\u{2019}"),
                        label.replacingOccurrences(of: "\u{2019}", with: "'")])
    return matching(NSPredicate(format: "label IN %@", Array(variants))).firstMatch
  }
}

extension XCUIApplication {
  /// Launches on the Debug fixture with the saved server cleared and a fresh scope, so no test picks up
  /// another's state. `switches` and `values` leave out the AGENT_INTERFACE_UI_ prefix; a switch is set
  /// to "1". `home` stays on the home list instead of opening a chat.
  static func fixture(_ switches: [String] = [], values: [String: String] = [:], home: Bool = false,
                      arguments: [String] = []) -> XCUIApplication {
    let app = XCUIApplication()
    app.launchEnvironment["AGENT_INTERFACE_UI_FIXTURE"] = "1"
    app.launchEnvironment["AGENT_INTERFACE_UI_RESET"] = "1"
    app.launchEnvironment["AGENT_INTERFACE_UI_SCOPE"] = UUID().uuidString.lowercased()
    if home { app.launchEnvironment["AGENT_INTERFACE_UI_HOME"] = "1" }
    for name in switches { app.launchEnvironment["AGENT_INTERFACE_UI_" + name] = "1" }
    for (name, value) in values { app.launchEnvironment["AGENT_INTERFACE_UI_" + name] = value }
    app.launchArguments += arguments
    app.launch()
    return app
  }
  /// Home's profile menu button. It opens a menu of Usage, Settings and Sign out, so Settings is one more tap.
  var profileMenu: XCUIElement { buttons["openSettings"] }
  /// A profile menu item by its label. iOS gives menu items no accessibility identifier, and the
  /// Usage item's label carries its subtitle, so it is matched by its start.
  func profileMenuItem(_ title: String) -> XCUIElement {
    buttons.matching(NSPredicate(format: "label == %@ OR label BEGINSWITH %@", title, title + ",")).firstMatch
  }
  /// Opens Settings from home the way a person does: the profile menu, then its Settings item.
  func openSettingsFromProfileMenu(timeout: TimeInterval = 10) {
    profileMenu.tapWhenReady(timeout: timeout)
    profileMenuItem("Settings").tapWhenReady(timeout: 5)
  }
  /// A Settings row. The technical ones sit at the bottom, under Advanced, so they are scrolled to.
  func revealInSettings(_ identifier: String) -> XCUIElement {
    let row = descendants(matching: .any).matching(identifier: identifier).firstMatch
    XCTAssertTrue(navigationBars["Settings"].waitForExistence(timeout: 10), debugDescription)
    for _ in 0..<8 {
      if row.canTap { break }
      swipeUp()
    }
    return row
  }
  /// Home's New button: a menu of New assistant and New group chat while the server can host groups, else
  /// the New assistant button itself. True once either is on screen.
  func newAssistantReady(timeout: TimeInterval) -> Bool {
    buttons["newMenu"].waitForExistence(timeout: timeout) || buttons["New assistant"].exists
  }
  /// Makes a new assistant from home, through the New menu when there is one.
  func tapNewAssistant(timeout: TimeInterval = 10) {
    XCTAssertTrue(newAssistantReady(timeout: timeout), "Home's New button is on screen\n\(debugDescription)")
    if buttons["newMenu"].exists {
      buttons["newMenu"].tapWhenReady(timeout: timeout)
      buttons["newAssistant"].tapWhenReady(timeout: timeout)
    } else {
      buttons["New assistant"].tapWhenReady(timeout: timeout)
    }
  }
  /// Sends a hardware keyboard shortcut and waits for `target` to appear. A shortcut sent while the
  /// screen is still settling can be dropped on a slow simulator, so it is sent again, up to
  /// `attempts` times, while `target` has not appeared.
  func shortcut(_ key: String, modifiers: XCUIElement.KeyModifierFlags = .command, shows target: XCUIElement,
                attempts: Int = 3, timeout: TimeInterval = 5, file: StaticString = #filePath, line: UInt = #line) {
    for _ in 0..<attempts {
      typeKey(key, modifierFlags: modifiers)
      if target.waitForExistence(timeout: timeout) { return }
    }
    XCTFail("The \(key) shortcut never showed \(target) after \(attempts) tries\n\(debugDescription)", file: file, line: line)
  }
  /// Where each settings page lives: its section, and the row that opens it when it is a full list
  /// of its own. Former tab names map to where that content lives now.
  private static let settingsPages: [String: (section: String, page: String?)] = [
    "Profile": ("profile", nil), "Details": ("profile", nil), "Avatar": ("profile", nil),
    "Behavior": ("behavior", nil), "Tools": ("behavior", nil), "Skills": ("behavior", nil),
    "Access": ("access", nil), "Logins": ("access", "logins"),
    "Automation": ("automation", nil), "Routines": ("automation", nil),
    "Memory & learning": ("memory", nil), "Memory": ("memory", "memory"), "Learning": ("memory", "learning"),
  ]
  /// Opens an assistant settings page as a person does: back to the list of sections, the section,
  /// then the row for a page such as Logins or Learning.
  func selectSettingsTab(_ title: String, file: StaticString = #filePath, line: UInt = #line) {
    guard let route = Self.settingsPages[title] else {
      XCTFail("No settings page is named \(title)", file: file, line: line); return
    }
    showSettingsSections(file: file, line: line)
    buttons["settingsSection.\(route.section)"].tapWhenReady(file: file, line: line)
    XCTAssertTrue(collectionViews["settingsSections"].waitForDisappearance(), "The \(route.section) section opens", file: file, line: line)
    guard let page = route.page else { return }
    let link = buttons["settingsPage.\(page)"]
    // A page row can sit below a long list, off screen.
    let list = collectionViews[route.section == "memory" ? "settings.memoryAndLearning" : "settings.\(route.section)"]
    for _ in 0..<8 {
      if link.hasFrame && list.hasFrame && link.frame.minY >= navigationBars.firstMatch.frame.maxY && link.frame.maxY <= list.frame.maxY - 12 { break }
      list.swipeUp()
    }
    link.waitForStableFrame()
    guard link.hasFrame && list.hasFrame && link.frame.minY >= navigationBars.firstMatch.frame.maxY
      && link.frame.maxY <= list.frame.maxY - 12 && link.isEnabled else {
      XCTFail("Settings row for \(title) is not fully visible and enabled", file: file, line: line); return
    }
    // XCTest can throw while computing a NavigationLink's activation point even
    // with its entire row visible. Tap the verified row's center instead.
    link.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
    XCTAssertTrue(link.waitForDisappearance(), "Settings opens \(title)", file: file, line: line)
  }
  /// Goes back through settings pages until the list of sections shows.
  func showSettingsSections(file: StaticString = #filePath, line: UInt = #line) {
    let list = collectionViews["settingsSections"]
    let back = navigationBars.buttons.matching(NSPredicate(format: "label IN %@",
      ["All settings", "Profile", "Behavior", "Access", "Automation", "Memory & learning"])).firstMatch
    for _ in 0..<3 {
      if list.waitForExistence(timeout: 1) { return }
      if back.exists { back.tapWhenReady(file: file, line: line) }
    }
    XCTAssertTrue(list.waitForExistence(timeout: 10), "Settings shows its sections", file: file, line: line)
  }

  /// The open chat's header: the assistant's avatar and name, which opens its card.
  func chatHeader(_ name: String) -> XCUIElement {
    buttons.matching(identifier: "botProfile").matching(NSPredicate(format: "label == %@", name)).firstMatch
  }
  /// Opens the open chat's assistant card from its header.
  func openBotProfile(_ name: String, file: StaticString = #filePath, line: UInt = #line) {
    let header = chatHeader(name)
    XCTAssertTrue(header.waitForExistence(timeout: 10), "The chat header names \(name)", file: file, line: line)
    header.tapWhenReady(file: file, line: line)
    XCTAssertTrue(buttons["profileSettings"].waitForExistence(timeout: 5), "The assistant card opens", file: file, line: line)
  }
  /// Opens assistant settings the way a person does: header, card, Settings.
  func openAssistantSettings(_ name: String, file: StaticString = #filePath, line: UInt = #line) {
    openBotProfile(name, file: file, line: line)
    buttons["profileSettings"].tapWhenReady(file: file, line: line)
    XCTAssertTrue(collectionViews["settingsSections"].waitForExistence(timeout: 10), "Settings opens from the card", file: file, line: line)
  }
}
