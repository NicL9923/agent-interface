import SwiftUI

/// What one Save changes says when it finishes. Only the assistant's own fields mention sharing.
func settingsSavedNotice(patched: Bool, shared: Bool) -> String {
  guard patched else { return "Saved" }
  return shared ? "Changes saved for both household members." : "Assistant saved."
}

// Sharing, Danger Zone, save bar, confirmations, and creation/update/delete mutations for `BotSettingsView`.
extension BotSettingsView {
  var sharingSection: some View {
    Section {
      Toggle("Shared with your household", isOn: $form.shared)
    } footer: {
      Text(
        form.shared
          ? "This assistant has one shared model. Provider and model changes are visible to both people."
          : "Only you see a personal assistant in WildBots.").foregroundStyle(Palette.muted)
    }
  }

  var dangerZoneSection: some View {
    Section {
      Button("Delete assistant", role: .destructive) { confirmation = .delete(name: savedName) }.disabled(
        !store.supports(.botConfiguration) || !store.householdReachable)
    } header: { settingsHeader("Danger zone") }
  }

  var nameReady: Bool { !form.name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

  /// Whether the assistant's own fields can be sent: creation, or the PATCH step of Save changes.
  var canSave: Bool {
    store.supports(.botConfiguration) && store.householdReachable && nameReady
      && !form.model.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      && form.instructions.count <= SettingsLimits.instructions
  }

  var portraitMissing: Bool { avatar.mode == .portrait && (avatar.src ?? "").isEmpty }

  var portraitNextStep: String {
    store.supports(.uploads) ? "Upload a portrait before saving." : "Portraits are unavailable. Choose Character."
  }

  var canSaveChanges: Bool {
    store.householdReachable && !busy && configDirty && !portraitMissing && (form == savedForm || canSave)
  }

  /// Edits that Save changes covers: the assistant's fields, avatar, tools, skills and MCP servers.
  var configDirty: Bool {
    guard initialized else { return false }
    // An avatar whose first save failed still needs saving, even when it matches the default.
    return form != savedForm || avatar != savedAvatar || avatarFailure != nil || CatalogKind.allCases.contains(where: capabilityDirty)
  }

  /// Everything closing would lose, including unsaved memory.
  var dirty: Bool { memoryDirty || configDirty }

  var saveBar: some View {
    VStack(alignment: .leading, spacing: 10) {
      if portraitOperation != nil {
        ProgressView("Uploading portrait…")
          .font(.footnote).foregroundStyle(Palette.muted).tint(Palette.accent)
      }
      if portraitMissing {
        Text(portraitNextStep).font(.footnote).foregroundStyle(Palette.muted)
      }
      if !store.householdReachable { Text("Reconnect to save your changes.").font(.footnote).foregroundStyle(Palette.muted) }
      Button { saveChanges() } label: {
        Text(progress.label("changes", idle: "Save changes")).frame(maxWidth: .infinity, minHeight: 44)
      }.buttonStyle(.accentProminent).accessibilityIdentifier("saveChanges").disabled(!canSaveChanges)
    }.padding(.horizontal, 20).padding(.vertical, 12).background(Palette.surface(scheme))
      .overlay(alignment: .top) { Divider() }
      .accessibilityElement(children: .contain).accessibilityIdentifier("saveBar")
  }

  /// Wait for the child sheet to finish closing before another prompt or the editor can close.
  func performConfirmation() {
    guard let choice = acceptedConfirmation else { return }
    acceptedConfirmation = nil
    switch choice {
    case .model: bot == nil ? saveBot(confirmed: true) : saveChanges(confirmed: true)
    case .personal: bot == nil ? saveBot(personal: true) : saveChanges(personal: true)
    case .shareMain, .shareLeftover: saveChanges(mainCleared: true)
    case .discard: closeSheet()
    case .leaveMemory:
      memoryDirty = false
      if path.last == .memory { path.removeLast() }
    case .delete:
      action {
        guard let id = bot?.id, let api = store.api else { return }
        let startedScope = store.scope
        try await api.delete("/bots/\(APIClient.component(id))")
        guard store.scope == startedScope, store.api === api else { return }
        store.deletedBotId = id
        await store.refreshBootstrap()
        guard store.scope == startedScope, store.api === api else { return }
        closeSheet()
      }
    }
  }

  /// Creation's Create button. An existing assistant saves through `saveChanges`.
  func saveBot(confirmed: Bool = false, personal: Bool? = nil) {
    personalConfirmed = !form.shared && (personal ?? personalConfirmed)
    createBot(confirmed: confirmed)
  }

  /// One Save for every configuration edit: the assistant's fields, then its avatar, tools and
  /// skills, each only if it changed. Each part that saves becomes its new baseline, so after a
  /// failure the next Save sends only what is still unsaved. A model or make-personal
  /// confirmation stops at the first step and, once confirmed, continues the whole save.
  func saveChanges(confirmed: Bool = false, personal: Bool? = nil, mainCleared: Bool = false) {
    // Every way to save, Retry included, checks the name before the fields are sent.
    if form != savedForm && !nameReady {
      if path != [.section(.profile)] { keepMessages = true; path = [.section(.profile)] }
      error = "Give your assistant a name."
      focusNameRequest += 1
      return
    }
    if form != savedForm && !canSave { return }
    let personal = !form.shared && (personal ?? personalConfirmed)
    if form != savedForm && form.hidesFromHousehold(bot) && !personal {
      confirmation = .personal(name: savedName)
      return
    }
    // Sharing your main assistant ends it being main and turns off its check-ins and morning brief, so that needs a yes too.
    if form != savedForm && form.shared && bot?.shared == false && bot.map({ store.bootstrap?.preferences.mainBotId == $0.id }) == true && !mainCleared {
      confirmation = .shareMain(
        name: savedName,
        checkIns: store.bootstrap?.preferences.checkIns?.enabled == true,
        morningBrief: store.bootstrap?.preferences.morningBrief?.enabled == true)
      return
    }
    personalConfirmed = personal
    let retryingCreatedAvatar = avatarFailure != nil
    let startedScope = store.scope
    action(progressKey: "changes") {
      guard let bot else { return }
      try await store.householdSave { save in
        var patched = false
        var refresh = false
        do {
          if form != savedForm {
            let sent = form
            var value = sent
            value.confirmModel = confirmed
            // On a new server, sending the harness starts a fresh session, so it goes only when it changed.
            if sent.harness == savedForm.harness { value.harness = nil }
            if personal { value.confirmPrivate = true }
            if mainCleared { value.confirmMainCleared = true }
            let _: Bot = try await save.api.write("/bots/\(APIClient.component(bot.id))", value, method: "PATCH")
            guard store.scope == startedScope, store.api === save.api else { return }
            savedForm = sent
            patched = true
            refresh = true
          }
          if avatar != savedAvatar || avatarFailure != nil {
            let sent = avatar
            try await putAvatar(bot.id, save.api, sent)
            guard store.scope == startedScope, store.api === save.api else { return }
            savedAvatar = sent
            avatarFailure = nil
            refresh = true
          }
          for kind in CatalogKind.allCases where capabilityDirty(kind) {
            let ids = selectedIds(kind)
            try await save.perform("/bots/\(APIClient.component(bot.id))/\(kind.rawValue)", ["ids": ids], method: "PUT")
            guard store.scope == startedScope, store.api === save.api else { return }
            savedCapabilities[kind] = Set(ids)
          }
        } catch {
          // Sharing may have ended it being main before the runtime refused; the error carries what was saved.
          if store.scope == startedScope, store.api === save.api {
            store.applySavedPreferences(from: error)
            if refresh { await store.refreshBootstrap() }
          }
          throw error
        }
        guard store.scope == startedScope, store.api === save.api else { return }
        if refresh { await store.refreshBootstrap() }
        guard store.scope == startedScope, store.api === save.api else { return }
        notice = settingsSavedNotice(patched: patched, shared: savedForm.shared)
        // A retried avatar from creation finishes the job the Create button started, unless
        // other edits made meanwhile still need saving.
        if retryingCreatedAvatar && !dirty { closeSheet() }
      }
    }
  }

  /// Creates the assistant, then saves the look chosen on the first step. The server takes the
  /// avatar separately, so a failed avatar save keeps this sheet open on the new assistant's
  /// Profile with the choice intact and a retry.
  func createBot(confirmed: Bool) {
    let startedScope = store.scope
    action(progressKey: "details") {
      guard let api = store.api else { return }
      var value = form
      value.confirmModel = confirmed
      let created: Bot = try await api.write("/bots", value, method: "POST")
      guard store.scope == startedScope, store.api === api else { return }
      if let servers = created.enabledMcpServers { form.enabledMcpServers = servers }
      savedForm = form
      do {
        try await putAvatar(created.id, api, avatar)
      } catch {
        guard store.scope == startedScope, store.api === api else { return }
        await store.refreshBootstrap()
        guard store.scope == startedScope, store.api === api else { return }
        detailState = .loaded(ObjectIdentifier(api))
        createdBot = created
        keepMessages = true
        path = [.section(.profile)]
        avatarFailure = "\(created.name) was created, but its avatar wasn't saved yet."
        self.error = error.localizedDescription
        return
      }
      guard store.scope == startedScope, store.api === api else { return }
      savedAvatar = avatar
      await store.refreshBootstrap()
      guard store.scope == startedScope, store.api === api else { return }
      closeSheet()
    }
  }
}
