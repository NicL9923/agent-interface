import SwiftUI

struct ReminderPerson: Decodable, Equatable, Identifiable { var id: String; var name: String }
/// One alert at an exact time, as `/api/reminders` returns it.
struct Reminder: Decodable, Equatable, Identifiable {
  var id: String
  var text: String
  var at: String
  /// scheduled, due, done or cancelled.
  var state: String
  var recipient: ReminderPerson
  var creator: ReminderPerson
}
struct ReminderList: Decodable, Equatable {
  var you: String
  var members: [ReminderPerson]
  var reminders: [Reminder]
}
struct ReminderResponse: Decodable { var reminder: Reminder }
struct NewReminderBody: Encodable, Equatable { var text: String; var at: String; var recipientId: String? }
private struct SnoozeBody: Encodable { var at: String }
private struct NoBody: Encodable {}

/// The web's src/shared/reminders.ts choices and TodayReminders wording.
enum ReminderRules {
  static let textMax = 500
  enum Snooze: CaseIterable, Identifiable {
    case tenMinutes, hour, tomorrow
    var id: Self { self }
    var label: String {
      switch self {
      case .tenMinutes: "10 minutes"
      case .hour: "1 hour"
      case .tomorrow: "Tomorrow 9 AM"
      }
    }
    func until(_ now: Date, calendar: Calendar = .current) -> Date {
      switch self {
      case .tenMinutes: return now.addingTimeInterval(10 * 60)
      case .hour: return now.addingTimeInterval(60 * 60)
      case .tomorrow:
        let next = calendar.date(byAdding: .day, value: 1, to: now) ?? now.addingTimeInterval(86_400)
        return calendar.date(bySettingHour: 9, minute: 0, second: 0, of: next) ?? next
      }
    }
  }
  /// When it alerts and who it is between, from the viewer's side.
  static func detail(_ reminder: Reminder, you: String, when: String) -> String {
    var words = (reminder.state == "due" ? "Due " : "") + when
    if reminder.recipient.id != you { words += " · for \(reminder.recipient.name)" }
    else if reminder.creator.id != you { words += " · from \(reminder.creator.name)" }
    return words
  }
}

/// Today's reminders and the actions on them, kept by TodayView so the list survives its reloads.
@MainActor @Observable final class TodayRemindersModel {
  struct Undo: Equatable { var id: String; var message: String }
  private(set) var list: ReminderList?
  var error: String?
  private(set) var busy = false
  private(set) var undo: Undo?
  var adding = false
  private var scope: String?

  private var failure: Binding<String?> { Binding(get: { self.error }, set: { self.error = $0 }) }

  func load(_ store: AppStore) async {
    guard let current = store.scope else { return }
    if scope != current { scope = current; list = nil; error = nil; undo = nil; adding = false }
    // A failed refresh keeps the list already shown, so only a first read reports its failure.
    var unreported: String?
    let report = list == nil ? failure : Binding(get: { unreported }, set: { unreported = $0 })
    let value: ReminderList? = await store.run(error: report, current: { store.scope == current }) {
      try await $0.api.get("/reminders")
    }
    if let value {
      if list != value { list = value }
      if error != nil { error = nil }
    }
  }

  /// One change at a time, then the list as the server now has it.
  @discardableResult
  private func change<Body: Encodable>(_ store: AppStore, _ path: String, _ body: Body) async -> Bool {
    guard !busy else { return false }
    busy = true
    defer { busy = false }
    error = nil
    let done: ReminderResponse? = await store.run(error: failure) { try await $0.api.write(path, body) }
    guard done != nil else { return false }
    await load(store)
    return true
  }
  private func path(_ id: String, _ action: String) -> String { "/reminders/\(APIClient.component(id))/\(action)" }

  func finish(_ store: AppStore, _ reminder: Reminder, cancel: Bool) async {
    guard await change(store, path(reminder.id, cancel ? "cancel" : "done"), NoBody()) else { return }
    undo = Undo(id: reminder.id, message: "\(cancel ? "Cancelled" : "Done"): \(reminder.text)")
  }
  func restore(_ store: AppStore) async {
    guard let undo else { return }
    if await change(store, path(undo.id, "restore"), NoBody()) { self.undo = nil }
  }
  func snooze(_ store: AppStore, _ reminder: Reminder, _ choice: ReminderRules.Snooze, now: Date = Date()) async {
    await change(store, path(reminder.id, "snooze"), SnoozeBody(at: ServerDate.string(choice.until(now))))
  }
  func add(_ store: AppStore, _ body: NewReminderBody) async -> Bool {
    await change(store, "/reminders", body)
  }
}

struct TodayRemindersSection: View {
  var model: TodayRemindersModel
  @Environment(AppStore.self) private var store
  @Environment(\.colorScheme) private var scheme

  var body: some View {
    Section {
      if let error = model.error { ErrorBanner(message: error) }
      if let undo = model.undo {
        ViewThatFits(in: .horizontal) {
          HStack { Text(undo.message); Spacer(); undoButton }
          VStack(alignment: .leading) { Text(undo.message); undoButton }
        }.font(.subheadline).listRowBackground(Palette.raised(scheme))
      }
      if let list = model.list {
        if list.reminders.isEmpty {
          Text("No upcoming reminders.").font(.subheadline).foregroundStyle(Palette.muted)
            .listRowBackground(Color.clear)
        }
        ForEach(list.reminders) { reminder in
          row(reminder, you: list.you).listRowBackground(Palette.raised(scheme))
        }
      }
      Button("New reminder", systemImage: "plus") { model.adding = true }
        .frame(minHeight: 44).disabled(model.list == nil).accessibilityIdentifier("newReminder")
        .listRowBackground(Color.clear)
    } header: {
      Text("Reminders").font(.headline).textCase(nil).foregroundStyle(.primary).accessibilityAddTraits(.isHeader)
    }
  }

  private var undoButton: some View {
    Button("Undo") { Task { await model.restore(store) } }
      .buttonStyle(.borderless).frame(minHeight: 44).disabled(model.busy).accessibilityIdentifier("reminderUndo")
  }

  private func row(_ reminder: Reminder, you: String) -> some View {
    let mine = reminder.recipient.id == you
    return VStack(alignment: .leading, spacing: 6) {
      Text(reminder.text).font(.body.weight(.semibold))
      Text(ReminderRules.detail(reminder, you: you, when: When.format(reminder.at, relative: false)))
        .font(.footnote).foregroundStyle(reminder.state == "due" ? Palette.attention : Palette.muted)
      ViewThatFits(in: .horizontal) {
        HStack(spacing: 20) { actions(reminder, mine: mine) }
        VStack(alignment: .leading, spacing: 4) { actions(reminder, mine: mine) }
      }.buttonStyle(.borderless).disabled(model.busy)
    }.padding(.vertical, 4).accessibilityIdentifier("today.reminder." + reminder.id)
  }

  @ViewBuilder private func actions(_ reminder: Reminder, mine: Bool) -> some View {
    if mine {
      Button { Task { await model.finish(store, reminder, cancel: false) } } label: { label("Done") }
        .accessibilityLabel("Done: \(reminder.text)")
      Menu {
        ForEach(ReminderRules.Snooze.allCases) { choice in
          Button(choice.label) { Task { await model.snooze(store, reminder, choice) } }
        }
      } label: { label("Snooze") }
        .accessibilityLabel("Snooze: \(reminder.text)")
    }
    Button(role: .destructive) { Task { await model.finish(store, reminder, cancel: true) } } label: { label("Cancel").modifier(DangerInk()) }
      .accessibilityLabel("Cancel reminder: \(reminder.text)")
  }
  /// A 44-point target, as every phone control.
  private func label(_ title: String) -> some View {
    Text(title).frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
  }
}

struct NewReminderForm: View {
  var model: TodayRemindersModel
  @Environment(AppStore.self) private var store
  @Environment(\.dismiss) private var dismiss
  @State private var text = ""
  @State private var date = Date().addingTimeInterval(60 * 60)
  @State private var recipient = ""

  private var trimmed: String { text.trimmingCharacters(in: .whitespacesAndNewlines) }

  var body: some View {
    NavigationStack {
      Form {
        if let error = model.error { ErrorBanner(message: error) }
        TextField(hint: "Remind about", text: $text, axis: .vertical).lineLimit(1...6)
          .accessibilityIdentifier("reminderText")
        DatePicker("Date and time", selection: $date, in: Date()..., displayedComponents: [.date, .hourAndMinute])
          .accessibilityIdentifier("reminderDate")
        if let list = model.list, list.members.count > 1 {
          Picker("For", selection: $recipient) {
            ForEach(list.members) { member in Text(member.id == list.you ? "Me" : member.name).tag(member.id) }
          }.accessibilityIdentifier("reminderRecipient")
        }
        if trimmed.utf16.count > ReminderRules.textMax {
          Text("Use up to \(ReminderRules.textMax) characters.").foregroundStyle(Palette.secondaryText)
        }
      }
      .disabled(model.busy).navigationTitle("New reminder").navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() }.disabled(model.busy) }
        ToolbarItem(placement: .confirmationAction) {
          Button("Add") { Task { await save() } }
            .disabled(trimmed.isEmpty || trimmed.utf16.count > ReminderRules.textMax || model.busy)
            .accessibilityIdentifier("saveReminder")
        }
      }
    }
    .interactiveDismissDisabled(model.busy)
    .onAppear { model.error = nil; if recipient.isEmpty { recipient = model.list?.you ?? "" } }
  }

  private func save() async {
    // The picker shows minutes, so the seconds it carries are dropped.
    let minute = Calendar.current.dateInterval(of: .minute, for: date)?.start ?? date
    let other = recipient == model.list?.you || recipient.isEmpty ? nil : recipient
    if await model.add(store, NewReminderBody(text: trimmed, at: ServerDate.string(minute), recipientId: other)) {
      dismiss()
    }
  }
}

extension View {
  /// One presentation host for the form: a Section's rows would each present their own.
  func todayReminderSheet(_ model: TodayRemindersModel, store: AppStore) -> some View {
    @Bindable var model = model
    return sheet(isPresented: $model.adding) { NewReminderForm(model: model).appStore(store) }
  }
}
