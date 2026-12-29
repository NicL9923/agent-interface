import SwiftUI

struct SavedReplyID: Decodable { let id: String; let messageId: String }

/// Hydrates saved/bookmarked replies for the active `botId` + `sessionId` and toggles Save / Unsave
/// in place. Owned by `ConversationView` and passed via `.environment(...)` so `AppStore` needs no
/// extra observed properties.
@MainActor @Observable final class SavedRepliesController {
  /// Saved replies for the active session, mapping `messageId -> savedItemId`.
  private(set) var items: [String: String] = [:]
  /// Message IDs currently undergoing a save or unsave request.
  private(set) var busy: Set<String> = []
  @ObservationIgnored private var api: APIClient?
  @ObservationIgnored private var apiId: ObjectIdentifier?
  @ObservationIgnored private var botId = ""
  @ObservationIgnored private var sessionId: String?
  @ObservationIgnored private var loadTask: Task<Void, Never>?
  @ObservationIgnored private var loadSeq = 0
  @ObservationIgnored private var generation = 0
  @ObservationIgnored private var mutationSeq = 0
  /// Completed toggles recorded while a read is in flight, so a stale GET cannot undo them.
  @ObservationIgnored private var pendingMerge: [String: (seq: Int, savedId: String?)] = [:]

  func configure(api: APIClient?, botId: String, sessionId: String?, connected: Bool) {
    let nextApiId = api.map(ObjectIdentifier.init)
    let scopeChanged = self.botId != botId || self.sessionId != sessionId
    let clientChanged = self.apiId != nextApiId
    self.api = api
    self.apiId = nextApiId
    self.botId = botId
    self.sessionId = sessionId
    if scopeChanged {
      resetState()
    } else if clientChanged {
      loadTask?.cancel()
      loadTask = nil
    }
    guard connected, api != nil, sessionId != nil, !botId.isEmpty else { return }
    if scopeChanged || clientChanged || (loadTask == nil && items.isEmpty) {
      load()
    }
  }

  func reset() {
    api = nil
    apiId = nil
    botId = ""
    sessionId = nil
    resetState()
  }

  private func resetState() {
    generation += 1
    mutationSeq = 0
    pendingMerge = [:]
    loadTask?.cancel()
    loadTask = nil
    if !items.isEmpty { items = [:] }
    if !busy.isEmpty { busy = [] }
  }

  func isSaved(_ messageId: String) -> Bool { items[messageId] != nil }

  func load() {
    guard let api, let sessionId, !botId.isEmpty else { return }
    let run = generation
    loadSeq += 1
    let thisLoad = loadSeq
    let startedSeq = mutationSeq
    let currentBot = botId
    let currentSession = sessionId
    loadTask?.cancel()
    loadTask = Task {
      defer {
        if generation == run && loadSeq == thisLoad {
          pendingMerge = pendingMerge.filter { $0.value.seq > startedSeq }
          loadTask = nil
        }
      }
      guard let fetched: [SavedReplyID] = try? await api.get("/bots/\(APIClient.component(currentBot))/history/\(APIClient.component(currentSession))/saved") else { return }
      guard !Task.isCancelled, generation == run, loadSeq == thisLoad else { return }
      var map: [String: String] = [:]
      for item in fetched { map[item.messageId] = item.id }
      for (messageId, change) in pendingMerge where change.seq > startedSeq {
        map[messageId] = change.savedId
      }
      items = map
    }
  }

  func toggle(_ message: Message, store: AppStore?, connected: Bool) {
    guard connected && store?.connected == true else {
      let notice = isSaved(message.id) ? "Reconnect to remove this saved reply." : "Reconnect to save this reply."
      AccessibilityNotification.Announcement(notice).post()
      return
    }
    guard !busy.contains(message.id), let api = api ?? store?.api,
      let sessionId = sessionId ?? store?.conversation?.sessionId,
      let targetBotId = botId.isEmpty ? store?.selectedBotId : botId else { return }
    let run = generation
    let scope = store?.scope
    let existingId = items[message.id]
    busy.insert(message.id)
    Task {
      defer { if generation == run { busy.remove(message.id) } }
      do {
        if let existingId {
          try await api.delete("/saved/\(APIClient.component(existingId))")
          guard generation == run, store?.scope == scope else { return }
          mutationSeq += 1
          if loadTask != nil { pendingMerge[message.id] = (mutationSeq, nil) }
          items.removeValue(forKey: message.id)
          store?.notice = "Removed from saved items."
          AccessibilityNotification.Announcement("Removed from saved items.").post()
        } else {
          let title = await OnDeviceIntelligence.suggestReferenceTitle(for: message.text) ?? DiscoveryView.replyTitle(message.text)
          let created: SavedItem = try await api.write("/saved", SavedPointer(botId: targetBotId, kind: "session", sessionId: sessionId,
            messageId: message.id, title: title))
          guard generation == run, store?.scope == scope else { return }
          mutationSeq += 1
          if loadTask != nil { pendingMerge[message.id] = (mutationSeq, created.id) }
          items[message.id] = created.id
          store?.notice = "Saved. Find it in Search > Saved items."
          AccessibilityNotification.Announcement("Reply saved.").post()
        }
      } catch {
        if generation == run, store?.scope == scope { store?.report(error) }
      }
    }
  }
}

/// Regenerates ("Try again") the latest settled assistant reply by resending its preceding human
/// prompt cleanly without touching the composer draft. Owned by `ConversationView`.
@MainActor @Observable final class RegenerateController {
  private(set) var targetReplyId: String?
  private(set) var busy = false
  @ObservationIgnored private var targetPrompt: Message?
  @ObservationIgnored private var botId = ""
  @ObservationIgnored private var generation = 0
  @ObservationIgnored private var pendingRequest: (replyId: String, requestId: String, uncertain: Bool)?

  func update(botId: String, conversation: Conversation?, connected: Bool, blocked: Bool) {
    if self.botId != botId {
      self.botId = botId
      generation += 1
      busy = false
      pendingRequest = nil
    }
    guard !blocked, connected, let conversation, conversation.botId == botId,
      let target = RegenerateReply.target(conversation)
    else {
      // The target also goes away while the chat is offline or working. That settles nothing about a
      // request already sent for the reply, so its ID is kept. `run` uses it only for the same reply.
      if targetReplyId != nil { targetReplyId = nil }
      targetPrompt = nil
      return
    }
    if targetReplyId != target.replyId { targetReplyId = target.replyId }
    targetPrompt = target.prompt
  }

  func reset() {
    generation += 1
    botId = ""
    targetReplyId = nil
    targetPrompt = nil
    busy = false
    pendingRequest = nil
  }

  private struct RegenerateRequest: Encodable {
    var requestId: String
    var text: String
    var attachments: [FileRef]
    var reviewedInterruption: Bool?
    var reviewedUncertain: Bool?
  }

  func run(replyId: String, store: AppStore?, connected: Bool) {
    guard !busy, targetReplyId == replyId, let prompt = targetPrompt,
      let store, let api = store.api, let currentBotId = store.selectedBotId,
      currentBotId == botId, connected, store.connected, store.supports(.chat) else { return }
    let run = generation
    let scope = store.scope
    let earlier = pendingRequest?.replyId == replyId ? pendingRequest : nil
    let requestId = earlier?.requestId ?? UUID().uuidString.lowercased()
    // Without this the server answers a repeated ID with the same uncertain receipt and never looks further.
    // With it, the server asks the assistant first and sends the prompt only if it never arrived.
    let reviewed = earlier?.uncertain == true
    pendingRequest = (replyId, requestId, reviewed)
    let clearPending = { [weak self] in
      if self?.pendingRequest?.requestId == requestId { self?.pendingRequest = nil }
    }
    busy = true
    let body = RegenerateRequest(requestId: requestId, text: prompt.text,
      attachments: prompt.files ?? [], reviewedInterruption: store.interruptionReviewed ? true : nil,
      reviewedUncertain: reviewed ? true : nil)
    Task {
      defer { if generation == run { busy = false } }
      do {
        let receipt: Receipt = try await api.write("/bots/\(APIClient.component(currentBotId))/messages", body)
        guard generation == run, store.scope == scope else { return }
        if receipt.status == "uncertain" {
          if pendingRequest?.requestId == requestId { pendingRequest?.uncertain = true }
          store.buzz(.failed)
          store.report(
            APIError(
              message: receipt.message.flatMap { $0.isEmpty ? nil : $0 }
                ?? "Couldn't confirm whether the server started a new reply. Try again.",
              status: 0))
        } else if receipt.status == "rejected" || receipt.status == "interrupted" {
          clearPending()
          store.buzz(.failed)
          store.report(APIError(message: receipt.message.flatMap { $0.isEmpty ? nil : $0 } ?? "The server didn't start a new reply.", status: 0))
        } else {
          clearPending()
          store.buzz(.sent)
          AccessibilityNotification.Announcement("Asked for another reply.").post()
          await store.refreshConversation()
        }
      } catch {
        // A refusal only settles a request this tap created. An earlier one with the same ID may have
        // been admitted, so its ID is kept.
        if earlier == nil, let apiError = error as? APIError, (400..<500).contains(apiError.status) { clearPending() }
        if generation == run, store.scope == scope {
          store.buzz(.failed)
          store.report(error)
        }
      }
    }
  }
}

/// Whole-answer actions also appear as named VoiceOver actions.
struct ReplyActions: ViewModifier {
  var message: Message
  @Environment(AppStore.self) private var store: AppStore?
  @Environment(\.transcriptConnected) private var connected
  @Environment(\.transcriptHasSession) private var hasSession
  @Environment(\.transcriptActionsRelay) private var actions
  @Environment(SpeechController.self) private var speech: SpeechController?
  @Environment(SavedRepliesController.self) private var savedReplies: SavedRepliesController?
  @Environment(RegenerateController.self) private var regenerate: RegenerateController?
  private var eligible: Bool {
    message.role == "assistant" && !message.isProgressLine && !message.isInternalActivity && !message.isToolActivity
      && !message.id.hasSuffix("-inflight") && !message.text.isEmpty
  }
  /// A person's own message offers Copy, Reuse in composer, and Select text.
  private var ownMessage: Bool {
    message.role == "user" && message.isHumanMessage && !message.id.hasSuffix("-inflight") && !message.text.isEmpty
  }
  private var isSaved: Bool { savedReplies?.isSaved(message.id) == true }
  private var isSaving: Bool { savedReplies?.busy.contains(message.id) == true }
  private var canTryAgain: Bool { regenerate?.targetReplyId == message.id }
  func body(content: Content) -> some View {
    if ownMessage {
      content.contextMenu {
        Button("Copy message", systemImage: "doc.on.doc", action: copy)
        Button("Reuse in composer", systemImage: "square.and.pencil", action: reuse)
        Button("Select text", systemImage: "character.cursor.ibeam") { actions?.selectMessageText(message) }
      }
        .accessibilityAction(named: "Copy message", copy)
        .accessibilityAction(named: "Reuse in composer", reuse)
        .accessibilityAction(named: "Select text") { actions?.selectMessageText(message) }
    } else if eligible {
      let saveTitle = isSaving ? (isSaved ? "Removing…" : "Saving…") : isSaved ? "Remove from saved" : "Save reply"
      content.contextMenu {
        Button("Copy answer", systemImage: "doc.on.doc", action: copy)
        Button("Select text", systemImage: "character.cursor.ibeam") { actions?.selectMessageText(message) }
        if let speech {
          Button(listenTitle(speech), systemImage: "speaker.wave.2") { speech.toggle(message) }
            .disabled(!connected && speech.current?.id != message.id)
        }
        Button("Quote in reply", systemImage: "text.quote", action: quote)
        Button("Quote a passage", systemImage: "quote.opening") { actions?.selectMessageText(message) }
        ShareLink(item: message.text) { Label("Share answer", systemImage: "square.and.arrow.up") }
        Button(saveTitle, systemImage: isSaved ? "bookmark.fill" : "bookmark", action: toggleSave)
          .disabled(isSaving || !connected || !hasSession)
        if canTryAgain {
          Button(regenerate?.busy == true ? "Trying again…" : "Try again", systemImage: "arrow.clockwise", action: tryAgain)
            .disabled(regenerate?.busy == true || !connected)
        }
      }
      .accessibilityAction(named: "Copy answer", copy)
      .accessibilityAction(named: speech?.current?.id == message.id ? "Stop speaking" : "Listen to reply") { speech?.toggle(message) }
      .accessibilityAction(named: "Quote in reply", quote)
      .accessibilityAction(named: "Quote a passage") { actions?.selectMessageText(message) }
      .accessibilityAction(named: isSaved ? "Remove from saved" : "Save reply", toggleSave)
      .accessibilityAction(named: "Try again") { if canTryAgain { tryAgain() } }
      .accessibilityAction(named: "Select text") { actions?.selectMessageText(message) }
    } else { content }
  }
  private func listenTitle(_ speech: SpeechController) -> String {
    switch speech.current?.id == message.id ? speech.current?.phase : nil {
    case .preparing?, .speaking?: "Stop speaking"
    case .ready?: "Play audio"
    case nil: "Listen to reply"
    }
  }
  private func copy() {
    UIPasteboard.general.string = message.text
    AccessibilityNotification.Announcement(ownMessage ? "Message copied." : "Answer copied.").post()
  }
  private func reuse() {
    store?.reuseMessageInComposer(message)
  }
  private func quote() {
    ReplyQuote.quote(message.text, store: store)
  }
  private func toggleSave() {
    savedReplies?.toggle(message, store: store, connected: connected)
  }
  private func tryAgain() {
    regenerate?.run(replyId: message.id, store: store, connected: connected)
  }
}

/// The message in a text view that selects any range, which SwiftUI's `Text` cannot: its
/// `.textSelection` copies a whole block at a time. Replies show as rendered, without Markdown
/// marks, so a selection copies the words the reader saw.
/// A reply's passages can be quoted from here: select the words, then Quote selection, or Quote in reply in the
/// selection's own edit menu, and just those words join the draft as a block quote.
struct SelectTextSheet: View {
  var message: Message
  @Environment(\.dismiss) private var dismiss
  @Environment(\.dynamicTypeSize) private var typeSize
  @Environment(AppStore.self) private var store: AppStore?
  @State private var selection = ""
  private var quotable: Bool { PassageQuote.quotable(message) && store?.selectedBotId != nil }
  var body: some View {
    let passage = PassageQuote.passage(selection)
    NavigationStack {
      SelectableTextView(message: message, typeSize: typeSize, selection: $selection,
        quote: quotable ? { quote($0) } : nil)
        .ignoresSafeArea(.container, edges: .bottom)
        .navigationTitle("Select text").navigationBarTitleDisplayMode(.inline)
        .toolbar {
          ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
          if quotable {
            ToolbarItem(placement: .bottomBar) {
              HStack {
                Text(passage == nil ? "Select a passage to quote it." : PassageQuote.summary(passage ?? ""))
                  .font(.footnote).foregroundStyle(Palette.muted).lineLimit(1)
                Spacer()
                Button("Quote selection", systemImage: "text.quote") { if let passage { quote(passage) } }
                  .labelStyle(.titleAndIcon).buttonStyle(.accentProminent)
                  .disabled(passage == nil)
                  .accessibilityIdentifier("quoteSelection")
              }
            }
          }
        }
    }.presentationDragIndicator(.visible)
  }
  private func quote(_ text: String) {
    guard let passage = PassageQuote.passage(text) else { return }
    if ReplyQuote.quote(passage, store: store, added: "Passage quoted in your draft.") != .refused { dismiss() }
  }
}
struct SelectableTextView: UIViewRepresentable {
  var message: Message
  var typeSize: DynamicTypeSize
  @Binding var selection: String
  /// Offered as Quote in reply in the selection's edit menu, when the message can be quoted.
  var quote: ((String) -> Void)? = nil
  @MainActor final class Coordinator: NSObject, UITextViewDelegate {
    private struct Rendered: Equatable {
      var message: Message
      var typeSize: DynamicTypeSize
    }
    private var rendered: Rendered?
    /// Set while the text is replaced, so the selection UIKit resets meanwhile is not reported during a view update.
    var replacing = false
    var selection: (String) -> Void = { _ in }
    var quote: ((String) -> Void)?
    var build: (Message, DynamicTypeSize) -> NSAttributedString = { SelectableText(size: $1).attributed($0) }
    func update(_ view: UITextView, message: Message, typeSize: DynamicTypeSize) {
      let next = Rendered(message: message, typeSize: typeSize)
      guard rendered != next else { return }
      rendered = next
      let attributed = build(message, typeSize)
      replacing = true
      view.attributedText = attributed
      replacing = false
    }
    func textViewDidChangeSelection(_ textView: UITextView) {
      guard !replacing else { return }
      selection(PassageQuote.selection(in: textView.attributedText.string, range: textView.selectedRange))
    }
    func textView(_ textView: UITextView, editMenuForTextIn range: NSRange, suggestedActions: [UIMenuElement]) -> UIMenu? {
      guard quote != nil, let passage = PassageQuote.passage(PassageQuote.selection(in: textView.attributedText.string, range: range))
      else { return nil }
      let action = UIAction(title: "Quote in reply", image: UIImage(systemName: "text.quote")) { [weak self] _ in self?.quote?(passage) }
      return UIMenu(children: [action] + suggestedActions)
    }
  }
  func makeCoordinator() -> Coordinator { Coordinator() }
  func makeUIView(context: Context) -> UITextView {
    let view = UITextView()
    view.isEditable = false
    view.isSelectable = true
    view.alwaysBounceVertical = true
    view.backgroundColor = .clear
    view.textContainerInset = UIEdgeInsets(top: 16, left: 16, bottom: 32, right: 16)
    view.dataDetectorTypes = []
    view.accessibilityIdentifier = "selectableMessage"
    view.delegate = context.coordinator
    return view
  }
  /// Rebuilds the attributed string only when the message or text size changes, so dragging a
  /// selection handle neither re-parses the message nor resets the reader's selection.
  func updateUIView(_ view: UITextView, context: Context) {
    let coordinator = context.coordinator
    let binding = $selection
    coordinator.selection = { value in if binding.wrappedValue != value { binding.wrappedValue = value } }
    coordinator.quote = quote
    coordinator.update(view, message: message, typeSize: typeSize)
  }
}
/// A message as styled text for `SelectTextSheet`. A person's own message is plain, as the
/// transcript shows it. A reply renders its Markdown: inline styles become fonts, lists keep their
/// bullets and numbers, tables become tab-separated rows, and cards become their visible text.
/// An inline view keeps only its title: its page is a web view, which selects text itself.
struct SelectableText {
  /// The reader's text size, so the sheet follows a change made while it is open.
  var size: DynamicTypeSize = .large
  private var traits: UITraitCollection { UITraitCollection(preferredContentSizeCategory: UIContentSizeCategory(size)) }
  private func font(_ style: UIFont.TextStyle) -> UIFont { UIFont.preferredFont(forTextStyle: style, compatibleWith: traits) }
  private var body: UIFont { font(.body) }

  func attributed(_ message: Message) -> NSAttributedString {
    guard message.isReply else { return plain(message.text) }
    let result = NSMutableAttributedString()
    for part in ReplyCards.parse(message.text, inlineUi: message.role == "assistant" && !message.isProgressLine) {
      var chunk = NSMutableAttributedString()
      if let markdown = part.markdown { chunk = blocks(MarkdownCache.shared.blocks(markdown), indent: 0) }
      else if let inline = part.inline { chunk = plain(inline.title) }
      else if let cards = part.cards { chunk = plain(cards.map(Self.cardText).joined(separator: "\n\n")) }
      guard chunk.length > 0 else { continue }
      if result.length > 0 { result.append(plain("\n\n")) }
      result.append(chunk)
    }
    return result
  }
  /// The words a card shows, in the order it shows them.
  static func cardText(_ card: ReplyCard) -> String {
    var lines = [card.title]
    if card.type == "event", let start = card.start.flatMap(ServerDate.parse) {
      lines.append(When.format(start, relative: false)
        + (card.end.flatMap(ServerDate.parse).map { " to " + When.format($0, relative: false, from: start) } ?? ""))
    }
    lines += [card.location, card.description].compactMap { $0 }
    if let to = card.to { lines.append("To: " + to.joined(separator: ", ")) }
    if let cc = card.cc { lines.append("Cc: " + cc.joined(separator: ", ")) }
    if let subject = card.subject { lines.append("Subject: " + subject) }
    if let body = card.body { lines.append(body) }
    for item in card.items ?? [] { lines += [item.time, item.text ?? item.title, item.detail].compactMap { $0 } }
    lines += (card.fields ?? []).map(\.label)
    return lines.filter { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }.joined(separator: "\n")
  }
  private func plain(_ text: String, font: UIFont? = nil) -> NSMutableAttributedString {
    NSMutableAttributedString(string: text, attributes: [.font: font ?? body, .foregroundColor: UIColor.label])
  }
  /// Blocks a blank line apart, or a line apart inside a list item, which the transcript keeps tight.
  private func blocks(_ blocks: [MarkdownBlock], indent: CGFloat, separator: String = "\n\n") -> NSMutableAttributedString {
    let result = NSMutableAttributedString()
    for block in blocks {
      let chunk = self.block(block, indent: indent)
      guard chunk.length > 0 else { continue }
      if result.length > 0 { result.append(plain(separator)) }
      result.append(chunk)
    }
    return result
  }
  private func block(_ block: MarkdownBlock, indent: CGFloat) -> NSMutableAttributedString {
    let chunk: NSMutableAttributedString
    switch block {
    case .paragraph(let text): chunk = inline(text, font: body)
    case .heading(let level, let text):
      chunk = inline(text, font: Self.bold(font(level == 1 ? .title2 : level == 2 ? .title3 : .headline)))
    case .code(_, let text), .mermaid(let text):
      chunk = plain(text, font: .monospacedSystemFont(ofSize: body.pointSize * 0.9, weight: .regular))
    case .math(let text):
      // The formula as it reads, not its TeX, as the rest of the reply shows without its marks.
      chunk = plain(TeX.unicode(text), font: body)
    case .quote(let inner):
      chunk = blocks(inner, indent: indent + 16)
      chunk.addAttribute(.foregroundColor, value: UIColor.secondaryLabel, range: NSRange(location: 0, length: chunk.length))
      return chunk
    case .list(let list):
      chunk = NSMutableAttributedString()
      for (index, item) in list.items.enumerated() {
        if chunk.length > 0 { chunk.append(plain("\n")) }
        let marker = switch item.task {
          case true?: "☑ "
          case false?: "☐ "
          case nil: list.start.map { "\($0 + index). " } ?? "• "
        }
        chunk.append(listItem(item, marker: marker, indent: indent))
      }
      return chunk
    case .rule: chunk = plain("———")
    case .table(let table):
      // Each cell is its own Markdown, as in the transcript, so one cell's mark never pairs with another's.
      let rows = [table.header.map { inline($0, font: Self.bold(body)) }] + table.rows.map { $0.map { inline($0, font: body) } }
      // A tab stop past each column's widest cell lines the columns up as a grid.
      let style = NSMutableParagraphStyle()
      style.firstLineHeadIndent = indent
      style.headIndent = indent
      style.tabStops = []  // A new style starts with default stops every 28 points.
      var edge = indent
      for column in 0..<max(table.header.count - 1, 0) {
        edge += (rows.map { $0.indices.contains(column) ? ceil($0[column].size().width) : 0 }.max() ?? 0) + 24
        style.tabStops.append(NSTextTab(textAlignment: .natural, location: edge))
      }
      chunk = NSMutableAttributedString()
      for (index, cells) in rows.enumerated() {
        if index > 0 { chunk.append(plain("\n")) }
        for (column, cell) in cells.enumerated() {
          if column > 0 { chunk.append(plain("\t")) }
          chunk.append(cell)
        }
      }
      chunk.addAttribute(.paragraphStyle, value: style, range: NSRange(location: 0, length: chunk.length))
      return chunk
    }
    if indent > 0 {
      let style = NSMutableParagraphStyle()
      style.firstLineHeadIndent = indent
      style.headIndent = indent
      chunk.addAttribute(.paragraphStyle, value: style, range: NSRange(location: 0, length: chunk.length))
    }
    return chunk
  }
  /// The marker hangs in the margin so wrapped lines align with the item's text. A paragraph's
  /// style is read from its first character, so one style covers the marker and the whole first
  /// paragraph, keeping a deeper indent the first block already has, such as a quote's.
  private func listItem(_ item: MarkdownListItem, marker: String, indent: CGFloat) -> NSMutableAttributedString {
    let markerWidth = (marker as NSString).size(withAttributes: [.font: body]).width
    let content = blocks(item.blocks, indent: indent + markerWidth, separator: "\n")
    let first = (content.string as NSString).paragraphRange(for: NSRange(location: 0, length: 0))
    let existing = content.length > 0 ? content.attribute(.paragraphStyle, at: 0, effectiveRange: nil) as? NSParagraphStyle : nil
    content.insert(plain(marker), at: 0)
    // Copied, so the first block's own settings, such as a table's tab stops, carry over.
    let style = (existing?.mutableCopy() as? NSMutableParagraphStyle) ?? NSMutableParagraphStyle()
    style.firstLineHeadIndent = indent
    style.headIndent = max(existing?.headIndent ?? 0, indent + markerWidth)
    content.addAttribute(.paragraphStyle, value: style, range: NSRange(location: 0, length: (marker as NSString).length + first.length))
    return content
  }
  /// Inline Markdown through the transcript's own parser, with its styles as UIKit fonts.
  private func inline(_ text: String, font: UIFont) -> NSMutableAttributedString {
    let value = MarkdownCache.shared.attributed(text)
    let result = NSMutableAttributedString()
    for run in value.runs {
      let intent = run.inlinePresentationIntent ?? []
      var runFont = intent.contains(.code) ? UIFont.monospacedSystemFont(ofSize: font.pointSize * 0.9, weight: .regular) : font
      var traits = runFont.fontDescriptor.symbolicTraits
      if intent.contains(.stronglyEmphasized) { traits.insert(.traitBold) }
      if intent.contains(.emphasized) { traits.insert(.traitItalic) }
      if let descriptor = runFont.fontDescriptor.withSymbolicTraits(traits) { runFont = UIFont(descriptor: descriptor, size: runFont.pointSize) }
      var attributes: [NSAttributedString.Key: Any] = [.font: runFont, .foregroundColor: UIColor.label]
      if intent.contains(.strikethrough) { attributes[.strikethroughStyle] = NSUnderlineStyle.single.rawValue }
      if let link = run.link { attributes[.link] = link }
      result.append(NSAttributedString(string: String(value[run.range].characters), attributes: attributes))
    }
    return result
  }
  private static func bold(_ font: UIFont) -> UIFont {
    font.fontDescriptor.withSymbolicTraits(.traitBold).map { UIFont(descriptor: $0, size: font.pointSize) } ?? font
  }
}

/// A passage of a reply, chosen in `SelectTextSheet`, quoted on its own.
enum PassageQuote {
  /// Replies, as Quote in reply offers them, can be quoted a passage at a time.
  static func quotable(_ message: Message) -> Bool {
    message.role == "assistant" && !message.isProgressLine && !message.isInternalActivity && !message.isToolActivity
      && !message.id.hasSuffix("-inflight") && !message.text.isEmpty
  }
  /// The selected text, safe for a range UIKit reports past the end, as after the text changed under it.
  static func selection(in text: String, range: NSRange) -> String {
    let source = text as NSString
    guard range.location != NSNotFound, range.length > 0, range.location < source.length else { return "" }
    let clamped = NSRange(location: range.location, length: min(range.length, source.length - range.location))
    return source.substring(with: clamped)
  }
  /// The words to quote: the selection without the blank lines around it, or nil when it holds no words.
  static func passage(_ selection: String) -> String? {
    let trimmed = selection.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? nil : trimmed
  }
  /// A short line beside Quote selection saying how much is selected.
  static func summary(_ passage: String) -> String {
    let words = passage.split(whereSeparator: \.isWhitespace).count
    return words == 1 ? "1 word selected" : "\(words) words selected"
  }
}

/// A reply quoted into the draft as a Markdown block quote, with a blank line below for the answer.
enum ReplyQuote {
  enum Outcome { case added, waiting, refused }
  static let waitingNotice = "The quote joins your draft once your message is sent."
  /// Quotes `text` into the open assistant's draft, saying how it went.
  @MainActor @discardableResult static func quote(_ text: String, store: AppStore?, added: String = "Quote added to your draft.") -> Outcome {
    guard let store, let botId = store.selectedBotId else { return .refused }
    let outcome = store.quoteInReply(text, botId: botId)
    switch outcome {
    case .added: AccessibilityNotification.Announcement(added).post()
    case .waiting: store.notice = waitingNotice; AccessibilityNotification.Announcement(waitingNotice).post()
    case .refused: break
    }
    return outcome
  }
  static func block(_ text: String) -> String {
    let lines = text.trimmingCharacters(in: .whitespacesAndNewlines).components(separatedBy: .newlines)
    return lines.map { $0.isEmpty ? ">" : "> " + $0 }.joined(separator: "\n") + "\n\n"
  }
}
extension AppStore {
  /// Quotes a reply into this assistant's draft through the path Share and Siri text take: it joins
  /// the draft at once when the draft can take it, and otherwise waits, as while a send to this
  /// assistant is unsettled, because a draft and its send are told apart by content.
  @discardableResult func quoteInReply(_ text: String, botId: String) -> ReplyQuote.Outcome {
    guard let scope, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return .refused }
    let waits = holdsAdditions(botId) || selectedBotId != botId || !draftReady
    guard hold(DraftAddition(source: .share, botId: botId, text: ReplyQuote.block(text), scope: scope)) else { return .refused }
    return waits ? .waiting : .added
  }
  /// Appends plain text from a card or inline UI into the open assistant's draft without auto-sending.
  @discardableResult func addDraftText(_ text: String, announcement: String = "Added to your draft.") -> Bool {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, selectedBotId != nil, draftReady else { return false }
    guard !sendingDraft, !sending, pending == nil else {
      let waiting = "Your message is still sending. Try again once it has gone."
      notice = waiting
      AccessibilityNotification.Announcement(waiting).post()
      return false
    }
    editComposer { draft in
      let kept = String(draft.text.reversed().drop(while: \.isWhitespace).reversed())
      draft.text = kept.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? text : kept + "\n\n" + text
    }
    AccessibilityNotification.Announcement(announcement).post()
    return true
  }
  /// Puts a user's earlier message (and attachments) into the composer draft, refusing cleanly while a send is in flight.
  func reuseMessageInComposer(_ message: Message) {
    guard let left = putRetriedMessageInDraft(message) else {
      let waiting = "Your message is still sending. Try again once it has gone."
      notice = waiting
      AccessibilityNotification.Announcement(waiting).post()
      return
    }
    let spoken = left > 0
      ? "Your message is in the message box, without \(left) of its files: a message can carry only \(UploadRules.maxAttachments)."
      : "Your message is in the message box."
    notice = spoken
    AccessibilityNotification.Announcement(spoken).post()
  }
}
