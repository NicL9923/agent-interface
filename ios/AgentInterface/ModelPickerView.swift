import SwiftUI

/// Explicit load state for `ModelCatalogSections`, fenced by a monotonic `generation` so an older
/// non-refresh load can never overwrite fresher data or clear a newer load's spinner.
enum CatalogLoadState: Equatable {
  case idle
  case loading
  case refreshing
  case loaded
  case failed(String)

  var isLoading: Bool { self == .loading }
  var isRefreshing: Bool { self == .refreshing }
  var error: String? {
    if case .failed(let message) = self { return message }
    return nil
  }
}

struct CatalogLoadTracker: Equatable {
  private(set) var generation = 0
  private(set) var state: CatalogLoadState = .idle

  mutating func begin(hasCached: Bool, refresh: Bool) -> Int {
    generation += 1
    state = hasCached ? .refreshing : .loading
    return generation
  }

  mutating func succeed(generation: Int) -> Bool {
    guard generation == self.generation else { return false }
    state = .loaded
    return true
  }

  mutating func fail(generation: Int, message: String, hadCached: Bool, wasRefresh: Bool) -> Bool {
    guard generation == self.generation else { return false }
    state = (!hadCached || wasRefresh) ? .failed(message) : .loaded
    return true
  }
}

/// Shared searchable catalog for assistant settings and the Advanced composer.
struct ModelCatalogSections: View {
  var botId: String?
  var scopeAll = false
  var shared: Bool? = nil
  var currentHarness: String? = nil
  var crossHarnessDisabled = false
  var refreshToken = 0
  var selection: ModelChoice
  var disabled = false
  var onConnect: ((String) -> Void)? = nil
  var choose: (ModelChoice, ModelProviderInfo?) -> Void
  @Environment(AppStore.self) private var store
  @State private var providers: [ModelProviderInfo] = []
  @State private var expanded: Set<String> = []
  /// Providers whose older models "Show more" revealed, until the catalog opens again.
  @State private var olderExpanded: Set<String> = []
  /// Precomputed older model IDs per provider section, updated once when the catalog applies.
  @State private var olderByProvider: [String: Set<String>] = [:]
  @State private var activeProvider = "all"
  @State private var search = ""
  @State private var catalogLoad = CatalogLoadTracker()
  @State private var savingFavorite = false
  @State private var favoriteError: String?
  @State private var lastRefreshToken = 0
  private var loading: Bool { catalogLoad.state.isLoading }
  private var refreshing: Bool { catalogLoad.state.isRefreshing }
  private var error: String? { catalogLoad.state.error }
  private var favorites: [ModelChoice] { store.bootstrap?.preferences.modelFavorites ?? [] }
  private var query: String { search.trimmingCharacters(in: .whitespacesAndNewlines) }
  private var effectiveFilter: String { ModelPickerRules.effectiveFilter(active: activeProvider, providers: providers) }
  private var showFilterPills: Bool { ModelPickerRules.showFilterPills(providerCount: providers.count, query: query) }
  /// The model shown as saving, with a spinner in place of its checkmark.
  var pending: ModelChoice? = nil
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  var body: some View {
    // Filtered once per render: each provider's matches, the visible sections and the favorites.
    let shown = ModelCatalogFilter(providers: providers, query: query, filter: effectiveFilter, favorites: favorites,
      currentHarness: currentHarness, selection: selection, olderByProvider: olderByProvider)
    Section {
      HStack {
        Image(systemName: "magnifyingglass").foregroundStyle(Palette.muted).accessibilityHidden(true)
        TextField("Search models", text: $search, prompt: Text("Search models").foregroundColor(Palette.muted)).autocorrectionDisabled()
          .textInputAutocapitalization(.never).accessibilityIdentifier("modelSearch")
        if !search.isEmpty {
          Button { search = "" } label: {
            Image(systemName: "xmark.circle.fill").foregroundStyle(Palette.muted).frame(width: 44, height: 44).contentShape(Rectangle())
          }.buttonStyle(.borderless).accessibilityLabel("Clear search").accessibilityIdentifier("modelSearchClear")
        }
        if ModelPickerRules.refreshVisible(error: error, providerCount: providers.count) {
          Button { Task { await load(refresh: true) } } label: {
            Image(systemName: "arrow.clockwise").frame(width: 44, height: 44).contentShape(Rectangle())
          }.buttonStyle(.borderless).accessibilityLabel("Refresh models").disabled(loading || refreshing)
        }
      }.frame(minHeight: 44)
      if showFilterPills {
        ScrollView(.horizontal, showsIndicators: false) {
          HStack(spacing: 8) {
            filterPill(key: "all", title: "All", provider: nil)
            ForEach(providers, id: \.sectionKey) { provider in
              filterPill(
                key: provider.sectionKey,
                title: provider.harness.map(Harness.label) ?? provider.name,
                provider: provider
              )
            }
          }.padding(.vertical, 2)
        }.accessibilityIdentifier("modelProviderFilters")
      }
      if loading { ProgressView("Loading models…") }
      if let error {
        ErrorBanner(message: error)
        Button("Retry loading models") { Task { await load(refresh: true) } }
      }
      if let favoriteError { ErrorBanner(message: favoriteError) }
    }
    .task(id: "\(botId ?? "default"):\(scopeAll):\(shared.map(String.init) ?? ""):\(store.scope ?? ""):\(refreshToken)") {
      let force = refreshToken != lastRefreshToken
      lastRefreshToken = refreshToken
      await load(refresh: force)
    }
    if !shown.favoriteRows.isEmpty {
      Section {
        ForEach(shown.favoriteRows, id: \.choice) { item in
          row(item.provider, item.model, showProvider: true)
        }
      } header: { Text("Favorites").foregroundStyle(Palette.muted) }
    }
    ForEach(shown.visibleProviders, id: \.sectionKey) { provider in
      let matches = shown.models(provider)
      let state = provider.connection?.state ?? (provider.authenticated == true ? "connected" : "signed_out")
      let connectable = (state == "needs_account" || state == "signed_out") && provider.harness != nil && onConnect != nil
      let isCrossHarness = currentHarness != nil && provider.harness != nil && provider.harness != currentHarness
      Section {
        DisclosureGroup(isExpanded: Binding(
          get: { !query.isEmpty || effectiveFilter != "all" || expanded.contains(provider.sectionKey) },
          set: { if $0 { expanded.insert(provider.sectionKey) } else { expanded.remove(provider.sectionKey) } }
        )) {
          if connectable, let harness = provider.harness {
            VStack(alignment: .leading, spacing: 8) {
              Text(provider.connection?.reason ?? provider.warning ?? "Connect \(Harness.label(harness)) to use these models.")
                .font(.footnote).foregroundStyle(Palette.muted)
              Button("Connect \(Harness.label(harness))") { onConnect?(harness) }
                .buttonStyle(.accentProminent)
            }.padding(.vertical, 4)
          } else if let warning = provider.warning {
            Text(warning).font(.footnote).foregroundStyle(Palette.muted)
          }
          if provider.models.isEmpty && !connectable {
            Text(ModelPickerRules.noModelsForProvider).font(.footnote).foregroundStyle(Palette.muted)
          }
          let fold = shown.fold(provider, expanded: olderExpanded.contains(provider.sectionKey))
          ForEach(fold.shown) { model in row(provider, model) }
          if fold.toggleable > 0 { olderToggle(provider, fold: fold) }
        } label: {
          HStack(spacing: 8) {
            ProviderIcon(provider: provider.id, harness: provider.harness, size: 16).foregroundStyle(.primary)
            VStack(alignment: .leading, spacing: 2) {
              Text(providerTitle(provider)).foregroundStyle(.primary)
              if let account = provider.connection?.accountLabel, !account.isEmpty {
                Text(account).font(.caption).foregroundStyle(Palette.muted)
              }
            }
            Spacer()
            if isCrossHarness && state == "connected" {
              Text("New session").font(.caption2).foregroundStyle(Palette.muted)
                .padding(.horizontal, 6).padding(.vertical, 2)
                .overlay(Capsule().stroke(Palette.line, lineWidth: 1))
            }
            if state != "connected" {
              Text(state == "needs_account" ? "Not connected" : state == "signed_out" ? "Signed out" : "Unavailable")
                .font(.caption2).foregroundStyle(Palette.muted)
            }
            Text("\(matches.count)").font(.footnote).foregroundStyle(Palette.muted)
          }
        }
      }
    }
    if !loading && error == nil && (providers.isEmpty || (!query.isEmpty && shown.visibleProviders.isEmpty)) {
      Section {
        Text(query.isEmpty ? ModelPickerRules.noModelsReported : "No models match your search.").foregroundStyle(Palette.muted)
        if providers.isEmpty {
          Button("Retry loading models") { Task { await load(refresh: true) } }
          if let onConnect {
            Button("Connect Codex or Claude") { onConnect("codex") }
              .buttonStyle(.accentProminent)
          }
        }
      }
    }
    Section {
      LabeledContent("Selected model") {
        Text(selectedDisplayName).foregroundStyle(Palette.muted)
      }
      if !selection.provider.isEmpty {
        LabeledContent("Provider") { Text(selectedProviderName).foregroundStyle(Palette.muted) }
      }
      if !loading && error == nil && !selection.model.isEmpty && !providers.contains(where: { $0.matches(selection, fallbackHarness: currentHarness) && $0.models.contains(where: { $0.id == selection.model }) }) {
        Text(ModelPickerRules.savedModelKept).font(.footnote).foregroundStyle(Palette.muted)
      }
    }
  }
  /// The web picker's "Show more" row: muted text in line with the model names, folding the provider's older models.
  private func olderToggle(_ provider: ModelProviderInfo, fold: ModelFold) -> some View {
    Button {
      let key = provider.sectionKey
      if reduceMotion { olderExpanded.formSymmetricDifference([key]) }
      else { withAnimation(.snappy(duration: 0.2)) { olderExpanded.formSymmetricDifference([key]) } }
    } label: {
      HStack(spacing: 6) {
        Text(fold.toggleTitle)
        Image(systemName: fold.expanded ? "chevron.up" : "chevron.down").font(.caption2.weight(.semibold))
          .accessibilityHidden(true)
      }
      .font(.subheadline).foregroundStyle(Palette.muted)
      .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading).contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityLabel(fold.expanded ? "Show fewer models" : "Show \(fold.toggleable) older models")
    .accessibilityIdentifier("modelShowMore.\(provider.sectionKey)")
  }
  @ViewBuilder private func filterPill(key: String, title: String, provider: ModelProviderInfo?) -> some View {
    let selected = effectiveFilter == key
    Button {
      if reduceMotion { activeProvider = key } else { withAnimation(.snappy(duration: 0.2)) { activeProvider = key } }
    } label: {
      HStack(spacing: 5) {
        if let provider {
          ProviderIcon(provider: provider.id, harness: provider.harness, size: 13)
        }
        Text(title).font(.footnote.weight(selected ? .semibold : .regular))
      }
      .padding(.horizontal, 12).padding(.vertical, 6)
      .foregroundStyle(selected ? Palette.onAccent : .primary)
      .background(Capsule().fill(selected ? Palette.accent : Color.clear))
      .overlay(Capsule().stroke(selected ? Palette.accent : Palette.line, lineWidth: 1))
      // The pill stays compact; the touch target around it is the full 44 points.
      .frame(minHeight: 44)
      .contentShape(Rectangle())
    }
    .buttonStyle(TactilePressButtonStyle())
    .accessibilityIdentifier("modelFilter.\(key)")
    .accessibilityAddTraits(selected ? .isSelected : [])
  }
  private var selectedProvider: ModelProviderInfo? {
    providers.first { $0.matches(selection, fallbackHarness: currentHarness) }
  }
  private var selectedDisplayName: String {
    if let name = selectedProvider?.models.first(where: { $0.id == selection.model })?.name { return name }
    return selection.model.isEmpty ? "None" : ModelNames.format(selection.model)
  }
  private var selectedProviderName: String {
    selectedProvider.map(providerTitle) ?? selection.provider
  }
  private func providerTitle(_ provider: ModelProviderInfo) -> String {
    if let harness = provider.harness {
      let label = Harness.label(harness)
      if label.lowercased() != provider.name.lowercased() { return "\(label) · \(provider.name)" }
    }
    return provider.name
  }
  @ViewBuilder private func row(_ provider: ModelProviderInfo, _ model: ModelInfo, showProvider: Bool = false) -> some View {
    let choice = ModelChoice(provider: provider.id, model: model.id, harness: provider.harness)
    let selected = selection.model == model.id && provider.matches(selection, fallbackHarness: currentHarness)
    let favorite = favorites.first { $0.model == model.id && provider.matches($0) }
    let crossHarness = currentHarness != nil && provider.harness != nil && provider.harness != currentHarness
    let rowDisabled = disabled || !model.available || (crossHarness && crossHarnessDisabled)
    let controls = HStack(spacing: 8) {
      Button { choose(choice, provider) } label: {
        HStack {
          VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
              if showProvider {
                ProviderIcon(provider: provider.id, harness: provider.harness, size: 13).foregroundStyle(Palette.muted)
              }
              Text(model.name).foregroundStyle(.primary)
              if crossHarness && model.available {
                Text("New session").font(.caption2).foregroundStyle(Palette.muted)
                  .padding(.horizontal, 6).padding(.vertical, 2)
                  .overlay(Capsule().stroke(Palette.line, lineWidth: 1))
              }
            }
            if showProvider { Text(providerTitle(provider)).font(.footnote).foregroundStyle(Palette.muted) }
          }.frame(maxWidth: .infinity, alignment: .leading)
          if pending.map({ $0.model == model.id && provider.matches($0) }) == true {
            ProgressView().controlSize(.small).accessibilityLabel("Saving \(model.name)")
          } else if selected { Image(systemName: "checkmark").foregroundStyle(Palette.accent) }
        }.frame(minHeight: 44).contentShape(Rectangle())
      }.buttonStyle(.plain).disabled(rowDisabled)
        .accessibilityAddTraits(selected ? .isSelected : [])
      Button { Task { await toggleFavorite(favorite ?? choice) } } label: {
        Image(systemName: favorite == nil ? "star" : "star.fill").frame(width: 44, height: 44)
      }.buttonStyle(.borderless).disabled(ModelPickerRules.starDisabled(saving: savingFavorite, favoriteCount: favorites.count, isFavorite: favorite != nil))
        .accessibilityLabel("\(favorite == nil ? "Add" : "Remove") \(model.name) \(favorite == nil ? "to" : "from") favorites")
    }
    if model.available { controls }
    else {
      VStack(alignment: .leading, spacing: 4) {
        controls
        Text(model.unavailableReason ?? "Check provider credentials to use this model").font(.footnote).foregroundStyle(Palette.muted)
      }
    }
  }
  private func applyCatalog(_ catalog: ModelCatalog) {
    providers = catalog.providers
    let older = Dictionary(catalog.providers.map { ($0.sectionKey, ModelLineage.older(in: $0.models)) }, uniquingKeysWith: { _, latest in latest })
    olderByProvider = older
    if let selected = providers.first(where: { $0.matches(selection, fallbackHarness: currentHarness) }) {
      expanded.insert(selected.sectionKey)
      // A saved model that is itself older opens its provider's older models, so it is seen among its family.
      if ModelPickerRules.olderStartsExpanded(older: older[selected.sectionKey] ?? [], selectedModel: selection.model) {
        olderExpanded.insert(selected.sectionKey)
      }
    }
  }
  private func load(refresh: Bool = false) async {
    guard store.api != nil else { return }
    let cached = store.cachedModelCatalog(botId: botId, scopeAll: scopeAll, shared: shared)
    if let cached, !refresh {
      applyCatalog(cached)
    }
    let generation = catalogLoad.begin(hasCached: cached != nil, refresh: refresh)
    let path = store.modelCatalogPath(botId: botId, scopeAll: scopeAll, shared: shared, refresh: refresh)
    // A stale answer leaves the newer load's state and data untouched.
    switch await store.attempt(current: { catalogLoad.generation == generation }, { (context) -> ModelCatalog in
      try await context.api.get(path)
    }) {
    case .success(let catalog)?:
      guard catalogLoad.succeed(generation: generation) else { return }
      store.setCachedModelCatalog(catalog, botId: botId, scopeAll: scopeAll, shared: shared)
      applyCatalog(catalog)
    case .failure(let failure)?:
      _ = catalogLoad.fail(
        generation: generation,
        message: failure.localizedDescription,
        hadCached: cached != nil,
        wasRefresh: refresh
      )
    case nil: break
    }
  }
  private func toggleFavorite(_ choice: ModelChoice) async {
    guard !savingFavorite else { return }
    let next = favorites.contains(choice) ? favorites.filter { $0 != choice } : favorites + [choice]
    favoriteError = nil
    await store.saveModelFavorites(next, busy: $savingFavorite, error: $favoriteError)
  }
}

/// The assistant settings model row, like the web selector's collapsed summary:
/// the model and provider with a chevron that opens the full catalog.
struct ModelSelectionRow: View {
  var botId: String?
  var shared: Bool? = nil
  var selection: ModelChoice
  var disabled = false
  var choose: (ModelChoice) -> Void
  @Environment(AppStore.self) private var store
  @State private var providerName: String?
  @State private var modelDisplayName: String?
  var body: some View {
    NavigationLink {
      ModelCatalogPage(botId: botId, shared: shared, selection: selection, disabled: disabled, choose: choose)
    } label: {
      HStack(spacing: 10) {
        ProviderIcon(provider: selection.provider, harness: selection.harness, size: 18).foregroundStyle(Palette.muted)
        VStack(alignment: .leading, spacing: 2) {
          Text(modelDisplayName ?? (selection.model.isEmpty ? "Choose a model" : ModelNames.format(selection.model))).font(.headline)
          Text(providerName ?? (selection.provider.isEmpty ? "Connected providers" : selection.provider))
            .font(.caption).foregroundStyle(Palette.muted)
        }
      }.frame(minHeight: 44, alignment: .leading)
    }.accessibilityIdentifier("assistantModel")
      .task(id: "\(botId ?? "default"):\(store.scope ?? ""):\(selection.provider):\(selection.model):\(selection.harness ?? "")") {
        guard let api = store.api, !selection.provider.isEmpty else {
          providerName = nil; modelDisplayName = nil; return
        }
        let harnessFilter = botId == nil ? selection.harness : nil
        if let cached = store.cachedModelCatalog(botId: botId, scopeAll: false, harness: harnessFilter) {
          let provider = cached.providers.first { $0.matches(selection, fallbackHarness: selection.harness) }
          providerName = provider?.name
          modelDisplayName = provider?.models.first { $0.id == selection.model }?.name
        }
        let startedScope = store.scope
        let path = store.modelCatalogPath(botId: botId, scopeAll: false, harness: harnessFilter)
        if let catalog: ModelCatalog = try? await api.get(path) {
          guard !Task.isCancelled, store.scope == startedScope else { return }
          store.setCachedModelCatalog(catalog, botId: botId, scopeAll: false, harness: harnessFilter)
          let provider = catalog.providers.first { $0.matches(selection, fallbackHarness: selection.harness) }
          providerName = provider?.name
          modelDisplayName = provider?.models.first { $0.id == selection.model }?.name
        }
      }
  }
}

/// The full searchable catalog, pushed from the settings row. Choosing a model returns to the form.
struct ModelCatalogPage: View {
  var botId: String?
  var shared: Bool? = nil
  var selection: ModelChoice
  var disabled = false
  var choose: (ModelChoice) -> Void
  @Environment(AppStore.self) private var store
  @Environment(\.dismiss) private var dismiss
  @State private var connectHarness: String?
  @State private var catalogGeneration = 0
  var body: some View {
    Form {
      ModelCatalogSections(
        botId: botId,
        scopeAll: true,
        shared: shared,
        currentHarness: selection.harness,
        refreshToken: catalogGeneration,
        selection: selection,
        disabled: disabled,
        onConnect: { connectHarness = $0 }
      ) { choice, _ in
        choose(choice)
        dismiss()
      }
    }.accessibilityIdentifier("modelCatalogForm")
      .scrollDismissesKeyboard(.interactively)
      .householdListBackground().navigationTitle("Model").navigationBarTitleDisplayMode(.inline)
      .sheet(item: Binding(
        get: { connectHarness.map(ConnectHarnessTarget.init) },
        set: { connectHarness = $0?.id }
      )) { target in
        ProviderConnectSheet(harness: target.id) {
          connectHarness = nil
          store.clearModelCache()
          catalogGeneration += 1
        }
      }
  }
}

struct ChatModelSheet: View {
  var botId: String
  @Environment(AppStore.self) private var store
  @Environment(\.dismiss) private var dismiss
  @Environment(\.colorScheme) private var scheme
  @State private var busy = false
  @State private var settings: InferenceSettings?
  @State private var settingsError: String?
  @State private var error: String?
  @State private var confirmation: ComposerModelConfirmation?
  @State private var acceptedConfirmation: ComposerModelConfirmation?
  @State private var connectHarness: String?
  @State private var catalogGeneration = 0
  /// The model being saved, shown with a spinner until the sheet closes or the save fails.
  @State private var saving: ModelChoice?
  private var bot: Bot? { store.bootstrap?.bots.first { $0.id == botId } }
  private var blocked: Bool { !store.connected || store.sessionExpired || !store.supports(.botConfiguration) }
  private var turnActive: Bool {
    guard let activity = bot?.activity else { return false }
    return [.thinking, .working, .waiting, .blocked].contains(activity)
  }
  var body: some View {
    NavigationStack {
      Form {
        Group {
        if let bot {
          if bot.shared { Section { Text("Shared assistant: the model changes for your household.").font(.footnote).foregroundStyle(Palette.muted) } }
          if let error { Section { ErrorBanner(message: error) } }
          inferenceSection(for: bot)
          ModelCatalogSections(
            botId: bot.id,
            scopeAll: true,
            currentHarness: bot.harness,
            crossHarnessDisabled: turnActive,
            refreshToken: catalogGeneration,
            selection: ModelChoice(provider: bot.provider ?? "", model: bot.model, harness: bot.harness),
            disabled: busy || blocked,
            onConnect: { connectHarness = $0 },
            choose: { choice, provider in save(choice, accountId: provider?.connection?.accountId) },
            pending: saving
          )
        }
        }.listRowBackground(Palette.raised(scheme))
      }.accessibilityIdentifier("chatModelForm")
        .scrollDismissesKeyboard(.interactively)
        .listSectionSpacing(18).householdListBackground().navigationTitle("Choose a model").navigationBarTitleDisplayMode(.inline)
        .toolbar {
          ToolbarItem(placement: .cancellationAction) { Button("Close") { dismiss() }.disabled(busy) }
          if saving != nil {
            ToolbarItem(placement: .confirmationAction) {
              HStack(spacing: 6) { ProgressView().controlSize(.small); Text("Saving…").font(.subheadline) }
                .accessibilityElement(children: .combine).accessibilityIdentifier("chatModelSaving")
            }
          }
        }
        .task(id: "\(botId):\(store.scope ?? "")") { await loadSettings() }
        .sheet(item: $confirmation, onDismiss: performConfirmation) { item in
          AssistantConfirmationSheet(title: item.title, message: item.message,
            acceptLabel: item.acceptLabel, keepLabel: "Keep current model", destructive: false,
            accept: { acceptedConfirmation = item; confirmation = nil },
            keep: { confirmation = nil })
        }
        .sheet(item: Binding(
          get: { connectHarness.map(ConnectHarnessTarget.init) },
          set: { connectHarness = $0?.id }
        )) { target in
          ProviderConnectSheet(harness: target.id) {
            connectHarness = nil
            store.clearModelCache()
            catalogGeneration += 1
          }
        }
        .interactiveDismissDisabled(busy)
        .onChange(of: store.scope) { _, _ in dismiss() }
    }.presentationDragIndicator(.visible)
  }
  @ViewBuilder private func inferenceSection(for bot: Bot) -> some View {
    let availableReasoning = settings?.options?.reasoning ?? InferenceSettings.reasoningLevels
    let availableSpeeds = settings?.options?.speed ?? InferenceSettings.speeds
    let showReasoning = settings?.options == nil || availableReasoning.count >= 2
    let showSpeed = settings?.options == nil || availableSpeeds.count >= 2
    if settings == nil || showReasoning || showSpeed || settingsError != nil {
      Section {
        if let settings {
          if showReasoning {
            InferenceChoice(title: "Reasoning", options: availableReasoning, identifier: "inferenceReasoning",
              label: { $0 == "none" ? "Off" : $0 == "xhigh" ? "Extra high" : $0.capitalized },
              selection: Binding(get: { settings.reasoning }, set: { changeSettings(["reasoning": $0]) }))
          }
          if showSpeed {
            InferenceChoice(title: "Speed", options: availableSpeeds, identifier: "inferenceSpeed",
              label: { $0.capitalized },
              selection: Binding(get: { settings.speed }, set: { changeSettings(["speed": $0]) }))
          }
          Text(settings.options != nil
            ? "Effort for \(bot.modelName.flatMap { $0.isEmpty ? nil : $0 } ?? ModelNames.format(bot.model)). Higher levels think longer and use more of your plan."
            : "Auto uses Fast at the start of each reply, then Normal. Available levels and speeds depend on the model.")
            .font(.footnote).foregroundStyle(Palette.muted)
        } else if settingsError == nil { ProgressView("Loading reasoning and speed…") }
        if let settingsError {
          ErrorBanner(message: settingsError)
          Button("Retry reasoning and speed") { Task { await loadSettings() } }
        }
      } header: { Text("This conversation").foregroundStyle(Palette.muted) }
        .disabled(busy || blocked)
    }
  }
  private func performConfirmation() {
    guard let accepted = acceptedConfirmation else { return }
    acceptedConfirmation = nil
    guard accepted.scope == store.scope, accepted.botId == botId else { return }
    save(
      accepted.choice,
      accountId: accepted.accountId,
      confirmed: accepted.kind == "model",
      harnessConfirmed: accepted.kind == "harness" || accepted.harnessConfirmed
    )
  }
  private func loadSettings() async {
    let cached = store.cachedInferenceSettings(botId: botId)
    if let cached { settings = cached }
    settingsError = nil
    switch await store.attempt({ (context) -> InferenceSettings in
      try await context.api.get("/bots/\(APIClient.component(botId))/inference")
    }) {
    case .success(let value)?:
      store.setCachedInferenceSettings(value, botId: botId)
      settings = value
    case .failure(let failure)?:
      if cached == nil { settingsError = failure.localizedDescription }
    case nil: break
    }
  }
  private func changeSettings(_ update: [String: String]) {
    guard !busy, !blocked else { return }
    busy = true; settingsError = nil
    Task {
      let value: InferenceSettings? = await store.run(busy: $busy, error: $settingsError) {
        try await $0.api.write("/bots/\(APIClient.component(botId))/inference", update, method: "PATCH")
      }
      if let value {
        store.setCachedInferenceSettings(value, botId: botId)
        settings = value
      }
    }
  }
  private func save(_ choice: ModelChoice, accountId: String? = nil, confirmed: Bool = false, harnessConfirmed: Bool = false) {
    guard let bot, !busy, !blocked else { return }
    let switchingHarness = choice.harness != nil && bot.harness != nil && choice.harness != bot.harness
    if switchingHarness && !harnessConfirmed, let nextHarness = choice.harness {
      let label = Harness.label(nextHarness)
      confirmation = ComposerModelConfirmation(
        kind: "harness",
        harnessConfirmed: false,
        title: "Switch to \(label)?",
        acceptLabel: "Switch to \(label)",
        choice: choice,
        accountId: accountId,
        message: "Starts a fresh session on \(label). Your chat history stays.",
        scope: store.scope,
        botId: botId
      )
      return
    }
    busy = true; error = nil; saving = choice
    AccessibilityNotification.Announcement("Saving model").post()
    Task {
      defer { saving = nil }
      switch await store.attempt(busy: $busy, { (context) -> Void in
        let detail: Bot = try await context.api.get("/bots/\(APIClient.component(bot.id))")
        try context.checkCurrent()
        var input = BotInput(bot: detail)
        input.model = choice.model; input.provider = choice.provider; input.confirmModel = confirmed
        if switchingHarness {
          input.harness = choice.harness
          input.credentialId = accountId
        }
        let _: Bot = try await context.api.write("/bots/\(APIClient.component(bot.id))", input, method: "PATCH")
        try context.checkCurrent()
        await store.refreshBootstrap()
      }) {
      case .success?: dismiss()
      case .failure(let failure)?:
        if (failure as? APIError)?.code == "credential_required", let target = choice.harness ?? bot.harness {
          error = nil
          connectHarness = target
        } else if (failure as? APIError)?.confirmRequired == true {
          confirmation = ComposerModelConfirmation(
            kind: "model",
            harnessConfirmed: harnessConfirmed,
            title: "Use this model?",
            acceptLabel: "Use this model",
            choice: choice,
            accountId: accountId,
            message: failure.localizedDescription,
            scope: store.scope,
            botId: botId
          )
        } else { error = failure.localizedDescription }
      case nil: break
      }
    }
  }
}

private struct ConnectHarnessTarget: Identifiable { let id: String }

private struct ComposerModelConfirmation: Identifiable {
  let kind: String
  let harnessConfirmed: Bool
  let title: String
  let acceptLabel: String
  let choice: ModelChoice
  let accountId: String?
  let message: String
  let scope: String?
  let botId: String
  var id: ModelChoice { choice }
}

/// Settings page for viewing, updating CLIs, connecting, rotating, and removing model provider accounts.
struct ProviderAccountsView: View {
  @Environment(AppStore.self) private var store
  @Environment(\.colorScheme) private var scheme
  @State private var overview: ProviderAccountsOverview?
  @State private var loading = true
  @State private var refreshing = false
  @State private var busyId: String?
  @State private var error: String?
  @State private var notice: String?
  @State private var connectTarget: ProviderConnectTarget?
  @State private var rotatingAccount: ProviderAccount?
  @State private var rotatedKey = ""
  @State private var renamingAccount: ProviderAccount?
  @State private var renamedLabel = ""
  @State private var removingAccount: ProviderAccount?
  private var accounts: [ProviderAccount] { overview?.accounts ?? [] }
  private var methods: [ProviderMethodInfo] { overview?.methods ?? [] }
  private var personal: [ProviderAccount] { accounts.filter { $0.scope == "personal" } }
  private var household: [ProviderAccount] { accounts.filter { $0.scope == "household" } }
  var body: some View {
    Form {
      Group {
        if let error { Section { ErrorBanner(message: error, dismiss: { self.error = nil }) } }
        if let notice { Section { NoticeBanner(message: notice) { self.notice = nil } } }
        if loading && overview == nil {
          Section { ProgressView("Loading model accounts…") }
        }
        Section {
          quickConnectButton(harness: "codex")
          quickConnectButton(harness: "claude-code")
          if let extra = overview?.methods.filter({ $0.harness != "codex" && $0.harness != "claude-code" }), !extra.isEmpty {
            ForEach(extra, id: \.harness) { method in
              quickConnectButton(harness: method.harness)
            }
          }
        } header: {
          Text("Connect a provider")
        } footer: {
          Text("Connect Codex, Claude Code, and other model providers using CLI sign-ins or encrypted API keys.")
        }
        if !methods.isEmpty {
          Section("Provider CLIs") {
            ForEach(methods) { method in providerCliRow(method) }
          }
        }
        if !personal.isEmpty {
          Section("Yours") {
            ForEach(personal) { account in accountRow(account) }
          }
        }
        if !household.isEmpty {
          Section("Household") {
            ForEach(household) { account in accountRow(account) }
          }
        }
        if !loading && error == nil && accounts.isEmpty {
          Section {
            Text("No model accounts connected yet. Connect Codex or Claude above.")
              .font(.footnote).foregroundStyle(Palette.muted)
          }
        }
      }.listRowBackground(Palette.raised(scheme))
    }
    .householdListBackground()
    .navigationTitle("Model accounts")
    .navigationBarTitleDisplayMode(.inline)
    .accessibilityIdentifier("modelAccountsForm")
    .toolbar {
      ToolbarItem(placement: .topBarTrailing) {
        Button { Task { await load(refresh: true) } } label: {
          if refreshing { ProgressView().controlSize(.small) }
          else { Image(systemName: "arrow.clockwise") }
        }
        .accessibilityLabel("Refresh model accounts")
        .accessibilityIdentifier("refreshModelAccounts")
        .disabled(loading || refreshing || busyId != nil)
      }
    }
    .task(id: store.scope) { await load() }
    .refreshable { await load(refresh: true) }
    .sheet(item: $connectTarget) { target in
      ProviderConnectSheet(harness: target.harness, existingAccount: target.existingAccount) {
        connectTarget = nil
        notice = "Connected \(Harness.label(target.harness))."
        store.clearModelCache()
        Task { await load() }
      }
    }
    .alert("Rename account", isPresented: Binding(
      get: { renamingAccount != nil },
      set: { if !$0 { renamingAccount = nil; renamedLabel = "" } }
    )) {
      TextField("Account label", text: $renamedLabel)
      Button("Save name") {
        if let account = renamingAccount { Task { await renameAccount(account) } }
      }
      Button("Cancel", role: .cancel) { renamingAccount = nil; renamedLabel = "" }
    } message: {
      if let account = renamingAccount { Text("Enter a new label for \(account.label).") }
    }
    .alert("Rotate API key", isPresented: Binding(
      get: { rotatingAccount != nil },
      set: { if !$0 { rotatingAccount = nil; rotatedKey = "" } }
    )) {
      SecureField("New API key", text: $rotatedKey)
      Button("Save key") {
        if let account = rotatingAccount { Task { await rotateKey(account) } }
      }
      Button("Cancel", role: .cancel) { rotatingAccount = nil; rotatedKey = "" }
    } message: {
      if let account = rotatingAccount { Text("Enter a new API key for \(account.label).") }
    }
    .confirmationDialog(
      removingAccount.map { "Remove \($0.label)?" } ?? "Remove account?",
      isPresented: Binding(get: { removingAccount != nil }, set: { if !$0 { removingAccount = nil } }),
      titleVisibility: .visible
    ) {
      Button("Remove", role: .destructive) {
        if let account = removingAccount { Task { await remove(account) } }
      }
      Button("Keep account", role: .cancel) { removingAccount = nil }
    }
  }
  @ViewBuilder private func quickConnectButton(harness: String) -> some View {
    let info = methods.first { $0.harness == harness }
    let connected = accounts.filter { $0.harnesses.contains(harness) && $0.state == "connected" }.count
    Button { connectTarget = ProviderConnectTarget(harness: harness, existingAccount: nil) } label: {
      HStack(spacing: 12) {
        ProviderIcon(harness: harness, size: 18).foregroundStyle(.primary)
        VStack(alignment: .leading, spacing: 2) {
          Text(connected == 0 ? "Connect \(Harness.label(harness))" : "Add \(Harness.label(harness)) account")
            .foregroundStyle(.primary)
          Text(connected > 0
            ? "\(connected) connected \(connected == 1 ? "account" : "accounts")"
            : info?.hostLoginDetected == true
              ? "Signed in on host\(info?.hostLoginLabel.map { " (\($0))" } ?? "")"
              : harness == "codex"
                ? "Sign in with ChatGPT or add an OpenAI API key"
                : harness == "claude-code"
                  ? "Sign in with Claude Code or add an Anthropic API key"
                  : "Add a provider account")
            .font(.caption).foregroundStyle(Palette.muted)
        }
        Spacer()
        Image(systemName: "plus.circle").foregroundStyle(Palette.accent)
      }.frame(minHeight: 44)
    }.buttonStyle(.plain).accessibilityIdentifier("connectProvider.\(harness)")
  }
  @ViewBuilder private func providerCliRow(_ method: ProviderMethodInfo) -> some View {
    let updating = busyId == "cli:\(method.harness)" || method.update?.state == "running"
    let canUpdate = ProviderUpdateRules.canUpdate(method: method, canManageHousehold: overview?.canManageHousehold == true)
    let badge = ProviderUpdateRules.statusBadge(for: method)
    VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 8) {
        ProviderIcon(provider: method.vendor, harness: method.harness, size: 16).foregroundStyle(.primary)
        VStack(alignment: .leading, spacing: 2) {
          HStack(spacing: 6) {
            Text(method.displayName).font(.headline)
            if let version = method.cliVersion, !version.isEmpty {
              Text("v\(version)").font(.caption.monospaced()).foregroundStyle(Palette.muted)
            }
          }
          Text(ProviderUpdateRules.subtitle(for: method))
            .font(.caption).foregroundStyle(Palette.muted)
        }
        Spacer()
        if !canUpdate, let badge {
          let tint: Color = badge.tone == .connected ? Palette.accent : badge.tone == .update ? Palette.attention : Palette.muted
          Text(badge.label)
            .font(.caption2.weight(.semibold))
            .padding(.horizontal, 8).padding(.vertical, 3)
            .foregroundStyle(tint)
            .overlay(Capsule().stroke(tint, lineWidth: 1))
        }
      }
      if canUpdate {
        Button(ProviderUpdateRules.updateButtonLabel(for: method, updating: updating)) {
          Task { await updateProviderCli(method) }
        }
        .buttonStyle(.accentProminent)
        .font(.footnote)
        .disabled(updating || busyId != nil)
        .accessibilityIdentifier("updateProviderCli.\(method.harness)")
      }
    }.padding(.vertical, 4)
  }
  @ViewBuilder private func accountRow(_ account: ProviderAccount) -> some View {
    let busy = busyId == account.id
    let anyBusy = busyId != nil
    VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 8) {
        ProviderIcon(provider: account.vendor, harness: account.harnesses.first, size: 16).foregroundStyle(.primary)
        Text(account.label).font(.headline)
        Spacer()
        Text(stateLabel(account.state))
          .font(.caption2.weight(.semibold))
          .padding(.horizontal, 8).padding(.vertical, 3)
          .foregroundStyle(account.state == "connected" ? Palette.accent : Palette.danger)
          .overlay(Capsule().stroke(account.state == "connected" ? Palette.accent : Palette.danger, lineWidth: 1))
      }
      HStack(spacing: 10) {
        Text(account.harnesses.map(Harness.label).joined(separator: ", "))
        Text(sourceSummary(account))
        if let email = account.accountLabel, !email.isEmpty { Text(email) }
      }.font(.caption).foregroundStyle(Palette.muted)
      Text(account.usedBy == 1 ? "Used by 1 assistant" : "Used by \(account.usedBy) assistants")
        .font(.caption).foregroundStyle(Palette.muted)
      if let detail = account.detail, !detail.isEmpty {
        Text(detail).font(.caption).foregroundStyle(Palette.muted)
      }
      if account.canManage {
        WrapLayout(spacing: 12, lineSpacing: 8) {
          if account.source == "cli_login" && account.state != "connected",
            let harness = account.harnesses.first
          {
            Button("Sign in") {
              connectTarget = ProviderConnectTarget(harness: harness, existingAccount: account)
            }.buttonStyle(.accentProminent).disabled(anyBusy)
          }
          if account.source == "cli_login" && account.useHostHome != true && account.state == "connected" {
            Button(busy ? "Signing out…" : "Sign out") { Task { await signOut(account) } }
              .buttonStyle(.bordered).disabled(anyBusy)
          }
          Button("Rename") { renamedLabel = account.label; renamingAccount = account }
            .buttonStyle(.bordered).disabled(anyBusy)
          if account.source == "stored_key" {
            Button("Rotate key") { rotatedKey = ""; rotatingAccount = account }
              .buttonStyle(.bordered).disabled(anyBusy)
          }
          Button("Remove", role: .destructive) { removingAccount = account }
            .buttonStyle(.bordered).disabled(anyBusy)
        }.font(.footnote)
      }
    }.padding(.vertical, 4)
  }
  private func stateLabel(_ state: String) -> String {
    switch state {
    case "connected": "Connected"
    case "signed_out": "Signed out"
    case "invalid": "Needs attention"
    default: "Unavailable"
    }
  }
  private func sourceSummary(_ account: ProviderAccount) -> String {
    if account.signInFor == "shared" { return "Subscription for shared assistants" }
    if account.signInFor == "mine" { return "Subscription for your own assistants" }
    if account.source == "cli_login" { return account.useHostHome == true ? "Host CLI login" : "CLI subscription" }
    if account.source == "stored_key" { return account.keyHint.map { "API key · ••••\($0)" } ?? "Stored API key" }
    return account.envVar.map { "Host env · \($0)" } ?? "Host environment"
  }
  private func load(refresh: Bool = false) async {
    if refresh { refreshing = true; store.clearModelCache() }
    else { loading = true }
    error = nil
    let path = refresh ? "/provider-accounts?refresh=1" : "/provider-accounts"
    if let next: ProviderAccountsOverview = await store.run(error: $error, { try await $0.api.get(path) }) {
      overview = next
    }
    loading = false
    refreshing = false
  }
  private func updateProviderCli(_ method: ProviderMethodInfo) async {
    guard busyId == nil else { return }
    busyId = "cli:\(method.harness)"; error = nil; notice = nil
    defer { busyId = nil }
    let result: ProviderUpdateResult? = await store.run(error: $error) {
      try await $0.api.write("/provider-accounts/providers/\(APIClient.component(method.harness))/update", EmptyBody(), method: "POST")
    }
    if let result {
      notice = result.message.isEmpty ? "Updated \(method.displayName)." : result.message
      store.clearModelCache()
      if var current = overview {
        current.methods = current.methods.map { $0.harness == method.harness ? result.method : $0 }
        overview = current
      }
    }
  }
  private func signOut(_ account: ProviderAccount) async {
    guard busyId == nil else { return }
    busyId = account.id; error = nil; notice = nil
    defer { busyId = nil }
    let result: ProviderAccount? = await store.run(error: $error) {
      try await $0.api.write("/provider-accounts/\(APIClient.component(account.id))/sign-out", EmptyBody(), method: "POST")
    }
    if result != nil {
      notice = "Signed out of \(account.label)."
      store.clearModelCache()
      await load()
    }
  }
  private func renameAccount(_ account: ProviderAccount) async {
    guard busyId == nil else { return }
    let nextLabel = Utf16Limit.clip(renamedLabel.trimmingCharacters(in: .whitespacesAndNewlines), to: Harness.maxAccountLabel)
    guard !nextLabel.isEmpty else { return }
    busyId = account.id; error = nil; notice = nil
    defer { renamedLabel = ""; renamingAccount = nil; busyId = nil }
    struct PatchBody: Encodable { var label: String }
    let result: ProviderAccount? = await store.run(error: $error) {
      try await $0.api.write("/provider-accounts/\(APIClient.component(account.id))", PatchBody(label: nextLabel), method: "PATCH")
    }
    if result != nil {
      notice = "Renamed account to \(nextLabel)."
      store.clearModelCache()
      await load()
    }
  }
  private func rotateKey(_ account: ProviderAccount) async {
    guard busyId == nil else { return }
    let key = rotatedKey.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !key.isEmpty else { return }
    busyId = account.id; error = nil; notice = nil
    defer { rotatedKey = ""; rotatingAccount = nil; busyId = nil }
    struct PatchBody: Encodable { var apiKey: String }
    let result: ProviderAccount? = await store.run(error: $error) {
      try await $0.api.write("/provider-accounts/\(APIClient.component(account.id))", PatchBody(apiKey: key), method: "PATCH")
    }
    if result != nil {
      notice = "Updated API key for \(account.label)."
      store.clearModelCache()
      await load()
    }
  }
  private func remove(_ account: ProviderAccount) async {
    guard busyId == nil else { return }
    busyId = account.id; error = nil; notice = nil
    defer { removingAccount = nil; busyId = nil }
    struct OkBody: Decodable { var ok: Bool? }
    let result: OkBody? = await store.run(error: $error) {
      try await $0.api.write("/provider-accounts/\(APIClient.component(account.id))", EmptyBody(), method: "DELETE")
    }
    if result != nil {
      notice = "Removed \(account.label)."
      store.clearModelCache()
      await load()
    }
  }
}

private struct ProviderConnectTarget: Identifiable {
  let harness: String
  let existingAccount: ProviderAccount?
  var id: String { "\(harness):\(existingAccount?.id ?? "new")" }
}

/// Explicit lifecycle for `ProviderConnectSheet`, replacing loose `busy`/`flow`/polling flags so
/// cancellation, checking, and account-scope changes cannot race with pending flow polls.
enum ConnectFlowPhase: Equatable {
  case idle
  case submitting
  case polling(ProviderLoginFlow)
  case checking(ProviderLoginFlow)
  case cancelling(ProviderLoginFlow)
  case done

  var isBusy: Bool {
    switch self {
    case .submitting, .checking, .cancelling: return true
    case .idle, .polling, .done: return false
    }
  }

  var activeFlow: ProviderLoginFlow? {
    switch self {
    case .polling(let flow), .checking(let flow), .cancelling(let flow): return flow
    case .idle, .submitting, .done: return nil
    }
  }

  var pollingFlowId: String? {
    if case .polling(let flow) = self, flow.status == "pending" { return flow.flowId }
    return nil
  }

  static let expiredMessage = "This sign-in expired. Start again."

  func acceptsPollUpdate(for flowId: String) -> Bool {
    if case .polling(let current) = self {
      return current.flowId == flowId && current.status == "pending"
    }
    return false
  }

  /// Handles a failed status poll for `flowId`. A 404 ends the expired flow and returns to `.idle`;
  /// other errors stay in `.polling` so the next tick can recover.
  mutating func applyPollFailure(status: Int?, message: String, for flowId: String) -> String? {
    guard acceptsPollUpdate(for: flowId) else { return nil }
    if status == 404 {
      self = .idle
      return Self.expiredMessage
    }
    return message
  }
}

/// Inline connect sheet for hooking up Codex, Claude Code, or API-key providers from iOS.
struct ProviderConnectSheet: View {
  var harness: String
  var existingAccount: ProviderAccount? = nil
  var onConnected: () -> Void
  @Environment(AppStore.self) private var store
  @Environment(\.dismiss) private var dismiss
  @Environment(\.openURL) private var openURL
  @State private var overview: ProviderAccountsOverview?
  @State private var choice: String?
  private var accountChoice: ProviderAccountChoice? { choice.flatMap(ProviderAccountChoice.init) }
  private var source: String { choice == "host_cli" || accountChoice != nil ? "cli_login" : choice ?? "" }
  @State private var code = ""
  /// The sign-in whose code has been sent, so it is not sent twice.
  @State private var sentFlowId: String?
  private var effectiveScope: String {
    source == "cli_login" || overview?.canManageHousehold != true ? "personal" : scope
  }
  @State private var scope = "personal"
  @State private var label = ""
  @State private var apiKey = ""
  @State private var envVar = ""
  @State private var phase: ConnectFlowPhase = .idle
  @State private var error: String?
  /// Which copy button just copied, shown as Copied for a moment.
  @State private var copied: String?
  @State private var copies = 0
  private var busy: Bool { phase.isBusy }
  /// What the sheet is waiting on, said beside a spinner.
  private var progressLabel: String? {
    switch phase {
    case .submitting: "Connecting…"
    case .checking: "Checking sign-in…"
    case .cancelling: "Cancelling…"
    case .polling(let flow) where flow.status == "pending": "Waiting for you to finish signing in…"
    default: nil
    }
  }
  private func copy(_ text: String, as what: String) {
    UIPasteboard.general.string = text
    copied = what
    copies += 1
    AccessibilityNotification.Announcement("Copied").post()
    let copy = copies
    Task {
      try? await Task.sleep(for: .seconds(2))
      if copies == copy { copied = nil }
    }
  }
  private func copyLabel(_ title: String, _ what: String) -> some View {
    Label(copied == what ? "Copied" : title, systemImage: copied == what ? "checkmark" : "doc.on.doc")
      .contentTransition(.opacity)
  }
  private var flow: ProviderLoginFlow? { phase.activeFlow }
  private var method: ProviderMethodInfo? { overview?.methods.first { $0.harness == harness } }
  private func safeExternalURL(_ raw: String?) -> URL? {
    guard let raw, let url = URL(string: raw), let scheme = url.scheme?.lowercased() else { return nil }
    if scheme == "https" { return url }
    if scheme == "http", let host = url.host?.lowercased(), host == "localhost" || host == "127.0.0.1" { return url }
    return nil
  }
  var body: some View {
    NavigationStack {
      Form {
        if let error { Section { ErrorBanner(message: error) } }
        if let progressLabel {
          Section {
            HStack(spacing: 10) { ProgressView(); Text(progressLabel).foregroundStyle(Palette.muted) }
              .accessibilityElement(children: .combine).accessibilityIdentifier("providerConnectProgress")
          }
        }
        if let flow {
          Section("Sign in") {
            Text(flow.message)
            if let code = flow.userCode {
              LabeledContent("Code") { Text(code).font(.title3.monospaced().bold()) }
              Button { copy(code, as: "code") } label: { copyLabel("Copy code", "code") }
                .accessibilityLabel(copied == "code" ? "Copied" : "Copy code")
            }
            if let command = flow.command {
              Text(command).font(.caption.monospaced()).textSelection(.enabled)
              Button { copy(command, as: "command") } label: { copyLabel("Copy command", "command") }
                .accessibilityLabel(copied == "command" ? "Copied" : "Copy command")
            }
            if let url = safeExternalURL(flow.url) {
              Button("Open sign-in page") { openURL(url) }
            }
            if flow.kind == "paste_code" && flow.status == "pending" {
              TextField("Code from the sign-in page", text: $code)
                .textInputAutocapitalization(.never).autocorrectionDisabled()
                .disabled(sentFlowId == flow.flowId)
                .accessibilityIdentifier("providerSignInCode")
              Button(sentFlowId == flow.flowId ? "Checking the code…" : "Send code") {
                Task { await sendCode() }
              }.disabled(busy || sentFlowId == flow.flowId
                || code.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
            Button("Check again") { Task { await check(accountId: flow.accountId) } }.disabled(busy)
          }
        } else if let existing = existingAccount {
          if !busy {
            Button("Start again") { Task { await startExistingSignIn(existing) } }
          }
        } else {
          if let method {
            connectionForm(method).disabled(busy)
          } else if error == nil { ProgressView("Loading connection methods…") }
          else { Button("Retry") { Task { await loadOverview() } } }
        }
      }.navigationTitle(existingAccount.map { "Sign in to \($0.label)" } ?? "Connect \(Harness.label(harness))").navigationBarTitleDisplayMode(.inline)
        .toolbar {
          ToolbarItem(placement: .cancellationAction) {
            Button("Close") { Task { await closeAndCancel() } }.disabled(busy)
          }
        }
        .task { await loadOverview() }
        .task(id: "\(store.scope ?? "")|\(phase.pollingFlowId ?? "")") { await pollPendingFlow() }
        .animation(.default, value: copied)
        .sensoryFeedback(.selection, trigger: copies)
    }
    // A swipe would skip Close, which cancels a sign-in still waiting on the server.
    .interactiveDismissDisabled(busy || flow != nil)
  }
  private func option(_ id: String, _ title: String) -> some View {
    Button {
      guard choice != id else { return }
      choice = id
      scope = "personal"; label = ""; apiKey = ""; envVar = ""; error = nil
    } label: {
      HStack {
        Text(title)
        Spacer()
        if choice == id { Image(systemName: "checkmark") }
      }
    }.accessibilityAddTraits(choice == id ? .isSelected : []).accessibilityIdentifier("providerMethod.\(id)")
  }

  @ViewBuilder private func connectionForm(_ method: ProviderMethodInfo) -> some View {
    Section("Connection method") {
      if let accounts = overview?.signInAccounts {
        // Assistants run as their own accounts, so the sign-in is made in one of those.
        ForEach(ProviderAccountChoice.available(method, accounts)) { option($0.rawValue, $0.title) }
        if method.sources.contains("cli_login") && ProviderAccountChoice.available(method, accounts).isEmpty {
          Text("A subscription sign-in is not available for your assistants here yet. Ask whoever runs the server, or use an API key.")
            .font(.footnote).foregroundStyle(Palette.muted)
        }
      } else if method.sources.contains("cli_login") {
        if overview?.canManageHousehold == true && method.hostLoginDetected == true {
          option("host_cli", "Use existing host sign-in")
        }
        if Harness.supportsIsolatedCliLogin(harness) {
          option("cli_login", harness == "codex" ? "Sign in with ChatGPT (device code)" : "Sign in with \(Harness.label(harness)) CLI")
        }
      }
      if method.sources.contains("stored_key") { option("stored_key", "API key") }
      if overview?.canManageHousehold == true && method.sources.contains("host_env") {
        option("host_env", "Host environment variable")
      }
    }
    if choice != nil {
      Section {
        TextField("Optional label", text: $label)
        if source == "stored_key" {
          SecureField(harness == "claude-code" ? "Anthropic API key" : harness == "codex" ? "OpenAI API key" : "\(Harness.label(harness)) API key", text: $apiKey)
        } else if source == "host_env" {
          TextField(method.defaultEnvVar ?? "API_KEY", text: $envVar)
            .textInputAutocapitalization(.characters).autocorrectionDisabled()
        }
        if source != "cli_login" && overview?.canManageHousehold == true {
          Picker("Scope", selection: $scope) {
            Text("Personal").tag("personal")
            Text("Household").tag("household")
          }.pickerStyle(.segmented)
        }
        Text(accountChoice?.audience ?? (source == "cli_login"
          ? "Owned by you. Your personal assistants and household assistants can use this sign-in."
          : effectiveScope == "household" ? "Owned by the household. Available to all assistants." : "Owned by you. Available to your personal assistants."))
          .font(.footnote).accessibilityIdentifier("providerAudience")
        Button(choice == "cli_login" || accountChoice != nil ? "Start sign-in" : "Connect") { Task { await connect() } }
          .disabled(source == "stored_key" && apiKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ||
            source == "host_env" && envVar.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && (method.defaultEnvVar ?? "").isEmpty)
      }
    }
  }
  private func loadOverview() async {
    overview = await store.run(error: $error) { try await $0.api.get("/provider-accounts") }
    if let existing = existingAccount, phase == .idle {
      await startExistingSignIn(existing)
    }
  }
  private func startExistingSignIn(_ existing: ProviderAccount) async {
    guard phase == .idle else { return }
    phase = .submitting; error = nil
    let started: ProviderLoginFlow? = await store.run(error: $error) {
      try await $0.api.write("/provider-accounts/\(APIClient.component(existing.id))/sign-in", EmptyBody(), method: "POST")
    }
    guard phase == .submitting else { return }
    if let started {
      if started.status == "approved" || started.kind == "connected" {
        phase = .done
        onConnected(); dismiss()
      } else {
        phase = .polling(started)
      }
    } else {
      phase = .idle
    }
  }
  private func defaultLabel(for source: String) -> String {
    let base = Harness.label(harness)
    if source == "stored_key" { return "\(base) API key" }
    if source == "host_env" { return "\(base) (host env)" }
    if harness == "codex" { return "Codex (ChatGPT)" }
    return base
  }
  private func connect() async {
    guard phase == .idle else { return }
    phase = .submitting; error = nil
    struct Body: Encodable {
      var harness: String; var source: String; var scope: String
      var label: String?; var apiKey: String?; var envVar: String?; var useHostHome: Bool?; var forShared: Bool?
    }
    let trimmedLabel = Utf16Limit.clip(label.trimmingCharacters(in: .whitespacesAndNewlines), to: Harness.maxAccountLabel)
    let resolvedEnv = envVar.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      ? method?.defaultEnvVar
      : envVar.trimmingCharacters(in: .whitespacesAndNewlines)
    let body = Body(
      harness: harness,
      source: source,
      scope: effectiveScope,
      label: trimmedLabel.isEmpty ? defaultLabel(for: source) : trimmedLabel,
      apiKey: source == "stored_key" ? apiKey.trimmingCharacters(in: .whitespacesAndNewlines) : nil,
      envVar: source == "host_env" ? resolvedEnv : nil,
      useHostHome: source == "cli_login" && accountChoice == nil ? (choice == "host_cli") : nil,
      forShared: accountChoice.map { $0 == .shared }
    )
    let result: CreateProviderAccountResponse? = await store.run(error: $error) {
      try await $0.api.write("/provider-accounts", body, method: "POST")
    }
    apiKey = ""
    guard phase == .submitting else { return }
    if let result {
      if let nextFlow = result.flow, nextFlow.status == "pending" {
        phase = .polling(nextFlow)
      } else if result.account.state == "connected" {
        phase = .done
        onConnected(); dismiss()
      } else {
        phase = .idle
        error = result.account.detail ?? "Account was saved, but sign-in could not start. Try again."
      }
    } else {
      phase = .idle
    }
  }
  private func sendCode() async {
    guard case .polling(let active) = phase else { return }
    struct Body: Encodable { var code: String }
    let body = Body(code: code.trimmingCharacters(in: .whitespacesAndNewlines))
    error = nil
    let next: ProviderLoginFlow? = await store.run(error: $error) {
      try await $0.api.write(
        "/provider-accounts/flows/\(APIClient.component(active.flowId))/code", body, method: "POST")
    }
    guard let next, phase.acceptsPollUpdate(for: active.flowId) else { return }
    code = ""
    sentFlowId = next.flowId
    phase = .polling(next)
  }
  private func pollPendingFlow() async {
    guard let flowId = phase.pollingFlowId else { return }
    let startedScope = store.scope
    while !Task.isCancelled {
      try? await Task.sleep(for: .milliseconds(2500))
      guard !Task.isCancelled, store.scope == startedScope, let api = store.api,
        phase.acceptsPollUpdate(for: flowId)
      else { return }
      let next: ProviderLoginFlow
      do {
        next = try await api.get("/provider-accounts/flows/\(APIClient.component(flowId))")
      } catch {
        guard !Task.isCancelled, store.scope == startedScope else { return }
        let apiError = error as? APIError
        if let message = phase.applyPollFailure(
          status: apiError?.status,
          message: error.localizedDescription,
          for: flowId
        ) {
          self.error = message
        }
        guard phase.acceptsPollUpdate(for: flowId) else { return }
        continue
      }
      guard !Task.isCancelled, store.scope == startedScope, phase.acceptsPollUpdate(for: flowId) else { return }
      error = nil
      if next.status == "approved" {
        phase = .done
        onConnected(); dismiss(); return
      }
      phase = .polling(next)
      if next.status != "pending" {
        error = next.message
        return
      }
    }
  }
  private func closeAndCancel() async {
    guard !phase.isBusy else { return }
    if case .polling(let active) = phase, active.status == "pending", let api = store.api {
      phase = .cancelling(active)
      let _: ProviderLoginFlow? = try? await api.write("/provider-accounts/flows/\(APIClient.component(active.flowId))", EmptyBody(), method: "DELETE")
    }
    phase = .done
    dismiss()
  }
  private func check(accountId: String) async {
    guard case .polling(let active) = phase else { return }
    phase = .checking(active); error = nil
    let checked: ProviderAccount? = await store.run(error: $error) {
      try await $0.api.write("/provider-accounts/\(APIClient.component(accountId))/check", EmptyBody(), method: "POST")
    }
    guard case .checking = phase else { return }
    if checked?.state == "connected" {
      phase = .done
      onConnected(); dismiss()
    } else {
      phase = .polling(active)
      if let detail = checked?.detail { error = detail }
    }
  }
}

private struct EmptyBody: Encodable {}

/// One inference setting. A few options read best as a segmented control, which shows every
/// choice and takes one tap; a long list, or one too wide for the row, stays a menu.
struct InferenceChoice: View {
  var title: String
  var options: [String]
  var identifier: String
  var label: (String) -> String
  @Binding var selection: String
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize
  static let segmentLimit = 4
  static func segmented(_ count: Int) -> Bool { count > 1 && count <= segmentLimit }
  var body: some View {
    if Self.segmented(options.count) && !dynamicTypeSize.isAccessibilitySize {
      ViewThatFits(in: .horizontal) {
        VStack(alignment: .leading, spacing: 8) {
          Text(title)
          picker.pickerStyle(.segmented).labelsHidden()
        }
        picker.pickerStyle(.menu)
      }
    } else {
      picker.pickerStyle(.menu)
    }
  }
  private var picker: some View {
    Picker(title, selection: $selection) {
      ForEach(options, id: \.self) { Text(label($0)).tag($0) }
    }.accessibilityIdentifier(identifier)
  }
}

/// The catalog rules that mirror the web selector, kept apart from the views so they can be tested.
/// What the catalog shows for one search and provider filter, worked out once per render: each
/// provider's matching models, the sections left to show, and the favorites among them.
struct ModelCatalogFilter {
  typealias FavoriteRow = (choice: ModelChoice, provider: ModelProviderInfo, model: ModelInfo)
  private(set) var visibleProviders: [ModelProviderInfo] = []
  private(set) var favoriteRows: [FavoriteRow] = []
  private var matches: [String: [ModelInfo]] = [:]
  /// Each provider's models that never fold: its favorites and the selected model.
  private var pinned: [String: Set<String>] = [:]
  /// Precomputed older model IDs per provider section, when supplied by the catalog owner.
  private var olderByProvider: [String: Set<String>]?
  /// Whether a search is narrowing the catalog, which lists every match flat, with nothing folded.
  private(set) var searching = false

  init(providers: [ModelProviderInfo], query: String, filter: String, favorites: [ModelChoice], currentHarness: String?,
    selection: ModelChoice? = nil, olderByProvider: [String: Set<String>]? = nil) {
    self.olderByProvider = olderByProvider
    let terms = query.lowercased().split(whereSeparator: \.isWhitespace).map(String.init)
    searching = !terms.isEmpty
    for provider in providers {
      matches[provider.sectionKey] = Self.filtered(provider, terms: terms)
      var kept = Set(favorites.filter { provider.matches($0, fallbackHarness: $0.harness == nil ? currentHarness : nil) }.map(\.model))
      if let selection, !selection.model.isEmpty, provider.matches(selection, fallbackHarness: currentHarness) {
        kept.insert(selection.model)
      }
      pinned[provider.sectionKey] = kept
    }
    visibleProviders = providers.filter { provider in
      (filter == "all" || provider.sectionKey == filter) && (terms.isEmpty || !(matches[provider.sectionKey] ?? []).isEmpty)
    }
    favoriteRows = favorites.compactMap { choice in
      guard let provider = providers.first(where: { $0.matches(choice, fallbackHarness: choice.harness == nil ? currentHarness : nil) }),
        filter == "all" || provider.sectionKey == filter,
        let model = (matches[provider.sectionKey] ?? []).first(where: { $0.id == choice.model }) else { return nil }
      return (choice, provider, model)
    }
  }
  /// The provider's models that match every search word, all of them with no search.
  func models(_ provider: ModelProviderInfo) -> [ModelInfo] { matches[provider.sectionKey] ?? provider.models }
  /// The provider's rows with its older models folded behind "Show more", as the web picker lists them.
  func fold(_ provider: ModelProviderInfo, expanded: Bool) -> ModelFold {
    if searching {
      return ModelFold(models: models(provider), older: [], pinned: pinned[provider.sectionKey] ?? [],
        searching: true, expanded: expanded)
    }
    let older = olderByProvider?[provider.sectionKey] ?? ModelLineage.older(in: provider.models)
    return ModelFold(models: models(provider), older: older, pinned: pinned[provider.sectionKey] ?? [],
      searching: false, expanded: expanded)
  }

  static func filtered(_ provider: ModelProviderInfo, terms: [String]) -> [ModelInfo] {
    guard !terms.isEmpty else { return provider.models }
    let harnessName = provider.harness.map { "\(Harness.label($0)) \($0)" } ?? ""
    let aliases = (provider.aliases ?? []).joined(separator: " ")
    let prefix = "\(harnessName) \(provider.name) \(provider.id) \(aliases)".lowercased()
    return provider.models.filter { model in
      let haystack = prefix + " " + "\(model.name) \(model.id)".lowercased()
      return terms.allSatisfy { haystack.contains($0) }
    }
  }
}

/// One provider's rows with its older models folded. Current models come first in catalog order, then the older ones,
/// right above the toggle that reveals them. A favorite or the selected model always shows, and a search lists every
/// match flat, so folding never hides a model someone is looking for.
struct ModelFold {
  private(set) var shown: [ModelInfo] = []
  /// The older models the toggle shows or hides.
  private(set) var toggleable = 0
  private(set) var expanded = false

  init(models: [ModelInfo], older: Set<String>, pinned: Set<String>, searching: Bool, expanded: Bool) {
    guard !searching else {
      shown = models
      return
    }
    let olderModels = models.filter { older.contains($0.id) }
    toggleable = olderModels.filter { !pinned.contains($0.id) }.count
    let open = expanded && toggleable > 0
    self.expanded = open
    shown = models.filter { !older.contains($0.id) } + olderModels.filter { open || pinned.contains($0.id) }
  }
  /// The folded state's count says how many models wait behind it.
  var toggleTitle: String { expanded ? "Show less" : "Show more (\(toggleable))" }
  var shownIds: [String] { shown.map(\.id) }
}

/// A model's family and version, read from its id, so a provider's older models fold behind "Show more" with no
/// flag from the server: `claude-opus-4-1` is older than `claude-opus-4-5`, and `gpt-4.1-mini` than `gpt-5-mini`.
/// Only a model whose own family has a newer version is older, so the newest of every family always shows.
enum ModelLineage {
  struct Parsed: Equatable {
    /// The id with its version replaced by `#`, such as `claude-opus-#` or `gpt-#-codex`.
    var family: String
    var version: [Int]
  }
  static func parse(_ id: String) -> Parsed? {
    var text = id.lowercased().trimmingCharacters(in: .whitespacesAndNewlines)
    // A trailing snapshot date names a build, and a release channel a stage, so neither starts another family.
    text = text.replacing(/[-_@](\d{8}|\d{4}-\d{2}-\d{2})$/, with: "")
    text = text.replacing(/-(preview|exp|experimental|latest)(-[\d-]+)?$/, with: "")
    let characters = Array(text)
    guard let start = characters.firstIndex(where: \.isASCIIDigit) else { return nil }
    var version: [Int] = []
    var index = start
    var end = start
    while index < characters.count {
      var digitsEnd = index
      while digitsEnd < characters.count, characters[digitsEnd].isASCIIDigit { digitsEnd += 1 }
      guard digitsEnd > index, let value = Int(String(characters[index..<digitsEnd])) else { break }
      // After the first number, one that runs into letters is a size or variant, as `70b` in `llama-3.1-70b`.
      if !version.isEmpty, digitsEnd < characters.count, characters[digitsEnd].isLetter { break }
      version.append(value)
      end = digitsEnd
      // The version goes on only across one separator straight into more digits: `4-5`, `3.1`.
      guard digitsEnd + 1 < characters.count, [".", "-", "_"].contains(characters[digitsEnd]),
        characters[digitsEnd + 1].isASCIIDigit else { break }
      index = digitsEnd + 1
    }
    return Parsed(family: String(characters[..<start]) + "#" + String(characters[end...]), version: version)
  }
  /// Whether `lhs` is an earlier version than `rhs`, reading missing parts as zero, so `4` and `4.0` are equal.
  static func isEarlier(_ lhs: [Int], than rhs: [Int]) -> Bool {
    for index in 0..<max(lhs.count, rhs.count) {
      let left = index < lhs.count ? lhs[index] : 0, right = index < rhs.count ? rhs[index] : 0
      if left != right { return left < right }
    }
    return false
  }
  /// The ids of the models whose family has a newer version in the same list.
  static func older(in models: [ModelInfo]) -> Set<String> {
    let parsed = models.compactMap { model in parse(model.id).map { (id: model.id, lineage: $0) } }
    var newest: [String: [Int]] = [:]
    for item in parsed {
      if let current = newest[item.lineage.family], !isEarlier(current, than: item.lineage.version) { continue }
      newest[item.lineage.family] = item.lineage.version
    }
    return Set(parsed.filter { item in newest[item.lineage.family].map { isEarlier(item.lineage.version, than: $0) } ?? false }.map(\.id))
  }
}

private extension Character {
  var isASCIIDigit: Bool { isASCII && isNumber }
}

enum ModelPickerRules {
  static let favoriteLimit = 100
  /// A saved model that is older opens its provider's older models when the catalog loads.
  static func olderStartsExpanded(older: Set<String>, selectedModel: String) -> Bool {
    !selectedModel.isEmpty && older.contains(selectedModel)
  }
  static func olderStartsExpanded(models: [ModelInfo], selectedModel: String) -> Bool {
    olderStartsExpanded(older: ModelLineage.older(in: models), selectedModel: selectedModel)
  }
  static let noModelsForProvider = "No models reported. Check this provider's connection."
  static let noModelsReported = "No connected models were reported. Connect Codex, Claude, or another provider, then retry."
  static let savedModelKept = "Your saved model is kept. It was not included in the current model catalog."
  /// Refresh has nothing to refresh during a load error, where Retry is offered, or with an empty catalog.
  static func refreshVisible(error: String?, providerCount: Int) -> Bool { error == nil && providerCount > 0 }
  /// Starring is its own save, so only a pending save or a full list blocks it, not a blocked model change.
  static func starDisabled(saving: Bool, favoriteCount: Int, isFavorite: Bool) -> Bool {
    saving || favoriteCount >= favoriteLimit && !isFavorite
  }
  /// Filter pills appear when at least two providers are available and the search bar is empty.
  static func showFilterPills(providerCount: Int, query: String) -> Bool {
    providerCount >= 2 && query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }
  /// Resets the active provider pill to `"all"` if that provider is no longer present.
  static func effectiveFilter(active: String, providers: [ModelProviderInfo]) -> String {
    active == "all" || providers.contains(where: { $0.sectionKey == active }) ? active : "all"
  }
}

/// Provider CLI update presentation rules, mirroring `src/components/ProviderAccountsPanel.tsx`.
enum ProviderUpdateRules {
  enum BadgeTone: Equatable { case connected, update, unavailable }
  struct Badge: Equatable { var label: String; var tone: BadgeTone }

  static func canUpdate(method: ProviderMethodInfo, canManageHousehold: Bool) -> Bool {
    canManageHousehold && method.cliAvailable && method.update?.updateAvailable == true && method.update?.canUpdate == true
  }
  static func subtitle(for method: ProviderMethodInfo) -> String {
    if !method.cliAvailable { return method.cliReason ?? "CLI not installed on this host." }
    if method.update?.updateAvailable == true, let latest = method.update?.latestVersion, !latest.isEmpty {
      return "Update available: v\(latest)"
    }
    if let latest = method.update?.latestVersion, !latest.isEmpty { return "Up to date" }
    return "Installed"
  }
  static func statusBadge(for method: ProviderMethodInfo) -> Badge? {
    if !method.cliAvailable { return Badge(label: "Unavailable", tone: .unavailable) }
    if method.update?.updateAvailable == true, let latest = method.update?.latestVersion, !latest.isEmpty {
      return Badge(label: "v\(latest) available", tone: .update)
    }
    if method.update?.updateAvailable != true {
      let label = (method.update?.latestVersion?.isEmpty == false) ? "Up to date" : "Ready"
      return Badge(label: label, tone: .connected)
    }
    return nil
  }
  static func updateButtonLabel(for method: ProviderMethodInfo, updating: Bool) -> String {
    if updating { return "Updating…" }
    if let latest = method.update?.latestVersion, !latest.isEmpty { return "Update to v\(latest)" }
    return "Update"
  }
}

extension AppStore {
  func modelCatalogKey(botId: String?, scopeAll: Bool, harness: String? = nil, shared: Bool? = nil) -> String {
    [scope ?? "", botId ?? "", scopeAll ? "all" : "", harness ?? "", shared.map { $0 ? "1" : "0" } ?? ""].joined(separator: "|")
  }
  func modelCatalogPath(botId: String?, scopeAll: Bool, harness: String? = nil, shared: Bool? = nil, refresh: Bool = false) -> String {
    var params: [String] = []
    if let botId { params.append("botId=\(APIClient.component(botId))") }
    if scopeAll { params.append("scope=all") }
    if let harness { params.append("harness=\(APIClient.component(harness))") }
    if let shared { params.append("shared=\(shared ? "1" : "0")") }
    if refresh { params.append("refresh=1") }
    return "/models" + (params.isEmpty ? "" : "?" + params.joined(separator: "&"))
  }
  func cachedModelCatalog(botId: String?, scopeAll: Bool, harness: String? = nil, shared: Bool? = nil) -> ModelCatalog? {
    modelCatalogCache[modelCatalogKey(botId: botId, scopeAll: scopeAll, harness: harness, shared: shared)]
  }
  func setCachedModelCatalog(_ catalog: ModelCatalog, botId: String?, scopeAll: Bool, harness: String? = nil, shared: Bool? = nil) {
    storeModelCatalog(catalog, key: modelCatalogKey(botId: botId, scopeAll: scopeAll, harness: harness, shared: shared))
  }
  /// Keeps a catalog, stamps it warm, and drops the oldest past the cache's cap.
  private func storeModelCatalog(_ catalog: ModelCatalog, key: String) {
    modelCatalogCache[key] = catalog
    for evicted in WarmCaches.catalogs(self).touch(key) { modelCatalogCache.removeValue(forKey: evicted) }
  }
  private func storeInferenceSettings(_ settings: InferenceSettings, key: String) {
    inferenceSettingsCache[key] = settings
    for evicted in WarmCaches.inference(self).touch(key) { inferenceSettingsCache.removeValue(forKey: evicted) }
  }
  /// Warms the catalog before the picker opens. A copy fetched within the last few minutes is used
  /// as it is: opening chats in a row asks the server once, not once per chat.
  func prefetchModelCatalog(botId: String?, scopeAll: Bool, harness: String? = nil, shared: Bool? = nil) async {
    guard let api, let expectedScope = scope else { return }
    let key = modelCatalogKey(botId: botId, scopeAll: scopeAll, harness: harness, shared: shared)
    if modelCatalogCache[key] != nil, WarmCaches.catalogs(self).isWarm(key) { return }
    if let existing = modelCatalogInflight[key] {
      _ = try? await existing.value
      return
    }
    let path = modelCatalogPath(botId: botId, scopeAll: scopeAll, harness: harness, shared: shared)
    let task = Task<ModelCatalog, Error> { try await api.get(path) }
    modelCatalogInflight[key] = task
    defer { modelCatalogInflight.removeValue(forKey: key) }
    if let catalog = try? await task.value, self.scope == expectedScope {
      storeModelCatalog(catalog, key: key)
    }
  }
  func cachedInferenceSettings(botId: String) -> InferenceSettings? {
    inferenceSettingsCache["\(scope ?? "")|\(botId)"]
  }
  func setCachedInferenceSettings(_ settings: InferenceSettings, botId: String) {
    storeInferenceSettings(settings, key: "\(scope ?? "")|\(botId)")
  }
  func prefetchInferenceSettings(botId: String) async {
    guard let api, let expectedScope = scope else { return }
    let key = "\(expectedScope)|\(botId)"
    if inferenceSettingsCache[key] != nil, WarmCaches.inference(self).isWarm(key) { return }
    if let existing = inferenceSettingsInflight[key] {
      _ = try? await existing.value
      return
    }
    let path = "/bots/\(APIClient.component(botId))/inference"
    let task = Task<InferenceSettings, Error> { try await api.get(path) }
    inferenceSettingsInflight[key] = task
    defer { inferenceSettingsInflight.removeValue(forKey: key) }
    if let value = try? await task.value, self.scope == expectedScope {
      storeInferenceSettings(value, key: key)
    }
  }
  func clearModelCache() {
    for task in modelCatalogInflight.values { task.cancel() }
    modelCatalogInflight.removeAll()
    modelCatalogCache.removeAll()
    for task in inferenceSettingsInflight.values { task.cancel() }
    inferenceSettingsInflight.removeAll()
    inferenceSettingsCache.removeAll()
    WarmCaches.forget(self)
  }
}

/// When each cached entry was fetched, so a prefetch can skip a fresh one, and which to drop first
/// once the cache is full. Pure, so its rules are tested without a store.
struct WarmCacheLedger: Equatable {
  /// How long a fetched entry counts as fresh enough to skip a prefetch.
  static let ttl: TimeInterval = 5 * 60
  /// How many entries the cache keeps; the least recently stored go first.
  static let capacity = 20
  var ttl = Self.ttl
  var capacity = Self.capacity
  private(set) var stamps: [String: Date] = [:]

  init(ttl: TimeInterval = Self.ttl, capacity: Int = Self.capacity) {
    self.ttl = ttl
    self.capacity = capacity
  }

  func isWarm(_ key: String, now: Date = Date()) -> Bool {
    guard let stamp = stamps[key] else { return false }
    return now.timeIntervalSince(stamp) < ttl
  }
  /// Stamps `key` as fetched now and answers the keys to evict so at most `capacity` remain.
  mutating func touch(_ key: String, now: Date = Date()) -> [String] {
    stamps[key] = now
    guard stamps.count > capacity else { return [] }
    let evicted = stamps.sorted { $0.value < $1.value || $0.value == $1.value && $0.key < $1.key }
      .prefix(stamps.count - capacity).map(\.key)
    for key in evicted { stamps.removeValue(forKey: key) }
    return evicted
  }
  mutating func removeAll() { stamps.removeAll() }
}

/// Each store's ledgers. They live beside the store rather than in it, so the store's own state,
/// which sign-out resets field by field, stays as it was; `clearModelCache` forgets them.
@MainActor enum WarmCaches {
  final class Ledgers {
    var catalogs = WarmCacheLedger()
    var inference = WarmCacheLedger()
  }
  /// Weak keys by identity: a store that goes away takes its ledgers with it.
  private static let table = NSMapTable<AppStore, Ledgers>(keyOptions: [.weakMemory, .objectPointerPersonality], valueOptions: .strongMemory)
  static func ledgers(_ store: AppStore) -> Ledgers {
    if let existing = table.object(forKey: store) { return existing }
    let made = Ledgers()
    table.setObject(made, forKey: store)
    return made
  }
  static func catalogs(_ store: AppStore) -> LedgerHandle { LedgerHandle(ledgers: ledgers(store), path: \.catalogs) }
  static func inference(_ store: AppStore) -> LedgerHandle { LedgerHandle(ledgers: ledgers(store), path: \.inference) }
  static func forget(_ store: AppStore) { table.removeObject(forKey: store) }

  struct LedgerHandle {
    let ledgers: Ledgers
    let path: ReferenceWritableKeyPath<Ledgers, WarmCacheLedger>
    func isWarm(_ key: String) -> Bool { ledgers[keyPath: path].isWarm(key) }
    func touch(_ key: String) -> [String] { ledgers[keyPath: path].touch(key) }
  }
}
