import SwiftUI

/// Who did something: a person, an assistant acting for them, or an assistant on its own.
struct ListActor: Decodable, Equatable {
  var person: String?
  var assistant: String?
  /// The web's `actorName`.
  var name: String {
    if let assistant, let person { return "\(assistant) for \(person)" }
    return assistant ?? person ?? "an assistant"
  }
}
struct HouseholdListItem: Decodable, Equatable, Identifiable {
  struct Checked: Decodable, Equatable { var by: ListActor; var at: String }
  var id: String
  var text: String
  var addedBy: ListActor
  var addedAt: String
  var checked: Checked?
}
/// A named list the whole household shares, as `/api/lists` returns it.
struct HouseholdList: Decodable, Equatable, Identifiable {
  var id: String
  var name: String
  var items: [HouseholdListItem]
  var waiting: Int { items.count { $0.checked == nil } }
}
struct HouseholdListsResponse: Decodable { var lists: [HouseholdList] }
struct HouseholdListResponse: Decodable { var list: HouseholdList }
struct AddedListItems: Decodable { var list: HouseholdList; var added: Int }
struct ClearedList: Decodable { var list: HouseholdList; var cleared: [String] }
struct NewListItem: Encodable, Equatable { var id: String; var text: String }
struct AddListItemsBody: Encodable, Equatable { var items: [NewListItem] }
private struct NewListBody: Encodable { var name: String }
private struct CheckBody: Encodable { var checked: Bool }
private struct RestoreItemsBody: Encodable { var ids: [String] }
private struct NoBody: Encodable {}

/// The web's src/shared/lists.ts limits and wording.
enum ListRules {
  static let nameMax = 60
  static let textMax = 500
  static let itemsPerAdd = 60
  static func saved(_ list: String, added: Int, sent: Int) -> String {
    if added == 0 { return "Already on \(list)." }
    let already = sent - added
    return "Added \(added) \(added == 1 ? "item" : "items") to \(list)." + (already > 0 ? " \(already) already there." : "")
  }
  static func path(_ list: String, _ rest: String = "") -> String { "/lists/\(APIClient.component(list))\(rest)" }
}

/// The shared lists on screen and the changes being made to them. Every change names one item, so
/// two can be in flight at once, and a failed one is reported rather than dropped.
@MainActor @Observable final class HouseholdListsModel {
  struct Undo: Equatable {
    enum What: Equatable { case items(list: String, ids: [String]), list(String) }
    var what: What
    var message: String
  }
  private(set) var lists: [HouseholdList]?
  var selected: String? {
    didSet {
      guard let scope else { return }
      let key = Self.selectionKey(for: scope)
      if let selected, !selected.isEmpty { defaults.set(selected, forKey: key) }
      else { defaults.removeObject(forKey: key) }
    }
  }
  var error: String?
  /// The last refresh failed, so what is shown may be behind.
  private(set) var stale = false
  /// The wanted checked state of each item still being saved.
  private(set) var saving: [String: Bool] = [:]
  private(set) var adding = false
  private(set) var undo: Undo?
  @ObservationIgnored private let defaults: UserDefaults
  private var scope: String?
  private var reads = 0
  /// Kept while the same words are retried on the same list, so a lost response cannot add them twice.
  private var draft: (list: String, item: NewListItem)?

  init(defaults: UserDefaults = .standard) {
    self.defaults = defaults
  }

  static func selectionKey(for scope: String) -> String { "native.\(scope).selectedList" }

  static func clearSelection(for scope: String?, defaults: UserDefaults = .standard) {
    guard let scope else { return }
    defaults.removeObject(forKey: selectionKey(for: scope))
  }

  var list: HouseholdList? { lists?.first { $0.id == selected } ?? lists?.first }

  func load(_ store: AppStore) async {
    guard let current = store.scope else { return }
    if scope != current {
      scope = current
      lists = nil
      error = nil
      undo = nil
      selected = defaults.string(forKey: Self.selectionKey(for: current))
    }
    reads += 1
    let read = reads
    let result = await store.attempt(current: { store.scope == current }) { context -> HouseholdListsResponse in
      try await context.api.get("/lists")
    }
    // A slower read that started earlier never replaces a newer one.
    guard read == reads else { return }
    switch result {
    case .success(let value)?:
      if lists == nil { error = nil }
      if lists != value.lists { lists = value.lists }
      if stale { stale = false }
    case .failure(let failure)?:
      if lists == nil { error = failure.localizedDescription } else if !stale { stale = true }
    case nil: break
    }
  }

  /// Makes a change, then reads the lists as the server now has them. False leaves them as they were.
  private func change<Value>(
    _ store: AppStore, failure: String, _ work: @MainActor (RequestContext) async throws -> Value
  ) async -> Value? {
    error = nil
    let value: Value? = await store.run(
      error: Binding(get: { self.error }, set: { self.error = $0 }),
      failure: { "\(failure) \($0.localizedDescription)" }, work)
    if value != nil { await load(store) }
    return value
  }

  /// True once the item is on the list, so the field may be cleared.
  func add(_ store: AppStore, _ text: String) async -> Bool {
    let words = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !adding, !words.isEmpty, let list else { return false }
    adding = true
    defer { adding = false }
    let item = draft.flatMap { $0.list == list.id && $0.item.text == words ? $0.item : nil }
      ?? NewListItem(id: UUID().uuidString.lowercased(), text: words)
    draft = (list.id, item)
    let body = AddListItemsBody(items: [item])
    let added: AddedListItems? = await change(store, failure: "Couldn't add \(words).") {
      try await $0.api.write(ListRules.path(list.id, "/items"), body)
    }
    guard added != nil else { return false }
    draft = nil
    return true
  }

  func setChecked(_ store: AppStore, _ item: HouseholdListItem, _ checked: Bool) async {
    guard let list else { return }
    let running = saving[item.id] != nil
    saving[item.id] = checked
    // The save in flight sends the newest choice before it ends.
    guard !running else { return }
    defer { saving[item.id] = nil }
    let account = store.scope
    var sent: Bool
    repeat {
      sent = saving[item.id] ?? checked
      let body = CheckBody(checked: sent)
      let _: HouseholdListResponse? = await change(store, failure: "Couldn't \(sent ? "check off" : "uncheck") \(item.text).") {
        try await $0.api.write(ListRules.path(list.id, "/items/\(APIClient.component(item.id))"), body, method: "PATCH")
      }
    } while saving[item.id] != sent && store.scope == account
  }

  func remove(_ store: AppStore, _ item: HouseholdListItem) async {
    guard let list else { return }
    let done: Bool? = await change(store, failure: "Couldn't remove \(item.text).") {
      try await $0.api.delete(ListRules.path(list.id, "/items/\(APIClient.component(item.id))"))
      return true
    }
    if done != nil { undo = Undo(what: .items(list: list.id, ids: [item.id]), message: "Removed \(item.text).") }
  }

  func clearChecked(_ store: AppStore) async {
    guard let list else { return }
    let value: ClearedList? = await change(store, failure: "Couldn't clear \(list.name).") {
      try await $0.api.write(ListRules.path(list.id, "/clear"), NoBody())
    }
    if let value, !value.cleared.isEmpty {
      let count = value.cleared.count
      undo = Undo(what: .items(list: list.id, ids: value.cleared), message: "Cleared \(count) checked \(count == 1 ? "item" : "items").")
    }
  }

  func create(_ store: AppStore, _ name: String) async {
    let words = name.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !words.isEmpty else { return }
    let value: HouseholdListResponse? = await change(store, failure: "Couldn't make \(words).") {
      try await $0.api.write("/lists", NewListBody(name: words))
    }
    if let value { selected = value.list.id }
  }

  func deleteList(_ store: AppStore) async {
    guard let list else { return }
    let done: Bool? = await change(store, failure: "Couldn't delete \(list.name).") {
      try await $0.api.delete(ListRules.path(list.id))
      return true
    }
    if done != nil { selected = nil; undo = Undo(what: .list(list.id), message: "Deleted \(list.name).") }
  }

  func restore(_ store: AppStore) async {
    guard let undo else { return }
    let value: HouseholdListResponse? = await change(store, failure: "Couldn't undo.") {
      switch undo.what {
      case .items(let list, let ids): try await $0.api.write(ListRules.path(list, "/items/restore"), RestoreItemsBody(ids: ids))
      case .list(let id): try await $0.api.write(ListRules.path(id, "/restore"), NoBody())
      }
    }
    guard let value else { return }
    if case .list = undo.what { selected = value.list.id }
    self.undo = nil
  }
}

struct HouseholdListsView: View {
  @Environment(AppStore.self) private var store
  @Environment(\.colorScheme) private var scheme
  @State private var model = HouseholdListsModel()
  @State private var text = ""
  @State private var naming = false
  @State private var name = ""
  @FocusState private var typing: Bool

  var body: some View {
    List {
      Section {
        if let error = model.error { ErrorBanner(message: error) { model.error = nil } }
        if model.stale {
          Text("Couldn't refresh. This may be out of date.").font(.footnote).foregroundStyle(Palette.attention)
        }
        if let lists = model.lists, !lists.isEmpty {
          Picker("List", selection: Binding(get: { model.list?.id ?? "" }, set: { model.selected = $0 })) {
            ForEach(lists) { list in Text(list.waiting > 0 ? "\(list.name) (\(list.waiting))" : list.name).tag(list.id) }
          }.frame(minHeight: 44).accessibilityIdentifier("listPicker")
        }
        Button("New list", systemImage: "plus") { name = ""; naming = true }
          .frame(minHeight: 44).disabled(model.lists == nil).accessibilityIdentifier("newList")
      } footer: {
        Text("Everyone in your household can see and change these lists.")
      }.listRowBackground(Palette.raised(scheme))

      if let list = model.list {
        items(list)
      } else if model.lists != nil {
        Text("No lists yet.").foregroundStyle(Palette.muted).listRowBackground(Color.clear)
      } else if model.error == nil && !store.sessionExpired {
        ProgressView("Loading lists…").frame(maxWidth: .infinity).listRowBackground(Color.clear)
      }
    }
    .householdListBackground()
    .navigationTitle("Lists").navigationBarTitleDisplayMode(.inline)
    .safeAreaInset(edge: .bottom) { undoBar }
    .alert("New list", isPresented: $naming) {
      HintField("Name", text: $name)
      Button("Cancel", role: .cancel) {}
      Button("Create") { let wanted = Utf16Limit.clip(name, to: ListRules.nameMax); Task { await model.create(store, wanted) } }
    }
    .task(id: store.scope) { await model.load(store) }
    .refreshable { await model.load(store) }
    .pollWhileActive(id: store.scope ?? "", every: .seconds(5)) { await model.load(store) }
  }

  @ViewBuilder private func items(_ list: HouseholdList) -> some View {
    let waiting = list.items.filter { $0.checked == nil }
    let checked = list.items.filter { $0.checked != nil }.sorted { ($0.checked?.at ?? "") > ($1.checked?.at ?? "") }
    Section {
      HStack {
        HintField("Add an item", text: $text).focused($typing).submitLabel(.done).onSubmit { add() }
          .frame(minHeight: 44).accessibilityIdentifier("newListItem")
        Button(touch: "Add") { add() }.buttonStyle(.borderless)
          .disabled(model.adding || trimmed.isEmpty || trimmed.utf16.count > ListRules.textMax)
          .accessibilityIdentifier("addListItem")
      }
      if trimmed.utf16.count > ListRules.textMax {
        Text("Use up to \(ListRules.textMax) characters.").font(.footnote).foregroundStyle(Palette.muted)
      }
      if waiting.isEmpty { Text("Nothing left on this list.").foregroundStyle(Palette.muted) }
      ForEach(waiting) { row($0) }
    } header: {
      Text(list.name).font(.headline).textCase(nil).foregroundStyle(.primary).accessibilityAddTraits(.isHeader)
    }.listRowBackground(Palette.raised(scheme))
    if !checked.isEmpty {
      Section {
        ForEach(checked) { row($0) }
        Button("Clear checked") { Task { await model.clearChecked(store) } }
          .frame(minHeight: 44).accessibilityIdentifier("clearChecked")
      } header: {
        Text("Checked (\(checked.count))").font(.headline).textCase(nil).foregroundStyle(.primary).accessibilityAddTraits(.isHeader)
      }.listRowBackground(Palette.raised(scheme))
    }
    Section {
      Button(danger: "Delete list") { Task { await model.deleteList(store) } }
        .frame(minHeight: 44).accessibilityIdentifier("deleteList")
    }.listRowBackground(Palette.raised(scheme))
  }

  private func row(_ item: HouseholdListItem) -> some View {
    let checked = model.saving[item.id] ?? (item.checked != nil)
    let detail = model.saving[item.id] != nil ? "Saving…"
      : item.checked.map { "Checked by \($0.by.name) · \(When.format($0.at))" } ?? "Added by \(item.addedBy.name)"
    return Button { Task { await model.setChecked(store, item, !checked) } } label: {
      HStack(alignment: .firstTextBaseline, spacing: 12) {
        Image(systemName: checked ? "checkmark.circle.fill" : "circle").foregroundStyle(Palette.accent).accessibilityHidden(true)
        VStack(alignment: .leading, spacing: 3) {
          Text(item.text).strikethrough(checked).foregroundStyle(checked ? Palette.muted : .primary)
          Text(detail).font(.footnote).foregroundStyle(Palette.muted)
        }
      }.frame(maxWidth: .infinity, minHeight: 44, alignment: .leading).contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityValue(checked ? "Checked" : "Unchecked")
    .accessibilityIdentifier("listItem.\(item.text)")
    .swipeActions(edge: .trailing) {
      Button("Remove", role: .destructive) { Task { await model.remove(store, item) } }
    }
  }

  @ViewBuilder private var undoBar: some View {
    if let undo = model.undo {
      ViewThatFits(in: .horizontal) {
        HStack { Text(undo.message); Spacer(); undoButton }
        VStack(alignment: .leading) { Text(undo.message); undoButton }
      }
      .font(.subheadline).padding(.horizontal, 16).padding(.vertical, 6)
      .frame(maxWidth: .infinity, alignment: .leading).background(Palette.raised(scheme))
    }
  }
  private var undoButton: some View {
    Button(touch: "Undo") { Task { await model.restore(store) } }.accessibilityIdentifier("listUndo")
  }

  private var trimmed: String { text.trimmingCharacters(in: .whitespacesAndNewlines) }
  private func add() {
    let words = trimmed
    guard words.utf16.count <= ListRules.textMax else { return }
    Task {
      // The words stay in the field until the server has them.
      if await model.add(store, words), trimmed == words { text = ""; typing = true }
    }
  }
}

/// A checklist row handed to a shared list with its stable card row identity so retries keep the
/// same server item UUID even when earlier rows are checked, unchecked, inserted, or removed.
struct ChecklistListItem: Equatable, Identifiable {
  var id: String
  var text: String
}

/// Retains stable UUIDs per `(listId, rowId, text)` across failed or uncertain checklist saves,
/// retiring them only after the server confirms the save.
@MainActor @Observable final class SaveToListModel {
  private struct PendingKey: Hashable {
    var listId: String
    var rowId: String
    var text: String
  }
  var lists: [HouseholdList] = []
  var choosing = false
  var busy = false
  var result: String?
  var error: String?
  @ObservationIgnored private var pendingIds: [PendingKey: String] = [:]

  func choose(using store: AppStore) async {
    error = nil; result = nil
    let value: HouseholdListsResponse? = await store.run(
      busy: Binding(get: { self.busy }, set: { self.busy = $0 }),
      error: Binding(get: { self.error }, set: { self.error = $0 }),
      failure: { "Couldn't load your lists. \($0.localizedDescription)" }
    ) { try await $0.api.get("/lists") }
    guard let value else { return }
    lists = value.lists
    if lists.isEmpty { error = "There are no lists yet. Make one in Lists first." } else { choosing = true }
  }

  @discardableResult func save(items: [ChecklistListItem], to list: HouseholdList, using store: AppStore) async -> Bool {
    let slice = Array(items.prefix(ListRules.itemsPerAdd))
    guard !slice.isEmpty else { return false }
    var sentKeys: [PendingKey] = []
    let payload = slice.map { item -> NewListItem in
      let key = PendingKey(listId: list.id, rowId: item.id, text: item.text)
      sentKeys.append(key)
      let id = pendingIds[key] ?? UUID().uuidString.lowercased()
      pendingIds[key] = id
      return NewListItem(id: id, text: item.text)
    }
    let body = AddListItemsBody(items: payload)
    let value: AddedListItems? = await store.run(
      busy: Binding(get: { self.busy }, set: { self.busy = $0 }),
      error: Binding(get: { self.error }, set: { self.error = $0 }),
      failure: { "Couldn't save to \(list.name). \($0.localizedDescription)" }
    ) { try await $0.api.write(ListRules.path(list.id, "/items"), body) }
    guard let value else { return false }
    for key in sentKeys { pendingIds.removeValue(forKey: key) }
    result = ListRules.saved(list.name, added: value.added, sent: payload.count)
    return true
  }
}

/// A checklist card's way onto a shared list. The card itself keeps working as before.
struct SaveToListButton: View {
  var items: [ChecklistListItem]
  @Environment(AppStore.self) private var store: AppStore?
  @State private var model = SaveToListModel()

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      Button("Save to a list", systemImage: "list.bullet") {
        guard let store else { return }
        Task { await model.choose(using: store) }
      }
        .buttonStyle(.bordered).disabled(model.busy || items.isEmpty).accessibilityIdentifier("saveToList")
        .confirmationDialog("Save to a list everyone in your household sees", isPresented: $model.choosing, titleVisibility: .visible) {
          ForEach(model.lists) { list in
            Button(list.name) {
              guard let store else { return }
              Task { await model.save(items: items, to: list, using: store) }
            }
          }
        }
      if let result = model.result { Text(result).font(.footnote).foregroundStyle(Palette.secondaryText) }
      if let error = model.error { ErrorBanner(message: error) }
    }
  }
}
