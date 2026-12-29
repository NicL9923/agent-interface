import SwiftUI

/// Pure fencing rules for `RoutineAdvancedFields.load()`, kept apart so unit tests can verify
/// that errors or cancellation never mark choices loaded and cross-scope snapshots are dropped.
enum RoutineAdvancedLoadRules {
  static func shouldPublishSnapshot(startedScope: String?, currentScope: String?, cancelled: Bool) -> Bool {
    !cancelled && startedScope == currentScope
  }

  static func isLoaded(errors: [String], startedScope: String?, currentScope: String?, cancelled: Bool) -> Bool {
    errors.isEmpty && !cancelled && startedScope == currentScope
  }
}

enum RoutineSettingsActions {
  @MainActor
  static func setEnabled(_ enabled: Bool, for routineId: String, api: APIClient, store: AppStore) async throws {
    let _: EmptyResponse = try await store.confirmingIfAsked {
      try await api.write(
        "/routines/\(APIClient.component(routineId))/state",
        ["enabled": enabled],
        method: "PATCH"
      )
    }
  }
}

// Automation (routines) section for `BotSettingsView`.
extension BotSettingsView {
  var automationPage: some View {
    Form {
      routineList.disabled(busy || !detailLoaded)
    }.householdListBackground().accessibilityIdentifier("settings.automation")
      .task(id: currentClientId) { await loadRoutines() }
  }

  func routinePresentations(_ content: some View) -> some View {
    content
      .confirmationDialog(
        "Delete \(deletingRoutine?.name ?? "this routine")?",
        isPresented: Binding(get: { deletingRoutine != nil }, set: { if !$0 { deletingRoutine = nil } }),
        titleVisibility: .visible, presenting: deletingRoutine
      ) { routine in
        Button("Delete routine", role: .destructive) {
          action {
            let startedScope = store.scope
            guard let api = store.api else { return }
            try await api.delete("/routines/\(APIClient.component(routine.id))")
            guard store.scope == startedScope, store.api === api else { return }
            await loadRoutines()
          }
        }
      }
      .sheet(item: $editingRoutine) { routine in
        RoutineEditor(routine: routine, onSaved: { Task { await loadRoutines() } }).appStore(store)
      }
      .sheet(isPresented: $addingRoutine) {
        if let bot {
          RoutineEditor(routine: .empty(botId: bot.id), onSaved: { Task { await loadRoutines() } })
            .appStore(store)
        }
      }
  }

  @ViewBuilder var routineList: some View {
    Section {
      unavailable(.routines)
      Text("Routines keep working when you are away. Choose notification recipients explicitly.")
        .font(.footnote).foregroundStyle(Palette.muted)
    } header: { settingsHeader("Routines") }
    if let bot {
      if !templates.isEmpty {
        Section("Routine recipes") {
          ForEach(templates) { template in
            Button {
              editingRoutine = Routine(id: "", botId: bot.id, name: template.name, prompt: template.prompt, schedule: template.schedule, enabled: false, recipientIds: [store.bootstrap?.user.id].compactMap { $0 }, roomIds: [], contextFrom: ["self"])
            } label: {
              VStack(alignment: .leading, spacing: 2) {
                Text(template.name).font(.headline)
                Text(template.description).font(.caption).foregroundStyle(Palette.muted)
              }
            }.disabled(!store.supports(.routines) || !store.householdReachable).accessibilityIdentifier("routineTemplate.\(template.id)")
          }
        }
      }
      ForEach(routines) { routine in
        if routine.isManaged {
          // Server-managed main-assistant routine (check-ins or morning brief): changed only in the assistant's details.
          Section(routine.name) {
            LabeledContent("Schedule") {
              if routine.isCheckIn {
                Text(MainAssistant.scheduleMinutes(routine.schedule).map { MainAssistant.frequencyLabel(max(1, $0 / 60)) } ?? routine.schedule).foregroundStyle(Palette.muted)
              } else {
                Text(routine.scheduleLabel).font(.subheadline).foregroundStyle(Palette.muted)
              }
            }
            Text(
              routine.isMorningBrief
                ? "Morning brief for your main assistant. Change its schedule or turn it off in \(bot.name)'s details."
                : "Check-ins for your main assistant. Change how often, or turn them off, in \(bot.name)'s details."
            ).font(.footnote).foregroundStyle(Palette.muted)
          }.accessibilityIdentifier(routine.isMorningBrief ? "morningBriefRoutine" : "checkInRoutine")
        } else {
          Section(routine.name) {
            LabeledContent("Schedule") {
              let label = routine.timezone.flatMap { $0.isEmpty ? nil : "\(routine.scheduleLabel) (\($0))" } ?? routine.scheduleLabel
              Text(label).font(.subheadline).foregroundStyle(Palette.muted)
            }
            LabeledContent("Status") {
              if routine.enabled { Text("Active").foregroundStyle(Palette.muted) }
              else {
                Text("Paused").font(.subheadline.weight(.semibold)).foregroundStyle(Palette.muted)
                  .padding(.horizontal, 8).padding(.vertical, 2)
                  .overlay(Capsule().strokeBorder(Palette.line))
              }
            }
            if routine.enabled, let next = routine.nextRunAt {
              LabeledContent("Next run") {
                Text(routine.timezone.map { SchedulePreview.runLabel(next, timezone: $0) } ?? When.format(next, inline: true, relative: false))
                  .foregroundStyle(Palette.muted)
              }
            }
            if let rooms = RoutineRooms.names(routine.roomIds, catalog: store.groupCatalog) { LabeledContent("Posts in") { Text(rooms).foregroundStyle(Palette.muted) } }
            if let script = routine.script, !script.isEmpty {
              VStack(alignment: .leading, spacing: 2) {
                Text("Runs script").font(.subheadline)
                Text(script).font(.subheadline.monospaced())
                if let owner = routine.scriptOwner { Text(owner).font(.footnote).foregroundStyle(Palette.muted) }
              }
              .accessibilityElement(children: .combine)
              .accessibilityIdentifier("routine.script.\(routine.id)")
            }
            Text(routine.prompt).font(.body).lineLimit(6)
            RoutineEnhancements(routine: routine, disabled: !store.supports(.routines), onRun: loadRoutines)
            Button(routine.enabled ? "Pause" : "Resume") {
              action {
                guard let api = store.api else { return }
                let startedScope = store.scope
                try await RoutineSettingsActions.setEnabled(!routine.enabled, for: routine.id, api: api, store: store)
                guard store.scope == startedScope, store.api === api else { return }
                await loadRoutines()
              }
            }
            Button("Edit") { editingRoutine = routine }
            Button(danger: "Delete") { deletingRoutine = routine }
          }
        }
      }
      Section {
        Button("Add routine") { addingRoutine = true }.disabled(
          !store.supports(.routines) || !store.householdReachable)
      }
      if routines.isEmpty && store.supports(.routines) {
        Section { Text("No routines for \(bot.name).") }
      }
    }
  }

  func loadRoutines() async {
    guard let bot, let api = store.api, store.supports(.routines) else { return }
    let startedScope = store.scope
    do {
      let all: [Routine] = try await api.get("/routines")
      guard !Task.isCancelled, store.scope == startedScope, store.api === api else { return }
      store.publishRoutinesSnapshot(all)
      routines = all.filter { $0.botId == bot.id }
      let loadedTemplates: [RoutineTemplate] = try await api.get("/routines/templates")
      guard !Task.isCancelled, store.scope == startedScope, store.api === api else { return }
      templates = loadedTemplates
    } catch is CancellationError {} catch {
      if !Task.isCancelled, store.scope == startedScope, store.api === api {
        self.error = error.localizedDescription
      }
    }
  }
}

enum RoutineEditorRules {
  /// True when any field the routine editor can change differs from the routine it opened with.
  static func isDirty(current: Routine, initial: Routine) -> Bool {
    snapshot(current) != snapshot(initial)
  }

  private struct Snapshot: Equatable {
    var name: String
    var prompt: String
    var schedule: String
    var timezone: String
    var enabled: Bool
    var allowUnattendedActions: Bool
    var recipientIds: [String]
    var roomIds: [String]?
    var noAgent: Bool
    var script: String
    var provider: String
    var model: String
    var skills: [String]
    var contextFrom: [String]
    var quietHours: RoutineQuietHours?
    var missedPolicy: String
  }

  private static func snapshot(_ routine: Routine) -> Snapshot {
    Snapshot(
      name: routine.name,
      prompt: routine.prompt,
      schedule: routine.schedule,
      timezone: routine.timezone ?? "",
      enabled: routine.enabled,
      allowUnattendedActions: routine.allowUnattendedActions == true,
      recipientIds: (routine.recipientIds ?? []).sorted(),
      roomIds: routine.roomIds?.sorted(),
      noAgent: routine.noAgent == true,
      script: routine.script ?? "",
      provider: routine.provider ?? "",
      model: routine.model ?? "",
      skills: (routine.skills ?? []).sorted(),
      contextFrom: (routine.contextFrom ?? []).sorted(),
      quietHours: routine.quietHours,
      missedPolicy: routine.missedPolicy ?? ""
    )
  }
}

struct RoutineEditor: View {
  @State var routine: Routine
  var onSaved: () -> Void
  @Environment(AppStore.self) private var store
  @Environment(\.dismiss) private var dismiss
  @State private var busy = false
  @State private var error: String?
  @State private var deleteConfirm = false
  @State private var discardConfirm = false
  @State private var preview = RoutinePreviewLoader()
  @State private var schedule: RoutineSchedule
  @State private var createAttempt: RoutineCreateAttempt?
  private let initialRoutine: Routine
  private let wasEnabled: Bool
  init(routine: Routine, onSaved: @escaping () -> Void) {
    _routine = State(initialValue: routine)
    self.onSaved = onSaved
    _schedule = State(initialValue: RoutineSchedule(routine.schedule))
    initialRoutine = routine
    wasEnabled = !routine.id.isEmpty && routine.enabled
  }
  private var dirty: Bool {
    RoutineEditorRules.isDirty(current: routine, initial: initialRoutine)
  }
  private var schedulePreviewValid: Bool {
    preview.result(for: RoutineScheduleRequest(routine)) != nil
  }
  var body: some View {
    NavigationStack {
      Form {
        if let error { Section { ErrorBanner(message: error, dismiss: { self.error = nil }) } }
        Section {
          HintField("Name", text: $routine.name)
            .onChange(of: routine.name) { _, v in if !Utf16Limit.fits(v, RoutineLimits.name) { routine.name = Utf16Limit.clip(v, to: RoutineLimits.name) } }
          HintField("Instructions", text: $routine.prompt, axis: .vertical).lineLimit(4...12)
        } header: { Text("Routine") } footer: {
          if let limit = SettingsLimits.message("Instructions are", count: routine.prompt.utf16.count, limit: RoutineLimits.prompt) {
            Text(limit).foregroundStyle(!Utf16Limit.fits(routine.prompt, RoutineLimits.prompt) ? Palette.danger : Palette.muted)
              .accessibilityIdentifier("routinePromptLimit")
          }
        }
        Section("Schedule") {
          scheduleFields
          Toggle("Run on schedule", isOn: $routine.enabled)
          RoutineSchedulePreview(request: RoutineScheduleRequest(routine), enabled: routine.enabled, loader: preview)
        }
        Section {
          Toggle(
            UnattendedCopy.label,
            isOn: Binding(
              get: { routine.allowUnattendedActions == true },
              set: { routine.allowUnattendedActions = $0 })
          ).accessibilityIdentifier("routine.unattended")
        } footer: {
          Text(
            "\(UnattendedCopy.help) For a shared assistant, only a household administrator can turn this on, and changes by anyone else turn it off."
          )
        }
        // Simple presentation keeps saved overrides on the routine and sends them back unchanged.
        if store.bootstrap?.preferences.presentation == "advanced" { Section { RoutineAdvancedFields(routine: $routine) } }
        Section {
          ForEach(recipients) { user in
            Toggle(
              user.name,
              isOn: Binding(
                get: { routine.recipientIds?.contains(user.id) == true },
                set: { selected in
                  var ids = routine.recipientIds ?? []
                  if selected { ids.append(user.id) } else { ids.removeAll { $0 == user.id } }
                  routine.recipientIds = ids
                }))
          }
        } header: {
          Text("Notify these household members")
        } footer: {
          Text(
            "No selected recipients means no completion notification. Routine results remain in the assistant conversation."
          )
        }
        if RoutineRooms.shown(routine.roomIds, catalog: store.groupCatalog, choices: roomChoices) {
          Section {
            ForEach(roomChoices) { room in
              Toggle(room.name, isOn: Binding(
                get: { routine.roomIds?.contains(room.id) == true },
                set: { selected in
                  var ids = routine.roomIds ?? []
                  if selected { if !ids.contains(room.id) { ids.append(room.id) } } else { ids.removeAll { $0 == room.id } }
                  routine.roomIds = ids
                }))
            }
          } header: {
            Text("Also post results in these group chats")
          } footer: {
            Text("Results appear in the group as a message from this routine. Assistants answer it only when it @mentions them.")
          }
        }
        if !routine.id.isEmpty {
          Section { Button(danger: "Delete routine") { deleteConfirm = true }.disabled(busy) }
        }
      }.accessibilityIdentifier("routineEditorForm").disabled(busy).navigationTitle(routine.id.isEmpty ? "New routine" : "Edit routine")
        .navigationBarTitleDisplayMode(.inline)
        .onChange(of: schedule.expression) { _, expression in
          if let expression { routine.schedule = expression }
        }
        .task(id: RoutineScheduleRequest(routine)) {
          await preview.load(RoutineScheduleRequest(routine), store: store, debounce: true)
        }
        // Home keeps the room catalog; read it here when the editor opens before home has.
        .task { if store.groupCatalog == nil { await store.refreshGroups() } }
        .toolbar {
          ToolbarItem(placement: .cancellationAction) {
            Button("Cancel") {
              if dirty { discardConfirm = true } else { dismiss() }
            }.disabled(busy)
          }
          ToolbarItem(placement: .confirmationAction) {
            Button(busy ? "Saving…" : routine.saveLabel(wasEnabled: wasEnabled)) { save() }.disabled(
              busy || !store.householdReachable
                || routine.name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                || !hasPayload
                || routine.noAgent == true && (routine.script ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                || routine.schedule.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                || !Utf16Limit.fits(routine.prompt, RoutineLimits.prompt) || !schedulePreviewValid)
          }
        }
        .confirmationDialog(
          "Delete this routine?", isPresented: $deleteConfirm, titleVisibility: .visible
        ) {
          Button("Delete routine", role: .destructive) { deleteRoutine() }
        }
        .sheet(isPresented: $discardConfirm) {
          let item = SettingsConfirmation.discard
          AssistantConfirmationSheet(
            title: item.title,
            message: item.message,
            acceptLabel: item.acceptLabel,
            keepLabel: item.keepLabel,
            destructive: item.destructive,
            accept: {
              discardConfirm = false
              dismiss()
            },
            keep: { discardConfirm = false }
          )
        }
    }
    .interactiveDismissDisabled(dirty || busy)
  }
  @ViewBuilder private var scheduleFields: some View {
    Picker("Repeat", selection: $schedule.frequency) {
      ForEach(RoutineSchedule.Frequency.allCases, id: \.self) { Text($0.rawValue).tag($0) }
    }
    if schedule.frequency == .custom {
      HintField("Schedule", hint: "Cron, interval (every 30m), or ISO time", text: $routine.schedule)
        .textInputAutocapitalization(.never).autocorrectionDisabled()
        .onChange(of: routine.schedule) { _, v in if !Utf16Limit.fits(v, RoutineLimits.schedule) { routine.schedule = Utf16Limit.clip(v, to: RoutineLimits.schedule) } }
    } else if schedule.frequency == .weekly || schedule.frequency == .daily || schedule.frequency == .weekdays {
      if schedule.frequency == .weekly {
        Picker("Day", selection: $schedule.day) {
          ForEach(RoutineSchedule.days.indices, id: \.self) { Text(RoutineSchedule.days[$0]).tag($0) }
        }
      }
      DatePicker("Time", selection: $schedule.clock, displayedComponents: .hourAndMinute)
        .environment(\.timeZone, .gmt)
      Text(routine.scheduleLabel).font(.headline)
    }
    HintField("Timezone (optional), e.g. America/Chicago", text: Binding(
      get: { routine.timezone ?? "" },
      set: {
        let trimmed = $0.trimmingCharacters(in: .whitespacesAndNewlines)
        routine.timezone = trimmed.isEmpty ? nil : trimmed
      }
    ))
    .textInputAutocapitalization(.never)
    .autocorrectionDisabled()
    .accessibilityIdentifier("routine.timezone")
  }
  private var recipients: [Member] {
    let household = store.bootstrap?.household ?? []
    return store.bootstrap?.bots.first { $0.id == routine.botId }?.routineRecipients(household) ?? household
  }
  private var roomChoices: [GroupRoom] {
    GroupActivity.routineRoomChoices(store.groupCatalog, bot: store.bootstrap?.bots.first { $0.id == routine.botId }, bots: store.bootstrap?.bots ?? [])
  }
  private var hasPayload: Bool {
    !routine.prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      || !(routine.script ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      || !(routine.skills ?? []).isEmpty
  }
  private func deleteRoutine() {
    guard !busy, let api = store.api else { return }
    let startedScope = store.scope
    let targetId = routine.id
    busy = true
    error = nil
    Task {
      defer { busy = false }
      do {
        try await api.delete("/routines/\(APIClient.component(targetId))")
        guard store.scope == startedScope, store.api === api else { return }
        onSaved()
        dismiss()
      } catch {
        if store.scope == startedScope, store.api === api { self.error = error.localizedDescription }
      }
    }
  }
  private func save() {
    guard !busy else { return }
    guard schedulePreviewValid else {
      error = "Preview the schedule before saving this routine."
      return
    }
    guard let api = store.api else { return }
    let startedScope = store.scope
    busy = true
    error = nil
    var value = routine
    value.recipientIds = Array(Set(value.recipientIds?.filter { id in recipients.contains { $0.id == id } } ?? [])).sorted()
    value.roomIds = RoutineRooms.saved(value.roomIds, catalog: store.groupCatalog, choices: roomChoices)
    let isCreate = routine.id.isEmpty
    let payloadKey: String? = isCreate ? RoutineCreateAttempt.key(for: value) : nil
    let requestId: String? = {
      guard isCreate, let payloadKey else { return nil }
      if let existing = createAttempt, existing.payloadKey == payloadKey {
        return existing.requestId
      }
      let fresh = UUID().uuidString.lowercased()
      createAttempt = RoutineCreateAttempt(requestId: fresh, payloadKey: payloadKey)
      return fresh
    }()
    Task {
      defer { busy = false }
      do {
        let _: Routine = try await store.confirmingIfAsked {
          if let requestId {
            return try await api.write(
              "/routines",
              RoutineCreatePayload(routine: value, requestId: requestId),
              method: "POST"
            )
          }
          return try await api.write(
            "/routines/\(APIClient.component(routine.id))",
            value,
            method: "PUT"
          )
        }
        guard store.scope == startedScope, store.api === api else { return }
        createAttempt = nil
        onSaved()
        dismiss()
      } catch {
        guard store.scope == startedScope, store.api === api else { return }
        if let failure = error as? APIError {
          if failure.code == "routine_request_deleted" || failure.code == "routine_request_conflict" {
            createAttempt = nil
          } else if failure.code == "routine_conflict" {
            // Refresh the list behind the sheet. Keep this draft and its original revision.
            onSaved()
          }
        }
        self.error = error.localizedDescription
      }
    }
  }
}

/// Stable client request ID retained across uncertain retries of the same routine creation payload.
struct RoutineCreateAttempt: Equatable {
  var requestId: String
  var payloadKey: String

  static func key(for routine: Routine) -> String {
    var routine = routine
    routine.recipientIds = (routine.recipientIds ?? []).sorted()
    routine.roomIds = (routine.roomIds ?? []).sorted()
    routine.skills = (routine.skills ?? []).sorted()
    routine.contextFrom = (routine.contextFrom ?? []).sorted()
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys]
    guard let data = try? encoder.encode(routine), let text = String(data: data, encoding: .utf8) else {
      return "\(routine.botId)|\(routine.name)|\(routine.schedule)|\(routine.prompt)"
    }
    return text
  }
}

private struct RoutineCreatePayload: Encodable {
  var routine: Routine
  var requestId: String

  private enum ExtraKeys: String, CodingKey {
    case requestId
  }

  func encode(to encoder: Encoder) throws {
    try routine.encode(to: encoder)
    var container = encoder.container(keyedBy: ExtraKeys.self)
    try container.encode(requestId, forKey: .requestId)
  }
}

/// Where a routine posts besides its assistant's chat, as the web's routine editor decides it.
enum RoutineRooms {
  /// The editor offers rooms only when the runtime can post in them and the server said where this routine posts.
  static func shown(_ roomIds: [String]?, catalog: GroupCatalog?, choices: [GroupRoom]) -> Bool {
    guard catalog?.routineDelivery == true, let roomIds else { return false }
    return !choices.isEmpty || !roomIds.isEmpty
  }
  /// The rooms a save sends: the chosen ones still offered, or nil (leave them unchanged) when none were shown.
  static func saved(_ roomIds: [String]?, catalog: GroupCatalog?, choices: [GroupRoom]) -> [String]? {
    guard shown(roomIds, catalog: catalog, choices: choices), let roomIds else { return nil }
    return roomIds.filter { id in choices.contains { $0.id == id } }
  }
  /// "Weekend plans, Barn crew", or nil when the routine posts in no room this person can name.
  static func names(_ roomIds: [String]?, catalog: GroupCatalog?) -> String? {
    let names = (roomIds ?? []).compactMap { id in catalog?.rooms.first { $0.id == id }?.name }
    return names.isEmpty ? nil : names.joined(separator: ", ")
  }
}

/// Per-routine overrides. Collapsed by default; catalogs never seed a model pin.
private struct RoutineAdvancedFields: View {
  @Binding var routine: Routine
  @Environment(AppStore.self) private var store
  @State private var expanded = false
  @State private var skills: [CapabilityItem] = []
  @State private var sources: [Routine] = []
  @State private var providers: [ModelProviderInfo] = []
  @State private var loading = false
  @State private var loaded = false
  @State private var errors: [String] = []
  private var selectedProvider: ModelProviderInfo? { providers.first { $0.matches(routine.provider) } }
  var body: some View {
    DisclosureGroup("Advanced", isExpanded: $expanded) {
      Text("Overrides apply only to this routine. Saved settings stay in place unless you change them.")
        .font(.caption).foregroundStyle(Palette.secondaryText)
      if loading { ProgressView("Loading advanced choices") }
      ForEach(errors, id: \.self) { message in
        Text(message).foregroundStyle(Palette.danger).accessibilityAddTraits(.updatesFrequently)
      }
      if !errors.isEmpty { Button("Retry advanced choices") { Task { await load() } } }
      Toggle("Run the script without a model", isOn: Binding(
        get: { routine.noAgent == true }, set: { routine.noAgent = $0 }))
        .accessibilityIdentifier("routine.runScriptWithoutModel")
      HintField("Profile script, e.g. reports/morning.py", text: Binding(
        get: { routine.script ?? "" }, set: { let v = Utf16Limit.clip($0, to: RoutineLimits.script); routine.script = v.isEmpty ? nil : v }))
        .textInputAutocapitalization(.never).autocorrectionDisabled()
      Text("Use an existing file in this assistant's scripts directory. With a model, its output becomes context. This option skips the model for script execution. Delivery to WildBots Bot Chat starts a separate model turn. Shell commands are not supported. Only a household administrator can save or turn on a routine with a script.")
        .font(.caption).foregroundStyle(Palette.secondaryText)
      if routine.noAgent == true && (routine.script ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        Text("Script-only routines require a profile script.").foregroundStyle(Palette.danger)
      }
      agentFields.disabled(routine.noAgent == true)
      scheduleAndQuietHoursFields
    }
    .task(id: "\(expanded)|\(store.scope ?? "")") { if expanded && !loaded { await load() } }
  }
  private var quietTimeZone: TimeZone {
    routine.timezone.flatMap(TimeZone.init(identifier:)) ?? .current
  }
  private func quietTime(start: Bool) -> Binding<Date> {
    Binding(
      get: {
        let value = (start ? routine.quietHours?.start : routine.quietHours?.end) ?? (start ? "22:00" : "07:00")
        let parts = value.split(separator: ":").compactMap { Int($0) }
        var calendar = Calendar.current
        calendar.timeZone = quietTimeZone
        return calendar.date(from: DateComponents(year: 2026, month: 1, day: 1, hour: parts.first ?? 0, minute: parts.count > 1 ? parts[1] : 0)) ?? Date()
      },
      set: { date in
        var calendar = Calendar.current
        calendar.timeZone = quietTimeZone
        let value = String(format: "%02d:%02d", calendar.component(.hour, from: date), calendar.component(.minute, from: date))
        var hours = routine.quietHours ?? RoutineQuietHours(start: "22:00", end: "07:00")
        if start { hours.start = value } else { hours.end = value }
        routine.quietHours = hours
      }
    )
  }
  @ViewBuilder private var scheduleAndQuietHoursFields: some View {
    Text("Schedule & quiet hours").font(.headline)
    Toggle("Quiet hours", isOn: Binding(
      get: { routine.quietHours != nil },
      set: { enabled in
        routine.quietHours = enabled ? RoutineQuietHours(start: "22:00", end: "07:00") : nil
      }
    ))
    .accessibilityIdentifier("routine.quietHours")
    if routine.quietHours != nil {
      DatePicker("Quiet hours start", selection: quietTime(start: true), displayedComponents: .hourAndMinute)
        .environment(\.timeZone, quietTimeZone)
      DatePicker("Quiet hours end", selection: quietTime(start: false), displayedComponents: .hourAndMinute)
        .environment(\.timeZone, quietTimeZone)
    }
    Picker("If a scheduled run is missed", selection: Binding(
      get: { routine.missedPolicy ?? "" },
      set: { routine.missedPolicy = $0.isEmpty ? nil : $0 }
    )) {
      Text("Server default (skip)").tag("")
      Text("Skip missed run").tag("skip")
      Text("Run once when back online").tag("run_once")
    }
    .accessibilityIdentifier("routine.missedPolicy")
  }
  @ViewBuilder private var agentFields: some View {
    if routine.noAgent == true {
      Text("Model settings are kept and are used when this option is turned off.").font(.caption).foregroundStyle(Palette.secondaryText)
    }
    Picker("Provider", selection: Binding(
      get: { routine.provider ?? "" },
      set: { routine.provider = $0.isEmpty ? nil : $0; routine.model = nil })) {
      Text("Use assistant provider").tag("")
      if let provider = routine.provider, selectedProvider == nil || selectedProvider?.id != provider {
        Text("\(provider) (saved)").tag(provider)
      }
      ForEach(providers) { provider in
        Text(provider.name + (provider.authenticated == false ? " (disconnected)" : ""))
          .tag(provider.id).disabled(provider.authenticated == false)
      }
    }
    Picker("Model", selection: Binding(
      get: { routine.model ?? "" }, set: { routine.model = $0.isEmpty ? nil : $0 })) {
      Text("Use assistant model").tag("")
      if let model = routine.model, selectedProvider?.models.contains(where: { $0.id == model }) != true {
        Text("\(ModelNames.format(model)) (saved)").tag(model)
      }
      ForEach(selectedProvider?.models ?? []) { model in
        Text(model.name + (model.available ? "" : " (unavailable)"))
          .tag(model.id).disabled(!model.available)
      }
    }.disabled(selectedProvider == nil)
    Button("Use assistant model and provider") { routine.model = nil; routine.provider = nil }
    if loaded && providers.isEmpty { Text("No providers reported. Existing pins are preserved.").font(.caption) }
    Text("Skills to load").font(.headline)
    if loaded && skills.isEmpty { Text("No skills reported for this assistant.").font(.caption) }
    ForEach(choiceIDs(skills, selected: routine.skills ?? []), id: \.self) { id in
      Toggle(choiceName(skills, id: id), isOn: Binding(
        get: { routine.skills?.contains(id) == true },
        set: { routine.skills = toggled(routine.skills ?? [], id: id, selected: $0) }))
    }
    Text("Context from previous runs").font(.headline)
    Toggle("Include this routine's previous result", isOn: contextBinding("self"))
    Text("Include the latest result from other routines for this assistant. This does not change when they run.")
      .font(.caption).foregroundStyle(Palette.secondaryText)
    if loaded && sources.isEmpty { Text("No other routines for this assistant.").font(.caption) }
    ForEach(sources) { source in Toggle(source.name, isOn: contextBinding(source.id)) }
    ForEach((routine.contextFrom ?? []).filter { ref in ref != "self" && !sources.contains { $0.id == ref } }, id: \.self) { ref in
      Toggle("\(ref) (saved, unavailable)", isOn: contextBinding(ref))
    }
  }
  private func contextBinding(_ id: String) -> Binding<Bool> {
    Binding(get: { routine.contextFrom?.contains(id) == true },
      set: { routine.contextFrom = toggled(routine.contextFrom ?? [], id: id, selected: $0) })
  }
  private func toggled(_ values: [String], id: String, selected: Bool) -> [String] {
    selected ? (values.contains(id) ? values : values + [id]) : values.filter { $0 != id }
  }
  private func choiceIDs(_ choices: [CapabilityItem], selected: [String]) -> [String] {
    choices.map(\.id) + selected.filter { id in !choices.contains { $0.id == id } }
  }
  private func choiceName(_ choices: [CapabilityItem], id: String) -> String {
    choices.first { $0.id == id }?.name ?? "\(id) (saved, unavailable)"
  }
  @MainActor private func load() async {
    guard let api = store.api, !loading else { return }
    let startedScope = store.scope
    loading = true
    errors = []
    defer { loading = false }
    let path = "/bots/\(APIClient.component(routine.botId))"
    do {
      let fetched: [CapabilityItem] = try await api.get("\(path)/skills")
      if !Task.isCancelled && store.scope == startedScope && store.api === api { skills = fetched }
    } catch is CancellationError { return } catch {
      if store.scope == startedScope && store.api === api {
        errors.append("Could not load skills. \(error.localizedDescription)")
      }
    }
    do {
      let catalog: ModelCatalog = try await api.get("/models?botId=\(APIClient.component(routine.botId))")
      if !Task.isCancelled && store.scope == startedScope && store.api === api { providers = catalog.providers }
    } catch is CancellationError { return } catch {
      if store.scope == startedScope && store.api === api {
        errors.append("Could not load models. \(error.localizedDescription)")
      }
    }
    do {
      let all: [Routine] = try await api.get("/routines")
      if RoutineAdvancedLoadRules.shouldPublishSnapshot(
        startedScope: startedScope, currentScope: store.scope, cancelled: Task.isCancelled
      ), store.api === api {
        store.publishRoutinesSnapshot(all)
        sources = all.filter { $0.botId == routine.botId && $0.id != routine.id }
      }
    } catch is CancellationError { return } catch {
      if store.scope == startedScope && store.api === api {
        errors.append("Could not load context sources. \(error.localizedDescription)")
      }
    }
    if RoutineAdvancedLoadRules.isLoaded(
      errors: errors, startedScope: startedScope, currentScope: store.scope, cancelled: Task.isCancelled
    ), store.api === api {
      loaded = true
    }
  }
}
