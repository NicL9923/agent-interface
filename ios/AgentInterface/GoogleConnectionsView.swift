import AuthenticationServices
import SwiftUI
import UIKit

/// Each person's own Google connection and the household's one-time setup, mirroring
/// src/shared/google.ts and the web's GoogleCard.
struct GoogleServiceConnection: Codable, Equatable, Identifiable {
  var service: String
  var name: String
  /// `not_connected`, `connected`, or `reconnect` when Google no longer accepts the saved sign-in.
  var status: String
  var access: String
  var account: String?
  var detail: String?
  var id: String { service }
  var statusLabel: String {
    switch status {
    case "connected": "Connected as \(account ?? "your Google account")"
    case "reconnect": "Needs reconnecting: \(account ?? "your Google account")"
    default: "Not connected"
    }
  }
}
struct GoogleSetupLink: Codable, Equatable { var label: String; var url: String }
struct GoogleSetupCopy: Codable, Equatable { var label: String; var text: String }
struct GoogleSetupStep: Codable, Equatable, Identifiable {
  var title: String
  var detail: String
  var links: [GoogleSetupLink]?
  var copy: GoogleSetupCopy?
  var id: String { title }
}
/// Sent to household administrators only. The client secret is never sent back.
struct GoogleSetup: Codable, Equatable {
  var clientId: String?
  var redirectUri: String
  var redirectProblem: String?
  var steps: [GoogleSetupStep]
}
struct GoogleStatus: Codable, Equatable {
  var configured: Bool
  var setup: GoogleSetup?
  var hasPersonalAssistant: Bool
  var services: [GoogleServiceConnection]
  var message: String?
}
struct GoogleClientInput: Encodable { var clientId: String; var clientSecret: String }
struct GoogleConnectStart: Codable, Equatable { var url: String }
struct GoogleFinishInput: Encodable, Equatable { var flowId: String; var key: String }

/// What the sign-in window brought back to the app.
enum GoogleReturn: Equatable {
  case finish(GoogleFinishInput)
  case refused

  init?(_ url: URL) {
    guard url.scheme == "agentinterface", url.host == "google", url.path == "/callback",
      let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems
    else { return nil }
    func value(_ name: String) -> String? { items.first { $0.name == name }?.value }
    if value("error") != nil { self = .refused; return }
    guard let flow = value("flow"), !flow.isEmpty, let key = value("key"), !key.isEmpty else { return nil }
    self = .finish(GoogleFinishInput(flowId: flow, key: key))
  }
}

enum GoogleCopy {
  static let intro = "Let your personal assistants read your calendar and email. They can't send, change or delete anything there. Each person connects their own account, and shared assistants and group chats never see it."
  static let notSetUp = "Google isn't set up yet. Ask your household administrator to set it up here, in Integrations."
  static let needsAssistant = "Create a personal assistant to use what you connect here."
  static let refused = "You didn't give access, so nothing was connected."
}

@MainActor @Observable final class GoogleConnectionModel {
  private(set) var status: GoogleStatus?
  private(set) var notice: String?
  private(set) var error: String?
  private(set) var busy = false
  /// A server from before this card answers 404, and the card stays out of the way.
  private(set) var unsupported = false
  /// Lets the app sign out on an expired session.
  @ObservationIgnored var report: (Error) -> Void = { _ in }
  /// Bumped by every change, so a slower read can't put the old state back.
  @ObservationIgnored private var revision = 0

  func load(api: APIClient, force: Bool = false) async {
    let started = revision
    do {
      let value: GoogleStatus = try await api.get(force ? "/google?refresh=1" : "/google")
      guard started == revision else { return }
      status = value; error = nil; unsupported = false
    } catch {
      guard started == revision else { return }
      if (error as? APIError)?.status == 404 { unsupported = true } else { fail(error) }
    }
  }

  /// Sends the person to Google in `browser`, then finishes with what it brought back.
  func connect(_ service: String, api: APIClient, browser: (URL) async throws -> URL) async {
    await perform {
      let start: GoogleConnectStart = try await api.write("/google/\(APIClient.component(service))/connect", [String: String]())
      guard let url = URL(string: start.url), url.scheme == "https", url.host == "accounts.google.com" else {
        throw APIError(message: "WildBots sent an unexpected sign-in address.", status: 0)
      }
      switch GoogleReturn(try await browser(url)) {
      case .finish(let input): self.apply(try await api.write("/google/finish", input))
      case .refused: self.notice = GoogleCopy.refused
      case nil: throw APIError(message: "The sign-in didn't finish. Connect again.", status: 0)
      }
    }
  }

  func disconnect(_ service: String, api: APIClient) async {
    await perform { self.apply(try await api.write("/google/\(APIClient.component(service))/disconnect", [String: String]())) }
  }

  @discardableResult func saveClient(_ input: GoogleClientInput, api: APIClient) async -> Bool {
    await perform { self.apply(try await api.write("/google/client", input, method: "PUT")) }
  }

  func removeClient(api: APIClient) async {
    await perform {
      let path = "/api/google/client"
      self.apply(try await APIClient.decoded(try await api.data(path: path, method: "DELETE"), from: path))
    }
  }

  private func apply(_ value: GoogleStatus) {
    revision += 1
    status = value
    notice = value.message
  }

  @discardableResult private func perform(_ work: () async throws -> Void) async -> Bool {
    guard !busy else { return false }
    busy = true; error = nil; notice = nil
    defer { busy = false }
    do { try await work(); return true }
    catch {
      // Closing the sign-in window is a choice, not a failure.
      if (error as? ASWebAuthenticationSessionError)?.code != .canceledLogin { fail(error) }
      return false
    }
  }

  private func fail(_ error: Error) {
    self.error = error.localizedDescription
    if (error as? APIError)?.status == 401 { report(error) }
  }
}

/// The Connect Google block at the top of Integrations.
struct GoogleConnectionSection: View {
  var model: GoogleConnectionModel
  @Environment(AppStore.self) private var store

  var body: some View {
    Section("Connect Google") {
      Text(GoogleCopy.intro).font(.footnote).foregroundStyle(Palette.muted)
      if let status = model.status {
        if !status.configured && status.setup == nil { Text(GoogleCopy.notSetUp) }
        if status.configured {
          if !status.hasPersonalAssistant { Text(GoogleCopy.needsAssistant) }
          ForEach(status.services) { row($0) }
        }
      } else if model.error == nil {
        ProgressView("Checking Google…")
      }
      if let notice = model.notice { Text(notice).accessibilityIdentifier("google.notice") }
      if let error = model.error {
        Label(error, systemImage: "exclamationmark.triangle").foregroundStyle(Palette.danger)
        if model.status == nil { Button("Try again") { Task { if let api = store.api { await model.load(api: api) } } } }
      }
      if let status = model.status, status.setup != nil {
        NavigationLink { GoogleSetupView(model: model) } label: {
          Label(status.configured ? "Household Google setup" : "Set up Google for the household", systemImage: "gearshape")
        }.accessibilityIdentifier("google.setup")
      }
    }
  }

  private func row(_ item: GoogleServiceConnection) -> some View {
    VStack(alignment: .leading, spacing: 6) {
      Text(item.name).font(.headline)
      Text(item.statusLabel).font(.subheadline)
        .foregroundStyle(item.status == "reconnect" ? Palette.attention : Color.primary)
        .accessibilityIdentifier("google.status.\(item.service)")
      Text(item.detail ?? item.access).font(.footnote).foregroundStyle(Palette.muted)
      if item.status != "connected" {
        Button(item.status == "reconnect" ? "Reconnect" : "Connect") { connect(item.service) }
          .buttonStyle(.accentProminent).controlSize(.large).disabled(model.busy)
          .accessibilityLabel("\(item.status == "reconnect" ? "Reconnect" : "Connect") \(item.name)")
          .accessibilityIdentifier("google.connect.\(item.service)")
      }
      if item.status != "not_connected" {
        Button("Disconnect", role: .destructive) {
          Task { if let api = store.api { await model.disconnect(item.service, api: api) } }
        }.buttonStyle(.borderless).frame(minHeight: 44).disabled(model.busy)
          .accessibilityLabel("Disconnect \(item.name)")
          .accessibilityIdentifier("google.disconnect.\(item.service)")
      }
    }.padding(.vertical, 8)
  }

  private func connect(_ service: String) {
    guard let api = store.api else { return }
    Task {
      await model.connect(service, api: api) { url in
        #if DEBUG
          // UI tests cannot drive the system sign-in browser.
          if api.baseURL.host?.hasSuffix(".native-fixture.invalid") == true {
            return URL(string: "agentinterface://google/callback?flow=fixture-flow&key=fixture-key")!
          }
        #endif
        return try await store.browserReturn(from: url)
      }
    }
  }
}

/// The household administrator's one-time setup: the steps in Google, then the client it made.
struct GoogleSetupView: View {
  var model: GoogleConnectionModel
  @Environment(AppStore.self) private var store
  @Environment(\.dismiss) private var dismiss
  @State private var clientId = ""
  @State private var clientSecret = ""
  @State private var removing = false

  var body: some View {
    Form {
      if let setup = model.status?.setup {
        if let problem = setup.redirectProblem {
          Section { Label(problem, systemImage: "exclamationmark.triangle").foregroundStyle(Palette.danger) }
        }
        ForEach(Array(setup.steps.enumerated()), id: \.element.id) { index, step in
          Section {
            Text("\(index + 1). \(step.title)").font(.headline).accessibilityAddTraits(.isHeader)
            Text(step.detail)
            ForEach(step.links ?? [], id: \.url) { link in
              if let url = URL(string: link.url), url.scheme == "https" { Link(link.label, destination: url) }
            }
            if let copy = step.copy {
              Text(copy.text).font(.footnote.monospaced()).textSelection(.enabled)
                .accessibilityIdentifier("google.copyText")
              CopyTextButton(title: copy.label, text: copy.text)
            }
          }
        }
        Section {
          if let current = setup.clientId {
            Text("Current client ID: \(current). Saving a different one disconnects everyone.")
              .font(.footnote).textSelection(.enabled)
          }
          TextField("Client ID", text: $clientId).textInputAutocapitalization(.never).autocorrectionDisabled()
            .accessibilityIdentifier("google.clientId")
          SecureField("Client secret", text: $clientSecret).accessibilityIdentifier("google.clientSecret")
          if let error = model.error { Text(error).foregroundStyle(Palette.danger) }
          Button("Save Google setup") { save() }
            .disabled(model.busy || clientId.trimmingCharacters(in: .whitespaces).isEmpty || clientSecret.isEmpty)
            .accessibilityIdentifier("google.save")
        }
        if model.status?.configured == true {
          Section {
            Button("Remove Google setup…", role: .destructive) { removing = true }.disabled(model.busy)
              .accessibilityIdentifier("google.remove")
              .confirmationDialog("Remove the Google setup? Everyone's Google connections are disconnected.",
                isPresented: $removing, titleVisibility: .visible) {
                Button("Remove setup", role: .destructive) {
                  Task { if let api = store.api { await model.removeClient(api: api) } }
                }
                Button("Keep it", role: .cancel) {}
              }
          }
        }
      }
    }.navigationTitle("Google setup").navigationBarTitleDisplayMode(.inline)
      .disabled(store.sessionExpired)
      .onDisappear { clientSecret = "" }
  }

  private func save() {
    guard let api = store.api else { return }
    let input = GoogleClientInput(clientId: clientId.trimmingCharacters(in: .whitespacesAndNewlines),
      clientSecret: clientSecret.trimmingCharacters(in: .whitespacesAndNewlines))
    Task {
      if await model.saveClient(input, api: api) { clientId = ""; clientSecret = ""; dismiss() }
    }
  }
}

struct CopyTextButton: View {
  var title: String
  var text: String
  @State private var copied = false
  var body: some View {
    Button {
      UIPasteboard.general.string = text
      copied = true
      UIAccessibility.post(notification: .announcement, argument: "Copied")
    } label: {
      Label(copied ? "Copied" : title, systemImage: copied ? "checkmark" : "doc.on.doc")
    }.frame(minHeight: 44)
      .onChange(of: text) { _, _ in copied = false }
  }
}
