import SwiftUI

struct ProviderUpdates: Decodable, Equatable {
  struct Batch: Decodable, Equatable {
    struct Item: Decodable, Equatable {
      enum State: String, Decodable { case queued, running, succeeded, failed }
      var harness: String
      var state: State
      var message: String?
    }
    var id: String
    var items: [Item]
  }
  var methods: [ProviderMethodInfo]
  var batch: Batch?

  var running: Bool {
    batch?.items.contains { $0.state == .queued || $0.state == .running } == true ||
      methods.contains { $0.update?.state == "running" }
  }
  var available: [ProviderMethodInfo] {
    methods.filter { ProviderUpdateRules.canUpdate(method: $0, canManageHousehold: true) }
  }
  var banner: String? {
    if running { return "Updating providers…" }
    switch available.count {
    case 0: return batch?.items.contains(where: { $0.state == .failed }) == true ? "Provider update failed" : nil
    case 1: return "1 provider update available"
    default: return "\(available.count) provider updates available"
    }
  }
  func result(for method: ProviderMethodInfo) -> Batch.Item? {
    batch?.items.first { $0.harness == method.harness }
  }
  func applyingVersions(to methods: [ProviderMethodInfo]) -> [ProviderMethodInfo] {
    methods.map { current in
      guard let latest = self.methods.first(where: { $0.harness == current.harness }) else { return current }
      var next = current
      next.cliVersion = latest.cliVersion
      next.cliAvailable = latest.cliAvailable
      next.cliReason = latest.cliReason
      next.update = latest.update
      return next
    }
  }
  var summary: [ProviderMethodInfo] {
    methods.filter { $0.update?.updateAvailable == true || $0.update?.state == "running" || result(for: $0) != nil }
  }
}

extension AppStore {
  var canUpdateProviders: Bool { bootstrap?.canManageHousehold == true && publishableScope != nil }

  func syncProviderVersions(_ methods: [ProviderMethodInfo], resetBatch: Bool = false) {
    guard canUpdateProviders, !startingProviderUpdates, providerUpdates?.running != true else { return }
    providerUpdateRead = nil
    providerUpdates = ProviderUpdates(methods: methods, batch: resetBatch ? nil : providerUpdates?.batch)
    providerUpdateError = nil
  }

  /// A new batch supersedes an older poll. A late GET must never re-enable the update button.
  func refreshProviderUpdates(start: Bool = false) async {
    guard canUpdateProviders, !startingProviderUpdates else { return }
    if start {
      guard let providerUpdates, !providerUpdates.running, !providerUpdates.available.isEmpty else { return }
      startingProviderUpdates = true
    } else if providerUpdateRead != nil { return }
    let read = UUID()
    providerUpdateRead = read
    defer {
      if providerUpdateRead == read {
        providerUpdateRead = nil
        startingProviderUpdates = false
      }
    }
    let result: Result<ProviderUpdates, Error>? = await attempt(household: start, current: {
      self.providerUpdateRead == read && self.canUpdateProviders
    }) { request in
      let path = "/provider-accounts/updates"
      if start { return try await request.api.write(path, [String: String](), method: "POST") }
      return try await request.api.get(path)
    }
    switch result {
    case .success(let next):
      if start || providerUpdates?.running == true && !next.running { clearModelCache() }
      providerUpdates = next
      providerUpdateError = nil
    case .failure(let error):
      providerUpdateError = error.localizedDescription
    case nil: break
    }
  }
}

struct ProviderUpdatesBanner: View {
  let title: String
  let show: () -> Void
  var body: some View {
    Button(action: show) {
      HStack(spacing: 10) {
        Image(systemName: "arrow.down.circle").foregroundStyle(Palette.accent)
        Text(title).font(.subheadline.weight(.semibold)).multilineTextAlignment(.leading)
        Spacer(minLength: 0)
        Image(systemName: "chevron.forward").font(.footnote).foregroundStyle(Palette.muted)
      }
      .padding(.horizontal, 12).padding(.vertical, 8).frame(minHeight: 44)
      .background(Palette.accent.opacity(0.1), in: RoundedRectangle(cornerRadius: 12))
    }.buttonStyle(.homeRow)
      .accessibilityIdentifier("providerUpdatesBanner")
      .accessibilityHint("Review versions and update providers")
  }
}

struct ProviderUpdatesSheet: View {
  @Environment(AppStore.self) private var store
  @Environment(\.dismiss) private var dismiss
  var body: some View {
    NavigationStack {
      Form {
        if let error = store.providerUpdateError {
          Section {
            Text(error).foregroundStyle(Palette.attention)
            Button("Check again") { Task { await store.refreshProviderUpdates() } }
          }
        }
        if let updates = store.providerUpdates, store.canUpdateProviders {
          Section {
            ForEach(updates.summary) { method in
              row(method, result: updates.result(for: method))
            }
            if updates.summary.isEmpty { Text("No provider updates available.") }
          } footer: {
            if updates.running { Text("You can close this sheet. Updates continue on the server.") }
            else if !updates.available.isEmpty { Text("Update all installs eligible provider CLIs for the whole household.") }
          }
          if !updates.available.isEmpty && !updates.running {
            Button(store.startingProviderUpdates ? "Starting…" : "Update all") {
              Task { await store.refreshProviderUpdates(start: true) }
            }
            .buttonStyle(.accentProminent)
            .disabled(store.startingProviderUpdates)
            .accessibilityIdentifier("startProviderUpdates")
          }
        }
      }
      .householdListBackground()
      .navigationTitle("Provider updates")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .confirmationAction) {
          Button("Done") { dismiss() }.accessibilityIdentifier("closeProviderUpdates")
        }
      }
    }
    .onChange(of: store.canUpdateProviders) { _, allowed in if !allowed { dismiss() } }
  }

  private func row(_ method: ProviderMethodInfo, result: ProviderUpdates.Batch.Item?) -> some View {
    HStack(alignment: .top, spacing: 12) {
      ProviderIcon(provider: method.vendor, harness: method.harness, size: 20)
      VStack(alignment: .leading, spacing: 4) {
        Text(method.displayName).font(.headline)
        if let version = method.cliVersion {
          if let latest = method.update?.latestVersion, method.update?.updateAvailable == true {
            Text("v\(version) → v\(latest)").font(.footnote.monospacedDigit())
          } else { Text("v\(version)").font(.footnote.monospacedDigit()) }
        }
        Group {
          switch result?.state {
          case .queued: Text("Queued")
          case .running: Text("Updating…")
          case .succeeded: Text(result?.message ?? "Updated").foregroundStyle(Palette.accent)
          case .failed: Text(result?.message ?? "Update failed").foregroundStyle(Palette.attention)
          case nil:
            if method.update?.state == "running" { Text("Updating…") }
            else if method.update?.canUpdate != true { Text("Requires a manual update") }
          }
        }.font(.subheadline)
      }
    }.padding(.vertical, 4)
  }
}

/// The server keeps updating after a sheet closes. Poll once for the whole signed-in session.
struct ProviderUpdatesWatch: ViewModifier {
  @Environment(AppStore.self) private var store
  func body(content: Content) -> some View {
    let enabled = store.canUpdateProviders
    let running = store.providerUpdates?.running == true
    let scope = enabled ? store.scope : nil
    content
      .task(id: scope) {
        if enabled { await store.refreshProviderUpdates() }
        else { store.providerUpdates = nil; store.providerUpdateError = nil }
      }
      .pollWhileActive(id: "provider-updates|\(scope ?? "")|\(running)", every: .seconds(running ? 2 : 300)) {
        if enabled { await store.refreshProviderUpdates() }
      }
  }
}
