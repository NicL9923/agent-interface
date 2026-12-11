import SwiftUI

struct TodayMessage: Decodable { var id: String; var text: String; var createdAt: String?; var files: [FileRef]? }
struct TodayItem: Decodable, Identifiable {
  var botId: String; var botName: String; var activity: Activity
  var attention: [Attention]; var latestMessage: TodayMessage?
  var files: [FileRef]; var error: String?
  var id: String { botId }
}
struct TodayEvent: Decodable, Identifiable { var id: String; var botId: String; var kind: String; var title: String; var body: String?; var occurredAt: String; var routineId: String? }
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
struct ConfirmationField: Decodable, Equatable {
  var label: String
  var value: String
}
struct TodayActionConfirmation: Decodable, Identifiable, Equatable {
  var id: String
  var botId: String
  var botName: String? = nil
  var kind: String? = nil
  var title: String
  var summary: String
  var target: String? = nil
  var fields: [ConfirmationField]? = nil
  var status: String
}
struct TodayNativeTask: Decodable, Identifiable, Equatable {
  var id: String
  var botId: String
  var botName: String? = nil
  var title: String
  var notes: String? = nil
  var summary: String? = nil
  var status: String
}
struct TodayLearningRevisionState: Decodable {
  var text: String
}
struct TodayLearningRevision: Decodable, Identifiable {
  var id: String; var target: String; var name: String; var action: String; var reason: String; var next: TodayLearningRevisionState
}
struct TodayLearningProposal: Decodable, Identifiable {
  var botId: String; var botName: String; var revision: TodayLearningRevision
  var id: String { "\(botId):\(revision.id)" }
}
struct TodayOverview: Decodable {
  var generatedAt: String; var since: String; var items: [TodayItem]; var events: [TodayEvent]; var unavailableBots: [String]; var frontier: String; var hasMore: Bool; var upcoming: [Routine]?
  var morningBrief: TodayMorningBrief? = nil
  var confirmations: [TodayActionConfirmation]? = nil
  var tasks: [TodayNativeTask]? = nil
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
  }
}
extension View {
  func pollWhileActive(id: String, every interval: Duration, _ action: @escaping () async -> Void) -> some View {
    modifier(ActivePoll(id: id, interval: interval, action: action))
  }
}
struct TodayView: View {
  var openBot: () -> Void
  @Environment(AppStore.self) private var store
  @Environment(\.colorScheme) private var scheme
  @State private var value: TodayOverview?
  @State private var error: String?
  /// A refresh the person asked for. Each action below has its own flag, so one item working never
  /// greys out the rest of Today.
  @State private var refreshing = false
  @State private var busyProposals: Set<String> = []
  @State private var busyTasks: Set<String> = []
  @State private var markingCaughtUp = false
  @State private var briefExpanded = false
  @State private var loadId = UUID()
  /// The ETag of the overview shown, so an unchanged poll skips decoding it again.
  @State private var applied: String?
  /// When this device last confirmed the overview. A 304 keeps the overview's own generatedAt.
  @State private var checkedAt: Date?
  @Environment(\.dynamicTypeSize) private var typeSize
  var body: some View {
    List {
      if let error {
        Section {
          ErrorBanner(message: TodayCopy.failure(error))
          if value == nil {
            Text("Today is unavailable right now.").foregroundStyle(.secondary)
            Button("Retry overview") { Task { await load(manual: true) } }
          }
        }.listRowBackground(Color.clear)
      }
      if value == nil && error == nil {
        Section { TodayLoadingPlaceholder() }.listRowBackground(Color.clear)
      }
      if let value {
        Section {
          ViewThatFits(in: .horizontal) {
            HStack(spacing: 16) { counts(value) }
            VStack(alignment: .leading, spacing: 8) { counts(value) }
          }
          .frame(maxWidth: .infinity, alignment: .leading)
        } footer: {
          Text("Checked \(checkedAt.map { When.format($0, inline: true) } ?? When.format(value.generatedAt, inline: true))")
            .font(.caption).foregroundStyle(Palette.muted)
        }.listRowBackground(Color.clear)
        if let brief = value.morningBrief {
          Section {
            VStack(alignment: .leading, spacing: 8) {
              HStack {
                Text(brief.botName).font(.subheadline.bold())
                Spacer()
                Text(When.format(brief.createdAt, inline: true)).font(.caption).foregroundStyle(Palette.muted)
              }
              let long = TodayBrief.isLong(brief.text)
              MarkdownView(text: brief.text).font(.subheadline)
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
                Button("Open conversation") { open(brief.botId) }
                  .font(.footnote.weight(.medium)).tint(Palette.accent)
              }.buttonStyle(.borderless)
            }.padding(.vertical, 4)
          } header: { sectionTitle("Morning brief") }
            .listRowBackground(Palette.raised(scheme))
        }
        if let confirmations = value.confirmations, !confirmations.isEmpty {
          Section {
            ForEach(confirmations) { confirmation in
              ActionConfirmationCardView(
                confirmation: ActionConfirmation(
                  id: confirmation.id,
                  botId: confirmation.botId,
                  botName: confirmation.botName,
                  kind: confirmation.kind,
                  title: confirmation.title,
                  summary: confirmation.summary,
                  target: confirmation.target,
                  fields: confirmation.fields?.map { ActionConfirmationField(label: $0.label, value: $0.value) },
                  status: confirmation.status
                ),
                showBotName: true,
                onOpen: { open($0) },
                onDone: { applied = nil; Task { await load(manual: true) } },
                onError: { error = $0 }
              )
            }
          } header: { sectionTitle("Actions to confirm") }
            .listRowBackground(Palette.raised(scheme))
        }
        if !attention(value).isEmpty {
          Section {
            ForEach(attention(value)) { item in TodayAttentionRow(item: item) { open(item.botId) } }
          } header: { sectionTitle("Needs your attention") }
            .listRowBackground(Palette.raised(scheme))
        }
        if let proposals = value.learningProposals, !proposals.isEmpty {
          Section {
            ForEach(proposals) { proposal in
              VStack(alignment: .leading, spacing: 6) {
                Text("\(proposal.botName) · \(proposal.revision.name)").font(.headline)
                if !proposal.revision.reason.isEmpty {
                  Text(proposal.revision.reason).font(.caption).foregroundStyle(Palette.muted)
                }
                Text(proposal.revision.next.text).font(.footnote).lineLimit(5)
                let working = busyProposals.contains(proposal.id)
                HStack(spacing: 12) {
                  Button("Approve") {
                    Task { await decideProposal(proposal, decision: "approve") }
                  }.buttonStyle(.accentProminent).disabled(working)
                  Button("Reject", role: .destructive) {
                    Task { await decideProposal(proposal, decision: "reject") }
                  }.buttonStyle(.bordered).disabled(working)
                  if working { ProgressView().controlSize(.small).accessibilityLabel("Saving decision") }
                }
              }.padding(.vertical, 4).buttonStyle(.borderless)
            }
          } header: { sectionTitle("Memory & skill updates") }
            .listRowBackground(Palette.raised(scheme))
        }
        if let tasks = value.tasks, !tasks.isEmpty {
          Section {
            ForEach(tasks) { task in
              VStack(alignment: .leading, spacing: 6) {
                HStack {
                  Text(task.title).font(.headline)
                  Spacer()
                  Text(task.status.replacingOccurrences(of: "_", with: " ")).font(.caption).foregroundStyle(Palette.muted)
                }
                if let notes = task.notes, !notes.isEmpty {
                  Text(notes).font(.footnote).foregroundStyle(.secondary)
                }
                if let summary = task.summary, !summary.isEmpty {
                  Text(summary).font(.caption).foregroundStyle(Palette.muted)
                }
                HStack(spacing: 12) {
                  let working = busyTasks.contains(task.id)
                  Button {
                    Task { await completeTask(task.id) }
                  } label: {
                    HStack(spacing: 6) {
                      if working { ProgressView().controlSize(.small) }
                      Text("Mark done")
                    }
                  }.buttonStyle(.bordered).disabled(working)
                  Button("Open \(task.botName ?? botName(task.botId))") { open(task.botId) }
                    .font(.footnote).tint(Palette.accent)
                }
              }.padding(.vertical, 4).buttonStyle(.borderless)
            }
          } header: { sectionTitle("Tasks") }
            .listRowBackground(Palette.raised(scheme))
        }
        Section {
          if value.events.isEmpty { Text("You're caught up. New results will appear here.").font(.subheadline).foregroundStyle(Palette.muted) }
          ForEach(value.events) { event in
            let name = botName(event.botId)
            Button { open(event.botId, routine: event.routineId) } label: {
              recapRow(event.botId, name: name, title: EventCopy.headline(event), detail: name + " · " + When.format(event.occurredAt))
            }.accessibilityIdentifier("today.event." + event.id)
          }
          if value.hasMore {
            Text("More results are waiting. Mark this page caught up to see them.").font(.caption).foregroundStyle(Palette.muted).fixedSize(horizontal: false, vertical: true)
          }
          HStack(spacing: 8) {
            Button(value.hasMore ? "Mark this page caught up" : "Mark caught up") { markCaughtUp(value) }
              .font(.subheadline.weight(.medium)).tint(Palette.accent)
              .disabled(markingCaughtUp || !store.connected).accessibilityIdentifier("markTodaySeen")
            if markingCaughtUp { ProgressView().controlSize(.small).accessibilityLabel("Marking caught up") }
          }
        } header: {
          VStack(alignment: .leading, spacing: 4) {
            sectionTitle("Since you were away")
            Text("Since \(When.format(value.since, inline: true))").font(.caption).textCase(nil).foregroundStyle(Palette.muted)
          }
        }.listRowBackground(Color.clear)
        let working = active(value).filter { item in !attention(value).contains { $0.botId == item.botId } }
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
    .refreshable { await load(manual: true) }
    // A split-view transition can cancel the view task while its first read is pending.
    .onAppear { Task { await load() } }
    .onChange(of: store.scope) { _, _ in value = nil; applied = nil; checkedAt = nil; Task { await load() } }
    .pollWhileActive(id: store.scope ?? "", every: .seconds(30)) { await load() }
  }
  private func sectionTitle(_ title: String) -> some View {
    Text(title).font(.caption.weight(.semibold)).tracking(1.1).textCase(.uppercase).foregroundStyle(Palette.muted).fixedSize(horizontal: false, vertical: true)
  }
  @ViewBuilder private func counts(_ value: TodayOverview) -> some View {
    if attention(value).isEmpty {
      Label(value.unavailableBots.isEmpty ? "All clear" : "No requests in checked assistants", systemImage: "checkmark")
        .font(.subheadline.weight(.medium)).foregroundStyle(Palette.accent)
    } else { count(attention(value).count, "need you") }
    count(active(value).filter { item in !attention(value).contains { $0.botId == item.botId } }.count, "at work")
    count(value.events.filter { $0.kind == "completed" }.count, "finished")
  }
  private func count(_ number: Int, _ label: String) -> some View {
    HStack(alignment: .firstTextBaseline, spacing: 4) {
      Text("\(number)").fontWeight(.semibold).monospacedDigit().foregroundStyle(Color.primary)
      Text(label).foregroundStyle(Palette.muted)
    }.font(.subheadline).accessibilityElement(children: .combine)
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
  private func attention(_ value: TodayOverview) -> [TodayItem] {
    value.items.filter { $0.error != nil || (!$0.attention.isEmpty || [.blocked, .interrupted, .failed].contains($0.activity.state)) }
  }
  private func active(_ value: TodayOverview) -> [TodayItem] {
    value.items.filter { $0.error == nil && [.thinking, .working, .waiting].contains($0.activity.state) }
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
    let id = UUID(); loadId = id
    let since = value == nil ? nil : applied
    let response: (value: TodayOverview?, etag: String?)? = await store.run(busy: manual ? $refreshing : nil, error: $error, current: { loadId == id }) {
      try await $0.api.changed("/today", since: since)
    }
    guard let response else { return }
    if let overview = response.value { value = overview; applied = response.etag }
    checkedAt = Date(); if error != nil { error = nil }
  }
  /// Today's error, which also buzzes when an action the person took fails.
  private var actionError: Binding<String?> {
    Binding(get: { error }, set: { error = $0; if $0 != nil { store.buzz(.failed) } })
  }
  /// One item's in-flight flag inside a set of them.
  private func flag(_ ids: Binding<Set<String>>, _ id: String) -> Binding<Bool> {
    Binding(get: { ids.wrappedValue.contains(id) }, set: { if $0 { ids.wrappedValue.insert(id) } else { ids.wrappedValue.remove(id) } })
  }
  private func markCaughtUp(_ snapshot: TodayOverview) {
    guard !markingCaughtUp else { return }
    markingCaughtUp = true
    Task {
      let marked: Void? = await store.run(busy: $markingCaughtUp, error: actionError) { try await $0.api.markTodaySeen(snapshot) }
      if marked != nil { store.buzz(.decided); await load() }
    }
  }
  private func decideProposal(_ proposal: TodayLearningProposal, decision: String) async {
    guard !busyProposals.contains(proposal.id) else { return }
    busyProposals.insert(proposal.id)
    let ok: EmptyResponse? = await store.run(busy: flag($busyProposals, proposal.id), error: actionError) {
      try await $0.api.write(
        "/bots/\(APIClient.component(proposal.botId))/learning/proposals/\(APIClient.component(proposal.revision.id))/\(decision)",
        [String: String]()
      )
    }
    if ok != nil { store.buzz(.decided); applied = nil; await load(manual: true) }
  }
  private func completeTask(_ taskId: String) async {
    struct Body: Encodable { var status: String }
    guard !busyTasks.contains(taskId) else { return }
    busyTasks.insert(taskId)
    let ok: EmptyResponse? = await store.run(busy: flag($busyTasks, taskId), error: actionError) {
      try await $0.api.write("/tasks/\(APIClient.component(taskId))", Body(status: "done"), method: "PATCH")
    }
    if ok != nil { store.buzz(.decided); applied = nil; await load(manual: true) }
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
  func decideConfirmation(botId: String, id: String, decision: String, note: String? = nil) async throws {
    struct Body: Encodable { var decision: String; var note: String? }
    let trimmed = note?.trimmingCharacters(in: .whitespacesAndNewlines)
    let _: EmptyResponse = try await write(
      "/bots/\(APIClient.component(botId))/confirmations/\(APIClient.component(id))",
      Body(decision: decision, note: trimmed?.isEmpty == false ? trimmed : nil)
    )
  }
}

/// Interactive confirmation card shared by Today and 1:1 chat. Pressing Return on the optional note
/// field submits Approve, and settling records a lingering receipt in `SettledRequests`.
struct ActionConfirmationCardView: View {
  var confirmation: ActionConfirmation
  var disabled = false
  var showBotName = false
  var onOpen: ((String) -> Void)? = nil
  var onDone: (() -> Void)? = nil
  var onError: ((String?) -> Void)? = nil
  @Environment(AppStore.self) private var store
  @Environment(\.colorScheme) private var scheme
  @State private var note = ""
  @State private var busy = false
  @State private var settled: String?
  @State private var cardError: String?
  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack {
        Text(confirmation.kindLabel)
          .font(.caption.weight(.semibold))
          .foregroundStyle(Palette.attention)
          .padding(.horizontal, 8).padding(.vertical, 2)
          .background(Palette.attention.opacity(0.16), in: Capsule())
        Spacer()
        if showBotName, let botName = confirmation.botName, !botName.isEmpty {
          Text(botName).font(.caption.weight(.medium)).foregroundStyle(Palette.muted)
        }
      }
      Text(confirmation.title).font(.headline)
      if !confirmation.summary.isEmpty {
        Text(confirmation.summary).font(.subheadline).foregroundStyle(.secondary)
      }
      if let target = confirmation.target, !target.isEmpty {
        Text(target).font(.caption).foregroundStyle(Palette.muted)
      }
      if let fields = confirmation.fields, !fields.isEmpty {
        VStack(alignment: .leading, spacing: 4) {
          ForEach(Array(fields.enumerated()), id: \.offset) { _, field in
            HStack(alignment: .firstTextBaseline, spacing: 6) {
              Text("\(field.label):").font(.caption.weight(.semibold)).foregroundStyle(Palette.muted)
              Text(field.value).font(.caption).foregroundStyle(.primary)
            }
          }
        }
        .padding(8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Palette.surface(scheme), in: RoundedRectangle(cornerRadius: 8))
      }
      if let settled {
        Text(settled == "approved" ? "Approved. Continuing…" : "Declined.")
          .font(.footnote).foregroundStyle(Palette.muted)
      } else {
        TextField("Optional note…", text: $note)
          .textFieldStyle(.roundedBorder)
          .submitLabel(.done)
          .disabled(busy || disabled)
          .onSubmit {
            guard !busy, !disabled, settled == nil else { return }
            Task { await decide("approved") }
          }
          .accessibilityIdentifier("confirmationNote.\(confirmation.id)")
        HStack(spacing: 12) {
          Button("Approve") { Task { await decide("approved") } }
            .buttonStyle(.accentProminent)
            .disabled(busy || disabled)
          if busy { ProgressView().controlSize(.small).accessibilityLabel("Sending decision") }
          Button("Decline", role: .destructive) { Task { await decide("declined") } }
            .buttonStyle(.bordered)
            .disabled(busy || disabled)
          if let onOpen {
            Button("Open chat") { onOpen(confirmation.botId) }
              .buttonStyle(.bordered)
              .disabled(busy)
          }
        }
        if let cardError, onError == nil {
          ErrorBanner(message: cardError)
        }
      }
    }
    .padding(.vertical, 4)
    .buttonStyle(.borderless)
    .accessibilityElement(children: .contain)
    .accessibilityIdentifier("confirmation.\(confirmation.id)")
  }
  private func decide(_ decision: String) async {
    guard !busy, !disabled, settled == nil else { return }
    cardError = nil
    onError?(nil)
    let ok: Void? = await store.run(
      busy: $busy,
      error: Binding(get: { cardError }, set: { cardError = $0; onError?($0); if $0 != nil { store.buzz(.failed) } })
    ) {
      try await $0.api.decideConfirmation(botId: confirmation.botId, id: confirmation.id, decision: decision, note: note)
    }
    guard ok != nil else { return }
    store.buzz(.decided)
    settled = decision
    SettledRequests.shared.remember(
      botId: confirmation.botId,
      requestId: "confirm:\(confirmation.id)",
      text: decision == "approved" ? "Approved: \(confirmation.title)" : "Declined: \(confirmation.title)"
    )
    onDone?()
  }
}

struct MemoryEntry: Codable, Identifiable, Equatable { var id: String; var text: String }
struct MemoryDocument: Decodable, Identifiable {
  var target: String; var label: String; var revision: String; var enabled: Bool
  var entries: [MemoryEntry]; var charLimit: Int; var charCount: Int
  var id: String { target }
  func drafts() -> [MemoryDraft] { entries.map(MemoryDraft.init) }
  func isChanged(_ drafts: [MemoryDraft]) -> Bool { drafts.map { MemoryEntry(id: $0.entryId, text: $0.text) } != entries }
}
/// A memory entry being edited. A new entry has no server id until it is saved.
struct MemoryDraft: Identifiable, Equatable {
  var id = UUID().uuidString
  var entryId = ""
  var text = ""
  init() {}
  init(_ entry: MemoryEntry) { entryId = entry.id; text = entry.text }
}
struct ProfileMemory: Decodable {
  var botId: String; var profile: String; var scope: String; var owner: String; var documents: [MemoryDocument]; var notice: String
  var refresh: MemoryRefreshStatus?
  mutating func acceptSavedDocument(_ target: String, from refreshed: ProfileMemory) {
    guard let index = documents.firstIndex(where: { $0.target == target }), let updated = refreshed.documents.first(where: { $0.target == target }) else { return }
    // Unsaved documents retain their original revision so concurrent edits still conflict.
    documents[index] = updated
    refresh = refreshed.refresh; notice = refreshed.notice
  }
}
struct MemoryRefreshStatus: Decodable {
  var revision: String; var state: String; var busy: Bool; var message: String
}
struct MemorySaveEntry: Encodable { var id: String?; var text: String }
struct MemorySave: Encodable {
  var revision: String; var entries: [MemorySaveEntry]
  init(revision: String, drafts: [MemoryDraft]) {
    self.revision = revision
    entries = drafts.map { MemorySaveEntry(id: $0.entryId.isEmpty ? nil : $0.entryId, text: $0.text) }
  }
}
struct MemoryForget: Encodable { var revision: String; var entryId: String }
struct MemoryForgetRequest: Identifiable { var document: MemoryDocument; var entryId: String; var id: String { document.target + entryId } }
extension MemoryDocument {
  /// The server counts each entry's Unicode scalars with no separator. Infer only consistent server overhead.
  func draftSize(_ items: [MemoryDraft]) -> Int? {
    let texts = items.map { $0.text.trimmingCharacters(in: .whitespacesAndNewlines) }
    let size = texts.reduce(0) { $0 + $1.unicodeScalars.count }
    guard texts.count > 1 else { return size }
    guard entries.count > 1 else { return nil }
    let raw = entries.reduce(0) { $0 + $1.text.unicodeScalars.count }
    let extra = charCount - raw, gaps = entries.count - 1
    guard extra >= 0, extra % gaps == 0 else { return nil }
    return size + (extra / gaps) * (texts.count - 1)
  }
}

struct MemoryDrawer: View {
  var botId: String
  var onDirtyChange: (Bool) -> Void = { _ in }
  var onSavingChange: (Bool) -> Void = { _ in }
  @Environment(AppStore.self) private var store
  @State private var value: ProfileMemory?
  @State private var drafts: [String: [MemoryDraft]] = [:]
  @State private var busy = false
  @State private var savingTarget: String?
  @State private var error: String?
  @State private var conflicts: Set<String> = []
  @State private var failures: [String: String] = [:]
  @State private var notices: [String: String] = [:]
  @State private var forget: MemoryForgetRequest?
  @State private var pendingForget: MemoryForgetRequest?
  @State private var confirmReload = false
  @State private var reloadAfterDismiss = false
  @State private var pendingEntryFocus: String?
  @FocusState private var focusedEntry: String?
  @AccessibilityFocusState private var focusedFailure: String?
  private var changed: Bool { value?.documents.contains { $0.isChanged(drafts[$0.target] ?? []) } ?? false }
  var body: some View {
    ScrollViewReader { proxy in
      Form {
        Section {
          Text("What this assistant remembers").font(.title3.weight(.semibold)).accessibilityAddTraits(.isHeader)
          Text("Review and correct the facts saved for this assistant.").font(.subheadline).foregroundStyle(Palette.muted)
          if let value {
            VStack(alignment: .leading, spacing: 6) {
              Text("Assistant: \(value.profile)").font(.subheadline.weight(.semibold))
              Text("Changes apply at the next safe turn boundary. Chat history stays unchanged.")
              Text("Anyone with access to this assistant can reach its memory.")
            }.font(.footnote).foregroundStyle(Palette.muted)
          }
          if !store.connected { Text(value == nil ? "Reconnect to load and edit profile memory." : "You are offline. Reconnect to edit these notes.").font(.footnote).foregroundStyle(Palette.muted) }
          if let refresh = value?.refresh, !refresh.revision.isEmpty, refresh.busy, notices.isEmpty {
            Text(refresh.message).font(.footnote).accessibilityIdentifier("memoryRefreshStatus")
          }
        }
        if busy && savingTarget == nil { Section { ProgressView(value == nil ? "Loading profile memory…" : "Reloading profile memory…") } }
        if let error { Section {
        ErrorBanner(message: error).id("memoryLoadError").accessibilityElement(children: .combine)
          .accessibilityFocused($focusedFailure, equals: "load")
        Button { requestReload() } label: {
          Text("Try loading again").frame(minHeight: 44).contentShape(Rectangle())
        }.buttonStyle(.accentProminent).disabled(busy)
      } }
        ForEach(value?.documents ?? []) { documentSection($0) }
        if error == nil { Section {
          Button("Reload profile memory", action: requestReload).disabled(busy)
        } }
      }.accessibilityIdentifier("memoryForm").householdListBackground()
        .task(id: "\(store.scope ?? ""):\(botId)") { value = nil; drafts = [:]; await load() }
        .onChange(of: changed, initial: true) { _, dirty in onDirtyChange(dirty) }
        .onAppear { onDirtyChange(changed) }
        .onChange(of: savingTarget != nil || pendingForget != nil, initial: true) { _, saving in onSavingChange(saving) }
        .onDisappear { onDirtyChange(false); onSavingChange(false) }
        .onChange(of: pendingEntryFocus) { _, identifier in
          guard let identifier else { return }
          Task { @MainActor in
            await Task.yield()
            proxy.scrollTo(identifier, anchor: .center)
            focusedEntry = identifier; pendingEntryFocus = nil
          }
        }
        .onChange(of: error) { _, message in
          guard message != nil else { return }
          Task { @MainActor in
            await Task.yield()
            proxy.scrollTo("memoryLoadError", anchor: .center)
            focusedFailure = "load"
          }
        }
        .onChange(of: failures) { old, current in
          guard let target = current.keys.first(where: { current[$0] != old[$0] }) else { return }
          Task { @MainActor in
            await Task.yield()
            proxy.scrollTo("memoryError.\(target)", anchor: .center)
            focusedFailure = target
          }
        }
        .sheet(item: $forget, onDismiss: {
          if let request = pendingForget { pendingForget = nil; forgetEntry(request) }
        }) { request in
          let entry = request.document.entries.first { $0.id == request.entryId }?.text ?? ""
          AssistantConfirmationSheet(title: "Forget this entry?",
            message: "This removes the following entry from this assistant's memory:\n\n\"\(entry)\"",
            acceptLabel: "Forget entry", keepLabel: "Keep entry", destructive: true,
            accept: { pendingForget = request; forget = nil }, keep: { forget = nil })
        }
        .sheet(isPresented: $confirmReload, onDismiss: {
          if reloadAfterDismiss { reloadAfterDismiss = false; Task { await load() } }
        }) {
          AssistantConfirmationSheet(title: "Reload profile memory?", message: "Your unsaved edits will be discarded when the latest memory loads. Copy anything you want to keep first.",
            acceptLabel: "Reload and discard edits", keepLabel: "Keep editing", destructive: true,
            accept: { reloadAfterDismiss = true; confirmReload = false }, keep: { confirmReload = false })
        }
    }
  }
  private func requestReload() {
    guard pendingForget == nil else { return }
    if changed { confirmReload = true } else { Task { await load() } }
  }
  @ViewBuilder private func documentSection(_ document: MemoryDocument) -> some View {
    let target = document.target, items = drafts[target] ?? []
    let changed = document.isChanged(items)
    let conflict = conflicts.contains(target)
    let locked = busy || reloadAfterDismiss || pendingForget != nil || conflict || !document.enabled || !store.connected
    let canAdd = !locked && items.count < 100
    let size = document.draftSize(items)
    let over = size.map { $0 > document.charLimit } ?? false
    Section {
      Text(size.map { "\($0.formatted()) / \(document.charLimit.formatted()) characters" } ?? "Saved size: \(document.charCount.formatted()) / \(document.charLimit.formatted()) characters")
        .font(.footnote).foregroundStyle(over ? Palette.danger : Palette.muted)
      if !document.enabled {
        Text("Editing is disabled for this assistant. You can still read and copy these notes.").font(.footnote).foregroundStyle(Palette.muted)
      }
      if items.isEmpty {
        Text("Nothing saved here yet. Add a fact you want this profile to remember.").font(.subheadline).foregroundStyle(Palette.muted)
      }
      ForEach(Array(items.enumerated()), id: \.element.id) { index, item in
        VStack(alignment: .leading, spacing: 8) {
          Text("\(target == "user" ? "Profile fact" : "Assistant note") \(index + 1)").font(.footnote).foregroundStyle(Palette.muted).accessibilityHidden(true)
          if conflict || !document.enabled || !store.connected {
            Text(item.text).font(.body).foregroundStyle(Color.primary).textSelection(.enabled)
              .frame(maxWidth: .infinity, alignment: .leading)
              .accessibilityIdentifier("memoryEntry.\(target).\(index + 1)")
              .accessibilityLabel("\(target == "user" ? "Profile fact" : "Assistant note") \(index + 1)")
              .accessibilityValue(item.text)
          } else {
            TextField("Enter a fact to remember", text: text(document, item.id), axis: .vertical)
              .lineLimit(3...8).disabled(busy || reloadAfterDismiss || pendingForget != nil || !store.connected)
              .focused($focusedEntry, equals: item.id)
              .accessibilityLabel("\(target == "user" ? "Profile fact" : "Assistant note") \(index + 1)")
              .accessibilityIdentifier("memoryEntry.\(target).\(index + 1)")
          }
        }.padding(.vertical, 4).id(item.id)
        if item.entryId.isEmpty {
          Button("Remove new entry") { drafts[target]?.removeAll { $0.id == item.id }; notices[target] = nil }.disabled(locked)
        } else {
          Button("Forget…", role: .destructive) { forget = MemoryForgetRequest(document: document, entryId: item.entryId) }
            .disabled(locked || changed).accessibilityIdentifier("memoryForget.\(target).\(index + 1)")
        }
      }
      if let size, over {
        Text("This document is \((size - document.charLimit).formatted()) characters over the limit. Shorten or remove an entry before saving.")
          .font(.footnote).foregroundStyle(Palette.danger)
      }
      Button {
        let entry = MemoryDraft(); drafts[target, default: []].append(entry)
        notices[target] = nil; pendingEntryFocus = entry.id
      } label: {
        Label("Add memory", systemImage: "plus").foregroundStyle(canAdd ? Palette.accent : Palette.muted)
          .frame(minHeight: 44).contentShape(Rectangle())
      }.disabled(!canAdd).accessibilityIdentifier("memoryAdd.\(target)")
      Button { save(document) } label: {
        Text("Save memories").frame(maxWidth: .infinity, minHeight: 44).contentShape(Rectangle())
      }.buttonStyle(.accentProminent)
        .disabled(locked || !changed || over || items.contains { $0.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty })
        .accessibilityIdentifier("memorySave.\(target)")
      if savingTarget == target { ProgressView("Saving memories…").font(.footnote).foregroundStyle(Palette.muted) }
      if changed {
        Button("Discard edits") {
          drafts[target] = document.drafts(); notices[target] = nil
          if !conflict { failures[target] = nil }
        }.disabled(busy || pendingForget != nil).accessibilityIdentifier("memoryDiscard.\(target)")
      }
      if let failure = failures[target] {
        ErrorBanner(message: failure + (conflict ? (changed ? " Your edits are kept. Copy any text you want to keep, then reload profile memory to continue." : " Reload profile memory before editing again.") : ""))
          .id("memoryError.\(target)").accessibilityFocused($focusedFailure, equals: target)
      }
      if let notice = notices[target] {
        Text(notice).font(.footnote).foregroundStyle(Palette.accent).accessibilityIdentifier("memorySaved.\(target)")
      }
    } header: { Text(target == "user" ? "About this profile" : document.label).font(.subheadline.weight(.semibold)).foregroundStyle(Palette.muted) }
  }
  private func text(_ document: MemoryDocument, _ id: String) -> Binding<String> {
    Binding(get: { drafts[document.target]?.first { $0.id == id }?.text ?? "" }, set: { text in
      guard let index = drafts[document.target]?.firstIndex(where: { $0.id == id }) else { return }
      drafts[document.target]?[index].text = text; notices[document.target] = nil
    })
  }
  private func path(_ document: MemoryDocument) -> String { "/bots/\(APIClient.component(botId))/memory/\(APIClient.component(document.target))" }
  private func load() async {
    error = nil
    let result: ProfileMemory? = await store.run(busy: $busy, error: $error) { try await $0.api.get("/bots/\(APIClient.component(botId))/memory") }
    guard let result else { return }
    value = result; conflicts = []; failures = [:]; notices = [:]
    drafts = Dictionary(uniqueKeysWithValues: result.documents.map { ($0.target, $0.drafts()) })
  }
  private func save(_ document: MemoryDocument) {
    mutate(document) { api in try await api.write(path(document), MemorySave(revision: document.revision, drafts: drafts[document.target] ?? []), method: "PATCH") }
  }
  private func forgetEntry(_ request: MemoryForgetRequest) {
    mutate(request.document) { api in try await api.write(path(request.document), MemoryForget(revision: request.document.revision, entryId: request.entryId), method: "DELETE") }
  }
  private func mutate(_ document: MemoryDocument, _ operation: @escaping (APIClient) async throws -> ProfileMemory) {
    let target = document.target
    busy = true; savingTarget = target; failures[target] = nil; notices[target] = nil
    Task {
      defer { savingTarget = nil }
      switch await store.attempt(busy: $busy, { try await operation($0.api) }) {
      case .success(let result)?:
        guard let updated = result.documents.first(where: { $0.target == target }) else { return }
        value?.acceptSavedDocument(target, from: result); drafts[target] = updated.drafts()
        notices[target] = result.refresh?.message ?? "Saved."
      case .failure(let failure)?:
        failures[target] = failure.localizedDescription
        if (failure as? APIError)?.status == 409 { conflicts.insert(target) }
      case nil: break
      }
    }
  }
}

struct RoutineTemplate: Decodable, Identifiable { var id: String; var name: String; var prompt: String; var schedule: String; var description: String }
struct SchedulePreview: Decodable {
  var botId: String; var schedule: String; var timezone: String; var nextRuns: [String]; var kind: String
  /// Full run date and time in the routine's timezone, which decides when the schedule fires, like the web.
  func label(_ run: String, locale: Locale = .current) -> String {
    guard let date = ServerDate.parse(run) else { return run }
    let zone = TimeZone(identifier: timezone)
    let formatter = Self.formatters.formatter(locale: locale, zone: zone ?? .gmt)
    return formatter.string(from: date) + (zone == nil ? " UTC" : "")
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
struct RoutineRunReceipt: Codable {
  var requestId: String; var routineId: String; var botId: String; var status: String; var message: String?; var startedAt: String; var finishedAt: String?
  /// A finished trial no longer blocks starting another.
  var finished: Bool { status == "completed" || status == "failed" }
  var summary: String {
    let head: String
    switch status {
    case "accepted": head = "Trial run started. WildBots will finish it even if you close this screen."
    case "completed": head = "Trial run completed."
    case "failed": head = "Trial run failed."
    default: head = "The run's outcome is unknown. Review its result before starting another."
    }
    return message.flatMap { $0.isEmpty ? nil : head + " " + $0 } ?? head
  }
}
/// The button and result list under a routine's schedule, shared by the card and the editor.
struct RoutineSchedulePreview: View {
  var botId: String
  var schedule: String
  var onReady: ((String) -> Void)? = nil
  @Environment(AppStore.self) private var store
  @State private var preview: SchedulePreview?
  @State private var requested = ""
  @State private var busy = false
  @State private var error: String?
  var body: some View {
    Button(busy ? "Checking schedule…" : "Preview schedule") { load() }
      .disabled(busy || schedule.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !store.connected)
    if let preview, requested == schedule, preview.botId == botId {
      VStack(alignment: .leading, spacing: 4) {
        Text(preview.kind == "once" ? "Scheduled run" : "Next runs").font(.subheadline.bold())
        Text("Server timezone: \(preview.timezone)").font(.footnote)
        ForEach(preview.nextRuns, id: \.self) { Text(preview.label($0)).font(.footnote) }
        Text("The WildBots server controls this timezone.").font(.caption).foregroundStyle(.secondary)
      }
    }
    if let error, requested == schedule { ErrorBanner(message: error) }
  }
  private func load() {
    let asked = schedule
    busy = true; error = nil; preview = nil; requested = asked
    Task {
      let value: SchedulePreview? = await store.run(busy: $busy, error: $error, current: { requested == asked }) {
        try await $0.api.write("/routines/preview", ["botId": botId, "schedule": asked])
      }
      if let value { preview = value; onReady?(asked) }
    }
  }
}
/// A saved routine's preview, results link and one-off trial, like the web card's controls.
struct RoutineEnhancements: View {
  var routine: Routine
  var disabled = false
  @Environment(AppStore.self) private var store
  @State private var receipt: RoutineRunReceipt?
  @State private var busy = false
  @State private var error: String?
  @State private var runConfirm = false
  @State private var retrySameRun = false
  private var receiptKey: String { "routine.run.\(store.scope ?? "").\(routine.id)" }
  var body: some View {
    RoutineSchedulePreview(botId: routine.botId, schedule: routine.schedule)
    NavigationLink("View results") { RoutineResultsView(botId: routine.botId, routineId: routine.id) }
    if let receipt, !receipt.finished {
      Button(busy ? "Checking…" : "Check run status") { checkRun(receipt.requestId) }.disabled(busy || disabled || !store.connected)
    } else {
      Button(busy ? "Starting…" : "Try once") { startRun() }.disabled(busy || disabled || !store.connected)
    }
    if retrySameRun {
      Button("Retry the same request") { runConfirm = true }.disabled(busy || disabled || !store.connected)
        .accessibilityHint("Sends the saved request again and may run this routine. Uses the same request ID.")
      Text("Retry sends the saved request again and may run this routine. It uses the same request ID.")
        .font(.caption).foregroundStyle(Palette.muted)
    }
    Text(receipt.map { !$0.finished } == true
      ? "Check the saved run's status before starting another. Checking does not run it again."
      : "Try once runs this routine now. WildBots may move the next run or finish a one-time routine. Paused recurring routines stay paused.").font(.caption).foregroundStyle(Palette.muted)
      .task(id: "\(store.scope ?? ""):\(routine.id)") {
        receipt = UserDefaults.standard.data(forKey: receiptKey).flatMap { try? JSONDecoder().decode(RoutineRunReceipt.self, from: $0) }
      }
      .task(id: receipt?.status) {
        while receipt?.status == "accepted", !Task.isCancelled {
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
          Text("Escalate with alarm")
          Text("Sound an AlarmKit alert when this routine runs or fails.").font(.caption).foregroundStyle(Palette.muted)
        }
      }.tint(Palette.accent).accessibilityIdentifier("routineAlarm-\(routine.id)")
    }
  }
  private func saveReceipt(_ value: RoutineRunReceipt, key: String) { receipt = value; if let data = try? JSONEncoder().encode(value) { UserDefaults.standard.set(data, forKey: key) } }
  private func startRun() {
    guard store.api != nil else { return }
    let key = receiptKey
    let requestId = retrySameRun ? (receipt?.requestId ?? UUID().uuidString) : UUID().uuidString
    retrySameRun = false
    let pending = RoutineRunReceipt(requestId: requestId, routineId: routine.id, botId: routine.botId, status: "uncertain", message: "Checking admission. This run will not be automatically retried.", startedAt: ISO8601DateFormatter().string(from: Date()))
    saveReceipt(pending, key: key); busy = true; error = nil
    Task {
      switch await store.attempt(busy: $busy, { (context) -> RoutineRunReceipt in
        try await context.api.write("/routines/\(APIClient.component(routine.id))/run", ["requestId": requestId])
      }) {
      case .success(let value)?: saveReceipt(value, key: key)
      case .failure(let failure)?:
        if let failure = failure as? APIError, (400..<500).contains(failure.status) {
          error = failure.localizedDescription
          var rejected = pending; rejected.status = "failed"; rejected.message = failure.message; saveReceipt(rejected, key: key)
        } else { error = failure.localizedDescription + " Check this run's status before starting another." }
      case nil: break
      }
    }
  }
  private func checkRun(_ id: String) {
    busy = true; error = nil
    Task { defer { busy = false }; await fetchRun(id) }
  }
  private func fetchRun(_ id: String) async {
    let key = receiptKey
    switch await store.attempt({ (context) -> RoutineRunReceipt in
      try await context.api.get("/routines/\(APIClient.component(routine.id))/runs/\(APIClient.component(id))")
    }) {
    case .success(let value)?: saveReceipt(value, key: key); retrySameRun = false
    case .failure(let failure)?:
      error = failure.localizedDescription
      if (failure as? APIError)?.status == 404 { retrySameRun = true }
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
    let title = item.error ?? question?.title ?? item.activity.detail ?? item.activity.state.label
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
