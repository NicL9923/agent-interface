import SwiftUI

@main struct WildBotsWatchApp: App {
  @State private var session: WatchSessionManager

  init() {
    let manager = WatchSessionManager.shared
    manager.start()
    _session = State(initialValue: manager)
  }

  var body: some Scene {
    WindowGroup {
      WatchHomeView(session: session)
    }
    .backgroundTask(.watchConnectivity) {
      await session.handleBackgroundDelivery()
    }
  }
}
