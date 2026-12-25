import SwiftUI

/// What the home screen's account dot shows, like the web's `home-status-*` classes.
enum HomeConnectionStatus: Equatable {
  case connected, reconnecting, offline, signedOut
  static func of(lost: Bool, offline: Bool, signedOut: Bool = false) -> HomeConnectionStatus {
    if signedOut { return .signedOut }
    return lost ? (offline ? .offline : .reconnecting) : .connected
  }
  var color: Color {
    switch self {
    case .connected: Palette.accent
    case .reconnecting, .signedOut: Palette.attention
    case .offline: Palette.muted
    }
  }
}

extension AppStore {
  /// The name people gave an assistant, from the id that memory and the vault know it by.
  func assistantName(_ id: String) -> String { bootstrap?.bots.first { $0.id == id }?.name ?? id }
  /// A saved sign-in whose first household read has not finished: the web's "Connecting to your household" screen.
  var connectingToHousehold: Bool { api?.token != nil && bootstrap == nil && !sessionExpired }
  /// The web's `connectionLost`: the app cannot be reached, its runtime is not connected, or the device is offline.
  /// An expired sign-in is a different state with its own prompt.
  func connectionLost(offline: Bool) -> Bool { offline || (!connected && !sessionExpired) }
  /// The household as a whole: the app answers, its runtime is connected and the sign-in holds. Unlike
  /// `connected`, a chat still showing its saved copy does not count, so home goes live as
  /// soon as the roster does, even when the last chat opened has not been reopened yet.
  var householdConnected: Bool { bootstrap?.connection.connected == true && !appUnavailable && !sessionExpired }
  /// The household can take a write now: `householdConnected`, with a network. What gates the household's
  /// own controls, such as a group room's Send and Stop, which one assistant's failed chat read says
  /// nothing about. `connected` adds the open chat's own state.
  var householdReachable: Bool { householdConnected && !deviceOffline }
  func householdConnectionLost(offline: Bool) -> Bool { offline || (!householdConnected && !sessionExpired) }
  /// Why a new assistant cannot be created now, or nil when it can.
  var assistantSetupBlock: String? {
    if !householdConnected { return "Assistant setup is unavailable while the server is disconnected." }
    return supports(.botConfiguration) ? nil : reason(.botConfiguration)
  }
}

/// Chats this person read on this device, each with the latest message it had then. The server's
/// `unread` catches up on a later bootstrap; until that chat's latest message changes, it reads as
/// read here.
struct UnreadChats: Equatable {
  private(set) var user: String?
  /// Bot ID to the `lastMessage.at` it had when read here, empty when it had none.
  private var seen: [String: String] = [:]
  mutating func read(_ bot: Bot) { seen[bot.id] = bot.lastMessage?.at ?? "" }
  /// Forgets chats that left the roster or whose latest message moved on, and all of them when
  /// another account signs in.
  mutating func keep(_ bots: [Bot], user: String?) {
    guard user == self.user else { self = UnreadChats(user: user); return }
    var latest: [String: String] = [:]
    for bot in bots { latest[bot.id] = bot.lastMessage?.at ?? "" }
    seen = seen.filter { latest[$0.key] == $0.value }
  }
  func unread(_ bot: Bot, open: String?) -> Bool {
    bot.unread == true && bot.id != open && seen[bot.id] != (bot.lastMessage?.at ?? "")
  }
  /// The latest message timestamp seen in this session for `botId`, if recorded and non-empty.
  func seenAt(_ botId: String) -> String? {
    guard let value = seen[botId], !value.isEmpty else { return nil }
    return value
  }
}

/// One shared minute tick for every time label on a screen, instead of a timeline per row.
@MainActor @Observable final class MinuteClock {
  static let shared = MinuteClock()
  private(set) var now: Date
  /// Local calendar day key, assigned only when the day rolls over so day-only observers skip minute ticks.
  private(set) var dayKey: String
  @ObservationIgnored private let date: () -> Date
  @ObservationIgnored private var ticking: Task<Void, Never>?
  /// The app ticks it on returning to the foreground: a sleep stands still in the background, and a
  /// returning app should not show a stale "Just now".
  init(date: @escaping () -> Date = { Date() }, interval: TimeInterval = 60) {
    self.date = date
    let initial = date()
    now = initial
    dayKey = TranscriptDividers.calendarDayKey(initial)
    ticking = Task { [weak self] in
      while !Task.isCancelled {
        try? await Task.sleep(for: .seconds(interval))
        self?.tick()
      }
    }
  }
  deinit { ticking?.cancel() }
  func tick() {
    let current = date()
    now = current
    let nextDay = TranscriptDividers.calendarDayKey(current)
    if nextDay != dayKey { dayKey = nextDay }
  }
}

/// The first screen while a saved sign-in loads, or while the app server is out of reach, as on the web.
struct LaunchStateView: View {
  @Environment(AppStore.self) private var store
  @Environment(\.colorScheme) private var scheme
  var body: some View {
    VStack(spacing: 20) {
      Spacer(minLength: 0)
      Text("WildBots").font(.caption.weight(.semibold)).tracking(1.4).textCase(.uppercase).foregroundStyle(Palette.muted)
      AvatarTrio()
      Text(WelcomeCopy.heading).font(.largeTitle.bold()).multilineTextAlignment(.center)
      status
      if store.appUnavailable { actions }
      Spacer(minLength: 0)
    }.padding(24).frame(maxWidth: 560).frame(maxWidth: .infinity, maxHeight: .infinity)
      .background(Palette.surface(scheme)).accessibilityIdentifier("launchState")
  }
  private var status: some View {
    HStack(spacing: 8) {
      if !store.appUnavailable { ProgressView() }
      Text(WelcomeCopy.status(unavailable: store.appUnavailable)).foregroundStyle(Palette.secondaryText).multilineTextAlignment(.center)
    }.accessibilityElement(children: .combine).accessibilityIdentifier("launchStatus")
  }
  /// A wrong or retired server address would otherwise strand a person here.
  private var actions: some View {
    VStack(spacing: 12) {
      Button {
        Task { await store.restore() }
      } label: {
        Text(store.restoring ? "Checking connection…" : "Try again").frame(maxWidth: 260)
      }.buttonStyle(.accentProminent).controlSize(.large).disabled(store.restoring).accessibilityIdentifier("retryConnection")
      ChangeServerButton()
    }
  }
}

/// The web's welcome and sign-in copy.
enum WelcomeCopy {
  static let heading = "Your assistants,\nin one familiar place."
  static func status(unavailable: Bool) -> String { unavailable ? "Can't reach the app right now. We'll keep trying." : "Connecting to your household…" }
  static let connectDetail = "Enter the server address your self-hoster gave you. Your assistants and their work stay on that server."
  static let signInHeading = "Your assistants are waiting."
  static let signInDetail = "Sign in to return to your household conversations."
  static let checkingSignIn = "Checking sign-in…"
}

/// Confirms before leaving this server, with a second choice if sign-out cannot be confirmed.
struct ChangeServerButton: View {
  @Environment(AppStore.self) private var store
  @State private var offline = false
  @State private var confirm = false
  var body: some View {
    Button { confirm = true } label: {
      Text("Change server").frame(minHeight: 44).contentShape(Rectangle())
    }.disabled(store.signingIn).accessibilityIdentifier("changeServer")
      .confirmationDialog("Change server? This signs this device out of its current household.", isPresented: $confirm, titleVisibility: .visible) {
        Button("Change server", role: .destructive) {
          Task { if !(await store.changeConnection()) { offline = true } }
        }
        Button("Stay here", role: .cancel) {}
      }
      .confirmationDialog(
        "The server didn't confirm sign-out, so it may be unreachable. If you change servers anyway, this device forgets its sign-in, but the session stays valid on the server until it expires.",
        isPresented: $offline, titleVisibility: .visible
      ) {
        Button("Change server anyway", role: .destructive) {
          Task { await store.changeConnection(localOnly: true) }
        }
      }
  }
}

/// The web's full connection panel: what is wrong, the steps to fix it, and the setup command.
struct ConnectionPanel: View {
  var connection: RuntimeStatus?
  var offline: Bool
  var appUnavailable: Bool
  var busy: Bool
  var retry: () -> Void
  @State private var copied = false
  /// A step's badge grows with the text size, so its mark is never clipped.
  @ScaledMetric(relativeTo: .footnote) private var stepDiameter: CGFloat = 26
  /// The full panel stands in for a whole view, so it always says everything.
  private var copy: ConnectionCopy { .of(connection: connection, offline: offline, appUnavailable: appUnavailable, lasting: true) }
  var body: some View {
    VStack(spacing: 16) {
      AvatarView(avatar: AvatarConfig(), state: .disconnected, size: 84, name: "Assistant", forceReducedMotion: true).accessibilityHidden(true)
      VStack(spacing: 8) {
        Text("Your household workspace").font(.caption.weight(.semibold)).tracking(1.1).textCase(.uppercase).foregroundStyle(Palette.muted)
        Text(copy.title).font(.title2.bold()).multilineTextAlignment(.center)
        if let detail = copy.detail { Text(detail).foregroundStyle(Palette.secondaryText).multilineTextAlignment(.center) }
      }
      if copy.setup { steps }
      if !offline {
        Button(action: retry) {
          Text(busy ? "Checking connection…" : copy.setup ? "Check connection" : "Reconnect now").frame(maxWidth: 260)
        }.buttonStyle(.accentProminent).controlSize(.large).disabled(busy).accessibilityIdentifier("reconnectNow")
      }
      details
    }.frame(maxWidth: 520).frame(maxWidth: .infinity).accessibilityElement(children: .contain).accessibilityLabel("Server connection")
      .accessibilityIdentifier("connectionPanel")
  }
  private var steps: some View {
    VStack(alignment: .leading, spacing: 12) {
      step("✓", "You're signed in", "Your household account is ready.")
      step("2", "Set up the computer running this app", "Setup checks the sign-in settings before saving. The doctor also checks the database and the assistant harnesses.")
      step("3", "Pick up with your assistants", "Their existing conversations stay saved.")
    }.frame(maxWidth: .infinity, alignment: .leading)
  }
  private func step(_ mark: String, _ title: String, _ detail: String) -> some View {
    HStack(alignment: .top, spacing: 12) {
      Text(mark).font(.footnote.weight(.semibold)).padding(2).frame(minWidth: max(26, stepDiameter), minHeight: max(26, stepDiameter))
        .background(Palette.accentSoft, in: Circle()).foregroundStyle(Palette.accent).accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 2) {
        Text(title).font(.subheadline.weight(.semibold))
        Text(detail).font(.footnote).foregroundStyle(Palette.secondaryText)
      }
    }.accessibilityElement(children: .combine)
  }
  private var details: some View {
    DisclosureGroup(copy.setup ? "Set up this installation" : "Connection details") {
      VStack(alignment: .leading, spacing: 8) {
        if let address = connection?.address { Text("Server address: \(address)").textSelection(.enabled) }
        if let detail = connection?.detail, !detail.isEmpty { Text(detail) }
        if let last = connection?.lastConnectedAt, !When.format(last).isEmpty { Text("Last connected \(When.format(last, inline: true)).") }
        if copy.setup { setupCommand }
        Text("For a read-only connection check on that computer, run `pnpm run doctor`.")
      }.font(.footnote).foregroundStyle(Palette.secondaryText).frame(maxWidth: .infinity, alignment: .leading).padding(.top, 6)
    }.font(.subheadline).frame(maxWidth: .infinity, alignment: .leading)
  }
  @ViewBuilder private var setupCommand: some View {
    Text("On the computer running WildBots, open its project folder and run:")
    HStack {
      Text("pnpm run setup").font(.system(.footnote, design: .monospaced)).textSelection(.enabled)
      Spacer(minLength: 8)
      Button { UIPasteboard.general.string = "pnpm run setup"; copied = true } label: {
        Text(copied ? "Copied" : "Copy command").frame(minHeight: 30)
      }.buttonStyle(.bordered).accessibilityIdentifier("setupCopyCommand")
    }.padding(10).background(Palette.line.opacity(0.35), in: RoundedRectangle(cornerRadius: 10))
    Text("Setup keeps its settings on that computer. Restart this app after saving; everyone else can simply sign in.")
  }
}

/// The detail pane when there are no assistants: the setup panel while the connection is lost,
/// otherwise the web's empty home.
struct HomeEmptyDetail: View {
  var create: () -> Void
  @Environment(AppStore.self) private var store
  @Environment(\.colorScheme) private var scheme
  @State private var checking = false
  var body: some View {
    ScrollView {
      Group {
        // Shown once the household's loss is, as the notice is.
        if store.appOutage.shown {
          ConnectionPanel(connection: store.bootstrap?.connection, offline: store.deviceOffline,
            appUnavailable: store.appUnavailable, busy: checking) {
              checking = true
              Task { await store.reconnect(); checking = false }
            }
        } else { emptyState }
      }.padding(24)
    }.background(Palette.surface(scheme)).viewHeader(HomeCopy.emptyTitle, HomeCopy.emptySubtitle)
  }
  private var emptyState: some View {
    VStack(spacing: 14) {
      AvatarView(avatar: AvatarConfig(), size: 100, name: "Assistant", forceReducedMotion: true).accessibilityHidden(true)
      Text("A little less to carry.").font(.title2.bold())
      Text("Return to the same assistants, with the context and conversations you share.").foregroundStyle(Palette.secondaryText).multilineTextAlignment(.center)
      Button("Create an assistant", action: create).buttonStyle(.accentProminent).controlSize(.large)
        .disabled(store.assistantSetupBlock != nil).accessibilityIdentifier("createAssistant")
      if let reason = store.assistantSetupBlock { Text(reason).font(.footnote).foregroundStyle(Palette.secondaryText).multilineTextAlignment(.center) }
    }.frame(maxWidth: 520).frame(maxWidth: .infinity)
  }
}

enum HomeCopy {
  static let emptyTitle = "Welcome home"
  static let emptySubtitle = "Your assistants will appear here when the server is connected."
}
