import SwiftUI

struct OutputFilter: Equatable {
  enum Kind: String, CaseIterable {
    case all, view, card, file
    var title: String {
      switch self {
      case .all: "All outputs"
      case .view: "Interactive views"
      case .card: "Cards & drafts"
      case .file: "Files"
      }
    }
  }
  var kind: Kind = .all
  var botId = ""
  var query = ""
  var path: String {
    var path = "/deliverables?kind=\(kind.rawValue)"
    if !botId.isEmpty { path += "&botId=\(APIClient.component(botId))" }
    let text = JS.trim(query)
    if !text.isEmpty { path += "&q=\(APIClient.component(text))" }
    return path
  }
}

struct DeliverablesResponse: Decodable {
  var items: [DeliverableItem]
}

struct DeliverableItem: Decodable, Identifiable {
  var id: String
  var kind: String
  var botId: String
  var botName: String
  var messageId: String
  var createdAt: String?
  var title: String
  var subtitle: String?
  var file: FileRef?
  var inlineDoc: InlineDocument?
  var card: ReplyCard?

  var typeLabel: String {
    switch kind {
    case "view": return "Interactive view"
    case "file": return "File"
    default:
      switch card?.type {
      case "itinerary": return "Itinerary"
      case "checklist": return "Checklist"
      case "email": return "Email draft"
      case "event": return "Calendar event"
      default: return "Card"
      }
    }
  }
}

/// An output can belong to an entirely different chat from the one last selected.
struct OutputSource: Hashable {
  let scope: String
  let botId: String
  @MainActor func isCurrent(_ store: AppStore) -> Bool {
    scope == store.publishableScope && store.bootstrap?.bots.contains { $0.id == botId } == true
  }
  @MainActor func open(_ store: AppStore, messageId: String) async {
    guard isCurrent(store) else { return }
    await store.openConversation(botId: botId, atMessage: messageId)
  }
}

extension AppStore {
  @discardableResult func addOutputDraft(_ text: String, source: OutputSource?, announcement: String = "Added to your draft.") -> Bool {
    guard let source else { return addDraftText(text, announcement: announcement) }
    guard source.isCurrent(self), !JS.trim(text).isEmpty else { return false }
    return hold(DraftAddition(source: .share, botId: source.botId, text: text, scope: source.scope, opens: true))
  }
}

struct OutputsView: View {
  @Environment(AppStore.self) private var store
  @State private var filter = OutputFilter()
  @State private var expanded: String?
  @State private var items: [DeliverableItem] = []
  @State private var loadedPath: String?
  @State private var error: String?
  @State private var loading = false
  @State private var request = UUID()
  private var bots: [Bot] { store.bootstrap?.bots ?? [] }

  var body: some View {
    List {
      Section {
        Picker("Output type", selection: $filter.kind) {
          ForEach(OutputFilter.Kind.allCases, id: \.self) { kind in Text(kind.title).tag(kind) }
        }.pickerStyle(.menu).accessibilityIdentifier("outputKind")
        Picker("Assistant", selection: $filter.botId) {
          Text("All assistants").tag("")
          ForEach(bots) { bot in Text(bot.name).tag(bot.id) }
        }.pickerStyle(.menu).accessibilityIdentifier("outputAssistant")
        if filter != OutputFilter() {
          Button("Clear filters") { filter = OutputFilter() }.accessibilityIdentifier("clearOutputFilters")
        }
      }
      if let scope = store.publishableScope {
        results(scope: scope)
      } else {
        Text("Sign in again to see outputs.").foregroundStyle(Palette.secondaryText)
      }
    }
    .householdListBackground()
    .navigationTitle("Outputs").navigationBarTitleDisplayMode(.inline)
    .searchable(text: $filter.query, placement: .navigationBarDrawer(displayMode: .always), prompt: "Search outputs")
    .scrollDismissesKeyboard(.interactively)
    .toolbar {
      ToolbarItem(placement: .topBarTrailing) {
        Button { Task { await load() } } label: { Label("Refresh outputs", systemImage: "arrow.clockwise") }
          .disabled(loading || store.publishableScope == nil)
      }
    }
    .onChange(of: bots.map(\.id)) { _, ids in
      if !filter.botId.isEmpty && !ids.contains(filter.botId) { filter.botId = "" }
    }
    .refreshable { await load() }
    .readsAgainOnReconnect(after: error) { await load() }
    // An ended sign-in stops a read, so signing in again starts it over.
    .task(id: "\(store.publishableScope ?? "") \(filter.path)") {
      // A return from the source conversation retains the filters, expansion and scroll position.
      guard loadedPath != filter.path || error != nil else { return }
      await load(debounce: !JS.trim(filter.query).isEmpty)
    }
  }

  @ViewBuilder private func results(scope: String) -> some View {
    let visible = Set(bots.map(\.id))
    let matches = items.filter { visible.contains($0.botId) }
    if loading { ProgressView("Loading outputs…") }
    if let error {
      ErrorBanner(message: error)
      Button("Try again") { Task { await load() } }.disabled(loading)
    }
    if loadedPath == filter.path {
      if matches.isEmpty && !loading && error == nil {
        Text(filter == OutputFilter() ? "No interactive views, cards, drafts or generated files yet." : "No outputs match these filters.")
          .foregroundStyle(Palette.secondaryText).accessibilityIdentifier("emptyOutputs")
      }
      ForEach(matches) { item in
        let source = OutputSource(scope: scope, botId: item.botId)
        Button {
          expanded = expanded == item.id ? nil : item.id
        } label: {
          HStack {
            VStack(alignment: .leading, spacing: 4) {
              Text(item.title).font(.headline)
              Text("\(item.botName) · \(item.typeLabel)").font(.subheadline).foregroundStyle(Palette.secondaryText)
              if let date = item.createdAt.flatMap(ServerDate.parse) {
                Text(date, format: .dateTime.month().day().year().hour().minute()).font(.caption).foregroundStyle(Palette.secondaryText)
              }
            }.frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            Image(systemName: expanded == item.id ? "chevron.up" : "chevron.down").foregroundStyle(Palette.accent).accessibilityHidden(true)
          }.contentShape(Rectangle())
        }.buttonStyle(.plain).accessibilityIdentifier("output.\(item.id)")
          .accessibilityValue(expanded == item.id ? "Expanded" : "Collapsed")
        if expanded == item.id {
          VStack(alignment: .leading, spacing: 12) {
            Button {
              Task { await source.open(store, messageId: item.messageId) }
            } label: { Label("Open in chat", systemImage: "bubble.left").frame(minHeight: 44) }
              .accessibilityIdentifier("openOutputSource")
            preview(item, source: source)
          }.buttonStyle(.borderless).id(item.id + ".preview")
        }
      }
    }
  }

  @ViewBuilder private func preview(_ item: DeliverableItem, source: OutputSource) -> some View {
    if item.kind == "card", let card = item.card, card.type != "form",
      ReplyCards.valid(ReplyCardDocument(version: 1, cards: [card])) {
      InteractiveReplyCard(card: ReplyCards.normalizedCard(card), messageId: item.messageId, source: source)
        .environment(\.transcriptConnected, store.householdReachable)
    } else if item.kind == "view", let doc = item.inlineDoc, doc.version == 1, doc.html.utf16.count <= InlineDocument.maxBytes {
      InlineUiView(document: doc, outputSource: source)
    } else if item.kind == "file", let file = item.file {
      OutputFilePreview(file: file, source: source)
    } else {
      Text("Preview unavailable. Open the original message in chat.").foregroundStyle(Palette.secondaryText)
    }
  }

  private func load(debounce: Bool = false) async {
    guard let scope = store.publishableScope else { return }
    let path = filter.path, id = UUID()
    request = id
    loading = true
    error = nil
    defer { if request == id { loading = false } }
    if JS.length(JS.trim(filter.query)) > 200 {
      error = "Search for up to 200 characters."
      return
    }
    if debounce { try? await Task.sleep(for: .milliseconds(300)) }
    let current: @MainActor @Sendable () -> Bool = { request == id && path == filter.path && store.publishableScope == scope }
    guard current(), !Task.isCancelled else { return }
    let response: DeliverablesResponse? = await store.run(error: $error, current: current) {
      try await $0.api.get(path)
    }
    guard current(), !Task.isCancelled else { return }
    guard let response else {
      if error == nil { error = "Could not load outputs. Try again." }
      return
    }
    if !response.items.contains(where: { $0.id == expanded }) { expanded = nil }
    items = response.items
    loadedPath = path
  }
}

private struct OutputFilePreview: View {
  let file: FileRef
  let source: OutputSource
  @Environment(AppStore.self) private var store
  @State private var error: String?
  @State private var download: Task<Void, Never>?

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      Text(file.mime).font(.caption).foregroundStyle(Palette.secondaryText)
      FileAttachmentView(file: file)
        .environment(\.openManagedFile) { file, id in
          guard source.isCurrent(store) else { return }
          error = nil
          download = store.open(file, sourceId: id, present: { preview in
            if source.isCurrent(store) { store.openedFile = preview }
            download = nil
          }, onError: { failure in
            error = failure.localizedDescription
            download = nil
          })
        }.disabled(download != nil)
      if download != nil { ProgressView("Opening file…") }
      if let error { ErrorBanner(message: error) }
    }
    .onDisappear { download?.cancel(); download = nil }
  }
}
