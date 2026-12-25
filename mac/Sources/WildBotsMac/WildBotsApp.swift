import AppKit
import SwiftUI
import WildBotsMacCore

final class AppDelegate: NSObject, NSApplicationDelegate {
  func applicationWillTerminate(_ notification: Notification) {
    MainActor.assumeIsolated {
      AppModel.shared?.shutdown()
    }
  }
}

/// The app either runs, or says why it could not start. Nothing connects or runs then.
@MainActor enum Startup {
  case running(AppModel)
  /// `damage` is set when moving the damaged journal aside would let the app start.
  case failed(String, damage: DamagedJournal?)

  static func launch() -> Startup {
    do {
      let appDataDir = try HostEnvironment.defaultAppDataDir()
      let lock = try InstanceLock(url: URL(fileURLWithPath: appDataDir).appendingPathComponent("lock"))
      let model = try AppModel(instanceLock: lock)
      model.start()
      return .running(model)
    } catch InstanceLock.LockError.alreadyRunning {
      return .failed("WildBots for Mac is already running.", damage: nil)
    } catch {
      NSLog("WildBots for Mac could not start: \(error)")
      if let damage = error as? DamagedJournal { return .failed(damage.message, damage: damage) }
      let message = (error as? ActionError)?.message ?? "WildBots could not start: \(error.localizedDescription)"
      return .failed(message, damage: nil)
    }
  }

  /// The person's choice, confirmed first, because actions lost with the damage are forgotten.
  static func movingAside(_ damage: DamagedJournal) -> Startup? {
    let alert = NSAlert()
    alert.messageText = "Move the damaged journal aside?"
    alert.informativeText =
      "WildBots keeps the old file and remembers every action it can still read, so those never run again. "
      + "An action lost in the damaged part could run again if it were sent a second time."
    alert.addButton(withTitle: "Move aside").hasDestructiveAction = true
    alert.addButton(withTitle: "Cancel")
    NSApp.activate(ignoringOtherApps: true)
    guard alert.runModal() == .alertFirstButtonReturn else { return nil }
    do {
      try InvocationJournal.moveAside(damage)
      return launch()
    } catch {
      let message = (error as? ActionError)?.message ?? error.localizedDescription
      return .failed("The journal could not be moved: \(message)", damage: damage)
    }
  }
}

@main
struct WildBotsApp: App {
  @NSApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
  @State private var startup = Startup.launch()

  private var model: AppModel? { if case .running(let model) = startup { return model }; return nil }

  var body: some Scene {
    MenuBarExtra {
      switch startup {
      case .running(let model):
        MenuContent().environment(model)
      case .failed(let message, let damage):
        Text(message)
        if let damage { Button("Move the damaged journal aside…") { moveAside(damage) } }
        Button("Quit") { NSApp.terminate(nil) }
      }
    } label: {
      // Connected, working, offline, paused and stopped each look different.
      Image(systemName: model?.menuBarState.symbol ?? "exclamationmark.triangle")
        .accessibilityLabel(model?.menuBarState.label ?? "WildBots, could not start")
    }
    .menuBarExtraStyle(.menu)

    Window("WildBots for Mac", id: "main") {
      switch startup {
      case .running(let model):
        MainView().environment(model)
      case .failed(let message, let damage):
        VStack(alignment: .leading, spacing: 12) {
          Text(message).textSelection(.enabled)
          if let damage { Button("Move the damaged journal aside…") { moveAside(damage) } }
        }
        .padding()
      }
    }
    .windowResizability(.contentMinSize)
  }

  private func moveAside(_ damage: DamagedJournal) {
    if let next = Startup.movingAside(damage) { startup = next }
  }
}
