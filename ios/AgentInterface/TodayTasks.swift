import SwiftUI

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
    case "working": return "Working"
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

struct TrackedTaskList: Decodable { var tasks: [TodayNativeTask] }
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
    guard form.mode == .followUp, let task = form.task else { return false }
    return overview?.tasks?.first { $0.id == task.id }?.revision != task.revision
  }
  private var valid: Bool {
    if form.mode == .followUp { return !stale && form.task?.revision != nil }
    if form.replying { return !trimmedNotes.isEmpty && trimmedNotes.utf16.count <= 4000 }
    return !trimmedTitle.isEmpty && trimmedTitle.utf16.count <= 200 && trimmedNotes.utf16.count <= 10000
      && (form.task != nil || store.bootstrap?.bots.contains { $0.id == assistant } == true)
  }
  var body: some View {
    NavigationStack {
      Form {
        if let error { ErrorBanner(message: error) }
        if form.mode == .followUp, let task = form.task {
          if stale {
            ErrorBanner(message: "This task changed. Close the picker and reopen the task to use its latest version.")
          }
          Section(task.title) {
            DatePicker("Follow up", selection: $followUp, displayedComponents: [.date, .hourAndMinute])
              .accessibilityIdentifier("taskFollowUpDate")
            if task.followUpAt != nil {
              Button("Clear follow-up") { Task { await save(clear: true) } }
                .disabled(stale).accessibilityIdentifier("clearTaskFollowUp")
            }
          }
        } else if form.replying {
          Section(form.task?.title ?? "Task") {
            TextField("Feedback", text: $notes, axis: .vertical).lineLimit(3...10)
              .accessibilityIdentifier("taskFeedback")
          }
        } else {
          if form.task == nil {
            Picker("Assign assistant", selection: $assistant) {
              ForEach(store.bootstrap?.bots ?? [], id: \.id) { bot in Text(bot.name).tag(bot.id) }
            }
          }
          Section {
            TextField("Task title", text: $title).accessibilityIdentifier("taskTitle")
            TextField("Notes (optional)", text: $notes, axis: .vertical).lineLimit(2...10)
          }
        }
        if trimmedTitle.utf16.count > 200 || trimmedNotes.utf16.count > (form.replying ? 4000 : 10000) {
          Text("Use up to 200 characters for the title, 10,000 for notes and 4,000 for replies.").foregroundStyle(.secondary)
        }
      }
      .disabled(busy).navigationTitle(form.title).navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() }.disabled(busy) }
        ToolbarItem(placement: .confirmationAction) {
          Button(form.replying ? "Send" : "Save") { Task { await save() } }
            .disabled(!valid || busy).accessibilityIdentifier("saveTrackedTask")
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
      struct NewTask: Encodable { var botId: String; var title: String; var notes: String; let notify = true }
      return try await context.api.write("/tasks", NewTask(botId: assistant, title: trimmedTitle, notes: trimmedNotes))
    }
    guard result != nil else { return }
    dismiss()
    await saved()
  }
}

struct TodayTasks: View {
  var agenda: TodayAgenda
  var priority: Bool
  var checkedAt: Date?
  var open: (TodayNativeTask) -> Void
  var refresh: () async -> Void
  @Environment(AppStore.self) private var store
  @Environment(\.colorScheme) private var scheme
  @Environment(\.dynamicTypeSize) private var typeSize
  @Binding var form: TaskForm?
  @State private var deleting: TodayNativeTask?
  @State private var completed: [TodayNativeTask]?
  @State private var showCompleted = false
  @State private var busy: Set<String> = []
  @State private var errors: [String: String] = [:]
  @State private var completedError: String?

  var body: some View {
    if priority {
      if !agenda.due.isEmpty {
        Section("Follow-ups due") {
          ForEach(agenda.due) { task in row(task, due: true).id(TodayAgenda.Destination.dueTask(task.id)) }
        }.listRowBackground(Palette.raised(scheme)).id(TodayAgenda.Destination.due)
      }
      if !agenda.decisions.isEmpty {
        Section("Tasks needing you") {
          ForEach(agenda.decisions) { task in row(task) }
        }.listRowBackground(Palette.raised(scheme)).id(TodayAgenda.Destination.tasks)
      }
    } else {
      Section("Tasks") {
        taskControls
        .task(id: showCompleted ? checkedAt ?? .distantPast : nil) {
          completedError = nil
          guard showCompleted else { completed = nil; return }
          let result: TrackedTaskList? = await store.run(error: $completedError) { try await $0.api.get("/tasks?status=done") }
          if let result { completed = result.tasks }
        }
        ForEach(agenda.remaining) { task in row(task) }
        if showCompleted {
          if let completedError { ErrorBanner(message: completedError) }
          else if let completed {
            if completed.isEmpty { Text("No completed tasks yet.").foregroundStyle(.secondary) }
            ForEach(completed) { task in row(task) }
          } else { ProgressView("Loading completed tasks…") }
        }
      }
      .listRowBackground(Palette.raised(scheme))
    }
  }

  private var taskControls: some View {
    // A wrapped label can still fit the proposed row width while clipping its first word.
    let stacked = typeSize >= .xxLarge
    let layout = stacked ? AnyLayout(VStackLayout(alignment: .leading, spacing: 12)) : AnyLayout(HStackLayout())
    return layout {
      if store.bootstrap?.bots.isEmpty == false {
        Button { form = TaskForm() } label: {
          if stacked { Text("New task") } else { Label("New task", systemImage: "plus") }
        }
        .accessibilityIdentifier("newTrackedTask")
        if !stacked { Spacer() }
      }
      Button(showCompleted ? "Hide completed" : "Completed") { showCompleted.toggle() }
        .accessibilityIdentifier("showCompletedTasks")
    }
    .buttonStyle(.borderless)
    .lineLimit(nil)
    .fixedSize(horizontal: false, vertical: true)
  }

  private func row(_ task: TodayNativeTask, due: Bool = false) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      Text(task.title).font(.headline)
      if let error = errors[task.id] { ErrorBanner(message: error) }
      Text("\(task.botName ?? task.botId) · \(task.label)").font(.subheadline)
        .foregroundStyle(task.awaitingDelivery ? Palette.attention : Palette.muted)
      if task.status != "done", task.revision != nil, !task.awaitingDelivery {
        Button {
          form = TaskForm(task: task, mode: .followUp)
        } label: {
          Label(task.followUp.map { (due ? "Due " : "Follow up ") + When.format($0, relative: false) } ?? "Set follow-up",
            systemImage: due ? "clock.badge.exclamationmark" : "clock")
        }.font(.subheadline.weight(.medium)).buttonStyle(.borderless).tint(due ? Palette.attention : Palette.accent)
          .disabled(busy.contains(task.id)).accessibilityIdentifier("followUp." + task.id)
      } else if task.status != "done", let date = task.followUp {
        Text("Follow up \(When.format(date, relative: false))").font(.subheadline)
      }
      if let summary = task.summary, !summary.isEmpty { Text(summary).font(.footnote) }
      if let notes = task.notes, !notes.isEmpty { Text(notes).font(.footnote).foregroundStyle(.secondary) }
      if task.revision == nil { Text("Update the server to edit this task.").font(.caption) }
      if task.awaitingDelivery && task.deliverySender != store.bootstrap?.user.id {
        Text("Only the sender can retry delivery.").font(.caption)
      }
      HStack {
        if task.revision != nil {
          if task.awaitingDelivery, task.deliverySender == store.bootstrap?.user.id {
            Button("Retry delivery") { mutate(task, .retry) }
          } else if let reply = task.replyLabel {
            Button(reply) { form = TaskForm(task: task, mode: .reply) }
          }
          if task.status == "done" {
            Button("Reopen") { mutate(task, .reopen) }
          } else {
            Button("Mark done") { mutate(task, .complete) }.accessibilityIdentifier("completeTask." + task.id)
          }
        }
        Spacer()
        if busy.contains(task.id) { ProgressView().controlSize(.small) }
        Menu {
          Button("Open chat", systemImage: "bubble.left") { open(task) }
          if task.revision != nil {
            if task.status != "done" && !task.awaitingDelivery {
              Button("Edit", systemImage: "pencil") { form = TaskForm(task: task) }
            }
            Button(role: .destructive) { deleting = task } label: { Label("Delete", systemImage: "trash") }
          }
        } label: { Label("Task actions", systemImage: "ellipsis.circle").labelStyle(.iconOnly) }
      }.buttonStyle(.borderless).disabled(busy.contains(task.id))
    }.padding(.vertical, 4)
    .confirmationDialog("Delete \(task.title)?",
      isPresented: Binding(get: { deleting?.id == task.id }, set: { if !$0 { deleting = nil } }),
      titleVisibility: .visible, presenting: deleting
    ) { selected in
      Button("Delete task", role: .destructive) { mutate(selected, .delete) }
    }
  }

  private enum Action { case delete, reopen, retry, complete }
  private func mutate(_ task: TodayNativeTask, _ action: Action) {
    guard let revision = task.revision, busy.insert(task.id).inserted else { return }
    errors[task.id] = nil
    Task {
      defer { busy.remove(task.id) }
      let ok: Void? = await store.run(error: $errors[task.id]) { context in
        let change: TaskChange
        switch action {
        case .delete: return try await context.api.delete(task.path + "?revision=\(revision)")
        case .complete: change = TaskChange(revision: revision, status: "done")
        case .retry: change = TaskChange(revision: revision, retryDelivery: true)
        case .reopen: change = TaskChange(revision: revision, reopen: true)
        }
        let _: TrackedTaskResponse = try await context.api.write(task.path, change, method: "PATCH")
      }
      if ok != nil { store.buzz(.decided) }
      await refresh()
    }
  }
}
