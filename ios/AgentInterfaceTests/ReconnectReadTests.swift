import SwiftUI
import XCTest
import os
@testable import AgentInterface

/// "Can't reach the app server. We'll reconnect automatically." has to come true on the screen that says it.
@MainActor final class ReconnectReadTests: HoldingHostTestCase {
  func testAScreenThatCouldNotLoadReadsAgainOnceTheHouseholdIsBack() async throws {
    let automations = DiscoverySession()
    automations.tab = "automations"
    let screens: [(name: String, path: String, view: AnyView)] = [
      ("Outputs", "/api/deliverables", AnyView(OutputsView())),
      ("Automations", "/api/automations", AnyView(DiscoveryView(session: automations))),
      ("Usage", "/api/usage/accounts", AnyView(UsageView())),
      ("Model accounts", "/api/provider-accounts", AnyView(ProviderAccountsView())),
      ("Memory", "/api/bots/bot/memory", AnyView(MemoryDrawer(botId: "bot"))),
    ]
    for screen in screens {
      let down = OSAllocatedUnfairLock(initialState: true)
      let host = HoldingHost(answer: { _, _ in
        down.withLock { $0 } ? .init(status: 502, body: "") : .init(status: 200, body: "{}")
      })
      let store = try store(host)
      var said: [String] = []
      store.announce = { said.append($0) }
      store.deviceOffline = true
      let window = try show(NavigationStack { screen.view }, store)
      defer { window.isHidden = true }
      func reads() -> Int { host.requests.filter { $0.url?.path == screen.path }.count }
      try await until { said.contains("Request failed (502).") }
      let failed = reads()
      XCTAssertGreaterThan(failed, 0, screen.name)

      down.withLock { $0 = false }
      store.deviceOffline = false
      let again = try await eventually { reads() > failed }
      XCTAssertTrue(again, "\(screen.name) stays on its error after the household is back")
    }
  }

  /// A drop shorter than the poll that watches the connection never marks the household as out of reach.
  func testAScreenReadsAgainAfterALossTheStoreNeverSaw() async throws {
    let failures = OSAllocatedUnfairLock(initialState: 1)
    let host = HoldingHost(answer: { request, _ in
      switch request.url?.path {
      case "/api/bootstrap": return .init(body: minimalBootstrapJSON())
      case "/api/deliverables":
        let failing = failures.withLock { left in defer { left = max(0, left - 1) }; return left > 0 }
        return failing ? .init(status: 502, body: "") : .init(body: #"{"items":[]}"#)
      default: return .init()
      }
    })
    let store = try store(host)
    let window = try show(NavigationStack { OutputsView() }, store)
    defer { window.isHidden = true }
    let again = try await eventually { host.requests.filter { $0.url?.path == "/api/deliverables" }.count > 1 }
    XCTAssertTrue(again, "Outputs stays on an error that promised to reconnect")
    XCTAssertTrue(store.householdReachable)
  }

  func testAReadTheAppRefusedIsNotRepeated() async throws {
    let host = HoldingHost(answer: { _, _ in .init(status: 503, body: #"{"error":"Outputs are being moved."}"#) })
    let store = try store(host)
    var said: [String] = []
    store.announce = { said.append($0) }
    let window = try show(NavigationStack { OutputsView() }, store)
    defer { window.isHidden = true }
    try await until { said.contains("Outputs are being moved.") }
    store.deviceOffline = true
    // Absence check: each change of the connection reaches the view before the next.
    try await Task.sleep(for: .milliseconds(300))
    store.deviceOffline = false
    // Absence check: a repeat would follow the reconnect at once, or the first retry's one second.
    try await Task.sleep(for: .milliseconds(1500))
    XCTAssertEqual(host.requests.filter { $0.url?.path == "/api/deliverables" }.count, 1)
  }

  /// Outputs keeps its filters through an ended sign-in, so signing in again has to start the read that never ran.
  func testOutputsOpenedWhileSignedOutLoadsAfterSigningInAgain() async throws {
    let host = HoldingHost(answer: { _, _ in .init(body: #"{"items":[]}"#) })
    let store = try store(host)
    store.sessionExpired = true
    let window = try show(NavigationStack { OutputsView() }, store)
    defer { window.isHidden = true }
    func reads() -> Int { host.requests.filter { $0.url?.path == "/api/deliverables" }.count }
    // Absence check: a read with an ended sign-in would only be refused.
    try await Task.sleep(for: .milliseconds(300))
    XCTAssertEqual(reads(), 0)
    store.sessionExpired = false
    let loaded = try await eventually { reads() == 1 }
    XCTAssertTrue(loaded, "Outputs stays blank after signing in again")
  }

  /// The Macs row, with its page behind it, shows only once a read has answered.
  func testSettingsReadsTheMacsAgainAfterAFailure() async throws {
    let failures = OSAllocatedUnfairLock(initialState: 1)
    let host = HoldingHost(answer: { request, _ in
      switch request.url?.path {
      case "/api/bootstrap": return .init(body: minimalBootstrapJSON())
      case "/api/mac/devices":
        let failing = failures.withLock { left in defer { left = max(0, left - 1) }; return left > 0 }
        return .init(status: failing ? 502 : 404, body: "")
      default: return .init()
      }
    })
    let window = try show(PreferencesView(), try store(host))
    defer { window.isHidden = true }
    func reads() -> Int { host.requests.filter { $0.url?.path == "/api/mac/devices" }.count }
    try await until { reads() == 1 }
    let again = try await eventually { reads() == 2 }
    XCTAssertTrue(again, "Settings stays on a Macs row that could not load")
  }

  private func show(_ view: some View, _ store: AppStore) throws -> UIWindow {
    let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
    let window = UIWindow(windowScene: scene)
    window.rootViewController = UIHostingController(rootView: view.appStore(store))
    window.isHidden = false
    return window
  }

  func testAScreenThatLoadedIsLeftAloneWhenTheHouseholdIsBack() async throws {
    let host = HoldingHost(answer: { _, _ in .init(status: 200, body: #"{"items":[]}"#) })
    let store = try store(host)
    let window = try show(NavigationStack { OutputsView() }, store)
    defer { window.isHidden = true }
    func reads() -> Int { host.requests.filter { $0.url?.path == "/api/deliverables" }.count }
    try await until { reads() == 1 }
    store.deviceOffline = true
    // Absence check: each change of the connection reaches the view before the next.
    try await Task.sleep(for: .milliseconds(300))
    store.deviceOffline = false
    // Absence check: a needless read would reach the server within this window.
    try await Task.sleep(for: .milliseconds(300))
    XCTAssertEqual(reads(), 1)
  }
}
