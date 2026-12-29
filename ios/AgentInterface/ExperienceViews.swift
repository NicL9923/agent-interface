import SwiftUI

struct TodayMessage: Decodable { var id: String; var text: String; var createdAt: String?; var files: [FileRef]? }
struct TodayItem: Decodable, Identifiable {
  var botId: String; var botName: String; var activity: Activity
  var attention: [Attention]; var latestMessage: TodayMessage?
  var files: [FileRef]; var error: String?
  var id: String { botId }
}
struct TodayEvent: Decodable, Identifiable { var id: String; var botId: String; var kind: String; var title: String; var body: String?; var occurredAt: String; var routineId: String?; var missed: Bool? }
enum TodayCopy {
  /// An error beside results that may no longer be current, as on the web.
  static func failure(_ message: String) -> String { message + " Loaded results may be out of date." }
}
/// Mirrors src/shared/event-copy.ts. Approval details stay in their conversation.
enum EventCopy {
  /// Plain text on one line, cut at a word near `limit`. The server already reads Markdown into
  /// words, so only spacing is tidied here: Markdown rules would change literal text like __init__.
  static func excerpt(_ source: String?, limit: Int = 180) -> String {
    let text = (source ?? "").replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
      .trimmingCharacters(in: .whitespacesAndNewlines)
    guard text.count > limit else { return text }
    let cut = String(text.prefix(limit))
    let lastSpace = cut.lastIndex(of: " ").map { cut.distance(from: cut.startIndex, to: $0) } ?? 0
    return String(cut.prefix(max(lastSpace, Int(Double(limit) * 0.6))))
      .trimmingCharacters(in: .whitespacesAndNewlines.union(CharacterSet(charactersIn: ",;:.–·-"))) + "…"
  }
  /// A routine's name as people know it, without the "[bot:<id>] " tag the retired migrator left on routines it imported.
  static func withoutBotTag(_ title: String) -> String {
    title.replacingOccurrences(of: #"^\[bot:[^\]\s]+\]\s*"#, with: "", options: .regularExpression)
  }
  private static let replied = " replied"
  private static let outcomeTitles = ["failed": "Reply failed", "interrupted": "Reply interrupted"]
  // Events stored before the native runtime keep these titles until the 30-day event retention
  // drops them. Safe to remove after 2026-12-26.
  private static let legacyTitles: Set<String> = ["Hermes completed", "Hermes failed", "Hermes interrupted"]
  /// Whether a title only says how a chat turn ended. A reply title carries the name the assistant
  /// had then, so any name matches: stored events outlive renames.
  static func isOutcomeTitle(_ event: TodayEvent) -> Bool {
    if event.routineId != nil { return false }
    if legacyTitles.contains(event.title) { return true }
    if event.kind == "completed" { return event.title.count > replied.count && event.title.hasSuffix(replied) }
    return outcomeTitles[event.kind] == event.title
  }
  static func headline(_ event: TodayEvent) -> String {
    // Avoid exposing commands or credentials in the overview, including custom approval titles.
    if event.kind == "approval" { return "Needs your approval to continue." }
    let body = excerpt(event.body)
    if !isOutcomeTitle(event) {
      let title = excerpt(withoutBotTag(event.title), limit: 80)
      // A routine's name alone reads as success, so a failed or stopped run says so.
      if event.routineId != nil && event.kind == "failed" {
        return body.isEmpty ? title + " couldn't finish. Open it to see what happened." : title + " couldn't finish: " + body
      }
      if event.routineId != nil && event.missed == true {
        return body.isEmpty ? title + " didn't run." : title + " didn't run: " + body
      }
      if event.routineId != nil && event.kind == "interrupted" {
        return body.isEmpty ? title + " stopped before finishing." : title + " stopped: " + body
      }
      return body.isEmpty ? title : title + ": " + body
    }
    switch event.kind {
    case "failed": return body.isEmpty ? "Couldn't finish. Open the chat to see what happened." : "Couldn't finish: " + body
    case "interrupted": return body.isEmpty ? "Stopped before finishing. Review it before retrying." : body
    default: return body.isEmpty ? "Finished. Open the chat for the reply." : body
    }
  }
}
struct TodayMorningBrief: Decodable {
  var botId: String; var botName: String; var messageId: String; var text: String; var createdAt: String
}
struct TodayLearningProposal: Decodable, Identifiable {
  var botId: String; var botName: String; var revision: LearningRevision
  var id: String { "\(botId):\(revision.id)" }
}
struct TodayOverview: Decodable {
  var generatedAt: String; var since: String; var items: [TodayItem]; var events: [TodayEvent]; var unavailableBots: [String]; var frontier: String; var hasMore: Bool; var upcoming: [Routine]?
  var morningBrief: TodayMorningBrief? = nil
  var readyDrafts: [TodayReadyDraft]? = nil
  var confirmations: [ActionConfirmation]? = nil
  var tasks: [TodayNativeTask]? = nil
  var taskCounts: TaskCounts? = nil
  var nextTaskOffset: Int? = nil
  var learningProposals: [TodayLearningProposal]? = nil
  func recentMessage(_ item: TodayItem) -> TodayMessage? {
    guard let message = item.latestMessage, let date = message.createdAt.flatMap(ServerDate.parse), let since = ServerDate.parse(since), date > since else { return nil }
    return message
  }
}
/// Repeats a read while the app is in use, like the web's `pollWhileVisible`: paused while the app
/// is inactive or in the background, and run once on return.
struct ActivePoll: ViewModifier {
  var id: String
  var interval: Duration
  /// Also reads as the view appears. A view that appears before the app is active, as at launch, reads
  /// once on becoming active instead of twice within a few milliseconds.
  var onAppearing = false
  var action: () async -> Void
  @Environment(\.scenePhase) private var scenePhase
  func body(content: Content) -> some View {
    content
      .task(id: "\(id)|\(scenePhase == .active)") {
        guard scenePhase == .active else { return }
        while !Task.isCancelled {
          do { try await Task.sleep(for: interval) } catch { return }
          await action()
        }
      }
      .onChange(of: scenePhase) { old, new in if new == .active && old != .active { Task { await action() } } }
      // Its own task: split-view reparenting can cancel the view's during a phone push.
      .onAppear { if onAppearing && scenePhase == .active { Task { await action() } } }
  }
}
/// A failed read says the app will reconnect, so the screen that shows it reads again when it has.
private struct ReconnectRead: ViewModifier {
  var error: String?
  var read: () async -> Void
  @Environment(AppStore.self) private var store
  @State private var repeats = 0
  @State private var lastRepeat = ContinuousClock.now
  @State private var check: Task<Void, Never>?
  private var unreached: Bool { APIError.saysUnreachable(error) }
  func body(content: Content) -> some View {
    content
      .onChange(of: store.householdReachable) { _, reachable in
        guard reachable, unreached else { return }
        check?.cancel()
        readAgain()
      }
      .onChange(of: unreached) { schedule() }
      .onChange(of: repeats) { schedule() }
      .onAppear { schedule() }
      .onDisappear { check?.cancel() }
  }
  private func schedule() {
    check?.cancel()
    // An error long after the last repeat is a new loss, so its waits start short again.
    if repeats > 0, ContinuousClock.now - lastRepeat > .seconds(60) { repeats = 0 }
    check = unreached ? Task { await lookAgain() } : nil
  }
  /// The store learns of a loss on its next poll, and a short one can be over by then. If it still counts the
  /// household as reachable, it is asked: the read runs again now, or once the loss it finds ends.
  private func lookAgain() async {
    do { try await Task.sleep(for: ReadRetry.delay(after: repeats + 1)) } catch { return }
    guard store.householdReachable else { return }
    await store.refreshBootstrap()
    guard !Task.isCancelled, store.householdReachable else { return }
    readAgain()
  }
  /// On its own, since the read clears the error and that cancels the check.
  private func readAgain() {
    Task { await read(); lastRepeat = .now; repeats += 1 }
  }
}
extension View {
  /// Reads again once the app answers, if `error`, the one this screen shows, says it did not.
  func readsAgainOnReconnect(after error: String?, _ read: @escaping () async -> Void) -> some View {
    modifier(ReconnectRead(error: error, read: read))
  }
  func pollWhileActive(id: String, every interval: Duration, _ action: @escaping () async -> Void) -> some View {
    modifier(ActivePoll(id: id, interval: interval, action: action))
  }
  /// Also makes the view's first read, as it appears.
  func readAndPollWhileActive(id: String, every interval: Duration, _ action: @escaping () async -> Void) -> some View {
    modifier(ActivePoll(id: id, interval: interval, onAppearing: true, action: action))
  }
}
struct TodayView: View {
  var openBot: () -> Void
  @Environment(AppStore.self) private var store
  @Environment(\.colorScheme) private var scheme
  @State private var value: TodayOverview?
  @State private var taskForm: TaskForm?
  @State private var reminders = TodayRemindersModel()
  @State private var openPages = 0
  @State private var undo = UndoQueue()
  @State private var error: String?
  /// A refresh the person asked for. Each action below has its own flag, so one item working never
  /// greys out the rest of Today.
  @State private var refreshing = false
  @State private var reviewing: TodayLearningProposal?
  @State private var markingCaughtUp = false
  @State private var briefExpanded = false
  @State private var loadId = UUID()
  /// The ETag of the overview shown, so an unchanged poll skips decoding it again.
  @State private var applied: String?
  /// When this device last confirmed the overview. A 304 keeps the overview's own generatedAt.
  @State private var checkedAt: Date?
  @State private var now = Date()
  @Environment(\.dynamicTypeSize) private var typeSize
  var body: some View {
    ScrollViewReader { scroll in
      overview(scroll)
    }
  }

  private func overview(_ scroll: ScrollViewProxy) -> some View {
    let agenda = value.map { TodayAgenda($0, now: now) }
    return List {
      if let error {
        Section {
          ErrorBanner(message: TodayCopy.failure(error))
          if value == nil {
            Text("Today is unavailable right now.").foregroundStyle(Palette.secondaryText)
            Button("Retry overview") { Task { await load(manual: true) } }
          }
        }.listRowBackground(Color.clear)
      }
      if value == nil && error == nil && !store.sessionExpired {
        Section { TodayLoadingPlaceholder() }.listRowBackground(Color.clear)
      }
      if let value, let agenda {
        Section {
          TodaySummary(agenda: agenda, checkedAll: value.unavailableBots.isEmpty, scroll: scroll)
        } footer: {
          Text(todayFooter(agenda, value)).font(.caption).foregroundStyle(Palette.muted)
        }.listRowBackground(Color.clear)
        if agenda.needCount > 0 { needsYou(value, agenda) }
        if !agenda.problems.isEmpty {
          Section {
            todayHeading("Problems", count: agenda.problems.count, id: .problems)
            ForEach(agenda.problems) { item in TodayAttentionRow(item: item) { open(item.botId) } }
              .listRowBackground(Palette.raised(scheme))
          }
        }
        TodayRemindersSection(model: reminders)
        tasks(agenda, group: .followUps)
        tasks(agenda, group: .other)
        if let brief = value.morningBrief {
          Section {
            VStack(alignment: .leading, spacing: 8) {
              HStack {
                Text(brief.botName).font(.subheadline.bold())
                Spacer()
                Text(When.format(brief.createdAt, inline: true)).font(.caption).foregroundStyle(Palette.muted)
              }
              let prose = brief.prose
              let long = TodayBrief.isLong(prose)
              MarkdownView(text: prose).font(.subheadline)
                .frame(maxHeight: long && !briefExpanded ? TodayBrief.collapsedHeight : nil, alignment: .top)
                .clipped()
                .overlay(alignment: .bottom) {
                  if long && !briefExpanded {
                    LinearGradient(colors: [Palette.raised(scheme).opacity(0), Palette.raised(scheme)], startPoint: .top, endPoint: .bottom)
                      .frame(height: 36).allowsHitTesting(false).accessibilityHidden(true)
                  }
                }
              HStack(spacing: 16) {
                if long {
                  Button(briefExpanded ? "Show less" : "Show more") { briefExpanded.toggle() }
                    .font(.footnote.weight(.medium)).tint(Palette.accent)
                    .accessibilityHint(briefExpanded ? "Shortens the morning brief" : "Shows the whole morning brief")
                }
                Button("Open conversation") { openSource(brief.botId, brief.messageId) }
                  .font(.footnote.weight(.medium)).tint(Palette.accent)
              }.buttonStyle(.borderless)
            }.padding(.vertical, 4)
          } header: { sectionTitle("Morning brief") }
            .listRowBackground(Palette.raised(scheme))
        }
        Section {
          // A section ID scrolls to its first row, leaving a tall supplementary
          // header behind the navigation bar. Make the heading itself the target.
          VStack(alignment: .leading, spacing: 4) {
            sectionTitle("Since you were away")
            Text("Since \(When.format(value.since, inline: true))")
              .font(.caption).foregroundStyle(Palette.muted)
              .lineLimit(nil).fixedSize(horizontal: false, vertical: true)
              .accessibilityIdentifier("todayRecapSince")
          }
          .accessibilityElement(children: .contain)
          .listRowSeparator(.hidden)
          .id(TodayAgenda.Destination.results)
          if value.events.isEmpty && !value.hasMore {
            Text(agenda.caughtUp && value.unavailableBots.isEmpty ? "You're caught up. New results will appear here." : "No new recap results.")
              .font(.subheadline).foregroundStyle(Palette.muted)
          }
          ForEach(value.events) { event in
            let name = botName(event.botId)
            Button { open(event.botId, routine: event.routineId) } label: {
              recapRow(event.botId, name: name, title: EventCopy.headline(event), detail: name + " · " + When.format(event.occurredAt))
            }.accessibilityIdentifier("today.event." + event.id)
          }
          if value.hasMore {
            Text("More results are waiting. Mark this page caught up to see them.").font(.caption).foregroundStyle(Palette.muted).fixedSize(horizontal: false, vertical: true)
          }
          if !value.events.isEmpty || value.hasMore {
            HStack(spacing: 8) {
              Button(value.hasMore ? "Mark this page caught up" : "Mark caught up") { markCaughtUp(value) }
                .font(.subheadline.weight(.medium)).tint(Palette.accent)
                .disabled(markingCaughtUp || !store.connected).accessibilityIdentifier("markTodaySeen")
              if markingCaughtUp { ProgressView().controlSize(.small).accessibilityLabel("Marking caught up") }
            }
          }
        }.listRowBackground(Color.clear)
        let working = agenda.working
        if !working.isEmpty || !(value.upcoming ?? []).isEmpty {
          Section {
            ForEach(working) { item in
              Button { open(item.botId) } label: {
                recapRow(item.botId, name: item.botName, title: item.activity.detail ?? item.botName, detail: item.activity.detail == nil ? item.activity.state.label : item.botName + " · " + item.activity.state.label)
              }.accessibilityIdentifier("today.bot." + item.botId)
            }
            ForEach(value.upcoming ?? []) { row in
              Button { open(row.botId, routine: row.id) } label: {
                recapRow(row.botId, name: botName(row.botId), title: row.name,
                  detail: [botName(row.botId), "Scheduled", row.nextRunAt.map { When.format($0) }].compactMap { $0 }.joined(separator: " · "))
              }
            }
          } header: { sectionTitle("Up next") }.listRowBackground(Color.clear)
        }
        if value.items.contains(where: { !$0.files.isEmpty }) {
          Section {
            ForEach(value.items.filter { !$0.files.isEmpty }) { item in
              Button { open(item.botId) } label: {
                recapRow(item.botId, name: item.botName, title: item.files.suffix(3).map(\.name).joined(separator: " · "), detail: item.botName)
              }
            }
          } header: { sectionTitle("Recent files") }.listRowBackground(Color.clear)
        }
        let unchecked = value.unavailableBots.filter { id in !value.items.contains { $0.botId == id && $0.error != nil } }
        if !unchecked.isEmpty {
          Section {
            Text("Couldn't check \(unchecked.count) assistant\(unchecked.count == 1 ? "" : "s"). Their current activity is unknown.")
              .font(.subheadline).foregroundStyle(Palette.muted)
          }.listRowBackground(Color.clear)
        }
      }
    }
    .listSectionSpacing(24).householdListBackground().accessibilityIdentifier("todayOverview")
    .viewHeader("Today", "Your assistants, at a glance")
    .toolbar {
      ToolbarItem(placement: .topBarTrailing) {
        Button("Refresh", systemImage: "arrow.clockwise") { Task { await load(manual: true) } }
          .labelStyle(.iconOnly).disabled(refreshing).accessibilityIdentifier("refreshToday")
      }
    }
    // A Section can have several presentation hosts in a List. Present the editor once.
    .sheet(item: $reviewing) { item in
      TodayLearningReview(item: item) {
        store.buzz(.decided)
        applied = nil
        Task { await load(manual: true) }
      }.appStore(store)
    }
    .todayReminderSheet(reminders, store: store)
    .sheet(item: $taskForm) { item in
      TaskEditor(form: item, overview: $value, saved: refreshTasks).appStore(store)
    }
    .task(id: agenda?.nextFollowUp) {
      guard let due = agenda?.nextFollowUp else { return }
      do { try await Task.sleep(for: .seconds(max(0, due.timeIntervalSinceNow))) } catch { return }
      now = Date()
    }
    .refreshable { await load(manual: true) }
    .undoToast($undo) { change in
      Task {
        let failure = await store.undo(change)
        await refreshTasks()
        // A read that succeeds clears the error, so this is set after it.
        if let failure { actionError.wrappedValue = failure }
      }
    }
    // A split-view transition can cancel the view task while its first read is pending.
    .onAppear { Task { await load() } }
    .onChange(of: store.scope) { _, _ in taskForm = nil; reviewing = nil; openPages = 0; value = nil; applied = nil; checkedAt = nil; Task { await load() } }
    .pollWhileActive(id: store.scope ?? "", every: .seconds(30)) { await load() }
    .readsAgainOnReconnect(after: error) { await load() }
  }
  private func refreshTasks() async {
    applied = nil
    await load(manual: true)
  }
  private func sectionTitle(_ title: String) -> some View {
    Text(title).font(.headline).textCase(nil)
      .lineLimit(nil).fixedSize(horizontal: false, vertical: true)
      .foregroundStyle(.primary).accessibilityAddTraits(.isHeader)
  }
  /// One heading over everything waiting on the person, counted once.
  private func needsYou(_ value: TodayOverview, _ agenda: TodayAgenda) -> some View {
    Section {
      todayHeading("Needs you", count: agenda.needCount, id: .needs)
      Group {
        ForEach(value.confirmations ?? []) { confirmation in
          ActionConfirmationCardView(
            confirmation: confirmation,
            pending: { self.value?.confirmations?.contains(confirmation) == true },
            showBotName: true,
            onOpen: { open($0) },
            onDone: { applied = nil; Task { await load(manual: true) } }
          )
        }
        ForEach(agenda.requests) { item in TodayAttentionRow(item: item) { open(item.botId) } }
        tasks(agenda, group: .needsYou)
        ForEach(agenda.drafts) { draft in
          TodayDraftRow(draft: draft, open: { openSource(draft.botId, draft.messageId) }, reviewed: reviewed)
        }
        ForEach(value.learningProposals ?? []) { proposal in
          Button { reviewing = proposal } label: {
            VStack(alignment: .leading, spacing: 6) {
              Text("\(proposal.botName) · \(proposal.revision.targetLabel) · \(proposal.revision.name)")
                .font(.headline).foregroundStyle(.primary)
              if !proposal.revision.reason.isEmpty {
                Text(proposal.revision.reason).font(.caption).foregroundStyle(Palette.muted)
              }
              Text("Review change").font(.subheadline)
            }.padding(.vertical, 4)
          }.accessibilityIdentifier("today.learning.\(proposal.revision.id)")
        }
      }.listRowBackground(Palette.raised(scheme))
    }
  }
  /// The heading is its own row, so a jump from the summary lands on it instead of hiding it behind the bar.
  private func todayHeading(_ title: String, count: Int, id: TodayAgenda.Destination) -> some View {
    sectionTitle("\(title) \(count)").listRowBackground(Color.clear).listRowSeparator(.hidden).id(id)
      .accessibilityIdentifier("todayHeading.\(title)")
  }
  private func todayFooter(_ agenda: TodayAgenda, _ value: TodayOverview) -> String {
    var parts: [String] = []
    if !agenda.working.isEmpty { parts.append("\(agenda.working.count) working now") }
    if agenda.openCount > 0 { parts.append("\(agenda.openCount) open \(agenda.openCount == 1 ? "task" : "tasks")") }
    parts.append("Checked \(checkedAt.map { When.format($0, inline: true) } ?? When.format(value.generatedAt, inline: true))")
    return parts.joined(separator: " · ")
  }
  private func tasks(_ agenda: TodayAgenda, group: TodayTasks.Placement) -> some View {
    TodayTasks(agenda: agenda, group: group, checkedAt: checkedAt, open: { task in
      openSource(task.botId, task.sourceMessageId)
    }, refresh: refreshTasks, more: {
      openPages += 1
      await refreshTasks()
    }, loading: refreshing, markedDone: { undo.show($0) }, form: $taskForm).id("\(store.scope ?? ""):tasks-\(group)")
  }
  private func openSource(_ botID: String, _ messageID: String?) {
    openBot()
    Task { await store.openConversation(botId: botID, atMessage: messageID) }
  }
  private func reviewed(_ id: TodayReadyDraft.ID) async {
    value?.readyDrafts?.removeAll { $0.id == id }
    applied = nil
    await load()
  }
  private func botName(_ id: String) -> String { store.bootstrap?.bots.first { $0.id == id }?.name ?? "Assistant" }
  private func avatar(_ id: String, name: String) -> some View {
    AvatarView(avatar: store.bootstrap?.bots.first { $0.id == id }?.avatar ?? AvatarConfig(), state: .idle, size: 36, name: name, forceReducedMotion: true)
      .accessibilityHidden(true)
  }
  private func recapRow(_ id: String, name: String, title: String, detail: String) -> some View {
    HStack(spacing: 12) {
      avatar(id, name: name)
      VStack(alignment: .leading, spacing: 4) {
        Text(title).font(.subheadline.weight(.semibold)).foregroundStyle(Color.primary)
          .lineLimit(typeSize.isAccessibilitySize ? nil : 3)
        Text(detail).font(.footnote).foregroundStyle(Palette.muted)
      }.frame(maxWidth: .infinity, alignment: .leading)
      Image(systemName: "chevron.right").font(.caption).foregroundStyle(Palette.muted)
    }.padding(.vertical, 4).accessibilityElement(children: .combine)
  }
  private func open(_ bot: String, routine: String? = nil) {
    let selection = store.prepareSelection(bot, navigate: false)
    openBot()
    Task {
      await store.completeSelection(selection)
      if let routine { store.routineResult = RoutineResultDestination(botId: bot, routineId: routine) }
    }
  }
  /// A background poll leaves the controls alone and keeps an earlier error until a read succeeds, like the web.
  private func load(manual: Bool = false) async {
    guard store.scope != nil else { return }
    now = Date()
    // Its own read, so a slow overview never holds back reminders.
    Task { await reminders.load(store) }
    let id = UUID(); loadId = id
    let since = value == nil || openPages > 0 ? nil : applied
    let response: (value: TodayOverview?, etag: String?)? = await store.run(busy: manual ? $refreshing : nil, error: $error, current: { loadId == id }) { context in
      var result: (value: TodayOverview?, etag: String?) = try await context.api.changed("/today", since: since)
      if openPages > 0, var snapshot = result.value, let offset = snapshot.nextTaskOffset {
        let first = TrackedTaskList(tasks: snapshot.tasks ?? [], nextOffset: offset)
        let page = try await first.expanded(in: context, completed: false, pages: openPages)
        snapshot.tasks = page.tasks
        snapshot.nextTaskOffset = page.nextOffset
        result.value = snapshot
      }
      return result
    }
    guard let response else { return }
    if let overview = response.value { value = overview; applied = response.etag }
    checkedAt = Date(); if error != nil { error = nil }
  }
  /// Today's error, which also buzzes when an action the person took fails.
  private var actionError: Binding<String?> {
    Binding(get: { error }, set: { error = $0; if $0 != nil { store.buzz(.failed) } })
  }
  private func markCaughtUp(_ snapshot: TodayOverview) {
    guard !markingCaughtUp else { return }
    markingCaughtUp = true
    Task {
      let marked: Void? = await store.run(busy: $markingCaughtUp, error: actionError) { try await $0.api.markTodaySeen(snapshot) }
      if marked != nil { store.buzz(.decided); await load() }
    }
  }

}

/// How Today shows a long morning brief: cut to a few lines until the person asks for the rest.
enum TodayBrief {
  static let collapsedHeight: CGFloat = 220
  /// Long enough that the collapsed height would cut it.
  static func isLong(_ text: String) -> Bool {
    text.count > 480 || text.split(separator: "\n", omittingEmptySubsequences: false).count > 9
  }
}

/// The shape of Today while its first read is on the way, so the page does not jump when it lands.
struct TodayLoadingPlaceholder: View {
  var body: some View {
    VStack(alignment: .leading, spacing: 18) {
      HStack(spacing: 16) {
        ForEach(0..<3, id: \.self) { _ in Text("0 at work").font(.subheadline) }
      }
      ForEach(0..<3, id: \.self) { _ in
        HStack(spacing: 12) {
          Circle().fill(Palette.line).frame(width: 36, height: 36)
          VStack(alignment: .leading, spacing: 6) {
            Text("An assistant's latest result").font(.subheadline.weight(.semibold))
            Text("Assistant · just now").font(.footnote)
          }
        }
      }
    }
    .redacted(reason: .placeholder)
    .frame(maxWidth: .infinity, alignment: .leading)
    .padding(.vertical, 4)
    .accessibilityElement(children: .ignore)
    .accessibilityLabel("Checking your assistants…")
    .accessibilityIdentifier("todayLoading")
  }
}

extension APIClient {
  func markTodaySeen(_ snapshot: TodayOverview) async throws {
    let _: [String: Bool] = try await write("/today/seen", ["seenAt": snapshot.generatedAt, "frontier": snapshot.frontier], method: "PUT")
  }
}

struct RoutineTemplate: Decodable, Identifiable { var id: String; var name: String; var prompt: String; var schedule: String; var description: String }
struct SchedulePreview: Decodable {
  var botId: String; var schedule: String; var timezone: String; var nextRuns: [String]; var kind: String
  /// Full run date and time in the routine's timezone, which decides when the schedule fires, like the web.
  func label(_ run: String, locale: Locale = .current) -> String {
    Self.label(run, timezone: timezone, locale: locale)
  }
  static func label(_ run: String, timezone: String, locale: Locale) -> String {
    guard let date = ServerDate.parse(run) else { return run }
    let zone = TimeZone(identifier: timezone)
    let formatter = Self.formatters.formatter(locale: locale, zone: zone ?? .gmt)
    return formatter.string(from: date) + (zone == nil ? " UTC" : "")
  }
  /// Distinguish the two occurrences of the same wall time when clocks fall back.
  func runLabel(_ run: String, locale: Locale = .current) -> String {
    Self.runLabel(run, timezone: timezone, locale: locale)
  }
  static func runLabel(_ run: String, timezone: String, locale: Locale = .current) -> String {
    let time = Self.label(run, timezone: timezone, locale: locale)
    guard let date = ServerDate.parse(run), let abbreviation = TimeZone(identifier: timezone)?.abbreviation(for: date) else { return time }
    return time + " " + abbreviation
  }
  /// One formatter per locale and timezone, made once: a preview lists several runs, each redrawn.
  static let formatters = ScheduleFormatterCache()
}
/// `DateFormatter`s for schedule previews, keyed by locale and timezone. Making one is far slower
/// than using it, and a formatter only formats once configured, so sharing them is safe.
final class ScheduleFormatterCache: @unchecked Sendable {
  private let lock = NSLock()
  private var formatters: [String: DateFormatter] = [:]
  private nonisolated(unsafe) var observer: NSObjectProtocol?
  /// Far more than one person meets; past it the cache starts over rather than growing.
  static let capacity = 16
  init() {
    // A changed 12/24-hour setting or region keeps the locale identifier, so start over.
    observer = NotificationCenter.default.addObserver(forName: NSLocale.currentLocaleDidChangeNotification, object: nil, queue: nil) { [weak self] _ in
      self?.clear()
    }
  }
  deinit {
    if let observer { NotificationCenter.default.removeObserver(observer) }
  }
  var count: Int { lock.withLock { formatters.count } }
  func clear() { lock.withLock { formatters.removeAll() } }
  func formatter(locale: Locale, zone: TimeZone) -> DateFormatter {
    let key = "\(locale.identifier)|\(locale.hourCycle)|\(zone.identifier)"
    return lock.withLock {
      if let cached = formatters[key] { return cached }
      if formatters.count >= Self.capacity { formatters.removeAll() }
      let formatter = DateFormatter()
      formatter.locale = locale
      formatter.setLocalizedDateFormatFromTemplate("yMdjmmss")
      formatter.timeZone = zone
      formatters[key] = formatter
      return formatter
    }
  }
}
struct RoutineRunReceipt: Codable, Equatable {
  var requestId: String; var routineId: String; var botId: String; var status: String; var message: String?; var startedAt: String; var finishedAt: String?
  var nextRunAt: String?; var ownerStatus: String?
  /// A finished run no longer blocks starting another.
  var finished: Bool { status == "completed" || status == "failed" || status == "skipped" || (status == "uncertain" && ownerStatus == "unknown") }
  var started: Bool { status == "accepted" || status == "running" }
  var summary: String {
    let head: String
    switch status {
    case "accepted", "running": head = "Run started. WildBots will finish it even if you close this screen."
    case "completed": head = "Run completed."
    case "failed": head = "Run failed."
    case "skipped": head = "Run skipped."
    default: head = "The run's outcome is unknown. Review its result before starting another."
    }
    let result = message.flatMap { $0.isEmpty ? nil : head + " " + $0 } ?? head
    if let nextRunAt { return result + " Next run " + When.format(nextRunAt, inline: true, relative: false) + "." }
    return result
  }
}

/// Shared persistence, dispatch, and status lookup for manual routine runs across Settings,
/// Automations, and Shortcuts so every launcher preserves the original `requestId` across
/// ambiguous failures and never reports a skipped or failed receipt as started.
@MainActor enum RoutineRunStore {
  static func key(scope: String, routineId: String) -> String {
    "routine.run.\(scope).\(routineId)"
  }

  static func load(scope: String?, routineId: String, defaults: UserDefaults = .standard) -> RoutineRunReceipt? {
    guard let scope, !scope.isEmpty else { return nil }
    return defaults.data(forKey: key(scope: scope, routineId: routineId))
      .flatMap { try? JSONDecoder().decode(RoutineRunReceipt.self, from: $0) }
  }

  static func save(_ receipt: RoutineRunReceipt, scope: String?, routineId: String, defaults: UserDefaults = .standard) {
    guard let scope, !scope.isEmpty, let data = try? JSONEncoder().encode(receipt) else { return }
    defaults.set(data, forKey: key(scope: scope, routineId: routineId))
  }

  static func interpret(_ receipt: RoutineRunReceipt, routineName: String) -> String {
    receipt.started ? "Started \(routineName)." : receipt.summary
  }

  static func start(
    routineId: String,
    botId: String,
    scope: String,
    client: APIClient,
    requestId: String? = nil,
    defaults: UserDefaults = .standard,
    now: Date = Date()
  ) async -> Result<RoutineRunReceipt, Error> {
    let resolvedId = requestId ?? UUID().uuidString.lowercased()
    let pending = RoutineRunReceipt(
      requestId: resolvedId,
      routineId: routineId,
      botId: botId,
      status: "uncertain",
      message: "Checking admission. This run will not be automatically retried.",
      startedAt: ISO8601DateFormatter().string(from: now)
    )
    save(pending, scope: scope, routineId: routineId, defaults: defaults)
    do {
      let receipt: RoutineRunReceipt = try await client.write(
        "/routines/\(APIClient.component(routineId))/run",
        ["requestId": resolvedId]
      )
      save(receipt, scope: scope, routineId: routineId, defaults: defaults)
      return .success(receipt)
    } catch {
      if SubmissionWriteOutcome.isDefinitiveRefusal(error), let failure = error as? APIError {
        var rejected = pending
        rejected.status = "failed"
        rejected.message = failure.message
        save(rejected, scope: scope, routineId: routineId, defaults: defaults)
      }
      return .failure(error)
    }
  }

  static func check(
    routineId: String,
    requestId: String,
    scope: String,
    client: APIClient,
    defaults: UserDefaults = .standard
  ) async -> Result<RoutineRunReceipt, Error> {
    do {
      let receipt: RoutineRunReceipt = try await client.get(
        "/routines/\(APIClient.component(routineId))/runs/\(APIClient.component(requestId))"
      )
      save(receipt, scope: scope, routineId: routineId, defaults: defaults)
      return .success(receipt)
    } catch {
      return .failure(error)
    }
  }
}
/// The editor previews even when the preview row is outside the visible part of the form.
@MainActor @Observable final class RoutinePreviewLoader {
  private var requested: RoutineScheduleRequest?
  private var preview: SchedulePreview?
  private var revision = 0
  private(set) var busy = false
  private(set) var error: String?

  func result(for request: RoutineScheduleRequest) -> SchedulePreview? {
    requested == request ? preview : nil
  }

  func load(_ request: RoutineScheduleRequest, store: AppStore, debounce: Bool = false) async {
    revision += 1
    let attempt = revision
    requested = request
    error = nil
    preview = nil
    busy = false
    let schedule = request.schedule.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !schedule.isEmpty else { return }
    if debounce {
      do { try await Task.sleep(for: .milliseconds(450)) } catch { return }
      guard revision == attempt else { return }
    }
    busy = true
    defer { if revision == attempt { busy = false } }
    let outcome: Result<SchedulePreview, Error>? = await store.attempt {
      try await $0.api.write("/routines/preview", request)
    }
    guard revision == attempt else { return }
    switch outcome {
    case .success(let value)?:
      guard value.botId == request.botId, value.schedule == schedule,
        request.timezone == nil || value.timezone == request.timezone,
        !value.timezone.isEmpty, !value.nextRuns.isEmpty, value.nextRuns.allSatisfy({ ServerDate.parse($0) != nil }) else {
        error = "Could not confirm the schedule. Preview it again."
        return
      }
      preview = value
    case .failure(let failure)?: error = failure.localizedDescription
    case nil: break
    }
  }
}

struct RoutineSchedulePreview: View {
  var request: RoutineScheduleRequest
  var enabled: Bool
  var loader: RoutinePreviewLoader
  @Environment(AppStore.self) private var store
  var body: some View {
    Button(loader.busy ? "Checking schedule…" : "Preview schedule") {
      Task { await loader.load(request, store: store) }
    }.disabled(loader.busy || request.schedule.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !store.connected)
    if let preview = loader.result(for: request) {
      VStack(alignment: .leading, spacing: 4) {
        Text(enabled ? (preview.nextRuns.count == 1 ? "Next run" : "Next runs") : "Paused · No runs scheduled").font(.subheadline.bold())
        Text(request.timezone == nil ? "Server timezone: \(preview.timezone)" : "Routine timezone: \(preview.timezone)").font(.footnote)
        if enabled {
          ForEach(preview.nextRuns, id: \.self) { Text(preview.runLabel($0)).font(.footnote) }
        }
      }
    }
    if let error = loader.error { ErrorBanner(message: error) }
  }
}

struct RoutineEnhancements: View {
  var routine: Routine
  var disabled = false
  var onRun: () async -> Void
  @Environment(AppStore.self) private var store
  @State private var preview = RoutinePreviewLoader()
  @State private var receipt: RoutineRunReceipt?
  @State private var busy = false
  @State private var error: String?
  @State private var runConfirm = false
  @State private var retrySameRun = false
  var body: some View {
    RoutineSchedulePreview(request: RoutineScheduleRequest(routine), enabled: routine.enabled, loader: preview)
    NavigationLink("View results") { RoutineResultsView(botId: routine.botId, routineId: routine.id) }
    if let receipt, !receipt.finished {
      Button(busy ? "Checking…" : "Check run status") { checkRun(receipt.requestId) }.disabled(busy || disabled || !store.connected)
    } else {
      Button(busy ? "Starting…" : "Run now") { startRun() }.disabled(busy || disabled || !store.connected)
    }
    if retrySameRun {
      Button("Retry the same request") { runConfirm = true }.disabled(busy || disabled || !store.connected)
        .accessibilityHint("Sends the saved request again and may run this routine. Uses the same request ID.")
      Text("Retry sends the saved request again and may run this routine. It uses the same request ID.")
        .font(.caption).foregroundStyle(Palette.muted)
    }
    Text(receipt.map { !$0.finished } == true
      ? "Check the saved run's status before starting another. Checking does not run it again."
      : "Runs the saved instructions now and delivers results as usual. \(routine.runImpact)").font(.caption).foregroundStyle(Palette.muted)
      .task(id: "\(store.scope ?? ""):\(routine.id)") {
        receipt = RoutineRunStore.load(scope: store.scope, routineId: routine.id)
      }
      .task(id: receipt?.status) {
        while receipt?.started == true, !Task.isCancelled {
          try? await Task.sleep(for: .seconds(5))
          if !Task.isCancelled, !busy, let id = receipt?.requestId { await fetchRun(id) }
        }
      }
      .confirmationDialog("The original request may still arrive. Retry using the same saved request ID?", isPresented: $runConfirm, titleVisibility: .visible) {
        Button("Retry same request") { startRun() }
      }
    if let receipt { Text(receipt.summary).font(.footnote) }
    if let error { ErrorBanner(message: error) }
    // After the run controls, which belong together. This person's view of the chat, not part of the routine, so it saves with their preferences.
    Toggle(isOn: Binding(get: { !RoutineRunRules.hidden(store.currentPreferences, botId: routine.botId, routineId: routine.id) },
      set: { store.setRunsShown(botId: routine.botId, routineId: routine.id, shown: $0) })) {
      VStack(alignment: .leading, spacing: 2) {
        Text("Show runs in chat")
        Text("Each run appears in the assistant's conversation for you.").font(.caption).foregroundStyle(Palette.muted)
      }
    }.tint(Palette.accent).accessibilityIdentifier("routineShowRuns-\(routine.id)")
    if CriticalAlarmManager.shared.isEnabled(for: store.scope) {
      Toggle(isOn: Binding(
        get: { CriticalAlarmManager.shared.routineEnabled(routine.id, for: store.scope) },
        set: { enabled in
          CriticalAlarmManager.shared.setRoutineEnabled(enabled, routineId: routine.id, for: store.scope)
          if enabled, let targetScope = store.scope {
            let startEpoch = CriticalAlarmManager.shared.currentEpoch
            Task {
              guard store.scope == targetScope else { return }
              await CriticalAlarmManager.shared.scheduleRoutineAlarmIfOptedIn(
                routine: routine,
                scope: targetScope,
                expectedEpoch: startEpoch
              )
            }
          }
        }
      )) {
        VStack(alignment: .leading, spacing: 2) {
          Text("Play an alarm")
          Text("Plays even in Silent mode when this routine runs or fails.").font(.caption).foregroundStyle(Palette.muted)
        }
      }.tint(Palette.accent).accessibilityIdentifier("routineAlarm-\(routine.id)")
    }
  }
  private func startRun() {
    guard let scope = store.scope, store.api != nil else { return }
    let requestId = retrySameRun ? (receipt?.requestId ?? UUID().uuidString.lowercased()) : UUID().uuidString.lowercased()
    retrySameRun = false
    busy = true; error = nil
    Task {
      let result = await store.attempt(busy: $busy) { context in
        await RoutineRunStore.start(
          routineId: routine.id,
          botId: routine.botId,
          scope: scope,
          client: context.api,
          requestId: requestId
        )
      }
      if let local = RoutineRunStore.load(scope: scope, routineId: routine.id) { receipt = local }
      switch result {
      case .success(.success(let value))?:
        receipt = value
        if routine.enabled && routine.oneTime { await onRun() }
      case .success(.failure(let failure))?:
        if SubmissionWriteOutcome.isDefinitiveRefusal(failure) {
          error = failure.localizedDescription
        } else {
          error = failure.localizedDescription + " Check this run's status before starting another."
        }
      case .failure(let failure)?:
        error = failure.localizedDescription
      case nil: break
      }
    }
  }
  private func checkRun(_ id: String) {
    busy = true; error = nil
    Task { defer { busy = false }; await fetchRun(id) }
  }
  private func fetchRun(_ id: String) async {
    guard let scope = store.scope else { return }
    switch await store.attempt({ context in
      await RoutineRunStore.check(routineId: routine.id, requestId: id, scope: scope, client: context.api)
    }) {
    case .success(.success(let value))?:
      receipt = value; retrySameRun = false
      if routine.enabled && routine.oneTime { await onRun() }
    case .success(.failure(let failure))?:
      error = failure.localizedDescription
      if (failure as? APIError)?.status == 404 { retrySameRun = true }
    case .failure(let failure)?:
      error = failure.localizedDescription
    case nil: break
    }
  }
}

/// A Today row for an assistant that needs the person, which holds the attention color as text.
struct TodayAttentionRow: View {
  var item: TodayItem
  var open: () -> Void
  @Environment(AppStore.self) private var store
  @Environment(\.dynamicTypeSize) private var typeSize
  var body: some View {
    let question = item.attention.first
    let failed = item.error != nil || [.failed, .interrupted].contains(item.activity.state)
    let asked = question.map { $0.kind == "clarify" ? $0.questionSummary : $0.title }
    let title = item.error ?? asked ?? item.activity.detail ?? item.activity.state.label
    let reason = item.error != nil ? "Disconnected" : question != nil ? (question?.kind == "clarify" ? "Question" : question?.kind == "secure" ? "Secure request" : "Needs your help") : item.activity.state.label
    let verb = item.error != nil ? "Reconnect" : question != nil ? (question?.kind == "clarify" ? "Answer" : "Review") : failed ? "View error" : "Review"
    return Button(action: open) {
      HStack(spacing: 12) {
        AvatarView(avatar: store.bootstrap?.bots.first { $0.id == item.botId }?.avatar ?? AvatarConfig(), state: .idle, size: 36,
          name: item.botName, forceReducedMotion: true).accessibilityHidden(true)
        VStack(alignment: .leading, spacing: 4) {
          Text(title).font(.subheadline.weight(.semibold)).foregroundStyle(Color.primary)
            .lineLimit(typeSize.isAccessibilitySize ? nil : 3)
          (Text(item.botName + " · ").foregroundStyle(Palette.muted) + Text(reason).foregroundStyle(failed ? Palette.danger : Palette.attention))
            .font(.footnote)
          if typeSize.isAccessibilitySize { Text(verb).font(.footnote.weight(.semibold)).foregroundStyle(Palette.accent) }
        }.frame(maxWidth: .infinity, alignment: .leading)
        if !typeSize.isAccessibilitySize {
          Text(verb).font(.caption.weight(.semibold)).foregroundStyle(Palette.accent)
            .padding(.horizontal, 9).padding(.vertical, 6).background(Palette.accentSoft, in: Capsule())
        }
      }.padding(.vertical, 4)
    }.buttonStyle(AttentionRowStyle()).accessibilityIdentifier("today.bot.\(item.botId)").accessibilityElement(children: .combine)
  }
}

private struct AttentionRowPressedKey: EnvironmentKey { static let defaultValue = false }
extension EnvironmentValues {
  /// Draws an attention row as pressed, for a test that renders one, since it cannot hold a finger on it.
  var attentionRowPressed: Bool {
    get { self[AttentionRowPressedKey.self] }
    set { self[AttentionRowPressedKey.self] = newValue }
  }
}
/// A Today attention row while it is pressed: the soft accent at 45% over the raised row, as the web's hover, so the
/// row's attention reason keeps 4.5:1. On systemGray4, a gray a list may highlight with, the reason reads 3.84:1 in light.
struct AttentionRowStyle: ButtonStyle {
  static let pressedOpacity = 0.45
  func makeBody(configuration: Configuration) -> some View {
    RowBody(label: configuration.label, pressed: configuration.isPressed)
  }
  private struct RowBody<Label: View>: View {
    var label: Label
    var pressed: Bool
    @Environment(\.attentionRowPressed) private var drawnPressed
    var body: some View {
      label.contentShape(Rectangle())
        .background(Palette.accentSoft.opacity(pressed || drawnPressed ? AttentionRowStyle.pressedOpacity : 0),
          in: RoundedRectangle(cornerRadius: 12).inset(by: -6))
    }
  }
}
