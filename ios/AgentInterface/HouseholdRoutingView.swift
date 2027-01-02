import SwiftUI

/// A single save applies changes to assistants that inherit their settings.
struct HouseholdRoutingView: View {
  let saved: HouseholdRouting
  let onSaved: (HouseholdRouting) -> Void
  @Environment(AppStore.self) private var store
  @Environment(\.dismiss) private var dismiss
  @State private var images: ImageRouting
  @State private var fallbacks: FallbackSelection?
  @State private var editingFallback: FallbackEdit?
  @State private var saving = false
  @State private var error: String?
  @State private var confirmingDiscard = false

  init(saved: HouseholdRouting, onSaved: @escaping (HouseholdRouting) -> Void) {
    self.saved = saved
    self.onSaved = onSaved
    _images = State(initialValue: saved.images)
    _fallbacks = State(initialValue: saved.fallbacks)
  }

  private var patch: RoutingPatch {
    RoutingPatch(saved: saved, fallbacks: fallbacks, images: images)
  }

  var body: some View {
    NavigationStack {
      Form {
        Section {
          Text("Changes apply to new turns without restarting the server. Assistants with their own fallback settings keep them.")
            .font(.subheadline).foregroundStyle(Palette.muted)
        }
        FallbackSection(value: $fallbacks, shared: true, serverDefault: saved.serverDefault, edit: $editingFallback)
        Section {
          Picker("Generate images", selection: $images) {
            ForEach(ImageRouting.allCases, id: \.self) { option in
              Text(option.title).tag(option)
            }
          }.accessibilityIdentifier("imageRouting")
          Text(images.detail).font(.footnote).foregroundStyle(Palette.muted)
          if !saved.openaiConfigured && images != .nativeOnly {
            Text("No OpenAI API key is configured. Only native image tools can be used.")
              .font(.footnote).foregroundStyle(Palette.attention)
          }
        } header: { Text("Image generation") }
        Section {
          RoutingKeyStatus(routing: saved)
          Text("Speech and transcription use the OpenAI API. Live Talk uses OpenAI or xAI. These API calls are billed separately from CLI subscriptions.")
            .font(.footnote).foregroundStyle(Palette.muted)
        } header: { Text("Voice and API billing") }
      }
      .disabled(saving)
      .sheet(item: $editingFallback) { FallbackEditor(edit: $0) }
      .householdListBackground()
      .navigationTitle("Household defaults")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button("Cancel") {
            if patch.isEmpty { dismiss() } else { confirmingDiscard = true }
          }.disabled(saving)
        }
        ToolbarItem(placement: .confirmationAction) {
          Button(saving ? "Saving…" : "Save") { Task { await save() } }
            .disabled(saving || patch.isEmpty).accessibilityIdentifier("saveHouseholdRouting")
        }
      }
      .safeAreaInset(edge: .top) {
        if let error { ErrorBanner(message: error, dismiss: { self.error = nil }).padding(.horizontal) }
      }
      .confirmationDialog("Discard your changes?", isPresented: $confirmingDiscard, titleVisibility: .visible) {
        Button("Discard changes", role: .destructive) { dismiss() }
        Button("Keep editing", role: .cancel) {}
      }
    }
    .interactiveDismissDisabled(saving || !patch.isEmpty)
  }

  private func save() async {
    let changes = patch
    guard !saving, !changes.isEmpty else { return }
    error = nil
    if let result: HouseholdRouting = await store.run(busy: $saving, error: $error, household: true, {
      try await $0.api.write("/provider-accounts/routing", changes, method: "PATCH")
    }) {
      onSaved(result)
      dismiss()
    }
  }
}

struct RoutingKeyStatus: View {
  let routing: HouseholdRouting
  var body: some View {
    LabeledContent("OpenAI API", value: routing.openaiConfigured ? "Configured" : "No key")
    LabeledContent("xAI API", value: routing.xaiConfigured ? "Configured" : "No key")
  }
}

struct ProviderCapabilitySummary: View {
  let method: ProviderMethodInfo
  let capabilities: ProviderCapabilities

  private var features: [String] {
    var names: [String] = []
    if capabilities.mcp { names.append("MCP tools") }
    if capabilities.imageInput { names.append("Image input") }
    if capabilities.reasoning { names.append("Reasoning") }
    if capabilities.speed { names.append("Speed controls") }
    if capabilities.steering == true { names.append("Mid-turn steering") }
    if capabilities.resume == true { names.append("Session resume") }
    return names
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 4) {
      if !features.isEmpty { Text(features.joined(separator: " · ")) }
      if let tool = capabilities.nativeImages { Text("Native images where available · \(tool)") }
      if let tool = capabilities.nativeVideo { Text("Native video where available · \(tool)") }
      if capabilities.nativeImages == nil && capabilities.nativeVideo == nil {
        Text("No native media tools listed")
      }
      Text(method.sources.contains("cli_login")
        ? "Uses the connected subscription or bills the selected API key."
        : method.harness == "opencode" ? "Billed to the selected OpenRouter key." : "Billed to the selected provider key.")
    }.font(.footnote).foregroundStyle(Palette.muted)
      .accessibilityIdentifier("providerCapabilities.\(method.harness)")
  }
}
