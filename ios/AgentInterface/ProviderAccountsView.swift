import SwiftUI

/// Settings page for viewing, updating CLIs, connecting, rotating, and removing model provider accounts.
struct ProviderAccountsView: View {
  @Environment(AppStore.self) private var store
  @Environment(\.colorScheme) private var scheme
  @State private var overview: ProviderAccountsOverview?
  @State private var loading = true
  @State private var refreshing = false
  @State private var busyId: String?
  @State private var error: String?
  @State private var notice: String?
  @State private var connectTarget: ProviderConnectTarget?
  @State private var rotatingAccount: ProviderAccount?
  @State private var rotatedKey = ""
  @State private var renamingAccount: ProviderAccount?
  @State private var renamedLabel = ""
  @State private var removingAccount: ProviderAccount?
  @State private var editingRouting = false
  @State private var reviewingUpdates = false
  private var accounts: [ProviderAccount] { overview?.accounts ?? [] }
  private var methods: [ProviderMethodInfo] { overview?.methods ?? [] }
  private var personal: [ProviderAccount] { accounts.filter { $0.scope == "personal" } }
  private var household: [ProviderAccount] { accounts.filter { $0.scope == "household" } }
  var body: some View {
    Form {
      Group {
        if let error { Section { ErrorBanner(message: error, dismiss: { self.error = nil }) } }
        if let notice { Section { NoticeBanner(message: notice) { self.notice = nil } } }
        if loading && overview == nil {
          Section { ProgressView("Loading model accounts…") }
        }
        if let overview {
          Section {
            if overview.canManageHousehold, let routing = overview.routing {
              routingButton(routing)
            }
            DisclosureGroup("How usage is billed") {
              Text("Model turns, fallbacks and native media tools use the selected provider account. Its plan and usage limits apply.")
              Text("WildBots uses the OpenAI API for its image_generate tool, speech and transcription. Live Talk uses OpenAI or xAI. These API calls are billed separately.")
              if overview.canManageHousehold, let routing = overview.routing {
                RoutingKeyStatus(routing: routing)
              }
            }.font(.subheadline)
          }
        }
        Section {
          quickConnectButton(harness: "codex")
          quickConnectButton(harness: "claude-code")
          if let extra = overview?.methods.filter({ $0.harness != "codex" && $0.harness != "claude-code" }), !extra.isEmpty {
            ForEach(extra, id: \.harness) { method in
              quickConnectButton(harness: method.harness)
            }
          }
        } header: {
          Text("Connect a provider")
        } footer: {
          Text("Use a CLI sign-in or encrypted API key. OpenCode uses an OpenRouter key.")
        }
        if !methods.isEmpty {
          Section {
            if overview?.canManageHousehold == true, store.canUpdateProviders,
              let updates = store.providerUpdates, updates.banner != nil {
              let canStart = !updates.running && !updates.available.isEmpty
              Button(canStart ? "Update all" : "View update status") {
                reviewingUpdates = true
                if canStart { Task { await store.refreshProviderUpdates(start: true) } }
              }.disabled(busyId != nil || store.startingProviderUpdates || refreshing)
                .accessibilityIdentifier("updateAllProviders")
            }
            ForEach(methods) { method in providerCliRow(method) }
          } header: { Text("Provider CLIs") } footer: {
            Text("Features and native media tools depend on the installed CLI, model and account.")
          }
        }
        if !personal.isEmpty {
          Section("Yours") {
            ForEach(personal) { account in accountRow(account) }
          }
        }
        if !household.isEmpty {
          Section("Household") {
            ForEach(household) { account in accountRow(account) }
          }
        }
        if !loading && error == nil && accounts.isEmpty {
          Section {
            Text("Connect a provider above to choose its models.")
              .font(.footnote).foregroundStyle(Palette.muted)
          }
        }
      }.listRowBackground(Palette.raised(scheme))
    }
    .householdListBackground()
    .navigationTitle("Model accounts")
    .navigationBarTitleDisplayMode(.inline)
    .accessibilityIdentifier("modelAccountsForm")
    .toolbar {
      ToolbarItem(placement: .topBarTrailing) {
        Button { Task { await load(refresh: true) } } label: {
          if refreshing { ProgressView().controlSize(.small) }
          else { Image(systemName: "arrow.clockwise") }
        }
        .accessibilityLabel("Refresh model accounts")
        .accessibilityIdentifier("refreshModelAccounts")
        .disabled(loading || refreshing || busyId != nil)
      }
    }
    .task(id: store.scope) { await load() }
    .refreshable { await load(refresh: true) }
    .readsAgainOnReconnect(after: error) { await load() }
    .sheet(isPresented: $reviewingUpdates) { ProviderUpdatesSheet() }
    .onChange(of: store.providerUpdates) { _, next in
      guard let next, overview?.canManageHousehold == true else { return }
      let merged = next.applyingVersions(to: methods)
      overview?.methods = merged
    }
    .sheet(isPresented: $editingRouting) {
      if overview?.canManageHousehold == true, let routing = overview?.routing {
        HouseholdRoutingView(saved: routing) { result in
          overview?.routing = result
          notice = "Household defaults saved."
          Task { await load() }
        }
      }
    }
    .sheet(item: $connectTarget) { target in
      ProviderConnectSheet(harness: target.harness, existingAccount: target.existingAccount) {
        connectTarget = nil
        notice = "Connected \(Harness.label(target.harness))."
        store.clearModelCache()
        Task { await load() }
      }
    }
    .alert("Rename account", isPresented: Binding(
      get: { renamingAccount != nil },
      set: { if !$0 { renamingAccount = nil; renamedLabel = "" } }
    )) {
      HintField("Account label", text: $renamedLabel)
      Button("Save name") {
        if let account = renamingAccount { Task { await renameAccount(account) } }
      }
      Button("Cancel", role: .cancel) { renamingAccount = nil; renamedLabel = "" }
    } message: {
      if let account = renamingAccount { Text("Enter a new label for \(account.label).") }
    }
    .alert("Rotate API key", isPresented: Binding(
      get: { rotatingAccount != nil },
      set: { if !$0 { rotatingAccount = nil; rotatedKey = "" } }
    )) {
      HintField(secure: "New API key", text: $rotatedKey)
      Button("Save key") {
        if let account = rotatingAccount { Task { await rotateKey(account) } }
      }
      Button("Cancel", role: .cancel) { rotatingAccount = nil; rotatedKey = "" }
    } message: {
      if let account = rotatingAccount { Text("Enter a new API key for \(account.label).") }
    }
    .confirmationDialog(
      removingAccount.map { "Remove \($0.label)?" } ?? "Remove account?",
      isPresented: Binding(get: { removingAccount != nil }, set: { if !$0 { removingAccount = nil } }),
      titleVisibility: .visible
    ) {
      Button("Remove", role: .destructive) {
        if let account = removingAccount { Task { await remove(account) } }
      }
      Button("Keep account", role: .cancel) { removingAccount = nil }
    }
  }
  private func routingButton(_ routing: HouseholdRouting) -> some View {
    Button { editingRouting = true } label: {
      HStack(spacing: 12) {
        Image(systemName: "arrow.triangle.branch").foregroundStyle(Palette.accent)
        VStack(alignment: .leading, spacing: 3) {
          Text("Household defaults").foregroundStyle(.primary)
          Text(routing.summary).font(.footnote).foregroundStyle(Palette.muted)
          Text("Images · \(routing.images.title)").font(.footnote).foregroundStyle(Palette.muted)
        }
        Spacer()
        Image(systemName: "chevron.forward").font(.footnote).foregroundStyle(Palette.muted)
      }.frame(minHeight: 44)
    }.buttonStyle(.plain).accessibilityIdentifier("householdRouting")
      .disabled(loading || refreshing || busyId != nil)
  }
  @ViewBuilder private func quickConnectButton(harness: String) -> some View {
    let info = methods.first { $0.harness == harness }
    let connected = accounts.filter { $0.harnesses.contains(harness) && $0.state == "connected" }.count
    Button { connectTarget = ProviderConnectTarget(harness: harness, existingAccount: nil) } label: {
      HStack(spacing: 12) {
        ProviderIcon(harness: harness, size: 18).foregroundStyle(.primary)
        VStack(alignment: .leading, spacing: 2) {
          Text(connected == 0 ? "Connect \(Harness.label(harness))" : "Add \(Harness.label(harness)) account")
            .foregroundStyle(.primary)
          Text(connected > 0
            ? "\(connected) connected \(connected == 1 ? "account" : "accounts")"
            : info?.hostLoginDetected == true
              ? "Signed in on host\(info?.hostLoginLabel.map { " (\($0))" } ?? "")"
              : harness == "codex"
                ? "Sign in with ChatGPT or add an OpenAI API key"
                : harness == "claude-code"
                  ? "Sign in with Claude Code or add an Anthropic API key"
                  : "Add a provider account")
            .font(.caption).foregroundStyle(Palette.muted)
        }
        Spacer()
        Image(systemName: "plus.circle").foregroundStyle(Palette.accent)
      }.frame(minHeight: 44)
    }.buttonStyle(.plain).accessibilityIdentifier("connectProvider.\(harness)")
  }
  @ViewBuilder private func providerCliRow(_ method: ProviderMethodInfo) -> some View {
    let updating = busyId == "cli:\(method.harness)" || method.update?.state == "running"
    let canUpdate = ProviderUpdateRules.canUpdate(method: method, canManageHousehold: overview?.canManageHousehold == true)
    let badge = ProviderUpdateRules.statusBadge(for: method)
    VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 8) {
        ProviderIcon(provider: method.vendor, harness: method.harness, size: 16).foregroundStyle(.primary)
        VStack(alignment: .leading, spacing: 2) {
          HStack(spacing: 6) {
            Text(method.displayName).font(.headline)
            if let version = method.cliVersion, !version.isEmpty {
              Text("v\(version)").font(.caption.monospaced()).foregroundStyle(Palette.muted)
            }
          }
          Text(ProviderUpdateRules.subtitle(for: method))
            .font(.caption).foregroundStyle(Palette.muted)
        }
        Spacer()
        if !canUpdate, let badge {
          let tint: Color = badge.tone == .connected ? Palette.accent : badge.tone == .update ? Palette.attention : Palette.muted
          Text(badge.label)
            .font(.caption2.weight(.semibold))
            .padding(.horizontal, 8).padding(.vertical, 3)
            .foregroundStyle(tint)
            .overlay(Capsule().stroke(tint, lineWidth: 1))
        }
      }
      if let capabilities = method.capabilities {
        ProviderCapabilitySummary(method: method, capabilities: capabilities)
      }
      if canUpdate {
        Button(ProviderUpdateRules.updateButtonLabel(for: method, updating: updating)) {
          Task { await updateProviderCli(method) }
        }
        .buttonStyle(.accentProminent)
        .font(.footnote)
        .disabled(updating || busyId != nil || store.startingProviderUpdates || store.providerUpdates?.running == true)
        .accessibilityIdentifier("updateProviderCli.\(method.harness)")
      }
    }.padding(.vertical, 4)
  }
  @ViewBuilder private func accountRow(_ account: ProviderAccount) -> some View {
    let busy = busyId == account.id
    let anyBusy = busyId != nil
    VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 8) {
        ProviderIcon(provider: account.vendor, harness: account.harnesses.first, size: 16).foregroundStyle(.primary)
        Text(account.label).font(.headline)
        Spacer()
        Text(stateLabel(account.state))
          .font(.caption2.weight(.semibold))
          .padding(.horizontal, 8).padding(.vertical, 3)
          .foregroundStyle(account.state == "connected" ? Palette.accent : Palette.danger)
          .overlay(Capsule().stroke(account.state == "connected" ? Palette.accent : Palette.danger, lineWidth: 1))
      }
      HStack(spacing: 10) {
        Text(account.harnesses.map(Harness.label).joined(separator: ", "))
        Text(sourceSummary(account))
        if let email = account.accountLabel, !email.isEmpty { Text(email) }
      }.font(.caption).foregroundStyle(Palette.muted)
      Text(account.usedBy == 1 ? "Used by 1 assistant" : "Used by \(account.usedBy) assistants")
        .font(.caption).foregroundStyle(Palette.muted)
      if let detail = account.detail, !detail.isEmpty {
        Text(detail).font(.caption).foregroundStyle(Palette.muted)
      }
      if account.canManage {
        WrapLayout(spacing: 12, lineSpacing: 8) {
          if account.source == "cli_login" && account.state != "connected",
            let harness = account.harnesses.first,
            harness != "grok" || overview?.signInAccounts != nil || (account.useHostHome == true && overview?.canManageHousehold == true)
          {
            Button("Sign in") {
              connectTarget = ProviderConnectTarget(harness: harness, existingAccount: account)
            }.buttonStyle(.accentProminent).disabled(anyBusy)
          }
          if account.source == "cli_login" && account.useHostHome != true && account.state == "connected" {
            Button(busy ? "Signing out…" : "Sign out") { Task { await signOut(account) } }
              .buttonStyle(.bordered).disabled(anyBusy)
          }
          Button("Rename") { renamedLabel = account.label; renamingAccount = account }
            .buttonStyle(.bordered).disabled(anyBusy)
          if account.source == "stored_key" {
            Button("Rotate key") { rotatedKey = ""; rotatingAccount = account }
              .buttonStyle(.bordered).disabled(anyBusy)
          }
          Button(role: .destructive) { removingAccount = account } label: { Text("Remove").modifier(DangerInk()) }
            .buttonStyle(.bordered).disabled(anyBusy)
        }.font(.footnote)
      }
    }.padding(.vertical, 4)
  }
  private func stateLabel(_ state: String) -> String {
    switch state {
    case "connected": "Connected"
    case "signed_out": "Signed out"
    case "invalid": "Needs attention"
    default: "Unavailable"
    }
  }
  private func sourceSummary(_ account: ProviderAccount) -> String {
    if account.signInFor == "shared" { return "Subscription for shared assistants" }
    if account.signInFor == "mine" { return "Subscription for your own assistants" }
    if account.source == "cli_login" { return account.useHostHome == true ? "Host CLI login" : "CLI subscription" }
    if account.source == "stored_key" { return account.keyHint.map { "API key · ••••\($0)" } ?? "Stored API key" }
    return account.envVar.map { "Host env · \($0)" } ?? "Host environment"
  }
  private func load(refresh: Bool = false) async {
    if refresh { refreshing = true; store.clearModelCache() }
    else { loading = true }
    error = nil
    let path = refresh ? "/provider-accounts?refresh=1" : "/provider-accounts"
    if let next: ProviderAccountsOverview = await store.run(error: $error, { try await $0.api.get(path) }) {
      overview = next
      if next.canManageHousehold { store.syncProviderVersions(next.methods) }
    }
    loading = false
    refreshing = false
  }
  private func updateProviderCli(_ method: ProviderMethodInfo) async {
    guard busyId == nil else { return }
    busyId = "cli:\(method.harness)"; error = nil; notice = nil
    defer { busyId = nil }
    let result: ProviderUpdateResult? = await store.run(error: $error) {
      try await $0.api.write("/provider-accounts/providers/\(APIClient.component(method.harness))/update", EmptyBody(), method: "POST")
    }
    if let result {
      notice = result.message.isEmpty ? "Updated \(method.displayName)." : result.message
      store.clearModelCache()
      if var current = overview {
        current.methods = current.methods.map { $0.harness == method.harness ? result.method : $0 }
        overview = current
        store.syncProviderVersions(current.methods, resetBatch: true)
      }
    }
  }
  private func signOut(_ account: ProviderAccount) async {
    guard busyId == nil else { return }
    busyId = account.id; error = nil; notice = nil
    defer { busyId = nil }
    let result: ProviderAccount? = await store.run(error: $error) {
      try await $0.api.write("/provider-accounts/\(APIClient.component(account.id))/sign-out", EmptyBody(), method: "POST")
    }
    if result != nil {
      notice = "Signed out of \(account.label)."
      store.clearModelCache()
      await load()
    }
  }
  private func renameAccount(_ account: ProviderAccount) async {
    guard busyId == nil else { return }
    let nextLabel = Utf16Limit.clip(renamedLabel.trimmingCharacters(in: .whitespacesAndNewlines), to: Harness.maxAccountLabel)
    guard !nextLabel.isEmpty else { return }
    busyId = account.id; error = nil; notice = nil
    defer { renamedLabel = ""; renamingAccount = nil; busyId = nil }
    struct PatchBody: Encodable { var label: String }
    let result: ProviderAccount? = await store.run(error: $error) {
      try await $0.api.write("/provider-accounts/\(APIClient.component(account.id))", PatchBody(label: nextLabel), method: "PATCH")
    }
    if result != nil {
      notice = "Renamed account to \(nextLabel)."
      store.clearModelCache()
      await load()
    }
  }
  private func rotateKey(_ account: ProviderAccount) async {
    guard busyId == nil else { return }
    let key = rotatedKey.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !key.isEmpty else { return }
    busyId = account.id; error = nil; notice = nil
    defer { rotatedKey = ""; rotatingAccount = nil; busyId = nil }
    struct PatchBody: Encodable { var apiKey: String }
    let result: ProviderAccount? = await store.run(error: $error) {
      try await $0.api.write("/provider-accounts/\(APIClient.component(account.id))", PatchBody(apiKey: key), method: "PATCH")
    }
    if result != nil {
      notice = "Updated API key for \(account.label)."
      store.clearModelCache()
      await load()
    }
  }
  private func remove(_ account: ProviderAccount) async {
    guard busyId == nil else { return }
    busyId = account.id; error = nil; notice = nil
    defer { removingAccount = nil; busyId = nil }
    struct OkBody: Decodable { var ok: Bool? }
    let result: OkBody? = await store.run(error: $error) {
      try await $0.api.write("/provider-accounts/\(APIClient.component(account.id))", EmptyBody(), method: "DELETE")
    }
    if result != nil {
      notice = "Removed \(account.label)."
      store.clearModelCache()
      await load()
    }
  }
}

private struct ProviderConnectTarget: Identifiable {
  let harness: String
  let existingAccount: ProviderAccount?
  var id: String { "\(harness):\(existingAccount?.id ?? "new")" }
}

/// Explicit lifecycle for `ProviderConnectSheet`, replacing loose `busy`/`flow`/polling flags so
/// cancellation, checking, and account-scope changes cannot race with pending flow polls.
enum ConnectFlowPhase: Equatable {
  case idle
  case submitting
  case polling(ProviderLoginFlow)
  case checking(ProviderLoginFlow)
  case cancelling(ProviderLoginFlow)
  case done

  var isBusy: Bool {
    switch self {
    case .submitting, .checking, .cancelling: return true
    case .idle, .polling, .done: return false
    }
  }

  var activeFlow: ProviderLoginFlow? {
    switch self {
    case .polling(let flow), .checking(let flow), .cancelling(let flow): return flow
    case .idle, .submitting, .done: return nil
    }
  }

  var pollingFlowId: String? {
    if case .polling(let flow) = self, flow.status == "pending" { return flow.flowId }
    return nil
  }

  static let expiredMessage = "This sign-in expired. Start again."

  func acceptsPollUpdate(for flowId: String) -> Bool {
    if case .polling(let current) = self {
      return current.flowId == flowId && current.status == "pending"
    }
    return false
  }

  /// Handles a failed status poll for `flowId`. A 404 ends the expired flow and returns to `.idle`;
  /// other errors stay in `.polling` so the next tick can recover.
  mutating func applyPollFailure(status: Int?, message: String, for flowId: String) -> String? {
    guard acceptsPollUpdate(for: flowId) else { return nil }
    if status == 404 {
      self = .idle
      return Self.expiredMessage
    }
    return message
  }
}

/// Inline connect sheet for hooking up Codex, Claude Code, or API-key providers from iOS.
struct ProviderConnectSheet: View {
  var harness: String
  var existingAccount: ProviderAccount? = nil
  var fallbackShared: Bool? = nil
  var onConnected: () -> Void
  @Environment(AppStore.self) private var store
  @Environment(\.dismiss) private var dismiss
  @Environment(\.openURL) private var openURL
  @State private var overview: ProviderAccountsOverview?
  @State private var choice: String?
  private var accountChoice: ProviderAccountChoice? { choice.flatMap(ProviderAccountChoice.init) }
  private var source: String { choice == "host_cli" || accountChoice != nil ? "cli_login" : choice ?? "" }
  @State private var code = ""
  /// The sign-in whose code has been sent, so it is not sent twice.
  @State private var sentFlowId: String?
  private var effectiveScope: String {
    if source == "cli_login" || overview?.canManageHousehold != true { return "personal" }
    return fallbackShared == true ? "household" : scope
  }
  @State private var scope = "personal"
  @State private var label = ""
  @State private var apiKey = ""
  @State private var envVar = ""
  @State private var phase: ConnectFlowPhase = .idle
  @State private var error: String?
  /// Which copy button just copied, shown as Copied for a moment.
  @State private var copied: String?
  @State private var copies = 0
  private var busy: Bool { phase.isBusy }
  /// What the sheet is waiting on, said beside a spinner.
  private var progressLabel: String? {
    switch phase {
    case .submitting: "Connecting…"
    case .checking: "Checking sign-in…"
    case .cancelling: "Cancelling…"
    case .polling(let flow) where flow.status == "pending": "Waiting for you to finish signing in…"
    default: nil
    }
  }
  private func copy(_ text: String, as what: String) {
    UIPasteboard.general.string = text
    copied = what
    copies += 1
    AccessibilityNotification.Announcement("Copied").post()
    let copy = copies
    Task {
      try? await Task.sleep(for: .seconds(2))
      if copies == copy { copied = nil }
    }
  }
  private func copyLabel(_ title: String, _ what: String) -> some View {
    Label(copied == what ? "Copied" : title, systemImage: copied == what ? "checkmark" : "doc.on.doc")
      .contentTransition(.opacity)
  }
  private var flow: ProviderLoginFlow? { phase.activeFlow }
  private var method: ProviderMethodInfo? { overview?.methods.first { $0.harness == harness } }
  private func safeExternalURL(_ raw: String?) -> URL? {
    guard let raw, let url = URL(string: raw), let scheme = url.scheme?.lowercased() else { return nil }
    if scheme == "https" { return url }
    if scheme == "http", let host = url.host?.lowercased(), host == "localhost" || host == "127.0.0.1" { return url }
    return nil
  }
  var body: some View {
    NavigationStack {
      Form {
        if let error { Section { ErrorBanner(message: error) } }
        if let progressLabel {
          Section {
            HStack(spacing: 10) { ProgressView(); Text(progressLabel).foregroundStyle(Palette.muted) }
              .accessibilityElement(children: .combine).accessibilityIdentifier("providerConnectProgress")
          }
        }
        if let flow {
          Section("Sign in") {
            Text(flow.message)
            if let code = flow.userCode {
              LabeledContent("Code") { Text(code).font(.title3.monospaced().bold()) }
              Button { copy(code, as: "code") } label: { copyLabel("Copy code", "code") }
                .accessibilityLabel(copied == "code" ? "Copied" : "Copy code")
            }
            if let command = flow.command {
              Text(command).font(.caption.monospaced()).textSelection(.enabled)
              Button { copy(command, as: "command") } label: { copyLabel("Copy command", "command") }
                .accessibilityLabel(copied == "command" ? "Copied" : "Copy command")
            }
            if let url = safeExternalURL(flow.url) {
              Button("Open sign-in page") { openURL(url) }
            }
            if flow.kind == "paste_code" && flow.status == "pending" {
              HintField("Code from the sign-in page", text: $code)
                .textInputAutocapitalization(.never).autocorrectionDisabled()
                .disabled(sentFlowId == flow.flowId)
                .accessibilityIdentifier("providerSignInCode")
              Button(sentFlowId == flow.flowId ? "Checking the code…" : "Send code") {
                Task { await sendCode() }
              }.disabled(busy || sentFlowId == flow.flowId
                || code.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
            Button("Check again") { Task { await check(accountId: flow.accountId) } }.disabled(busy)
          }
        } else if let existing = existingAccount {
          if !busy {
            Button("Start again") { Task { await startExistingSignIn(existing) } }
          }
        } else {
          if let method {
            connectionForm(method).disabled(busy)
          } else if error == nil { ProgressView("Loading connection methods…") }
          else { Button("Retry") { Task { await loadOverview() } } }
        }
      }.navigationTitle(existingAccount.map { "Sign in to \($0.label)" } ?? "Connect \(Harness.label(harness))").navigationBarTitleDisplayMode(.inline)
        .toolbar {
          ToolbarItem(placement: .cancellationAction) {
            Button("Close") { Task { await closeAndCancel() } }.disabled(busy)
          }
        }
        .task { await loadOverview() }
        .task(id: "\(store.scope ?? "")|\(phase.pollingFlowId ?? "")") { await pollPendingFlow() }
        .animation(.default, value: copied)
        .sensoryFeedback(.selection, trigger: copies)
    }
    // A swipe would skip Close, which cancels a sign-in still waiting on the server.
    .interactiveDismissDisabled(busy || flow != nil)
  }
  private func option(_ id: String, _ title: String) -> some View {
    Button {
      guard choice != id else { return }
      choice = id
      scope = "personal"; label = ""; apiKey = ""; envVar = ""; error = nil
    } label: {
      HStack {
        Text(title)
        Spacer()
        if choice == id { Image(systemName: "checkmark") }
      }
    }.accessibilityAddTraits(choice == id ? .isSelected : []).accessibilityIdentifier("providerMethod.\(id)")
  }

  @ViewBuilder private func connectionForm(_ method: ProviderMethodInfo) -> some View {
    Section("Connection method") {
      if let accounts = overview?.signInAccounts {
        // Assistants run as their own accounts, so the sign-in is made in one of those.
        let options = ProviderAccountChoice.available(method, accounts).filter {
          fallbackShared == nil || ($0 == .shared) == fallbackShared
        }
        ForEach(options) { option($0.rawValue, $0.title) }
        if method.sources.contains("cli_login") && options.isEmpty {
          Text("A subscription sign-in is not available for your assistants here yet. Ask whoever runs the server, or use an API key.")
            .font(.footnote).foregroundStyle(Palette.muted)
        }
      } else if method.sources.contains("cli_login") && fallbackShared != true {
        if overview?.canManageHousehold == true && method.hostLoginDetected == true {
          option("host_cli", "Use existing host sign-in")
        }
        if harness == "grok" && !(overview?.canManageHousehold == true && method.hostLoginDetected == true) {
          Text("A household administrator can connect an existing Grok sign-in on the server. You can also use an xAI API key.")
            .font(.footnote).foregroundStyle(Palette.muted)
        }
        if Harness.supportsIsolatedCliLogin(harness) {
          option("cli_login", harness == "codex" ? "Sign in with ChatGPT (device code)" : "Sign in with \(Harness.label(harness)) CLI")
        }
      }
      if method.sources.contains("stored_key") { option("stored_key", "API key") }
      if overview?.canManageHousehold == true && method.sources.contains("host_env") {
        option("host_env", "Host environment variable")
      }
    }
    if choice != nil {
      Section {
        HintField("Optional label", text: $label)
        if source == "stored_key" {
          let name = switch harness {
          case "claude-code": "Anthropic"
          case "codex": "OpenAI"
          case "opencode": "OpenRouter"
          case "grok": "xAI"
          default: Harness.label(harness)
          }
          HintField(secure: "\(name) API key", text: $apiKey)
        } else if source == "host_env" {
          HintField("Environment variable", hint: method.defaultEnvVar ?? "API_KEY", text: $envVar)
            .textInputAutocapitalization(.characters).autocorrectionDisabled()
        }
        if source != "cli_login" && overview?.canManageHousehold == true && fallbackShared != true {
          Picker("Scope", selection: $scope) {
            Text("Personal").tag("personal")
            Text("Household").tag("household")
          }.pickerStyle(.segmented)
        }
        Text(accountChoice?.audience ?? (source == "cli_login"
          ? "Owned by you. Your personal assistants and household assistants can use this sign-in."
          : effectiveScope == "household" ? "Owned by the household. Available to all assistants." : "Owned by you. Available to your personal assistants."))
          .font(.footnote).accessibilityIdentifier("providerAudience")
        Button(choice == "cli_login" || accountChoice != nil ? "Start sign-in" : "Connect") { Task { await connect() } }
          .disabled(source == "stored_key" && apiKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ||
            source == "host_env" && envVar.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && (method.defaultEnvVar ?? "").isEmpty)
      }
    }
  }
  private func loadOverview() async {
    overview = await store.run(error: $error) { try await $0.api.get("/provider-accounts") }
    if let existing = existingAccount, phase == .idle {
      await startExistingSignIn(existing)
    }
  }
  private func startExistingSignIn(_ existing: ProviderAccount) async {
    guard phase == .idle else { return }
    phase = .submitting; error = nil
    let started: ProviderLoginFlow? = await store.run(error: $error) {
      try await $0.api.write("/provider-accounts/\(APIClient.component(existing.id))/sign-in", EmptyBody(), method: "POST")
    }
    guard phase == .submitting else { return }
    if let started {
      if started.status == "approved" || started.kind == "connected" {
        phase = .done
        onConnected(); dismiss()
      } else {
        phase = .polling(started)
      }
    } else {
      phase = .idle
    }
  }
  private func defaultLabel(for source: String) -> String {
    let base = Harness.label(harness)
    if source == "stored_key" { return "\(base) API key" }
    if source == "host_env" { return "\(base) (host env)" }
    if harness == "codex" { return "Codex (ChatGPT)" }
    return base
  }
  private func connect() async {
    guard phase == .idle else { return }
    phase = .submitting; error = nil
    struct Body: Encodable {
      var harness: String; var source: String; var scope: String
      var label: String?; var apiKey: String?; var envVar: String?; var useHostHome: Bool?; var forShared: Bool?
    }
    let trimmedLabel = Utf16Limit.clip(label.trimmingCharacters(in: .whitespacesAndNewlines), to: Harness.maxAccountLabel)
    let resolvedEnv = envVar.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      ? method?.defaultEnvVar
      : envVar.trimmingCharacters(in: .whitespacesAndNewlines)
    let body = Body(
      harness: harness,
      source: source,
      scope: effectiveScope,
      label: trimmedLabel.isEmpty ? defaultLabel(for: source) : trimmedLabel,
      apiKey: source == "stored_key" ? apiKey.trimmingCharacters(in: .whitespacesAndNewlines) : nil,
      envVar: source == "host_env" ? resolvedEnv : nil,
      useHostHome: source == "cli_login" && accountChoice == nil ? (choice == "host_cli") : nil,
      forShared: accountChoice.map { $0 == .shared }
    )
    let result: CreateProviderAccountResponse? = await store.run(error: $error) {
      try await $0.api.write("/provider-accounts", body, method: "POST")
    }
    apiKey = ""
    guard phase == .submitting else { return }
    if let result {
      if let nextFlow = result.flow, nextFlow.status == "pending" {
        phase = .polling(nextFlow)
      } else if result.account.state == "connected" {
        phase = .done
        onConnected(); dismiss()
      } else {
        phase = .idle
        error = result.account.detail ?? "Account was saved, but sign-in could not start. Try again."
      }
    } else {
      phase = .idle
    }
  }
  private func sendCode() async {
    guard case .polling(let active) = phase else { return }
    struct Body: Encodable { var code: String }
    let body = Body(code: code.trimmingCharacters(in: .whitespacesAndNewlines))
    error = nil
    let next: ProviderLoginFlow? = await store.run(error: $error) {
      try await $0.api.write(
        "/provider-accounts/flows/\(APIClient.component(active.flowId))/code", body, method: "POST")
    }
    guard let next, phase.acceptsPollUpdate(for: active.flowId) else { return }
    code = ""
    sentFlowId = next.flowId
    phase = .polling(next)
  }
  private func pollPendingFlow() async {
    guard let flowId = phase.pollingFlowId else { return }
    let startedScope = store.scope
    while !Task.isCancelled {
      try? await Task.sleep(for: .milliseconds(2500))
      guard !Task.isCancelled, store.scope == startedScope, let api = store.api,
        phase.acceptsPollUpdate(for: flowId)
      else { return }
      let next: ProviderLoginFlow
      do {
        next = try await api.get("/provider-accounts/flows/\(APIClient.component(flowId))")
      } catch {
        guard !Task.isCancelled, store.scope == startedScope else { return }
        let apiError = error as? APIError
        if let message = phase.applyPollFailure(
          status: apiError?.status,
          message: error.localizedDescription,
          for: flowId
        ) {
          self.error = message
        }
        guard phase.acceptsPollUpdate(for: flowId) else { return }
        continue
      }
      guard !Task.isCancelled, store.scope == startedScope, phase.acceptsPollUpdate(for: flowId) else { return }
      error = nil
      if next.status == "approved" {
        phase = .done
        onConnected(); dismiss(); return
      }
      phase = .polling(next)
      if next.status != "pending" {
        error = next.message
        return
      }
    }
  }
  private func closeAndCancel() async {
    guard !phase.isBusy else { return }
    if case .polling(let active) = phase, active.status == "pending", let api = store.api {
      phase = .cancelling(active)
      let _: ProviderLoginFlow? = try? await api.write("/provider-accounts/flows/\(APIClient.component(active.flowId))", EmptyBody(), method: "DELETE")
    }
    phase = .done
    dismiss()
  }
  private func check(accountId: String) async {
    guard case .polling(let active) = phase else { return }
    phase = .checking(active); error = nil
    let checked: ProviderAccount? = await store.run(error: $error) {
      try await $0.api.write("/provider-accounts/\(APIClient.component(accountId))/check", EmptyBody(), method: "POST")
    }
    guard case .checking = phase else { return }
    if checked?.state == "connected" {
      phase = .done
      onConnected(); dismiss()
    } else {
      phase = .polling(active)
      if let detail = checked?.detail { error = detail }
    }
  }
}

private struct EmptyBody: Encodable {}
