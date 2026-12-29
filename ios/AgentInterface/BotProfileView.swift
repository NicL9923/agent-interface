import SwiftUI

/// What the assistant card hands back to the chat once it has closed.
enum BotProfileAction { case find, artifacts, settings }

/// The chat header's assistant card, like a contact card in Messages: a big live avatar and the
/// assistant's name, quick actions, then the choices that belong to this one assistant. Find,
/// artifacts and settings close the card and open over the chat, as the header's buttons did.
struct BotProfileView: View {
  var bot: Bot
  var state: ActivityState
  var choose: (BotProfileAction) -> Void
  @Environment(AppStore.self) private var store
  @Environment(\.dismiss) private var dismiss
  @Environment(\.dynamicTypeSize) private var typeSize
  @State private var sectionFor: Bot?
  @State private var copiedSession = false
  /// The list's content height, once measured, so the sheet can fit it.
  @State private var contentHeight: CGFloat?
  private let clock = MinuteClock.shared
  /// The measured height, or before the first measure on iOS 18 a typical card's, so the sheet opens
  /// near its final size instead of at the medium detent and then jumping up.
  private var fittedHeight: CGFloat? {
    if let contentHeight { return contentHeight }
    if #available(iOS 18, *) { return FittedSheet.estimatedContentHeight(accessibilitySize: typeSize.isAccessibilitySize) }
    return nil
  }
  private var isMain: Bool { store.bootstrap?.preferences.mainBotId == bot.id }
  var body: some View {
    NavigationStack {
      List {
        Section { header; actions }.listRowBackground(Color.clear).listRowSeparator(.hidden)
          .listRowInsets(EdgeInsets(top: 0, leading: 0, bottom: 12, trailing: 0))
        Section {
          details
          if store.offlineURL != nil {
            NavigationLink { OfflineCopyView(bot: bot) } label: {
              Label("Keep offline", systemImage: "arrow.down.circle")
            }.accessibilityIdentifier("offlineCopies")
          }
        }
        // Only your own personal assistant can be your main one, and a topic channel cannot be chosen.
        if MainAssistant.eligible(bot, userId: store.bootstrap?.user.id ?? "") && (isMain || bot.topicChannel != true) {
          MainAssistantSection(bot: bot)
        }
        Section {
          Toggle("Notify me about all activity", isOn: follow).disabled(!store.homeCanOrganize).accessibilityIdentifier("followBot")
          if CriticalAlarmManager.shared.isEnabled(for: store.scope) {
            Toggle("Play an alarm when it needs you", isOn: Binding(
              get: { CriticalAlarmManager.shared.botWaitingEnabled(bot.id, for: store.scope) },
              set: { CriticalAlarmManager.shared.setBotWaitingEnabled($0, botId: bot.id, for: store.scope) }
            )).accessibilityIdentifier("botWaitingAlarm")
          }
          if !isMain {
            HomeSectionPicker(botId: bot.id) { sectionFor = bot }
          }
        } footer: {
          Text("Shared tasks you're part of always notify you. Turn this on to hear about everything \(bot.name) does.").foregroundStyle(Palette.muted)
        }
      }.householdListBackground().listSectionSpacing(.compact).accessibilityIdentifier("botProfileList")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() }.accessibilityIdentifier("closeBotProfile") } }
        .newSectionAlert(for: $sectionFor)
        .measuringContent($contentHeight)
    }.presentationDragIndicator(.visible)
      .modifier(FittedDetents(contentHeight: fittedHeight))
  }
  private var header: some View {
    VStack(spacing: 8) {
      AvatarView(
        avatar: bot.avatar ?? AvatarConfig(), state: state, size: 88, name: bot.name, botId: bot.id,
        interactive: true)
      Text(bot.name).font(.title2.bold()).multilineTextAlignment(.center).accessibilityAddTraits(.isHeader)
      Text(Self.roleLine(bot)).font(.subheadline).foregroundStyle(Palette.muted).multilineTextAlignment(.center)
        .fixedSize(horizontal: false, vertical: true).accessibilityIdentifier("profileRole")
    }.frame(maxWidth: .infinity).padding(.top, 4).padding(.horizontal, 16).padding(.bottom, 14)
  }
  /// Who it works for, the model it runs on and when it last spoke, as rows that read at a glance.
  @ViewBuilder private var details: some View {
    LabeledContent("Model") {
      Text(bot.provider.map { "\($0) · \(bot.model)" } ?? bot.model).foregroundStyle(Palette.muted).lineLimit(typeSize.isAccessibilitySize ? nil : 2).multilineTextAlignment(.trailing)
    }.accessibilityIdentifier("profileModel")
    LabeledContent("Last activity") {
      if state != .idle && state != .done { ActivityLabel(state: state) }
      else { Text(Self.lastActivity(bot, now: clock.now)).foregroundStyle(Palette.muted) }
    }.accessibilityIdentifier("profileLastActivity")
    LabeledContent("Who sees it") { Text(Self.audience(bot)).foregroundStyle(Palette.muted) }
    if let conversation = store.conversation, conversation.botId == bot.id {
      let summary = ConversationContextSummary(conversation)
      VStack(alignment: .leading, spacing: 6) {
        LabeledContent("This conversation") {
          if summary.loaded == 0 {
            Text("No messages in this session yet").foregroundStyle(Palette.muted)
          } else {
            VStack(alignment: .trailing, spacing: 2) {
              Text(summary.earlier > 0
                ? "\(summary.loaded.formatted()) of \(summary.total.formatted()) messages loaded"
                : "\(summary.loaded.formatted()) \(summary.loaded == 1 ? "message" : "messages")")
                .foregroundStyle(Palette.muted)
              Text("~\(summary.words.formatted()) \(summary.words == 1 ? "word" : "words") · \(summary.chars.formatted()) chars\(summary.earlier > 0 ? " in view" : "")")
                .font(.caption).foregroundStyle(Palette.muted)
            }
          }
        }
        if store.bootstrap?.preferences.presentation == "advanced", let sessionId = conversation.sessionId {
          HStack(spacing: 8) {
            Text("Session").font(.caption).foregroundStyle(Palette.muted)
            Text(sessionId).font(.caption.monospaced()).foregroundStyle(.primary).textSelection(.enabled).lineLimit(1).truncationMode(.middle)
            Spacer(minLength: 4)
            Button {
              UIPasteboard.general.string = sessionId
              copiedSession = true
              AccessibilityNotification.Announcement("Copied session ID.").post()
            } label: {
              Label(copiedSession ? "Copied" : "Copy", systemImage: copiedSession ? "checkmark" : "doc.on.doc")
                .font(.caption.weight(.semibold)).padding(.horizontal, 8).frame(minHeight: 44).contentShape(Rectangle())
            }.buttonStyle(.borderless).accessibilityIdentifier("profileCopySession")
              .sensoryFeedback(.selection, trigger: copiedSession) { _, copied in copied }
              // "Copied" stands for two seconds, then the button offers Copy again.
              .task(id: copiedSession) {
                guard copiedSession else { return }
                try? await Task.sleep(for: FittedSheet.copiedHold)
                if !Task.isCancelled { copiedSession = false }
              }
          }
        }
      }.accessibilityIdentifier("profileConversationContext")
    }
  }
  /// Four equal tiles in a row (three on the main assistant, which hides Pin/Unpin); at the largest text sizes, two rows of two.
  private var actions: some View {
    let columns = Array(repeating: GridItem(.flexible(), spacing: 10), count: typeSize.isAccessibilitySize ? 2 : (isMain ? 3 : 4))
    let pinned = store.homePreferences?.favorites.contains(bot.id) == true
    let files = store.conversationFileCount
    return LazyVGrid(columns: columns, spacing: 10) {
      ProfileActionTile(title: "Find", symbol: "magnifyingglass") { choose(.find) }
        .accessibilityIdentifier("profileFind")
      if !isMain {
        ProfileActionTile(title: pinned ? "Unpin" : "Pin", symbol: pinned ? "pin.slash" : "pin") {
          Task { await store.togglePin(bot.id) }
        }.disabled(!store.homeCanOrganize).accessibilityIdentifier("profilePin")
      }
      ProfileActionTile(title: "Outputs", symbol: "doc", badge: files) { choose(.artifacts) }
        .accessibilityValue(files == 0 ? "" : files == 1 ? "1 file" : "\(files) files").accessibilityIdentifier("conversationFiles")
      ProfileActionTile(title: "Settings", symbol: "gearshape") { choose(.settings) }
        .accessibilityIdentifier("profileSettings")
    }.padding(.horizontal, 2)
  }
  private var follow: Binding<Bool> {
    Binding(get: { store.homeFollows(bot.id) }, set: { store.homeFollow(bot.id, $0) })
  }
  /// The assistant's role in one line: its description, or what it is when it has none.
  static func roleLine(_ bot: Bot) -> String {
    let role = bot.description?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    return role.isEmpty ? (bot.shared ? "Shared assistant" : "Personal assistant") : role
  }
  /// When the conversation last moved, from the roster's latest message.
  static func lastActivity(_ bot: Bot, now: Date) -> String {
    guard let at = bot.lastMessage?.at, let date = ServerDate.parse(at) else { return "No messages yet" }
    return When.format(date, now: now)
  }
  /// Who the assistant works for, in the words the chat header used to show.
  static func audience(_ bot: Bot) -> String {
    bot.shared ? "Shared with your household" : bot.ownerId == nil ? "Personal, visible to the household" : "Your personal assistant"
  }
}

/// A quick action on the assistant card: an icon over a short label on a raised tile.
private struct ProfileActionTile: View {
  var title: String
  var symbol: String
  var badge = 0
  var action: () -> Void
  @Environment(\.colorScheme) private var scheme
  @Environment(\.isEnabled) private var enabled
  @ScaledMetric(relativeTo: .title3) private var glyphHeight: CGFloat = 26
  var body: some View {
    Button(action: action) {
      VStack(spacing: 6) {
        Image(systemName: symbol).font(.title3).frame(height: glyphHeight)
          .overlay(alignment: .topTrailing) {
            if badge > 0 {
              Text("\(badge)").font(.caption2.weight(.semibold)).monospacedDigit().foregroundStyle(Palette.onAccent)
                .padding(.horizontal, 5).frame(minWidth: 18, minHeight: 18).background(Palette.accent, in: Capsule())
                .offset(x: 12, y: -6).accessibilityHidden(true)
            }
          }
        Text(title).font(.subheadline.weight(.medium)).multilineTextAlignment(.center).fixedSize(horizontal: false, vertical: true)
      }.frame(maxWidth: .infinity, minHeight: 64).padding(.vertical, 4)
        .foregroundStyle(enabled ? Palette.accent : Palette.muted)
        .background(Palette.raised(scheme), in: RoundedRectangle(cornerRadius: 14))
        .contentShape(RoundedRectangle(cornerRadius: 14))
    }.buttonStyle(TactilePressButtonStyle())
  }
}

/// Sheet heights for the card: the medium detent when the content fits in it, otherwise the
/// content's own height while that leaves the top of the screen free, and full height beyond.
enum FittedSheet {
  /// The navigation bar, grabber and bottom inset around the measured list content.
  static let chrome: CGFloat = 76
  /// How long a Copy button reads "Copied".
  static let copiedHold: Duration = .seconds(2)
  /// A measure that moves less than this keeps the current detent, so rows settling never nudge the sheet.
  static let settleTolerance: CGFloat = 12
  /// A typical assistant card's list height, to open at before it is measured: header, actions, details
  /// and notifications. At accessibility sizes it outgrows the screen, so the card opens full height.
  static func estimatedContentHeight(accessibilitySize: Bool) -> CGFloat { accessibilitySize ? 1400 : 660 }
  /// The height to keep after a new measure: the new one only when it moved past the tolerance.
  static func settled(current: CGFloat?, measured: CGFloat) -> CGFloat {
    guard let current, abs(current - measured) < settleTolerance else { return measured }
    return current
  }
  static func detents(contentHeight: CGFloat?, available: CGFloat) -> Set<PresentationDetent> {
    guard let contentHeight, available > 0 else { return [.medium, .large] }
    let needed = contentHeight + chrome
    if needed <= available * 0.5 { return [.medium, .large] }
    if needed <= available * 0.9 { return [.height(needed.rounded(.up)), .large] }
    return [.large]
  }
}
private struct FittedDetents: ViewModifier {
  var contentHeight: CGFloat?
  @State private var selection: PresentationDetent = .medium
  /// The window's height. The sheet's own size follows the detent, so it cannot be the measure.
  private var available: CGFloat {
    UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.flatMap(\.windows)
      .first { $0.isKeyWindow }?.bounds.height ?? 0
  }
  func body(content: Content) -> some View {
    let detents = FittedSheet.detents(contentHeight: contentHeight, available: available)
    content
      .presentationDetents(detents, selection: $selection)
      // The smallest detent that holds the content, until the person drags it.
      .onChange(of: detents, initial: true) { _, detents in
        if let fitted = detents.first(where: { $0 != .large }) { selection = fitted } else { selection = .large }
      }
  }
}
private extension View {
  /// The list's content height, on iOS 18 and later. iOS 17 keeps the medium and large detents.
  @ViewBuilder func measuringContent(_ height: Binding<CGFloat?>) -> some View {
    if #available(iOS 18, *) {
      onScrollGeometryChange(for: CGFloat.self) { $0.contentSize.height.rounded() } action: { _, value in
        guard value > 0 else { return }
        let next = FittedSheet.settled(current: height.wrappedValue, measured: value)
        if next != height.wrappedValue { height.wrappedValue = next }
      }
    } else { self }
  }
}
