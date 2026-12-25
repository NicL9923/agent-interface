import JavaScriptCore
import UIKit
import XCTest
@testable import AgentInterface

/// The computer's desktop: who has control, the viewer page and its bridge, and the peek over a chat.
@MainActor final class ComputerControlTests: HoldingHostTestCase {
  // MARK: Control

  private final class Desktop: @unchecked Sendable {
    let lock = NSLock()
    var owner = #"{"kind":"bot","name":"Ranch"}"#
    var available = true
    var reads = 0
  }

  /// A desktop server. A status read answers with "Fresh read" as the holder's name, so a test can
  /// tell a read's status from a control write's.
  private func desktopHost(_ desktop: Desktop, hold: @escaping @Sendable (String, Int) -> Bool) -> HoldingHost {
    HoldingHost(answer: { request, body in
      desktop.lock.withLock {
        let action = body.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }?["action"] as? String
        if request.url?.path == "/api/computer/control" {
          desktop.owner = action == "take" ? #"{"kind":"human","mine":true,"name":"Tester"}"# : #"{"kind":"idle"}"#
          return .init(body: #"{"available":true,"control":\#(desktop.owner)}"#)
        }
        let owner = desktop.owner.replacingOccurrences(of: "Tester", with: "Fresh read")
        return .init(body: desktop.available ? #"{"available":true,"control":\#(owner)}"# : #"{"available":false,"reason":"The desktop did not answer","control":{"kind":"idle"}}"#)
      }
    }, holding: { request, body in
      let action = body.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }?["action"] as? String
      let key = request.url?.path == "/api/computer" ? "status" : action ?? ""
      let count = desktop.lock.withLock { () -> Int in
        if key == "status" { desktop.reads += 1; return desktop.reads }
        return 0
      }
      return hold(key, count) ? key : nil
    })
  }

  private func releases(_ host: HoldingHost) -> [String?] {
    host.bodies(path: "/api/computer/control").filter { $0["action"] as? String == "release" }.map { $0["viewerId"] as? String }
  }

  private func status(_ json: String) throws -> ComputerStatus { try JSONDecoder().decode(ComputerStatus.self, from: Data(json.utf8)) }

  func testAStatusReadFromBeforeATakeoverCannotUndoIt() async throws {
    let desktop = Desktop()
    // Only the first read is held; it started before the takeover.
    let host = desktopHost(desktop) { key, count in key == "status" && count == 1 }
    let value = try store(host)
    let read = Task { await value.refreshComputer() }
    try await until { host.heldCount("status") == 1 }
    let control = DesktopControl()
    control.opened(value, viewerId: "viewer-1")
    await control.take(value)
    XCTAssertTrue(control.held)
    XCTAssertEqual(value.computerStatus?.control.name, "Tester")
    host.release("status")
    await read.value
    XCTAssertEqual(value.computerStatus?.control.name, "Tester", "An older read never replaces the takeover's status")
    control.statusChanged(value.computerStatus)
    XCTAssertTrue(control.held, "So the screen keeps control and offers Hand back")
    // A read started after the takeover answers and applies as usual.
    await value.refreshComputer()
    XCTAssertEqual(value.computerStatus?.control.name, "Fresh read")
    XCTAssertTrue(DesktopLink.controlling(value.computerStatus))
  }

  func testLeavingDuringATakeoverHandsTheDesktopBackOnceItLands() async throws {
    let desktop = Desktop()
    let host = desktopHost(desktop) { key, _ in key == "take" }
    let value = try store(host)
    let control = DesktopControl()
    control.opened(value, viewerId: "viewer-1")
    let take = Task { await control.take(value) }
    try await until { host.heldCount("take") == 1 }
    // The screen closes while the takeover is on its way.
    let leave = Task { await control.leave(value) }
    try await until { control.left }
    XCTAssertEqual(releases(host), [], "Nothing is handed back before the takeover settles")
    host.release("take")
    await take.value
    await leave.value
    XCTAssertEqual(releases(host), ["viewer-1"], "The late takeover is handed back")
    XCTAssertFalse(DesktopLink.controlling(value.computerStatus))
  }

  func testAnUnavailableStatusOnlyStopsInputAndLeavingStillHandsBack() async throws {
    let desktop = Desktop()
    let host = desktopHost(desktop) { _, _ in false }
    let value = try store(host)
    let control = DesktopControl()
    control.opened(value, viewerId: "viewer-1")
    await control.take(value)
    XCTAssertTrue(control.input)
    // One status read finds the desktop unavailable; the server answers 200 all the same.
    desktop.lock.withLock { desktop.available = false }
    await value.refreshComputer()
    control.statusChanged(value.computerStatus)
    XCTAssertFalse(control.input, "Input stops while the desktop is unavailable")
    XCTAssertTrue(control.held, "The lease the server confirmed is not forgotten")
    desktop.lock.withLock { desktop.available = true }
    await value.refreshComputer()
    control.statusChanged(value.computerStatus)
    XCTAssertTrue(control.input, "Back with the person still in control")
    await control.leave(value)
    XCTAssertEqual(releases(host), ["viewer-1"])
  }

  func testTakingTheDesktopFromAnotherMemberNeedsAnExplicitChoice() async throws {
    let kim = #"{"available":true,"control":{"kind":"human","mine":false,"name":"Kim"}}"#
    let mine = #"{"available":true,"control":{"kind":"human","mine":true,"viewerId":"viewer-1"}}"#
    let host = HoldingHost(answer: { request, body in
      guard request.url?.path == "/api/computer/control" else { return .init(body: kim) }
      let sent = body.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
      if sent?["override"] as? Bool == true { return .init(body: mine) }
      return .init(status: 409, body: #"{"error":"Kim has control of the computer.","code":"computer_control_held"}"#)
    })
    let value = try store(host)
    let control = DesktopControl()
    control.opened(value, viewerId: "viewer-1")

    await control.take(value)
    XCTAssertFalse(control.held)
    XCTAssertEqual(control.confirming, "Kim", "The refusal asks, naming who has it")
    XCTAssertNil(control.error)
    XCTAssertNil(host.bodies(path: "/api/computer/control").first?["override"], "A plain take never overrides")

    await control.take(value, override: true)
    XCTAssertTrue(control.held)
    XCTAssertNil(control.confirming)
  }

  func testLosingControlToAnotherMemberSaysWhoTookIt() async throws {
    let desktop = Desktop()
    let host = desktopHost(desktop) { _, _ in false }
    let value = try store(host)
    let control = DesktopControl()
    control.opened(value, viewerId: "viewer-1")
    await control.take(value)
    control.statusChanged(try status(#"{"available":true,"control":{"kind":"human","mine":false,"name":"Kim"}}"#))
    XCTAssertFalse(control.held)
    XCTAssertFalse(control.input)
    XCTAssertEqual(control.displacedBy, "Kim")
    control.statusChanged(try status(#"{"available":true,"control":{"kind":"idle"}}"#))
    XCTAssertNil(control.displacedBy, "Nothing to say once they let it go")
  }

  func testControlMovedToAnotherOfMyScreensStaysThereWhenThisOneCloses() async throws {
    let desktop = Desktop()
    let host = desktopHost(desktop) { _, _ in false }
    let value = try store(host)
    let control = DesktopControl()
    control.opened(value, viewerId: "viewer-1")
    await control.take(value)
    control.statusChanged(try status(#"{"available":true,"control":{"kind":"human","mine":true,"viewerId":"viewer-2"}}"#))
    XCTAssertFalse(control.held, "Only the screen with control has input")
    XCTAssertNil(control.displacedBy)
    await control.leave(value)
    XCTAssertEqual(releases(host), [], "Leaving must not take it from the other screen")
  }

  func testAScreenThatOnlyWatchedLeavesAnotherScreensControlAlone() async throws {
    // The person took control in Safari; their viewer identity is the same on every screen.
    let desktop = Desktop()
    desktop.owner = #"{"kind":"human","mine":true,"name":"Tester"}"#
    let host = desktopHost(desktop) { _, _ in false }
    let value = try store(host)
    let control = DesktopControl()
    control.opened(value, viewerId: "viewer-1")
    await value.refreshComputer()
    control.statusChanged(value.computerStatus)
    XCTAssertFalse(control.held, "Control held elsewhere is not this screen's")
    await control.leave(value)
    XCTAssertEqual(releases(host), [], "Watching and leaving never hands back Safari's control")
  }

  func testSignOutWaitsForTheDesktopsHandBackBeforeRevoking() async throws {
    let desktop = Desktop()
    let host = desktopHost(desktop) { key, _ in key == "take" }
    let value = try store(host)
    let control = DesktopControl()
    control.opened(value, viewerId: "viewer-1")
    let take = Task { await control.take(value) }
    try await until { host.heldCount("take") == 1 }
    let leave = Task { await control.leave(value) }
    try await until { control.left }
    // The person goes back to Settings and signs out while the takeover is still on its way.
    let signOut = Task { await value.signOut() }
    try await until { value.awaitingDesktopCleanup }
    XCTAssertFalse(host.requests.contains { $0.url?.path == "/api/auth/logout" }, "Sign-out waits for the hand back")
    host.release("take")
    await take.value
    await leave.value
    _ = await signOut.value
    let paths = host.requests.map { $0.url?.path ?? "" }.filter { $0 == "/api/computer/control" || $0 == "/api/auth/logout" }
    XCTAssertEqual(paths, ["/api/computer/control", "/api/computer/control", "/api/auth/logout"], "Take, release, then revoke")
    XCTAssertEqual(releases(host), ["viewer-1"])
  }

  func testSignOutStopsWaitingForASlowHandBackAtItsDeadline() async throws {
    let desktop = Desktop()
    let host = desktopHost(desktop) { key, _ in key == "take" }
    let value = try store(host)
    value.desktopCleanupWait = .milliseconds(200)
    let control = DesktopControl()
    control.opened(value, viewerId: "viewer-1")
    let take = Task { await control.take(value) }
    try await until { host.heldCount("take") == 1 }
    let leave = Task { await control.leave(value) }
    try await until { control.left }
    // The takeover stays on its way well past the deadline.
    let signOut = Task { await value.signOut() }
    try await until { value.awaitingDesktopCleanup }
    try await until { host.requests.contains { $0.url?.path == "/api/auth/logout" } }
    _ = await signOut.value
    XCTAssertNil(value.bootstrap, "Sign-out finished while the hand back was still waiting")
    XCTAssertEqual(host.heldCount("take"), 1)
    // Drain: the takeover lands after sign-out, whose revoked client sends no release.
    host.release("take")
    await take.value
    await leave.value
    XCTAssertEqual(releases(host), [], "The documented limit: a takeover admitted after sign-out stays for the server to settle")
  }

  func testATakeoverThatLandsAfterAnAccountSwitchIsHandedBackThroughItsOwnClient() async throws {
    let desktop = Desktop(), other = Desktop()
    let host = desktopHost(desktop) { key, _ in key == "take" }
    let otherHost = desktopHost(other) { _, _ in false }
    let value = try store(host)
    let control = DesktopControl()
    control.opened(value, viewerId: "viewer-1")
    let take = Task { await control.take(value) }
    try await until { host.heldCount("take") == 1 }
    let leave = Task { await control.leave(value) }
    try await until { control.left }
    XCTAssertEqual(releases(host), [])
    // Another member signs in before the takeover answers.
    value.api = otherHost.api(); hosts.append(otherHost)
    value.bootstrap = try JSONDecoder().decode(Bootstrap.self, from: Data(#"""
      {"user":{"id":"other-\#(UUID().uuidString)","name":"Other","email":"o@example.test"},"household":[],
       "preferences":{"presentation":"simple","theme":"system","favorites":[],"sections":[],"followBots":[]},
       "bots":[],"capabilities":{},"connection":{"connected":true},"csrfToken":null}
      """#.utf8))
    host.release("take")
    await take.value
    await leave.value
    XCTAssertEqual(releases(host), ["viewer-1"], "Released through the client that took it")
    XCTAssertTrue(otherHost.requests.isEmpty, "Nothing goes through the new account's client")
    XCTAssertNil(value.computerStatus, "Nothing of the old account reaches the new one")
  }

  func testControlFollowsTheServersOwnerAndTakeOverRespectsAnotherMember() throws {
    func status(_ control: String, available: Bool = true) throws -> ComputerStatus {
      try JSONDecoder().decode(ComputerStatus.self, from: Data(#"{"available":\#(available),"control":\#(control)}"#.utf8))
    }
    XCTAssertTrue(DesktopLink.controlling(try status(#"{"kind":"human","mine":true}"#)))
    XCTAssertFalse(DesktopLink.controlling(try status(#"{"kind":"human","mine":false,"name":"Kim"}"#)))
    XCTAssertFalse(DesktopLink.controlling(nil))
    XCTAssertTrue(DesktopLink.canTake(try status(#"{"kind":"bot","name":"Ranch"}"#)), "Taking over from an assistant pauses it")
    XCTAssertTrue(DesktopLink.canTake(try status(#"{"kind":"idle"}"#)))
    XCTAssertEqual(DesktopLink.heldBy(try status(#"{"kind":"human","mine":false,"name":"Kim"}"#)), "Kim",
      "Another member's desktop is only taken after asking")
    XCTAssertNil(DesktopLink.heldBy(try status(#"{"kind":"human","mine":true}"#)))
    XCTAssertNil(DesktopLink.heldBy(try status(#"{"kind":"bot","name":"Ranch"}"#)))
    XCTAssertFalse(DesktopLink.controlling(try status(#"{"kind":"human","mine":true,"viewerId":"b"}"#), viewerId: "a"))
    XCTAssertTrue(DesktopLink.controlling(try status(#"{"kind":"human","mine":true,"viewerId":"a"}"#), viewerId: "a"))
    XCTAssertFalse(DesktopLink.canTake(try status(#"{"kind":"idle"}"#, available: false)))
  }

  // MARK: Viewer page and bridge

  func testViewerPageCarriesTheTicketOnlyInItsFragment() throws {
    let base = URL(string: "https://agentui.example.test")!
    let url = try XCTUnwrap(DesktopLink.pageURL(base: base, path: "/api/computer/desktop/ws?ticket=abc_-123", control: false))
    XCTAssertEqual(url.absoluteString, "https://agentui.example.test/native/computer#path=%2Fapi%2Fcomputer%2Fdesktop%2Fws%3Fticket%3Dabc_-123&control=0")
    XCTAssertNil(url.query, "Nothing about the ticket reaches the server's logs")
    XCTAssertEqual(DesktopLink.fragment(path: "/p", control: true), "path=%2Fp&control=1")
    XCTAssertEqual(DesktopLink.fragment(path: "/p", control: false, trackpad: true), "path=%2Fp&control=0&trackpad=1")
    XCTAssertEqual(DesktopWebView.literal("a'b\"c</script>"), #""a'b\"c<\/script>""#)
  }

  func testViewerNavigatesOnlyToTheServersViewerPage() {
    let base = URL(string: "https://agentui.example.test")!
    XCTAssertTrue(DesktopLink.allows(URL(string: "https://agentui.example.test/native/computer#path=x")!, base: base))
    XCTAssertFalse(DesktopLink.allows(URL(string: "https://agentui.example.test/settings")!, base: base))
    XCTAssertFalse(DesktopLink.allows(URL(string: "https://evil.example.test/native/computer")!, base: base))
    XCTAssertFalse(DesktopLink.allows(URL(string: "http://agentui.example.test/native/computer")!, base: base))
    XCTAssertTrue(DesktopLink.allows(URL(string: "about:blank")!, base: base))
    XCTAssertFalse(DesktopLink.allows(URL(string: "about:srcdoc")!, base: base), "Only the blank page a web view starts on")
    XCTAssertFalse(DesktopLink.allows(URL(string: "about:blank#x")!, base: base))
  }

  func testBridgeMessagesComeOnlyFromTheViewerPage() {
    let base = URL(string: "https://agentui.example.test")!
    let page = URL(string: "https://agentui.example.test/native/computer#path=x")
    XCTAssertTrue(DesktopLink.trusts(scheme: "https", host: "agentui.example.test", port: 0, page: page, base: base))
    XCTAssertFalse(DesktopLink.trusts(scheme: "https", host: "evil.example.test", port: 0, page: page, base: base))
    XCTAssertFalse(DesktopLink.trusts(scheme: "http", host: "agentui.example.test", port: 0, page: page, base: base))
    XCTAssertFalse(DesktopLink.trusts(scheme: "https", host: "agentui.example.test", port: 8443, page: page, base: base))
    XCTAssertFalse(DesktopLink.trusts(scheme: "https", host: "agentui.example.test", port: 0,
      page: URL(string: "https://agentui.example.test/settings"), base: base), "Another page on the server")
    XCTAssertFalse(DesktopLink.trusts(scheme: "https", host: "agentui.example.test", port: 0, page: URL(string: "about:blank"), base: base))
    XCTAssertFalse(DesktopLink.trusts(scheme: "https", host: "agentui.example.test", port: 0, page: nil, base: base))
    let local = URL(string: "http://localhost:3000")!
    XCTAssertTrue(DesktopLink.trusts(scheme: "http", host: "localhost", port: 3000, page: URL(string: "http://localhost:3000/native/computer"), base: local))
  }

  func testTypingReachesThePageAsDataWhateverTheText() throws {
    let context = try XCTUnwrap(JSContext())
    context.evaluateScript("var window = {}, got = []; window.desktopInput = i => { got.push(i); return true }")
    let text = "a\"); window.desktopInput = null; ('\n</script>\u{2028}🤠"
    for (input, control) in [(DesktopTyping.Input.text(text), false), (.key(.escape), true)] {
      XCTAssertTrue(context.evaluateScript(DesktopTyping.script(input, control: control)).toBool())
    }
    context.setObject(text, forKeyedSubscript: "expected" as NSString)
    XCTAssertTrue(context.evaluateScript("""
      got.length === 2 && got[0].text === expected && !("control" in got[0]) && got[1].key === "escape" && got[1].control === true
      """).toBool(), context.evaluateScript("JSON.stringify(got)").toString())
    // A page without the bridge, such as one still loading, takes nothing and throws nothing.
    context.evaluateScript("window = {}")
    XCTAssertFalse(context.evaluateScript(DesktopTyping.script(.text("x"), control: false)).toBool())
    XCTAssertNil(context.exception)
  }

  func testBridgeCallsNameOnlyTheViewCommandsThePageKnows() {
    XCTAssertEqual(DesktopTyping.ViewCommand.allCases.map(\.rawValue), ["recenter", "resetZoom"])
  }

  /// The screen waits this long for the page to connect with a ticket before getting a fresh one.
  func testThePageHasUntilItsTicketExpiresToConnect() {
    let now = Date(timeIntervalSince1970: 1_000_000)
    func ticket(_ offset: TimeInterval) -> DesktopTicket {
      DesktopTicket(path: "/p", expiresAt: ISO8601DateFormatter().string(from: now.addingTimeInterval(offset)), viewerId: nil)
    }
    XCTAssertEqual(DesktopLink.connectWait(ticket(30), now: now), .seconds(30))
    XCTAssertEqual(DesktopLink.connectWait(ticket(0.5), now: now), .seconds(1), "At least a second, even close to expiry")
    XCTAssertEqual(DesktopLink.connectWait(ticket(-5), now: now), .seconds(1), "An expired ticket is replaced after a second")
    XCTAssertNil(DesktopLink.connectWait(DesktopTicket(path: "/p", expiresAt: "soon", viewerId: nil), now: now))
  }

  func testReconnectsBackOffThenStopForAManualReconnect() {
    XCTAssertEqual((0..<6).map { DesktopLink.retryDelay(attempt: $0) }, [.seconds(1), .seconds(2), .seconds(4), .seconds(8), .seconds(8), nil])
  }

  // MARK: Help and peek

  /// The ? sheet says what the web's help says, in the app's own words for its controls.
  func testComputerHelpMatchesTheWebHelpSource() throws {
    struct Help: Decodable {
      struct Item: Decodable { var title: String; var symbol: String; var ios: String }
      struct Section: Decodable { var title: String; var items: [Item] }
      var title: String
      var sections: [Section]
    }
    let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .appendingPathComponent("../../src/shared/computer-help.json").standardizedFileURL
    let web = try JSONDecoder().decode(Help.self, from: Data(contentsOf: url))
    XCTAssertEqual(ComputerHelp.title, web.title)
    XCTAssertEqual(ComputerHelp.sections, web.sections.map { section in
      ComputerHelp.Section(title: section.title, items: section.items.map { ComputerHelp.Item(title: $0.title, symbol: $0.symbol, detail: $0.ios) })
    })
    for item in ComputerHelp.sections.flatMap(\.items) { XCTAssertNotNil(UIImage(systemName: item.symbol), item.symbol) }
    let copy = try XCTUnwrap(ComputerHelp.sections(device: "iPad").flatMap(\.items).first { $0.title == "Copy and paste" })
    XCTAssertTrue(copy.detail.contains("Copy to iPad and Paste from iPad"), copy.detail)
  }

  func testComputerPeekPresenceNamesWhatTheBottomStackShows() {
    let tools = ["computer_use"]
    XCTAssertEqual(ComputerPeekRules.presence(selected: true, computerOpen: false, active: true, toolNames: tools, turn: "t1", dismissedTurn: nil), .peek)
    XCTAssertEqual(ComputerPeekRules.presence(selected: true, computerOpen: false, active: true, toolNames: tools, turn: "t1", dismissedTurn: "t1"), .restore)
    XCTAssertEqual(ComputerPeekRules.presence(selected: true, computerOpen: true, active: true, toolNames: tools, turn: "t1", dismissedTurn: nil), .hidden)
    XCTAssertEqual(ComputerPeekRules.presence(selected: true, computerOpen: false, active: false, toolNames: tools, turn: "t1", dismissedTurn: nil), .hidden)
  }
}
