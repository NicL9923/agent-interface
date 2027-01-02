import SwiftUI

/// The list stays on the settings form. Only a complete account and model choice changes the draft.
struct FallbackSection: View {
  @Binding var value: FallbackSelection?
  let shared: Bool
  let serverDefault: ReportedFallback?
  var fallbackCount: Int? = nil
  var primary: ModelChoice? = nil
  var duplicateBlocksSave = false
  @Environment(AppStore.self) private var store
  @Binding var edit: FallbackEdit?
  @State private var overview: ProviderAccountsOverview?
  @State private var loadError: String?
  private var selection: FallbackSelection { value ?? .serverDefault }
  private var inheritedLabel: String { primary == nil ? "Server default" : "Household default" }
  private var repeatsPrimary: Bool {
    targets.contains { $0.harness == primary?.harness && $0.model == primary?.model }
  }
  private var targets: [FallbackTarget] { selection.targets }
  private var summary: String {
    if selection != .serverDefault { return "Off" }
    guard let serverDefault else { return inheritedLabel }
    guard let choice = serverDefault.choice else { return "Off" }
    let first = "\(choice.harness.map(Harness.label) ?? choice.provider) · \(ModelNames.format(choice.model))"
    if let fallbackCount, fallbackCount > 1 { return "\(first) and \(fallbackCount - 1) more" }
    return first
  }

  var body: some View {
    Section {
      if targets.isEmpty {
        LabeledContent(selection == .serverDefault && serverDefault != nil ? inheritedLabel : "Fallbacks") {
          Text(summary)
        }.accessibilityIdentifier("fallbackStatus")
      } else {
        ForEach(Array(targets.enumerated()), id: \.element.choice) { index, target in
          row(index, target)
            .task(id: store.scope) {
              if index == 0 && overview == nil { await loadAccounts() }
            }
        }
        if repeatsPrimary {
          Text(duplicateBlocksSave
            ? "The primary model is also in this list. Change or remove its fallback before saving."
            : "WildBots skips this fallback while it matches the primary model.")
            .foregroundStyle(duplicateBlocksSave ? Palette.danger : Palette.muted)
        }
        if let loadError {
          ErrorBanner(message: loadError)
          Button("Retry loading accounts") { Task { await loadAccounts() } }
        }
      }
      if targets.count < FallbackSelection.limit {
        Button { openEditor(at: targets.count) } label: {
          Label("Add fallback", systemImage: "plus")
        }.accessibilityIdentifier("addFallback")
      }
      if selection != .serverDefault {
        Button(primary == nil ? "Use server default" : "Use household default") { value = .serverDefault }
          .accessibilityIdentifier("inheritFallback")
      }
      if selection != .ordered([]) {
        Button("Turn off fallbacks") { value = .ordered([]) }
          .accessibilityIdentifier("disableFallback")
      }
    } header: {
      Text("Fallback models")
    } footer: {
      VStack(alignment: .leading, spacing: 4) {
        Text("If a model fails before replying or using tools, WildBots tries up to three fallbacks in order. Each uses its selected account.")
        if primary == nil {
          Text("Personal assistants skip sign-ins reserved for shared assistants.")
        }
        if selection == .serverDefault && serverDefault?.choice != nil {
          Text(primary == nil ? "Adding a fallback replaces the server default." : "Adding a fallback replaces the household default.")
        }
      }.foregroundStyle(Palette.muted)
    }
  }

  private func openEditor(at index: Int) {
    edit = FallbackEdit(
      shared: shared, overview: $overview, existing: targets.indices.contains(index) ? targets[index] : nil,
      excluded: targets.enumerated().compactMap { $0.offset == index ? nil : $0.element.choice }
        + [primary].compactMap { $0 }
    ) { target in
      var updated = targets
      if updated.indices.contains(index) { updated[index] = target }
      else if index == updated.count && updated.count < FallbackSelection.limit { updated.append(target) }
      value = .ordered(updated)
      edit = nil
    }
  }

  private func loadAccounts() async {
    loadError = nil
    overview = await store.run(error: $loadError) { try await $0.api.get("/provider-accounts") }
  }

  private func row(_ index: Int, _ target: FallbackTarget) -> some View {
    let account = overview.flatMap { summary in
      FallbackAccount.choices(summary, shared: shared).first {
        $0.account.id == target.credentialId && $0.harness == target.harness
      }
    }
    return HStack(spacing: 8) {
      Button { openEditor(at: index) } label: {
        HStack(spacing: 10) {
          Text("\(index + 1)").monospacedDigit().foregroundStyle(Palette.muted)
          VStack(alignment: .leading, spacing: 3) {
            Text(ModelNames.format(target.model)).foregroundStyle(.primary)
            let label = account?.label ?? "\(Harness.label(target.harness)) · \(target.provider)"
            Text(label)
              .font(.footnote).foregroundStyle(Palette.muted)
            if overview != nil && account == nil {
              Text("Account unavailable. Choose another account.").font(.footnote).foregroundStyle(Palette.danger)
            }
          }
        }.frame(maxWidth: .infinity, minHeight: 44, alignment: .leading).contentShape(Rectangle())
      }.buttonStyle(.plain).accessibilityHint("Change fallback").accessibilityIdentifier("fallback.\(index)")
      Menu {
        if index > 0 { Button("Move up", systemImage: "arrow.up") { move(index, to: index - 1) } }
        if index + 1 < targets.count { Button("Move down", systemImage: "arrow.down") { move(index, to: index + 1) } }
        Button("Remove", systemImage: "trash", role: .destructive) {
          var updated = targets
          updated.remove(at: index)
          value = .ordered(updated)
        }
      } label: {
        Image(systemName: "ellipsis.circle").frame(width: 44, height: 44).contentShape(Rectangle())
      }.accessibilityLabel("Actions for fallback \(index + 1)").accessibilityIdentifier("fallbackActions.\(index)")
    }
  }

  private func move(_ index: Int, to destination: Int) {
    var updated = targets
    updated.swapAt(index, destination)
    value = .ordered(updated)
  }
}

/// Present on the parent form. A sheet modifier on a Section would be repeated for each row.
struct FallbackEdit: Identifiable {
  let id = UUID()
  let shared: Bool
  let overview: Binding<ProviderAccountsOverview?>
  let existing: FallbackTarget?
  let excluded: [ModelChoice]
  let choose: (FallbackTarget) -> Void
}

struct FallbackEditor: View {
  let edit: FallbackEdit
  @Binding private var overview: ProviderAccountsOverview?
  private var shared: Bool { edit.shared }
  private var existing: FallbackTarget? { edit.existing }
  @Environment(AppStore.self) private var store
  @Environment(\.dismiss) private var dismiss
  @State private var selected: FallbackAccount?
  @State private var error: String?
  @State private var connecting: HarnessSheetTarget?

  init(edit: FallbackEdit) {
    self.edit = edit
    _overview = edit.overview
  }

  var body: some View {
    NavigationStack {
      Form {
        if let error {
          ErrorBanner(message: error)
          Button("Retry loading accounts") { Task { await load() } }
        } else if let overview {
          let choices = FallbackAccount.choices(overview, shared: shared)
          Section {
            if choices.isEmpty {
              Text(shared ? "Connect a household account to add a fallback." : "Connect an account to add a fallback.")
            } else {
              Picker("Account", selection: Binding(
                get: { selected?.id ?? "" },
                set: { id in selected = choices.first { $0.id == id } }
              )) {
                Text("Choose an account").tag("")
                ForEach(choices) { item in
                  Text(item.label).tag(item.id)
                }
              }.accessibilityIdentifier("fallbackAccount")
            }
            let methods = overview.methods.filter { $0.cliAvailable && (!shared || overview.canManageHousehold) }
            if !methods.isEmpty {
              Menu("Connect another account") {
                ForEach(methods) { method in
                  Button(method.displayName) { connecting = HarnessSheetTarget(id: method.harness) }
                }
              }
            }
          } footer: {
            if shared { Text("Only household accounts can serve shared assistants.") }
          }
          if let selected {
            ModelCatalogSections(
              botId: nil, shared: shared, currentHarness: selected.harness,
              selection: existing?.choice ?? ModelChoice(provider: "", model: "", harness: selected.harness),
              fallbackAccount: selected, excluded: edit.excluded
            ) { choice, _ in
              edit.choose(FallbackTarget(harness: selected.harness, provider: choice.provider,
                model: choice.model, credentialId: selected.account.id))
            }.id(selected.id)
          }
        } else { ProgressView("Loading accounts…") }
      }
      .householdListBackground()
      .navigationTitle(existing == nil ? "Add fallback" : "Change fallback")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } } }
      .task(id: store.scope) { await load() }
      .sheet(item: $connecting) { item in
        ProviderConnectSheet(harness: item.id, fallbackShared: shared) {
          connecting = nil
          store.clearModelCache()
          Task { await load() }
        }
      }
    }
  }

  private func load() async {
    error = nil
    guard let summary: ProviderAccountsOverview = await store.run(error: $error, {
      try await $0.api.get("/provider-accounts")
    }) else { return }
    overview = summary
    let choices = FallbackAccount.choices(summary, shared: shared)
    selected = choices.first { $0.account.id == existing?.credentialId && $0.harness == existing?.harness }
      ?? (choices.count == 1 ? choices.first : nil)
  }
}
