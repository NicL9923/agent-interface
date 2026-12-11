import SwiftUI

/// The MCP server switches: every server the profile has, plus any enabled one it no longer lists.
enum McpServerChoices {
  static func names(available: [String], enabled: [String]) -> [String] {
    Array(Set(available).union(enabled)).sorted()
  }
  /// Turning one server on or off keeps the others where they were.
  static func toggled(_ enabled: [String], _ name: String, on: Bool) -> [String] {
    on ? (enabled.contains(name) ? enabled : enabled + [name]) : enabled.filter { $0 != name }
  }
}

// Access (logins + MCP servers) and Skills capability catalog sections for `BotSettingsView`.
extension BotSettingsView {
  var accessPage: some View {
    Form {
      Section {
        pageLink(.logins, detail: "Passwords saved for this assistant's profile", systemImage: "person.badge.key")
      }
      if advanced || !McpServerChoices.names(available: availableMcpServers, enabled: form.enabledMcpServers ?? []).isEmpty {
        mcpSection.disabled(busy || !detailLoaded)
      }
    }.householdListBackground().accessibilityIdentifier("settings.access")
  }

  @ViewBuilder var mcpSection: some View {
    let enabled = form.enabledMcpServers ?? []
    let names = McpServerChoices.names(available: availableMcpServers, enabled: enabled)
    Section {
      if names.isEmpty {
        Text("No MCP servers are configured for this assistant.").foregroundStyle(Palette.muted)
      }
      ForEach(names, id: \.self) { name in
        let unconfigured = detailLoaded && !availableMcpServers.contains(name)
        HStack {
          Toggle(isOn: Binding(
            get: { (form.enabledMcpServers ?? []).contains(name) },
            set: { form.enabledMcpServers = McpServerChoices.toggled(form.enabledMcpServers ?? [], name, on: $0) })) {
            VStack(alignment: .leading, spacing: 2) {
              Text(name)
              if unconfigured {
                Text("Not configured — saved, but no longer reported by this server")
                  .font(.caption)
                  .foregroundStyle(Palette.attention)
              }
            }
          }
          .accessibilityIdentifier("mcpServer.\(name)")
          if unconfigured && (form.enabledMcpServers ?? []).contains(name) {
            Button("Remove", role: .destructive) {
              form.enabledMcpServers = McpServerChoices.toggled(form.enabledMcpServers ?? [], name, on: false)
            }
            .font(.caption)
            .buttonStyle(.borderless)
          }
        }
      }
    } header: { settingsHeader("MCP servers") } footer: {
      Text("Choose which of this profile's MCP servers the assistant can use. Save changes to apply them.").foregroundStyle(Palette.muted)
    }.disabled(!store.supports(.botConfiguration))
  }

  // MARK: Skills

  func items(_ kind: CatalogKind) -> [CapabilityItem] { skills }

  func selectedIds(_ kind: CatalogKind) -> [String] {
    items(kind).filter { $0.enabled || $0.required == true }.map(\.id)
  }

  /// A catalog counts as changed only once it has loaded, so an unloaded one is never sent.
  func capabilityDirty(_ kind: CatalogKind) -> Bool {
    guard let saved = savedCapabilities[kind] else { return false }
    return Set(selectedIds(kind)) != saved
  }

  /// The active skill a catalog skill row stands for, matched by slug, when reported with Markdown content.
  func installedSkill(_ item: CapabilityItem) -> LearningSkill? {
    skillControl?.activeSkill(slug: item.id)
  }

  @ViewBuilder func capabilities(_ kind: CatalogKind) -> some View {
    let rows = items(kind)
    Section {
      unavailable(kind.capability)
      if bot != nil {
        ForEach(rows) { item in
          let installed = installedSkill(item)
          let control = Toggle(
            isOn: Binding(
              get: {
                self.items(kind).first { $0.id == item.id }?.enabled == true
                  || item.required == true
              },
              set: { selected in
                if let i = skills.firstIndex(where: { $0.id == item.id }) {
                  skills[i].enabled = selected
                }
              })
          ) {
            VStack(alignment: .leading, spacing: 4) {
              Text(item.name).font(.headline)
              let description = item.description.trimmingCharacters(in: .whitespacesAndNewlines)
              if !description.isEmpty && !["required by hermes", "hermes profile skill"].contains(description.lowercased()) {
                Text(description).font(.footnote).foregroundStyle(Palette.muted)
              }
            }
          }.disabled(item.required == true || !store.supports(kind.capability) || !catalogReady.contains(kind))
          if item.required == true || installed != nil {
            VStack(alignment: .leading, spacing: 6) {
              control
              if item.required == true { Text("Required by WildBots").font(.footnote).foregroundStyle(Palette.muted) }
              if let installed { installedSkillActions(installed) }
            }
          } else { control }
        }
        if catalogLoading.contains(kind) {
          ProgressView("Loading \(kind.rawValue)…")
        } else if !catalogReady.contains(kind) && store.supports(kind.capability) {
          Button("Retry loading \(kind.rawValue)") {
            error = nil
            Task { await loadCatalog(kind) }
          }
        }
        if rows.isEmpty && catalogReady.contains(kind) {
          Text("No \(kind.rawValue) were reported by the server.").foregroundStyle(Palette.muted)
        }
        if let skillError = skillControl?.error {
          Text(skillError).font(.footnote).foregroundStyle(Palette.danger)
        }
      }
    } header: { settingsHeader(kind.rawValue.capitalized) } footer: {
      Text("Required skills stay enabled. Save changes to apply your choices.").foregroundStyle(Palette.muted)
    }
  }

  /// Read action on Behavior's installed-skill rows.
  @ViewBuilder func installedSkillActions(_ installed: LearningSkill) -> some View {
    HStack(spacing: 20) {
      Button { readingSkill = installed } label: {
        Text("Read skill").frame(minHeight: 44).contentShape(Rectangle())
      }
        .accessibilityLabel("Read \(installed.displayTitle)")
        .accessibilityIdentifier("skill.read.\(installed.slug)")
    }.buttonStyle(.borderless).font(.subheadline)
  }

  /// Behavior's skills, and installed skills metadata for the Read skill action.
  func loadBehavior() async {
    guard let bot else { return }
    // A fresh controls instance per visit belongs to the current session and client.
    let control = LearningControls(botId: bot.id)
    skillControl = control
    control.appear()
    async let installed = control.refresh(store)
    await loadCatalog(.skills)
    _ = await installed
  }

  func loadCatalog(_ kind: CatalogKind) async {
    guard let bot, let api = store.api, store.supports(kind.capability), !catalogReady.contains(kind),
      !catalogLoading.contains(kind) else { return }
    let startedScope = store.scope
    catalogLoading.insert(kind)
    defer { catalogLoading.remove(kind) }
    do {
      let values: [CapabilityItem] = try await api.get("/bots/\(APIClient.component(bot.id))/\(kind.rawValue)")
      guard !Task.isCancelled, store.scope == startedScope, store.api === api else { return }
      skills = values
      savedCapabilities[kind] = Set(values.filter { $0.enabled || $0.required == true }.map(\.id))
      catalogReady.insert(kind)
    } catch is CancellationError {} catch {
      if !Task.isCancelled, store.scope == startedScope, store.api === api {
        self.error = error.localizedDescription
      }
    }
  }
}
