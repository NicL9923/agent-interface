import SwiftUI

/// The web's src/shared/tasks.ts field limits.
enum TaskLimits {
  static let titleMax = 200
  static let notesMax = 10_000
  static let feedbackMax = 4_000
}

struct TodayNativeTask: Decodable, Identifiable, Equatable {
  var id: String
  var botId: String
  var botName: String?
  var title: String
  var notes: String?
  var summary: String?
  var status: String
  var revision: Int?
  var sourceMessageId: String?
  var delivery: String?
  var deliverySender: String?
  var followUpAt: String?

  var followUp: Date? { followUpAt.flatMap(ServerDate.parse) }
  var needsDecision: Bool { awaitingDelivery || replyLabel != nil }

  var awaitingDelivery: Bool { delivery != nil && delivery != "accepted" }
  var label: String {
    if awaitingDelivery { return delivery == "failed" ? "Delivery failed" : "Delivery unconfirmed" }
    switch status {
    case "working": return "Open"
    case "needs_input": return "Needs input"
    case "ready_for_review": return "Ready for review"
    case "done": return "Done"
    default: return status.replacingOccurrences(of: "_", with: " ")
    }
  }
  var replyLabel: String? {
    if awaitingDelivery { return nil }
    if status == "needs_input" { return "Reply" }
    if status == "ready_for_review" { return "Request changes" }
    return nil
  }
  var path: String { "/tasks/" + APIClient.component(id) }
}

struct TaskCounts: Decodable {
  let open: Int
  let completed: Int
  let due: Int
  let decisions: Int
}

struct TrackedTaskList: Decodable {
  var tasks: [TodayNativeTask]
  var nextOffset: Int?

  /// A poll reloads all visible pages. A task that moved between reads gets just one row.
  @MainActor func expanded(in context: RequestContext, completed: Bool, pages: Int) async throws -> Self {
    var result = self
    var ids = Set(tasks.map(\.id))
    for _ in 0..<pages {
      guard let offset = result.nextOffset else { break }
      try context.checkCurrent()
      let status = completed ? "done" : "open"
      let page: Self = try await context.api.get("/tasks?status=\(status)&offset=\(offset)")
      result.tasks += page.tasks.filter { ids.insert($0.id).inserted }
      result.nextOffset = page.nextOffset
    }
    return result
  }
}
struct TrackedTaskResponse: Decodable { var task: TodayNativeTask }

struct TaskChange: Encodable {
  var revision: Int
  var title: String?
  var notes: String?
  var status: String?
  var notify: Bool?
  var feedback: String?
  var retryDelivery: Bool?
  var reopen: Bool?
  var resume: Bool?

  static func reply(_ text: String, revision: Int) -> Self {
    Self(revision: revision, status: "working", notify: true, feedback: text)
  }
}

/// A separate PATCH keeps unrelated edits from clearing a follow-up. Clear must send JSON null.
struct TaskFollowUp: Encodable {
  var revision: Int
  var date: Date?

  enum CodingKeys: CodingKey { case revision, followUpAt }
  func encode(to encoder: Encoder) throws {
    var values = encoder.container(keyedBy: CodingKeys.self)
    try values.encode(revision, forKey: .revision)
    try values.encode(date.map(ServerDate.string), forKey: .followUpAt)
  }
}

enum TaskReminder {
  static func hint(at date: Date, preferences: Preferences?) -> String {
    func isQuiet(_ start: String, _ end: String, _ zone: String) -> Bool {
      guard let timezone = TimeZone(identifier: zone) else { return false }
      var calendar = Calendar(identifier: .gregorian)
      calendar.timeZone = timezone
      let clock = String(format: "%02d:%02d", calendar.component(.hour, from: date), calendar.component(.minute, from: date))
      return start > end ? clock >= start || clock < end : clock >= start && clock < end
    }
    var text = "Check-ins are off."
    if let settings = preferences?.checkIns, settings.enabled {
      if isQuiet("22:00", "07:00", settings.timezone) {
        text = "Check-ins pause during quiet hours, 10 PM to 7 AM in \(settings.timezone)."
      } else {
        text = settings.everyHours == 1 ? "Check-ins run about every hour." : "Check-ins run about every \(settings.everyHours) hours."
      }
    }
    if let alerts = preferences?.notifications, let start = alerts.quietStart, let end = alerts.quietEnd,
       isQuiet(start, end, alerts.timezone) { text += " Notifications are quiet at this time." }
    return text
  }
}

/// Keeps one request ID while the same submission is retried and mints a fresh one when inputs change or succeed.
struct PendingRequestId<Value: Equatable>: Equatable {
  private var last: Value?
  private(set) var current: String?

  mutating func id(for value: Value, make: () -> String = { UUID().uuidString.lowercased() }) -> String {
    if last == value, let current { return current }
    let next = make()
    last = value
    current = next
    return next
  }

  mutating func reset() {
    last = nil
    current = nil
  }
}

struct NewTaskRequest: Encodable, Equatable {
  var requestId: String?
  var botId: String
  var title: String
  var notes: String
  let notify = true

  /// Retries without `requestId` when an older strict server rejects the unknown field with 400.
  @MainActor static func create(_ body: Self, api: APIClient) async throws -> TrackedTaskResponse {
    do {
      return try await api.write("/tasks", body)
    } catch let failure as APIError where failure.status == 400 && failure.code == nil && body.requestId != nil {
      var legacy = body
      legacy.requestId = nil
      return try await api.write("/tasks", legacy)
    }
  }
}

struct TaskForm: Identifiable {
  let id = UUID()
  var task: TodayNativeTask?
  enum Mode { case edit, reply, followUp }
  var mode = Mode.edit
  var replying: Bool { mode == .reply }
  var title: String {
    switch mode {
    case .edit: return task == nil ? "New task" : "Edit task"
    case .reply: return task?.replyLabel ?? "Reply"
    case .followUp: return "Follow-up"
    }
  }
}

/// Keep the version captured at presentation, even when Today refreshes behind the form.
struct TaskEditor: View {
  var form: TaskForm
  @Binding var overview: TodayOverview?
  var saved: () async -> Void
  @Environment(AppStore.self) private var store
  @Environment(\.dismiss) private var dismiss
  @State private var title = ""
  @State private var notes = ""
  @State private var assistant = ""
  @State private var followUp: Date
  @State private var busy = false
  @State private var error: String?
  @State private var pendingCreate = PendingRequestId<NewTaskRequest>()

  init(form: TaskForm, overview: Binding<TodayOverview?>, saved: @escaping () async -> Void) {
    self.form = form
    _overview = overview
    self.saved = saved
    let tomorrow = Calendar.current.date(byAdding: .day, value: 1, to: Date()) ?? Date()
    _followUp = State(initialValue: form.task?.followUp ?? Calendar.current.dateInterval(of: .minute, for: tomorrow)?.start ?? tomorrow)
    _title = State(initialValue: form.replying ? "" : form.task?.title ?? "")
    _notes = State(initialValue: form.replying ? "" : form.task?.notes ?? "")
  }

  private var trimmedTitle: String { title.trimmingCharacters(in: .whitespacesAndNewlines) }
  private var trimmedNotes: String { notes.trimmingCharacters(in: .whitespacesAndNewlines) }
  private var stale: Bool {
    guard let task = form.task else { return false }
    return overview?.tasks?.first { $0.id == task.id }?.revision != task.revision
  }
  private var valid: Bool {
    if stale { return false }
    if form.mode == .followUp { return form.task?.revision != nil }
    if form.replying { return !trimmedNotes.isEmpty && trimmedNotes.utf16.count <= TaskLimits.feedbackMax }
    return !trimmedTitle.isEmpty && trimmedTitle.utf16.count <= TaskLimits.titleMax && trimmedNotes.utf16.count <= TaskLimits.notesMax
      && (form.task != nil || assigned != nil)
  }
  /// Who gets a new task: the choice while that assistant is still here, or else who a new form would name.
  private var assigned: Bot? {
    let bots = store.bootstrap?.bots ?? []
    return bots.first { $0.id == assistant } ?? store.mainAssistant ?? bots.first
  }
  var body: some View {
    NavigationStack {
      Form {
        if let error { ErrorBanner(message: error) }
        if stale { ErrorBanner(message: "This task changed. Close this form and review the latest version.") }
        if form.mode == .followUp, let task = form.task {
          Section(task.title) {
            DatePicker("Follow up", selection: $followUp, displayedComponents: [.date, .hourAndMinute])
              .accessibilityIdentifier("taskFollowUpDate")
            Text("Appears as due in Today \(When.format(followUp, relative: false)). \(TaskReminder.hint(at: followUp, preferences: store.bootstrap?.preferences)) For an alert at a specific time, add a reminder.")
              .font(.footnote).foregroundStyle(Palette.secondaryText).accessibilityIdentifier("taskFollowUpHint")
            if task.followUpAt != nil {
              Button("Clear follow-up") { Task { await save(clear: true) } }
                .disabled(stale).accessibilityIdentifier("clearTaskFollowUp")
            }
          }
        } else if form.replying {
          Section(form.task?.title ?? "Task") {
            if let bot = store.bootstrap?.bots.first(where: { $0.id == form.task?.botId }) {
              Text("Reply to \(bot.name) · \(BotProfileView.audience(bot))").font(.footnote)
            }
            TextField(hint: "Feedback", text: $notes, axis: .vertical).lineLimit(3...10)
              .accessibilityIdentifier("taskFeedback")
          }
        } else {
          if form.task == nil {
            Picker("Assign assistant", selection: Binding(get: { assigned?.id ?? "" }, set: { assistant = $0 })) {
              ForEach(store.bootstrap?.bots ?? [], id: \.id) { bot in Text(bot.name).tag(bot.id) }
            }
          }
          Section {
            TextField(hint: "Task title", text: $title).accessibilityIdentifier("taskTitle")
            TextField(hint: "Notes (optional)", text: $notes, axis: .vertical).lineLimit(2...10)
            if form.task != nil {
              Text("Edits update the task only. Send new instructions in chat.").font(.footnote).foregroundStyle(Palette.secondaryText)
            } else if let bot = assigned {
              Text("Sends the task and notes in chat. \(BotProfileView.audience(bot)).").font(.footnote).foregroundStyle(Palette.secondaryText)
              Button("Assign to \(bot.name)") { Task { await save() } }
                .disabled(!valid || busy).accessibilityIdentifier("saveTrackedTask")
            }
          }
        }
        if trimmedTitle.utf16.count > TaskLimits.titleMax || trimmedNotes.utf16.count > (form.replying ? TaskLimits.feedbackMax : TaskLimits.notesMax) {
          Text("Use up to 200 characters for the title, 10,000 for notes and 4,000 for replies.").foregroundStyle(Palette.secondaryText)
        }
      }
      .disabled(busy).navigationTitle(form.title).navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() }.disabled(busy) }
        if form.task != nil {
          ToolbarItem(placement: .confirmationAction) {
            Button(form.replying ? "Send" : "Save") { Task { await save() } }
              .disabled(!valid || busy).accessibilityIdentifier("saveTrackedTask")
          }
        }
      }
    }
    .interactiveDismissDisabled(busy)
    .onAppear {
      if assistant.isEmpty { assistant = store.bootstrap?.preferences.mainBotId ?? store.bootstrap?.bots.first?.id ?? "" }
    }
  }
  private func save(clear: Bool = false) async {
    guard !busy, valid, form.task == nil || form.task?.revision != nil else { return }
    error = nil
    let botId = assigned?.id ?? ""
    let result: TrackedTaskResponse? = await store.run(busy: $busy, error: $error) { context in
      if let task = form.task, let revision = task.revision {
        if form.mode == .followUp {
          let change = TaskFollowUp(revision: revision, date: clear ? nil : followUp)
          return try await context.api.write(task.path, change, method: "PATCH")
        }
        let change = form.replying ? TaskChange.reply(trimmedNotes, revision: revision)
          : TaskChange(revision: revision, title: trimmedTitle, notes: trimmedNotes)
        return try await context.api.write(task.path, change, method: "PATCH")
      }
      let key = NewTaskRequest(requestId: nil, botId: botId, title: trimmedTitle, notes: trimmedNotes)
      let requestId = pendingCreate.id(for: key)
      let body = NewTaskRequest(requestId: requestId, botId: botId, title: trimmedTitle, notes: trimmedNotes)
      return try await NewTaskRequest.create(body, api: context.api)
    }
    guard result != nil else { return }
    pendingCreate.reset()
    dismiss()
    await saved()
  }
}

struct TodayTasks: View {
  /// Where these rows sit: inside "Needs you", under "Follow-ups due", or with the other open tasks.
  enum Placement { case needsYou, followUps, other }
  var agenda: TodayAgenda
  var group: Placement
  var checkedAt: Date?
  var open: (TodayNativeTask) -> Void
  var refresh: () async -> Void
  var more: () async -> Void
  var loading: Bool
  /// Offers Undo for a task just marked done, from the screen that outlives the task's row.
  var markedDone: (UndoToast) -> Void
  @Environment(AppStore.self) private var store
  @Environment(\.colorScheme) private var scheme
  @Environment(\.dynamicTypeSize) private var typeSize
  @Binding var form: TaskForm?
  @State private var deleting: TodayNativeTask?
  @State private var completed: TrackedTaskList?
  @State private var donePages = 0
  @State private var showCompleted = false
  @State private var busy: Set<String> = []
  @State private var errors: [String: String] = [:]
  @State private var completedError: String?

  var body: some View {
    switch group {
    case .needsYou:
      // Rows only: they belong to the "Needs you" section around them.
      ForEach(agenda.decisionTasks) { task in
        row(task, due: agenda.dueIDs.contains(task.id)).id(TodayAgenda.Destination.task(task.id))
      }
    case .followUps:
      if !agenda.followUps.isEmpty {
        Section {
          ForEach(agenda.followUps) { task in row(task, due: true).id(TodayAgenda.Destination.task(task.id)) }
            .listRowBackground(Palette.raised(scheme))
        } header: { heading("Follow-ups due \(agenda.followUpCount)") }
      }
    case .other:
      Section {
        if store.bootstrap?.bots.isEmpty == false {
          Button { form = TaskForm() } label: {
            if typeSize >= .xxLarge { Text("New task") } else { Label("New task", systemImage: "plus") }
          }
          .lineLimit(nil).fixedSize(horizontal: false, vertical: true)
          .accessibilityIdentifier("newTrackedTask")
        }
        ForEach(agenda.remaining) { task in row(task) }
        if agenda.moreTasks {
          Button("Show more open tasks") { Task { await more() } }
            .disabled(loading).id(TodayAgenda.Destination.more)
        }
      } header: {
        if !agenda.remaining.isEmpty || agenda.openCount == 0 {
          heading(agenda.decisionTasks.isEmpty && agenda.followUps.isEmpty ? "Tasks" : "Other open tasks")
        }
      }.listRowBackground(Palette.raised(scheme))
      Section {
        let count = agenda.completedCount.map { " (\($0))" } ?? ""
        Button((showCompleted ? "Hide completed tasks" : "Completed tasks") + count) { showCompleted.toggle() }
          .lineLimit(nil).fixedSize(horizontal: false, vertical: true)
          .accessibilityIdentifier("showCompletedTasks")
          .task(id: CompletedRead(visible: showCompleted, checkedAt: checkedAt, pages: donePages)) {
            completedError = nil
            guard showCompleted else { completed = nil; return }
            let result: TrackedTaskList? = await store.run(error: $completedError) { context in
              let first: TrackedTaskList = try await context.api.get("/tasks?status=done")
              return try await first.expanded(in: context, completed: true, pages: donePages)
            }
            if let result { completed = result }
          }
        if showCompleted {
          if let completedError { ErrorBanner(message: completedError) }
          else if let completed {
            if completed.tasks.isEmpty { Text("No completed tasks yet.").foregroundStyle(Palette.secondaryText) }
            ForEach(completed.tasks) { task in row(task) }
            if completed.nextOffset != nil { Button("Show more completed tasks") { donePages += 1 } }
          } else { ProgressView("Loading completed tasks…") }
        }
      }
      .listRowBackground(Palette.raised(scheme))
    }
  }

  private func heading(_ title: String) -> some View {
    Text(title).font(.headline).textCase(nil).foregroundStyle(.primary).accessibilityAddTraits(.isHeader)
  }

  private struct CompletedRead: Equatable { let visible: Bool; let checkedAt: Date?; let pages: Int }

  private func row(_ task: TodayNativeTask, due: Bool = false) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      Text(task.title).font(.headline)
      if let error = errors[task.id] { ErrorBanner(message: error) }
      Text("\(task.botName ?? task.botId) · \(task.label)").font(.subheadline)
        .foregroundStyle(task.awaitingDelivery ? Palette.attention : Palette.muted)
      if let bot = store.bootstrap?.bots.first(where: { $0.id == task.botId }) {
        Text(BotProfileView.audience(bot)).font(.footnote).foregroundStyle(Palette.secondaryText)
      }
      if task.status != "done", let date = task.followUp {
        Label((due ? "Follow-up due " : "Follow up ") + When.format(date, relative: false),
          systemImage: due ? "clock.badge.exclamationmark" : "clock")
          .font(.subheadline.weight(.medium)).foregroundStyle(due ? Palette.attention : Palette.muted)
      }
      if task.status == "done" {
        Text("Reopen only updates the task. Ask to resume also sends the current task and notes to \(task.botName ?? task.botId).")
          .font(.footnote).foregroundStyle(Palette.secondaryText)
      }
      if let summary = task.summary, !summary.isEmpty { Text(summary).font(.footnote) }
      if let notes = task.notes, !notes.isEmpty { Text(notes).font(.footnote).foregroundStyle(Palette.secondaryText) }
      if task.revision == nil { Text("Update the server to edit this task.").font(.caption) }
      if task.awaitingDelivery && task.deliverySender != store.bootstrap?.user.id {
        Text("Only the sender can retry delivery.").font(.caption)
      }
      ViewThatFits(in: .horizontal) {
        HStack(spacing: 16) { actions(task) }
        VStack(alignment: .leading, spacing: 0) { actions(task) }
      }.buttonStyle(.borderless).disabled(busy.contains(task.id))
    }.padding(.vertical, 4)
    .alert("Delete \"\(deleting?.title ?? task.title)\"?",
      isPresented: Binding(get: { deleting?.id == task.id }, set: { if !$0 { deleting = nil } }),
      presenting: deleting
    ) { selected in
      Button("Keep task", role: .cancel) {}.keyboardShortcut(.defaultAction)
      Button("Delete task", role: .destructive) { mutate(selected, .delete) }
        .disabled(selected.revision != task.revision)
    } message: { selected in
      Text(selected.revision == task.revision
        ? "This permanently removes the task for everyone who can see it."
        : "This task changed. Keep it and review the latest version of \(task.title) before deleting.")
    }
  }

  private func complete(_ task: TodayNativeTask) -> some View {
    Button("Mark done") { mutate(task, .complete) }.accessibilityIdentifier("completeTask." + task.id)
  }

  @ViewBuilder private func actions(_ task: TodayNativeTask) -> some View {
    if task.revision != nil {
      if task.awaitingDelivery {
        if task.deliverySender == store.bootstrap?.user.id {
          Button("Retry delivery") { mutate(task, .retry) }.buttonStyle(.accentProminent)
        }
      } else if task.status == "done" {
        Button(touch: "Reopen") { mutate(task, .reopen) }
        Button(touch: "Ask to resume") { mutate(task, .resume) }
      } else {
        if task.status == "needs_input" {
          Button("Reply") { form = TaskForm(task: task, mode: .reply) }.buttonStyle(.accentProminent)
        } else if task.status == "ready_for_review" {
          complete(task).buttonStyle(.accentProminent)
        } else {
          Button(touch: "Mark done") { mutate(task, .complete) }.accessibilityIdentifier("completeTask." + task.id)
        }
        Button(touch: task.replyLabel != nil ? "Later" : task.followUp == nil ? "Set follow-up" : "Reschedule") {
          form = TaskForm(task: task, mode: .followUp)
        }.accessibilityIdentifier("followUp." + task.id)
      }
    }
    if busy.contains(task.id) { ProgressView().controlSize(.small) }
    Menu {
      if task.replyLabel != nil && task.status == "ready_for_review" {
        Button("Request changes") { form = TaskForm(task: task, mode: .reply) }
      }
      Button("Open chat", systemImage: "bubble.left") { open(task) }
      if task.revision != nil {
        if task.status != "done" && !task.awaitingDelivery {
          Button("Edit task", systemImage: "pencil") { form = TaskForm(task: task) }
        }
        if task.status == "needs_input" || task.awaitingDelivery { complete(task) }
        Button(role: .destructive) { deleting = task } label: { Label("Delete task", systemImage: "trash") }
      }
    } label: { TouchLabel("More") }.accessibilityIdentifier("taskMore." + task.id)
  }

  private enum Action { case delete, reopen, resume, retry, complete }
  private func mutate(_ task: TodayNativeTask, _ action: Action) {
    guard let revision = task.revision, busy.insert(task.id).inserted else { return }
    errors[task.id] = nil
    Task {
      defer { busy.remove(task.id) }
      // The outer value is missing when the save failed or its account has gone; the inner one when there is nothing to undo.
      let saved: UndoToast?? = await store.run(error: $errors[task.id]) { context in
        let change: TaskChange
        switch action {
        case .delete:
          try await context.api.delete(task.path + "?revision=\(revision)")
          return nil
        case .complete: change = TaskChange(revision: revision, status: "done")
        case .retry: change = TaskChange(revision: revision, retryDelivery: true)
        case .reopen: change = TaskChange(revision: revision, reopen: true)
        case .resume: change = TaskChange(revision: revision, resume: true)
        }
        let response: TrackedTaskResponse = try await context.api.write(task.path, change, method: "PATCH")
        return action == .complete ? UndoToast.markedDone(task, done: response.task) : nil
      }
      if let saved {
        store.buzz(.decided)
        if let toast = saved { markedDone(toast) }
      }
      await refresh()
    }
  }
}
