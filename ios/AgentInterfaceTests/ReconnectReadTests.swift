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
        down.withLock { $0 } ? .init(status: 503, body: #"{"error":"The app is restarting."}"#) : .init(status: 200, body: "{}")
      })
      let store = try store(host)
      var said: [String] = []
      store.announce = { said.append($0) }
      store.deviceOffline = true
      let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
      let window = UIWindow(windowScene: scene)
      window.rootViewController = UIHostingController(rootView: NavigationStack { screen.view }.appStore(store))
      window.isHidden = false
      defer { window.isHidden = true }
      func reads() -> Int { host.requests.filter { $0.url?.path == screen.path }.count }
      try await until { said.contains("The app is restarting.") }
      let failed = reads()
      XCTAssertGreaterThan(failed, 0, screen.name)

      down.withLock { $0 = false }
      store.deviceOffline = false
      let again = try await eventually { reads() > failed }
      XCTAssertTrue(again, "\(screen.name) stays on its error after the household is back")
    }
  }

  func testAScreenThatLoadedIsLeftAloneWhenTheHouseholdIsBack() async throws {
    let host = HoldingHost(answer: { _, _ in .init(status: 200, body: #"{"items":[]}"#) })
    let store = try store(host)
    let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
    let window = UIWindow(windowScene: scene)
    window.rootViewController = UIHostingController(rootView: NavigationStack { OutputsView() }.appStore(store))
    window.isHidden = false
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
