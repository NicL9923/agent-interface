import SwiftUI

struct SearchHit: Decodable, Identifiable {
  var botId: String; var botName: String; var sessionId: String; var title: String; var snippet: String; var routineId: String?; var resultId: String?; var messageId: String?; var offset: Int?
  var updatedAt: String? = nil
  var seq: Int? = nil
  var id: String { "\(botId):\(sessionId):\(messageId ?? resultId ?? "\(offset ?? -1):\(title)")" }
}
struct SearchResponse: Decodable {
  var hits: [SearchHit]
  var unavailableBots: [String]
  var nextCursor: String?
  var routinesUnavailable: Bool?
  func appending(_ page: SearchResponse) -> SearchResponse {
    SearchResponse(hits: hits + page.hits, unavailableBots: Array(Set(unavailableBots + page.unavailableBots)),
                   nextCursor: page.nextCursor, routinesUnavailable: routinesUnavailable == true || page.routinesUnavailable == true)
  }
  var warning: String? {
    var messages: [String] = []
    if !unavailableBots.isEmpty { messages.append("Could not search \(unavailableBots.count) assistant(s).") }
    if routinesUnavailable == true { messages.append("Routine results may be incomplete.") }
    return messages.isEmpty ? nil : messages.joined(separator: " ")
  }
  static func path(query: String, botId: String? = nil, cursor: String? = nil) -> String {
    var path = "/search?q=\(query.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? "")"
    if let botId { path += "&botId=\(APIClient.component(botId))" }
    if let cursor { path += "&cursor=\(APIClient.component(cursor))" }
    return path
  }
}
struct HistoryPage: Decodable { var botId: String; var sessionId: String; var messages: [Message]; var offset: Int; var hasMore: Bool; var targetMessageId: String? }
struct SavedItem: Codable, Identifiable, Equatable { var id: String; var botId: String; var kind: String; var sessionId: String?; var routineId: String?; var resultId: String?; var messageId: String?; var offset: Int?; var title: String; var createdAt: String }
struct SavedPointer: Encodable { var botId: String; var kind: String; var sessionId: String?; var routineId: String?; var resultId: String?; var messageId: String?; var offset: Int?; var title: String }
extension SavedPointer {
  /// The same pointer saved again. With a message to find, the server looks up its page afresh.
  init(restoring item: SavedItem) {
    self.init(botId: item.botId, kind: item.kind, sessionId: item.sessionId, routineId: item.routineId,
      resultId: item.resultId, messageId: item.messageId, offset: item.messageId == nil ? item.offset : nil, title: item.title)
  }
}
struct UsageSummary: Decodable { var botId: String; var sessions: Int; var inputTokens: Int; var outputTokens: Int; var actualCost: Double?; var estimatedCost: Double?; var partial: Bool; var cachedInputTokens: Int? = nil; var bySource: [SourceUsage]? = nil }
struct AutomationOverview: Decodable {
  var routines: [Routine]
  var usage: [UsageSummary]
  var unavailableBots: [String]
  var days: Int? = nil
  var backgroundLimit: BackgroundLimit? = nil
  static func path(days: Int) -> String {
    days == 7 || days == 90 ? "/automations?days=\(days)" : "/automations"
  }
}
struct Starter: Decodable, Identifiable { var id: String; var title: String; var prompt: String }
/// Searches on their way. Any change to the query makes every one still pending stale, and an
/// answer applies only while the query is still the one it was asked for, success or failure. So a
/// submitted search overtaken by typing, even back to the query already shown, never replaces it.
struct SearchRequests: Equatable {
  private(set) var token = 0
  mutating func queryChanged() { token += 1 }
  mutating func start() -> Int { token += 1; return token }
  func applies(_ request: Int, asked: String, query: String) -> Bool {
    request == token && asked == DiscoveryView.trimmed(query)
  }
}
/// One root window owns this session until its account changes. Returning from a
/// chat or reopening Search keeps every page, without writing search terms to disk.
@MainActor @Observable final class DiscoverySession {
  var tab = "search"
  var query = ""
  var botID = ""
  var results: SearchResponse?
  var snippets: [String: String] = [:]
  var searchedQuery = ""
  var saved: [SavedItem] = []
  init() {
    #if DEBUG
    if let capture = DebugFixtures.captureDiscoveryTab {
      tab = capture == "history" ? "search" : capture
      if tab == "search" { query = "dinner" }
    }
    #endif
  }
}

struct DiscoveryView: View {
  @Environment(AppStore.self) private var store
  @Environment(\.colorScheme) private var scheme
  private struct Bookmark: Hashable { var botId: String; var sessionId: String; var messageId: String? }
  @State private var pinned: Set<Bookmark> = []
  @State private var pageTitle = "Conversation history"
  @Bindable var session: DiscoverySession
  private var tab: String { get { session.tab } nonmutating set { session.tab = newValue } }
  private var query: String { get { session.query } nonmutating set { session.query = newValue } }
  private var results: SearchResponse? { session.results }
  @AccessibilityFocusState private var resultFocus: String?
  @State private var returningTo: String?
  @State private var undo = UndoQueue()
  @Environment(\.dynamicTypeSize) private var typeSize
  private var hits: [SearchHit] { results?.hits ?? [] }
  private var saved: [SavedItem] { get { session.saved } nonmutating set { session.saved = newValue } }
  @State private var overview: AutomationOverview?
  private var usageDays: Int { overview?.days ?? 30 }
  private func loadOverview(_ api: APIClient, days: Int? = nil) async throws {
    let window = days ?? usageDays
    let scope = store.publishableScope, token = api.token, request = loadId
    var fetched: AutomationOverview = try await api.get(AutomationOverview.path(days: window))
    guard request == loadId, store.publishableScope == scope, store.api === api, api.token == token else { return }
    if fetched.days == nil { fetched.days = window }
    overview = fetched
    store.publishRoutinesSnapshot(fetched.routines)
  }
  /// The history page last opened. It stays while the pushed page animates away.
  @State private var page: HistoryPage?
  /// Whether the history page is pushed.
  @State private var historyShown = false
  @State private var error: String?
  @State private var notice: String?
  @State private var busy = false
  @State private var loadId = UUID()
  /// The history being opened. Leaving the tab forgets it, so a late page cannot replace the new tab.
  @State private var historyRequest: UUID?
  /// The saved reply a history page opened at, highlighted and scrolled to as on the web.
  @State private var savedMessage: String?
  @State private var scrollRequest: UUID?
  @FocusState private var searchFocused: Bool
  /// Numbers each search, so only the latest one's results are shown.
  @State private var requests = SearchRequests()
  /// The query the shown results answer, so a debounce after Enter does not search again.
  private var searchedQuery: String { get { session.searchedQuery } nonmutating set { session.searchedQuery = newValue } }
  @State private var searching = false
  var body: some View {
    list
      // A conversation opens as a pushed page: the edge swipe goes back, and the results keep
      // their scroll position underneath.
      .navigationDestination(isPresented: $historyShown) { historyPage }
      .onChange(of: historyShown) { _, shown in if !shown { closeHistory() } }
      .onAppear {
        if let returningTo { resultFocus = returningTo; self.returningTo = nil }
      }
      .onDisappear {
        requests.queryChanged(); searching = false
        if !historyShown { historyRequest = nil; loadId = UUID(); busy = false }
      }
      .onAppear(perform: focusSearchIfAsked).onChange(of: store.searchFocusPending) { _, _ in focusSearchIfAsked() }
      .onAppear(perform: openSavedIfAsked).onChange(of: store.savedRequest) { _, _ in openSavedIfAsked() }
  }
  private func openSavedIfAsked() {
    guard store.savedRequest != nil else { return }
    store.savedRequest = nil
    tab = "saved"
    historyShown = false
  }
  /// Cmd+F from anywhere opens Search with the keyboard ready.
  private func focusSearchIfAsked() {
    guard store.searchFocusPending else { return }
    store.searchFocusPending = false
    tab = "search"
    historyShown = false
    Task { @MainActor in searchFocused = true }
  }
  private func cancelHistory() {
    guard historyRequest != nil else { return }
    historyRequest = nil; loadId = UUID(); busy = false
  }
  /// Leaving a history page forgets it, so a late page cannot open it again.
  private func closeHistory() {
    cancelHistory(); error = nil; notice = nil
  }
  /// A small labelled pill with the full 44-point touch target around it.
  private func pill(_ title: String) -> some View {
    Text(title).font(.subheadline.weight(.semibold))
      .padding(.horizontal, 12).padding(.vertical, 6)
      .background(Palette.accent.opacity(0.14), in: Capsule())
      .frame(minHeight: 44).contentShape(Rectangle())
  }
  private func loadingRow(_ title: String) -> some View {
    HStack(spacing: 10) {
      ProgressView()
      Text(title).foregroundStyle(Palette.muted)
    }.frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
      .accessibilityElement(children: .combine)
  }
  private var tabButtons: some View {
    ForEach(["search", "saved", "automations"], id: \.self) { value in
      let title = value == "search" ? "Search" : value == "saved" ? "Saved items" : "Automations"
      Button { tab = value } label: {
        Text(title).font(.subheadline).fixedSize(horizontal: false, vertical: true)
          .padding(.horizontal, 8).frame(maxWidth: .infinity, minHeight: 44)
          .background(tab == value ? Palette.accentSoft : Color.clear, in: RoundedRectangle(cornerRadius: 10))
          .contentShape(Rectangle())
      }.buttonStyle(.borderless).accessibilityAddTraits(tab == value ? .isSelected : [])
        .accessibilityIdentifier("discoveryTab.\(value)")
    }
  }
  private var list: some View {
    List {
      Section {
        ViewThatFits(in: .horizontal) {
          HStack(spacing: 4) { tabButtons }.fixedSize(horizontal: true, vertical: false)
          VStack(spacing: 4) { tabButtons }
        }
      }
      if !historyShown, let error { Section { ErrorBanner(message:error) } }
      if !historyShown, let notice { Section { Text(notice) } }
      if tab == "search" {
        Section {
          let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading)) : AnyLayout(HStackLayout(spacing: 4))
          layout {
            TextField("Answers, files, or a topic",text:Binding(get:{ query },set:{ query=Self.clip($0) })).submitLabel(.search).onSubmit { Task { await search() } }.accessibilityLabel("Search conversations").focused($searchFocused)
            if searching { ProgressView().controlSize(.small).accessibilityLabel("Searching") }
            if !query.isEmpty {
              Button { query = ""; searchFocused = true } label: {
                Image(systemName: "xmark.circle.fill").foregroundStyle(Palette.muted)
                  .frame(width: 44, height: 44).contentShape(Rectangle())
              }.buttonStyle(.borderless).accessibilityLabel("Clear search").accessibilityIdentifier("clearSearch")
            }
            Button { Task { await search() } } label: { pill("Search") }.buttonStyle(.borderless)
              .disabled(Self.trimmed(query).isEmpty || busy).accessibilityLabel("Search").accessibilityIdentifier("nativeSearchSubmit")
          }
          if let bots = store.bootstrap?.bots, bots.count > 1 {
            Picker("Filter search by assistant", selection: $session.botID) {
              Text("All assistants").tag("")
              ForEach(bots) { bot in Text(bot.name).tag(bot.id) }
            }.pickerStyle(.menu).accessibilityIdentifier("searchAssistant")
          }
          if busy && historyRequest != nil && !historyShown { loadingRow("Opening conversation…") }
          let duplicateSessions = Self.duplicateSessionIds(in: hits)
          ForEach(hits) { hit in
            Button { returningTo = hit.id; open(hit) } label: {
              HStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 4) {
                  Text(hit.title).font(.headline).foregroundStyle(Color.primary)
                  Text(searchMeta(hit)).font(.caption).foregroundStyle(Palette.muted)
                  Text(session.snippets[hit.id] ?? hit.snippet)
                    .lineLimit(4).font(.footnote).foregroundStyle(Palette.muted)
                }.frame(maxWidth: .infinity, alignment: .leading)
                Image(systemName: "chevron.right").font(.caption).foregroundStyle(Palette.muted)
              }
            }.accessibilityFocused($resultFocus, equals: hit.id)
              .accessibilityIdentifier(Self.resultAccessibilityIdentifier(for: hit, duplicateSessions: duplicateSessions))
          }
          if let nextCursor = results?.nextCursor, searchedQuery == Self.trimmed(query) {
            Button("Load more results") { Task { await search(cursor: nextCursor) } }
              .disabled(searching).accessibilityIdentifier("loadMoreSearch")
          }
        } footer: { Text("Searches answers, attachment names and routine previews across your assistants.") }
      } else if tab == "saved" {
        Section {
          if saved.isEmpty {
            // The empty copy waits for the read, so it never flashes before saved items arrive.
            if busy { loadingRow("Loading saved items…") }
            else { Text("No saved items yet. Save a conversation from search or an output from routine results.").foregroundStyle(Palette.muted) }
          }
          ForEach(saved) { item in
            HStack(spacing: 12) {
              Button {
                returningTo = item.id
                if let message = Self.liveMessage(item, bots: store.bootstrap?.bots ?? []) {
                  cancelHistory()
                  Task { await store.openConversation(botId: item.botId, atMessage: message) }
                } else if let session = item.sessionId { Task { await history(item.botId, session, item.offset ?? 0, item.messageId, title: item.title) } }
                else if let routineId = item.routineId { store.routineResult = RoutineResultDestination(botId: item.botId, routineId: routineId, resultId: item.resultId) }
              } label: {
                VStack(alignment: .leading, spacing: 4) {
                  Text(item.title).font(.headline).foregroundStyle(Color.primary)
                  Text("\(name(item.botId)) · \(item.kind == "routine" ? "Routine output" : item.messageId != nil ? "Reply" : "Conversation") · Saved \(When.format(item.createdAt))")
                    .font(.caption).foregroundStyle(Palette.muted)
                }.frame(maxWidth: .infinity, alignment: .leading)
              }.buttonStyle(.borderless).accessibilityFocused($resultFocus, equals: item.id).accessibilityIdentifier("savedItem-" + item.id)
              Button(role: .destructive) { removeSaved(item) } label: { Text("Remove").frame(minWidth: 44, minHeight: 44) }
                .buttonStyle(.borderless).disabled(busy).accessibilityLabel("Remove \(item.title)")
            }.swipeActions {
              Button(role: .destructive) { removeSaved(item) } label: { Label("Remove", systemImage: "trash") }.disabled(busy)
            }
          }
          if busy && !saved.isEmpty { ProgressView().frame(maxWidth: .infinity) }
        } header: { Text("Links to original conversations and routine outputs. Removed originals may be unavailable.").textCase(nil).font(.footnote) }
      } else {
        Section {
          HStack(alignment:.center,spacing:12) {
            Text("Upcoming work, recent failures, recipients and \(usageDays)-day usage.").font(.footnote).foregroundStyle(Palette.muted).frame(maxWidth:.infinity,alignment:.leading)
            Button { Task { await perform { api in try await loadOverview(api) } } } label: { pill("Refresh") }
              .buttonStyle(.borderless).disabled(busy).accessibilityLabel("Refresh").accessibilityIdentifier("refreshAutomations")
          }
          if overview == nil && busy { loadingRow("Loading automations…") }
          else if busy { ProgressView().frame(maxWidth: .infinity) }
          if overview?.routines.isEmpty == true { Text("No routines yet. Create one in assistant settings.") }
          ForEach(overview?.routines ?? []) { row in automationRow(row) }
        }
        Section {
          Picker("Usage timeframe", selection: Binding(get: { usageDays }, set: { days in
            Task { await perform { api in try await loadOverview(api, days: days) } }
          })) {
            ForEach([7, 30, 90], id: \.self) { days in Text("Last \(days) days").tag(days) }
          }.disabled(busy).accessibilityIdentifier("usageTimeframe")
          ForEach(overview?.usage ?? [],id:\.botId) { usage in
            VStack(alignment:.leading,spacing:4) { Text(name(usage.botId)).font(.headline);Text("\(usage.sessions) sessions · \(usage.inputTokens.formatted()) input / \(usage.cachedInputTokens.map { $0 > 0 ? "\($0.formatted()) cached / " : "" } ?? "")\(usage.outputTokens.formatted()) output tokens");Text("Reported cost: \(cost(usage.actualCost))\(usage.partial && usage.actualCost != nil ? " (partial)" : "") · Estimate: \(cost(usage.estimatedCost))") }.font(.footnote)
          }
          if let overview, !overview.unavailableBots.isEmpty { Text("Usage unavailable for \(overview.unavailableBots.count) assistant(s).") }
          UsageBySourceRows(rows: overview?.usage ?? [])
          if let limit = overview?.backgroundLimit {
            BackgroundLimitRows(limit: limit, busy: busy) { tokens in
              Task { await perform { api in
                let _: EmptyResponse = try await api.write("/usage/background-limit", BackgroundLimit.change(tokens), method: "PUT")
                try await loadOverview(api)
              } }
            }
          }
        } header: { Text("Usage over \(usageDays) days") } footer: { Text("Recorded usage, including background work. Estimates and provider invoices may differ. Cached input is usually billed at a lower rate.") }
      }
    }.householdListBackground().viewHeader(tab == "automations" ? "Automations" : "Search & saved",
      tab == "automations" ? "Scheduled work your assistants run" : "Past answers, saved items and automations")
      .onAppear { Task {
        await load()
        #if DEBUG
        if DebugFixtures.captureDiscoveryTab == "history" {
          await search()
          if let hit = hits.first { await history(hit.botId, hit.sessionId, hit.offset ?? 0, hit.messageId, searchHit: true, title: hit.title) }
        }
        #endif
      } }
      .onChange(of: tab) { _, _ in
        historyShown = false; cancelHistory(); returningTo = nil
        requests.queryChanged(); searching = false
        Task { await load() }
      }
      .onChange(of: store.bootstrap?.bots.map(\.id), initial: true) { _, ids in
        if !session.botID.isEmpty && ids?.contains(session.botID) != true { session.botID = "" }
      }
      // Results follow typing after a short pause, as on the web; Enter still searches at once.
      // Any change to the query makes a search still on its way stale, typed or submitted.
      .onChange(of: [query, session.botID]) { _, _ in
        requests.queryChanged(); searching = false; cancelHistory(); clearResults(); error = nil
      }
      .task(id: [query, session.botID, tab]) {
        guard tab == "search", !historyShown else { return }
        do { try await Task.sleep(for: Self.searchDelay) } catch { return }
        let text = Self.trimmed(query)
        if text.count < Self.minimumQuery { requests.queryChanged(); searching = false; clearResults(); return }
        if !searching && text != searchedQuery { await search() }
      }
      .refreshable { await load() }
      .undoToast($undo, undo: restore)
  }
  /// The read-only history pushed from a search hit or saved item.
  @ViewBuilder private var historyPage: some View {
    if let page {
      ScrollViewReader { proxy in
        List {
          if let notice { Section { Text(notice) } }
          Section {
            Text("Read from the server. This view does not change the assistant's active conversation.").font(.footnote).foregroundStyle(Palette.muted)
            Button(pinned.contains(bookmark(page)) ? "Saved" : "Save conversation") {
              savePointer(SavedPointer(botId: page.botId, kind: "session", sessionId: page.sessionId, title: knownConversationTitle(page.botId, page.sessionId)))
            }.buttonStyle(.bordered).tint(Palette.messageMetadata).controlSize(.regular).frame(minHeight: 44).disabled(busy || pinned.contains(bookmark(page)))
            ForEach(AgentHandoff.runs(page.messages), id: \.[0].id) { run in
              AgentExchangeGroupView(messages: run, recipient: name(page.botId), botId: page.botId) {
              ForEach(run) { message in
              HistoryMessageRow(message: message, recipient: name(page.botId), botId: page.botId, userId: store.bootstrap?.user.id ?? "", saved: savedMessage == message.id,
                isPinned: pinned.contains(bookmark(page, message.id)),
                save: message.role == "assistant" && !message.isProgressLine && !message.isInternalActivity ? { saveReply(message, page) } : nil, busy: busy).id(message.id)
              }
              }.environment(\.foundMessage, savedMessage)
            }
            HStack { Button("Previous page") { Task { await history(page.botId,page.sessionId,max(0,page.offset-100)) } }.disabled(busy || page.offset==0); Spacer(); Button("Next page") { Task { await history(page.botId,page.sessionId,page.offset+100) } }.disabled(busy || !page.hasMore) }
          }
        }.householdListBackground()
          .navigationTitle(pageTitle).navigationBarTitleDisplayMode(.inline)
          .safeAreaInset(edge: .top, spacing: 0) { historyToolbar(page) }
          // Runs as the page appears and for each later request, so the saved reply is in view.
          .task(id: scrollRequest) {
            guard let savedMessage else { return }
            await Task.yield()
            withAnimation { proxy.scrollTo(savedMessage, anchor: .top) }
          }
      }
    }
  }
  private func setResults(_ response: SearchResponse?) {
    session.results = response
    let next = response?.hits ?? []
    // Parsed once as results arrive, not on every redraw while the person types.
    session.snippets = Dictionary(next.map { ($0.id, EventCopy.excerpt($0.snippet, limit: 300)) }, uniquingKeysWith: { first, _ in first })
  }
  private func clearResults() {
    searchedQuery = ""
    setResults(nil)
    if notice != nil { notice = nil }
  }
  /// The web's search box `maxLength`; the query sent is the trimmed text.
  static let queryLimit = 200
  static func clip(_ value:String)->String { Utf16Limit.clip(value, to: queryLimit) }
  static func trimmed(_ value:String)->String { value.trimmingCharacters(in:.whitespacesAndNewlines) }
  private static let savedNotice = "Saved. Find it in Saved items."
  private func bookmark(_ page: HistoryPage, _ message: String? = nil) -> Bookmark {
    Bookmark(botId: page.botId, sessionId: page.sessionId, messageId: message)
  }
  private func savePointer(_ pointer: SavedPointer) {
    guard let session = pointer.sessionId else { return }
    let key = Bookmark(botId: pointer.botId, sessionId: session, messageId: pointer.messageId), owner = store.scope
    Task {
      guard !busy, !pinned.contains(key) else { return }
      await perform { api in
        let _: SavedItem = try await api.write("/saved", pointer)
        guard owner == store.scope else { return }
        pinned.insert(key)
        if historyShown, page?.botId == pointer.botId, page?.sessionId == session { notice = Self.savedNotice }
      }
    }
  }
  private func saveReply(_ message: Message, _ page: HistoryPage) {
    guard let api = store.api else { return }
    let owner = store.scope
    Task {
      let suggested = await OnDeviceIntelligence.suggestReferenceTitle(for: message.text)
      guard store.scope == owner, store.api === api else { return }
      savePointer(SavedPointer(botId: page.botId, kind: "session", sessionId: page.sessionId, messageId: message.id, offset: page.offset, title: suggested ?? Self.replyTitle(message.text)))
    }
  }
  private func removeSaved(_ item: SavedItem) {
    Task { guard !busy else { return }; await perform { api in
      let startedScope = store.publishableScope
      let startedToken = api.token
      let request = loadId
      let _: EmptyResponse = try await api.write("/saved/\(APIClient.component(item.id))", [String:String](), method: "DELETE")
      guard request == loadId, store.publishableScope == startedScope, store.api === api, api.token == startedToken else { return }
      saved.removeAll { $0.id == item.id }
      store.publishSavedSpotlight(saved, expectedScope: startedScope, expectedToken: startedToken)
      if item.kind == "session", let session = item.sessionId { pinned.remove(Bookmark(botId: item.botId, sessionId: session, messageId: item.messageId)) }
      undo.show(.removedSaved(item))
    } }
  }
  private func restore(_ change: UndoToast.Change) {
    Task {
      let failure = await store.undo(change)
      await load()
      if let failure { error = failure }
    }
  }
  private func knownConversationTitle(_ bot: String, _ session: String) -> String {
    if let title = hits.first(where: { $0.botId == bot && $0.sessionId == session })?.title { return Utf16Limit.clip(title, to: 120) }
    return saved.first { $0.botId == bot && $0.sessionId == session && $0.messageId == nil }?.title ?? "Saved conversation"
  }
  private func searchMeta(_ hit: SearchHit) -> String {
    let kind = hit.routineId != nil ? "Routine output" : Self.liveMessage(hit, bots: store.bootstrap?.bots ?? []) != nil ? "Current chat" : "Past conversation"
    return "\(name(hit.botId, fallback: hit.botName)) · \(kind)" + (hit.updatedAt.map { " · Updated \(When.format($0))" } ?? "")
  }
  private func historyToolbar(_ page: HistoryPage) -> some View {
    VStack(alignment: .leading, spacing: 4) {
      Button { historyShown = false } label: { Label("Back to results", systemImage: "chevron.left") }
        .buttonStyle(.bordered).controlSize(.regular)
      Text(pageTitle).font(.headline).lineLimit(2)
      HStack(spacing: 6) {
        Text("\(name(page.botId)) · Read-only history").font(.caption).foregroundStyle(Palette.muted)
        if busy { ProgressView().controlSize(.small).accessibilityLabel("Loading") }
      }
      if let error { ErrorBanner(message: error) }
    }.frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 16).padding(.vertical, 8)
      .background(Palette.surface(scheme)).overlay(alignment: .bottom) { Divider() }
  }
  private func automationRow(_ row: Routine) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      Text(row.name).font(.headline)
      HStack {
        Text(name(row.botId)).font(.subheadline)
        Text(row.enabled ? "Enabled" : "Paused").font(.caption.weight(.semibold)).foregroundStyle(Palette.muted)
          .padding(.horizontal, 8).padding(.vertical, 2).overlay(Capsule().strokeBorder(Palette.line))
      }
      Text(row.running == true ? "Running now." : !row.enabled ? "Paused. No runs until you resume." : row.nextRunAt.map { "Next: \(When.format($0))" } ?? "No upcoming run reported")
        .font(.footnote).foregroundStyle(Palette.muted)
      if let status = row.lastStatus {
        Text("Last result: \(Self.routineResultLabel(status))").font(.footnote)
          .foregroundStyle(row.lastError != nil || row.lastDeliveryError != nil ? Palette.danger : Palette.muted)
      }
      if let failure = row.lastError ?? row.lastDeliveryError { Text(failure).foregroundStyle(Palette.danger).font(.footnote) }
      Text("Notify: \(notifyNames(row))").font(.footnote).foregroundStyle(Palette.muted)
      WrapLayout(spacing: 8, lineSpacing: 8) {
        Button("View outputs") { store.routineResult = RoutineResultDestination(botId: row.botId, routineId: row.id) }
        if row.running == true {
          Button("Stop run") { Task { await perform { api in
            let _: StopRunResponse = try await api.write("/routines/\(APIClient.component(row.id))/stop", [String: String]())
            try await loadOverview(api)
          } } }.disabled(busy)
        }
        // Managed main-assistant routines (check-ins and morning brief) are changed from the assistant's details, never paused here.
        if !row.isManaged {
          Button(row.enabled ? "Pause" : "Resume") { Task { await perform { api in
            let _: EmptyResponse = try await store.confirmingIfAsked {
              try await api.write("/routines/\(APIClient.component(row.id))/state", ["enabled": !row.enabled], method: "PATCH")
            }
            try await loadOverview(api)
          } } }.disabled(busy)
        }
      }.buttonStyle(.bordered).controlSize(.large)
    }
  }
  static func routineResultLabel(_ value: String) -> String {
    switch value {
    case "ok", "success", "succeeded": "Succeeded"
    case "error", "failed": "Failed"
    case "delivery_failed": "Delivery failed"
    case "running": "Running"
    case "missed": "Didn't run"
    case "pending": "Pending"
    case "skipped": "Skipped"
    case "cancelled": "Canceled"
    default: value
    }
  }
  /// A saved conversation keeps the title its search hit showed.
  static func conversationTitle(_ hits:[SearchHit],_ sessionId:String)->String {
    let title = Utf16Limit.clip(hits.first { $0.sessionId == sessionId }?.title ?? "", to: 120)
    return title.isEmpty ? "Saved conversation" : title
  }
  nonisolated static func replyTitle(_ text: String) -> String {
    PlainTextTitle.replyTitle(text)
  }
  private func notifyNames(_ row:Routine)->String {
    let names = (row.recipientIds ?? []).map { id in store.bootstrap?.household.first { $0.id == id }?.name ?? "Household member" }
    return names.isEmpty ? "No routine recipients selected" : names.joined(separator:", ")
  }
  private func name(_ id:String, fallback: String = "Assistant")->String { store.bootstrap?.bots.first { $0.id == id }?.name ?? fallback }
  private func cost(_ value:Double?)->String { value.map { String(format:"$%.2f",$0) } ?? "Unknown" }
  private func perform(_ action:(APIClient)async throws->Void) async {
    guard let api=store.api else { return };let scope=store.scope;let startedToken=api.token;let request=UUID();loadId=request;busy=true;error=nil;notice=nil
    defer { if scope==store.scope && request==loadId { busy=false } }
    do { try await action(api) } catch {
      store.handleSessionExpiryIfCurrent(error, client: api, token: startedToken)
      if scope==store.scope && request==loadId { self.error=error.localizedDescription }
    }
    if scope != store.scope { setResults(nil);saved=[];pinned=[];overview=nil;historyShown=false;page=nil;notice=nil }
  }
  private func load() async {
    await perform { api in
      let startedScope = store.publishableScope
      let startedToken = api.token
      if tab == "saved" {
        let request = loadId
        let items: [SavedItem] = try await api.get("/saved")
        guard tab == "saved", request == loadId, store.publishableScope == startedScope,
          store.api === api, api.token == startedToken else { return }
        saved = items
        store.publishSavedSpotlight(saved, expectedScope: startedScope, expectedToken: startedToken)
        pinned = Set(saved.compactMap { item in item.kind == "session" ? item.sessionId.map { Bookmark(botId: item.botId, sessionId: $0, messageId: item.messageId) } : nil })
      }
      if tab == "automations" {
        try await loadOverview(api)
      }
    }
  }
  /// Typing waits this long before searching; at least two characters are needed.
  static let searchDelay: Duration = .milliseconds(300)
  static let minimumQuery = 2
  /// Searches for the current query. A slower answer to an earlier query is dropped.
  private func search(cursor: String? = nil) async {
    let text = Self.trimmed(query)
    guard tab == "search", !historyShown, !text.isEmpty, let api = store.api else { return }
    cancelHistory()
    let filter = session.botID
    let request = requests.start(), scope = store.scope, startedToken = api.token
    searching = true; error = nil
    defer { if request == requests.token { searching = false } }
    do {
      let result: SearchResponse = try await api.get(SearchResponse.path(query: text, botId: filter.isEmpty ? nil : filter, cursor: cursor))
      guard !Task.isCancelled, requests.applies(request, asked: text, query: query), tab == "search", session.botID == filter,
        scope == store.scope, store.api === api, api.token == startedToken else { return }
      searchedQuery = text
      let combined = cursor == nil ? result : (results?.appending(result) ?? result)
      setResults(combined)
      notice = combined.warning ?? (hits.isEmpty ? "No matching conversations." : nil)
      AccessibilityNotification.Announcement(Self.resultsAnnouncement(hits.count)).post()
    } catch {
      store.handleSessionExpiryIfCurrent(error, client: api, token: startedToken)
      guard !Task.isCancelled, requests.applies(request, asked: text, query: query), tab == "search", session.botID == filter,
        scope == store.scope, store.api === api, api.token == startedToken else { return }
      self.error = error.localizedDescription
    }
  }
  static func resultsAnnouncement(_ count: Int) -> String { count == 0 ? "No matching conversations" : count == 1 ? "1 result" : "\(count) results" }
  /// A hit in an assistant's current conversation opens that conversation at the message, so the
  /// person can reply there. Older sessions and routine results open their read-only history.
  private func open(_ hit: SearchHit) {
    cancelHistory()
    if let routine = hit.routineId {
      store.routineResult = RoutineResultDestination(botId: hit.botId, routineId: routine, resultId: hit.resultId)
    } else if let messageId = Self.liveMessage(hit, bots: store.bootstrap?.bots ?? []) {
      Task { await store.openConversation(botId: hit.botId, atMessage: messageId) }
    } else {
      Task { await history(hit.botId, hit.sessionId, hit.offset ?? 0, hit.messageId, searchHit: true, title: hit.title) }
    }
  }
  /// Sessions that appear on more than one search hit (common for native bots whose sessionId is botId).
  static func duplicateSessionIds(in hits: [SearchHit]) -> Set<String> {
    var seen = Set<String>()
    var duplicates = Set<String>()
    for hit in hits where !seen.insert(hit.sessionId).inserted {
      duplicates.insert(hit.sessionId)
    }
    return duplicates
  }
  /// Distinct per-hit accessibility identifier that keeps `"nativeSearchResult-\(sessionId)"` when a
  /// session appears once and disambiguates with `hit.id` when multiple hits share one session.
  static func resultAccessibilityIdentifier(for hit: SearchHit, duplicateSessions: Set<String>) -> String {
    duplicateSessions.contains(hit.sessionId) ? "nativeSearchResult-\(hit.id)" : "nativeSearchResult-\(hit.sessionId)"
  }
  static func resultAccessibilityIdentifier(for hit: SearchHit, in hits: [SearchHit]) -> String {
    resultAccessibilityIdentifier(for: hit, duplicateSessions: duplicateSessionIds(in: hits))
  }
  /// The message to open in the live conversation, when the hit is in its assistant's current session.
  static func liveMessage(_ hit: SearchHit, bots: [Bot]) -> String? {
    guard hit.routineId == nil, let messageId = hit.messageId,
      let session = bots.first(where: { $0.id == hit.botId })?.sessionId, session == hit.sessionId else { return nil }
    return messageId
  }
  static func liveMessage(_ item: SavedItem, bots: [Bot]) -> String? {
    guard item.kind == "session", let session = item.sessionId,
      bots.first(where: { $0.id == item.botId })?.sessionId == session else { return nil }
    return item.messageId
  }
  private func history(_ bot:String,_ session:String,_ offset:Int=0,_ messageId:String?=nil,searchHit:Bool=false,title:String?=nil) async {
    let title = title ?? (page?.botId == bot && page?.sessionId == session ? pageTitle : knownConversationTitle(bot, session))
    let request = UUID(); historyRequest = request; let scope = store.scope
    await perform { api in
      let token = api.token
      let target = messageId.map { "&messageId=" + APIClient.component($0) } ?? ""
      let path = "/bots/\(APIClient.component(bot))/history/\(APIClient.component(session))"
      let result: HistoryPage
      var requestedMessage = messageId
      do { result = try await api.get("\(path)?offset=\(offset)\(target)") }
      catch let error as APIError where searchHit && messageId != nil && error.status == 404 {
        guard historyRequest == request, scope == store.scope, store.api === api, api.token == token else { return }
        result = try await api.get("\(path)?offset=0")
        requestedMessage = nil
      }
      guard historyRequest == request, scope == store.scope, store.api === api, api.token == token else { return }
      let messageId = result.targetMessageId ?? requestedMessage
      if let messageId,!result.messages.contains(where:{$0.id==messageId}) { throw APIError(message:"The saved reply is unavailable. Its original history changed on the server.",status:404) }
      savedMessage=messageId;pageTitle=title;page=result;historyShown=true;if messageId != nil { scrollRequest=UUID() }
    }
  }
}
/// A message in a history page, as the web's DiscoveryPanel shows it: activity folded away, an
/// agent exchange as its card, a tool call as its receipt, and a person's text as plain text.
struct HistoryMessageRow: View {
  var message: Message
  var recipient: String
  var botId: String? = nil
  var userId: String = ""
  var saved: Bool
  var isPinned = false
  var save: (() -> Void)?
  var busy = false
  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 8) {
        if let label { Text(label).font(.caption).foregroundStyle(Palette.muted) }
        if let save { Button(isPinned ? "Saved" : "Save reply", action: save).font(.subheadline).buttonStyle(.bordered).tint(Palette.messageMetadata).controlSize(.regular).frame(minHeight: 44).disabled(busy || isPinned) }
      }
      content
      ForEach(message.files ?? []) { FileAttachmentView(file: $0) }
    }.padding(.leading, saved ? 12 : 0)
      .overlay(alignment: .leading) {
        // The web marks the saved reply with an accent border; VoiceOver hears it as well.
        if saved {
          Rectangle().fill(Palette.accent).frame(width: 3)
            .accessibilityElement().accessibilityLabel("Saved reply").accessibilityIdentifier("savedReplyMarker-" + message.id)
        }
      }
  }
  private var label: String? {
    if message.presentationOrigin?.kind == "scheduled" { return "Scheduled" }
    if message.isInternalActivity { return "Activity" }
    if message.toolCall != nil || message.isAgentExchange { return nil }
    if message.role == "assistant" { return recipient }
    if message.role == "user" { return message.sender?.id == userId ? "You" : message.sender?.name ?? "User" }
    return message.role.capitalized
  }
  @ViewBuilder private var content: some View {
    if message.isAgentExchange {
      AgentExchangeView(message: message, recipient: recipient, botId: botId)
    } else if message.isInternalActivity {
      DisclosureGroup(Self.activityTitle(message.presentationOrigin?.title)) { MarkdownView(text: message.text) }
    } else if let call = message.toolCall, !isBotHandoffTool(call.name) {
      ActionReceiptView(call: call)
    } else if message.isReply {
      MarkdownView(text: message.text)
    } else {
      Text(message.text).textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading)
    }
  }
  nonisolated static func activityTitle(_ raw: String?) -> String {
    let cleaned = EventCopy.withoutBotTag(raw ?? "")
    return cleaned.isEmpty ? "Activity details" : cleaned
  }
}
struct StarterActionsView: View {
  var starters: [Starter]
  var add: (Starter) -> Void
  @Environment(AppStore.self) private var store
  var body: some View {
    ScrollView(.horizontal, showsIndicators: false) {
      HStack { ForEach(starters) { item in Button(item.title) { add(item) }.buttonStyle(.bordered).disabled(!store.draftReady) } }
    }
  }
}
struct ActionReceiptView: View {
  var call: ToolCall
  var inspectedCall: InspectedToolCall? = nil
  /// The message that holds `call`, so a call the read sent as a preview reads itself whole when it opens.
  var messageId: String? = nil
  @Environment(AppStore.self) private var store
  @State private var expanded = false
  @State private var loader = ToolCallLoader()
  private var result: [String: Any] { Self.parseResult(call.result) }
  var label: String { Self.receiptLabel(status: call.status, result: result) }
  nonisolated static func parseResult(_ raw: String?) -> [String: Any] {
    (raw?.data(using: .utf8)).flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } ?? [:]
  }
  private nonisolated static func exactBool(_ value: Any?) -> Bool? {
    guard let number = value as? NSNumber, CFGetTypeID(number) == CFBooleanGetTypeID() else { return nil }
    return number.boolValue
  }
  private nonisolated static func isTruthyError(_ value: Any?) -> Bool {
    guard let value, !(value is NSNull) else { return false }
    if let string = value as? String { return !string.isEmpty }
    if let number = value as? NSNumber {
      if CFGetTypeID(number) == CFBooleanGetTypeID() { return number.boolValue }
      let d = number.doubleValue
      return d != 0 && !d.isNaN
    }
    // All remaining JSON values (including empty arrays and dictionaries) are truthy in JavaScript.
    return true
  }
  private nonisolated static func hasNonZeroExitCode(_ value: Any?) -> Bool {
    guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else { return false }
    return number.doubleValue != 0
  }
  /// Mirrors `receipt` in `src/shared/discovery.ts`.
  nonisolated static func receiptLabel(status: String?, result: [String: Any]) -> String {
    if status == "failed"
      || exactBool(result["success"]) == false
      || exactBool(result["ok"]) == false
      || isTruthyError(result["error"])
      || hasNonZeroExitCode(result["exit_code"])
    {
      return "Tool failed"
    }
    if status == "running" { return "Action in progress" }
    return exactBool(result["success"]) == true || exactBool(result["ok"]) == true ? "Tool reported success" : "Tool finished"
  }
  nonisolated static func receiptLabel(for call: ToolCall) -> String {
    receiptLabel(status: call.status, result: parseResult(call.result))
  }
  nonisolated static func receiptText(for call: ToolCall) -> String {
    if let error = call.error, !error.isEmpty { return error }
    return call.result ?? "The tool did not report an outcome."
  }
  var body: some View {
    // Read whole once opened; the preview keeps the outcome the label reads.
    let shown = loader.whole ?? store.shownToolCall(call, messageId: messageId)
    let shownResult = shown.result == call.result ? result : Self.parseResult(shown.result)
    DisclosureGroup("\(label) · \(call.name)", isExpanded: $expanded) {
      Text("Outcome reported by the tool. Review its result to confirm what changed.").font(.caption).foregroundStyle(Palette.muted)
      if let load = loader.load { ToolCallNoteView(load: load) { loader.attempt += 1 } }
      ToolOutputView(text: Self.receiptText(for: shown), label: "Result from \(call.name)").font(.footnote)
      ForEach(["url", "html_url", "web_url", "link"], id: \.self) { key in
        if let value = shownResult[key] as? String, let url = URL(string: value), ["https", "http"].contains(url.scheme?.lowercased() ?? "") {
          Link("Open reported result", destination: url)
        }
      }
    }
    .toolCallLoading(call, messageId: messageId, open: expanded, loader: $loader)
    .padding(12).background(.quaternary, in: RoundedRectangle(cornerRadius: 12))
      .id("tool-call-\(call.id)")
      .onChange(of: inspectedCall, initial: true) { _, target in
        if target?.callId == call.id { expanded = true }
      }
  }
}

/// Port of `replyTitle` in `src/shared/plain-text.ts`: skips fenced/indented code blocks,
/// formats table header rows with `" · "`, and strips inline Markdown (links, images, code spans,
/// emphasis, HTML tags, escapes) while keeping identifiers like `a_b` and `__init__` intact.
enum PlainTextTitle {
  private static let readChars = 1000
  private static let htmlTag = try! NSRegularExpression(pattern: #"^</?[A-Za-z][A-Za-z0-9-]*(?:\s[^<>]*)?/?>"#)
  private static let thematicBreak = try! NSRegularExpression(pattern: #"^[ \t]{0,3}(?:(\*[ \t]*){3,}|(-[ \t]*){3,}|(_[ \t]*){3,})$"#)
  private static let linkDef = try! NSRegularExpression(pattern: #"^[ \t]{0,3}\[[^\]\n]+\]:[ \t]*\S+"#)
  private static let tableSep = try! NSRegularExpression(pattern: #"^\|?(?:[ \t]*:?-{1,}:?[ \t]*\|)+[ \t]*:?-{1,}:?[ \t]*\|?$|^[ \t]*\|[ \t]*:?-{1,}:?[ \t]*\|[ \t]*$"#)
  private static let blankLine = try! NSRegularExpression(pattern: #"^[ \t]*$"#)
  private static let fenceOpen = try! NSRegularExpression(pattern: #"^([ \t]{0,3})(`{3,}|~{3,})(.*)$"#)
  private static let fenceClose = try! NSRegularExpression(pattern: #"^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$"#)
  private static let atxHeading = try! NSRegularExpression(pattern: #"^[ \t]{0,3}#{1,6}(?:[ \t]+(.*?))?[ \t]*$"#)
  private static let blankParagraphBreak = try! NSRegularExpression(pattern: #"\n[ \t]*\n"#)
  private static let asciiPunct: Set<Character> = Set("!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~")

  private enum Block {
    case prose([String])
    case code([String])
    case table([[String]])
  }

  private static func matches(_ regex: NSRegularExpression, _ text: String) -> Bool {
    regex.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) != nil
  }

  private static func sliceMarkdown(_ markdown: String) -> String {
    let normalized = String(markdown.prefix(readChars * 2))
      .replacingOccurrences(of: "\r\n", with: "\n")
      .replacingOccurrences(of: "\r", with: "\n")
    if normalized.count <= readChars { return normalized }
    let head = String(normalized.prefix(readChars))
    let matches = blankParagraphBreak.matches(in: head, range: NSRange(head.startIndex..., in: head))
    if let last = matches.last, let range = Range(last.range, in: head), range.lowerBound > head.startIndex {
      return String(head[..<range.lowerBound])
    }
    return head
  }

  private static func stripContainers(_ raw: String) -> (text: String, listStart: Bool, prefixLen: Int) {
    let chars = Array(raw)
    var i = 0
    var listStart = false
    while i < chars.count {
      var spaces = 0
      while i + spaces < chars.count && chars[i + spaces] == " " && spaces < 4 { spaces += 1 }
      if spaces == 4 { break }
      let pos = i + spaces
      if pos >= chars.count { break }
      let ch = chars[pos]
      if ch == ">" {
        i = pos + 1
        if i < chars.count && chars[i] == " " { i += 1 }
        continue
      }
      if (ch == "-" || ch == "*" || ch == "+"), pos + 1 < chars.count, chars[pos + 1] == " " || chars[pos + 1] == "\t" {
        if matches(thematicBreak, String(chars[i...])) { break }
        listStart = true
        i = pos + 2
        continue
      }
      if ch >= "0" && ch <= "9" {
        var digits = pos
        while digits < chars.count && digits - pos < 9 && chars[digits] >= "0" && chars[digits] <= "9" { digits += 1 }
        if digits > pos, digits + 1 < chars.count,
          chars[digits] == "." || chars[digits] == ")",
          chars[digits + 1] == " " || chars[digits + 1] == "\t"
        {
          listStart = true
          i = digits + 2
          continue
        }
      }
      break
    }
    return (String(chars[i...]), listStart, i)
  }

  private static func splitTableRow(_ line: String) -> [String] {
    var trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.hasPrefix("|") { trimmed.removeFirst() }
    if trimmed.hasSuffix("|") && !trimmed.hasSuffix("\\|") { trimmed.removeLast() }
    let chars = Array(trimmed)
    var cells: [String] = []
    var current = ""
    var inCode = 0
    var i = 0
    while i < chars.count {
      let ch = chars[i]
      if ch == "\\" && i + 1 < chars.count && chars[i + 1] == "|" {
        current.append("|")
        i += 2
        continue
      }
      if ch == "`" {
        var run = 1
        while i + run < chars.count && chars[i + run] == "`" { run += 1 }
        if inCode == 0 { inCode = run } else if inCode == run { inCode = 0 }
        current.append(contentsOf: chars[i..<(i + run)])
        i += run
        continue
      }
      if ch == "|" && inCode == 0 {
        cells.append(current.trimmingCharacters(in: .whitespacesAndNewlines))
        current = ""
      } else {
        current.append(ch)
      }
      i += 1
    }
    cells.append(current.trimmingCharacters(in: .whitespacesAndNewlines))
    return cells
  }

  private static func parseBlocks(_ source: String) -> [Block] {
    let lines = source.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
    var blocks: [Block] = []
    var fenceChar: Character?
    var fenceLen = 0
    var fenceIndent = 0
    var fenceLines: [String]?
    var inHtmlComment = false
    var inParagraph = false
    var afterDefinition = false
    var openProse: [String]?
    var openIndentCode: [String]?

    func flushProse() {
      if let lines = openProse { blocks.append(.prose(lines)); openProse = nil }
      inParagraph = false
    }
    func flushIndentCode() {
      if let lines = openIndentCode { blocks.append(.code(lines)); openIndentCode = nil }
    }

    var i = 0
    while i < lines.count {
      let raw = lines[i]
      defer { i += 1 }

      if inHtmlComment {
        if let end = raw.range(of: "-->") {
          inHtmlComment = false
          let rest = String(raw[end.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
          if !rest.isEmpty { flushProse(); blocks.append(.prose([rest])) }
        }
        continue
      }

      if var currentFence = fenceLines {
        var body = raw
        let quoteStripped = body.replacingOccurrences(of: #"^(?:[ \t]{0,3}> ?)+"#, with: "", options: .regularExpression)
        if quoteStripped != body {
          body = quoteStripped
        } else if fenceIndent > 0 {
          var strip = 0
          var idx = body.startIndex
          while strip < fenceIndent && idx < body.endIndex && body[idx] == " " {
            idx = body.index(after: idx); strip += 1
          }
          body = String(body[idx...])
        }
        if let closeMatch = fenceClose.firstMatch(in: body, range: NSRange(body.startIndex..., in: body)),
          let markerRange = Range(closeMatch.range(at: 1), in: body),
          let ch = body[markerRange].first, ch == fenceChar, body[markerRange].count >= fenceLen
        {
          blocks.append(.code(currentFence))
          fenceLines = nil; fenceChar = nil; fenceLen = 0; fenceIndent = 0
          continue
        }
        currentFence.append(body)
        fenceLines = currentFence
        continue
      }

      if matches(blankLine, raw) {
        flushProse(); flushIndentCode(); afterDefinition = false
        continue
      }

      if !inParagraph && !afterDefinition && (raw.hasPrefix("    ") || raw.hasPrefix("\t")) {
        flushProse()
        let codeLine = raw.hasPrefix("\t") ? String(raw.dropFirst()) : String(raw.dropFirst(4))
        openIndentCode = (openIndentCode ?? []) + [codeLine]
        continue
      }
      flushIndentCode()

      let container = stripContainers(raw)
      let text = container.text
      if container.listStart { flushProse(); afterDefinition = false }
      if matches(blankLine, text) { flushProse(); continue }

      if let commentRange = text.range(of: #"^[ \t]{0,3}<!--"#, options: .regularExpression) {
        flushProse()
        if let close = text[commentRange.upperBound...].range(of: "-->") {
          let rest = String(text[close.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
          if !rest.isEmpty { blocks.append(.prose([rest])) }
        } else {
          inHtmlComment = true
        }
        continue
      }

      if let fm = fenceOpen.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)),
        let indentRange = Range(fm.range(at: 1), in: text),
        let markerRange = Range(fm.range(at: 2), in: text),
        let restRange = Range(fm.range(at: 3), in: text),
        let ch = text[markerRange].first,
        ch == "~" || !text[restRange].contains("`")
      {
        flushProse()
        fenceChar = ch
        fenceLen = text[markerRange].count
        fenceIndent = container.prefixLen + text[indentRange].count
        fenceLines = []
        afterDefinition = false
        continue
      }

      if matches(thematicBreak, text) { flushProse(); afterDefinition = false; continue }
      if !inParagraph && matches(linkDef, text) { afterDefinition = true; continue }

      if let hm = atxHeading.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) {
        flushProse(); afterDefinition = false
        let rawBody = Range(hm.range(at: 1), in: text).map { String(text[$0]) } ?? ""
        let body = rawBody.replacingOccurrences(of: #"[ \t]+#+[ \t]*$"#, with: "", options: .regularExpression)
        if !body.isEmpty { blocks.append(.prose([body])) }
        continue
      }

      if text.contains("|") && i + 1 < lines.count {
        let nextStripped = stripContainers(lines[i + 1]).text.trimmingCharacters(in: .whitespacesAndNewlines)
        if matches(tableSep, nextStripped) {
          flushProse(); afterDefinition = false
          var rows: [[String]] = [splitTableRow(text)]
          i += 1
          while i + 1 < lines.count {
            let candidate = stripContainers(lines[i + 1]).text
            if candidate.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !candidate.contains("|") { break }
            rows.append(splitTableRow(candidate))
            i += 1
          }
          blocks.append(.table(rows))
          continue
        }
      }

      afterDefinition = false
      openProse = (openProse ?? []) + [text.trimmingCharacters(in: .whitespacesAndNewlines)]
      inParagraph = true
    }

    if let fenceLines { blocks.append(.code(fenceLines)) }
    flushProse(); flushIndentCode()
    return blocks
  }

  private static func findMatchingBracket(_ chars: [Character], open: Int, limit: Int) -> Int {
    var depth = 0
    var i = open
    while i < limit {
      let ch = chars[i]
      if ch == "\\" { i += 2; continue }
      if ch == "`" {
        var run = 1
        while i + run < limit && chars[i + run] == "`" { run += 1 }
        var j = i + run
        var found = false
        while j < limit {
          if chars[j] == "`" {
            var closeRun = 1
            while j + closeRun < limit && chars[j + closeRun] == "`" { closeRun += 1 }
            if closeRun == run { i = j + closeRun; found = true; break }
            j += closeRun
          } else { j += 1 }
        }
        if !found { i += run }
        continue
      }
      if ch == "[" { depth += 1 }
      else if ch == "]" { depth -= 1; if depth == 0 { return i } }
      i += 1
    }
    return -1
  }

  private static func findLinkCloseParen(_ chars: [Character], open: Int, limit: Int) -> Int {
    var depth = 0
    var quote: Character?
    var i = open
    while i < limit {
      let ch = chars[i]
      if ch == "\\" { i += 2; continue }
      if let q = quote { if ch == q { quote = nil }; i += 1; continue }
      if ch == "\"" || ch == "'" { quote = ch; i += 1; continue }
      if ch == "(" { depth += 1 }
      else if ch == ")" { depth -= 1; if depth == 0 { return i } }
      i += 1
    }
    return -1
  }

  private static func stripInline(_ input: String) -> String {
    let source = Array(input)
    var outChars: [Character] = []
    var protectedChar: [Bool] = []
    func pushLiteral(_ str: String) { for ch in str { outChars.append(ch); protectedChar.append(true) } }
    func pushPlain(_ ch: Character) { outChars.append(ch); protectedChar.append(false) }

    var failedTicks: Set<Int> = []
    var noMoreCloseBracket = false

    func processRange(_ from: Int, _ to: Int) {
      var i = from
      while i < to {
        let ch = source[i]
        if ch == "\\" && i + 1 < to && asciiPunct.contains(source[i + 1]) {
          pushLiteral(String(source[i + 1])); i += 2; continue
        }
        if ch == "`" {
          var run = 1
          while i + run < to && source[i + run] == "`" { run += 1 }
          if !failedTicks.contains(run) {
            var close = -1
            var j = i + run
            while j < to {
              if source[j] == "`" {
                var closeRun = 1
                while j + closeRun < to && source[j + closeRun] == "`" { closeRun += 1 }
                if closeRun == run { close = j; break }
                j += closeRun
              } else { j += 1 }
            }
            if close != -1 {
              var inner = String(source[(i + run)..<close]).replacingOccurrences(of: "\n", with: " ")
              if inner.count >= 2 && inner.hasPrefix(" ") && inner.hasSuffix(" ") && inner.contains(where: { $0 != " " }) {
                inner = String(inner.dropFirst().dropLast())
              }
              pushLiteral(inner)
              i = close + run
              continue
            }
            failedTicks.insert(run)
          }
          pushLiteral(String(source[i..<(i + run)]))
          i += run
          continue
        }
        if ch == "<" {
          let slice = String(source[i..<to])
          if slice.hasPrefix("<!--"), let end = slice.dropFirst(4).range(of: "-->") {
            let advance = slice.distance(from: slice.startIndex, to: end.upperBound)
            i += advance; continue
          }
          if let m = htmlTag.firstMatch(in: slice, range: NSRange(slice.startIndex..., in: slice)),
            let range = Range(m.range, in: slice)
          {
            i += slice.distance(from: slice.startIndex, to: range.upperBound)
            continue
          }
        }
        if (ch == "[" || (ch == "!" && i + 1 < to && source[i + 1] == "[")) && !noMoreCloseBracket {
          let openBracket = ch == "!" ? i + 1 : i
          let closeBracket = findMatchingBracket(source, open: openBracket, limit: to)
          if closeBracket == -1 {
            noMoreCloseBracket = true
          } else if closeBracket + 1 < to && source[closeBracket + 1] == "(" {
            let closeParen = findLinkCloseParen(source, open: closeBracket + 1, limit: to)
            if closeParen != -1 {
              processRange(openBracket + 1, closeBracket)
              i = closeParen + 1
              continue
            }
          }
        }
        pushPlain(ch)
        i += 1
      }
    }

    processRange(0, source.count)

    struct DelimRun { var char: Character; var start: Int; var count: Int; var canOpen: Bool; var canClose: Bool }
    var runs: [DelimRun] = []
    var i = 0
    while i < outChars.count {
      let ch = outChars[i]
      if !protectedChar[i] && (ch == "*" || ch == "_" || ch == "~") {
        let start = i
        while i < outChars.count && !protectedChar[i] && outChars[i] == ch { i += 1 }
        let count = i - start
        let prev: Character? = start > 0 ? outChars[start - 1] : nil
        let next: Character? = i < outChars.count ? outChars[i] : nil
        let prevSpace = prev == nil || prev!.isWhitespace
        let nextSpace = next == nil || next!.isWhitespace
        let prevPunct = prev.map { $0.isPunctuation || $0.isSymbol } ?? false
        let nextPunct = next.map { $0.isPunctuation || $0.isSymbol } ?? false
        let leftFlanking = !nextSpace && (!nextPunct || prevSpace || prevPunct)
        let rightFlanking = !prevSpace && (!prevPunct || nextSpace || nextPunct)
        let canOpen: Bool
        let canClose: Bool
        if ch == "_" {
          let prevWord = prev.map { $0.isLetter || $0.isNumber } ?? false
          let nextWord = next.map { $0.isLetter || $0.isNumber } ?? false
          canOpen = leftFlanking && (!rightFlanking || prevPunct) && !prevWord
          canClose = rightFlanking && (!leftFlanking || nextPunct) && !nextWord
        } else if ch == "~" {
          canOpen = leftFlanking && count <= 2
          canClose = rightFlanking && count <= 2
        } else {
          canOpen = leftFlanking
          canClose = rightFlanking
        }
        if canOpen || canClose { runs.append(DelimRun(char: ch, start: start, count: count, canOpen: canOpen, canClose: canClose)) }
      } else { i += 1 }
    }

    var drop = Array(repeating: false, count: outChars.count)
    var stacks: [Character: [DelimRun]] = ["*": [], "_": [], "~": []]
    for item in runs {
      var run = item
      var stack = stacks[run.char] ?? []
      if run.canClose {
        while run.count > 0 && !stack.isEmpty {
          var opener = stack[stack.count - 1]
          if run.char == "~" && opener.count != run.count { break }
          let used = min(opener.count, run.count, 2)
          for k in 0..<used {
            drop[opener.start + opener.count - 1 - k] = true
            drop[run.start + k] = true
          }
          opener.count -= used
          run.start += used
          run.count -= used
          if opener.count == 0 { stack.removeLast() } else { stack[stack.count - 1] = opener }
        }
      }
      if run.canOpen && run.count > 0 { stack.append(run) }
      stacks[run.char] = stack
    }

    var result = ""
    result.reserveCapacity(outChars.count)
    for idx in outChars.indices where !drop[idx] { result.append(outChars[idx]) }
    return result
  }

  private static func oneLine(_ text: String) -> String {
    text.replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
      .trimmingCharacters(in: .whitespacesAndNewlines)
  }

  private static func tableRowText(_ row: [String]) -> String {
    row.map { stripInline($0).trimmingCharacters(in: .whitespacesAndNewlines) }
      .filter { !$0.isEmpty }
      .joined(separator: " · ")
  }

  /// The same block order and code fallback as markdownPlain on web.
  static func preview(_ markdown: String) -> String {
    var prose: [String] = [], code: [String] = []
    for block in parseBlocks(sliceMarkdown(markdown)) {
      switch block {
      case .prose(let lines): prose.append(stripInline(lines.joined(separator: " ")))
      case .table(let rows): prose.append(rows.map(tableRowText).filter { !$0.isEmpty }.joined(separator: " · "))
      case .code(let lines): code += lines
      }
    }
    let words = oneLine(prose.joined(separator: " "))
    return words.isEmpty ? oneLine(code.joined(separator: " ")) : words
  }

  static func replyTitle(_ markdown: String) -> String {
    let blocks = parseBlocks(sliceMarkdown(markdown))
    var text = ""
    for block in blocks {
      switch block {
      case .code: continue
      case .table(let rows):
        let header = tableRowText(rows.first ?? [])
        if !header.isEmpty { text = header }
      case .prose(let lines):
        if let firstLine = lines.map({ oneLine(stripInline($0)) }).first(where: { !$0.isEmpty }) {
          text = firstLine
        }
      }
      if !text.isEmpty { break }
    }
    let title = oneLine(text)
    guard !title.isEmpty else { return "Saved reply" }
    guard title.count > 80 else { return title }
    let prefix = String(title.prefix(79))
    if let boundary = prefix.lastIndex(of: " "), boundary > prefix.startIndex {
      return String(prefix[..<boundary]) + "…"
    }
    return prefix + "…"
  }
}
