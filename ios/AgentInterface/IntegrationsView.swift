import AuthenticationServices
import SafariServices
import SwiftUI

struct IntegrationField: Codable, Equatable, Identifiable {
  var key: String
  var label: String
  var kind: String
  var required: Bool
  var defaultValue: String?
  var options: [IntegrationFieldOption]?
  var id: String { key }
}
struct IntegrationFieldOption: Codable, Equatable { var value: String; var label: String }
struct IntegrationPermission: Codable, Equatable, Identifiable {
  var id: String
  var name: String
  var granted: Bool?
}
struct IntegrationActions: Codable, Equatable {
  var connect: Bool
  var check: Bool
  var disconnect: Bool
}
struct IntegrationConnection: Codable, Equatable, Identifiable {
  var id: String
  var name: String
  var category: String
  var owner: String
  var profile: String
  var scope: String? = nil
  var fallback: String? = nil
  var auth: String? = nil
  var account: String?
  /// How the assistant reaches this service: its environment variable or MCP server.
  var uses: String?
  var status: String
  var detail: String
  var checkedAt: String?
  var permissions: [IntegrationPermission]
  var actions: IntegrationActions
  var setup: [IntegrationField]
  var capabilities: [String]
  var botIds: [String]
  /// Where the connection is used, worded like the web card.
  func assistantsLabel(name: (String) -> String?) -> String {
    let names = botIds.map { name($0) ?? $0 }.joined(separator: ", ")
    if scope == "owner" || scope == "household" {
      let audience = scope == "owner" ? "Personal assistants" : "Household"
      return names.isEmpty ? audience : "\(audience) · Known assistants: \(names)"
    }
    return names.isEmpty ? "This assistant" : names
  }
  var removal: String {
    guard id.hasPrefix("key:") else { return "Disconnect" }
    if scope == "household" { return "Remove household key" }
    return scope == "owner" ? "Remove personal key" : "Remove assistant key"
  }
  func removalPrompt(name lookup: (String) -> String?) -> String {
    let audience = assistantsLabel(name: lookup)
    guard id.hasPrefix("key:") else { return "Disconnect \(name)? \(audience). Assistants using it will lose access." }
    let alternative = ["host_env": "the host environment", "owner": "a personal key", "household": "a household key"]
    let detail = fallback.flatMap { alternative[$0] }.map { "The selected assistant may still connect through \($0)." }
      ?? "Assistants using this key may lose access. Other credentials may still work."
    return "\(removal)? \(name) · \(audience). \(detail)"
  }
  var recommendsConnect: Bool { ["not_connected", "unsupported", "expired", "missing_permission"].contains(status) }
  var statusTint: Color {
    if status == "connected" { return Palette.accent }
    if ["expired", "missing_permission", "unavailable"].contains(status) { return Palette.attention }
    return Palette.muted
  }
  var statusLabel: String {
    switch status {
    case "connected": "Connected"
    case "configured": "Configured"
    case "expired": "Expired"
    case "missing_permission": "Permission needed"
    case "unavailable": "Unavailable"
    case "unsupported": "Setup needed"
    default: "Not connected"
    }
  }
}
struct IntegrationCatalog: Codable, Equatable {
  var profile: String
  var canManage: Bool
  var canManageHousehold: Bool? = nil
  var connections: [IntegrationConnection]
  var connectedSummary: String { "\(connections.filter { $0.status == "connected" }.count) connected" }
  var allowsHousehold: Bool { canManageHousehold ?? canManage }
}
struct IntegrationFlow: Codable, Equatable {
  var kind: String
  var status: String
  var flowId: String?
  var url: String?
  var userCode: String?
  var message: String
  var expiresAt: String?
  var callbackInput: Bool?
  /// The catalog ID this sign-in connects. A flow restored from storage may belong to another connection.
  var connectionId: String? = nil
  /// Sign-in finished and the account is usable.
  var succeeded: Bool { status == "approved" }
  var heading: String {
    status == "approved" || kind == "connected" ? "Connection ready" : status == "pending" ? "Finish connecting your account" : "Sign-in status"
  }
}
enum IntegrationInput {
  static let intro = "Connections can belong to one assistant, your personal assistants or the household. Check the scope before connecting or removing a key."
  /// Servers are reached over the network, so only a full web address can work.
  static func validServerURL(_ text: String) -> Bool {
    guard let url = URL(string: text.trimmingCharacters(in: .whitespacesAndNewlines)),
      ["https", "http"].contains(url.scheme?.lowercased() ?? ""), url.host?.isEmpty == false else { return false }
    return true
  }
  /// The client created in advance to send with a custom connection. Only a household
  /// administrator may enter one, only for browser sign-in, and a secret needs its ID.
  static func oauthClient(auth: String, canManageHousehold: Bool, id: String, secret: String) -> (id: String?, secret: String?) {
    let id = id.trimmingCharacters(in: .whitespacesAndNewlines)
    guard auth == "oauth", canManageHousehold, !id.isEmpty else { return (nil, nil) }
    return (id, secret.isEmpty ? nil : secret)
  }
}
struct IntegrationConnectInput: Encodable {
  var profile: String
  var fields: [String: String]
  var scope: String? = nil
  /// The sign-in window hands the provider's answer back to this app.
  var appReturn = true
}
/// What the sign-in window brought back for a tool server. The app sends the whole address on under
/// its own session, and the server checks it against the sign-in it started.
enum IntegrationReturn {
  static func isAnswer(_ url: URL) -> Bool {
    url.scheme == "agentinterface" && url.host == "integrations" && url.path == "/callback"
  }
}
struct IntegrationActionInput: Encodable {
  var profile: String
  var scope: String? = nil
}
struct IntegrationDisconnectResponse: Decodable {
  init(from decoder: Decoder) throws {
    let container = try decoder.singleValueContainer()
    if (try? container.decode(IntegrationFlow.self)) != nil { return }
    if (try? container.decode(IntegrationConnection.self)) != nil { return }
    _ = try container.decode([String: Bool].self)
  }
}
struct CustomMcpResponse: Decodable {
  var flow: IntegrationFlow?
  init(from decoder: Decoder) throws {
    let container = try decoder.singleValueContainer()
    if let value = try? container.decode(IntegrationFlow.self) { flow = value }
    else { _ = try container.decode(IntegrationConnection.self); flow = nil }
  }
}
struct CustomMcpRequest: Encodable {
  var profile: String
  var name: String
  var url: String
  var auth: String
  var token: String?
  var scope: String? = nil
  var oauthScopes: String? = nil
  /// An OAuth client created in advance, for a server without dynamic registration.
  var clientId: String? = nil
  var clientSecret: String? = nil
  /// The sign-in window hands the provider's answer back to this app.
  var appReturn = true
}
private struct IntegrationBrowser: Identifiable { let id = UUID(); var url: URL }
private struct IntegrationSafariView: UIViewControllerRepresentable {
  var url: URL
  func makeUIViewController(context: Context) -> SFSafariViewController { SFSafariViewController(url: url) }
  func updateUIViewController(_ controller: SFSafariViewController, context: Context) {}
}

/// Shows one connection by ID as a block in place of the list, for an assistant's connection
/// request in the chat. It reuses the list's rows, sign-in flow and setup sheet.
struct IntegrationFocus {
  var id: String
  /// The catalog after each load, so the card can tell the connection's status.
  var loaded: @MainActor (IntegrationCatalog) -> Void
  /// A connect or sign-in flow finished successfully, with the connection it was for when known.
  /// The status read that follows says if it is ready.
  var approved: @MainActor (String?) -> Void
}

/// Loads and updates one assistant's integrations catalog, isolating profile switches and keeping
/// unconfirmed action warnings visible across background polls.
@MainActor @Observable final class IntegrationsModel {
  private(set) var profile = ""
  private(set) var catalog: IntegrationCatalog?
  private(set) var loadError: String?
  private(set) var actionError: String?
  private(set) var busy = false
  private(set) var loading = false
  @ObservationIgnored var report: (Error) -> Void = { _ in }
  @ObservationIgnored var onLoaded: ((IntegrationCatalog) -> Void)?
  @ObservationIgnored private var loadToken = UUID()
  @ObservationIgnored private var actionToken = UUID()

  var error: String? { actionError ?? loadError }

  func selectProfile(_ next: String) {
    profile = next
    loadToken = UUID()
    actionToken = UUID()
    catalog = nil
    loadError = nil
    actionError = nil
    busy = false
    loading = false
  }

  static func formatActionError(_ error: Error) -> String {
    if let apiError = error as? APIError, apiError.status >= 500 {
      return "We couldn't confirm this connection change. Refresh status before trying again. The request won't be sent again automatically."
    }
    return error.localizedDescription
  }

  @discardableResult
  func refresh(api: APIClient, force: Bool = false, currentClient: (() -> Bool)? = nil) async -> IntegrationCatalog? {
    guard !profile.isEmpty, !busy else { return nil }
    let currentProfile = profile
    let token = UUID()
    loadToken = token
    if force {
      actionError = nil
      loadError = nil
    }
    busy = true
    loading = true
    defer {
      if loadToken == token {
        busy = false
        loading = false
      }
    }
    let query = force ? "&refresh=1" : ""
    do {
      let value: IntegrationCatalog = try await api.get("/integrations?profile=\(APIClient.component(currentProfile))\(query)")
      guard loadToken == token, profile == currentProfile, currentClient?() ?? true else { return nil }
      catalog = value
      loadError = nil
      onLoaded?(value)
      return value
    } catch {
      if error is CancellationError { return nil }
      guard loadToken == token, profile == currentProfile, currentClient?() ?? true else { return nil }
      loadError = error.localizedDescription
      if (error as? APIError)?.status == 401 { report(error) }
      return nil
    }
  }

  /// Runs a user-triggered mutation and records failures on `actionError` so polls do not clear them.
  /// It takes over from a running load, whose late answer is dropped, but never from another action.
  @discardableResult
  func performAction<Value>(
    api: APIClient,
    currentClient: (() -> Bool)? = nil,
    _ work: () async throws -> Value
  ) async -> Value? {
    guard !busy || loading else { return nil }
    let currentProfile = profile
    let token = UUID()
    loadToken = UUID()
    loading = false
    actionToken = token
    busy = true
    actionError = nil
    defer {
      if actionToken == token { busy = false }
    }
    do {
      let value = try await work()
      guard actionToken == token, profile == currentProfile, currentClient?() ?? true else { return nil }
      return value
    } catch {
      if error is CancellationError { return nil }
      guard actionToken == token, profile == currentProfile, currentClient?() ?? true else { return nil }
      actionError = Self.formatActionError(error)
      if (error as? APIError)?.status == 401 { report(error) }
      return nil
    }
  }

  func recordFlowError(_ error: Error, profile expectedProfile: String, currentClient: (() -> Bool)? = nil) {
    if error is CancellationError { return }
    guard profile == expectedProfile, currentClient?() ?? true else { return }
    loadError = error.localizedDescription
    if (error as? APIError)?.status == 401 { report(error) }
  }
}

struct IntegrationsView: View {
  var botId: String?
  var focus: IntegrationFocus? = nil
  @Environment(AppStore.self) private var store
  @Environment(\.scenePhase) private var scenePhase
  @State private var selectedProfile = ""
  @State private var model = IntegrationsModel()
  @State private var editing: IntegrationConnection?
  @State private var fields: [String: String] = [:]
  @State private var flow: IntegrationFlow?
  @State private var browser: IntegrationBrowser?
  /// The sign-in window is open.
  @State private var signingIn = false
  @State private var callback = ""
  @State private var disconnecting: IntegrationConnection?
  @State private var showDisconnect = false
  @State private var custom = false
  @State private var mcpName = ""
  @State private var mcpURL = ""
  @State private var mcpAuth = "none"
  @State private var mcpToken = ""
  @State private var mcpScope = "bot"
  @State private var mcpOAuthScopes = ""
  @State private var mcpClientId = ""
  @State private var mcpClientSecret = ""
  @State private var google = GoogleConnectionModel()
  /// Google is each person's own, so it sits on the household screen rather than an assistant's.
  private var showsGoogle: Bool { botId == nil && focus == nil && !google.unsupported }
  @State private var editingScope = "bot"
  private var profile: String { botId ?? selectedProfile }
  private var catalog: IntegrationCatalog? { model.catalog }
  private var allowOwnerScope: Bool { store.bootstrap?.bots.first { $0.id == profile }?.shared == false }
  private func assistantName(_ id: String) -> String? { store.bootstrap?.bots.first { $0.id == id }?.name }
  private func audience(_ scope: String?) -> String {
    if scope == "household" { return "Household vault. Available to all assistants." }
    if scope == "owner" { return "Your personal vault. Available to your personal assistants." }
    return "Assistant vault. Only \(assistantName(profile) ?? "this assistant") can use this connection."
  }
  private func canWrite(_ scope: String?) -> Bool {
    catalog?.canManage == true && (scope != "household" || catalog?.allowsHousehold == true) && (scope != "owner" || allowOwnerScope)
  }
  private var flowKey: String { "integration.flow.\(store.scope ?? "").\(profile)" }
  var body: some View {
    Group {
      if let focus { focusedBlock(focus) } else { list }
    }
      .task(id: profile) {
        guard !profile.isEmpty else {
          selectedProfile = store.selectedBotId ?? store.bootstrap?.bots.first?.id ?? ""
          return
        }
        model.report = { store.report($0) }
        model.onLoaded = { focus?.loaded($0) }
        model.selectProfile(profile)
        flow = nil
        mcpScope = "bot"; mcpToken = ""; editingScope = "bot"; fields = [:]
        if let flowId = UserDefaults.standard.string(forKey: flowKey) {
          flow = IntegrationFlow(kind: "instructions", status: "pending", flowId: flowId, message: "Restoring sign-in status…")
        }
        await refresh()
        while !Task.isCancelled {
          do { try await Task.sleep(for: .seconds(flow?.status == "pending" ? 2 : 15)) } catch { return }
          if scenePhase == .active { await refreshFlow(); if flow?.status != "pending" { await refresh() } }
        }
      }
      .task {
        google.report = { store.report($0) }
        await loadGoogle()
      }
      .readsAgainOnReconnect(after: google.error) { await loadGoogle() }
      .onChange(of: scenePhase) { _, phase in if phase == .active { Task { await refreshFlow(); await refresh(); await loadGoogle() } } }
      .sheet(item: $browser, onDismiss: { Task { await refreshFlow(); await refresh() } }) { IntegrationSafariView(url: $0.url).ignoresSafeArea() }
      .sheet(item: $editing, onDismiss: { openSignIn() }) { connection in
        NavigationStack {
          Form {
            Section {
              if connection.id.hasPrefix("key:") {
                Picker("Scope", selection: $editingScope) {
                  Text("This assistant only").tag("bot")
                  if allowOwnerScope { Text("My personal assistants").tag("owner") }
                  if catalog?.allowsHousehold == true { Text("Household (all assistants)").tag("household") }
                }
              }
              ForEach(connection.setup) { field in
                if let options = field.options {
                  Picker(field.label, selection: fieldBinding(field.key)) {
                    if (fields[field.key] ?? "").isEmpty { Text("Choose a sign-in method").tag("") }
                    ForEach(options, id: \.value) { Text($0.label).tag($0.value) }
                  }
                }
                else if field.kind == "secret" { HintField(secure: field.label, text: fieldBinding(field.key)) }
                else { HintField(field.label, text: fieldBinding(field.key)).textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(field.kind == "url" ? .URL : .default) }
              }
            } footer: { Text("Credentials stay encrypted in WildBots. Secret fields are cleared after saving.") }
            if let error = model.actionError { Text(error).foregroundStyle(Palette.danger) }
            let scope = connection.id.hasPrefix("key:") ? editingScope : connection.scope
            Text(audience(scope)).font(.footnote)
            Button("Connect") { Task { await operate(connection, "connect"); if model.actionError == nil { editing = nil; fields = [:] } } }
              .disabled(model.busy || !canWrite(scope) || connection.setup.contains { $0.required && (fields[$0.key] ?? "").trimmingCharacters(in: .whitespaces).isEmpty })
          }.navigationTitle("Connect \(connection.name)").toolbar {
            ToolbarItem(placement: .cancellationAction) { Button("Cancel") { editing = nil; fields = [:] }.disabled(model.busy) }
          }
        }
      }
      .sheet(isPresented: $custom, onDismiss: { mcpToken = ""; mcpClientSecret = ""; openSignIn() }) { customForm }
      .confirmationDialog(disconnecting?.removalPrompt(name: assistantName) ?? "Disconnect?", isPresented: $showDisconnect, titleVisibility: .visible) {
        Button(disconnecting?.removal ?? "Disconnect", role: .destructive) { if let connection = disconnecting { Task { await operate(connection, "disconnect") } } }
      }
  }
  /// One connection and its sign-in flow, as a block for a chat card. A missing or unmanageable
  /// connection is the card's to explain from `focus.loaded`, so this shows only what can be acted on.
  @ViewBuilder private func focusedBlock(_ focus: IntegrationFocus) -> some View {
    VStack(alignment: .leading, spacing: 10) {
      if let error = model.error { Label(error, systemImage: "exclamationmark.triangle").font(.footnote).foregroundStyle(Palette.attention) }
      if let flow {
        Text(flow.heading).font(.subheadline.bold())
        flowContent(flow)
      }
      if let catalog {
        if let connection = catalog.connections.first(where: { $0.id == focus.id && $0.id != "apple" }) {
          connectionRow(connection, canManage: catalog.canManage)
        }
      } else if model.busy || model.loading { ProgressView("Loading connection…") }
      else if model.error != nil { Button("Try again") { Task { await refresh() } } }
    }
  }
  private var list: some View {
    Form {
      if showsGoogle { GoogleConnectionSection(model: google) }
      if botId == nil {
        Section {
          Text(IntegrationInput.intro).foregroundStyle(Palette.secondaryText)
          if (store.bootstrap?.bots.count ?? 0) > 1 {
            Picker("Connections for", selection: $selectedProfile) {
              ForEach(store.bootstrap?.bots ?? []) { Text($0.name).tag($0.id) }
            }
          }
        }
      }
      if !profile.isEmpty { statusSection }
      if let error = model.error {
        Section {
          Label(error, systemImage: "exclamationmark.triangle").foregroundStyle(Palette.danger)
          if catalog == nil && !model.loading { Button("Try again") { Task { await refresh() } } }
        }
      }
      if let flow { flowSection(flow) }
      if let catalog {
        ForEach(categories(catalog), id: \.self) { category in
          Section(categoryLabel(category)) {
            ForEach(catalog.connections.filter { $0.category == category }) { connection in
              connectionRow(connection, canManage: catalog.canManage)
            }
          }
        }
        if catalog.connections.isEmpty { Text("No connections are configured for this assistant yet.").foregroundStyle(Palette.secondaryText) }
        if catalog.canManage {
          Section { Button("Add custom MCP connection", systemImage: "plus") { custom = true } }
        }
      } else if model.busy { ProgressView("Loading connections…") }
      else if profile.isEmpty { Text("Create an assistant before connecting its services.") }
      if catalog?.connections.contains(where: { $0.id == "apple" }) != true { Section {
        NavigationLink { AppleDeviceConnectionsView(botId: profile) } label: {
          Label("Apple Calendar & Reminders", systemImage: "calendar")
        }
      } footer: { Text("Choose data on this iPhone and share it with an assistant. Sharing requires this app to be open.") } }
    }.navigationTitle("Integrations").navigationBarTitleDisplayMode(.inline)
      .disabled(store.sessionExpired)
      .refreshable { await refresh(force: true); await loadGoogle(force: true) }
  }
  private func loadGoogle(force: Bool = false) async {
    guard botId == nil, focus == nil, let api = store.api else { return }
    await google.load(api: api, force: force)
  }
  private var statusSection: some View {
    Section {
      HStack {
        Text(catalog?.connectedSummary ?? "Checking connections…").foregroundStyle(Palette.secondaryText)
        Spacer()
        Button(touch: model.loading ? "Refreshing…" : "Refresh status") { Task { await refresh(force: true) } }
          .disabled(model.loading || model.busy).accessibilityIdentifier("refreshIntegrations")
      }
    }
  }
  @ViewBuilder private func connectionRow(_ connection: IntegrationConnection, canManage: Bool) -> some View {
    if connection.id == "apple" {
      NavigationLink { AppleDeviceConnectionsView(botId: profile) } label: {
        VStack(alignment: .leading, spacing: 6) {
          Label("Apple Calendar & Reminders", systemImage: "calendar").font(.headline)
          Text("Choose and share from this iPhone").font(.subheadline)
          Text("Review selected data, then add it to an assistant's draft.").font(.footnote).foregroundStyle(Palette.muted)
        }.padding(.vertical, 8)
      }.accessibilityIdentifier("appleDeviceConnection")
    } else {
    VStack(alignment: .leading, spacing: 10) {
      HStack(alignment: .top) {
        Text(connection.name).font(.headline)
        Spacer()
        Text(connection.statusLabel).font(.caption).foregroundStyle(connection.statusTint)
      }
      if let account = connection.account { Text(account).font(.subheadline).textSelection(.enabled) }
      Text(connection.detail).font(.footnote).foregroundStyle(Palette.muted)
      if let uses = connection.uses { Text(uses).font(.footnote).foregroundStyle(Palette.muted) }
      Text("Managed by \(connection.owner)").font(.caption).foregroundStyle(Palette.muted)
      Text("Assistants: \(connection.assistantsLabel { id in store.bootstrap?.bots.first { $0.id == id }?.name })").font(.caption).foregroundStyle(Palette.muted)
      if let date = connection.checkedAt.flatMap(ServerDate.parse) { Text("Last checked \(date.formatted(date: .abbreviated, time: .shortened))").font(.caption).foregroundStyle(Palette.muted) }
      else { Text("Not checked yet").font(.caption).foregroundStyle(Palette.muted) }
      if !connection.permissions.isEmpty {
        DisclosureGroup("Access & permissions") {
          ForEach(connection.permissions) { permission in
            LabeledContent(permission.name, value: permission.granted == true ? "Granted" : permission.granted == false ? "Missing" : "Not checked").font(.caption)
          }
        }.font(.footnote)
      }
      if connection.actions.connect {
        let connectTitle = ["not_connected", "unsupported"].contains(connection.status) ? "Connect" : "Reconnect"
        let connectButton = Button {
          fields = Dictionary(uniqueKeysWithValues: connection.setup.compactMap { field in field.defaultValue.map { (field.key, $0) } })
          editingScope = (connection.scope == "household" && catalog?.allowsHousehold != true) ? "bot" : (connection.scope ?? "bot")
          if connection.setup.isEmpty { Task { await operate(connection, "connect") } } else { editing = connection }
        } label: {
          Text(connectTitle)
            // The prominent style's own padding brings a 30-point label to 44.
            .frame(minWidth: 44, minHeight: connection.recommendsConnect ? 30 : 44,
              alignment: connection.recommendsConnect ? .center : .leading)
            .contentShape(Rectangle())
        }.disabled(model.busy || !canManage || (!connection.id.hasPrefix("key:") && !canWrite(connection.scope)) || flow?.status == "pending")
          .accessibilityIdentifier("integration.connect.\(connection.id)")
        if connection.recommendsConnect { connectButton.buttonStyle(.accentProminent) }
        else { connectButton }
      }
      if connection.actions.disconnect {
        Button(role: .destructive) { disconnecting = connection; showDisconnect = true } label: {
          Text(connection.removal).modifier(DangerInk()).frame(minWidth: 44, minHeight: 44, alignment: .leading).contentShape(Rectangle())
        }.disabled(model.busy || !canManage || !canWrite(connection.scope))
          .accessibilityIdentifier("integration.disconnect.\(connection.id)")
      }
    }.padding(.vertical, 8).buttonStyle(.borderless)
    }
  }
  @ViewBuilder private func flowSection(_ value: IntegrationFlow) -> some View {
    Section(value.heading) { flowContent(value) }
  }
  @ViewBuilder private func flowContent(_ value: IntegrationFlow) -> some View {
    Group {
      Text(value.message)
      if let code = value.userCode {
        LabeledContent("Sign-in code", value: code).textSelection(.enabled)
        CopyTextButton(title: "Copy code", text: code)
          .accessibilityIdentifier("integration.copyCode")
      }
      if value.status == "pending" {
        if safeURL(value.url) != nil { Button("Open sign-in") { openSignIn() }.disabled(model.busy || signingIn) }
        if value.callbackInput == true {
          HintField("Returned browser address", text: $callback).textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.URL)
          Button("Finish connection") { Task { await finishFlow(cancel: false) } }.disabled(model.busy || callback.isEmpty)
        }
        Button(danger: "Cancel sign-in") { Task { await finishFlow(cancel: true) } }.disabled(model.busy)
      } else { Button("Dismiss") { flow = nil } }
    }
  }
  private var customForm: some View {
    NavigationStack {
      Form {
        HintField("Connection name", text: $mcpName).textInputAutocapitalization(.never).autocorrectionDisabled()
        Text("Use letters, numbers, underscores, or hyphens, up to 80 characters.").font(.caption).foregroundStyle(Palette.secondaryText)
        HintField("Server address", hint: "https://server-address", text: $mcpURL).textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.URL)
        if !mcpURL.isEmpty && !IntegrationInput.validServerURL(mcpURL) {
          Text("Enter the full server address, starting with https://.").font(.caption).foregroundStyle(Palette.danger).accessibilityIdentifier("mcpURLError")
        }
        Picker("Sign-in method", selection: $mcpAuth) {
          Text("No sign-in").tag("none"); Text("Sign in with browser").tag("oauth"); Text("Access token").tag("bearer")
        }.onChange(of: mcpAuth) { _, _ in mcpToken = ""; mcpClientId = ""; mcpClientSecret = ""; mcpScope = "bot" }
        Picker("Scope", selection: $mcpScope) {
          Text("This assistant only").tag("bot")
          if allowOwnerScope { Text("My personal assistants").tag("owner") }
          if catalog?.allowsHousehold == true { Text("Household (all assistants)").tag("household") }
        }
        if mcpAuth == "bearer" { HintField(secure: "Access token", text: $mcpToken) }
        if mcpAuth == "oauth" {
          HintField("OAuth scopes (optional)", text: $mcpOAuthScopes)
            .textInputAutocapitalization(.never).autocorrectionDisabled()
        }
        if mcpAuth == "oauth" && catalog?.allowsHousehold == true {
          Section {
            HintField("Client ID", text: $mcpClientId).textInputAutocapitalization(.never).autocorrectionDisabled()
              .accessibilityIdentifier("mcpClientId")
            HintField(secure: "Client secret", text: $mcpClientSecret).accessibilityIdentifier("mcpClientSecret")
          } header: {
            Text("Client created in advance (optional)")
          } footer: {
            Text("Only for a server that can't register WildBots itself. Its redirect address is \((try? store.api?.url("/integrations/mcp/callback"))?.absoluteString ?? "your WildBots address followed by /integrations/mcp/callback")")
              .textSelection(.enabled)
          }
        }
        if let error = model.actionError { Text(error).foregroundStyle(Palette.danger) }
        Text(audience(mcpScope)).font(.footnote)
        Button("Add connection") { Task { await addCustom() } }.disabled(model.busy || !canWrite(mcpScope) || mcpName.range(of: "^[A-Za-z0-9_-]{1,80}$", options: .regularExpression) == nil || !IntegrationInput.validServerURL(mcpURL) || mcpAuth == "bearer" && mcpToken.isEmpty)
      }.navigationTitle("Custom connection").toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { custom = false }.disabled(model.busy) } }
    }
  }
  private func fieldBinding(_ key: String) -> Binding<String> { Binding(get: { fields[key] ?? "" }, set: { fields[key] = $0 }) }
  private func categories(_ value: IntegrationCatalog) -> [String] { value.connections.reduce(into: []) { if !$0.contains($1.category) { $0.append($1.category) } } }
  private func categoryLabel(_ category: String) -> String { ["productivity": "Accounts & productivity", "development": "Development & infrastructure", "files": "Files & storage", "home": "Home", "devices": "On your devices", "providers": "Models, search & images", "messaging": "Messaging", "custom": "Custom connections"][category] ?? category }
  private func safeURL(_ value: String?) -> URL? { guard let value, let url = URL(string: value), url.scheme == "https" || url.scheme == "http" && ["localhost", "127.0.0.1"].contains(url.host ?? "") else { return nil }; return url }
  private func refresh(force: Bool = false) async {
    guard let api = store.api, !profile.isEmpty else { return }
    await model.refresh(api: api, force: force, currentClient: { store.api === api })
  }
  private func operate(_ connection: IntegrationConnection, _ action: String) async {
    let scope = action == "connect" && connection.id.hasPrefix("key:") ? editingScope : connection.scope
    guard let api = store.api, !model.busy, profile == connection.profile, canWrite(scope) else { return }
    let currentProfile = profile
    if action == "connect" {
      let submittedFields = fields
      let value: IntegrationFlow? = await model.performAction(api: api, currentClient: { store.api === api }) {
        try await api.write("/integrations/\(APIClient.component(connection.id))/connect", IntegrationConnectInput(profile: currentProfile, fields: submittedFields, scope: scope))
      }
      guard let value else { return }
      fields = [:]; flow = value
      if value.succeeded { focus?.approved(value.connectionId ?? connection.id) }
      if let id = value.flowId, value.status == "pending" { UserDefaults.standard.set(id, forKey: flowKey) }
      if editing == nil { openSignIn() }
      await refresh()
    } else if action == "disconnect" {
      let done: IntegrationDisconnectResponse? = await model.performAction(api: api, currentClient: { store.api === api }) {
        try await api.write("/integrations/\(APIClient.component(connection.id))/disconnect", IntegrationActionInput(profile: currentProfile, scope: connection.scope))
      }
      if done != nil { await refresh() }
    } else {
      let done: IntegrationConnection? = await model.performAction(api: api, currentClient: { store.api === api }) {
        try await api.write("/integrations/\(APIClient.component(connection.id))/\(action)", IntegrationActionInput(profile: currentProfile, scope: connection.scope))
      }
      if done != nil { await refresh() }
    }
  }
  /// Opens the pending sign-in's page. A tool server's answer comes back to this window and finishes
  /// here; any other page only shows its steps, and the poll picks up the result.
  private func openSignIn() {
    guard !signingIn, let api = store.api, let value = flow, value.status == "pending", let url = safeURL(value.url) else { return }
    guard value.callbackInput == true else { browser = IntegrationBrowser(url: url); return }
    let currentProfile = profile
    signingIn = true
    Task {
      defer { signingIn = false }
      do {
        let answer = try await store.browserReturn(from: url)
        guard store.api === api, flow?.flowId == value.flowId, flow?.status == "pending", profile == currentProfile else { return }
        guard IntegrationReturn.isAnswer(answer) else { await refreshFlow(); return }
        callback = answer.absoluteString
        await finishFlow(cancel: false)
      } catch {
        // Closing the window is a choice. The sign-in stays pending, to open again or cancel.
        if (error as? ASWebAuthenticationSessionError)?.code != .canceledLogin {
          model.recordFlowError(error, profile: currentProfile, currentClient: { store.api === api })
        }
        await refreshFlow()
      }
    }
  }
  private func refreshFlow() async {
    guard let api = store.api, let id = flow?.flowId, flow?.status == "pending", !model.busy else { return }
    let currentProfile = profile
    do {
      let value: IntegrationFlow = try await api.get("/integrations/flows/\(APIClient.component(id))?profile=\(APIClient.component(currentProfile))")
      // The sign-in may have finished here while this read was on its way.
      guard flow?.flowId == id, flow?.status == "pending", profile == currentProfile, store.api === api else { return }
      flow = value
      if value.succeeded { focus?.approved(value.connectionId) }
      if value.status != "pending" { UserDefaults.standard.removeObject(forKey: flowKey); browser = nil; await refresh() }
    } catch {
      guard flow?.flowId == id, flow?.status == "pending" else { return }
      model.recordFlowError(error, profile: currentProfile, currentClient: { store.api === api })
    }
  }
  private func finishFlow(cancel: Bool) async {
    guard let api = store.api, let id = flow?.flowId else { return }
    let currentProfile = profile
    let submittedCallback = callback
    let value: IntegrationFlow? = await model.performAction(api: api, currentClient: { store.api === api }) {
      if cancel {
        let path = "/api/integrations/flows/\(APIClient.component(id))?profile=\(APIClient.component(currentProfile))"
        let data = try await api.data(path: path, method: "DELETE")
        return try await APIClient.decoded(data, from: path)
      }
      return try await api.write("/integrations/flows/\(APIClient.component(id))/callback", ["profile": currentProfile, "callbackUrl": submittedCallback])
    }
    if let value, flow?.flowId == id, profile == currentProfile {
      flow = value; callback = ""
      if value.succeeded { focus?.approved(value.connectionId) }
      if value.status != "pending" { UserDefaults.standard.removeObject(forKey: flowKey); browser = nil }
    }
    // Also when it failed: this took over from any load that was running.
    await refresh()
  }
  private func addCustom() async {
    guard let api = store.api, !model.busy else { return }
    let currentProfile = profile
    let trimmedScopes = mcpOAuthScopes.trimmingCharacters(in: .whitespacesAndNewlines)
    let client = IntegrationInput.oauthClient(auth: mcpAuth, canManageHousehold: catalog?.allowsHousehold == true, id: mcpClientId, secret: mcpClientSecret)
    let request = CustomMcpRequest(profile: currentProfile, name: mcpName, url: mcpURL.trimmingCharacters(in: .whitespacesAndNewlines), auth: mcpAuth, token: mcpAuth == "bearer" ? mcpToken : nil, scope: mcpScope == "bot" ? nil : mcpScope, oauthScopes: mcpAuth == "oauth" && !trimmedScopes.isEmpty ? trimmedScopes : nil, clientId: client.id, clientSecret: client.secret)
    let response: CustomMcpResponse? = await model.performAction(api: api, currentClient: { store.api === api }) {
      try await api.write("/integrations/mcp", request)
    }
    guard let response else { return }
    if let value = response.flow { flow = value; if let id = value.flowId, value.status == "pending" { UserDefaults.standard.set(id, forKey: flowKey) } }
    mcpToken = ""; mcpOAuthScopes = ""; mcpClientId = ""; mcpClientSecret = ""; mcpScope = "bot"; custom = false; mcpName = ""; mcpURL = ""
    await refresh()
  }
}
