import SwiftUI

// Header, banners, find-in-chat, profile sheet, attention cards, and connection copy for `ConversationView`.
extension ConversationView {
  /// Only an error the banner shows, as it comes into view, and each once: a failed poll is the connection's
  /// news, said once by the store.
  func announceBanner(_ shown: String?) {
    guard visible, shown != announcedBanner else { return }
    announcedBanner = shown
    if let shown { store.announce(shown) }
  }

  func configureSpeech() {
    speech.api = store.api
    speech.botId = bot.id
    speech.botName = bot.name
  }

  func configureTranscriptControllers() {
    savedReplies.configure(api: store.api, botId: bot.id, sessionId: store.conversation?.sessionId, connected: store.connected)
    updateRegenerate()
  }

  func updateRegenerate() {
    let blocked = store.outgoing != nil || store.activity.active || !store.supports(.chat)
    regenerate.update(botId: bot.id, conversation: store.conversation, connected: store.connected, blocked: blocked)
  }

  /// Advanced only: the model chip, under the assistant's name on a wide screen and at the end of
  /// the header on a phone. Simple never shows the model.
  var modelShown: Bool { store.bootstrap?.preferences.presentation == "advanced" }

  @ViewBuilder var modelBar: some View {
    if modelShown && sizeClass != .compact { modelButton(iconOnly: false).frame(maxWidth: .infinity) }
  }

  func modelButton(iconOnly: Bool) -> some View {
    ModelChipButton(bot: bot, disabled: !store.supports(.botConfiguration) || !store.connected || store.sending, iconOnly: iconOnly) { modelOpen = true }
  }

  @ViewBuilder var banners: some View {
    // Home is live but this chat is still the copy saved on the device: say so, with its age,
    // until it reloads; the runtime itself is reachable, so the reconnect card would mislead.
    if let date = store.offlineSavedAt, store.householdConnected, !reachability.offline {
      Text("Saved on this device \(date.formatted(date: .abbreviated, time: .shortened)). Reloading this chat…")
        .font(.caption).foregroundStyle(Palette.secondaryText).padding(8).accessibilityIdentifier("chatSavedCopy")
    }
    // A failed poll waits with the connection notice and gives way to it; see `chatErrorShown`.
    if let error = store.chatErrorBanner {
      // `announceBanner` says the chat's errors.
      ErrorBanner(message: error, dismiss: { store.dismissError() }, announces: false).padding(.horizontal).padding(.bottom, 8)
    }
    if store.sessionExpired {
      Button("Sign in again. Your draft is saved.") { Task { await store.signIn() } }.buttonStyle(.bordered).padding(8)
    }
  }

  var findBar: some View {
    let matches = matches
    let position = findTarget.flatMap { target in matches.firstIndex { target.identifies($0) } }
    let current = findHits?.query == findQuery ? findHits : nil
    return VStack(spacing: 0) {
      if let current, current.failed || current.partial {
        Text("Older matches may be missing.").font(.caption).foregroundStyle(Palette.secondaryText)
      }
      findControls(position: position, count: matches.count, current: current)
    }
  }

  private func findControls(position: Int?, count: Int, current: FindHits?) -> some View {
    HStack {
      HintField("Find in chat", text: $findQuery).textFieldStyle(.roundedBorder).submitLabel(.search)
        .onSubmit { find(1) }
        .accessibilityIdentifier("findConversation").focused($findFocused)
      Text(FindMatches.status(position: position, count: count)).font(.caption).monospacedDigit()
        .accessibilityIdentifier("findStatus")
      HStack(spacing: 0) {
        if let current, current.failed {
          Button("Retry") { Task { await searchHistory(cursor: current.nextCursor, immediate: true) } }
            .font(.caption.weight(.medium))
            .accessibilityLabel("Retry searching older messages")
            .disabled(current.loading)
        } else if let current, let cursor = current.nextCursor {
          Button { Task { await searchHistory(cursor: cursor) } } label: { FindBarGlyph(systemName: "ellipsis") }
            .accessibilityLabel("Load older matches").disabled(current.loading)
        }
        Button { find(-1) } label: { FindBarGlyph(systemName: "chevron.up") }.accessibilityLabel("Previous match").disabled(count == 0)
        Button { find(1) } label: { FindBarGlyph(systemName: "chevron.down") }.accessibilityLabel("Next match").disabled(count == 0)
        Button { findOpen = false; findTarget = nil; findHits = nil } label: { FindBarGlyph(systemName: "xmark") }.accessibilityLabel("Close find")
      }
    }.padding(.leading).padding(.trailing, 6).padding(.vertical, 4)
  }

  /// Like a messaging app: the system back button alone on the left, and the assistant in the
  /// middle. Tapping it opens the assistant's card, which holds find, pin, artifacts and settings.
  var header: some View {
    Button { profileOpen = true } label: {
      HStack(spacing: 8) {
        AvatarView(avatar: bot.avatar ?? AvatarConfig(), state: headerState == .blocked ? .idle : headerState, size: 32, name: bot.name, botId: bot.id)
        VStack(alignment: .leading, spacing: 1) {
          Text(bot.name).font(.subheadline.weight(.semibold)).foregroundStyle(.primary).lineLimit(1)
          if chatTextSize <= .xLarge {
            Text(bot.chatAudience).font(.caption2.weight(.medium)).foregroundStyle(Color.primary).lineLimit(1).layoutPriority(1)
          }
        }
      }.frame(maxWidth: 220, minHeight: 44).contentShape(Rectangle())
      // The bar does not grow with text, so the name stops at a size the bar can hold.
      .dynamicTypeSize(...DynamicTypeSize.xLarge)
    }.buttonStyle(.plain)
      .zoomSource(id: "profile-\(bot.id)", in: profileZoom)
      .accessibilityElement(children: .ignore).accessibilityLabel(bot.name)
      .accessibilityValue(chatTextSize <= .xLarge ? bot.chatAudience : "")
      .accessibilityAddTraits(.isButton)
      .accessibilityHint("Shows find, pin, artifacts and settings").accessibilityIdentifier("botProfile")
  }

  /// The assistant's live state, as home shows it: a finished turn rests.
  var headerState: ActivityState {
    store.activity == .disconnected || store.connectionShown ? .disconnected : store.activity == .done ? .idle : store.activity
  }

  var profileSheet: some View {
    BotProfileView(bot: bot, state: headerState) { action in
      profileAction = action
      profileOpen = false
    }.appStore(store).coveringChat(store)
      .zoomTransition(sourceID: "profile-\(bot.id)", in: profileZoom)
  }

  /// Runs once the card has gone, so the next sheet or the find field can take over cleanly.
  func profileClosed() {
    let action = profileAction
    profileAction = nil
    switch action {
    case .find: openFind()
    case .artifacts: artifactSheet = ArtifactSheetPresentation(focus: nil)
    case .settings: edit()
    case nil: break
    }
  }

  func openFind() {
    findOpen = true
    // The field exists only once the bar is shown.
    Task { @MainActor in findFocused = true }
  }

  /// Moves to the next or previous match. A new query (`delta` 0) starts at the first loaded match, so
  /// typing never reloads the chat; stepping onto history not loaded yet opens the chat there.
  func find(_ delta: Int) {
    let matches = matches
    guard !matches.isEmpty else { findTarget = nil; return }
    let current = findTarget.flatMap { target in matches.firstIndex { target.identifies($0) } }
    let index: Int
    if let current { index = (current + delta + matches.count) % matches.count }
    else if delta == 0 { guard let loaded = matches.firstIndex(where: \.loaded) else { return }; index = loaded }
    else { index = delta < 0 ? matches.count - 1 : matches.firstIndex(where: \.loaded) ?? 0 }
    let match = matches[index]
    jumpToLatestTask?.cancel(); jumpToLatestTask = nil
    scroll.startReading()
    findTarget = FindMatches.Target(id: match.id, occurrence: match.occurrence, query: findQuery.trimmingCharacters(in: .whitespacesAndNewlines))
    if match.loaded { store.cancelOpeningAtMessage(); highlight(match.id) }
    else { Task { await store.openConversation(botId: bot.id, atMessage: match.id) } }
  }

  /// After a 300 ms pause in typing, moves to the first loaded match, so the chat does not jump on
  /// every keystroke, then asks the server for matches in this chat's history, as the web's find
  /// does, for two characters or more. A later query cancels this one, and a late answer is dropped.
  func searchHistory(cursor: String? = nil, immediate: Bool = false) async {
    guard findOpen, !findQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { findHits = nil; return }
    if cursor == nil && !immediate { try? await Task.sleep(for: .milliseconds(300)) }
    guard !Task.isCancelled else { return }
    if findTarget == nil { find(0) }
    let query = findQuery.trimmingCharacters(in: .whitespacesAndNewlines)
    guard query.count >= 2, let api = store.api else { findHits = nil; return }
    let scope = store.scope, typed = findQuery
    let previous = cursor == nil ? nil : findHits
    if let cursor {
      guard previous?.query == typed, previous?.nextCursor == cursor, previous?.loading == false else { return }
      findHits?.loading = true
    } else if immediate && findHits?.query == typed {
      guard findHits?.loading == false else { return }
      findHits?.loading = true
    }
    let result: SearchResponse? = try? await api.get(SearchResponse.path(query: query, botId: bot.id, cursor: cursor))
    guard !Task.isCancelled, findOpen, scope == store.scope, typed == findQuery else { return }
    let before = matches.count
    let combined = (previous?.hits ?? []) + (result?.hits ?? [])
    findHits = FindHits(query: typed, hits: combined, failed: result == nil,
                        partial: previous?.partial == true || result?.unavailableBots.contains(bot.id) == true,
                        nextCursor: result == nil ? cursor : result?.nextCursor)
    let after = matches.count
    if after != before { AccessibilityNotification.Announcement(after == 1 ? "1 match" : "\(after) matches").post() }
  }
}

struct AttentionView: View {
  var request: Attention
  var botId: String
  var interacted: () -> Void = {}
  var sendStarted: () -> Void = {}
  var isConnected: Bool? = nil
  var refresh: (@MainActor () async -> Void)? = nil
  var reportError: (@MainActor (Error) -> Void)? = nil
  var clearError: (@MainActor () -> Void)? = nil
  @Environment(AppStore.self) private var store
  @Environment(\.colorScheme) private var scheme
  @Environment(\.transcriptActionsRelay) private var actions
  @State private var answers: QuestionAnswers
  init(
    request: Attention,
    botId: String,
    interacted: @escaping () -> Void = {},
    sendStarted: @escaping () -> Void = {},
    isConnected: Bool? = nil,
    refresh: (@MainActor () async -> Void)? = nil,
    reportError: (@MainActor (Error) -> Void)? = nil,
    clearError: (@MainActor () -> Void)? = nil
  ) {
    self.request = request; self.botId = botId; self.interacted = interacted; self.sendStarted = sendStarted
    self.isConnected = isConnected; self.refresh = refresh; self.reportError = reportError; self.clearError = clearError
    _answers = State(initialValue: QuestionAnswers(recommending: request.questions ?? []))
  }
  private var effectiveConnected: Bool { isConnected ?? store.connected }
  @State private var busy = false
  @State private var settled = false
  @FocusState private var focusedQuestion: String?
  private var secure: Bool { request.kind == "secure" && request.secure?.supported == true }
  private var handoff: ComputerHandoff? { request.kind == "computer" ? request.computer : nil }
  private var questions: [Question] { request.questions ?? [] }
  var body: some View {
    // A request this device settled folds to one line until the server stops listing it.
    if let settled = SettledRequests.shared.item(botId: botId, requestId: request.id), settled.collapsed {
      SettledReceiptRow(text: settled.text)
    } else { card }
  }
  private var card: some View {
    VStack(alignment: .leading, spacing: 12) {
      Text(request.kind == "clarify" ? "A question for you" : secure ? "Secure input for WildBots" : handoff != nil ? "Household computer" : "Action required")
        .font(.caption.weight(.semibold)).foregroundStyle(Palette.attention)
      // A handoff card names the assistant and its reason itself.
      if handoff == nil {
        Text(request.title).font(.headline)
        if !request.questionDetail.isEmpty { Text(request.questionDetail).textSelection(.enabled) }
      }
      if request.kind == "clarify" {
        ForEach(questions) { question in questionView(question).id(questionAnchor(question)).disabled(settled) }
        Text(settled ? "Answers sent." : !effectiveConnected ? "Connect to send your answers. Your answers stay here while this form is open." : answers.complete(questions) ? "Ready to send." : "Answer every question to send.")
          .font(.footnote).foregroundStyle(Palette.muted)
        Button(busy ? "Sending answers…" : settled ? "Answers sent" : "Send answers", action: sendAnswers).buttonStyle(.accentProminent)
          .controlSize(.large)
          .disabled(busy || settled || !effectiveConnected || !answers.complete(questions))
          .id("answers-" + request.id)
      } else if secure, let value = request.secure {
        SecureAttentionView(
          request: request,
          botId: botId,
          isConnected: isConnected,
          refresh: refresh
        )
        .id(request.id + value.binding)
      } else if let handoff {
        ComputerHandoffView(request: request, handoff: handoff, botId: botId)
      } else {
        Text("Handle this request in the assistant's runtime interface, then return here when it is complete.").font(.footnote)
          .foregroundStyle(Palette.muted)
      }
    }.padding(16).frame(maxWidth: .infinity, alignment: .leading)
      .background(Palette.raised(scheme), in: RoundedRectangle(cornerRadius: 14))
      .overlay(alignment: .leading) { UnevenRoundedRectangle(topLeadingRadius: 14, bottomLeadingRadius: 14).fill(Palette.attention).frame(width: 4) }
      .sensoryFeedback(.selection, trigger: answers.choices)
      .onChange(of: answers.choices) { _, _ in interacted() }
      .onChange(of: answers.writing) { _, _ in interacted() }
      .onChange(of: focusedQuestion) { _, value in if value != nil { interacted() } }
  }
  private func questionAnchor(_ question: Question) -> String { "question-\(request.id)-\(question.id)" }
  @ViewBuilder private func questionView(_ question: Question) -> some View {
    let options = question.options ?? []
    let multiple = question.multiple == true
    VStack(alignment: .leading, spacing: 8) {
      Text(question.prompt).font(.subheadline.weight(.semibold)).accessibilityAddTraits(.isHeader)
      if multiple && !options.isEmpty { Text("Choose any that apply.").font(.caption).foregroundStyle(Palette.muted) }
      if !options.isEmpty {
        VStack(spacing: 6) {
          ForEach(options.indices, id: \.self) { index in
            QuestionOption(text: question.label(index), selected: answers.isSelected(index, question), multiple: multiple,
              recommended: index == question.recommended) {
              if answers.choose(index, in: question) { advance(after: question) }
            }.accessibilityIdentifier("questionOption-\(question.id)-\(index)")
          }
          QuestionOption(text: "Write my own answer", selected: answers.writing.contains(question.id), multiple: multiple) {
            answers.writeOwn(question)
            if answers.writing.contains(question.id) { Task { @MainActor in focusedQuestion = question.id } }
          }.accessibilityIdentifier("questionOwn-\(question.id)")
        }
      }
      if options.isEmpty || answers.writing.contains(question.id) {
        HintField(options.isEmpty ? question.prompt : "Your answer: \(question.prompt)", hint: "Your answer",
          text: Binding(get: { answers.text[question.id] ?? "" }, set: { answers.text[question.id] = $0 }), axis: .vertical)
          .textFieldStyle(.plain).labelsHidden().focused($focusedQuestion, equals: question.id)
          .lineLimit(2...5)
          .padding(12).frame(minHeight: 44)
          .background(Palette.surface(scheme), in: RoundedRectangle(cornerRadius: 10))
          .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(focusedQuestion == question.id ? Palette.accent : Palette.line))
          .accessibilityIdentifier("questionAnswer-\(question.id)")
      }
    }
  }
  /// After a single choice, the next unanswered question comes into view, its field focused when
  /// it is written; with every question answered, Send answers does.
  private func advance(after question: Question) {
    guard let next = answers.next(after: question, in: questions) else {
      focusedQuestion = nil
      actions?.scrollTranscript("answers-" + request.id)
      return
    }
    actions?.scrollTranscript(questionAnchor(next))
    if next.options?.isEmpty != false { focusedQuestion = next.id }
  }
  private func sendAnswers() {
    guard !busy && !settled && effectiveConnected else { return }
    sendStarted()
    if let clearError { clearError() } else { store.dismissError() }
    busy = true
    let scope = store.scope
    let gate: AppStore.WriteGate = isConnected != nil ? .household : .openChat
    Task {
      defer { busy = false }
      do {
        try await store.perform(
          "/bots/\(APIClient.component(botId))/requests/\(APIClient.component(request.id))",
          QuestionAnswers.Submission(answers: answers.payload(questions)), gate: gate)
        guard scope == store.scope else { return }
        settled = true
        AccessibilityNotification.Announcement("Answers sent.").post()
        store.buzz(.decided)
        if let refresh { await refresh() } else { await store.refreshConversation() }
      } catch {
        if scope == store.scope {
          store.buzz(.failed)
          if let reportError { reportError(error) } else { store.report(error) }
        }
      }
    }
  }
}

/// One answer to a question, as a row to tap: a radio for one choice, a checkbox for several.
private struct QuestionOption: View {
  var text: String
  var selected: Bool
  var multiple: Bool
  var recommended = false
  var action: () -> Void
  @Environment(\.colorScheme) private var scheme
  var body: some View {
    Button(action: action) {
      HStack(alignment: .firstTextBaseline, spacing: 10) {
        Image(systemName: multiple ? selected ? "checkmark.square.fill" : "square" : selected ? "largecircle.fill.circle" : "circle")
          .foregroundStyle(selected ? Palette.accent : Palette.muted).accessibilityHidden(true)
        Text(text).multilineTextAlignment(.leading).frame(maxWidth: .infinity, alignment: .leading)
        if recommended {
          Text("Recommended").font(.caption.weight(.semibold)).foregroundStyle(Palette.accent)
            .padding(.horizontal, 8).padding(.vertical, 2)
            .background(selected ? Palette.raised(scheme) : Palette.accentSoft, in: Capsule())
        }
      }.padding(.horizontal, 12).padding(.vertical, 10).frame(minHeight: 44).contentShape(RoundedRectangle(cornerRadius: 10))
        .background(selected ? Palette.accentSoft : Palette.surface(scheme), in: RoundedRectangle(cornerRadius: 10))
        .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(selected ? Palette.accent : Palette.line))
    }.buttonStyle(TactilePressButtonStyle(scale: 0.98, pressedOpacity: 0.8))
      .accessibilityAddTraits(selected ? .isSelected : [])
      .accessibilityLabel(recommended ? "\(text), recommended" : text)
  }
}

/// The person's answers to a question card: chosen options, written answers, and which questions
/// they chose to answer in their own words. One answer per question, as the server takes them; a
/// question with several choices sends them as one JSON array.
struct QuestionAnswers: Equatable {
  /// What `POST /bots/:id/requests/:id` takes. `answerFormat` says multi-select answers are JSON arrays.
  struct Submission: Encodable {
    var answers: [String: String]
    var answerFormat = "json"
  }
  /// Chosen option indices per question. Single-choice holds at most one.
  var chosen: [String: Set<Int>] = [:]
  /// Questions where the person tapped "Write my own answer".
  var writing: Set<String> = []
  /// Written text per question.
  var text: [String: String] = [:]
  /// Counted for the tactile tick on every choice.
  var choices = 0
  init(recommending questions: [Question] = []) {
    for question in questions where question.multiple != true {
      if let index = question.recommended, question.options?.indices.contains(index) == true {
        chosen[question.id] = [index]
      }
    }
  }
  func isSelected(_ index: Int, _ question: Question) -> Bool {
    chosen[question.id]?.contains(index) == true
  }
  /// Picks an option. Returns true when a single-choice answer is complete and can advance.
  @discardableResult mutating func choose(_ index: Int, in question: Question) -> Bool {
    guard let options = question.options, options.indices.contains(index) else { return false }
    choices += 1
    if question.multiple == true {
      var set = chosen[question.id] ?? []
      if set.contains(index) { set.remove(index) } else { set.insert(index) }
      chosen[question.id] = set
      return false
    }
    chosen[question.id] = [index]
    writing.remove(question.id)
    return true
  }
  /// "Write my own answer": for one choice it replaces the chosen option; among several it adds to them.
  mutating func writeOwn(_ question: Question) {
    choices += 1
    if question.multiple == true {
      if writing.contains(question.id) { writing.remove(question.id) } else { writing.insert(question.id) }
    } else {
      chosen[question.id] = nil
      writing.insert(question.id)
    }
  }
  func answer(_ question: Question) -> String {
    let options = question.options ?? []
    let written = (text[question.id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    if options.isEmpty { return written }
    let picked = (chosen[question.id] ?? []).sorted().compactMap { options.indices.contains($0) ? options[$0] : nil }
    if question.multiple == true {
      let all = picked + (writing.contains(question.id) && !written.isEmpty ? [written] : [])
      guard !all.isEmpty, let data = try? JSONEncoder().encode(all) else { return "" }
      return String(decoding: data, as: UTF8.self)
    }
    return writing.contains(question.id) ? written : picked.first ?? ""
  }
  func complete(_ questions: [Question]) -> Bool { questions.allSatisfy { !answer($0).isEmpty } }
  func payload(_ questions: [Question]) -> [String: String] {
    Dictionary(uniqueKeysWithValues: questions.map { ($0.id, answer($0)) })
  }
  /// The first unanswered question after this one, then from the top; nil once all are answered.
  func next(after question: Question, in questions: [Question]) -> Question? {
    guard let index = questions.firstIndex(where: { $0.id == question.id }) else { return nil }
    return (questions[(index + 1)...] + questions[..<index]).first { answer($0).isEmpty }
  }
}

/// What the connection notice says, and what VoiceOver hears, from the web's `connectionCopy` in
/// `ConnectionPanel.tsx`.
struct ConnectionCopy: Equatable {
  var title: String
  /// Nil for the one-line form, which has nothing to explain while the app retries.
  var detail: String?
  var setup = false
  /// What waiting cannot fix: someone has to set the installation up.
  private static let setups: [String: ConnectionCopy] = [
    "not_configured": ConnectionCopy(title: "Set up your assistants", detail: "No assistant harness is set up on the server yet. Set one up on the computer running this app. Your assistants will appear here automatically.", setup: true),
  ]
  /// Whether the runtime is down in a way that needs a person, so no retry of the app's own brings it back.
  static func needsSetup(_ connection: RuntimeStatus?) -> Bool {
    guard let connection, !connection.connected, let code = connection.code else { return false }
    return setups[code] != nil
  }
  /// `appUnavailable`: the app server cannot be reached. `chatOnly`: the app and runtime answer and
  /// only the open chat's reads fail. `lasting`: the loss has lasted, or is certain; until then the
  /// notice is one plain line. `hasDraft`: words or files wait in the message box.
  static func of(connection: RuntimeStatus?, offline: Bool = false, appUnavailable: Bool = false,
    chatOnly: Bool = false, lasting: Bool = false, hasDraft: Bool = false) -> ConnectionCopy {
    let kept = hasDraft ? "Your draft is kept. " : ""
    if offline {
      return ConnectionCopy(title: "You're offline", detail: "\(hasDraft ? "Your draft is kept on this device. " : "")We'll reconnect when you're back online.")
    }
    let runtime = !appUnavailable && !chatOnly
    if runtime, needsSetup(connection), let code = connection?.code, let setup = setups[code] { return setup }
    if !lasting { return ConnectionCopy(title: "Reconnecting…") }
    if appUnavailable { return ConnectionCopy(title: "Can't reach the app", detail: "\(kept)We'll keep trying.") }
    if chatOnly { return ConnectionCopy(title: "Can't refresh this chat", detail: "New messages may not show yet. \(kept)We'll keep trying.") }
    return ConnectionCopy(title: "Your assistants aren't answering", detail: "Messages can't be sent until it's back. \(kept)We'll keep trying.")
  }
  /// The copy as one announcement. A title that already ends its sentence, as "Reconnecting…" does, gets no period.
  var spoken: String {
    let first = title.hasSuffix(".") || title.hasSuffix("…") ? title : title + "."
    return [first, detail].compactMap { $0 }.joined(separator: " ")
  }
}

/// The web's shimmering activity line: a highlight sweeps across while the assistant is busy.
struct ShimmerText: View {
  var text: String
  var moving: Bool
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.scenePhase) private var scenePhase
  @Environment(\.motionPaused) private var motionPaused
  /// Off screen, as a row scrolled out of a lazy stack, or when covered by a sheet, the sweep stops drawing.
  @State private var visible = false
  var body: some View {
    let label = Text(text).font(.footnote)
    if moving && !reduceMotion {
      label.foregroundStyle(Palette.muted).overlay {
        // A footnote's sweep reads the same at 30 frames a second, at a fraction of the redraws.
        TimelineView(.animation(minimumInterval: 1 / 30, paused: scenePhase != .active || !visible || motionPaused)) { context in
          let progress = context.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: 2.8) / 2.8
          label.foregroundStyle(.primary).mask {
            GeometryReader { proxy in
              LinearGradient(colors: [.clear, .black, .clear], startPoint: .leading, endPoint: .trailing)
                .frame(width: proxy.size.width * 0.5).offset(x: proxy.size.width * (1.5 * progress - 0.5))
            }
          }
        }.accessibilityHidden(true)
      }
      .onAppear { visible = true }
      .onDisappear { visible = false }
    } else {
      label.foregroundStyle(moving ? Palette.muted : .primary)
    }
  }
}

/// A server timestamp in the web's wording, refreshed each minute so "Just now" ages. Every label
/// shares `MinuteClock`'s one tick instead of a timeline per row, and a time far enough away that
/// minutes and midnights no longer change its words never observes the clock at all.
struct WhenText: View {
  var date: Date?
  var inline = false
  init(value: String, inline: Bool = false) {
    date = ServerDate.parse(value)
    self.inline = inline
  }
  init(date: Date, inline: Bool = false) {
    self.date = date
    self.inline = inline
  }
  var body: some View {
    if let date {
      if Self.ticks(date, now: Date()) { WhenTicking(date: date, inline: inline) }
      else { Text(When.format(date, now: Date(), inline: inline)) }
    } else {
      Text(verbatim: "")
    }
  }
  /// Within about a week a label can still change: "Just now" ages each minute, and "Today", "Yesterday"
  /// and weekday names turn over at midnight. Beyond it the label is a fixed date until a new year.
  /// Eight days, not seven: a daylight-saving day can stretch a calendar week past 168 hours.
  static let tickingWindow: TimeInterval = 8 * 24 * 60 * 60
  static func ticks(_ date: Date, now: Date) -> Bool { abs(date.timeIntervalSince(now)) < tickingWindow }
}

/// The part of `WhenText` that reads the shared clock, so only labels that can change observe it.
private struct WhenTicking: View {
  var date: Date
  var inline: Bool
  var body: some View { Text(When.format(date, now: MinuteClock.shared.now, inline: inline)) }
}

/// A find bar control's glyph in a full 44pt square, so each arrow and Close is easy to hit.
private struct FindBarGlyph: View {
  var systemName: String
  var body: some View {
    Image(systemName: systemName).frame(width: 44, height: 44).contentShape(Rectangle())
  }
}

/// The web's robot icon (src/components/Icon.tsx), which SF Symbols has no match for.
struct RobotGlyph: View {
  var body: some View {
    Canvas { context, size in
      let scale = min(size.width, size.height) / 24
      var path = Path()
      path.addRoundedRect(in: CGRect(x: 4, y: 6, width: 16, height: 14), cornerSize: CGSize(width: 3, height: 3))
      for (from, to) in [((12.0, 3.0), (12.0, 6.0)), ((1, 11), (1, 15)), ((23, 11), (23, 15)), ((9, 16), (15, 16)), ((8, 11), (8.01, 11)), ((16, 11), (16.01, 11))] {
        path.move(to: CGPoint(x: from.0, y: from.1)); path.addLine(to: CGPoint(x: to.0, y: to.1))
      }
      context.stroke(path.applying(CGAffineTransform(scaleX: scale, y: scale)), with: .foreground,
        style: StrokeStyle(lineWidth: 1.8 * scale, lineCap: .round, lineJoin: .round))
    }.accessibilityHidden(true)
  }
}

/// A checkbox like the web's, for a confirmation that reads as a sentence.
struct CheckboxStyle: ToggleStyle {
  func makeBody(configuration: Configuration) -> some View {
    Button { configuration.isOn.toggle() } label: {
      HStack(alignment: .firstTextBaseline, spacing: 8) {
        Image(systemName: configuration.isOn ? "checkmark.square.fill" : "square").foregroundStyle(configuration.isOn ? Palette.accent : Palette.muted)
        configuration.label.multilineTextAlignment(.leading).frame(maxWidth: .infinity, alignment: .leading)
      }.padding(.vertical, 6).frame(minHeight: 44).contentShape(Rectangle())
    }.buttonStyle(.plain).accessibilityAddTraits(.isToggle).accessibilityValue(configuration.isOn ? "1" : "0")
  }
}

/// The server's matches for find in chat, for the query they answer.
struct FindHits {
  var query: String
  var hits: [SearchHit]
  var failed = false
  var partial = false
  var nextCursor: String? = nil
  var loading = false
}

/// Find in chat's matches (contract C2): loaded messages match at once, and the server's hits from
/// the chat's canonical session add the history not loaded yet. Those come first, being older than
/// anything loaded, ordered by their place in the session.
enum FindMatches {
  struct Match: Equatable {
    var id: String
    var loaded: Bool
    var occurrence = 0
  }
  /// A remote match still names the first occurrence once its page arrives.
  struct Target: Hashable {
    var id: String
    var occurrence: Int
    var query: String
    func identifies(_ match: Match) -> Bool { match.id == id && match.occurrence == occurrence }
  }
  struct Passage {
    var text: String
    var range: Range<String.Index>
    var block: Int?
  }
  static func ranges(in text: String, query: String) -> [Range<String.Index>] {
    guard !query.isEmpty else { return [] }
    var ranges: [Range<String.Index>] = []
    var start = text.startIndex
    while start < text.endIndex,
      let range = text.range(of: query, options: [.caseInsensitive, .diacriticInsensitive, .widthInsensitive],
        range: start..<text.endIndex, locale: .current), range.upperBound > start {
      ranges.append(range)
      start = range.upperBound
    }
    return ranges
  }
  /// Search the same prose and code the reader sees. In particular, link destinations and
  /// embedded document markup never become visible as a side effect of searching.
  static func readable(_ block: MarkdownBlock) -> String {
    switch block {
    case .paragraph(let text), .heading(_, let text):
      return String(MarkdownCache.shared.attributed(text).characters)
    case .code(_, let code), .math(let code), .mermaid(let code): return code
    case .quote(let blocks): return blocks.map(readable).joined(separator: "\n")
    case .list(let list): return list.items.flatMap(\.blocks).map(readable).joined(separator: "\n")
    case .table(let table):
      return (table.header + table.rows.flatMap { $0 }).map { String(MarkdownCache.shared.attributed($0).characters) }.joined(separator: "\n")
    case .rule: return ""
    }
  }
  static func blocks(_ message: Message) -> [MarkdownBlock] {
    if message.isAgentExchange {
      let handoff = AgentHandoff(message: message)
      return [.paragraph(handoff.incoming?.body ?? (message.toolCall == nil ? message.text : handoff.body))]
    }
    let text = message.isReply ? ReplyCards.spokenText(message.text) : message.text
    return MarkdownCache.shared.blocks(text, softBreaks: !message.isReply)
  }
  static func passages(_ message: Message, query: String) -> [Passage] {
    var results: [Passage] = []
    func append(_ text: String, block: Int?) {
      for range in ranges(in: text, query: query) {
        results.append(Passage(text: text, range: range, block: block))
      }
    }
    for (index, block) in blocks(message).enumerated() { append(readable(block), block: index) }
    for file in message.files ?? [] { append(file.name, block: nil) }
    return results
  }
  static func merge(loaded messages: [Message], query: String, hits: [SearchHit], botId: String, sessionId: String?) -> [Match] {
    let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return [] }
    let local = AgentHandoff.displayMessages(messages).filter { $0.isConversationVisible || $0.isAgentExchange }.flatMap { message in
      passages(message, query: trimmed).indices.map { Match(id: message.id, loaded: true, occurrence: $0) }
    }
    // Only the canonical session's hits open the live chat; other sessions keep their history views.
    guard let sessionId else { return local }
    let known = Set(messages.map(\.id))
    var seen = Set<String>()
    let older = hits.enumerated().compactMap { index, hit -> (Int, Int, String)? in
      guard hit.botId == botId, hit.sessionId == sessionId, let id = hit.messageId, !known.contains(id),
        seen.insert(id).inserted
      else { return nil }
      return (hit.seq ?? hit.offset ?? Int.max, index, id)
    }.sorted { ($0.0, $0.1) < ($1.0, $1.1) }.map { Match(id: $0.2, loaded: false) }
    return older + local
  }
  /// "2 of 5", or how many there are before one is chosen.
  static func status(position: Int?, count: Int) -> String {
    if count == 0 { return "0 matches" }
    guard let position else { return count == 1 ? "1 match" : "\(count) matches" }
    return "\(position + 1) of \(count)"
  }
}


extension Bot {
  var hasPrivateAudience: Bool { !shared && ownerId?.isEmpty == false }
  var chatAudience: String { hasPrivateAudience ? "Only you" : "Household" }
}
