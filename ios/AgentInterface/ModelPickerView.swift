import SwiftUI

/// Shared searchable catalog for assistant settings and the Advanced composer.
struct ModelCatalogSections: View {
  var botId: String?
  var scopeAll = false
  var shared: Bool? = nil
  var currentHarness: String? = nil
  var selection: ModelChoice
  var disabled = false
  var onConnect: ((String) -> Void)? = nil
  var choose: (ModelChoice, ModelProviderInfo?) -> Void
  @Environment(AppStore.self) private var store
  @State private var providers: [ModelProviderInfo] = []
  @State private var expanded: Set<String> = []
  @State private var search = ""
  @State private var loading = true
  @State private var savingFavorite = false
  @State private var error: String?
  @State private var favoriteError: String?
  private var favorites: [ModelChoice] { store.bootstrap?.preferences.modelFavorites ?? [] }
  private var query: String { search.trimmingCharacters(in: .whitespacesAndNewlines) }
  private var searchTerms: [String] { query.lowercased().split(whereSeparator: \.isWhitespace).map(String.init) }
  var body: some View {
    Section {
      HStack {
        Image(systemName: "magnifyingglass").foregroundStyle(Palette.muted).accessibilityHidden(true)
        TextField("Search models", text: $search, prompt: Text("Search models").foregroundColor(Palette.muted)).autocorrectionDisabled()
          .textInputAutocapitalization(.never).accessibilityIdentifier("modelSearch")
        if ModelPickerRules.refreshVisible(error: error, providerCount: providers.count) {
          Button { Task { await load(refresh: true) } } label: {
            Image(systemName: "arrow.clockwise").frame(width: 44, height: 44).contentShape(Rectangle())
          }.buttonStyle(.borderless).accessibilityLabel("Refresh models").disabled(loading)
        }
      }.frame(minHeight: 44)
      if loading { ProgressView("Loading models…") }
      if let error {
        ErrorBanner(message: error)
        Button("Retry loading models") { Task { await load(refresh: true) } }
      }
      if let favoriteError { ErrorBanner(message: favoriteError) }
    }
    .task(id: "\(botId ?? "default"):\(scopeAll):\(shared.map(String.init) ?? ""):\(store.scope ?? "")") { await load() }
    if !favoriteRows.isEmpty {
      Section {
        ForEach(favoriteRows, id: \.choice) { item in
          row(item.provider, item.model, showProvider: true)
        }
      } header: { Text("Favorites").foregroundStyle(Palette.muted) }
    }
    ForEach(providers.filter { query.isEmpty || !filtered($0).isEmpty }, id: \.sectionKey) { provider in
      let state = provider.connection?.state ?? (provider.authenticated == true ? "connected" : "signed_out")
      let connectable = (state == "needs_account" || state == "signed_out") && provider.harness != nil && onConnect != nil
      Section {
        DisclosureGroup(isExpanded: Binding(
          get: { !query.isEmpty || expanded.contains(provider.sectionKey) },
          set: { if $0 { expanded.insert(provider.sectionKey) } else { expanded.remove(provider.sectionKey) } }
        )) {
          if connectable, let harness = provider.harness {
            VStack(alignment: .leading, spacing: 8) {
              Text(provider.connection?.reason ?? provider.warning ?? "Connect \(Harness.label(harness)) to use these models.")
                .font(.footnote).foregroundStyle(Palette.muted)
              Button("Connect \(Harness.label(harness))") { onConnect?(harness) }
                .buttonStyle(.borderedProminent)
            }.padding(.vertical, 4)
          } else if let warning = provider.warning {
            Text(warning).font(.footnote).foregroundStyle(Palette.muted)
          }
          if provider.models.isEmpty && !connectable {
            Text(ModelPickerRules.noModelsForProvider).font(.footnote).foregroundStyle(Palette.muted)
          }
          ForEach(filtered(provider)) { model in row(provider, model) }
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
            if state != "connected" {
              Text(state == "needs_account" ? "Not connected" : state == "signed_out" ? "Signed out" : "Unavailable")
                .font(.caption2).foregroundStyle(Palette.muted)
            }
            Text("\(filtered(provider).count)").font(.footnote).foregroundStyle(Palette.muted)
          }
        }
      }
    }
    if !loading && error == nil && (providers.isEmpty || !query.isEmpty && providers.allSatisfy({ filtered($0).isEmpty })) {
      Section {
        Text(query.isEmpty ? ModelPickerRules.noModelsReported : "No models match your search.").foregroundStyle(Palette.muted)
        if providers.isEmpty { Button("Retry loading models") { Task { await load(refresh: true) } } }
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
  private var selectedProvider: ModelProviderInfo? {
    providers.first { $0.matches(selection, fallbackHarness: currentHarness) }
  }
  private var selectedDisplayName: String {
    if let name = selectedProvider?.models.first(where: { $0.id == selection.model })?.name { return name }
    return selection.model.isEmpty ? "None" : selection.model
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
  private func filtered(_ provider: ModelProviderInfo) -> [ModelInfo] {
    guard !searchTerms.isEmpty else { return provider.models }
    let harnessName = provider.harness.map { "\(Harness.label($0)) \($0)" } ?? ""
    let aliases = (provider.aliases ?? []).joined(separator: " ")
    return provider.models.filter { model in
      let haystack = "\(harnessName) \(provider.name) \(provider.id) \(aliases) \(model.name) \(model.id)".lowercased()
      return searchTerms.allSatisfy { haystack.contains($0) }
    }
  }
  private var favoriteRows: [(choice: ModelChoice, provider: ModelProviderInfo, model: ModelInfo)] {
    favorites.compactMap { choice in
      guard let provider = providers.first(where: { $0.matches(choice, fallbackHarness: choice.harness == nil ? currentHarness : nil) }),
        let model = filtered(provider).first(where: { $0.id == choice.model }) else { return nil }
      return (choice, provider, model)
    }
  }
  @ViewBuilder private func row(_ provider: ModelProviderInfo, _ model: ModelInfo, showProvider: Bool = false) -> some View {
    let choice = ModelChoice(provider: provider.id, model: model.id, harness: provider.harness)
    let selected = selection.model == model.id && provider.matches(selection, fallbackHarness: currentHarness)
    let favorite = favorites.first { $0.model == model.id && provider.matches($0) }
    let crossHarness = currentHarness != nil && provider.harness != nil && provider.harness != currentHarness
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
          if selected { Image(systemName: "checkmark").foregroundStyle(Palette.accent) }
        }.frame(minHeight: 44).contentShape(Rectangle())
      }.buttonStyle(.plain).disabled(disabled || !model.available)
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
  private func load(refresh: Bool = false) async {
    guard store.api != nil else { return }
    loading = true; error = nil
    var params: [String] = []
    if let botId { params.append("botId=\(APIClient.component(botId))") }
    if scopeAll { params.append("scope=all") }
    if let shared { params.append("shared=\(shared ? "1" : "0")") }
    if refresh { params.append("refresh=1") }
    let queryString = params.isEmpty ? "" : "?" + params.joined(separator: "&")
    // A stale answer leaves `loading` on for the load that replaced it.
    switch await store.attempt({ (context) -> ModelCatalog in
      try await context.api.get("/models" + queryString)
    }) {
    case .success(let catalog)?:
      providers = catalog.providers
      if let selected = providers.first(where: { $0.matches(selection, fallbackHarness: currentHarness) }) {
        expanded.insert(selected.sectionKey)
      }
      loading = false
    case .failure(let failure)?: error = failure.localizedDescription; loading = false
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
          Text(modelDisplayName ?? (selection.model.isEmpty ? "Choose a model" : selection.model)).font(.headline)
          Text(providerName ?? (selection.provider.isEmpty ? "Connected providers" : selection.provider))
            .font(.caption).foregroundStyle(Palette.muted)
        }
      }.frame(minHeight: 44, alignment: .leading)
    }.accessibilityIdentifier("assistantModel")
      .task(id: "\(botId ?? "default"):\(store.scope ?? ""):\(selection.provider):\(selection.model):\(selection.harness ?? "")") {
        guard let api = store.api, !selection.provider.isEmpty else {
          providerName = nil; modelDisplayName = nil; return
        }
        var params: [String] = []
        if let botId { params.append("botId=\(APIClient.component(botId))") }
        else if let harness = selection.harness { params.append("harness=\(APIClient.component(harness))") }
        let path = "/models" + (params.isEmpty ? "" : "?" + params.joined(separator: "&"))
        let catalog: ModelCatalog? = try? await api.get(path)
        let provider = catalog?.providers.first { $0.matches(selection, fallbackHarness: selection.harness) }
        providerName = provider?.name
        modelDisplayName = provider?.models.first { $0.id == selection.model }?.name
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
        selection: selection,
        disabled: disabled,
        onConnect: { connectHarness = $0 }
      ) { choice, _ in
        choose(choice)
        dismiss()
      }.id(catalogGeneration)
    }.accessibilityIdentifier("modelCatalogForm")
      .householdListBackground().navigationTitle("Model").navigationBarTitleDisplayMode(.inline)
      .sheet(item: Binding(
        get: { connectHarness.map(ConnectHarnessTarget.init) },
        set: { connectHarness = $0?.id }
      )) { target in
        ProviderConnectSheet(harness: target.id) {
          connectHarness = nil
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
  private var bot: Bot? { store.bootstrap?.bots.first { $0.id == botId } }
  private var blocked: Bool { !store.connected || store.sessionExpired || !store.supports(.botConfiguration) }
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
            selection: ModelChoice(provider: bot.provider ?? "", model: bot.model, harness: bot.harness),
            disabled: busy || blocked,
            onConnect: { connectHarness = $0 },
            choose: { choice, provider in save(choice, accountId: provider?.connection?.accountId) }
          ).id(catalogGeneration)
        }
        }.listRowBackground(Palette.raised(scheme))
      }.accessibilityIdentifier("chatModelForm")
        .listSectionSpacing(18).householdListBackground().navigationTitle("Choose a model").navigationBarTitleDisplayMode(.inline)
        .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Close") { dismiss() }.disabled(busy) } }
        .task(id: store.scope) { await loadSettings() }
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
            catalogGeneration += 1
          }
        }
        .interactiveDismissDisabled(busy)
        .onChange(of: store.scope) { _, _ in dismiss() }
    }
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
            ? "Effort for \(bot.modelName ?? bot.model). Higher levels think longer and use more of your plan."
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
    settingsError = nil
    let value: InferenceSettings? = await store.run(error: $settingsError) { try await $0.api.get("/bots/\(APIClient.component(botId))/inference") }
    if let value { settings = value }
  }
  private func changeSettings(_ update: [String: String]) {
    guard !busy, !blocked else { return }
    busy = true; settingsError = nil
    Task {
      let value: InferenceSettings? = await store.run(busy: $busy, error: $settingsError) {
        try await $0.api.write("/bots/\(APIClient.component(botId))/inference", update, method: "PATCH")
      }
      if let value { settings = value }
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
    busy = true; error = nil
    Task {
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

/// Settings page for viewing, checking, connecting, rotating, and removing model provider accounts.
struct ProviderAccountsView: View {
  @Environment(AppStore.self) private var store
  @Environment(\.colorScheme) private var scheme
  @State private var overview: ProviderAccountsOverview?
  @State private var loading = true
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
    .task(id: store.scope) { await load() }
    .refreshable { await load() }
    .sheet(item: $connectTarget) { target in
      ProviderConnectSheet(harness: target.harness, existingAccount: target.existingAccount) {
        connectTarget = nil
        notice = "Connected \(Harness.label(target.harness))."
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
    let connected = accounts.filter { $0.harnesses.contains(harness) && $0.state == "connected" }.count
    Button { connectTarget = ProviderConnectTarget(harness: harness, existingAccount: nil) } label: {
      HStack(spacing: 12) {
        ProviderIcon(harness: harness, size: 18).foregroundStyle(.primary)
        VStack(alignment: .leading, spacing: 2) {
          Text(connected == 0 ? "Connect \(Harness.label(harness))" : "Add \(Harness.label(harness)) account")
            .foregroundStyle(.primary)
          Text(connected > 0
            ? "\(connected) connected \(connected == 1 ? "account" : "accounts")"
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
    }.buttonStyle(.plain)
  }
  @ViewBuilder private func accountRow(_ account: ProviderAccount) -> some View {
    let busy = busyId == account.id
    VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 8) {
        ProviderIcon(provider: account.vendor, harness: account.harnesses.first, size: 16).foregroundStyle(.primary)
        Text(account.label).font(.headline)
        Spacer()
        Text(stateLabel(account.state))
          .font(.caption2.weight(.semibold))
          .padding(.horizontal, 8).padding(.vertical, 3)
          .foregroundStyle(account.state == "connected" ? Palette.accent : Palette.muted)
          .overlay(Capsule().stroke(account.state == "connected" ? Palette.accent : Palette.line, lineWidth: 1))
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
      HStack(spacing: 12) {
        Button(busy ? "Working…" : "Check") { Task { await check(account) } }
          .buttonStyle(.bordered).disabled(busy)
        if account.canManage && account.source == "cli_login" && account.state != "connected",
          let harness = account.harnesses.first
        {
          Button("Sign in") {
            connectTarget = ProviderConnectTarget(harness: harness, existingAccount: account)
          }.buttonStyle(.borderedProminent).disabled(busy)
        }
        if account.canManage && account.source == "cli_login" && account.useHostHome != true && account.state == "connected" {
          Button("Sign out") { Task { await signOut(account) } }
            .buttonStyle(.bordered).disabled(busy)
        }
        if account.canManage {
          Button("Rename") { renamedLabel = account.label; renamingAccount = account }
            .buttonStyle(.bordered).disabled(busy)
        }
        if account.canManage && account.source == "stored_key" {
          Button("Rotate key") { rotatedKey = ""; rotatingAccount = account }
            .buttonStyle(.bordered).disabled(busy)
        }
        if account.canManage {
          Button("Remove", role: .destructive) { removingAccount = account }
            .buttonStyle(.bordered).disabled(busy)
        }
      }.font(.footnote)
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
    if account.source == "cli_login" { return account.useHostHome == true ? "Host CLI login" : "CLI subscription" }
    if account.source == "stored_key" { return account.keyHint.map { "API key · ••••\($0)" } ?? "Stored API key" }
    return account.envVar.map { "Host env · \($0)" } ?? "Host environment"
  }
  private func load() async {
    loading = true; error = nil
    overview = await store.run(error: $error) { try await $0.api.get("/provider-accounts") }
    loading = false
  }
  private func check(_ account: ProviderAccount) async {
    busyId = account.id; error = nil; notice = nil
    let _: ProviderAccount? = await store.run(error: $error) {
      try await $0.api.write("/provider-accounts/\(APIClient.component(account.id))/check", EmptyBody(), method: "POST")
    }
    busyId = nil
    await load()
  }
  private func signOut(_ account: ProviderAccount) async {
    busyId = account.id; error = nil; notice = nil
    let result: ProviderAccount? = await store.run(error: $error) {
      try await $0.api.write("/provider-accounts/\(APIClient.component(account.id))/sign-out", EmptyBody(), method: "POST")
    }
    busyId = nil
    if result != nil { notice = "Signed out of \(account.label)."; await load() }
  }
  private func renameAccount(_ account: ProviderAccount) async {
    let nextLabel = renamedLabel.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !nextLabel.isEmpty else { return }
    busyId = account.id; error = nil; notice = nil
    struct PatchBody: Encodable { var label: String }
    let result: ProviderAccount? = await store.run(error: $error) {
      try await $0.api.write("/provider-accounts/\(APIClient.component(account.id))", PatchBody(label: nextLabel), method: "PATCH")
    }
    renamedLabel = ""; renamingAccount = nil; busyId = nil
    if result != nil { notice = "Renamed account to \(nextLabel)."; await load() }
  }
  private func rotateKey(_ account: ProviderAccount) async {
    let key = rotatedKey.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !key.isEmpty else { return }
    busyId = account.id; error = nil; notice = nil
    struct PatchBody: Encodable { var apiKey: String }
    let result: ProviderAccount? = await store.run(error: $error) {
      try await $0.api.write("/provider-accounts/\(APIClient.component(account.id))", PatchBody(apiKey: key), method: "PATCH")
    }
    rotatedKey = ""; rotatingAccount = nil; busyId = nil
    if result != nil { notice = "Updated API key for \(account.label)."; await load() }
  }
  private func remove(_ account: ProviderAccount) async {
    busyId = account.id; error = nil; notice = nil
    struct OkBody: Decodable { var ok: Bool? }
    let result: OkBody? = await store.run(error: $error) {
      try await $0.api.write("/provider-accounts/\(APIClient.component(account.id))", EmptyBody(), method: "DELETE")
    }
    removingAccount = nil; busyId = nil
    if result != nil { notice = "Removed \(account.label)."; await load() }
  }
}

private struct ProviderConnectTarget: Identifiable {
  let harness: String
  let existingAccount: ProviderAccount?
  var id: String { "\(harness):\(existingAccount?.id ?? "new")" }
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
  @State private var source = "cli_login"
  @State private var useHostHome = false
  @State private var scope = "personal"
  @State private var label = ""
  @State private var apiKey = ""
  @State private var envVar = ""
  @State private var busy = false
  @State private var error: String?
  @State private var flow: ProviderLoginFlow?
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
        if let flow {
          Section("Sign in") {
            Text(flow.message)
            if let code = flow.userCode {
              LabeledContent("Code") { Text(code).font(.title3.monospaced().bold()) }
              Button("Copy code") { UIPasteboard.general.string = code }
            }
            if let command = flow.command {
              Text(command).font(.caption.monospaced()).textSelection(.enabled)
              Button("Copy command") { UIPasteboard.general.string = command }
            }
            if let url = safeExternalURL(flow.url) {
              Button("Open sign-in page") { openURL(url) }
            }
            Button("Check again") { Task { await check(accountId: flow.accountId) } }.disabled(busy)
          }
        } else {
          Section("Connection method") {
            if overview?.canManageHousehold == true && method?.hostLoginDetected == true {
              Button("Use existing host sign-in") {
                source = "cli_login"; useHostHome = true
                Task { await connect() }
              }.disabled(busy)
            }
            if method?.sources.contains("cli_login") ?? (harness == "codex" || harness == "claude-code") {
              Button(harness == "codex"
                ? "Sign in with ChatGPT (device code)"
                : harness == "claude-code"
                  ? "Sign in with Claude CLI"
                  : "Sign in with \(Harness.label(harness)) CLI") {
                source = "cli_login"; useHostHome = false
                Task { await connect() }
              }.disabled(busy)
            }
          }
          Section("API key") {
            TextField("Optional label", text: $label)
            SecureField(
              harness == "claude-code"
                ? "Anthropic API key"
                : harness == "codex"
                  ? "OpenAI API key"
                  : "\(Harness.label(harness)) API key",
              text: $apiKey
            )
            if overview?.canManageHousehold == true {
              Picker("Scope", selection: $scope) {
                Text("Personal").tag("personal")
                Text("Household").tag("household")
              }
            }
            Button("Connect with API key") {
              source = "stored_key"
              Task { await connect() }
            }.disabled(busy || apiKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
          }
          if overview?.canManageHousehold == true && (method?.sources.contains("host_env") ?? true) {
            Section("Host environment variable") {
              TextField(method?.defaultEnvVar ?? "API_KEY", text: $envVar)
                .textInputAutocapitalization(.characters).autocorrectionDisabled()
              Button("Connect host env") {
                source = "host_env"
                Task { await connect() }
              }.disabled(busy || (envVar.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && (method?.defaultEnvVar ?? "").isEmpty))
            }
          }
        }
      }.navigationTitle(existingAccount.map { "Sign in to \($0.label)" } ?? "Connect \(Harness.label(harness))").navigationBarTitleDisplayMode(.inline)
        .toolbar {
          ToolbarItem(placement: .cancellationAction) {
            Button("Close") { Task { await closeAndCancel() } }.disabled(busy)
          }
        }
        .task { await loadOverview() }
        .task(id: flow?.flowId) { await pollPendingFlow() }
    }
  }
  private func loadOverview() async {
    overview = await store.run(error: $error) { try await $0.api.get("/provider-accounts") }
    if let existing = existingAccount, flow == nil {
      busy = true; error = nil
      let started: ProviderLoginFlow? = await store.run(busy: $busy, error: $error) {
        try await $0.api.write("/provider-accounts/\(APIClient.component(existing.id))/sign-in", EmptyBody(), method: "POST")
      }
      if let started {
        if started.status == "approved" || started.kind == "connected" {
          onConnected(); dismiss()
        } else {
          flow = started
        }
      }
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
    busy = true; error = nil
    struct Body: Encodable {
      var harness: String; var source: String; var scope: String
      var label: String?; var apiKey: String?; var envVar: String?; var useHostHome: Bool?
    }
    let effectiveScope = source == "cli_login"
      ? "personal"
      : (overview?.canManageHousehold == true ? scope : "personal")
    let trimmedLabel = label.trimmingCharacters(in: .whitespacesAndNewlines)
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
      useHostHome: source == "cli_login" ? useHostHome : nil
    )
    let result: CreateProviderAccountResponse? = await store.run(busy: $busy, error: $error) {
      try await $0.api.write("/provider-accounts", body, method: "POST")
    }
    apiKey = ""
    if let result {
      if let nextFlow = result.flow, nextFlow.status == "pending" {
        flow = nextFlow
      } else if result.account.state == "connected" {
        onConnected(); dismiss()
      } else {
        error = result.account.detail ?? "Account was saved, but sign-in could not start. Try again."
      }
    }
  }
  private func pollPendingFlow() async {
    guard let flowId = flow?.flowId, flow?.status == "pending" else { return }
    while !Task.isCancelled {
      try? await Task.sleep(for: .milliseconds(2500))
      if Task.isCancelled { return }
      guard let api = store.api, flow?.flowId == flowId, flow?.status == "pending" else { return }
      guard let next: ProviderLoginFlow = try? await api.get("/provider-accounts/flows/\(APIClient.component(flowId))") else { continue }
      flow = next
      if next.status == "approved" {
        onConnected(); dismiss(); return
      }
      if next.status != "pending" {
        error = next.message
        return
      }
    }
  }
  private func closeAndCancel() async {
    if let flowId = flow?.flowId, flow?.status == "pending", let api = store.api {
      let _: ProviderLoginFlow? = try? await api.write("/provider-accounts/flows/\(APIClient.component(flowId))", EmptyBody(), method: "DELETE")
    }
    dismiss()
  }
  private func check(accountId: String) async {
    busy = true; error = nil
    let checked: ProviderAccount? = await store.run(busy: $busy, error: $error) {
      try await $0.api.write("/provider-accounts/\(APIClient.component(accountId))/check", EmptyBody(), method: "POST")
    }
    if checked?.state == "connected" { onConnected(); dismiss() }
    else if let detail = checked?.detail { error = detail }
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
enum ModelPickerRules {
  static let favoriteLimit = 100
  static let noModelsForProvider = "No models reported. Check this provider's connection."
  static let noModelsReported = "No connected models were reported. Connect Codex, Claude, or another provider, then retry."
  static let savedModelKept = "Your saved model is kept. It was not included in the current model catalog."
  /// Refresh has nothing to refresh during a load error, where Retry is offered, or with an empty catalog.
  static func refreshVisible(error: String?, providerCount: Int) -> Bool { error == nil && providerCount > 0 }
  /// Starring is its own save, so only a pending save or a full list blocks it, not a blocked model change.
  static func starDisabled(saving: Bool, favoriteCount: Int, isFavorite: Bool) -> Bool {
    saving || favoriteCount >= favoriteLimit && !isFavorite
  }
}
