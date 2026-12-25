import AuthenticationServices
import JavaScriptCore
import SwiftUI
import WebKit
import XCTest

@testable import AgentInterface

/// The system terminal in the app: the link and trust rules, which screen the status calls for, the
/// bridge script, the confirmation call and the assistant's terminal request.
@MainActor final class TerminalTests: XCTestCase {
  private let base = URL(string: "https://agentui.example.test")!
  private let ticket = String(repeating: "Ab-_0", count: 8) + "xyz"  // 43 characters
  private var path: String { "/api/computer/terminal/ws?ticket=\(ticket)" }
  private func status(_ terminal: String?) throws -> ComputerStatus {
    let extra = terminal.map { #","terminal":\#($0)"# } ?? ""
    return try JSONDecoder().decode(ComputerStatus.self, from: Data(#"{"available":true,"control":{"kind":"idle"}\#(extra)}"#.utf8))
  }

  // MARK: Link and trust rules

  func testOnlyATerminalSocketWithAWellFormedTicketReachesThePage() {
    XCTAssertEqual(ticket.count, 43)
    XCTAssertTrue(TerminalLink.validPath(path))
    for bad in [
      "", "/api/computer/desktop/ws?ticket=\(ticket)", "/api/computer/terminal/ws", "/api/computer/terminal/ws?ticket=",
      "/api/computer/terminal/ws?ticket=\(ticket.dropLast())", "/api/computer/terminal/ws?ticket=\(ticket)x",
      "/api/computer/terminal/ws?ticket=\(ticket.dropLast())%", "/api/computer/terminal/ws?ticket=\(ticket.dropLast())+",
      "/api/computer/terminal/ws?ticket=\(ticket.dropLast())é", "https://evil.example.test/api/computer/terminal/ws?ticket=\(ticket)",
      " /api/computer/terminal/ws?ticket=\(ticket)", "/api/computer/terminal/ws?ticket=\(ticket)&x=1",
    ] { XCTAssertFalse(TerminalLink.validPath(bad), bad) }
    XCTAssertNil(TerminalLink.pageURL(base: base, path: "/api/computer/terminal/ws?ticket=short"), "A bad ticket never becomes a page address")
  }
  func testThePageAddressKeepsTheTicketInTheFragment() throws {
    let url = try XCTUnwrap(TerminalLink.pageURL(base: base, path: path))
    XCTAssertEqual(url.path, "/native/terminal"); XCTAssertNil(url.query)
    XCTAssertEqual(url.fragment, "path=%2Fapi%2Fcomputer%2Fterminal%2Fws%3Fticket%3D\(ticket)")
    XCTAssertFalse(url.absoluteString.contains("?"), "Nothing the server logs carries the ticket")
  }
  func testOnlyTheTerminalPageLoadsAndSpeaks() {
    XCTAssertTrue(TerminalLink.allows(URL(string: "https://agentui.example.test/native/terminal#path=x")!, base: base))
    XCTAssertFalse(TerminalLink.allows(URL(string: "https://agentui.example.test/native/computer")!, base: base), "The desktop page is not the terminal")
    XCTAssertFalse(TerminalLink.allows(URL(string: "https://agentui.example.test/")!, base: base))
    XCTAssertFalse(TerminalLink.allows(URL(string: "https://evil.example.test/native/terminal")!, base: base))
    XCTAssertFalse(TerminalLink.allows(URL(string: "http://agentui.example.test/native/terminal")!, base: base))
    XCTAssertTrue(TerminalLink.allows(URL(string: "about:blank")!, base: base))
    XCTAssertFalse(TerminalLink.allows(URL(string: "about:srcdoc")!, base: base))
    let page = URL(string: "https://agentui.example.test/native/terminal")
    XCTAssertTrue(TerminalLink.trusts(scheme: "https", host: "agentui.example.test", port: 0, page: page, base: base))
    XCTAssertFalse(TerminalLink.trusts(scheme: "https", host: "evil.example.test", port: 0, page: page, base: base))
    XCTAssertFalse(TerminalLink.trusts(scheme: "http", host: "agentui.example.test", port: 0, page: page, base: base))
    XCTAssertFalse(TerminalLink.trusts(scheme: "https", host: "agentui.example.test", port: 8443, page: page, base: base))
    XCTAssertFalse(TerminalLink.trusts(scheme: "https", host: "agentui.example.test", port: 0, page: nil, base: base))
    XCTAssertFalse(TerminalLink.trusts(scheme: "https", host: "agentui.example.test", port: 0, page: URL(string: "https://agentui.example.test/native/computer"), base: base),
      "A message from the desktop page is not the terminal's")
    XCTAssertFalse(TerminalLink.trusts(scheme: "https", host: "agentui.example.test", port: 0, page: URL(string: "about:blank"), base: base))
  }
  func testPageMessagesBecomeEventsAndMalformedOnesAreNothing() {
    typealias Coordinator = TerminalWebView.Coordinator
    XCTAssertEqual(Coordinator.event(type: "connected", body: [:]), .connected)
    XCTAssertEqual(Coordinator.event(type: "disconnected", body: ["reason": "lost"]), .disconnected("lost"))
    XCTAssertEqual(Coordinator.event(type: "failed", body: ["reason": "invalid_ticket"]), .failed("invalid_ticket"))
    XCTAssertEqual(Coordinator.event(type: "ended", body: [:]), .ended)
    XCTAssertEqual(Coordinator.event(type: "focus", body: [:]), .focus)
    XCTAssertEqual(Coordinator.event(type: "error", body: ["message": "The terminal is being maintained."]), .error("The terminal is being maintained."))
    XCTAssertNil(Coordinator.event(type: "error", body: ["message": 7]), "An error without text has nothing to show")
    XCTAssertNil(Coordinator.event(type: "zoom", body: [:]), "The desktop's messages mean nothing here")
  }

  // MARK: Which screen

  func testTheStatusDecidesWhetherToWaitRefuseConfirmOrOpen() throws {
    func step(_ terminal: String?, reauthenticate: Bool = false, confirmedHere: Bool = false) throws -> TerminalLink.Step {
      TerminalLink.step(try status(terminal), reauthenticate: reauthenticate, confirmedHere: confirmedHere)
    }
    XCTAssertEqual(try step(nil), .unavailable(TerminalLink.unavailableReason), "A server without the terminal field")
    XCTAssertEqual(TerminalLink.step(nil, reauthenticate: false, confirmedHere: false), .checking)
    XCTAssertEqual(try step(#"{"available":false,"target":"","reason":"The system terminal is limited to household administrators."}"#),
      .unavailable("The system terminal is limited to household administrators."))
    XCTAssertEqual(try step(#"{"available":false,"target":""}"#), .unavailable(TerminalLink.unavailableReason))
    XCTAssertEqual(try step(#"{"available":false,"target":"","reason":""}"#), .unavailable(TerminalLink.unavailableReason))
    XCTAssertEqual(try step(#"{"available":true,"target":"a@b","confirmationRequired":true}"#), .confirm)
    XCTAssertEqual(try step(#"{"available":true,"target":"a@b","confirmationRequired":true}"#, confirmedHere: true), .shell,
      "A status read from before the confirmation cannot undo it")
    XCTAssertEqual(try step(#"{"available":true,"target":"a@b"}"#), .shell)
    XCTAssertEqual(try step(#"{"available":true,"target":"a@b"}"#, reauthenticate: true, confirmedHere: true), .confirm,
      "The server's own 401 wins over what this screen remembers")
    XCTAssertEqual(try step(#"{"available":false,"target":"","reason":"Off"}"#, reauthenticate: true), .unavailable("Off"))
  }
  func testTerminalStatusDecodesWithEveryFieldOptional() throws {
    let terminal = try XCTUnwrap(try status(#"{"available":true}"#).terminal)
    XCTAssertEqual(terminal, ComputerStatus.Terminal(available: true))
    XCTAssertNil(try status(nil).terminal, "Older servers send none")
    XCTAssertEqual(try status(#"{"available":true,"target":"x@y","confirmationRequired":true}"#).terminal,
      ComputerStatus.Terminal(available: true, target: "x@y", confirmationRequired: true))
  }
  @MainActor func testARefusedSaveConfirmsThePersonAndRunsOnceMore() async throws {
    let refused = APIError(message: "Confirm it's you", status: 401, code: "reauthentication_required")
    var confirmations = 0, attempts = 0
    let value = try await TerminalLink.retrying(confirm: { confirmations += 1 }) { () -> String in
      attempts += 1
      if attempts == 1 { throw refused }
      return "saved"
    }
    XCTAssertEqual(value, "saved")
    XCTAssertEqual([confirmations, attempts], [1, 2])

    attempts = 0; confirmations = 0
    let closed = ASWebAuthenticationSessionError(.canceledLogin)
    for (failure, confirm) in [(refused, { throw closed }), (APIError(message: "No", status: 403, code: nil), { confirmations += 1 })] as [(APIError, () async throws -> Void)] {
      do {
        _ = try await TerminalLink.retrying(confirm: confirm) { () -> String in attempts += 1; throw failure }
        XCTFail("The refusal should reach the screen")
      } catch { XCTAssertEqual((error as? APIError)?.status, failure.status) }
    }
    XCTAssertEqual(attempts, 2, "Neither a closed sign-in nor another refusal runs the work again")
    XCTAssertEqual(confirmations, 0, "Only a lapsed confirmation asks")
  }
  func testOnlyAReauthenticationRefusalSendsThePersonToConfirm() {
    func failure(_ status: Int, _ code: String?) -> APIError { APIError(message: "m", status: status, code: code) }
    XCTAssertTrue(TerminalLink.needsConfirmation(failure(401, "reauthentication_required")))
    XCTAssertFalse(TerminalLink.needsConfirmation(failure(401, "session_expired")), "A lost sign-in is not a lapsed confirmation")
    XCTAssertFalse(TerminalLink.needsConfirmation(failure(403, "reauthentication_required")))
    XCTAssertFalse(TerminalLink.needsConfirmation(URLError(.notConnectedToInternet)))
    XCTAssertTrue(TerminalLink.retryable(URLError(.notConnectedToInternet)))
    XCTAssertTrue(TerminalLink.retryable(failure(503, nil))); XCTAssertTrue(TerminalLink.retryable(failure(429, nil)))
    XCTAssertFalse(TerminalLink.retryable(failure(409, nil)), "A terminal that is not installed stays so on a retry")
    XCTAssertFalse(TerminalLink.retryable(failure(403, nil)))
  }

  // MARK: The shared keyboard

  func testTheTerminalBridgeGetsTheSameKeysAsData() throws {
    let context = try XCTUnwrap(JSContext())
    context.evaluateScript("var window = {}, got = []; window.terminalInput = i => { got.push(i); return true }; window.desktopInput = () => { throw 'wrong bridge' }")
    let text = "a\"); window.terminalInput = null; ('\n</script>\u{2028}🤠"
    for (input, control) in [(DesktopTyping.Input.text(text), false), (.key(.escape), true), (.text("c"), true)] {
      XCTAssertTrue(context.evaluateScript(DesktopTyping.script(input, control: control, bridge: .terminal)).toBool())
    }
    context.setObject(text, forKeyedSubscript: "expected" as NSString)
    XCTAssertTrue(context.evaluateScript("""
      got.length === 3 && got[0].text === expected && !("control" in got[0]) && got[1].key === "escape" && got[1].control === true
        && got[2].text === "c" && got[2].control === true
      """).toBool(), context.evaluateScript("JSON.stringify(got)").toString())
    XCTAssertNil(context.exception)
    // A page that has not loaded its bridge takes nothing and throws nothing.
    context.evaluateScript("window = {}")
    XCTAssertFalse(context.evaluateScript(DesktopTyping.script(.text("x"), control: false, bridge: .terminal)).toBool())
    XCTAssertNil(context.exception)
  }
  func testAShellGetsReturnAsTheEnterKeyButTheDesktopKeepsItsText() throws {
    let context = try XCTUnwrap(JSContext())
    context.evaluateScript("var window = {}, got = []; window.terminalInput = i => { got.push(i); return true }; window.desktopInput = i => { got.push(i); return true }")
    for newline in ["\n", "\r"] { context.evaluateScript(DesktopTyping.script(.text(newline), control: false, bridge: .terminal)) }
    context.evaluateScript(DesktopTyping.script(.text("ls\n"), control: false, bridge: .terminal))
    context.evaluateScript(DesktopTyping.script(.text("\n"), control: false, bridge: .desktop))
    XCTAssertEqual(context.evaluateScript("JSON.stringify(got)").toString(),
      #"[{"key":"enter"},{"key":"enter"},{"text":"ls\n"},{"text":"\n"}]"#)
  }
  func testBothBridgesNameTheirOwnFunctions() {
    XCTAssertEqual(DesktopTyping.Bridge.desktop.inputFunction, "desktopInput"); XCTAssertEqual(DesktopTyping.Bridge.desktop.pasteFunction, "desktopPaste")
    XCTAssertEqual(DesktopTyping.Bridge.terminal.inputFunction, "terminalInput"); XCTAssertEqual(DesktopTyping.Bridge.terminal.pasteFunction, "terminalPaste")
    XCTAssertTrue(DesktopTyping.script(.key(.tab), control: false).hasPrefix("window.desktopInput"), "The desktop stays the default")
    // Every key the accessory row can send is one the terminal page's table knows.
    XCTAssertEqual(DesktopTyping.Key.allCases.map(\.rawValue),
      ["enter", "tab", "backspace", "escape", "delete", "left", "up", "right", "down", "home", "end", "pageUp", "pageDown"])
  }

  // MARK: Confirming it's you

  func testConfirmingSendsTheCodeWithItsProofUnderThisDevicesToken() async throws {
    let server = FakeServer()
    server.reply = .init(status: 200, body: #"{"confirmedAt":"2026-11-07T12:00:00.000Z"}"#)
    let store = AppStore(); let api = server.api(token: "device-token"); store.api = api
    let pkce = try PKCE()
    try await store.redeemConfirmation(code: "one-time-code", pkce: pkce, through: api)
    let request = try XCTUnwrap(server.lastRequest)
    XCTAssertEqual(request.url?.path, "/api/auth/native/confirm"); XCTAssertEqual(request.httpMethod, "POST")
    XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer device-token")
    XCTAssertEqual(try server.lastJSON() as? [String: String], ["code": "one-time-code", "state": pkce.state, "codeVerifier": pkce.verifier])
  }
  func testAConfirmationTheServerRefusesSaysWhy() async throws {
    let server = FakeServer()
    for (status, body, message) in [
      (403, #"{"error":"Use the same Google account you signed in with."}"#, "Use the same Google account you signed in with."),
      (401, #"{"error":"That confirmation is too old. Try again."}"#, "That confirmation is too old. Try again."),
    ] {
      server.reply = .init(status: status, body: body)
      let store = AppStore(); let api = server.api(); store.api = api
      do { try await store.redeemConfirmation(code: "c", pkce: try PKCE(), through: api); XCTFail("The refusal reaches the screen") }
      catch { XCTAssertEqual(TerminalView.confirmMessage(error), message) }
    }
    XCTAssertNil(TerminalView.confirmMessage(ASWebAuthenticationSessionError(.canceledLogin)), "Closing the browser is not an error to show")
  }
  func testOnlyOneVisibleLineIsEverPastedAtThePrompt() {
    XCTAssertEqual(TerminalLink.pasteable("sudo tailscale up --ssh"), "sudo tailscale up --ssh")
    XCTAssertEqual(TerminalLink.pasteable("echo 'héllo 🤠'"), "echo 'héllo 🤠'")
    for refused in [
      nil, "", "   ", "ls\nrm -rf ~", "ls\r", "ls\u{1B}[2J", "ls\u{7}", "ls\ttab", "ls\u{200B}", "ls\u{202E}gnp.exe", "ls\u{2028}x", "ls\u{2029}x", "ls\u{0}", "ls\u{7F}",
    ] { XCTAssertNil(TerminalLink.pasteable(refused), String(describing: refused)) }
  }
  func testATicketDecodesWithItsShellSessionAndWaitsOutItsLife() throws {
    let ended = try JSONDecoder().decode(TerminalTicket.self, from: Data(#"{"path":"/p","expiresAt":"2026-11-07T12:00:30.000Z","sessionId":"abc","target":"u@h"}"#.utf8))
    XCTAssertEqual(ended.sessionId, "abc"); XCTAssertEqual(ended.target, "u@h")
    XCTAssertNil(try JSONDecoder().decode(TerminalTicket.self, from: Data(#"{"path":"/p","expiresAt":"x"}"#.utf8)).sessionId)
    let now = try XCTUnwrap(ServerDate.parse("2026-11-07T12:00:00Z"))
    XCTAssertEqual(DesktopLink.connectWait(expiresAt: "2026-11-07T12:00:30Z", now: now), .seconds(30))
    XCTAssertNil(DesktopLink.connectWait(expiresAt: "soon", now: Date()))
  }

  func testWebContentProcessTerminationResetsDesktopTerminalAndRetriesInline() {
    let webView = WKWebView()

    var desktopEvents: [DesktopWebView.Event] = []
    let desktop = DesktopWebView(base: base, path: "/api/computer/desktop/ws?ticket=\(ticket)", control: false, trackpad: false,
      typing: DesktopTyping(bridge: .desktop)) { desktopEvents.append($0) }
    let desktopCoordinator = desktop.makeCoordinator()
    desktopCoordinator.loaded = true
    desktopCoordinator.loading = true
    desktopCoordinator.applied = "path=old"
    desktopCoordinator.webViewWebContentProcessDidTerminate(webView)
    XCTAssertFalse(desktopCoordinator.loaded)
    XCTAssertFalse(desktopCoordinator.loading)
    XCTAssertNil(desktopCoordinator.applied)
    XCTAssertEqual(desktopEvents, [.disconnected(nil)])

    var terminalEvents: [TerminalWebView.Event] = []
    let terminal = TerminalWebView(base: base, path: path, typing: DesktopTyping(bridge: .terminal)) { terminalEvents.append($0) }
    let terminalCoordinator = terminal.makeCoordinator()
    terminalCoordinator.loaded = true
    terminalCoordinator.loading = true
    terminalCoordinator.applied = "path=old"
    terminalCoordinator.webViewWebContentProcessDidTerminate(webView)
    XCTAssertFalse(terminalCoordinator.loaded)
    XCTAssertFalse(terminalCoordinator.loading)
    XCTAssertNil(terminalCoordinator.applied)
    XCTAssertEqual(terminalEvents, [.disconnected(nil)])

    var failed = false
    let doc = InlineDocument(version: 1, title: "Chart", html: "<p>Hello</p>")
    let inline = InlineWebView(document: doc, dark: false, failed: Binding(get: { failed }, set: { failed = $0 }))
    let inlineCoordinator = inline.makeCoordinator()
    inlineCoordinator.webViewWebContentProcessDidTerminate(webView)
    XCTAssertFalse(failed, "First termination reloads the inline view instead of failing immediately")
    XCTAssertTrue(inlineCoordinator.terminatedWithoutLoad)
    inlineCoordinator.webView(webView, didFinish: nil)
    XCTAssertFalse(inlineCoordinator.terminatedWithoutLoad)
    inlineCoordinator.webViewWebContentProcessDidTerminate(webView)
    XCTAssertFalse(failed, "A later termination after a finished load recovers again")
    inlineCoordinator.webViewWebContentProcessDidTerminate(webView)
    XCTAssertTrue(failed, "Back-to-back terminations without a completed load mark the view failed")
  }
}
