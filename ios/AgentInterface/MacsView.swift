import SwiftUI

/// `GET /api/mac/devices`: the signed-in person's linked Macs (docs/MacLink.md). `available` is
/// false when the server has no Mac link key, and Settings hides the row then.
struct MacDeviceList: Codable, Equatable {
  var available: Bool
  var reason: String?
  var devices: [MacDevice]?

  /// The Settings row's detail: how many are linked and online.
  var summary: String {
    let all = devices ?? []
    guard !all.isEmpty else { return "No Macs linked" }
    let online = all.filter(\.online).count
    let linked = all.count == 1 ? "1 Mac" : "\(all.count) Macs"
    return online == 0 ? "\(linked), offline" : "\(linked), \(online) online"
  }

  static func load(_ api: APIClient) async throws -> MacDeviceList { try await api.get("/mac/devices") }

  static func revoke(_ id: String, api: APIClient) async throws {
    let escaped = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed.subtracting(CharacterSet(charactersIn: "/"))) ?? id
    try await api.delete("/mac/devices/\(escaped)")
  }
}

struct MacDeviceState: Codable, Equatable {
  var paused: Bool?
  var screenLocked: Bool?
}

struct MacDevicePermissions: Codable, Equatable {
  var folderCount: Int
  var grantedBots: [String]
  var screenPermission: String?
}

struct MacDevice: Codable, Equatable, Identifiable {
  var id: String
  var name: String
  var model: String?
  var osVersion: String?
  var appVersion: String?
  /// Present only when a newer WildBots for Mac than this Mac runs is available.
  var availableVersion: String? = nil
  var createdAt: String?
  var lastSeenAt: String?
  var online: Bool
  var state: MacDeviceState? = nil
  var permissions: MacDevicePermissions? = nil

  /// "Online", paused/locked detail, or when the Mac last connected. A Mac that never connected says so.
  func status(now: Date = Date()) -> String {
    if online && state?.paused == true { return "Online · assistants paused" }
    if online { return state?.screenLocked == true ? "Online · screen locked" : "Online" }
    guard let seen = lastSeenAt.flatMap(ServerDate.parse) else { return "Never connected" }
    let formatter = RelativeDateTimeFormatter()
    formatter.unitsStyle = .full
    return "Last seen " + formatter.localizedString(for: seen, relativeTo: now)
  }

  var detailsLine: String? {
    let parts = [
      model,
      osVersion.map { "macOS \($0)" },
      appVersion.map { "v\($0)" },
    ].compactMap { $0 }.filter { !$0.isEmpty }
    return parts.isEmpty ? nil : parts.joined(separator: " · ")
  }

  var updateLine: String? { availableVersion.map { "Update available: version \($0)" } }

  var permissionsLine: String? {
    guard let permissions else { return nil }
    var parts: [String] = []
    if permissions.folderCount > 0 {
      parts.append(permissions.folderCount == 1 ? "1 shared folder" : "\(permissions.folderCount) shared folders")
    }
    if !permissions.grantedBots.isEmpty {
      parts.append("Allowed: \(permissions.grantedBots.joined(separator: ", "))")
    }
    if let screen = permissions.screenPermission, !screen.isEmpty {
      parts.append("Screen: \(screen)")
    }
    return parts.isEmpty ? nil : parts.joined(separator: " · ")
  }
}

/// Owned by a single Settings account. Discard a late response after an account change.
@MainActor @Observable final class MacSettingsState {
  var list: MacDeviceList?
  var checked: Date?
  /// Why the last read failed.
  var failure: String?
  var failed: Bool { failure != nil }
  var refreshing = false

  func load(_ store: AppStore) async {
    guard !refreshing, let api = store.api else { return }
    let scope = store.scope
    refreshing = true
    defer { refreshing = false }
    do {
      let response = try await MacDeviceList.load(api)
      guard !Task.isCancelled, api === store.api, scope == store.scope else { return }
      list = response.available ? response : nil
      checked = Date()
      failure = nil
    } catch {
      guard !Task.isCancelled, api === store.api, scope == store.scope else { return }
      if (error as? APIError)?.status == 404 { list = nil; failure = nil }
      else { failure = error.localizedDescription }
    }
  }
}

struct MacsView: View {
  let state: MacSettingsState
  private var list: MacDeviceList? { state.list }
  @Environment(AppStore.self) private var store
  @State private var revoking: MacDevice?
  @State private var busy = false
  @State private var error: String?

  var body: some View {
    Form {
      if state.failed {
        Section {
          Text("Couldn’t load Macs")
          if let checked = state.checked { Text("Last updated \(checked.formatted())").font(.footnote) }
          Button("Retry") { Task { await reload() } }
        }
      }
      Section {
        if (list?.devices ?? []).isEmpty {
          Text("No Macs linked").foregroundStyle(Palette.muted)
        }
        ForEach(list?.devices ?? []) { mac in
          HStack {
            VStack(alignment: .leading, spacing: 4) {
              Text(mac.name)
              if !state.failed { Text(mac.status()).font(.caption).foregroundStyle(mac.online ? Palette.accent : Palette.muted) }
              if let details = mac.detailsLine {
                Text(details).font(.caption2).foregroundStyle(Palette.muted)
              }
              if let update = mac.updateLine {
                Text(update).font(.caption2).foregroundStyle(Palette.accent)
              }
              if let perms = mac.permissionsLine {
                Text(perms).font(.caption2).foregroundStyle(Palette.muted)
              }
            }
            Spacer(minLength: 8)
            Button(role: .destructive) { revoking = mac } label: {
              Text("Revoke").modifier(DangerInk()).frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
            }.buttonStyle(.borderless)
              .accessibilityIdentifier("revokeMac-\(mac.id)")
          }
        }
      } footer: {
        Text("Install WildBots for Mac and choose Link this Mac to add one. Revoking disconnects the Mac at once, stops what it is running and deletes its credential.")
      }
      if let error { Section { ErrorBanner(message: error, dismiss: { self.error = nil }) } }
    }
    .householdListBackground().navigationTitle("Macs").navigationBarTitleDisplayMode(.inline)
    .toolbar {
      ToolbarItem(placement: .topBarTrailing) {
        Button { Task { await reload() } } label: { Image(systemName: "arrow.clockwise") }
          .accessibilityLabel("Refresh Macs")
          .disabled(busy || state.refreshing || store.sessionExpired)
      }
    }
    .disabled(busy || state.refreshing || store.sessionExpired)
    .refreshable { await reload() }
    .readsAgainOnReconnect(after: state.failure) { await reload() }
    .confirmationDialog(
      "Revoke \(revoking?.name ?? "this Mac")?", isPresented: Binding(get: { revoking != nil }, set: { if !$0 { revoking = nil } }),
      titleVisibility: .visible, presenting: revoking
    ) { mac in
      Button("Revoke", role: .destructive) { Task { await revoke(mac) } }
    } message: { _ in
      Text("Assistants can no longer use it. To use it again, link it again from the Mac.")
    }
  }

  private func reload() async {
    await state.load(store)
  }

  private func revoke(_ mac: MacDevice) async {
    guard let api = store.api else { return }
    busy = true
    defer { busy = false }
    do {
      try await MacDeviceList.revoke(mac.id, api: api)
      guard api === store.api else { return }
      state.list?.devices?.removeAll { $0.id == mac.id }
      await reload()
    } catch {
      self.error = error.localizedDescription
    }
  }
}
