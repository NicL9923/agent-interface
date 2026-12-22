import SwiftUI

/// The member's main assistant and its check-ins, mirroring src/shared/main-assistant.ts. Only a
/// member's own personal assistant can be one, so its check-ins stay private to them.
struct CheckInSettings: Codable, Equatable {
  var enabled: Bool
  /// Whole hours between check-ins, 1 to 4.
  var everyHours: Int
  /// The IANA timezone the main assistant reads as night, when it stays silent.
  var timezone: String
  /// Whether check-ins may act while nobody is watching. Older servers omit it.
  var allowUnattendedActions: Bool? = nil
}

struct MorningBriefSettings: Codable, Equatable {
  var enabled: Bool
  /// 24-hour local HH:MM delivery time (e.g. "07:30").
  var timeOfDay: String
  /// Named IANA timezone for daily scheduling.
  var timezone: String
  /// Whether the brief may act while nobody is watching. Older servers omit it.
  var allowUnattendedActions: Bool? = nil
}

/// The wording for letting work act while nobody watches, shared with routines and the web.
enum UnattendedCopy {
  static let label = "Let this routine sign in and make changes"
  static let help = "It can fill saved passwords and use connected tools that change things while nobody is watching. When off, it can only read them. Anything it reads, such as a stranger's email, could try to steer it."
}

enum MainAssistant {
  static let hours = 1...4
  static let defaultHours = 2
  static let defaultMorningBriefTime = "07:30"
  static func dateForClockTime(_ value: String) -> Date {
    let parts = value.split(separator: ":").compactMap { Int($0) }
    var comps = Calendar.current.dateComponents([.year, .month, .day], from: Date())
    comps.hour = parts.count == 2 ? parts[0] : 7
    comps.minute = parts.count == 2 ? parts[1] : 30
    return Calendar.current.date(from: comps) ?? Date()
  }
  static func clockTime(from date: Date) -> String {
    let comps = Calendar.current.dateComponents([.hour, .minute], from: date)
    return String(format: "%02d:%02d", comps.hour ?? 7, comps.minute ?? 30)
  }
  static func eligible(_ bot: Bot, userId: String) -> Bool { !bot.shared && bot.ownerId == userId }
  /// Whether it can be chosen as the main one. A topic channel belongs to a main assistant, so it is left
  /// out, though one already chosen keeps working.
  static func candidate(_ bot: Bot, userId: String) -> Bool { eligible(bot, userId: userId) && bot.topicChannel != true }
  /// Why an assistant can't be this member's main one, or nil when it can.
  static func ineligibleReason(_ bot: Bot, userId: String) -> String? {
    if eligible(bot, userId: userId) { return nil }
    if bot.shared { return "Shared with the household. Check-ins stay private only on your own personal assistant." }
    return "Visible to the whole household because it has no recorded owner."
  }
  static func frequencyLabel(_ hours: Int) -> String { hours == 1 ? "Every hour" : "Every \(hours) hours" }
  /// Minutes between runs from an interval schedule, such as the check-in's "every 2h", or nil for any other schedule.
  static func scheduleMinutes(_ schedule: String) -> Int? {
    let pattern = /^(?:every\s+)?(\d+)\s*(m|min|minutes?|h|hr|hours?)$/.ignoresCase()
    guard let match = schedule.trimmingCharacters(in: .whitespaces).wholeMatch(of: pattern), let count = Int(match.1) else { return nil }
    return count * (match.2.lowercased().hasPrefix("h") ? 60 : 1)
  }
  /// The assistant a handoff names, for "Open <name>'s chat": its target, or the sender of one this
  /// chat received. Only assistants on this person's home resolve; never a fan-out or the open chat.
  static func exchangePartner(target: String?, incomingName: String?, bots: [Bot], currentBotId: String) -> Bot? {
    guard let name = incomingName ?? target else { return nil }
    var wanted = name.trimmingCharacters(in: .whitespaces).lowercased()
    if wanted.hasPrefix("@") { wanted.removeFirst() }
    guard !wanted.isEmpty else { return nil }
    let bot = bots.first { $0.id.lowercased() == wanted } ?? bots.first { $0.name.trimmingCharacters(in: .whitespaces).lowercased() == wanted }
    return bot?.id == currentBotId ? nil : bot
  }
}

/// What leaving the current main assistant turns off or moves, as `consequences` in src/app/main-change.tsx.
struct MainChangeEffects: Identifiable, Equatable {
  var previous: Bot
  /// Nil when the person stops using a main assistant.
  var next: Bot?
  var checkIns: CheckInSettings?
  var morningBrief: MorningBriefSettings?
  /// The names of the previous main assistant's topic channels, which move back to the list.
  var channels: [String]
  var id: String { previous.id + ">" + (next?.id ?? "") }

  /// Nil when the change turns nothing off, so it needs no confirmation.
  init?(bootstrap: Bootstrap, botId: String?) {
    guard let previous = bootstrap.preferences.mainAssistant(bootstrap.bots), previous.id != botId else { return nil }
    self.previous = previous
    next = bootstrap.bots.first { $0.id == botId }
    checkIns = bootstrap.preferences.checkIns.flatMap { $0.enabled ? $0 : nil }
    morningBrief = bootstrap.preferences.morningBrief.flatMap { $0.enabled ? $0 : nil }
    channels = (bootstrap.channels ?? []).filter { $0.parentBotId == previous.id }
      .compactMap { channel in bootstrap.bots.first { $0.id == channel.botId }?.name }
    if checkIns == nil && morningBrief == nil && channels.isEmpty { return nil }
  }
  var title: String {
    next.map { "Make \($0.name) your main assistant?" } ?? "Stop using \(previous.name) as your main assistant?"
  }
  var confirmLabel: String { next == nil ? "Stop using" : "Switch" }
}

/// Which of the previous main assistant's features stay on with the new one.
struct MainKeep: Equatable {
  var checkIns = true
  var morningBrief = true
}

extension Preferences {
  /// The main assistant, when it is still on this person's home.
  func mainAssistant(_ bots: [Bot]) -> Bot? { mainBotId.flatMap { id in bots.first { $0.id == id } } }
}

/// Clearing is an explicit null, never a missing field, so the server can tell it from an older client.
struct MainChoice: Encodable {
  var botId: String?
  func encode(to encoder: Encoder) throws {
    var container = encoder.container(keyedBy: CodingKeys.self)
    try container.encode(botId, forKey: .botId)
  }
  enum CodingKeys: String, CodingKey { case botId }
}

extension AppStore {
  var mainAssistant: Bot? { bootstrap.flatMap { $0.preferences.mainAssistant($0.bots) } }
  /// What making `botId` the main assistant, or clearing it with nil, would turn off.
  func mainChangeEffects(_ botId: String?) -> MainChangeEffects? {
    bootstrap.flatMap { MainChangeEffects(bootstrap: $0, botId: botId) }
  }
  /// Makes an assistant the main one, or clears it with nil. Throws the server's reason it couldn't.
  /// `effects` are what the person confirmed turning off; the server turns both off for a new main
  /// assistant, so the ones they chose to keep are turned back on as they were, except the permission to
  /// act alone, which was given to the previous assistant only.
  func setMainAssistant(_ botId: String?, effects: MainChangeEffects? = nil, keep: MainKeep = MainKeep()) async throws {
    guard let api else { return }
    let currentGeneration = generation
    let saved: Preferences
    do {
      saved = try await savingPreferences { try await api.write("/preferences/main", MainChoice(botId: botId), method: "PUT") }
    } catch let failure as APIError where failure.code == "main_topic_channel" {
      // This roster did not yet know it was a topic channel, so it is read again to leave it out.
      await refreshBootstrap()
      throw failure
    }
    guard currentGeneration == generation else { return }
    bootstrap?.preferences = saved
    guard let effects, let next = effects.next else { return }
    var failed: [String] = []
    if var checkIns = effects.checkIns, keep.checkIns {
      checkIns.allowUnattendedActions = nil
      do { try await saveCheckIns(checkIns) } catch { failed.append("check-ins") }
    }
    if var brief = effects.morningBrief, keep.morningBrief {
      brief.allowUnattendedActions = nil
      do { try await saveMorningBrief(brief) } catch { failed.append("the morning brief") }
    }
    if !failed.isEmpty {
      throw APIError(message: "\(next.name) is now your main assistant, but \(failed.joined(separator: " and ")) didn't turn back on. Turn \(failed.count > 1 ? "them" : "that") on from \(next.name)'s details.", status: 0)
    }
  }
  /// Turns check-ins on or off, or changes how often, keeping the other setting.
  func setCheckIns(enabled: Bool? = nil, everyHours: Int? = nil, allowUnattendedActions: Bool? = nil) async throws {
    let current = bootstrap?.preferences.checkIns
    try await saveCheckIns(CheckInSettings(enabled: enabled ?? current?.enabled ?? false,
      everyHours: everyHours ?? current?.everyHours ?? MainAssistant.defaultHours, timezone: TimeZone.current.identifier,
      allowUnattendedActions: allowUnattendedActions))
  }
  private func saveCheckIns(_ body: CheckInSettings) async throws {
    guard let api else { return }
    let currentGeneration = generation
    let saved: Preferences = try await savingPreferences { try await api.write("/preferences/check-ins", body, method: "PUT") }
    if currentGeneration == generation { bootstrap?.preferences = saved }
  }
  /// Turns Morning brief on or off, or changes its daily HH:MM delivery time.
  func setMorningBrief(enabled: Bool? = nil, timeOfDay: String? = nil, allowUnattendedActions: Bool? = nil) async throws {
    let current = bootstrap?.preferences.morningBrief
    try await saveMorningBrief(MorningBriefSettings(
      enabled: enabled ?? current?.enabled ?? false,
      timeOfDay: timeOfDay ?? current?.timeOfDay ?? MainAssistant.defaultMorningBriefTime,
      timezone: TimeZone.current.identifier, allowUnattendedActions: allowUnattendedActions))
  }
  private func saveMorningBrief(_ body: MorningBriefSettings) async throws {
    guard let api else { return }
    let currentGeneration = generation
    let saved: Preferences = try await savingPreferences { try await api.write("/preferences/morning-brief", body, method: "PUT") }
    if currentGeneration == generation { bootstrap?.preferences = saved }
  }
  func dismissMainSuggestion() {
    guard var preferences = homePreferences else { return }
    preferences.mainSuggestionDismissed = true
    queuePreferences(preferences)
  }
}

/// Home's suggestion to choose a main assistant, until it is dismissed.
struct MainSuggestionCard: View {
  var choose: () -> Void
  @Environment(AppStore.self) private var store
  @Environment(\.colorScheme) private var scheme
  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      (Text("Choose a main assistant: ").bold() + Text("it checks in on what's coming up and hands work to your other assistants."))
        .font(.subheadline).fixedSize(horizontal: false, vertical: true)
      // Stacked once the labels no longer fit side by side, so large text never breaks a word.
      ViewThatFits(in: .horizontal) {
        HStack(spacing: 10) { actions }
        VStack(alignment: .leading, spacing: 10) { actions }
      }
    }.padding(14).frame(maxWidth: .infinity, alignment: .leading)
      .background(Palette.accentSoft.opacity(0.45), in: RoundedRectangle(cornerRadius: 16))
      .overlay(RoundedRectangle(cornerRadius: 16).strokeBorder(Palette.accent.opacity(0.35), style: StrokeStyle(lineWidth: 1, dash: [5, 4])))
      .accessibilityElement(children: .contain).accessibilityIdentifier("mainSuggestion")
  }
  @ViewBuilder private var actions: some View {
    Button("Choose", action: choose).buttonStyle(.borderedProminent).tint(Palette.accent).foregroundStyle(Palette.onAccent).accessibilityIdentifier("chooseMain")
    Button("Not now") { store.dismissMainSuggestion() }.buttonStyle(.bordered).accessibilityIdentifier("dismissMainSuggestion")
  }
}

/// Choosing a main assistant: the member's own personal ones, and why each other one can't be.
struct MainAssistantPicker: View {
  @State private var creating = false
  @State private var converting: Bot?
  @State private var selectedID: String?
  @AccessibilityFocusState private var focusedID: String?
  @Environment(AppStore.self) private var store
  @Environment(\.dismiss) private var dismiss
  @State private var busy: String?
  @State private var failure: String?
  @State private var asking: MainChangeEffects?
  var body: some View {
    let bots = store.bootstrap?.bots ?? []
    let userId = store.bootstrap?.user.id ?? ""
    let currentID = store.bootstrap?.preferences.mainBotId
    // The current one leads, then the one just created here.
    let rank = { (bot: Bot) in bot.id == currentID ? 2 : bot.id == selectedID ? 1 : 0 }
    let own = bots.filter {
      MainAssistant.candidate($0, userId: userId) || $0.id == currentID && MainAssistant.eligible($0, userId: userId)
    }.sorted { rank($0) > rank($1) }
    let others = bots.filter { $0.topicChannel != true && !MainAssistant.eligible($0, userId: userId) }
    NavigationStack {
      List {
        Section {
          Button {
            failure = store.assistantSetupBlock
            if failure == nil { creating = true }
          } label: {
            Label("Create a personal assistant", systemImage: "plus").fixedSize(horizontal: false, vertical: true)
          }.buttonStyle(.accentProminent).disabled(busy != nil).accessibilityIdentifier("createPersonal")
          Text("Your main assistant helps coordinate work across chats. Only you can open its chat. Check-ins are optional and off by default.")
            .font(.footnote).foregroundStyle(Palette.muted)
          ForEach(own) { bot in
            row(bot, note: selectedID == bot.id ? "Selected for setup" : bot.description ?? "Your personal assistant") {
              if bot.id == currentID {
                Label("Current", systemImage: "checkmark").font(.subheadline.weight(.semibold)).foregroundStyle(Palette.accent)
                  .frame(minHeight: 44).accessibilityIdentifier("currentMain.\(bot.id)")
              } else {
                Button(busy == bot.id ? "Saving…" : "Make main") { choose(bot) }.buttonStyle(.borderedProminent).tint(Palette.accent).foregroundStyle(Palette.onAccent)
                  .accessibilityAddTraits(selectedID == bot.id ? .isSelected : [])
                  .accessibilityFocused($focusedID, equals: bot.id)
                  .disabled(busy != nil).accessibilityIdentifier("makeMain.\(bot.id)")
              }
            }
          }
        } header: { Text("Your personal assistants") }
        if !others.isEmpty {
          Section {
            DisclosureGroup("Make a shared assistant personal") {
              Text("Others in your household will lose access to that assistant and its conversation. Review sharing in settings before confirming.")
                .font(.footnote).foregroundStyle(Palette.muted)
              ForEach(others) { bot in
                row(bot, note: MainAssistant.ineligibleReason(bot, userId: userId) ?? "") {
                  Button("Make it personal") { converting = bot }.buttonStyle(.bordered)
                    .disabled(busy != nil).accessibilityIdentifier("makePersonal.\(bot.id)")
                }
              }
            }
          }
        }
        if let failure { Section { Text(failure).foregroundStyle(Palette.danger) } }
      }.householdListBackground().navigationTitle("Choose a main assistant").navigationBarTitleDisplayMode(.inline)
        .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } } }
    }.accessibilityIdentifier("mainPicker")
      .sheet(isPresented: $creating, onDismiss: { focusedID = selectedID }) {
        BotSettingsView(bot: nil, close: { creating = false }, onPersonalCreated: { selectedID = $0 }).appStore(store)
      }
      .sheet(item: $converting) { bot in
        BotSettingsView(bot: bot, close: { converting = nil }).appStore(store)
      }
      .mainChangeConfirmation($asking) { effects, keep in apply(effects.next?.id, effects: effects, keep: keep) }
  }
  private func row(_ bot: Bot, note: String, @ViewBuilder action: () -> some View) -> some View {
    HStack(spacing: 12) {
      AvatarView(avatar: bot.avatar ?? AvatarConfig(), state: .idle, size: 40, name: bot.name, forceReducedMotion: true).accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 2) {
        Text(bot.name).font(.body.weight(.semibold))
        Text(note).font(.footnote).foregroundStyle(Palette.muted).fixedSize(horizontal: false, vertical: true)
        action()
      }.frame(maxWidth: .infinity, alignment: .leading)
    }
  }
  private func choose(_ bot: Bot) {
    failure = nil
    if let effects = store.mainChangeEffects(bot.id) { asking = effects } else { apply(bot.id) }
  }
  private func apply(_ botId: String?, effects: MainChangeEffects? = nil, keep: MainKeep = MainKeep()) {
    busy = botId; failure = nil
    Task {
      defer { busy = nil }
      do { try await store.setMainAssistant(botId, effects: effects, keep: keep); dismiss() } catch { failure = error.localizedDescription }
    }
  }
}

extension View {
  /// Says what a change of main assistant turns off and waits for a yes, the only way the app changes
  /// or clears the main assistant when something would turn off. `confirmed` runs after the sheet closes.
  func mainChangeConfirmation(
    _ effects: Binding<MainChangeEffects?>, confirmed: @escaping (MainChangeEffects, MainKeep) -> Void
  ) -> some View {
    modifier(MainChangeConfirmation(effects: effects, confirmed: confirmed))
  }
}

private struct MainChangeConfirmation: ViewModifier {
  @Binding var effects: MainChangeEffects?
  var confirmed: (MainChangeEffects, MainKeep) -> Void
  @Environment(AppStore.self) private var store
  @State private var answer: (effects: MainChangeEffects, keep: MainKeep)?
  func body(content: Content) -> some View {
    content.sheet(item: $effects, onDismiss: {
      guard let answer else { return }
      self.answer = nil
      confirmed(answer.effects, answer.keep)
    }) { asking in
      MainChangeSheet(effects: asking) { keep in
        answer = keep.map { (asking, $0) }
        effects = nil
      }.appStore(store)
    }
  }
}

private struct MainChangeSheet: View {
  var effects: MainChangeEffects
  /// The keep-on choices, or nil to leave the main assistant as it is.
  var finish: (MainKeep?) -> Void
  @State private var keep = MainKeep()
  var body: some View {
    NavigationStack {
      List {
        Section {
          Text(effects.title).font(.title3.weight(.bold)).fixedSize(horizontal: false, vertical: true)
            .accessibilityAddTraits(.isHeader).accessibilityIdentifier("mainChangeTitle")
          if effects.checkIns != nil || effects.morningBrief != nil {
            VStack(alignment: .leading, spacing: 6) {
              Text("This turns off:")
              if effects.checkIns != nil { bullet("Check-ins from \(effects.previous.name)") }
              if let brief = effects.morningBrief {
                bullet("\(effects.previous.name)'s morning brief at \(MainAssistant.dateForClockTime(brief.timeOfDay).formatted(date: .omitted, time: .shortened))")
              }
            }.fixedSize(horizontal: false, vertical: true).accessibilityElement(children: .combine).accessibilityIdentifier("mainChangeTurnsOff")
          }
          if !effects.channels.isEmpty {
            Text("\(effects.previous.name)'s channels move from Channels to your list of assistants: \(effects.channels.joined(separator: ", ")). Nothing is deleted.")
              .fixedSize(horizontal: false, vertical: true)
          }
        }
        if let next = effects.next, effects.checkIns != nil || effects.morningBrief != nil {
          Section {
            if effects.checkIns != nil {
              Toggle("Keep check-ins on with \(next.name)", isOn: $keep.checkIns).accessibilityIdentifier("keepCheckIns")
            }
            if effects.morningBrief != nil {
              Toggle("Keep the morning brief on with \(next.name)", isOn: $keep.morningBrief).accessibilityIdentifier("keepMorningBrief")
            }
          }
        }
      }.householdListBackground().navigationBarTitleDisplayMode(.inline)
        // Pinned below the list, so the answer is on screen at any text size.
        .safeAreaInset(edge: .bottom) {
          Button { finish(keep) } label: {
            Text(effects.confirmLabel).frame(maxWidth: .infinity, minHeight: 44)
          }.buttonStyle(.accentProminent).accessibilityIdentifier("confirmMainChange")
            .padding(.horizontal, 16).padding(.vertical, 8).background(.bar)
        }
        .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { finish(nil) }.accessibilityIdentifier("cancelMainChange") } }
    }.accessibilityIdentifier("mainChangeSheet")
  }
  private func bullet(_ text: String) -> some View {
    HStack(alignment: .firstTextBaseline, spacing: 6) { Text("•").accessibilityHidden(true); Text(text) }
  }
}

/// A time being picked. A wheel reports every hour and minute it passes, so one save waits until it
/// rests, or until the screen closes.
@MainActor @Observable final class PickedTime {
  /// Chosen here and not yet answered by the server. Nil shows the server's time.
  private(set) var value: String?
  @ObservationIgnored private var waiting: Task<Void, Never>?
  @ObservationIgnored private var saving: Task<Void, Never>?
  @ObservationIgnored private var send: ((String) async -> Void)?
  static let rest: Duration = .seconds(1)

  func choose(_ time: String, after delay: Duration = rest, send: @escaping (String) async -> Void) {
    value = time
    self.send = send
    waiting?.cancel()
    waiting = Task {
      // The wheel's resting time, not a poll.
      try? await Task.sleep(for: delay)
      if !Task.isCancelled { flush() }
    }
  }
  /// Sends the latest choice now, after any save still on its way, and returns that save.
  @discardableResult func flush() -> Task<Void, Never>? {
    waiting?.cancel(); waiting = nil
    guard let time = value, let send else { return saving }
    self.send = nil
    let earlier = saving
    let task = Task {
      await earlier?.value
      await send(time)
      // A later choice waits for its own save.
      if value == time && self.send == nil { value = nil }
    }
    saving = task
    return task
  }
  /// Hands over a choice not yet sent, for another change to the same settings to carry, once any save on
  /// its way has landed. Two saves at once could leave the older one in force.
  func take() async -> String? {
    waiting?.cancel(); waiting = nil
    let unsent = send == nil ? nil : value
    send = nil
    await saving?.value
    value = nil
    return unsent
  }
}

/// In an assistant's details: Make main, and on the main assistant, "Check in with me" and how often.
struct MainAssistantSection: View {
  var bot: Bot
  @Environment(AppStore.self) private var store
  @State private var busy = false
  @State private var failure: String?
  @State private var asking: MainChangeEffects?
  @State private var briefTime = PickedTime()
  var body: some View {
    let preferences = store.bootstrap?.preferences
    let isMain = preferences?.mainBotId == bot.id
    let checkIns = preferences?.checkIns
    let morningBrief = preferences?.morningBrief
    let on = isMain && checkIns?.enabled == true
    let briefOn = isMain && morningBrief?.enabled == true
    let canCheckIn = isMain && store.bootstrap?[capability: .routines]?.supported == true
    Section {
      Button {
        let next = isMain ? nil : bot.id
        if let effects = store.mainChangeEffects(next) { asking = effects }
        else { run { try await store.setMainAssistant(next) } }
      } label: {
        LabeledContent {
          if isMain { Text("Stop using").foregroundStyle(Palette.accent) }
        } label: {
          Label(isMain ? "Main assistant" : "Make main assistant", systemImage: isMain ? "star.fill" : "star")
        }
      }.disabled(busy || !store.homeCanOrganize).accessibilityValue(isMain ? "On" : "Off")
        .accessibilityHint(isMain ? "Stops it being your main assistant" : "Makes this your main assistant")
        .accessibilityIdentifier("profileMain")
        // On this row alone: a modifier on the section would present once per row.
        .mainChangeConfirmation($asking) { effects, keep in
          run { try await store.setMainAssistant(effects.next?.id, effects: effects, keep: keep) }
        }
      if canCheckIn {
        Toggle("Check in with me", isOn: Binding(get: { on }, set: { value in run { try await store.setCheckIns(enabled: value) } }))
          .disabled(busy || !store.homeCanOrganize).accessibilityIdentifier("checkIns")
        if on {
          Picker("How often", selection: Binding(get: { checkIns?.everyHours ?? MainAssistant.defaultHours },
            set: { hours in run { try await store.setCheckIns(enabled: true, everyHours: hours) } })) {
            ForEach(Array(MainAssistant.hours), id: \.self) { Text(MainAssistant.frequencyLabel($0)).tag($0) }
          }.disabled(busy || !store.homeCanOrganize).accessibilityIdentifier("checkInFrequency")
          unattended(checkIns?.allowUnattendedActions, id: "checkInsUnattended") { try await store.setCheckIns(enabled: true, allowUnattendedActions: $0) }
        }
        Toggle("Morning brief", isOn: Binding(get: { briefOn }, set: { value in
          run { try await store.setMorningBrief(enabled: value, timeOfDay: await briefTime.take()) }
        }))
          .disabled(busy || !store.homeCanOrganize).accessibilityIdentifier("morningBrief")
        if briefOn {
          DatePicker(
            "Delivery time",
            selection: Binding(
              get: { MainAssistant.dateForClockTime(briefTime.value ?? morningBrief?.timeOfDay ?? MainAssistant.defaultMorningBriefTime) },
              set: { date in briefTime.choose(MainAssistant.clockTime(from: date), send: saveBriefTime) }),
            displayedComponents: .hourAndMinute
          ).disabled(busy || !store.homeCanOrganize).accessibilityIdentifier("morningBriefTime")
            // Leaving before the wheel rests still saves.
            .onDisappear { briefTime.flush() }
          unattended(morningBrief?.allowUnattendedActions, id: "morningBriefUnattended") { allow in
            try await store.setMorningBrief(enabled: true, timeOfDay: await briefTime.take(), allowUnattendedActions: allow)
          }
        }
      }
    } footer: {
      if let failure { Text(failure).foregroundStyle(Palette.danger) }
      else if canCheckIn { Text("\(bot.name) looks over your calendar, email and tasks and messages you only when something needs you. Quiet overnight.").foregroundStyle(Palette.muted) }
    }
  }
  /// Shown only when the server reports the setting.
  @ViewBuilder private func unattended(_ value: Bool?, id: String, set: @escaping (Bool) async throws -> Void) -> some View {
    if let value {
      Toggle(isOn: Binding(get: { value }, set: { allow in run { try await set(allow) } })) {
        VStack(alignment: .leading, spacing: 4) {
          Text(UnattendedCopy.label)
          Text(UnattendedCopy.help).font(.footnote).foregroundStyle(Palette.muted)
        }
      }.disabled(busy || !store.homeCanOrganize).accessibilityIdentifier(id)
    }
  }
  /// Saves only while this is still the main assistant with the brief on, for the same account.
  private var saveBriefTime: (String) async -> Void {
    let scope = store.scope, botId = bot.id
    return { time in
      guard store.scope == scope, store.bootstrap?.preferences.mainBotId == botId,
        store.bootstrap?.preferences.morningBrief?.enabled == true
      else { return }
      failure = nil
      do { try await store.setMorningBrief(enabled: true, timeOfDay: time) } catch { failure = error.localizedDescription }
    }
  }
  private func run(_ work: @escaping () async throws -> Void) {
    busy = true; failure = nil
    Task { defer { busy = false }; do { try await work() } catch { failure = error.localizedDescription } }
  }
}
