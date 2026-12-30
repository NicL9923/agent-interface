import SwiftUI

extension View {
  /// The one confirmation every sign-out goes through, from Settings and from the profile menu.
  /// Nothing signs out until the person confirms; `signedOut` runs once the sign-out went through.
  func signOutConfirmation(isPresented: Binding<Bool>, store: AppStore, returnToWork: @escaping () -> Void = {}, signedOut: @escaping () -> Void = {}) -> some View {
    sheet(isPresented: isPresented) {
      SignOutSheet(store: store, cancel: { isPresented.wrappedValue = false }, returnToWork: returnToWork, signedOut: {
        isPresented.wrappedValue = false
        signedOut()
      })
    }
  }
}

private struct SignOutSheet: View {
  let store: AppStore
  let cancel: () -> Void
  let returnToWork: () -> Void
  let signedOut: () -> Void
  @State private var busy = false
  @State private var failure: String?
  @State private var localWork = AppStore.LocalSignOutWork()
  @Environment(\.openWindow) private var openWindow

  private var hasPrimaryWork: Bool {
    localWork.primary || store.draft.dirty == true || !store.pendings.isEmpty || !store.additions.isEmpty ||
      !store.uploads.items.isEmpty || store.preferencesDraft != nil
  }

  private var hasSecondaryWork: Bool { !localWork.secondaryBotIds.isEmpty }

  private var unsynced: Bool {
    hasPrimaryWork || hasSecondaryWork || !store.brainDumpDrafts.isEmpty
  }

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 18) {
        Text("Sign out on this device? Main chat drafts stay saved for your next sign-in.")
          .font(.headline).accessibilityAddTraits(.isHeader)
        if !store.brainDumpDrafts.isEmpty {
          Text("Unsent Brain dump notes will be cleared when you sign out.")
            .accessibilityIdentifier("signOutBrainDumpWarning")
        }
        if hasSecondaryWork {
          let names = localWork.secondaryBotIds.compactMap { store.knownBot($0)?.name }
          VStack(alignment: .leading, spacing: 8) {
            Text(names.isEmpty
              ? "Drafts and unconfirmed sends in other windows will be cleared when you sign out."
              : "Drafts and unconfirmed sends in other windows (\(names.joined(separator: ", "))) will be cleared when you sign out.")
              .accessibilityIdentifier("signOutSecondaryWarning")
            ForEach(localWork.secondaryBotIds, id: \.self) { botId in
              let botName = store.knownBot(botId)?.name ?? "chat"
              Button("Review \(botName)") {
                cancel()
                if UIDevice.current.userInterfaceIdiom == .pad {
                  openWindow(id: WindowID.conversation, value: botId)
                } else {
                  Task { await store.openConversation(botId: botId, atMessage: nil) }
                }
              }
              .font(.subheadline)
              .accessibilityIdentifier("signOutReviewSecondary.\(botId)")
            }
          }
        }
        if hasPrimaryWork {
          Text("Some main chat work hasn’t synced. Review drafts, form answers, pending messages, uploads and settings before signing out.")
            .accessibilityIdentifier("signOutPrimaryWarning")
        }
        if let failure { ErrorBanner(message: failure) }
        // No destructive role: the system may paint a prominent one its own red, which this label fails on.
        Button {
          guard !busy else { return }
          busy = true
          failure = nil
          Task {
            if await store.signOut() { signedOut() }
            else { failure = store.error ?? "Couldn’t confirm sign-out. Reconnect and try again." }
            busy = false
          }
        } label: {
          Text(busy ? "Signing out…" : "Sign out").foregroundStyle(Palette.onAccent).frame(maxWidth: .infinity, minHeight: 44)
        }.buttonStyle(.borderedProminent).tint(Palette.danger).accessibilityIdentifier("confirmSignOut")
        Button(unsynced ? "Back to work" : "Stay signed in") {
          cancel()
          if unsynced { returnToWork() }
        }.frame(maxWidth: .infinity, minHeight: 44).accessibilityIdentifier("cancelSignOut")
      }.padding().disabled(busy)
    }.presentationDetents([.medium, .large]).interactiveDismissDisabled(busy)
      .onAppear { localWork = store.localSignOutWork() }
  }
}

/// What Settings shows. Each edit is queued the moment the person makes it, with the chat style choice it
/// changed, so no later view update can replace it first, and an edit back to what the server held before
/// still goes out. The server's copy replaces the form only while the queue holds no edit made here.
@MainActor @Observable final class SettingsForm {
  var shown = Preferences()
  func load(_ store: AppStore) { shown = store.preferencesDraft ?? store.bootstrap?.preferences ?? Preferences() }
  /// Shows and queues `value`. `changed` names the chat style choice the edit made; other edits change none.
  func edit(_ value: Preferences, changed: Set<PreferenceChoice> = [], store: AppStore) {
    guard value != shown else { return }
    shown = value
    store.queuePreferences(value, changed: changed)
  }
  /// After the server's copy changes or saves finish: what the server holds, unless an edit is still unsaved.
  func resync(_ store: AppStore) {
    guard let server = store.bootstrap?.preferences else { return }
    shown = store.preferencesDraft ?? server
  }
}

struct PreferencesView: View {
  var close: (() -> Void)? = nil
  @Environment(AppStore.self) private var store
  /// The icon column grows with the text, so a large glyph never covers its row's words.
  @ScaledMetric private var settingsIconWidth: CGFloat = 24
  @Environment(\.dismiss) private var dismiss
  @Environment(\.colorScheme) private var scheme
  @Environment(\.dynamicTypeSize) private var typeSize
  @Environment(\.scenePhase) private var scenePhase
  @State private var form = SettingsForm()
  private var preferences: Preferences { form.shown }
  private var saving: Bool { store.preferencesSaving }
  private var saveFailed: Bool { store.preferencesSaveFailed }
  @State private var discardConfirm = false
  @State private var choosingMain = false
  @State private var signOutConfirm = false
  @State private var changeServerConfirm = false
  @State private var macs = MacSettingsState()
  @State private var macScope: String?
  @State private var quietError: String?
  @State private var securityError: String?
  @State private var securityBusy = false
  @State private var shortcutSendEnabled = false
  private let biometricGate = BiometricGate.shared
  private let criticalAlarms = CriticalAlarmManager.shared
  @Environment(\.openWindow) private var openWindow
  #if DEBUG
    @State private var captureComputerOpen = false
  #endif
  var body: some View {
    NavigationStack {
      ScrollViewReader { captureScroll in
      Form {
        Group {
        Section {
          HStack(spacing: 14) {
            AccountAvatar(member: store.bootstrap?.user, size: 52)
            VStack(alignment: .leading, spacing: 4) {
              Text(store.bootstrap?.user.name ?? "").font(.headline)
              Text(store.bootstrap?.user.email ?? "").font(.subheadline).foregroundStyle(Palette.secondaryText)
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("Signed in as \(store.bootstrap?.user.name ?? ""), \(store.bootstrap?.user.email ?? "")")
            .accessibilityIdentifier("signedInAccount")
          }.padding(.vertical, 8)
        }
        if let error = store.error {
          Section {
            ErrorBanner(message: error, dismiss: { store.dismissError() })
          }
        }
        if saveFailed { Section { Button("Retry saving settings") { enqueueSave() } } }
        if let notice = store.preferencesNotice {
          Section { NoticeBanner(message: notice) { store.preferencesNotice = nil }.accessibilityIdentifier("preferencesNotice") }
        }
        Section {
          Button { choosingMain = true } label: {
            HStack {
              settingsRow("Main assistant", icon: "star", detail: store.mainAssistant?.name ?? "Choose a personal assistant for check-ins and morning brief")
              Spacer()
              Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(Palette.secondaryText).accessibilityHidden(true)
            }.contentShape(Rectangle())
          }.buttonStyle(.plain).accessibilityIdentifier("mainAssistantSettings")
        }.disabled(store.sessionExpired)
        if macScope == store.scope && (macs.list != nil || macs.failed) {
          Section {
            if let list = macs.list {
              NavigationLink { MacsView(state: macs) } label: {
                settingsRow("Macs", icon: "laptopcomputer", detail: macs.failed ? "Couldn’t load Macs" : list.summary)
              }.accessibilityIdentifier("macs")
            } else if macs.failed {
              HStack {
                Text("Couldn’t load Macs")
                Spacer()
                Button("Retry") { Task { await macs.load(store) } }.disabled(macs.refreshing).accessibilityIdentifier("retryMacs")
              }
            }
          }
        }
        Section("Display") {
          adaptivePicker("Appearance", selection: edited().theme) {
            Text("Follow device").tag("system"); Text("Light").tag("light"); Text("Dark").tag("dark")
          }
          adaptivePicker("Chat style", selection: edited([.chatStyle]).chatStyleChoice) {
            Text("Bubbles").tag(ChatStyle.bubbles); Text("Classic").tag(ChatStyle.classic)
          }.accessibilityIdentifier("chatStyle")
          VStack(alignment: .leading, spacing: 4) {
            adaptivePicker("Your messages", selection: edited([.ownBubble]).ownBubbleChoice) {
              Text("Tinted").tag(OwnBubble.tint); Text("Solid color").tag(OwnBubble.solid)
            }.accessibilityIdentifier("ownBubble")
            Text("Solid color uses each assistant's color. Assistants with a photo keep the tint.").font(.caption).foregroundStyle(Palette.muted)
              .fixedSize(horizontal: false, vertical: true)
          }
          SettingsSwitchRow(title: "Advanced details", detail: "Reasoning, tool inputs and the model menu",
            isOn: Binding(get: { preferences.presentation == "advanced" }, set: { on in update { $0.presentation = on ? "advanced" : "simple" } }),
            identifier: "advancedDetails")
          adaptivePicker("Start page", selection: Binding(get: { preferences.startPage ?? (preferences.defaultBotId == nil ? "today" : "assistant") }, set: { page in update { $0.startPage = page } })) {
            Text("Today").tag("today"); Text("Assistant").tag("assistant")
          }
          defaultPicker
        }.disabled(store.sessionExpired)
        Section {
          DeviceNotificationSettings().id("captureNotifications")
        } header: { Text("Notifications") }
          .disabled(store.sessionExpired)
        Section {
          VStack(alignment: .leading, spacing: 4) {
            Picker("Batching", selection: Binding(get: { preferences.notifications?.batchMinutes ?? 0 }, set: { value in
              var settings = notificationPreferences; settings.batchMinutes = value; update { $0.notifications = settings }
            })) {
              Text("As updates arrive").tag(0); Text("Every 5 minutes").tag(5); Text("Every 15 minutes").tag(15); Text("Hourly").tag(60)
            }
            Text("Decisions and failures skip batching.").font(.caption).foregroundStyle(Palette.muted)
              .fixedSize(horizontal: false, vertical: true)
          }
          if !bots.isEmpty { followRow }
          Toggle("Quiet hours", isOn: Binding(get: { preferences.notifications?.quietStart != nil }, set: { enabled in
            quietError = nil
            var settings = notificationPreferences; settings.quietStart = enabled ? "22:00" : nil
            settings.quietEnd = enabled ? "07:00" : nil; update { $0.notifications = settings }
          }))
          if preferences.notifications?.quietStart != nil {
            DatePicker("From", selection: quietTime(start: true), displayedComponents: .hourAndMinute).environment(\.timeZone, TimeZone(identifier: notificationPreferences.timezone) ?? .current)
            DatePicker("Until", selection: quietTime(start: false), displayedComponents: .hourAndMinute).environment(\.timeZone, TimeZone(identifier: notificationPreferences.timezone) ?? .current)
            if let quietError { Text(quietError).font(.footnote).foregroundStyle(Palette.danger).accessibilityIdentifier("quietHoursError") }
          }
        } header: { Text("Notifications on all your devices") } footer: {
          VStack(alignment: .leading, spacing: 6) {
            Text("These apply wherever you get notifications.")
            if preferences.notifications?.quietStart != nil {
              Text("Times are in \(notificationPreferences.timezone). During quiet hours, alerts wait until the end, except security alerts.")
            }
          }.fixedSize(horizontal: false, vertical: true)
        }.disabled(store.sessionExpired)
        if !bots.isEmpty {
          Section {
            HomeSectionRows(preferences: edited(), bots: bots)
          } header: { Text("Home sections") } footer: {
            Text("Group assistants on home. Each assistant can be in one section.")
          }.disabled(store.sessionExpired)
        }
        Section {
          NavigationLink { SignedInDevicesView() } label: {
            settingsRow("Signed-in devices", icon: "laptopcomputer.and.iphone", detail: "Sign out a lost or old phone or computer")
          }.accessibilityIdentifier("signedInDevices")
          SettingsSwitchRow(title: "Require \(biometricGate.biometryLabel)",
            detail: "Protects Passwords & logins. Every external action approval in Today and chat requires a fresh check. You can decline without unlocking.",
            isOn: Binding(get: { biometricGate.isEnabled(for: store.scope) }, set: { next in toggleBiometricLock(next) }),
            identifier: "biometricLockToggle", disabled: securityBusy || store.scope == nil)
          SettingsSwitchRow(title: "Allow Shortcuts to send messages",
            detail: "Lets iOS Shortcuts automations send messages directly to an assistant (up to 4,000 characters).",
            isOn: Binding(get: { shortcutSendEnabled }, set: { next in
              shortcutSendEnabled = next
              ShortcutSendPolicy.setEnabled(next, for: store.scope)
            }),
            identifier: "shortcutSendToggle", disabled: store.scope == nil)
          if criticalAlarms.isSupported {
            SettingsSwitchRow(title: "Critical alert alarms",
              detail: "Play an alarm, even in Silent mode, for routines or waiting alerts you choose.",
              isOn: Binding(get: { criticalAlarms.isEnabled(for: store.scope) }, set: { next in toggleCriticalAlarms(next) }),
              identifier: "criticalAlarmsToggle", disabled: securityBusy || store.scope == nil)
          }
          if let securityError {
            Text(securityError).font(.footnote).foregroundStyle(Palette.danger)
              .accessibilityIdentifier("securityError")
          }
          NavigationLink { VaultView() } label: {
            settingsRow("Passwords & logins", icon: "key", detail: "Logins your assistants can ask to use")
          }.accessibilityIdentifier("passwordsAndLogins")
        } header: { Text("Security & automation") } footer: {
          Text("Switches here are stored per account on this device. Shared iPads relock automatically when you leave the app or switch accounts.")
        }.disabled(store.sessionExpired)
        Section {
          // The desktop opens in the app; its screen has the terminal button. The terminal runs without
          // the desktop, so the row stays open while either works.
          NavigationLink { ComputerView() } label: {
            settingsRow("Computer", icon: "desktopcomputer", detail: store.computerStatus?.detail ?? "Shared desktop and terminal")
          }.disabled(store.computerStatus.map { !$0.opensAnything } ?? false)
            .accessibilityIdentifier("sharedComputer")
            .contextMenu {
              if UIDevice.current.userInterfaceIdiom == .pad {
                Button("Open in new window", systemImage: "macwindow.badge.plus") {
                  openWindow(id: WindowID.computer, value: ComputerWindowRequest(take: false))
                }
              }
            }
          NavigationLink { IntegrationsView() } label: {
            settingsRow("Integrations & MCP", icon: "puzzlepiece.extension", detail: "Custom MCP servers, OAuth, and API keys")
          }.accessibilityIdentifier("integrations")
          NavigationLink { ProviderAccountsView() } label: {
            settingsRow("Model accounts", icon: "cpu", detail: "Codex, Claude Code, and API keys")
          }.accessibilityIdentifier("modelAccounts")
        } header: { Text("Advanced") }
        Section {
          if store.sessionExpired { Button("Sign in again") { Task { await store.signIn() } } }
          Button(danger: "Sign out") { signOutConfirm = true }
        }
        Section("About") { AppVersionRows(update: store.appUpdate); NavigationLink("Connection") { connection } }
        #if DEBUG
          Section("Development") { NavigationLink("Avatar specimen") { AvatarSpecimenView() } }
        #endif
        Section {
          VStack(spacing: 6) {
            Text("w.").font(.largeTitle.bold()).foregroundStyle(Palette.accent)
            Text("WildBots").font(.headline)
          }.frame(maxWidth: .infinity).padding(.vertical, 12)
        }.listRowBackground(Color.clear)
        }.listRowBackground(Palette.raised(scheme))
      }.listSectionSpacing(18).contentMargins(.top, 12, for: .scrollContent)
        // Polls only while the app is in front; returning starts again with a fresh read.
        .task(id: scenePhase == .active) { if scenePhase == .active { await watchComputer() } }
        .task(id: store.scope) {
          if macScope != store.scope { macs = MacSettingsState(); macScope = store.scope }
          await macs.load(store)
        }
        .readsAgainOnReconnect(after: macs.list == nil ? macs.failure : nil) { await macs.load(store) }
        .householdListBackground().navigationTitle("Settings").navigationBarTitleDisplayMode(.inline)
        #if DEBUG
        .navigationDestination(isPresented: $captureComputerOpen) { ComputerView() }
        .onAppear {
          captureComputerOpen = DebugFixtures.captureComputerPage
          if DebugFixtures.captureNotificationsPage {
            Task { try? await Task.sleep(for: .milliseconds(500)); captureScroll.scrollTo("captureNotifications", anchor: .top) }
          }
        }
        #endif
        .toolbar {
          ToolbarItem(placement: .cancellationAction) { Button("Close") { if saveFailed { discardConfirm = true } else { closeSheet() } } }
        }
        // Always present in the navigation bar, so saving never adds or removes a bottom bar
        // and the form never jumps under the person's finger. Bare so iOS 26 does not wrap an
        // idle empty slot in a floating Liquid Glass capsule.
        .bareToolbarItem(.topBarTrailing) { SaveStatusIndicator(saving: saving, failed: saveFailed) }
        .onAppear {
          form.load(store)
          shortcutSendEnabled = ShortcutSendPolicy.isEnabled(for: store.scope)
        }
        // Once every save is in, the controls show what the server kept, which a server from before a
        // setting, or another device, may have answered differently. The end of the saves resyncs too,
        // because a server that drops a choice can answer with a copy equal to the one already read.
        .onChange(of: store.bootstrap?.preferences) { _, _ in form.resync(store) }
        .onChange(of: saving) { _, _ in form.resync(store) }
        .interactiveDismissDisabled(saveFailed)
        .confirmationDialog("Settings could not be saved. Discard these changes?", isPresented: $discardConfirm, titleVisibility: .visible) {
          Button("Discard changes", role: .destructive) { store.discardPreferenceChanges(); closeSheet() }
        }
        .onChange(of: store.scope) { _, _ in dismiss() }
        .signOutConfirmation(isPresented: $signOutConfirm, store: store, returnToWork: { if !saveFailed { closeSheet() } }) { closeSheet() }
        .sheet(isPresented: $choosingMain) { MainAssistantPicker().id(store.scope).appStore(store) }
        .confirmationDialog("Change the app server? Sign-out will revoke this device's session and notifications first.", isPresented: $changeServerConfirm, titleVisibility: .visible) {
          Button("Change server") { Task { await store.changeConnection(); if store.api == nil { closeSheet() } } }
        }
      }
    }
  }
  /// The web panel polls the shared computer every few seconds while open; Settings checks while it is shown.
  private func watchComputer() async {
    while !Task.isCancelled {
      await store.refreshComputer()
      do { try await Task.sleep(for: .seconds(10)) } catch { return }
    }
  }
  private var notificationPreferences: NotificationPreferences {
    preferences.notifications ?? NotificationPreferences(timezone: TimeZone.current.identifier, batchMinutes: 0)
  }
  private func settingsRow(_ title: String, icon: String, detail: String, status: Color? = nil) -> some View {
    HStack(spacing: 12) {
      Image(systemName: icon).foregroundStyle(Palette.accent).frame(width: settingsIconWidth)
        .overlay(alignment: .topTrailing) {
          if let status { Circle().fill(status).frame(width: 8, height: 8).offset(x: 3, y: -3).accessibilityHidden(true) }
        }
      VStack(alignment: .leading, spacing: 4) {
        Text(title).foregroundStyle(Color.primary)
        Text(detail).font(.caption).foregroundStyle(Palette.muted)
      }
    }.padding(.vertical, 4)
  }
  private var connection: some View {
    Form {
      Section {
        LabeledContent("Server", value: store.host)
        if let detail = store.bootstrap?.connection.detail { Text(detail).font(.footnote).foregroundStyle(Palette.secondaryText) }
        Button("Reconnect now") { Task { await store.reconnect() } }
        Button("Change server") { changeServerConfirm = true }
      }
    }.householdListBackground().navigationTitle("Connection").navigationBarTitleDisplayMode(.inline)
  }
  private func closeSheet() { if let close { close() } else { dismiss() } }
  private func toggleBiometricLock(_ enabled: Bool) {
    guard !securityBusy else { return }
    securityBusy = true
    securityError = nil
    let scope = store.scope
    Task {
      defer { securityBusy = false }
      let outcome = await biometricGate.setEnabled(enabled, for: scope)
      switch outcome {
      case .authenticated, .cancelled: break
      case .failed(let message), .unavailable(let message): securityError = message
      }
    }
  }
  private func toggleCriticalAlarms(_ enabled: Bool) {
    guard !securityBusy else { return }
    securityBusy = true
    securityError = nil
    let scope = store.scope
    Task {
      defer { securityBusy = false }
      let state = await criticalAlarms.setEnabled(enabled, for: scope)
      if enabled && state != .authorized {
        securityError = "Allow Alarms permission for WildBots in iOS Settings to enable critical alert alarms."
      }
    }
  }
  /// Retries the failed save. The chat style choices it held stay queued.
  private func enqueueSave() { store.queuePreferences(preferences, changed: []) }
  /// The form, for a control whose edits are queued as they happen. `changed` names the chat style choice it sets.
  private func edited(_ changed: Set<PreferenceChoice> = []) -> Binding<Preferences> {
    Binding(get: { form.shown }, set: { form.edit($0, changed: changed, store: store) })
  }
  private func update(_ change: (inout Preferences) -> Void) {
    var next = form.shown; change(&next); form.edit(next, store: store)
  }
  private func quietTime(start: Bool) -> Binding<Date> {
    Binding(get: {
      let value = (start ? preferences.notifications?.quietStart : preferences.notifications?.quietEnd) ?? (start ? "22:00" : "07:00")
      let parts = value.split(separator: ":").compactMap { Int($0) }
      var calendar = Calendar.current
      calendar.timeZone = TimeZone(identifier: notificationPreferences.timezone) ?? .current
      return calendar.date(from: DateComponents(year: 2026, month: 1, day: 1, hour: parts.first ?? 0, minute: parts.count > 1 ? parts[1] : 0)) ?? Date()
    }, set: { date in
      var calendar = Calendar.current
      calendar.timeZone = TimeZone(identifier: notificationPreferences.timezone) ?? .current
      let value = String(format: "%02d:%02d", calendar.component(.hour, from: date), calendar.component(.minute, from: date))
      var settings = notificationPreferences
      if start { settings.quietStart = value } else { settings.quietEnd = value }
      guard settings.quietStart != settings.quietEnd else { quietError = "Start and end times can't match."; return }
      quietError = nil
      update { $0.notifications = settings }
    })
  }
  private var bots: [Bot] { store.bootstrap?.bots ?? [] }
  /// One summary row instead of a switch per assistant; the list it opens is a single multi-select.
  private var followRow: some View {
    NavigationLink {
      FollowedAssistantsView(preferences: edited(), bots: bots)
    } label: {
      VStack(alignment: .leading, spacing: 4) {
        Text(HomeSummary.following(bots.filter { preferences.isFollowing($0.id) }.count))
        Text("Choose whose activity you want to follow").font(.caption).foregroundStyle(Palette.secondaryText)
      }
    }.accessibilityIdentifier("followedAssistants")
  }
  @ViewBuilder
  private func adaptivePicker<SelectionValue: Hashable, Content: View>(
    _ title: String,
    selection: Binding<SelectionValue>,
    @ViewBuilder content: () -> Content,
  ) -> some View {
    if typeSize.isAccessibilitySize {
      VStack(alignment: .leading, spacing: 4) {
        Text(title).fixedSize(horizontal: false, vertical: true)
        Picker(title, selection: selection, content: content)
          .labelsHidden()
          .accessibilityLabel(title)
      }
    } else {
      Picker(title, selection: selection, content: content)
    }
  }
  private var defaultPicker: some View {
    let selection = Binding<String>(
      get: { preferences.defaultBotId ?? "" },
      set: { value in update { $0.defaultBotId = value.isEmpty ? nil : value } })
    return adaptivePicker("Open by default", selection: selection) {
      Text("First assistant").tag("")
      ForEach(store.bootstrap?.bots ?? []) { bot in Text(bot.name).tag(bot.id) }
    }
  }
}

#if DEBUG
  struct AvatarSpecimenView: View {
    @State private var avatar = AvatarConfig()
    @State private var reduced = false
    @State private var matrixWidth: CGFloat = 353
    @ScaledMetric(relativeTo: .caption2) private var specimenLabel: CGFloat = 9
    /// The color each object and creature is shown in, as on the web specimen. In the app a shape
    /// takes the color already chosen, and a seasonal one its own.
    nonisolated private static let showcase: [AvatarShape: String] = {
      let shown: [AvatarShape: String] = [
        .cloud: "#00BCA6", .star: "#FF6700", .egg: "#F4F4F4", .shield: "#1084FE", .chat: "#9159FE",
        .lightbulb: "#FF9800", .mug: "#F4F4F4", .book: "#97683D", .camera: "#7A7A7A",
        .magnifier: "#1084FE", .controller: "#FF6700", .barbell: "#FF263C", .brain: "#FF309B",
        .rocket: "#7A7A7A", .palette: "#97683D", .paintBrush: "#1FBF68", .wateringCan: "#00BCA6",
        .sprout: "#1FBF68", .cactus: "#1FBF68", .witchHat: "#9159FE", .ghost: "#F4F4F4",
        .cat: "#FF9800", .bunny: "#FF309B", .bull: "#FF263C", .bear: "#97683D", .fox: "#FF6700",
        .owl: "#9159FE", .dino: "#1FBF68", .tars: "#7A7A7A", .rocky: "#97683D",
      ]
      return shown.merging(AvatarCatalog.seasonalColors) { $1 }
    }()
    nonisolated static func shown(_ shape: AvatarShape) -> AvatarConfig {
      let index = AvatarConfig.shapes.firstIndex(of: shape) ?? 0
      return AvatarConfig(shape: shape, color: showcase[shape] ?? AvatarConfig.colors[index % AvatarConfig.colors.count])
    }
    /// The web specimen's state matrix across every activity state.
    private let matrix: [(String, AvatarConfig)] = {
      func with(_ shape: AvatarShape, _ change: (inout AvatarConfig) -> Void = { _ in }) -> AvatarConfig {
        var avatar = AvatarSpecimenView.shown(shape)
        change(&avatar)
        return avatar
      }
      return [
        ("Blob", AvatarConfig()),
        ("Triangle", AvatarConfig(shape: .triangle, color: "#FF309B", eyes: .visor)),
        ("Drop", AvatarConfig(shape: .drop, color: "#97683D", accessory: .hat)),
        ("Hex", AvatarConfig(shape: .hex, color: "#9159FE", accessory: .glasses)),
        ("Sprout", with(.sprout)),
        ("Mug", with(.mug) { $0.eyes = .round }),
        ("Ghost", with(.ghost)),
        ("Cactus", with(.cactus) { $0.accessory = .hat }),
        ("Dino", with(.dino)),
        ("TARS", with(.tars)),
        ("Rocky", with(.rocky) { $0.accessory = .glasses }),
        ("Pumpkin", with(.pumpkin)),
        ("Duet Loop", AvatarConfig.wisp(
          variant: .loop, color: "#D97757", strokeStyle: .smooth, coreStyle: .solid,
          seed: 12, eyes: .plain, vibe: .lively)),
        ("Starlight Orbit", AvatarConfig.wisp(
          variant: .orbit, color: "#5B6CFF", inkColor: "#FAF9F5", strokeStyle: .smooth,
          coreStyle: .soft, seed: 42, eyes: .spark, vibe: .calm)),
        ("Portrait", AvatarConfig(mode: .portrait, shape: nil, origin: "uploaded")),
      ]
    }()
    var body: some View {
      ScrollView {
        // Lazy, so offscreen specimens stop their animation timelines.
        LazyVStack(spacing: 24) {
          Picker(
            "Mode",
            selection: Binding(
              get: { avatar.mode },
              set: { next in
                if next == .wisp && avatar.mode != .wisp {
                  avatar = AvatarConfig.wisp(
                    variant: .loop, color: "#D97757", strokeStyle: .smooth, coreStyle: .solid,
                    seed: 12, eyes: .plain, vibe: .lively)
                } else if next == .geometric && avatar.mode != .geometric {
                  avatar = AvatarConfig()
                } else {
                  avatar.mode = next
                }
              })
          ) {
            Text("Character").tag(AvatarMode.geometric)
            Text("Wisp").tag(AvatarMode.wisp)
            Text("Portrait").tag(AvatarMode.portrait)
          }.pickerStyle(.segmented)
          Toggle("Reduced motion", isOn: $reduced)
          LazyVGrid(columns: [GridItem(.adaptive(minimum: 120))], spacing: 24) {
            ForEach(ActivityState.allCases, id: \.self) { state in
              VStack(spacing: 8) {
                AvatarView(avatar: avatar, state: state, size: 100, forceReducedMotion: reduced)
                Text(state.label).font(.caption)
              }
            }
          }
          VStack(alignment: .leading, spacing: 12) {
            Text("State matrix").font(.headline)
            // One row per character, one column per state, sized to fit the width.
            let cell = min(64, max(28, (matrixWidth - 8 * 8) / 9))
            Grid(horizontalSpacing: 8, verticalSpacing: 12) {
              GridRow {
                ForEach(ActivityState.allCases, id: \.self) { state in
                  Text(state.label.replacingOccurrences(of: " ", with: "\n"))
                    .font(.system(size: specimenLabel)).foregroundStyle(Palette.secondaryText).lineLimit(3)
                    .minimumScaleFactor(0.5).multilineTextAlignment(.center).frame(width: cell)
                }
              }
              ForEach(matrix, id: \.0) { label, config in
                GridRow {
                  ForEach(ActivityState.allCases, id: \.self) { state in
                    AvatarView(
                      avatar: config, state: state, size: cell, name: label,
                      forceReducedMotion: reduced)
                  }
                }
              }
            }.frame(maxWidth: .infinity)
          }.onGeometryChange(for: CGFloat.self) { $0.size.width } action: { matrixWidth = $0 }
            .accessibilityElement(children: .contain).accessibilityIdentifier("avatarMatrix")
          // The picker's four groups, each shape in its showcase color. Tapping one previews it above.
          ForEach(AvatarCatalog.groups, id: \.id) { group in
            VStack(alignment: .leading, spacing: 12) {
              Text(group.label).font(.headline)
              LazyVGrid(columns: [GridItem(.adaptive(minimum: 72), spacing: 8)], spacing: 12) {
                ForEach(group.shapes, id: \.self) { shape in
                  Button {
                    avatar = Self.shown(shape)
                  } label: {
                    VStack(spacing: 4) {
                      AvatarView(avatar: Self.shown(shape), size: 56, name: shape.label, forceReducedMotion: reduced)
                      Text(shape.label).font(.caption2).foregroundStyle(Palette.secondaryText).lineLimit(1)
                    }
                  }.buttonStyle(.plain).accessibilityIdentifier("specimenShape.\(shape.rawValue)")
                }
              }
            }.accessibilityElement(children: .contain).accessibilityIdentifier("specimenGroup.\(group.id)")
          }
        }.padding(20)
      }.navigationTitle("Avatar specimen")
    }
  }
#endif

/// A settings switch with a line of detail. Tapping the words flips it as the switch does, and
/// VoiceOver hears one control: the title, then the detail as its hint. The switch itself keeps
/// its own small frame, as SwiftUI does not pass taps on a Toggle's label through in a list.
struct SettingsSwitchRow: View {
  var title: String
  var detail: String
  @Binding var isOn: Bool
  var identifier: String
  var disabled = false
  @Environment(\.isEnabled) private var enabled
  var body: some View {
    HStack {
      VStack(alignment: .leading, spacing: 4) {
        Text(title)
        Text(detail).font(.caption).foregroundStyle(Palette.secondaryText)
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      .contentShape(Rectangle())
      .onTapGesture { if enabled && !disabled { isOn.toggle() } }
      .accessibilityHidden(true)
      Toggle(title, isOn: $isOn)
        .labelsHidden().fixedSize().disabled(disabled)
        .accessibilityHint(detail)
        .accessibilityIdentifier(identifier)
    }
  }
}

/// The save state in the navigation bar: a spinner while saving, a warning when a save failed, and
/// nothing otherwise, at a fixed size so the bar never reflows.
struct SaveStatusIndicator: View {
  var saving: Bool
  var failed: Bool
  var body: some View {
    ZStack {
      if saving {
        ProgressView().controlSize(.small)
      } else if failed {
        Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(Palette.danger)
      }
    }
    .frame(width: 28, height: 28)
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(saving ? "Saving…" : failed ? "Settings not saved" : "")
    .accessibilityHidden(!saving && !failed)
    .accessibilityIdentifier("settingsSaveStatus")
  }
}
