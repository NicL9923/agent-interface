import SwiftUI

// Behavior, harness, model, and instructions sections for `BotSettingsView`.
extension BotSettingsView {
  /// The model name the Behavior row shows: the server's readable name while it still matches.
  var modelName: String {
    let current = store.bootstrap?.bots.first { $0.id == bot?.id } ?? bot
    if let current, current.model == form.model, let name = current.modelName, !name.isEmpty { return name }
    return form.model.isEmpty ? "No model chosen" : ModelNames.format(form.model)
  }

  /// Shows the harness beside the model name when set.
  var behaviorSummary: String {
    guard let saved = savedForm.harness else { return modelName }
    return "\(Harness.label(saved)) · \(modelName)"
  }

  var behaviorPage: some View {
    Form {
      Section { unavailable(.botConfiguration) }
      instructionsSection
      interactiveSection
      modelSection
      advancedSections
      capabilities(.skills)
    }.householdListBackground().accessibilityIdentifier("settings.behavior")
      .disabled(busy || !detailLoaded)
      .task(id: currentClientId) { await loadBehavior() }
      .onDisappear { skillControl?.disappear() }
      .sheet(item: $readingSkill) { skill in
        SkillReaderView(skill: skill)
      }
  }

  /// Creation's second step: everything about the assistant's role, in one form.
  @ViewBuilder var roleSections: some View {
    instructionsSection
    interactiveSection
    modelSection
    advancedSections
    sharingSection
  }

  private var harnessChoices: [Harness.Choice] {
    Harness.choices(store.bootstrap?.harnesses, saved: bot == nil ? nil : savedForm.harness)
  }
  /// Simple view leaves the harness out while there is nothing to choose between.
  private var offersHarness: Bool { advanced || harnessChoices.filter(\.available).count > 1 }

  /// The technical fields, closed unless something there needs attention, so a problem is never hidden.
  @ViewBuilder var advancedSections: some View {
    if offersHarness {
      let changed = bot != nil && savedForm.harness != nil && form.harness != savedForm.harness
      let unavailableHarness = form.harness.map { id in harnessChoices.first { $0.id == id }?.available == false } ?? false
      let open = showAdvanced ?? (changed || unavailableHarness)
      disclosureSection("Advanced", open: open, identifier: "advancedSettings") { showAdvanced = !open }
      if open { harnessSection }
    }
  }

  var interactiveEnabled: Bool { form.instructions.contains(NativeInteractiveReplyInstructions) }

  var interactiveSection: some View {
    Section {
      Button(interactiveEnabled ? "Interactive replies enabled" : "Enable interactive replies") {
        form.instructions = (form.instructions.trimmingCharacters(in: .whitespacesAndNewlines) + "\n\n" + NativeInteractiveReplyInstructions)
          .trimmingCharacters(in: .whitespacesAndNewlines)
      }.disabled(busy || interactiveEnabled)
    } footer: {
      // A new assistant has nothing saved yet; Create applies everything at once.
      Text("Adds instructions for checklists, itineraries and calendar proposals." + (bot == nil ? "" : " Save changes to apply them.")).foregroundStyle(Palette.muted)
    }
  }

  /// The harness that runs this assistant's turns. SwiftUI pickers cannot disable one option, so the
  /// picker lists what can be chosen and the footer names the rest.
  @ViewBuilder var harnessSection: some View {
    let saved = bot == nil ? nil : savedForm.harness
    let available = harnessChoices.filter(\.available)
    let notSetUp = harnessChoices.filter { !$0.available }
    Section {
      Picker("Harness", selection: Binding(
        get: { form.harness ?? "antigravity" },
        set: { form.harness = $0; error = nil })) {
        ForEach(available) { Text($0.label).tag($0.id) }
      }.accessibilityIdentifier("harnessPicker")
        .disabled(busy || !store.supports(.botConfiguration))
    } header: { settingsHeader("Harness") } footer: {
      VStack(alignment: .leading, spacing: 4) {
        Text(saved != nil && form.harness != saved
          ? "Switching starts a fresh session on the new harness. The chat history stays."
          : "The agent that runs this assistant's turns. Each harness offers its own models.")
        if !notSetUp.isEmpty {
          Text("Not set up yet: \(notSetUp.map(\.label).formatted(.list(type: .and))).")
        }
      }.foregroundStyle(Palette.muted)
    }
  }

  var modelSection: some View {
    Section {
      ModelSelectionRow(
        botId: bot?.id,
        shared: form.shared,
        selection: ModelChoice(
          provider: form.provider ?? "",
          model: form.model,
          harness: form.harness ?? bot.map(Harness.of)
        ),
        disabled: busy || !store.supports(.botConfiguration)
      ) {
        form.model = $0.model
        form.provider = $0.provider
        if let chosenHarness = $0.harness, !chosenHarness.isEmpty {
          form.harness = chosenHarness
        }
        error = nil
      }
    } header: { settingsHeader("Model") } footer: {
      Text("Model choices come from your connected providers. Star models to keep them handy.").foregroundStyle(Palette.muted)
    }
  }

  var instructionsSection: some View {
    Section {
      TextEditor(text: $form.instructions).frame(minHeight: 180).accessibilityLabel("Assistant instructions")
        .overlay(alignment: .topLeading) {
          if form.instructions.isEmpty {
            Text("How should this assistant help?").foregroundStyle(Palette.muted).padding(.top, 8).padding(.leading, 5).allowsHitTesting(false)
          }
        }
    } header: { settingsHeader("Instructions") } footer: {
      if let limit = SettingsLimits.message("Instructions are", count: form.instructions.utf16.count, limit: SettingsLimits.instructions) {
        Text(limit).foregroundStyle(!Utf16Limit.fits(form.instructions, SettingsLimits.instructions) ? Palette.danger : Palette.muted)
          .accessibilityIdentifier("instructionsLimit")
      }
    }
  }
}
