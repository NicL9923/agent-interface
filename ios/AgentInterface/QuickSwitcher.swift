import SwiftUI

/// A place the quick switcher can open.
enum QuickSwitchTarget: Hashable {
  case bot(String), room(String), today, search, outputs, lists, usage, settings
  /// The typed words go into this assistant's draft, the main assistant's.
  case ask(String, String)
  case mainAction(MainAction)
}

/// What the quick switcher lists for a query: matching assistants, pinned first, then the
/// household views whose names match. Return opens the first.
enum QuickSwitch {
  struct Entry: Identifiable, Equatable {
    var target: QuickSwitchTarget
    var title: String
    var symbol: String
    var id: QuickSwitchTarget { target }
  }
  static let places: [Entry] = [
    Entry(target: .today, title: "Today", symbol: "calendar"),
    Entry(target: .search, title: "Search & saved", symbol: "magnifyingglass"),
    Entry(target: .outputs, title: "Outputs", symbol: "doc.text"),
    Entry(target: .lists, title: "Lists", symbol: "checklist"),
    Entry(target: .usage, title: "Usage", symbol: "gauge.with.dots.needle.50percent"),
    Entry(target: .settings, title: "Settings", symbol: "gearshape"),
  ]
  static func entries(query: String, bots: [Bot], pinned: [String], rooms: [GroupRoom] = [], main: String? = nil) -> [Entry] {
    let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
    func matches(_ title: String) -> Bool { needle.isEmpty || title.localizedStandardContains(needle) }
    let mainBot = main.flatMap { id in bots.first { $0.id == id } }
    let rest = bots.filter { $0.id != mainBot?.id }
    let ordered = (mainBot.map { [$0] } ?? []) + rest.filter { pinned.contains($0.id) }.sorted { (pinned.firstIndex(of: $0.id) ?? 0) < (pinned.firstIndex(of: $1.id) ?? 0) }
      + rest.filter { !pinned.contains($0.id) }
    let assistants = ordered.filter { matches($0.name) }.map { Entry(target: .bot($0.id), title: $0.name, symbol: "person.crop.circle") }
    let chats = GroupRows.ordered(rooms).filter { matches($0.name) }.map { Entry(target: .room($0.id), title: $0.name, symbol: "bubble.left.and.bubble.right") }
    // With a main assistant, typed words can go straight to it, after everything they name.
    let ask = mainBot.flatMap { bot in needle.isEmpty ? nil : Entry(target: .ask(bot.id, needle), title: "Ask \(bot.name): \u{201C}\(needle)\u{201D}", symbol: "sparkles") }
    var entries = assistants + chats + places.filter { matches($0.title) }
    if let mainBot {
      let capture = "Brain dump to \(mainBot.name)"
      if matches(capture) { entries.append(Entry(target: .mainAction(.capture), title: capture, symbol: "sparkles")) }
      if matches("New topic channel") { entries.append(Entry(target: .mainAction(.channel), title: "New topic channel", symbol: "number")) }
    }
    if let ask { entries.append(ask) }
    return entries
  }
}

extension QuickSwitch {
  /// The entry Return opens: the highlighted one while it is still listed, otherwise the first.
  static func active(_ entries: [Entry], highlighted: QuickSwitchTarget?) -> Entry? {
    entries.first { $0.target == highlighted } ?? entries.first
  }
  /// The highlight after an arrow key, `step` rows from the active one, stopping at either end.
  static func moved(_ entries: [Entry], from highlighted: QuickSwitchTarget?, by step: Int) -> QuickSwitchTarget? {
    guard !entries.isEmpty else { return nil }
    let current = entries.firstIndex { $0.target == highlighted } ?? 0
    return entries[min(max(current + step, 0), entries.count - 1)].target
  }
}

/// Cmd+K on a hardware keyboard: type to filter assistants and household views, Up and Down move
/// the highlight, Return opens it, Escape closes.
struct QuickSwitcher: View {
  var choose: (QuickSwitchTarget) -> Void
  @Environment(AppStore.self) private var store
  @Environment(\.dismiss) private var dismiss
  @State private var query = ""
  /// Nil highlights the first entry, so typing always starts from the best match.
  @State private var highlighted: QuickSwitchTarget?
  @State private var detent: PresentationDetent = .large
  @FocusState private var focused: Bool
  private var matching: [QuickSwitch.Entry] {
    let main = store.bootstrap.flatMap { boot in
      store.mainAssistant.flatMap { MainAssistant.eligible($0, userId: boot.user.id) ? $0.id : nil }
    }
    return QuickSwitch.entries(query: query, bots: store.bootstrap?.bots ?? [], pinned: store.homePreferences?.favorites ?? [], rooms: store.groupCatalog?.rooms ?? [],
      main: main)
  }
  var body: some View {
    let entries = matching
    let active = QuickSwitch.active(entries, highlighted: highlighted)
    NavigationStack {
      ScrollViewReader { proxy in
        List {
          Section {
            HStack(spacing: 4) {
              TextField(hint: "Go to an assistant, group chat or view", text: $query).focused($focused).submitLabel(.go)
                .autocorrectionDisabled().textInputAutocapitalization(.never)
                .onSubmit { if let active { choose(active.target) } }
                .onKeyPress(.downArrow) { move(entries, by: 1, proxy); return .handled }
                .onKeyPress(.upArrow) { move(entries, by: -1, proxy); return .handled }
                .accessibilityIdentifier("quickSwitcherField")
              if !query.isEmpty {
                Button { query = ""; focused = true } label: {
                  Image(systemName: "xmark.circle.fill").foregroundStyle(Palette.secondaryText)
                    .frame(width: 44, height: 44).contentShape(Rectangle())
                }.buttonStyle(.borderless).accessibilityLabel("Clear").accessibilityIdentifier("quickSwitcherClear")
              }
            }
          }
          Section {
            ForEach(entries) { entry in
              let isActive = entry.target == active?.target
              Button { choose(entry.target) } label: { row(entry, active: isActive) }
                .listRowBackground(isActive ? Palette.accent.opacity(0.14) : nil)
                .accessibilityAddTraits(isActive ? .isSelected : [])
                .accessibilityIdentifier(identifier(entry.target))
                .id(entry.target)
            }
            if entries.isEmpty { Text("Nothing matches \u{201C}\(query)\u{201D}.").foregroundStyle(Palette.secondaryText) }
          } footer: { Text("Up and Down choose a result. Return opens it.") }
        }.householdListBackground().navigationTitle("Go to").navigationBarTitleDisplayMode(.inline)
          .scrollDismissesKeyboard(.interactively)
          .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Close") { dismiss() } } }
          .onAppear { Task { @MainActor in focused = true } }
          .onChange(of: query) { _, _ in highlighted = nil }
      }
    }
    .presentationDetents([.medium, .large], selection: $detent)
    .presentationDragIndicator(.visible)
  }
  private func move(_ entries: [QuickSwitch.Entry], by step: Int, _ proxy: ScrollViewProxy) {
    let current = highlighted ?? entries.first?.target
    highlighted = QuickSwitch.moved(entries, from: current, by: step)
    if let highlighted { proxy.scrollTo(highlighted) }
  }
  @ViewBuilder private func row(_ entry: QuickSwitch.Entry, active: Bool) -> some View {
    HStack(spacing: 12) {
      if case .bot(let id) = entry.target, let bot = store.bootstrap?.bots.first(where: { $0.id == id }) {
        AvatarView(avatar: bot.avatar ?? AvatarConfig(), size: 32, name: bot.name, forceReducedMotion: true)
      } else {
        Image(systemName: entry.symbol).foregroundStyle(Palette.accent).frame(width: 32)
      }
      Text(entry.title).foregroundStyle(.primary).frame(maxWidth: .infinity, alignment: .leading)
      if active { Image(systemName: "return").font(.caption).foregroundStyle(Palette.secondaryText).accessibilityHidden(true) }
    }.frame(minHeight: 44).contentShape(Rectangle())
  }
  private func identifier(_ target: QuickSwitchTarget) -> String {
    switch target {
    case .bot(let id): "quickSwitch.\(id)"
    case .today: "quickSwitch.today"
    case .outputs: "quickSwitch.outputs"
    case .lists: "quickSwitch.lists"
    case .room(let id): "quickSwitch.room.\(id)"
    case .search: "quickSwitch.search"
    case .usage: "quickSwitch.usage"
    case .settings: "quickSwitch.settings"
    case .ask: "quickSwitch.ask"
    case .mainAction(let action): "quickSwitch.\(action.rawValue)"
    }
  }
}
