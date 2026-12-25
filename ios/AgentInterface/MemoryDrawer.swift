import SwiftUI

struct MemoryEntry: Codable, Identifiable, Equatable { var id: String; var text: String }
struct MemoryDocument: Decodable, Identifiable {
  var target: String; var label: String; var revision: String; var enabled: Bool
  var entries: [MemoryEntry]; var charLimit: Int; var charCount: Int
  var id: String { target }
  func visible(_ item: MemoryDraft, filter: String, focus: String?) -> Bool {
    let query = filter.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !query.isEmpty, item.id != focus, !item.entryId.isEmpty,
      let saved = entries.first(where: { $0.id == item.entryId }),
      saved.text == item.text, !item.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    else { return true }
    return saved.text.localizedCaseInsensitiveContains(query)
  }
  func drafts() -> [MemoryDraft] { entries.map(MemoryDraft.init) }
  func isChanged(_ drafts: [MemoryDraft]) -> Bool { drafts.map { MemoryEntry(id: $0.entryId, text: $0.text) } != entries }
}
/// A memory entry being edited. A new entry has no server id until it is saved.
struct MemoryDraft: Identifiable, Equatable {
  var id = UUID().uuidString
  var entryId = ""
  var text = ""
  init() {}
  init(_ entry: MemoryEntry) { entryId = entry.id; text = entry.text }
}
struct ProfileMemory: Decodable {
  var botId: String; var profile: String; var scope: String; var owner: String; var documents: [MemoryDocument]; var notice: String
  var refresh: MemoryRefreshStatus?
  mutating func acceptSavedDocument(_ target: String, from refreshed: ProfileMemory) {
    guard let index = documents.firstIndex(where: { $0.target == target }), let updated = refreshed.documents.first(where: { $0.target == target }) else { return }
    // Unsaved documents retain their original revision so concurrent edits still conflict.
    documents[index] = updated
    refresh = refreshed.refresh; notice = refreshed.notice
  }
}
struct MemoryRefreshStatus: Decodable {
  var revision: String; var state: String; var busy: Bool; var message: String
}
struct MemorySaveEntry: Encodable { var id: String?; var text: String }
struct MemorySave: Encodable {
  var revision: String; var entries: [MemorySaveEntry]
  init(revision: String, drafts: [MemoryDraft]) {
    self.revision = revision
    entries = drafts.map { MemorySaveEntry(id: $0.entryId.isEmpty ? nil : $0.entryId, text: $0.text) }
  }
}
struct MemoryForget: Encodable { var revision: String; var entryId: String }
struct MemoryForgetRequest: Identifiable { var document: MemoryDocument; var entryId: String; var id: String { document.target + entryId } }
extension MemoryDocument {
  /// The server counts each entry's Unicode scalars with no separator. Infer only consistent server overhead.
  func draftSize(_ items: [MemoryDraft]) -> Int? {
    let texts = items.map { $0.text.trimmingCharacters(in: .whitespacesAndNewlines) }
    let size = texts.reduce(0) { $0 + $1.unicodeScalars.count }
    guard texts.count > 1 else { return size }
    guard entries.count > 1 else { return nil }
    let raw = entries.reduce(0) { $0 + $1.text.unicodeScalars.count }
    let extra = charCount - raw, gaps = entries.count - 1
    guard extra >= 0, extra % gaps == 0 else { return nil }
    return size + (extra / gaps) * (texts.count - 1)
  }
}

struct MemoryDrawer: View {
  var botId: String
  var onDirtyChange: (Bool) -> Void = { _ in }
  var onSavingChange: (Bool) -> Void = { _ in }
  @Environment(AppStore.self) private var store
  @State private var value: ProfileMemory?
  @State private var drafts: [String: [MemoryDraft]] = [:]
  @State private var busy = false
  @State private var savingTarget: String?
  @State private var error: String?
  @State private var conflicts: Set<String> = []
  @State private var failures: [String: String] = [:]
  @State private var notices: [String: String] = [:]
  @State private var forget: MemoryForgetRequest?
  @State private var pendingForget: MemoryForgetRequest?
  @State private var confirmReload = false
  @State private var reloadAfterDismiss = false
  @State private var filter = ""
  @State private var pendingEntryFocus: String?
  @FocusState private var focusedEntry: String?
  @AccessibilityFocusState private var focusedFailure: String?
  private var changed: Bool { value?.documents.contains { $0.isChanged(drafts[$0.target] ?? []) } ?? false }
  var body: some View {
    ScrollViewReader { proxy in
      Form {
        Section {
          Text("What this assistant remembers").font(.title3.weight(.semibold)).accessibilityAddTraits(.isHeader)
          Text("Review and correct the facts saved for this assistant.").font(.subheadline).foregroundStyle(Palette.muted)
          if let value {
            VStack(alignment: .leading, spacing: 6) {
              Text("Assistant: \(store.assistantName(value.profile))").font(.subheadline.weight(.semibold))
              Text("Changes apply at the next safe turn boundary. Chat history stays unchanged.")
              Text("Anyone with access to this assistant can reach its memory.")
            }.font(.footnote).foregroundStyle(Palette.muted)
          }
          if let value, !filter.isEmpty || value.documents.contains(where: { !$0.entries.isEmpty }) {
            TextField(hint: "Filter memories", text: $filter).autocorrectionDisabled().accessibilityIdentifier("memoryFilter")
            if !filter.isEmpty { Button("Clear filter") { filter = "" } }
            let query = filter.trimmingCharacters(in: .whitespacesAndNewlines)
            if !query.isEmpty && !value.documents.contains(where: { doc in
              doc.entries.contains { $0.text.localizedCaseInsensitiveContains(query) }
            }) {
              Text(changed ? "No saved memories match this filter. Unsaved edits are still shown." : "No saved memories match this filter.")
                .font(.footnote).foregroundStyle(Palette.muted)
            }
          }
          if !store.connected { Text(value == nil ? "Reconnect to load and edit profile memory." : "You are offline. Reconnect to edit these notes.").font(.footnote).foregroundStyle(Palette.muted) }
          if let refresh = value?.refresh, !refresh.revision.isEmpty, refresh.busy, notices.isEmpty {
            Text(refresh.message).font(.footnote).accessibilityIdentifier("memoryRefreshStatus")
          }
        }
        if busy && savingTarget == nil { Section { ProgressView(value == nil ? "Loading profile memory…" : "Reloading profile memory…") } }
        if let error { Section {
        ErrorBanner(message: error).id("memoryLoadError").accessibilityElement(children: .combine)
          .accessibilityFocused($focusedFailure, equals: "load")
        Button { requestReload() } label: {
          Text("Try loading again").frame(minHeight: 44).contentShape(Rectangle())
        }.buttonStyle(.accentProminent).disabled(busy)
      } }
        ForEach(value?.documents ?? []) { documentSection($0) }
        if error == nil { Section {
          Button("Reload profile memory", action: requestReload).disabled(busy)
        } }
      }.accessibilityIdentifier("memoryForm").householdListBackground()
        .task(id: "\(store.scope ?? ""):\(botId)") { value = nil; drafts = [:]; filter = ""; await load() }
        .readsAgainOnReconnect(value == nil && error != nil) { await load() }
        .onChange(of: changed, initial: true) { _, dirty in onDirtyChange(dirty) }
        .onAppear { onDirtyChange(changed) }
        .onChange(of: savingTarget != nil || pendingForget != nil, initial: true) { _, saving in onSavingChange(saving) }
        .onDisappear { onDirtyChange(false); onSavingChange(false) }
        .onChange(of: pendingEntryFocus) { _, identifier in
          guard let identifier else { return }
          Task { @MainActor in
            await Task.yield()
            proxy.scrollTo(identifier, anchor: .center)
            focusedEntry = identifier; pendingEntryFocus = nil
          }
        }
        .onChange(of: error) { _, message in
          guard message != nil else { return }
          Task { @MainActor in
            await Task.yield()
            proxy.scrollTo("memoryLoadError", anchor: .center)
            focusedFailure = "load"
          }
        }
        .onChange(of: failures) { old, current in
          guard let target = current.keys.first(where: { current[$0] != old[$0] }) else { return }
          Task { @MainActor in
            await Task.yield()
            proxy.scrollTo("memoryError.\(target)", anchor: .center)
            focusedFailure = target
          }
        }
        .sheet(item: $forget, onDismiss: {
          if let request = pendingForget { pendingForget = nil; forgetEntry(request) }
        }) { request in
          let entry = request.document.entries.first { $0.id == request.entryId }?.text ?? ""
          AssistantConfirmationSheet(title: "Forget this entry?",
            message: "This removes the following entry from this assistant's memory:\n\n\"\(entry)\"",
            acceptLabel: "Forget entry", keepLabel: "Keep entry", destructive: true,
            accept: { pendingForget = request; forget = nil }, keep: { forget = nil })
        }
        .sheet(isPresented: $confirmReload, onDismiss: {
          if reloadAfterDismiss { reloadAfterDismiss = false; Task { await load() } }
        }) {
          AssistantConfirmationSheet(title: "Reload profile memory?", message: "Your unsaved edits will be discarded when the latest memory loads. Copy anything you want to keep first.",
            acceptLabel: "Reload and discard edits", keepLabel: "Keep editing", destructive: true,
            accept: { reloadAfterDismiss = true; confirmReload = false }, keep: { confirmReload = false })
        }
    }
  }
  private func requestReload() {
    guard pendingForget == nil else { return }
    if changed { confirmReload = true } else { Task { await load() } }
  }
  @ViewBuilder private func documentSection(_ document: MemoryDocument) -> some View {
    let target = document.target, items = drafts[target] ?? []
    let changed = document.isChanged(items)
    let conflict = conflicts.contains(target)
    let locked = busy || reloadAfterDismiss || pendingForget != nil || conflict || !document.enabled || !store.connected
    let canAdd = !locked && items.count < 100
    let size = document.draftSize(items)
    let over = size.map { $0 > document.charLimit } ?? false
    Section {
      Text(size.map { "\($0.formatted()) / \(document.charLimit.formatted()) characters" } ?? "Saved size: \(document.charCount.formatted()) / \(document.charLimit.formatted()) characters")
        .font(.footnote).foregroundStyle(over ? Palette.danger : Palette.muted)
      if !document.enabled {
        Text("Editing is disabled for this assistant. You can still read and copy these notes.").font(.footnote).foregroundStyle(Palette.muted)
      }
      if items.isEmpty {
        Text("Nothing saved here yet. Add a fact you want this profile to remember.").font(.subheadline).foregroundStyle(Palette.muted)
      }
      ForEach(items.enumerated().filter { document.visible($0.element, filter: filter, focus: focusedEntry) }, id: \.element.id) { index, item in
        VStack(alignment: .leading, spacing: 8) {
          Text("\(target == "user" ? "Profile fact" : "Assistant note") \(index + 1)").font(.footnote).foregroundStyle(Palette.muted).accessibilityHidden(true)
          if conflict || !document.enabled || !store.connected {
            Text(item.text).font(.body).foregroundStyle(Color.primary).textSelection(.enabled)
              .frame(maxWidth: .infinity, alignment: .leading)
              .accessibilityIdentifier("memoryEntry.\(target).\(index + 1)")
              .accessibilityLabel("\(target == "user" ? "Profile fact" : "Assistant note") \(index + 1)")
              .accessibilityValue(item.text)
          } else {
            TextField(hint: "Enter a fact to remember", text: text(document, item.id), axis: .vertical)
              .lineLimit(3...8).disabled(busy || reloadAfterDismiss || pendingForget != nil || !store.connected)
              .focused($focusedEntry, equals: item.id)
              .accessibilityLabel("\(target == "user" ? "Profile fact" : "Assistant note") \(index + 1)")
              .accessibilityIdentifier("memoryEntry.\(target).\(index + 1)")
          }
        }.padding(.vertical, 4).id(item.id)
        if item.entryId.isEmpty {
          Button("Remove new entry") { drafts[target]?.removeAll { $0.id == item.id }; notices[target] = nil }.disabled(locked)
        } else {
          Button(danger: "Forget…") { forget = MemoryForgetRequest(document: document, entryId: item.entryId) }
            .disabled(locked || changed).accessibilityIdentifier("memoryForget.\(target).\(index + 1)")
        }
      }
      if let size, over {
        Text("This document is \((size - document.charLimit).formatted()) characters over the limit. Shorten or remove an entry before saving.")
          .font(.footnote).foregroundStyle(Palette.danger)
      }
      Button {
        let entry = MemoryDraft(); drafts[target, default: []].append(entry)
        notices[target] = nil; pendingEntryFocus = entry.id
      } label: {
        Label("Add memory", systemImage: "plus").foregroundStyle(canAdd ? Palette.accent : Palette.muted)
          .frame(minHeight: 44).contentShape(Rectangle())
      }.disabled(!canAdd).accessibilityIdentifier("memoryAdd.\(target)")
      Button { save(document) } label: {
        Text("Save memories").frame(maxWidth: .infinity, minHeight: 44).contentShape(Rectangle())
      }.buttonStyle(.accentProminent)
        .disabled(locked || !changed || over || items.contains { $0.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty })
        .accessibilityIdentifier("memorySave.\(target)")
      if savingTarget == target { ProgressView("Saving memories…").font(.footnote).foregroundStyle(Palette.muted) }
      if changed {
        Button("Discard edits") {
          drafts[target] = document.drafts(); notices[target] = nil
          if !conflict { failures[target] = nil }
        }.disabled(busy || pendingForget != nil).accessibilityIdentifier("memoryDiscard.\(target)")
      }
      if let failure = failures[target] {
        ErrorBanner(message: failure + (conflict ? (changed ? " Your edits are kept. Copy any text you want to keep, then reload profile memory to continue." : " Reload profile memory before editing again.") : ""))
          .id("memoryError.\(target)").accessibilityFocused($focusedFailure, equals: target)
      }
      if let notice = notices[target] {
        Text(notice).font(.footnote).foregroundStyle(Palette.accent).accessibilityIdentifier("memorySaved.\(target)")
      }
    } header: { Text(target == "user" ? "About this profile" : document.label).font(.subheadline.weight(.semibold)).foregroundStyle(Palette.muted) }
  }
  private func text(_ document: MemoryDocument, _ id: String) -> Binding<String> {
    Binding(get: { drafts[document.target]?.first { $0.id == id }?.text ?? "" }, set: { text in
      guard let index = drafts[document.target]?.firstIndex(where: { $0.id == id }) else { return }
      drafts[document.target]?[index].text = text; notices[document.target] = nil
    })
  }
  private func path(_ document: MemoryDocument) -> String { "/bots/\(APIClient.component(botId))/memory/\(APIClient.component(document.target))" }
  private func load() async {
    error = nil
    let result: ProfileMemory? = await store.run(busy: $busy, error: $error) { try await $0.api.get("/bots/\(APIClient.component(botId))/memory") }
    guard let result else { return }
    value = result; conflicts = []; failures = [:]; notices = [:]
    drafts = Dictionary(uniqueKeysWithValues: result.documents.map { ($0.target, $0.drafts()) })
  }
  private func save(_ document: MemoryDocument) {
    mutate(document) { api in try await api.write(path(document), MemorySave(revision: document.revision, drafts: drafts[document.target] ?? []), method: "PATCH") }
  }
  private func forgetEntry(_ request: MemoryForgetRequest) {
    mutate(request.document) { api in try await api.write(path(request.document), MemoryForget(revision: request.document.revision, entryId: request.entryId), method: "DELETE") }
  }
  private func mutate(_ document: MemoryDocument, _ operation: @escaping (APIClient) async throws -> ProfileMemory) {
    let target = document.target
    busy = true; savingTarget = target; failures[target] = nil; notices[target] = nil
    Task {
      defer { savingTarget = nil }
      switch await store.attempt(busy: $busy, { try await operation($0.api) }) {
      case .success(let result)?:
        guard let updated = result.documents.first(where: { $0.target == target }) else { return }
        value?.acceptSavedDocument(target, from: result); drafts[target] = updated.drafts()
        notices[target] = result.refresh?.message ?? "Saved."
      case .failure(let failure)?:
        failures[target] = failure.localizedDescription
        if (failure as? APIError)?.status == 409 { conflicts.insert(target) }
      case nil: break
      }
    }
  }
}
