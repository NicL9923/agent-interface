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

private struct TaskForm: Identifiable {
  let id = UUID()
  var task: TodayNativeTask?
  var replying = false
  var title: String { replying ? task?.replyLabel ?? "Reply" : task == nil ? "New task" : "Edit task" }
}

/// Keep the version captured at presentation, even when Today refreshes behind the form.
private struct TaskEditor: View {
  var form: TaskForm
  var saved: () async -> Void
  @Environment(AppStore.self) private var store
  @Environment(\.dismiss) private var dismiss
  @State private var title = ""
  @State private var notes = ""
  @State private var assistant = ""
  @State private var busy = false
  @State private var error: String?

  init(form: TaskForm, saved: @escaping () async -> Void) {
    self.form = form
    self.saved = saved
    _title = State(initialValue: form.replying ? "" : form.task?.title ?? "")
    _notes = State(initialValue: form.replying ? "" : form.task?.notes ?? "")
  }

  private var trimmedTitle: String { title.trimmingCharacters(in: .whitespacesAndNewlines) }
  private var trimmedNotes: String { notes.trimmingCharacters(in: .whitespacesAndNewlines) }
  private var valid: Bool {
    if form.replying { return !trimmedNotes.isEmpty && trimmedNotes.utf16.count <= 4000 }
    return !trimmedTitle.isEmpty && trimmedTitle.utf16.count <= 200 && trimmedNotes.utf16.count <= 10000
      && (form.task != nil || store.bootstrap?.bots.contains { $0.id == assistant } == true)
  }
  var body: some View {
    NavigationStack {
      Form {
        if let error { ErrorBanner(message: error) }
        if form.replying {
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
  private func save() async {
    guard !busy, valid, form.task == nil || form.task?.revision != nil else { return }
    error = nil
    let result: TrackedTaskResponse? = await store.run(busy: $busy, error: $error) { context in
      if let task = form.task, let revision = task.revision {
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
  var tasks: [TodayNativeTask]
  var checkedAt: Date?
  var open: (TodayNativeTask) -> Void
  var refresh: () async -> Void
  @Environment(AppStore.self) private var store
  @Environment(\.colorScheme) private var scheme
  @State private var form: TaskForm?
  @State private var deleting: TodayNativeTask?
  @State private var completed: [TodayNativeTask]?
  @State private var showCompleted = false
  @State private var busy: Set<String> = []
  @State private var error: String?
  @State private var completedError: String?

  var body: some View {
    Section("Tasks") {
      HStack {
        if store.bootstrap?.bots.isEmpty == false {
          Button("New task", systemImage: "plus") { form = TaskForm() }.accessibilityIdentifier("newTrackedTask")
          Spacer()
        }
        Button(showCompleted ? "Hide completed" : "Completed") { showCompleted.toggle() }
          .accessibilityIdentifier("showCompletedTasks")
      }.buttonStyle(.borderless)
      if let error { ErrorBanner(message: error) }
      ForEach(tasks) { task in row(task) }
      if showCompleted {
        if let completedError { ErrorBanner(message: completedError) }
        else if let completed {
          if completed.isEmpty { Text("No completed tasks yet.").foregroundStyle(.secondary) }
          ForEach(completed) { task in row(task) }
        } else { ProgressView("Loading completed tasks…") }
      }
    }
    .listRowBackground(Palette.raised(scheme))
    .task(id: showCompleted ? checkedAt ?? .distantPast : nil) {
      completedError = nil
      guard showCompleted else { completed = nil; return }
      let result: TrackedTaskList? = await store.run(error: $completedError) { try await $0.api.get("/tasks?status=done") }
      if let result { completed = result.tasks }
    }
    .sheet(item: $form) { item in TaskEditor(form: item, saved: refresh).appStore(store) }
    .confirmationDialog("Delete \(deleting?.title ?? "task")?",
      isPresented: Binding(get: { deleting != nil }, set: { if !$0 { deleting = nil } }),
      titleVisibility: .visible, presenting: deleting
    ) { task in
      Button("Delete task", role: .destructive) { mutate(task, .delete) }
    }
  }

  private func row(_ task: TodayNativeTask) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      Text(task.title).font(.headline)
      Text("\(task.botName ?? task.botId) · \(task.label)").font(.subheadline)
        .foregroundStyle(task.awaitingDelivery ? Palette.attention : Palette.muted)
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
            Button(reply) { form = TaskForm(task: task, replying: true) }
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
  }

  private enum Action { case delete, reopen, retry, complete }
  private func mutate(_ task: TodayNativeTask, _ action: Action) {
    guard let revision = task.revision, busy.insert(task.id).inserted else { return }
    error = nil
    Task {
      defer { busy.remove(task.id) }
      let ok: Void? = await store.run(error: $error) { context in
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
