import SwiftUI

/// A browser or app signed in to this person's account, as `GET /api/sessions` lists it.
struct SignedInDevice: Codable, Identifiable, Equatable, Sendable {
  var id: String
  /// Plain words for the browser or device, such as "Chrome on Windows".
  var name: String
  var kind: String
  var signedInAt: String?
  /// Missing for a sign-in that has not been used since the server began recording this.
  var lastUsedAt: String?
  var current: Bool

  var kindName: String { kind == "ios" ? "iPhone or iPad app" : "Browser" }

  func lastUsed(now: Date = Date()) -> String {
    if current { return "This device" }
    guard let used = lastUsedAt.flatMap(ServerDate.parse) else { return "Not used recently" }
    let formatter = RelativeDateTimeFormatter()
    formatter.unitsStyle = .full
    return "Last used " + formatter.localizedString(for: min(used, now), relativeTo: now)
  }
}

struct SignedInDevices: Codable, Sendable {
  var sessions: [SignedInDevice]

  static func load(_ api: APIClient) async throws -> SignedInDevices { try await api.get("/sessions") }
  static func signOut(_ id: String, api: APIClient) async throws {
    let escaped = id.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? id
    try await api.delete("/sessions/\(escaped)")
  }
  static func signOutOthers(api: APIClient) async throws {
    let _: SignedOutDevices = try await api.write("/sessions/sign-out-others", [String: String]())
  }
}

struct SignedOutDevices: Codable, Sendable { var signedOut: Int }

/// The person's signed-in browsers and apps, with signing them out.
struct SignedInDevicesView: View {
  private enum Target {
    case one(SignedInDevice), others
  }
  @Environment(AppStore.self) private var store
  @State private var devices: [SignedInDevice]?
  @State private var owner: String?
  /// Why the last read failed.
  @State private var failure: String?
  private var failed: Bool { failure != nil }
  @State private var busy = false
  @State private var target: Target?
  @State private var error: String?
  @State private var notice: String?

  /// Only the signed-in account's own list, never one left from before a switch.
  private var shown: [SignedInDevice]? { owner == store.scope ? devices : nil }

  var body: some View {
    Form {
      if failed {
        Section {
          Text("Couldn’t load your devices")
          Button("Retry") { Task { await load() } }
        }
      }
      if let shown {
        Section {
          ForEach(shown) { device in row(device) }
        } footer: {
          Text("If a phone or computer is lost, also sign it out of your Google account, so nobody can use it to sign in here again.")
        }
        if shown.contains(where: { !$0.current }) {
          Section {
            Button(danger: "Sign out everywhere else") { target = .others }
              .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
              .accessibilityIdentifier("signOutEverywhereElse")
          }
        }
      } else if !failed {
        Section { ProgressView("Loading your devices…") }
      }
      if let notice { Section { Text(notice).accessibilityIdentifier("signedInDevicesNotice") } }
      if let error { Section { ErrorBanner(message: error, dismiss: { self.error = nil }) } }
    }
    .householdListBackground().navigationTitle("Signed-in devices").navigationBarTitleDisplayMode(.inline)
    .disabled(busy || store.sessionExpired)
    .task(id: store.scope) { await load() }
    .refreshable { await load() }
    .readsAgainOnReconnect(after: failure) { await load() }
    .confirmationDialog(
      title, isPresented: Binding(get: { target != nil }, set: { if !$0 { target = nil } }),
      titleVisibility: .visible, presenting: target
    ) { target in
      Button("Sign out", role: .destructive) { Task { await signOut(target) } }
    } message: { target in
      switch target {
      case .one: Text("It is signed out at once and stops getting notifications.")
      case .others: Text("Every other browser and app signed in as you is signed out and stops getting notifications. This device stays signed in.")
      }
    }
  }

  private var title: String {
    if case .one(let device) = target { return "Sign out \(device.name)?" }
    return "Sign out everywhere else?"
  }

  private func row(_ device: SignedInDevice) -> some View {
    ViewThatFits(in: .horizontal) {
      HStack {
        details(device)
        Spacer(minLength: 8)
        signOutButton(device)
      }
      VStack(alignment: .leading, spacing: 8) {
        details(device)
        signOutButton(device)
      }
    }
  }

  private func details(_ device: SignedInDevice) -> some View {
    VStack(alignment: .leading, spacing: 4) {
      Text(device.name)
      Text(device.kindName).font(.caption).foregroundStyle(Palette.muted)
      Text(device.lastUsed()).font(.caption).foregroundStyle(device.current ? Palette.accent : Palette.muted)
    }.accessibilityElement(children: .combine)
  }

  @ViewBuilder private func signOutButton(_ device: SignedInDevice) -> some View {
    if !device.current {
      Button(danger: "Sign out") { target = .one(device) }
        .buttonStyle(.borderless)
        .accessibilityLabel("Sign out \(device.name), \(device.lastUsed())")
        .accessibilityIdentifier("signOutDevice-\(device.id)")
    }
  }

  private func load() async {
    guard let api = store.api else { return }
    let scope = store.scope
    do {
      let response = try await SignedInDevices.load(api)
      guard !Task.isCancelled, api === store.api, scope == store.scope else { return }
      devices = response.sessions; owner = scope; failure = nil
    } catch {
      guard !Task.isCancelled, api === store.api, scope == store.scope else { return }
      failure = error.localizedDescription
    }
  }

  private func signOut(_ target: Target) async {
    guard let api = store.api, !busy else { return }
    busy = true; error = nil; notice = nil
    defer { busy = false }
    do {
      try await store.confirmingIfAsked {
        switch target {
        case .one(let device): try await SignedInDevices.signOut(device.id, api: api)
        case .others: try await SignedInDevices.signOutOthers(api: api)
        }
      }
      guard api === store.api else { return }
      switch target {
      case .one(let device): notice = "Signed out \(device.name)."
      case .others: notice = "Signed out everywhere else."
      }
    } catch {
      guard api === store.api else { return }
      self.error = error.localizedDescription
    }
    await load()
  }
}
