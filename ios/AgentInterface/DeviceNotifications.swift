import SwiftUI

/// What the web's `useDeviceNotifications` exposes, for this account on this device.
struct DeviceNotificationState: Equatable {
  var enabled = false
  var checking = true
  var busy = false
  var canEnable = false
  /// iOS permission is denied, so only iOS Settings can change it.
  var blockedInSettings = false
  var message = "Checking notifications on this device…"
  var error: String?
  var prompt = false

  static let unconfigured = DeviceNotificationState(checking: false, message: "Notifications are not configured on this installation.")
  static let blocked = DeviceNotificationState(checking: false, blockedInSettings: true, message: "Notifications are blocked for this app. Allow them in iOS Settings, then return here.")
  static func ready(prompt: Bool) -> DeviceNotificationState {
    DeviceNotificationState(checking: false, canEnable: true, message: "Turn on to get alerts here for finished work and requests that need you.", prompt: prompt)
  }
  static let enabledState = DeviceNotificationState(enabled: true, checking: false, canEnable: true, message: "You'll get alerts here for finished work and requests that need you.")
  static let registering = DeviceNotificationState(enabled: true, checking: false, canEnable: true, message: "Registering this device…")
  static let disabledByChoice = DeviceNotificationState(checking: false, canEnable: true, message: "Off on this device. Turn on anytime.")
  static func failed(_ error: String) -> DeviceNotificationState {
    DeviceNotificationState(checking: false, message: "Couldn't check notifications on this device. Retry before changing them.", error: error)
  }
}

/// Whether this person turned notifications on for this account on this device. Unset means they were never asked,
/// which iOS permission alone then decides, as before the switch existed.
@MainActor enum NotificationIntent: String {
  case on, off
  static func key(_ store: AppStore) -> String? { store.key(.notifications) }
  static func read(_ store: AppStore) -> NotificationIntent? {
    key(store).flatMap { UserDefaults.standard.string(forKey: $0) }.flatMap(NotificationIntent.init)
  }
  static func write(_ value: NotificationIntent, _ store: AppStore) { write(value, key: key(store)) }
  /// Writes to a key captured earlier, so a late result never changes another account's choice.
  static func write(_ value: NotificationIntent, key: String?) {
    if let key { UserDefaults.standard.set(value.rawValue, forKey: key) }
  }
  static func promptKey(_ store: AppStore) -> String? { store.key(.notificationPrompt) }
  static func prompted(_ store: AppStore) -> Bool { promptKey(store).flatMap { UserDefaults.standard.string(forKey: $0) } != nil }
  static func rememberPrompt(_ store: AppStore) {
    if let key = promptKey(store) { UserDefaults.standard.set("shown", forKey: key) }
  }
}

/// The web's one-time "Enable notifications on this device?" card. iOS asks for permission only after Enable.
struct NotificationOnboardingCard: View {
  @Environment(AppStore.self) private var store
  @Environment(\.colorScheme) private var scheme
  var body: some View {
    let state = store.deviceNotifications
    if state.prompt {
      VStack(alignment: .leading, spacing: 10) {
        Text("Enable notifications on this device?").font(.headline)
        Text("Get alerts for finished work and requests that need you.")
          .font(.footnote)
        if !state.canEnable { Text(state.message).font(.footnote).foregroundStyle(Palette.muted) }
        if let error = state.error { Text(error).font(.footnote).foregroundStyle(Palette.danger) }
        HStack {
          Button(state.busy ? "Enabling…" : "Enable notifications") { Task { await NotificationController.shared.enable() } }
            .buttonStyle(.accentProminent).disabled(!state.canEnable || state.busy).accessibilityIdentifier("enableNotifications")
          Button("Not now") { NotificationController.shared.dismissPrompt() }
            .buttonStyle(.bordered).disabled(state.busy).accessibilityIdentifier("notNowNotifications")
        }
      }.padding(14).frame(maxWidth: .infinity, alignment: .leading)
        .background(Palette.raised(scheme), in: RoundedRectangle(cornerRadius: 14))
        .accessibilityElement(children: .contain).accessibilityIdentifier("notificationOnboarding")
    }
  }
}

/// The Settings switch for this device, with the web's states: checking, busy, error and retry.
struct DeviceNotificationSettings: View {
  @Environment(AppStore.self) private var store
  @State private var testing = false
  @State private var testResult: String?
  @State private var testError: String?
  private var testBotId: String? {
    store.bootstrap?.preferences.mainBotId ?? store.bootstrap?.bots.first?.id
  }
  var body: some View {
    let state = store.deviceNotifications
    VStack(alignment: .leading, spacing: 8) {
      Toggle(isOn: Binding(
        get: { state.enabled },
        set: { on in Task { if on { await NotificationController.shared.enable() } else { await NotificationController.shared.disable() } } }
      )) {
        VStack(alignment: .leading, spacing: 2) {
          Text("Notifications on this device")
          Text(state.blockedInSettings ? "Blocked" : state.enabled ? "On" : "Off").font(.caption).foregroundStyle(state.blockedInSettings ? Palette.attention : Palette.muted)
        }
      }.disabled(state.checking || state.busy || (!state.enabled && !state.canEnable) || store.sessionExpired)
        .accessibilityIdentifier("deviceNotifications")
      if state.blockedInSettings {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
          Image(systemName: "exclamationmark.circle").accessibilityHidden(true)
          Text(state.message)
        }.font(.footnote).foregroundStyle(Palette.attention)
      } else { Text(state.message).font(.footnote).foregroundStyle(Palette.muted) }
      if state.enabled, let botId = testBotId {
        Button(testing ? "Sending test…" : "Send test notification") {
          Task { await sendTest(botId: botId) }
        }
        .font(.footnote)
        .disabled(state.busy || testing || store.sessionExpired)
        .accessibilityIdentifier("sendTestNotification")
        if let testResult { Text(testResult).font(.caption).foregroundStyle(Palette.accent) }
        if let testError { ErrorBanner(message: testError, dismiss: { self.testError = nil }) }
      }
      if state.busy { Text("Updating notifications…").font(.footnote).accessibilityIdentifier("notificationsBusy") }
      if let error = state.error {
        ErrorBanner(message: error)
        Button("Retry checking notifications") { Task { await NotificationController.shared.retry() } }
          .disabled(state.busy).accessibilityIdentifier("retryNotifications")
      }
      if state.blockedInSettings, let url = URL(string: UIApplication.openSettingsURLString) { Link("Open iOS Settings", destination: url) }
    }.buttonStyle(.borderless)
  }
  private func sendTest(botId: String) async {
    guard let api = store.api, !testing else { return }
    testing = true; testResult = nil; testError = nil
    defer { testing = false }
    struct PushTestBody: Encodable { var botId: String }
    struct PushTestResult: Decodable { var detail: String? }
    do {
      let result: PushTestResult = try await api.write("/native/push/test", PushTestBody(botId: botId))
      testResult = result.detail ?? "Test notification sent."
    } catch {
      testError = error.localizedDescription
    }
  }
}
