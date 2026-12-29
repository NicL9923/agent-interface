import AppIntents
import Foundation
import os
import SwiftUI

/// A question from Siri or Shortcuts waiting to land in an assistant's draft. It is never sent:
/// the person reviews it in the chat. It names the account it was asked in, so a different
/// sign-in cannot receive it, and it lapses if the app cannot take it soon. The store holds it as
/// a `DraftAddition`.
struct AskRequest: Equatable {
  var botId: String
  var text: String
  var scope: String
  var at: Date
  static let patience: TimeInterval = 5 * 60
}

enum AssistantIntentError: Error, CustomLocalizedStringResourceConvertible {
  case signedOut, missing, empty, tooLong, sendDisabled, sendTooLong, rateLimited, routinesNotLoaded, unconfirmed(String), failed(String)
  var localizedStringResource: LocalizedStringResource {
    switch self {
    case .signedOut: "Open WildBots and sign in first."
    case .missing: "That item is no longer available."
    case .empty: "Say what you want to ask."
    case .tooLong: "That message is too long. WildBots accepts up to 50,000 characters."
    case .sendDisabled: "Turn on Shortcut message sending in WildBots Settings first."
    case .sendTooLong: "Messages sent from Siri and Shortcuts can contain up to 4,000 characters."
    case .rateLimited: "Wait a few seconds before sending another automated message to this assistant."
    case .routinesNotLoaded: "Open Automations once to load your routines."
    case .unconfirmed(let assistantName):
      LocalizedStringResource(stringLiteral: "WildBots could not confirm whether \(assistantName) got this. Check the chat before sending again.")
    case .failed(let reason): LocalizedStringResource(stringLiteral: reason)
    }
  }
}

extension AskRequest {
  /// Checks a question against the snapshot the entities came from. The snapshot is the only
  /// view of the account an intent has, and it is gone after sign-out.
  static func make(botId: String, text: String, snapshot: WidgetSnapshot?, now: Date = Date()) throws -> AskRequest {
    guard let snapshot else { throw AssistantIntentError.signedOut }
    guard snapshot.assistants.contains(where: { $0.id == botId }) else { throw AssistantIntentError.missing }
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { throw AssistantIntentError.empty }
    guard trimmed.utf16.count <= AppStore.maxMessageLength else { throw AssistantIntentError.tooLong }
    return AskRequest(botId: botId, text: trimmed, scope: snapshot.scope, at: now)
  }
}

struct OpenAssistantIntent: AppIntent {
  static var title: LocalizedStringResource { "Open assistant" }
  static var description: IntentDescription { IntentDescription("Opens a conversation with one of your assistants.") }
  static var openAppWhenRun: Bool { true }
  @Parameter(title: "Assistant") var assistant: AssistantEntity
  static var parameterSummary: some ParameterSummary { Summary("Open \(\.$assistant)") }
  init() {}
  init(assistant: AssistantEntity) { self.assistant = assistant }
  /// The same link a widget row or notification opens.
  var destination: URL { DeepLink.bot(assistant.id) }
  @MainActor func perform() async throws -> some IntentResult {
    await NotificationController.shared.open(destination)
    return .result()
  }
}

struct AskAssistantIntent: AppIntent {
  static var title: LocalizedStringResource { "Ask an assistant" }
  static var description: IntentDescription {
    IntentDescription("Puts your message in an assistant's draft and opens the chat so you can review it. Nothing is sent until you send it.")
  }
  static var openAppWhenRun: Bool { true }
  @Parameter(title: "Assistant") var assistant: AssistantEntity
  @Parameter(title: "Message", requestValueDialog: "What do you want to ask?") var message: String
  static var parameterSummary: some ParameterSummary { Summary("Ask \(\.$assistant) \(\.$message)") }
  init() {}
  init(assistant: AssistantEntity, message: String) { self.assistant = assistant; self.message = message }
  @MainActor func perform() async throws -> some IntentResult {
    let request = try AskRequest.make(
      botId: assistant.id, text: message, snapshot: WidgetSnapshotStore.read(from: AssistantEntityQuery.snapshotURL))
    NotificationController.shared.ask(request)
    return .result()
  }
}

// MARK: Automation-friendly intents (Routines & safety-bounded Send)

/// A routine from the active account's non-secret `RoutineSnapshot` for Shortcuts automation.
/// Its persisted `id` embeds the account `scope` so a Shortcut saved under account A can never
/// silently rebind to a routine with the same bare ID under account B.
struct RoutineEntity: AppEntity, Identifiable, Hashable {
  static var typeDisplayRepresentation: TypeDisplayRepresentation { "Routine" }
  static var defaultQuery: RoutineEntityQuery { RoutineEntityQuery() }
  /// Format: `"\(scope)|\(routineId)"`.
  var id: String
  var name: String
  var botName: String
  var displayRepresentation: DisplayRepresentation {
    DisplayRepresentation(title: "\(name)", subtitle: "\(botName)")
  }

  static func scopedId(scope: String, routineId: String) -> String { "\(scope)|\(routineId)" }
  static func parseScopedId(_ value: String) -> (scope: String, routineId: String)? {
    guard let bar = value.firstIndex(of: "|") else { return nil }
    let scope = String(value[..<bar])
    let routineId = String(value[value.index(after: bar)...])
    guard !scope.isEmpty, !routineId.isEmpty else { return nil }
    return (scope, routineId)
  }

  init(id: String, name: String, botName: String) {
    self.id = id
    self.name = name
    self.botName = botName
  }
  init(_ item: RoutineSnapshot.Item, scope: String) {
    self.init(id: Self.scopedId(scope: scope, routineId: item.id), name: item.name, botName: item.botName)
  }
}

struct RoutineEntityQuery: EntityStringQuery {
  private static let snapshotLocation = OSAllocatedUnfairLock<URL?>(initialState: RoutineSnapshotStore.defaultURL)
  static var snapshotURL: URL? {
    get { snapshotLocation.withLock { $0 } }
    set { snapshotLocation.withLock { $0 = newValue } }
  }
  init() {}
  private func all() async -> [RoutineEntity] {
    guard let snap = await RoutineCatalog.current() else { return [] }
    return snap.routines.map { RoutineEntity($0, scope: snap.scope) }
  }
  func entities(for identifiers: [String]) async throws -> [RoutineEntity] {
    let known = Dictionary(await all().map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
    return identifiers.compactMap { known[$0] }
  }
  func entities(matching string: String) async throws -> [RoutineEntity] {
    let words = string.trimmingCharacters(in: .whitespacesAndNewlines)
    let all = await all()
    return words.isEmpty ? all : all.filter { $0.name.localizedStandardContains(words) || $0.botName.localizedStandardContains(words) }
  }
  func suggestedEntities() async throws -> [RoutineEntity] { await all() }
}

/// The routines Siri and Shortcuts offer: the saved list, or, when there is none for the signed-in account,
/// as right after signing in again, one read with the app's own sign-in.
@MainActor enum RoutineCatalog {
  static var session: @MainActor () -> (scope: String, client: APIClient)? = { ShortcutSession.current() }

  static func current() async -> RoutineSnapshot? {
    let location = RoutineEntityQuery.snapshotURL
    let saved = RoutineSnapshotStore.read(from: location)
    guard let (scope, client) = session() else { return saved }
    if let saved, saved.scope == scope { return saved }
    let token = client.token
    guard let routines: [Routine] = try? await client.get("/routines"),
      // Signed out or into another account while the read was out: it is not theirs to save.
      let after = session(), after.scope == scope, after.client.token == token
    else { return nil }
    let widgets = WidgetSnapshotStore.read(from: AssistantEntityQuery.snapshotURL)
    let names = Dictionary(
      (widgets?.scope == scope ? widgets?.assistants ?? [] : []).map { ($0.id, $0.name) },
      uniquingKeysWith: { first, _ in first })
    let value = RoutineSnapshot(scope: scope, routines: routines, names: names)
    RoutineSnapshotStore.write(value, to: location)
    return value
  }
}

/// Resolves the active account scope and authenticated `APIClient` from one credential-bound
/// session so write intents never pair one member's saved scope with another member's token.
@MainActor enum ShortcutSession {
  static func current() -> (scope: String, client: APIClient)? {
    let controller = NotificationController.shared
    if let store = controller.store {
      // Refuse writes while a sign-in exchange is in flight before bootstrap has settled.
      if store.signingIn { return nil }
      if let scope = store.scope, let api = store.api, (api.token != nil || api.localCookieAuth), !store.sessionExpired {
        return (scope, api)
      }
      if store.bootstrap != nil { return nil }
    }
    guard let client = controller.actionClient(),
      let scope = controller.savedScope(),
      !scope.isEmpty
    else { return nil }
    return (scope, client)
  }
}

/// Runs a saved routine once immediately from iOS Shortcuts without opening the app.
struct TryOnceIntent: AppIntent {
  static var title: LocalizedStringResource { "Run routine once" }
  static var description: IntentDescription {
    IntentDescription("Starts a saved WildBots routine immediately using your signed-in account.")
  }
  static var openAppWhenRun: Bool { false }
  static var authenticationPolicy: IntentAuthenticationPolicy { .requiresAuthentication }
  @Parameter(title: "Routine") var routine: RoutineEntity
  static var parameterSummary: some ParameterSummary { Summary("Run \(\.$routine) once") }
  init() {}
  init(routine: RoutineEntity) { self.routine = routine }

  @MainActor func perform() async throws -> some IntentResult & ProvidesDialog {
    let snapshot = await RoutineCatalog.current()
    let session = ShortcutSession.current()
    let dialog = try await Self.execute(
      scopedRoutineId: routine.id,
      routineName: routine.name,
      snapshot: snapshot,
      signedInScope: session?.scope,
      client: session?.client
    )
    return .result(dialog: IntentDialog(stringLiteral: dialog))
  }

  @MainActor static func execute(
    scopedRoutineId: String,
    routineName: String,
    snapshot: RoutineSnapshot?,
    signedInScope: String?,
    client: APIClient?,
    defaults: UserDefaults = .standard
  ) async throws -> String {
    guard let parsed = RoutineEntity.parseScopedId(scopedRoutineId),
      let signedInScope, parsed.scope == signedInScope,
      let client
    else {
      throw AssistantIntentError.signedOut
    }
    guard let snapshot, snapshot.scope == signedInScope else { throw AssistantIntentError.routinesNotLoaded }
    let routineId = parsed.routineId
    guard let entry = snapshot.routines.first(where: { $0.id == routineId }) else {
      throw AssistantIntentError.missing
    }
    // If an earlier attempt ended without confirmation, check its status instead of posting again.
    if let existing = RoutineRunStore.load(scope: signedInScope, routineId: routineId, defaults: defaults),
      !existing.finished
    {
      switch await RoutineRunStore.check(
        routineId: routineId,
        requestId: existing.requestId,
        scope: signedInScope,
        client: client,
        defaults: defaults
      ) {
      case .success(let receipt):
        return RoutineRunStore.interpret(receipt, routineName: routineName)
      case .failure(let error):
        throw AssistantIntentError.failed(
          "\(error.localizedDescription) Check \(routineName)'s run status in WildBots before starting another.")
      }
    }
    switch await RoutineRunStore.start(
      routineId: routineId,
      botId: entry.botId,
      scope: signedInScope,
      client: client,
      defaults: defaults
    ) {
    case .success(let receipt):
      return RoutineRunStore.interpret(receipt, routineName: routineName)
    case .failure(let error):
      if SubmissionWriteOutcome.isDefinitiveRefusal(error) {
        throw AssistantIntentError.failed(error.localizedDescription)
      }
      throw AssistantIntentError.failed(
        "\(error.localizedDescription) Check \(routineName)'s run status in WildBots before starting another.")
    }
  }
}

/// Account-scoped assistant entity for write-capable Shortcut automations (`SendAssistantMessageIntent`).
/// Embeds the owning account `scope` in `id` so a saved automation from account A can never rebind
/// to an assistant with the same bare ID under account B.
struct ScopedAssistantEntity: AppEntity, Identifiable, Hashable {
  static var typeDisplayRepresentation: TypeDisplayRepresentation { "Assistant" }
  static var defaultQuery: ScopedAssistantEntityQuery { ScopedAssistantEntityQuery() }
  /// Format: `"\(scope)|\(botId)"`.
  var id: String
  var name: String
  var displayRepresentation: DisplayRepresentation { DisplayRepresentation(title: "\(name)") }

  static func scopedId(scope: String, botId: String) -> String { "\(scope)|\(botId)" }
  static func parseScopedId(_ value: String) -> (scope: String, botId: String)? {
    guard let bar = value.firstIndex(of: "|") else { return nil }
    let scope = String(value[..<bar])
    let botId = String(value[value.index(after: bar)...])
    guard !scope.isEmpty, !botId.isEmpty else { return nil }
    return (scope, botId)
  }

  init(id: String, name: String) {
    self.id = id
    self.name = name
  }
  init(scope: String, botId: String, name: String) {
    self.id = Self.scopedId(scope: scope, botId: botId)
    self.name = name
  }
}

struct ScopedAssistantEntityQuery: EntityStringQuery {
  init() {}
  private var all: [ScopedAssistantEntity] {
    guard let snap = WidgetSnapshotStore.read(from: AssistantEntityQuery.snapshotURL) else { return [] }
    return snap.ordered.map { ScopedAssistantEntity(scope: snap.scope, botId: $0.id, name: $0.name) }
  }
  func entities(for identifiers: [String]) async throws -> [ScopedAssistantEntity] {
    let known = Dictionary(all.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
    return identifiers.compactMap { known[$0] }
  }
  func entities(matching string: String) async throws -> [ScopedAssistantEntity] {
    let words = string.trimmingCharacters(in: .whitespacesAndNewlines)
    return words.isEmpty ? all : all.filter { $0.name.localizedStandardContains(words) }
  }
  func suggestedEntities() async throws -> [ScopedAssistantEntity] { all }
}

/// Opt-in policy and persistent rate-limiter for unattended Shortcut message sending
/// (`SendAssistantMessageIntent`). Disabled by default per account scope and persisted in
/// `UserDefaults` so process termination cannot bypass the cooldown window.
@MainActor enum ShortcutSendPolicy {
  static let maxMessageLength = 4_000
  static let cooldownSeconds: TimeInterval = 5

  static func key(scope: String) -> String { "native.\(scope).shortcutSendEnabled" }
  static func cooldownKey(scope: String, botId: String) -> String { "native.\(scope).shortcutSendLast.\(botId)" }

  static func isEnabled(for scope: String?, defaults: UserDefaults = .standard) -> Bool {
    guard let scope, !scope.isEmpty else { return false }
    return defaults.bool(forKey: key(scope: scope))
  }
  static func setEnabled(_ enabled: Bool, for scope: String?, defaults: UserDefaults = .standard) {
    guard let scope, !scope.isEmpty else { return }
    defaults.set(enabled, forKey: key(scope: scope))
  }

  static func resetCooldown(for scope: String, botId: String, defaults: UserDefaults = .standard) {
    defaults.removeObject(forKey: cooldownKey(scope: scope, botId: botId))
  }

  /// Validates scope, opt-in flag, assistant membership, text bounds, and persistent cooldown,
  /// returning `(botId, trimmedText)` only after checking `hasClient` so a signed-out run never
  /// consumes a cooldown slot.
  static func reserveSend(
    scopedAssistantId: String,
    text: String,
    snapshot: WidgetSnapshot?,
    signedInScope: String?,
    hasClient: Bool,
    defaults: UserDefaults = .standard,
    now: Date = Date()
  ) throws -> (botId: String, text: String) {
    guard let parsed = ScopedAssistantEntity.parseScopedId(scopedAssistantId),
      let snapshot, let signedInScope,
      parsed.scope == signedInScope, snapshot.scope == signedInScope,
      hasClient
    else {
      throw AssistantIntentError.signedOut
    }
    guard isEnabled(for: signedInScope, defaults: defaults) else {
      throw AssistantIntentError.sendDisabled
    }
    let botId = parsed.botId
    guard snapshot.assistants.contains(where: { $0.id == botId }) else {
      throw AssistantIntentError.missing
    }
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { throw AssistantIntentError.empty }
    guard trimmed.utf16.count <= maxMessageLength else { throw AssistantIntentError.sendTooLong }
    let rateKey = cooldownKey(scope: signedInScope, botId: botId)
    let lastTimestamp = defaults.double(forKey: rateKey)
    if lastTimestamp > 0, now.timeIntervalSince1970 - lastTimestamp < cooldownSeconds {
      throw AssistantIntentError.rateLimited
    }
    defaults.set(now.timeIntervalSince1970, forKey: rateKey)
    return (botId, trimmed)
  }
}

/// Safety-bounded Shortcuts intent that sends a message directly to an assistant when the user has
/// explicitly opted in via Settings -> Security & automation.
struct SendAssistantMessageIntent: AppIntent {
  static var title: LocalizedStringResource { "Send message to assistant" }
  static var description: IntentDescription {
    IntentDescription("Sends a message directly to an assistant from an automation. Requires turning on Shortcut message sending in WildBots Settings.")
  }
  static var openAppWhenRun: Bool { false }
  static var authenticationPolicy: IntentAuthenticationPolicy { .requiresAuthentication }
  @Parameter(title: "Assistant") var assistant: ScopedAssistantEntity
  @Parameter(title: "Message") var message: String
  static var parameterSummary: some ParameterSummary { Summary("Send \(\.$message) to \(\.$assistant)") }
  init() {}
  init(assistant: ScopedAssistantEntity, message: String) { self.assistant = assistant; self.message = message }

  @MainActor func perform() async throws -> some IntentResult & ProvidesDialog {
    let session = ShortcutSession.current()
    let dialog = try await Self.execute(
      scopedAssistantId: assistant.id,
      assistantName: assistant.name,
      message: message,
      snapshot: WidgetSnapshotStore.read(from: AssistantEntityQuery.snapshotURL),
      signedInScope: session?.scope,
      client: session?.client
    )
    return .result(dialog: IntentDialog(stringLiteral: dialog))
  }

  @MainActor static func execute(
    scopedAssistantId: String,
    assistantName: String,
    message: String,
    snapshot: WidgetSnapshot?,
    signedInScope: String?,
    client: APIClient?,
    defaults: UserDefaults = .standard,
    now: Date = Date()
  ) async throws -> String {
    let (botId, trimmed) = try ShortcutSendPolicy.reserveSend(
      scopedAssistantId: scopedAssistantId,
      text: message,
      snapshot: snapshot,
      signedInScope: signedInScope,
      hasClient: client != nil,
      defaults: defaults,
      now: now
    )
    guard let client else { throw AssistantIntentError.signedOut }
    return try await Self.send(trimmed, to: botId, named: assistantName, using: client)
  }

  /// Wait schedule across up to three `GET /submissions/:id` checks (~5 s total) when a send's
  /// response is lost or returns `uncertain`, staying inside Siri and Shortcuts intent time limits.
  @MainActor static var confirmationDelays: [Duration] = [.milliseconds(500), .milliseconds(1500), .seconds(3)]

  /// Sends one message and says whether the server took it.
  @MainActor static func send(_ text: String, to botId: String, named assistantName: String, using client: APIClient) async throws -> String {
    let requestId = UUID().uuidString.lowercased()
    let submission = PendingSubmission(
      requestId: requestId,
      botId: botId,
      text: text,
      attachments: [],
      reviewedInterruption: false,
      draftBaseRevision: 0
    )
    do {
      let receipt: Receipt = try await client.write("/bots/\(APIClient.component(botId))/messages", submission)
      if receipt.admitted {
        return "Sent to \(assistantName)."
      }
      if receipt.status == "uncertain" {
        return try await confirmSubmission(requestId: requestId, assistantName: assistantName, using: client)
      }
      throw AssistantIntentError.failed(receipt.message ?? "\(assistantName) did not accept the message.")
    } catch let error as AssistantIntentError {
      throw error
    } catch {
      if SubmissionWriteOutcome.isCancellation(error) {
        throw CancellationError()
      }
      if SubmissionWriteOutcome.isDefinitiveRefusal(error), let apiError = error as? APIError {
        throw AssistantIntentError.failed(apiError.localizedDescription)
      }
      return try await confirmSubmission(requestId: requestId, assistantName: assistantName, using: client)
    }
  }

  @MainActor private static func confirmSubmission(
    requestId: String,
    assistantName: String,
    using client: APIClient
  ) async throws -> String {
    let path = "/submissions/\(APIClient.component(requestId))"
    for delay in confirmationDelays {
      if delay > .zero {
        try await Task.sleep(for: delay)
      }
      do {
        let receipt: Receipt = try await client.get(path)
        if receipt.admitted {
          return "Sent to \(assistantName)."
        }
        if receipt.status == "uncertain" {
          continue
        }
        throw AssistantIntentError.failed(receipt.message ?? "\(assistantName) did not accept the message.")
      } catch let error as AssistantIntentError {
        throw error
      } catch is CancellationError {
        throw CancellationError()
      } catch let apiError as APIError {
        if apiError.status == 404 {
          continue
        }
        if (400..<500).contains(apiError.status) {
          throw AssistantIntentError.failed(apiError.localizedDescription)
        }
        continue
      } catch {
        continue
      }
    }
    throw AssistantIntentError.unconfirmed(assistantName)
  }
}

/// "Tell <assistant> in WildBots": reads the message back and sends it once the person says yes.
/// `SendAssistantMessageIntent` runs unattended in automations and stays off until turned on; this one
/// cannot send without that yes, so it needs no setting. `AskAssistantIntent` still only drafts.
struct TellAssistantIntent: AppIntent {
  static var title: LocalizedStringResource { "Tell an assistant" }
  static var description: IntentDescription {
    IntentDescription("Reads your message back, then sends it to an assistant after you confirm.")
  }
  static var openAppWhenRun: Bool { false }
  static var authenticationPolicy: IntentAuthenticationPolicy { .requiresAuthentication }
  @Parameter(title: "Assistant") var assistant: ScopedAssistantEntity
  @Parameter(title: "Message", requestValueDialog: "What should I tell them?") var message: String
  static var parameterSummary: some ParameterSummary { Summary("Tell \(\.$assistant) \(\.$message)") }
  init() {}
  init(assistant: ScopedAssistantEntity, message: String) { self.assistant = assistant; self.message = message }

  @MainActor func perform() async throws -> some IntentResult & ProvidesDialog {
    let dialog = try await Self.execute(
      scopedAssistantId: assistant.id,
      assistantName: assistant.name,
      message: message,
      snapshot: { WidgetSnapshotStore.read(from: AssistantEntityQuery.snapshotURL) },
      session: { ShortcutSession.current() },
      confirm: { question in
        let dialog = IntentDialog(stringLiteral: question)
        if #available(iOS 18.0, *) {
          try await requestConfirmation(actionName: .send, dialog: dialog)
        } else {
          try await requestConfirmation(result: .result(dialog: dialog), confirmationActionName: .send)
        }
      })
    return .result(dialog: IntentDialog(stringLiteral: dialog))
  }

  /// `confirm` throws when the person says no. The account is checked before asking and again after,
  /// since a sign-out or switch can happen while Siri waits for the answer.
  @MainActor static func execute(
    scopedAssistantId: String,
    assistantName: String,
    message: String,
    snapshot: () -> WidgetSnapshot?,
    session: () -> (scope: String, client: APIClient)?,
    confirm: (String) async throws -> Void
  ) async throws -> String {
    func target() throws -> (botId: String, client: APIClient, shared: Bool) {
      guard let parsed = ScopedAssistantEntity.parseScopedId(scopedAssistantId),
        let snapshot = snapshot(), let session = session(),
        parsed.scope == session.scope, snapshot.scope == session.scope
      else { throw AssistantIntentError.signedOut }
      guard let found = snapshot.assistants.first(where: { $0.id == parsed.botId }) else {
        throw AssistantIntentError.missing
      }
      return (parsed.botId, session.client, found.shared == true)
    }
    let asked = try target()
    let trimmed = message.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { throw AssistantIntentError.empty }
    guard trimmed.utf16.count <= ShortcutSendPolicy.maxMessageLength else { throw AssistantIntentError.sendTooLong }
    let audience = asked.shared ? " Your household can see this chat." : ""
    try await confirm("Send “\(trimmed)” to \(assistantName)?\(audience)")
    let now = try target()
    return try await SendAssistantMessageIntent.send(trimmed, to: now.botId, named: assistantName, using: now.client)
  }
}

/// Phrases always include the app's name, which Siri requires and which keeps them from
/// colliding with other apps' assistants.
struct WildBotsShortcuts: AppShortcutsProvider {
  static var appShortcuts: [AppShortcut] {
    AppShortcut(
      intent: OpenAssistantIntent(),
      phrases: [
        "Open \(\.$assistant) in \(.applicationName)", "Talk to \(\.$assistant) in \(.applicationName)",
        "Chat with \(\.$assistant) in \(.applicationName)",
      ],
      shortTitle: "Open assistant", systemImageName: "bubble.left.and.bubble.right")
    AppShortcut(
      intent: AskAssistantIntent(),
      phrases: ["Ask \(\.$assistant) in \(.applicationName)", "Ask \(\.$assistant) using \(.applicationName)"],
      shortTitle: "Ask assistant", systemImageName: "text.bubble")
    AppShortcut(
      intent: TellAssistantIntent(),
      phrases: [
        "Tell \(\.$assistant) in \(.applicationName)", "Tell \(\.$assistant) using \(.applicationName)",
        "Send \(\.$assistant) a message in \(.applicationName)",
      ],
      shortTitle: "Tell assistant", systemImageName: "paperplane")
    AppShortcut(
      intent: OpenTodayIntent(),
      phrases: ["Open Today in \(.applicationName)", "What is new in \(.applicationName)", "Show my \(.applicationName) recap"],
      shortTitle: "Open Today", systemImageName: "calendar")
    AppShortcut(
      intent: CheckAssistantsIntent(),
      phrases: [
        "What's waiting in \(.applicationName)", "Does anyone need me in \(.applicationName)",
        "Check on my assistants in \(.applicationName)",
      ],
      shortTitle: "Check on assistants", systemImageName: "person.crop.circle.badge.exclamationmark")
    AppShortcut(
      intent: TryOnceIntent(),
      phrases: [
        "Run \(\.$routine) in \(.applicationName)", "Run \(\.$routine) once in \(.applicationName)",
      ],
      shortTitle: "Run routine once", systemImageName: "play.circle")
  }
}

extension NotificationController {
  /// Opens a link that iOS hands the app. Any app, web page or QR code can make one, so it never starts the microphone.
  func openFromOutside(_ url: URL) async {
    guard let path = DeepLink.relativePath(for: url) else { return }
    pendingURL = path
    await openPendingConversation()
  }
  /// Opens a link made in WildBots: a control, Quick Action, Spotlight result or Shortcut.
  /// `at` is when the link was asked for, which a link handed over from the widget extension keeps.
  func open(_ url: URL, at: Date = Date()) async {
    guard let path = DeepLink.relativePath(for: url, allowListen: true) else { return }
    pendingURL = path
    if path.hasSuffix("&listen=1") { listenLinkAt = at }
    await openPendingConversation()
  }
  /// Hands a question to the store, or keeps it until the store exists, as when Siri launched the app.
  func ask(_ request: AskRequest) {
    if let store { store.queueAsk(request) } else { earlyAsk = request }
  }
}
