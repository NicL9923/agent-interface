import SwiftUI

/// A hardware keyboard shortcut, delivered to whichever screen owns it. Home opens pinned
/// assistants and Search; the open chat finds and stops. The number keeps repeats distinct.
struct KeyboardCommand: Equatable {
  enum Kind: Equatable { case pinned(Int), find, stop, quickSwitch, focusComposer, jumpLatest, artifacts }
  var number: Int
  var kind: Kind
}
extension AppStore {
  func command(_ kind: KeyboardCommand.Kind) {
    commandCount += 1
    keyboardCommand = KeyboardCommand(number: commandCount, kind: kind)
  }
  /// Cmd+1 through Cmd+9, in the order pins appear on home.
  var pinnedForShortcuts: [Bot] {
    guard let bootstrap else { return [] }
    let roster = bootstrap.homeRows(in: bootstrap.bots).roster
    return Array(bootstrap.preferences.pinnedAssistants(roster).prefix(9))
  }
}

/// The menu iPadOS shows when Command is held, and the Mac menu bar. Cmd+K opens the quick
/// switcher, as in the web app. None of these keys is used by
/// the composer: its hardware Return sends and Shift-Return adds a line, and Command-Return is
/// left to the system.
///
/// Do not add Cmd+, here. On iOS 27 a `Settings` item with that shortcut in this menu stops every
/// shortcut after it from reaching the app (Cmd+K, Cmd+F and Cmd+. all went dead), and Cmd+, itself never
/// fired either, even in `CommandGroup(replacing: .appSettings)`. Settings stays one tap away in the
/// quick switcher. `ShellFlowTests.testCommandKOpensTheQuickSwitcherAndGoesWhereChosen` and
/// `NativeFlowTests.testCommandPeriodAsksBeforeStoppingActiveWork` fail when this menu breaks.
struct AssistantCommands: Commands {
  var store: AppStore
  @Environment(\.openWindow) private var openWindow
  var body: some Commands {
    CommandMenu("Assistants") {
      ForEach(Array(store.pinnedForShortcuts.enumerated()), id: \.element.id) { index, bot in
        Button(bot.name) { store.command(.pinned(index)) }
          .keyboardShortcut(KeyEquivalent(Character("\(index + 1)")), modifiers: .command)
      }
      if !store.pinnedForShortcuts.isEmpty { Divider() }
      Button("Go to…") { store.command(.quickSwitch) }.keyboardShortcut("k", modifiers: .command)
        .disabled(store.bootstrap == nil)
      Button("Find") { store.command(.find) }.keyboardShortcut("f", modifiers: .command)
        .disabled(store.bootstrap == nil)
      Button("Focus Composer") { store.command(.focusComposer) }.keyboardShortcut("/", modifiers: .command)
        .disabled(store.bootstrap == nil)
      Button("Jump to Latest") { store.command(.jumpLatest) }.keyboardShortcut("l", modifiers: [.command, .shift])
        .disabled(store.bootstrap == nil)
      Button("Open Artifacts") { store.command(.artifacts) }.keyboardShortcut("a", modifiers: [.command, .shift])
        .disabled(store.bootstrap == nil)
      Button("Stop active work") { store.command(.stop) }.keyboardShortcut(".", modifiers: .command)
        .disabled(store.bootstrap == nil)
      if UIDevice.current.userInterfaceIdiom == .pad {
        Divider()
        Button("Open Computer in New Window") {
          openWindow(id: WindowID.computer, value: ComputerWindowRequest(take: false))
        }.keyboardShortcut("d", modifiers: [.command, .shift])
          .disabled(store.bootstrap == nil)
        if let id = store.selectedBotId {
          Button("Open Chat in New Window") {
            openWindow(id: WindowID.conversation, value: id)
          }.keyboardShortcut("n", modifiers: [.command, .shift])
            .disabled(store.bootstrap == nil)
        }
      }
    }
  }
}

/// Each of these is its own modifier, so the big screens' bodies stay quick to type-check.
extension View {
  /// Home plays the store's haptics and runs the shortcuts that belong to it.
  func homeSignals(haptic: HapticEvent?, command: KeyboardCommand?, run: @escaping (KeyboardCommand) -> Void) -> some View {
    storeHaptics(haptic).onChange(of: command) { _, command in if let command { run(command) } }
  }
  /// Cmd+F in the chat on screen.
  func findShortcut(botId: String, open: @escaping () -> Void) -> some View { modifier(FindShortcut(botId: botId, open: open)) }
  /// Cmd+. in the chat on screen.
  func stopShortcut(bot: Bot, canStop: Bool, stop: @escaping () -> Void) -> some View { modifier(StopShortcut(bot: bot, canStop: canStop, stop: stop)) }
}
private struct FindShortcut: ViewModifier {
  var botId: String
  var open: () -> Void
  @Environment(AppStore.self) private var store
  func body(content: Content) -> some View {
    content.onChange(of: store.keyboardCommand) { _, command in
      if command?.kind == .find, store.viewingBotId == botId { open() }
    }
  }
}
/// Cmd+. is one key from Cmd+, and the system's own cancel, so unlike the Stop button it asks first.
private struct StopShortcut: ViewModifier {
  var bot: Bot
  var canStop: Bool
  var stop: () -> Void
  @Environment(AppStore.self) private var store
  @State private var confirming = false
  func body(content: Content) -> some View {
    content
      .onChange(of: store.keyboardCommand) { _, command in
        if command?.kind == .stop, store.viewingBotId == bot.id, canStop { confirming = true }
      }
      // A question open when the connection goes would offer a stop nobody can deliver. It closes,
      // which leaves the web's state: Stop disabled, with its reason as the VoiceOver hint. Left open
      // it would offer only Cancel. The stop itself rechecks the connection too (`stopWork`).
      .onChange(of: canStop) { _, can in if !can { confirming = false } }
      .confirmationDialog("Stop \(bot.name)'s work?", isPresented: $confirming, titleVisibility: .visible) {
        Button("Stop work", role: .destructive, action: stop)
      }
  }
}
