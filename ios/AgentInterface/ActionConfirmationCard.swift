import SwiftUI

enum ConfirmationDecision: String, Encodable { case approved, declined }
struct ConfirmationsResponse: Decodable {
  var confirmations: [ActionConfirmation]
  var widgetActivity: WidgetLiveMetadata?
}

extension RequestContext {
  /// All external action approvals in Today and chat require a fresh check when enabled.
  /// Decline remains available without unlocking. A Vault grant never authorizes a decision.
  @MainActor func decideConfirmation(
    _ item: ActionConfirmation, decision: ConfirmationDecision, note: String? = nil,
    gate: BiometricGate = .shared
  ) async throws {
    struct Body: Encodable { var decision: ConfirmationDecision; var note: String? }
    try checkCurrent()
    guard item.status == "pending", let scope, !scope.isEmpty else { throw StaleRequest() }
    if decision == .approved && gate.isEnabled(for: scope) {
      let epoch = gate.lockEpoch
      let outcome = await gate.verify(reason: item.approvalLabel, scope: scope, requireFresh: true)
      try checkCurrent()
      switch outcome {
      case .authenticated: break
      case .cancelled: throw StaleRequest()
      case .failed(let message), .unavailable(let message): throw APIError(message: message, status: 0)
      }
      let pending: ConfirmationsResponse = try await api.get("/confirmations?confirmationId=\(APIClient.component(item.id))")
      try checkCurrent()
      guard gate.lockEpoch == epoch, gate.isEnabled(for: scope) else { throw StaleRequest() }
      // The list adds a display name that the chat response omits.
      guard var latest = pending.confirmations.first(where: { $0.id == item.id }) else {
        throw APIError(message: "This request is no longer pending. Refresh to see the latest decisions.", status: 409)
      }
      latest.botName = item.botName
      guard latest == item else {
        throw APIError(message: "This request changed. Refresh and review it again.", status: 409)
      }
    }
    let trimmed = note?.trimmingCharacters(in: .whitespacesAndNewlines)
    let _: EmptyResponse = try await api.write(
      "/bots/\(APIClient.component(item.botId))/confirmations/\(APIClient.component(item.id))",
      Body(decision: decision, note: trimmed?.isEmpty == false ? trimmed : nil)
    )
  }
}

/// Only a named decision button can send a response. Return finishes editing the note.
struct ActionConfirmationCardView: View {
  var confirmation: ActionConfirmation
  var pending: @MainActor () -> Bool
  var disabled = false
  var showBotName = false
  var onOpen: ((String) -> Void)? = nil
  var onDone: (() -> Void)? = nil
  @FocusState private var editingNote: Bool
  @Environment(AppStore.self) private var store
  @Environment(\.colorScheme) private var scheme
  @State private var note = ""
  @State private var busy = false
  @State private var settled: String?
  @State private var cardError: String?
  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack {
        Text(confirmation.kindLabel)
          .font(.caption.weight(.semibold))
          .foregroundStyle(Palette.attention)
          .padding(.horizontal, 8).padding(.vertical, 2)
          .background(Palette.attention.opacity(0.16), in: Capsule())
        Spacer()
        if showBotName, let botName = confirmation.botName, !botName.isEmpty {
          Text(botName).font(.caption.weight(.medium)).foregroundStyle(Palette.muted)
        }
      }
      Text(confirmation.title).font(.headline)
      if !confirmation.summary.isEmpty {
        Text(confirmation.summary).font(.subheadline).foregroundStyle(Palette.secondaryText)
      }
      if let target = confirmation.target, !target.isEmpty {
        Text("Target: \(target)").font(.subheadline).textSelection(.enabled)
      }
      if let fields = confirmation.fields, !fields.isEmpty {
        VStack(alignment: .leading, spacing: 4) {
          ForEach(Array(fields.enumerated()), id: \.offset) { _, field in
            VStack(alignment: .leading, spacing: 2) {
              Text("\(field.label):").font(.caption.weight(.semibold)).foregroundStyle(Palette.muted)
              Text(field.value).font(.subheadline).foregroundStyle(.primary).textSelection(.enabled)
            }
          }
        }
        .padding(8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Palette.surface(scheme), in: RoundedRectangle(cornerRadius: 8))
      }
      if let settled {
        Text(settled == "approved" ? "Approved. Continuing…" : "Declined.")
          .font(.footnote).foregroundStyle(Palette.muted)
      } else {
        let label = "Note to \(confirmation.botName ?? "assistant") (optional)"
        Text(label).font(.subheadline).accessibilityHidden(true)
        HintField("Add a note", text: $note)
          .accessibilityLabel(label)
          .textFieldStyle(.roundedBorder)
          .focused($editingNote)
          .submitLabel(.done)
          .disabled(busy || disabled)
          .onSubmit { editingNote = false }
          .accessibilityIdentifier("confirmationNote.\(confirmation.id)")
        if let cardError { ErrorBanner(message: cardError) }
        WrapLayout {
          Button("Decline") { Task { await decide(.declined) } }
            .buttonStyle(.bordered)
            .disabled(busy || disabled)
          Button(confirmation.approvalLabel) { Task { await decide(.approved) } }
            .buttonStyle(.accentProminent)
            .disabled(busy || disabled)
          if busy { ProgressView().controlSize(.small).accessibilityLabel("Sending decision") }
          if let onOpen {
            Button("Open chat") { onOpen(confirmation.botId) }
              .buttonStyle(.bordered)
              .disabled(busy)
          }
        }
      }
    }
    .padding(.vertical, 4)
    .buttonStyle(.borderless)
    .accessibilityElement(children: .contain)
    .accessibilityIdentifier("confirmation.\(confirmation.id)")
  }
  private func decide(_ decision: ConfirmationDecision) async {
    guard !busy, !disabled, settled == nil, pending() else { return }
    editingNote = false
    cardError = nil
    let ok: Void? = await store.run(
      busy: $busy,
      error: Binding(get: { cardError }, set: { cardError = $0; if $0 != nil { store.buzz(.failed) } }),
      current: pending
    ) {
      try await $0.decideConfirmation(confirmation, decision: decision, note: note)
    }
    guard ok != nil else { return }
    store.buzz(.decided)
    settled = decision.rawValue
    SettledRequests.shared.remember(
      botId: confirmation.botId,
      requestId: "confirm:\(confirmation.id)",
      text: decision == .approved ? "Approved: \(confirmation.title)" : "Declined: \(confirmation.title)"
    )
    onDone?()
  }
}
