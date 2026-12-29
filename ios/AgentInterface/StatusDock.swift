import SwiftUI

/// What the status dock above the composer can show. One stack, most urgent first, instead of
/// notices scattered between the header, the transcript and the composer.
enum DockItem: Hashable, Comparable {
  /// The app is unreachable, its runtime is not connected, or this device is offline, so nothing can be sent.
  case connection
  /// A send ended without a receipt: check, retry the same request or discard it.
  case uncertainSend
  /// The server refused the last message; it is back in the draft.
  case rejected(String)
  /// A receipt with `turn: none`, which only the retired runtime recorded for a typed stop phrase: it
  /// was accepted but nothing reached the assistant,
  /// and the words are back in the draft. Not an error.
  case notAdmitted(String)
  /// The last submission was interrupted.
  case interruptedSubmission
  /// The task was interrupted and must be reviewed before anything else is sent.
  case interruptionReview
  /// Questions, secure requests and approvals waiting in the open chat.
  case decisions(Int)
  /// Text from a notification, Siri or the Share sheet waits for the send to settle.
  case heldText

  /// Lower sorts first. Being offline makes every other action moot, and a message that may
  /// not have arrived blocks the next one, so those lead.
  var priority: Int {
    switch self {
    case .connection: 0
    case .uncertainSend: 1
    case .rejected: 2
    case .notAdmitted: 3
    case .interruptedSubmission: 4
    case .interruptionReview: 5
    case .decisions: 6
    case .heldText: 7
    }
  }
  static func < (lhs: DockItem, rhs: DockItem) -> Bool { lhs.priority < rhs.priority }

  /// The dock's items for the open chat's state, sorted.
  static func items(connectionLost: Bool, uncertain: Bool, receiptStatus: String?, receiptMessage: String?,
    receiptTurn: String?, interrupted: Bool, decisions: Int, holdsText: Bool) -> [DockItem] {
    var items: [DockItem] = []
    if connectionLost { items.append(.connection) }
    if uncertain { items.append(.uncertainSend) }
    if receiptStatus == "rejected" {
      items.append(.rejected(receiptMessage?.isEmpty == false ? receiptMessage! : "WildBots did not accept this message. Your draft is saved."))
    }
    if receiptStatus == "accepted" && receiptTurn == "none" {
      items.append(.notAdmitted(receiptMessage?.isEmpty == false ? receiptMessage! : Self.notAdmittedMessage))
    }
    if receiptStatus == "interrupted" { items.append(.interruptedSubmission) }
    if interrupted { items.append(.interruptionReview) }
    if decisions > 0 { items.append(.decisions(decisions)) }
    if holdsText { items.append(.heldText) }
    return items.sorted()
  }
  /// What the dock says when the receipt carries no message of its own, as on the web.
  static let notAdmittedMessage = "Voice chat ended. Nothing was sent to the assistant."
  /// Today's words, so the chat and Today say the same thing.
  static func decisionsLabel(_ count: Int) -> String { count == 1 ? "1 thing needs you" : "\(count) things need you" }
}

/// The dock above the message box. Its own view, so the open conversation's changes render it and
/// not the text the person is typing.
struct StatusDock: View {
  var botId: String
  @Binding var discardConfirm: Bool
  @Environment(AppStore.self) private var store
  @Environment(\.dynamicTypeSize) private var typeSize
  @State private var checkingConnection = false

  /// Read through the store's narrow count, so streamed reply text does not render the dock.
  private var decisions: Int { store.pendingDecisionCount }
  var body: some View {
    let items = DockItem.items(connectionLost: store.connectionCardShown, uncertain: store.pending != nil && !store.sending,
      receiptStatus: store.receipt?.status, receiptMessage: store.receipt?.message, receiptTurn: store.receipt?.turn,
      interrupted: store.activity == .interrupted, decisions: decisions, holdsText: store.holdsText(for: botId))
    if !items.isEmpty {
      VStack(alignment: .leading, spacing: 8) {
        ForEach(items, id: \.self) { item in row(item) }
      }.accessibilityElement(children: .contain).accessibilityIdentifier("statusDock")
    }
  }
  @ViewBuilder private func row(_ item: DockItem) -> some View {
    switch item {
    case .connection: connectionCard
    case .uncertainSend:
      // A normal send only spins the send button. This appears once the request ended without a receipt.
      let pendingId = store.pending?.requestId
      VStack(alignment: .leading, spacing: 8) {
        Text("Checking whether your last message arrived…").font(.footnote)
        Button(touch: "Retry this saved message") {
          guard let pendingId else { return }
          Task { await store.retryPending(requestId: pendingId, botId: botId) }
        }
          .font(.footnote).disabled(pendingId == nil || store.sending || !store.supports(.idempotency) || !store.connected)
        // A send that never resolves would otherwise block this assistant on this device.
        Button(danger: "Discard and keep my text in the draft") {
          discardConfirm = true
        }.font(.caption).accessibilityIdentifier("discardUnconfirmedSend")
      }.modifier(DockCard())
    // The transcript scrolls under the dock, so text in the attention color sits on the dock's card, where it keeps
    // 4.5:1, rather than on whatever message passes beneath it.
    case .rejected(let message):
      Text(message).font(.footnote).foregroundStyle(Palette.attention).frame(maxWidth: .infinity, alignment: .leading)
        .modifier(DockCard(opaqueFill: true))
    case .notAdmitted(let message):
      Text(message).font(.footnote).foregroundStyle(Palette.secondaryText).frame(maxWidth: .infinity, alignment: .leading)
        .modifier(DockCard())
        .accessibilityIdentifier("sendNotAdmitted")
    case .interruptedSubmission:
      Text("This submission was interrupted. Review its last actions before trying again.")
        .font(.footnote).foregroundStyle(Palette.attention).frame(maxWidth: .infinity, alignment: .leading)
        .modifier(DockCard(opaqueFill: true))
    case .interruptionReview:
      Toggle("I've reviewed the task's last actions.", isOn: Bindable(store).interruptionReviewed)
        .toggleStyle(CheckboxStyle()).font(.subheadline).fixedSize(horizontal: false, vertical: true)
        .modifier(DockCard())
        .accessibilityIdentifier("interruptionReview")
    case .decisions(let count):
      let layout = typeSize.isAccessibilitySize
        ? AnyLayout(VStackLayout(alignment: .leading, spacing: 8)) : AnyLayout(HStackLayout(spacing: 10))
      layout {
        HStack(spacing: 10) {
          Image(systemName: "exclamationmark.bubble").foregroundStyle(Palette.attention).accessibilityHidden(true)
          Text(DockItem.decisionsLabel(count)).font(.footnote.weight(.medium))
            .fixedSize(horizontal: false, vertical: true).frame(maxWidth: .infinity, alignment: .leading)
        }
        Button("Review") { store.attentionScrollRequest = UUID() }.font(.footnote.weight(.semibold))
          .buttonStyle(.bordered).accessibilityIdentifier("reviewDecisions")
          .accessibilityHint("Scrolls to the first one in the conversation")
      }.modifier(DockCard())
    case .heldText:
      Text("Text from a notification, Siri or the Share sheet joins this draft once your last message settles.")
        .font(.footnote).foregroundStyle(Palette.secondaryText).frame(maxWidth: .infinity, alignment: .leading)
        .modifier(DockCard())
    }
  }
  /// The connection notice above the composer, as the web's compact `ConnectionPanel`. While the loss
  /// may still end on its own it is one line, because the app is already retrying and there is
  /// nothing to do; once it lasts, or when it needs a person, it names the reason and adds the retry
  /// and, for the app and its runtime, the details. It is not announced itself: the store tells VoiceOver
  /// once per change.
  private var connectionCard: some View {
    let connection = store.bootstrap?.connection
    let copy = store.connectionCopy(hasDraft: store.hasDraft)
    let offline = store.deviceOffline
    let chatOnly = !store.appOutage.shown
    return VStack(alignment: .leading, spacing: 6) {
      HStack(spacing: 8) {
        if offline || copy.setup {
          Image(systemName: offline ? "wifi.slash" : "exclamationmark.triangle").foregroundStyle(Palette.attention)
            .accessibilityHidden(true)
        } else {
          ProgressView().controlSize(.small).accessibilityHidden(true)
        }
        Text(copy.title).font(.subheadline.bold()).accessibilityIdentifier("connectionTitle")
      }
      if let detail = copy.detail {
        Text(detail).font(.caption).foregroundStyle(Palette.secondaryText).fixedSize(horizontal: false, vertical: true)
          .accessibilityIdentifier("connectionDetail")
        if !offline {
          Button(checkingConnection ? "Checking connection…" : copy.setup ? "Check connection" : "Reconnect now") {
            checkingConnection = true
            Task { await store.reconnect(); checkingConnection = false }
          }.font(.caption).buttonStyle(.bordered).disabled(checkingConnection).padding(.vertical, 2)
            .accessibilityIdentifier("reconnectNow")
        }
        // The details are the runtime's, so they stay out of a notice about the network or one chat.
        if !offline && !chatOnly {
          DisclosureGroup {
            VStack(alignment: .leading, spacing: 8) {
              if let address = connection?.address { Text("Server address: \(address)").textSelection(.enabled) }
              if let detail = connection?.detail, !detail.isEmpty { Text(detail) }
              if let last = connection?.lastConnectedAt, !When.format(last).isEmpty { Text("Last connected \(When.format(last, inline: true)).") }
              if copy.setup {
                Text("On the computer running WildBots, open its project folder and run `pnpm run setup`. Setup keeps its settings on that computer. Restart this app after saving; everyone else can simply sign in.")
              }
              Text("For a read-only connection check on that computer, run `pnpm run doctor`.")
            }.frame(maxWidth: .infinity, alignment: .leading).padding(.top, 4)
          } label: { TouchLabel(copy.setup ? "Set up this installation" : "Connection details") }
            .font(.caption).foregroundStyle(Palette.secondaryText)
        }
      }
    }.modifier(DockCard())
      .accessibilityElement(children: .contain).accessibilityIdentifier("connectionCard")
  }
}

private struct DockCard: ViewModifier {
  var opaqueFill = false
  @Environment(\.colorScheme) private var scheme
  func body(content: Content) -> some View {
    if !opaqueFill, #available(iOS 26, *) {
      content.padding(10).frame(maxWidth: .infinity, alignment: .leading)
        .glassSurface(RoundedRectangle(cornerRadius: 14, style: .continuous))
    } else {
      content.padding(10).frame(maxWidth: .infinity, alignment: .leading)
        .background(Palette.raised(scheme), in: RoundedRectangle(cornerRadius: 10))
        .overlay(RoundedRectangle(cornerRadius: 10).stroke(Palette.line, lineWidth: 1))
    }
  }
}
