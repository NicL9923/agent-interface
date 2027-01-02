import AuthenticationServices
import ImageIO
import SwiftUI
import UniformTypeIdentifiers
import CryptoKit

/// The app's state. Views observe only the properties they read; bookkeeping no view reads is
/// `@ObservationIgnored`, so changing it renders nothing. Behavior lives in `AppStore+<Concern>.swift`
/// extensions; stored properties stay here because Swift keeps them in the class body.
@MainActor @Observable
final class AppStore: NSObject, ASWebAuthenticationPresentationContextProviding {
  var host = ServerAddressStore().read()
  @ObservationIgnored var serverAddress = ServerAddressStore()
  @ObservationIgnored var signInAccess = SavedSignInAccess()
  /// The device has not been unlocked since it restarted, so the saved sign-in cannot be read yet.
  var awaitingUnlock = false
  var api: APIClient? {
    didSet {
      oldValue?.onSessionExpired = nil
      oldValue?.onNetworkChanged = nil
      api?.onSessionExpired = { [weak self] error, client, token in
        self?.handleSessionExpiryIfCurrent(error, client: client, token: token)
      }
      api?.onNetworkChanged = { [weak self] in
        self?.handleNetworkPathChanged()
      }
      if api !== oldValue { voiceRecordingURLs = [:] }
      updateScope()
    }
  }
  var bootstrap: Bootstrap? {
    didSet {
      updateScope(); updateColorScheme(); appliedBootstrapTag = nil; publishWidgetSnapshot(); updateEcho(); scheduleAdditions()
      updateActivity(); updateConversationSummary(); noteRead([followedBotId])
    }
  }
  /// The theme mapped to `ColorScheme`, kept apart from `bootstrap` so the app's scenes re-evaluate
  /// only when the theme changes rather than on every roster update.
  private(set) var colorScheme: ColorScheme?
  private func updateColorScheme() {
    let next: ColorScheme? = switch bootstrap?.preferences.theme {
    case "dark": .dark
    case "light": .light
    default: nil
    }
    if next != colorScheme { colorScheme = next }
  }
  /// The signed-in account on this server, kept apart from `bootstrap` so views keyed by the
  /// account, such as every image in the transcript, render again only when it changes.
  private(set) var scope: String?
  /// The account on a server, as drafts, widgets and the Live Activity name it.
  nonisolated static func scope(server: URL, userId: String) -> String { Data((server.absoluteString + "|" + userId).utf8).base64URLEncoded }
  /// Returns whether a base64url-encoded account `scope` belongs to `server`.
  nonisolated static func scope(_ scope: String, matchesServer server: URL) -> Bool {
    guard let data = Data(base64URLEncoded: scope),
      let decoded = String(data: data, encoding: .utf8)
    else { return false }
    return decoded.hasPrefix(server.absoluteString + "|")
  }
  /// Active account scope eligible to publish to Spotlight and cross-process surfaces: `nil`
  /// whenever the session is expired, signing in, or signed out.
  var publishableScope: String? {
    guard !sessionExpired, !signingIn else { return nil }
    return scope
  }
  private func updateScope() {
    let next = bootstrap.flatMap { boot in api.map { Self.scope(server: $0.baseURL, userId: boot.user.id) } }
    guard next != scope else { return }
    scope = next
    uploads.open(scope: next)
    brainDumpDrafts.removeAll()
    voiceRecordingURLs = [:]
    // Another account's rooms never show.
    groupCatalog = nil
    providerUpdates = nil
    providerUpdateError = nil
    startingProviderUpdates = false
    providerUpdateRead = nil
    accountUsage = nil
    accountUsageReadAt = nil
    clearModelCache()
    // Only a loaded account replaces it; launching, before the account loads, leaves it alone.
    if let next { UserDefaults.standard.set(next, forKey: DeviceDefaults.signedInScope) }
    additions = savedAdditions()
  }
  /// The App Group snapshot widgets read. Tests point it elsewhere or turn it off.
  @ObservationIgnored var widgetSnapshotURL: URL? = WidgetSnapshotStore.defaultURL {
    didSet { publishedSurfaces = PublishedSurfaces() }
  }
  /// Assistants in Spotlight, kept in step with the snapshot. Unit tests leave the system index alone.
  @ObservationIgnored var spotlight: AssistantSpotlight? = ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] == nil ? .system : nil {
    didSet { publishedSurfaces.spotlight = nil }
  }
  /// Assistant pictures for notifications in the App Group. Unit tests leave the App Group alone.
  @ObservationIgnored var senderAvatars: SenderAvatars? = ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] == nil ? SenderAvatars(root: NotificationSenders.root) : nil {
    didSet { publishedSurfaces.avatars = nil }
  }
  /// Conversation prefetch cache in the App Group shared with the notification service extension.
  /// Unit tests leave the real App Group alone and inject a temporary directory.
  @ObservationIgnored var prefetchRoot: URL? = ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] == nil ? NotificationPrefetchStore.root : nil {
    didSet { publishedSurfaces.prefetch = nil }
  }
  /// Invoked when cold launch restores a cached bootstrap so a pending notification tap can open
  /// its chat immediately in parallel with the live bootstrap read. Returns the navigation task
  /// when a pending navigation took over, or `nil` when nothing was pending.
  @ObservationIgnored var onBootstrapReady: (@MainActor () -> Task<Void, Never>?)?
  /// Text from Siri, a notification's Reply or the Share inbox waiting for its draft; see `DraftAdditions.swift`.
  var additions: [DraftAddition] = []
  @ObservationIgnored var earlyAdditions: [DraftAddition] = []
  @ObservationIgnored var additionsDrain: Task<Void, Never>?
  @ObservationIgnored var additionsAgain = false
  /// The latest haptic moment; see `Haptics.swift`.
  var haptic: HapticEvent?
  @ObservationIgnored var hapticCount = 0
  /// The latest hardware keyboard shortcut; see `KeyboardCommands.swift`.
  var keyboardCommand: KeyboardCommand?
  @ObservationIgnored var commandCount = 0
  /// Search should take the keyboard when it appears, as after Cmd+F from anywhere else.
  var searchFocusPending = false
  var conversation: Conversation? {
    didSet {
      // A caller that already compared the two says so, so a streamed reply is compared once, not twice.
      let changed = conversationChangeChecked || conversation != oldValue
      conversationChangeChecked = false
      invalidateConversationTag(conversation?.botId)
      guard changed else { return }
      if let oldValue, let conversation, Self.onlyLiveReplyGrew(from: oldValue, to: conversation) {
        // Only the streamed reply's words grew: files, revisions, activity, requests and the last
        // visible message are as they were, so only the transcript needs the new words.
        updateEcho(conversationChanged: true, liveReplyOnly: true)
        return
      }
      cachedArtifacts = nil; updateConversationSummary(); updateEcho(conversationChanged: true); updateActivity(); updateRetryChecks()
    }
  }
  /// Set just before assigning `conversation` by a caller that has already checked the value differs.
  @ObservationIgnored var conversationChangeChecked = false
  /// What the composer, the status dock, the conversation shell and the badge read of the open
  /// conversation, so a streamed reply growing word by word renders none of them. Each changes only
  /// when its value does.
  private(set) var waitingPlaceholder: String? = nil
  private(set) var pendingDecisionCount: Int = 0
  private(set) var lastVisibleMessageId: String? = nil
  private(set) var hasConversation: Bool = false
  private(set) var conversationBotId: String? = nil
  private(set) var earlierCount: Int = 0
  private(set) var conversationSessionId: String? = nil
  private(set) var lastMessageId: String? = nil
  private(set) var transcriptIsEmpty: Bool = true
  private(set) var transcriptMessageCount: Int = 0
  private(set) var attention: [Attention] = []
  private(set) var confirmations: [ActionConfirmation] = []
  func updateConversationSummary() {
    let placeholder = WaitingInput.placeholder(conversation, userId: bootstrap?.user.id)
    if placeholder != waitingPlaceholder { waitingPlaceholder = placeholder }
    let decisions = (conversation?.attention?.count ?? 0) + (conversation?.confirmations?.count ?? 0)
    if decisions != pendingDecisionCount { pendingDecisionCount = decisions }
    // From the end, so a long transcript is not filtered whole for its last row.
    let last = conversation?.messages.last(where: { $0.isConversationVisible && !$0.isProgressLine })?.id
    if last != lastVisibleMessageId { lastVisibleMessageId = last }
    let has = conversation != nil
    if has != hasConversation { hasConversation = has }
    let botId = conversation?.botId
    if botId != conversationBotId { conversationBotId = botId }
    let earlier = conversation?.earlier ?? 0
    if earlier != earlierCount { earlierCount = earlier }
    let sessionId = conversation?.sessionId
    if sessionId != conversationSessionId { conversationSessionId = sessionId }
    let lastId = conversation?.messages.last?.id
    if lastId != lastMessageId { lastMessageId = lastId }
    let nextAttention = conversation?.attention ?? []
    if nextAttention != attention { attention = nextAttention }
    let nextConfirmations = conversation?.confirmations ?? []
    if nextConfirmations != confirmations { confirmations = nextConfirmations }
  }
  /// Whether `next` differs from `previous` only by the streamed reply growing: the same saved
  /// messages, files, tools, activity, requests and draft, and the same assistant `-inflight` row,
  /// already showing words, with more words or reasoning. Nothing derived from the conversation but
  /// its transcript can change then: reply file chips and email revisions attribute by message, and
  /// a row that already has words keeps its place, visibility and origin as it grows.
  nonisolated static func onlyLiveReplyGrew(from previous: Conversation, to next: Conversation) -> Bool {
    guard let old = previous.messages.last, let new = next.messages.last, old.id == new.id,
      old.id.hasSuffix("-inflight"), old.role == "assistant", previous.messages.count == next.messages.count,
      new.text.utf8.starts(with: old.text.utf8),
      (new.reasoning ?? "").utf8.starts(with: (old.reasoning ?? "").utf8),
      old.text.unicodeScalars.contains(where: { !CharacterSet.whitespacesAndNewlines.contains($0) })
    else { return false }
    var oldRow = old, newRow = new
    oldRow.text = ""; newRow.text = ""; oldRow.reasoning = nil; newRow.reasoning = nil
    guard oldRow == newRow, previous.messages.dropLast().elementsEqual(next.messages.dropLast()) else { return false }
    // Everything else, compared without the messages, which share storage with the originals.
    var before = previous, after = next
    before.messages = []; after.messages = []
    return before == after
  }
  /// The ETags of the bootstrap and conversation bodies last applied. A poll answering with the
  /// same body skips decoding and applying it. Any other change to the value forgets its tag.
  @ObservationIgnored var appliedBootstrapTag: String?
  /// Per assistant, the ETag of the conversation body its cached copy was last applied from, so
  /// returning to a chat read moments ago decodes nothing when the server answers with the same
  /// body. Any other change to that chat's shown or cached copy forgets its tag.
  @ObservationIgnored var appliedConversationTags: [String: String] = [:]
  /// Settled tool calls read whole after a conversation read sent previews of them; see `wholeToolCall`.
  @ObservationIgnored var toolCallDetails = ToolCallDetailCache()
  func invalidateConversationTag(_ botId: String?) {
    if let botId, appliedConversationTags[botId] != nil { appliedConversationTags[botId] = nil }
  }
  /// The open chat's entry in `appliedConversationTags`. Setting it nil makes that chat's next read
  /// decode and apply in full, as returning to a chat that was not read while away does.
  var appliedConversationTag: String? {
    get { selectedBotId.flatMap { appliedConversationTags[$0] } }
    set {
      guard let id = selectedBotId else { return }
      appliedConversationTags[id] = newValue
    }
  }
  /// The open conversation as shown: with the echo of a message still on its way at its end.
  private(set) var transcript: Conversation?
  /// The transcript grouped into turns, computed once per change instead of on every render.
  private(set) var turns: [ConversationTurn] = []
  /// Each reply's file chips and each revised email draft's changes, computed with the turns.
  var replyFiles: [String: [Artifact]] = [:]
  private(set) var draftRevisions: [String: DraftRevision] = [:]
  /// The open assistant's sent messages, shown in the transcript at once while Send keeps spinning
  /// until the runtime answers, and each kept until the runtime's own copy arrives, as on the web.
  private(set) var echoes: [SentEcho] = []
  /// The person's accepted sends, kept in memory after their echo leaves; see `OwnSend`.
  @ObservationIgnored private(set) var ownSends: [OwnSend] = []
  /// The open conversation's no-sender rows that are the person's own sends, so only another member's
  /// reads as the household's; see `SentEcho.ownRows`.
  private(set) var ownRows: Set<String> = []
  @ObservationIgnored private var echoTimer: Task<Void, Never>?
  /// When the earliest accepted echo whose run never showed runs out of patience.
  @ObservationIgnored private var echoDeadline: Date?
  var selectedBotId: String? {
    didSet { cachedArtifacts = nil; updateActivity(); followChanged(from: followed(oldValue)) }
  }
  var routineResult: RoutineResultDestination?
  var todayRequest: UUID?
  /// Set by a reconnect notification, which opens Model accounts.
  var modelAccountsRequested = false
  /// Opens Search & Saved (from Quick Actions or Spotlight).
  var searchRequest: UUID?
  /// Opens Search & Saved directly on the Saved tab (from Spotlight).
  var savedRequest: UUID?
  var savedItemRequest: String?
  /// Opens Automations, Outputs and Lists, as a link in a reply names them.
  var automationsRequest: UUID?
  var outputsRequest: UUID?
  var listsRequest: UUID?
  /// Opens a specific group chat room (from Spotlight or deep link).
  var openGroupRoomId: String?
  /// A voice message to start in this assistant's chat, from the Talk to assistant control.
  var listenRequest: ListenRequest?
  /// The assistants the current Focus lets through; see `FocusFilter.swift`.
  var focus = FocusChoice.saved()
  // Capture notes belong to the current session and the assistant selected for triage.
  var brainDumpDrafts: [String: BrainDumpDraft] = [:]
  var draft = Draft()
  var draftReady = false { didSet { if draftReady && !oldValue { scheduleAdditions() } } }
  /// Submission lifecycle per assistant: sending, awaiting confirmation, or settled by a receipt.
  var submissions: [String: BotSubmission] = [:] {
    didSet {
      updateEcho(); scheduleAdditions()
      // A send to confirm puts an idle poll loop back to its working pace now.
      if pollSleep != nil, submissions.values.contains(where: { $0.pending != nil }),
        !oldValue.values.contains(where: { $0.pending != nil })
      { wakePoll() }
    }
  }
  /// Unconfirmed sends, one per assistant, projected from `submissions`.
  var pendings: [String: PendingSubmission] {
    get { submissions.compactMapValues(\.pending) }
    set {
      var next = submissions
      for (id, submission) in newValue {
        switch next[id] {
        case .sending(let current) where current.requestId == submission.requestId:
          next[id] = .sending(submission)
        case .awaitingConfirmation(_, let receipt):
          next[id] = .awaitingConfirmation(submission, receipt)
        default:
          next[id] = .awaitingConfirmation(submission, nil)
        }
      }
      for id in Array(next.keys) where newValue[id] == nil {
        switch next[id] {
        case .sending:
          next[id] = nil
        case .awaitingConfirmation(let old, let receipt?):
          next[id] = .settled(old, receipt)
        case .awaitingConfirmation(_, nil):
          next[id] = nil
        case .settled, nil:
          break
        }
      }
      submissions = next
    }
  }
  /// The open assistant's unconfirmed send. Setting one files it under its own assistant.
  var pending: PendingSubmission? {
    get { selectedBotId.flatMap { submissions[$0]?.pending } }
    set {
      if let newValue { pendings[newValue.botId] = newValue } else if let id = selectedBotId { pendings[id] = nil }
    }
  }
  /// The latest submission receipt per assistant, projected from `submissions`.
  var receipts: [String: Receipt] {
    get { submissions.compactMapValues(\.receipt) }
    set {
      var next = submissions
      for (id, receipt) in newValue {
        switch next[id] {
        case .sending(let sub), .awaitingConfirmation(let sub, _):
          next[id] = .awaitingConfirmation(sub, receipt)
        case .settled(let sub, _):
          next[id] = .settled(sub, receipt)
        case nil:
          next[id] = .settled(
            PendingSubmission(requestId: receipt.requestId, botId: id, text: "", attachments: [], reviewedInterruption: false),
            receipt)
        }
      }
      for id in Array(next.keys) where newValue[id] == nil {
        switch next[id] {
        case .awaitingConfirmation(let sub, _):
          next[id] = .awaitingConfirmation(sub, nil)
        case .settled:
          next[id] = nil
        case .sending, nil:
          break
        }
      }
      submissions = next
    }
  }
  var receipt: Receipt? {
    get { selectedBotId.flatMap { submissions[$0]?.receipt } }
    set { if let id = selectedBotId { receipts[id] = newValue } }
  }
  var error: String? { didSet { if connectionError != nil { connectionError = nil } } }
  /// Which poll the current `error` came from, or nil for a failed action such as a send. A later
  /// successful read of the same kind clears it, and a chat leaves it to its connection card.
  private(set) var connectionError: PollRead?
  enum PollRead: Equatable, Sendable { case roster, chat, submissions }
  /// Poll errors dismissed during an outage stay dismissed until their own read works again.
  @ObservationIgnored var dismissedPolls: Set<PollRead> = []
  /// A short message for home, such as an assistant that is no longer available.
  var notice: String?
  /// The assistant this person just lost access to, so views showing it close.
  var leftBotId: String?
  /// Set before deleting, so the deleted assistant leaves without a message.
  @ObservationIgnored var deletedBotId: String?
  /// After leaving an assistant, home stays open instead of choosing another one.
  @ObservationIgnored var stayHome = false
  var signingIn = false
  var loading = false
  var sendingRequests: [String: String] {
    get { submissions.compactMapValues(\.sendingRequestId) }
    set {
      var next = submissions
      for (id, requestId) in newValue {
        if let existing = next[id]?.pending {
          next[id] = .sending(existing)
        } else {
          next[id] = .sending(
            PendingSubmission(requestId: requestId, botId: id, text: "", attachments: [], reviewedInterruption: false))
        }
      }
      for id in Array(next.keys) where newValue[id] == nil {
        if case .sending(let sub) = next[id] {
          if sub.text.isEmpty && sub.attachments.isEmpty && !sub.reviewedInterruption {
            next[id] = nil
          } else {
            next[id] = .awaitingConfirmation(sub, nil)
          }
        }
      }
      submissions = next
    }
  }
  var sending: Bool { selectedBotId.map { submissions[$0]?.isSending == true } ?? false }
  /// Files on their way into drafts; see `AttachmentUploads.swift`.
  let uploads = AttachmentUploads()
  /// True in production app launches (outside unit tests and UI test fixtures/resets) so Frame 0
  /// paints immediately from the bounded synchronous `BootSnapshot`.
  static var shouldHydrateBootSnapshotOnInit: Bool {
    let env = ProcessInfo.processInfo.environment
    return env["XCTestConfigurationFilePath"] == nil
      && env["AGENT_INTERFACE_UI_FIXTURE"] != "1"
      && env["AGENT_INTERFACE_UI_RESET"] != "1"
  }
  override init() {
    super.init()
    uploads.store = self
    observeMemoryWarnings()
    observeFirstUnlock()
    if Self.shouldHydrateBootSnapshotOnInit {
      hydrateBootSnapshotSynchronously()
    }
  }
  /// Designated initializer for tests and explicit boot-snapshot hydration with injected storage
  /// and transport dependencies.
  init(
    host: String,
    offlineLibraryRoot: URL = OfflineLibrary.root,
    widgetSnapshotURL: URL? = WidgetSnapshotStore.defaultURL,
    makeClient: ((URL) -> APIClient)? = nil,
    hydrateBootSnapshot: Bool = true,
    date: (() -> Date)? = nil
  ) {
    super.init()
    self.host = host
    self.offlineLibraryRoot = offlineLibraryRoot
    self.widgetSnapshotURL = widgetSnapshotURL
    if let makeClient { self.makeClient = makeClient }
    if let date { self.date = date }
    uploads.store = self
    observeMemoryWarnings()
    if hydrateBootSnapshot {
      hydrateBootSnapshotSynchronously()
    }
  }
  private func observeFirstUnlock() {
    NotificationCenter.default.addObserver(
      self, selector: #selector(unlocked), name: UIApplication.protectedDataDidBecomeAvailableNotification, object: nil)
  }
  @objc private func unlocked() {
    if awaitingUnlock { Task { await restore() } }
  }
  /// A selector observer, which NotificationCenter drops when the store goes, unlike a block one.
  private func observeMemoryWarnings() {
    NotificationCenter.default.addObserver(
      self, selector: #selector(receivedMemoryWarning), name: UIApplication.didReceiveMemoryWarningNotification, object: nil)
  }
  /// Bodies kept only to answer a `304` can be read again; under memory pressure they go first.
  @objc private func receivedMemoryWarning() {
    api?.purgeConditionalCache()
    voiceRecordingURLs = [:]
  }
  var appUnavailable = false { didSet { updateActivity() } }
  /// The open chat whose latest conversation read failed. A fact at once, so actions that need the
  /// connection are refused (`connected`); when the chat shows it is `chatOutage`'s business.
  var readFailedFor: String? { didSet { if readFailedFor != oldValue { updateActivity() } } }
  /// Failed conversation reads in a row for `readFailedFor`, and the read the latest one set for later.
  @ObservationIgnored var readFailures = 0
  @ObservationIgnored var readRetry: Task<Void, Never>?
  /// The wait before a failed conversation read is tried again. Tests substitute one they control.
  @ObservationIgnored var readRetryPause: (Duration) async throws -> Void = { try await Task.sleep(for: $0) }
  /// The typing pause before the open draft saves to the server. Tests shorten it.
  @ObservationIgnored var draftSaveDelay: Duration = AppStore.defaultDraftSaveDelay
  /// Clears this account's delivered notifications of chats whose assistants left its roster. On a shared
  /// device another member's for the same assistant stay. Tests watch it.
  @ObservationIgnored var removeDeliveredChats: (_ bots: Set<String>, _ account: String) -> Void = { ids, account in
    Task { await NotificationController.shared.removeDelivered(bots: ids, account: account) }
  }
  /// The device has no network path, as `NetworkReachability` reports it. The app root keeps it current.
  var deviceOffline = false {
    didSet {
      guard deviceOffline != oldValue else { return }
      updateActivity()
      if deviceOffline {
        cancelDraftRetries()
      } else if !suspended {
        // Back online: a chat whose read failed reads at once instead of waiting out its retry,
        // and dirty drafts retry right away. Not while the app is away; returning handles both then.
        if chatReadWaits { requestConversationRefresh() }
        flushDirtyDrafts()
      }
    }
  }
  /// The household's loss and the open chat's, as the screen shows them; see `AppStore+Outage.swift`.
  var appOutage = Outage()
  var chatOutage = Outage()
  /// Whether a bootstrap in this session has answered, and whether one found the runtime connected. A loss
  /// before the runtime was ever reached is the state, not a blip, so it shows at once.
  @ObservationIgnored var bootstrapAnswered = false
  @ObservationIgnored var everConnected = false
  /// The next outage deadline the timer waits for, and the timer.
  @ObservationIgnored var outageDeadline: ContinuousClock.Instant?
  @ObservationIgnored var outageTimer: Task<Void, Never>?
  /// The outage timer's wait, until a deadline on `now`'s clock rather than for a duration, so a task
  /// that starts late still wakes on time. Tests substitute one on their own clock.
  @ObservationIgnored var outagePause: (ContinuousClock.Instant) async throws -> Void = { try await Task.sleep(until: $0, clock: .continuous) }
  /// What VoiceOver was last told about the connection, and the recoveries it has heard about.
  @ObservationIgnored var connectionNews = ""
  @ObservationIgnored var announcedRecoveries = 0
  /// Posts a VoiceOver announcement. Tests collect them instead.
  @ObservationIgnored var announce: (String) -> Void = { AccessibilityNotification.Announcement($0).post() }
  /// When the roster first came back stale since the last fresh one; see `AppStore.rosterCarry`.
  @ObservationIgnored var staleRosterSince: ContinuousClock.Instant?
  /// The roster applied last was unconfirmed (`servedFromCache`): the runtime was not connected, or rows are
  /// marked `disconnected`. Nothing is removed for such a roster.
  @ObservationIgnored var rosterFromCache = false
  /// Assistants an unconfirmed roster left out, with the row each had last. Home lists what the server lists,
  /// but only a connected roster that also leaves one out says it left; until then its chat stays open
  /// on this row and nothing of it is cleared.
  var unconfirmedDepartures: [String: Bot] = [:]
  var interruptionReviewed = false
  var authConfig: AuthConfig?
  var restoring = false
  var sessionExpired = false { didSet { updateActivity() } }
  /// When this device last asked to renew its sign-in, so a failing renewal retries hourly.
  @ObservationIgnored var renewalAttemptedAt: Date?
  /// The wall clock sign-in expiry is measured on. Tests substitute one they set by hand.
  @ObservationIgnored var date: () -> Date = { Date() }
  var conversationRequest: UUID?
  var homeRequest: UUID?
  /// The household's group chats, which home lists beside the assistants. Nil until the first read for this account.
  var groupCatalog: GroupCatalog?
  /// The provider accounts' limits and credits, read for the profile menu and the Usage sheet. Nil until the first read for this account.
  var accountUsage: UsageOverview?
  var providerUpdates: ProviderUpdates?
  var providerUpdateError: String?
  var startingProviderUpdates = false
  @ObservationIgnored var providerUpdateRead: UUID?
  /// Bumped by every reset, so a read that started before one never replaces the account it changed.
  @ObservationIgnored var accountUsageGeneration = 0
  /// When `accountUsage` was last read, for refreshing it once it is a minute old.
  @ObservationIgnored var accountUsageReadAt: Date?
  /// In-memory model catalog and inference caches, mirroring web `src/app/model-cache.ts` so the picker opens immediately.
  @ObservationIgnored var modelCatalogCache: [String: ModelCatalog] = [:]
  @ObservationIgnored var modelCatalogInflight: [String: Task<ModelCatalog, Error>] = [:]
  @ObservationIgnored var inferenceSettingsCache: [String: InferenceSettings] = [:]
  @ObservationIgnored var inferenceSettingsInflight: [String: Task<InferenceSettings, Error>] = [:]
  /// The account scope whose household stream has sent a `groups` notice: that server pushes catalog changes.
  var groupNoticeScope: String?
  @ObservationIgnored var groupLoadId = UUID()
  /// Single state machine for preference draft, in-flight save, queued edits, and failures.
  var preferencesSync: PreferencesSyncState = .clean
  /// Monotonic epoch bumped on discard/reset so in-flight preference saves cannot resurrect discarded edits.
  @ObservationIgnored var preferencesEditEpoch = 0
  var preferencesSaving: Bool { preferencesSync.isSaving }
  var preferencesSaveFailed: Bool { preferencesSync.hasFailed }
  var preferencesDraft: Preferences? { preferencesSync.draft }
  var preferencesFailureMessage: String? { preferencesSync.failureMessage }
  /// Set when the server answered a save without the choice the person made, as one from before it does.
  var preferencesNotice: String?
  /// Orders preference saves against bootstrap reads; see `PreferenceSaveOrder`.
  @ObservationIgnored var preferenceSaves = PreferenceSaveOrder()
  /// This device's notification switch and onboarding card for the signed-in account.
  var deviceNotifications = DeviceNotificationState()
  var openedFile: PreviewFile?
  /// The shared desktop's availability for the Settings row. Nil until the first read.
  var computerStatus: ComputerStatus?
  /// The computer screen the transcript asked for: Watch on the live row, or Take over on a handoff.
  var openComputer: ComputerOpening?
  /// The terminal screen the transcript asked for: Open terminal on an assistant's terminal request.
  var openTerminal: TerminalOpening?
  /// A confirm-it's-you sign-in is on screen, so a second one does not start.
  @ObservationIgnored var confirmingIdentity = false
  /// Builds the client for a server address. Tests substitute a client with a mock transport.
  @ObservationIgnored var makeClient: (URL) -> APIClient = { APIClient(baseURL: $0) }
  @ObservationIgnored var authSession: ASWebAuthenticationSession?
  @ObservationIgnored var pollTask: Task<Void, Never>?
  /// The poll loop's wait between passes, which `wakePoll()` ends early.
  @ObservationIgnored var pollSleep: Task<Void, Never>?
  /// Whether the household change stream is connected now. With it and the open chat's stream both
  /// live, the poll loop slows to its idle pace; see `pollIdle`.
  @ObservationIgnored var rosterStreamLive = false
  @ObservationIgnored var rosterStreamHeardAt: ContinuousClock.Instant?
  /// Latest live reply patch, retained across overlapping conversation reads. A read applied with
  /// a patch since dropped must apply again, even if the server's body is unchanged.
  /// Changing it forgets the tag of the chat it overlays, before and after: that chat's shown copy
  /// carries the patch. Other chats' tags stay, so returning to one still skips its decode.
  @ObservationIgnored var latestInflight: Inflight? {
    didSet { invalidateConversationTag(oldValue?.botId); invalidateConversationTag(latestInflight?.botId) }
  }
  /// Live reply growth applied to `latestInflight` but not yet shown; see `showLive`.
  @ObservationIgnored var liveFlush: Task<Void, Never>?
  /// How long streamed reply growth gathers before it renders: about two frames at 60 Hz.
  @ObservationIgnored var liveCoalescing: Duration = .milliseconds(33)
  /// Latest `?inflight=3` turn event for the open chat, until a conversation read as new as it
  /// arrives. Overlaid onto older overlapping reads so they cannot undo it.
  @ObservationIgnored var heldTurn: TurnEvent? {
    didSet { invalidateConversationTag(oldValue?.botId); invalidateConversationTag(heldTurn?.botId) }
  }
  /// A turn event from another server process than `conversationBoot`, waiting for a read asked
  /// after it to decide which process the view shows.
  @ObservationIgnored var pendingTurn: PendingTurn? {
    didSet { invalidateConversationTag(oldValue?.turn.botId); invalidateConversationTag(pendingTurn?.turn.botId) }
  }
  /// The server process (`boot` of `Conversation.version`) the open chat currently shows.
  @ObservationIgnored var conversationBoot: String?
  /// Monotonic counter of conversation reads asked (including coalesced refreshes), used to decide
  /// which read settles `pendingTurn` and when to drop an older read from another server process.
  @ObservationIgnored var conversationReadAsks = 0
  /// Household roster stream, independent of the selected conversation.
  @ObservationIgnored var rosterTask: Task<Void, Never>?
  /// Speculative challenger connections raced on warm-resume / network path change.
  @ObservationIgnored var rosterSpeculativeTask: Task<Void, Never>?
  @ObservationIgnored var conversationSpeculativeTask: Task<Void, Never>?
  /// Non-blocking sign-in renewal when expiry is outside the critical <60s window.
  @ObservationIgnored var backgroundRenewalTask: Task<Void, Never>?
  /// The open conversation's change stream and when it last spoke.
  @ObservationIgnored var eventTask: Task<Void, Never>?
  @ObservationIgnored var eventBotId: String?
  @ObservationIgnored var streamHeardAt: ContinuousClock.Instant?
  /// Rises when the conversation stream connects or says the queue changed, so the queue panel reads it.
  var queueNotices = 0
  /// Ping cadence announced by the server (`?ping=10` tightens silence detection to 25s).
  @ObservationIgnored var streamPingInterval: Duration = .seconds(25)
  @ObservationIgnored var lastRosterDigest: String?
  @ObservationIgnored var conversationRefreshedAt: ContinuousClock.Instant?
  @ObservationIgnored var conversationRefreshStartedAt: ContinuousClock.Instant?
  @ObservationIgnored var conversationRefreshBotId: String?
  /// Conversation reads started and not yet finished; tests wait for none before moving time.
  @ObservationIgnored var conversationReadsInFlight = 0
  @ObservationIgnored var conversationRefreshing = false
  /// True when Frame 0 was hydrated synchronously from `BootSnapshot` during `AppStore.init`.
  @ObservationIgnored var bootSnapshotHydrated = false
  /// Set only while `hydrateBootSnapshotSynchronously` runs: Frame 0 paints a saved roster, which
  /// widgets, Watch, Spotlight and Quick Actions already show, so nothing is published for it.
  @ObservationIgnored var hydratingBootSnapshot = false
  /// Set when the app went to the background since the last `resume()`, which then rotates the
  /// connection pool; a trip to `.inactive` alone keeps it.
  @ObservationIgnored var leftForBackground = false
  /// What each system surface was last given; see `publishWidgetSnapshot`.
  @ObservationIgnored var publishedSurfaces = PublishedSurfaces()
  /// The routine read `refreshSavedRoutines` is waiting on, shared by asks for the same sign-in.
  @ObservationIgnored var routineAlarmRefresh: (scope: String, api: APIClient, task: Task<Void, Never>)?
  @ObservationIgnored var bootstrapRefreshing = false
  @ObservationIgnored var bootstrapRefreshTask: Task<Void, Never>?
  @ObservationIgnored var bootstrapRefreshStartedAt: ContinuousClock.Instant?
  @ObservationIgnored var bootstrapNoticeRefreshing = false
  @ObservationIgnored var bootstrapNoticeRefreshAgain: UUID?
  @ObservationIgnored var groupsNoticeRefreshing = false
  @ObservationIgnored var groupsNoticeRefreshAgain: UUID?
  /// Consecutive bootstrap answers that were not well (runtime disconnected or stale roster).
  @ObservationIgnored var unwellBootstrapCount = 0
  /// Window within which an SSE initial connect skips a redundant immediate refetch because a
  /// launch/resume refresh is already in flight or just started.
  static let connectRefreshDedupeWindow: Duration = .seconds(2)
  /// Conversation reads overlap: polls, change notices, selection and pull to refresh each start
  /// one. A response older than one already applied is dropped, so it cannot undo newer state.
  @ObservationIgnored var conversationReads = 0
  @ObservationIgnored var appliedConversationRead = 0
  /// Full refreshes started, apart from the history pages that also count in `conversationReads`, so a
  /// cancelled refresh knows whether a newer refresh, which owns the retry, set out after it.
  @ObservationIgnored var conversationRefreshes = 0
  /// Replies already accounted for in the open conversation. As in the web's conversation hook,
  /// the first successful read after opening is the baseline, even when it matches the cache.
  @ObservationIgnored var replyWatch: ReplyWatch?
  @ObservationIgnored private var announcements = 0
  /// The latest settled reply for VoiceOver, numbered so a repeat of the same words is read again.
  private(set) var replyAnnouncement: ReplyAnnouncement?
  /// The session a stream notice or retry asked for one more refresh in, while one was running. The read
  /// after it is checked against that session, not the running one's.
  @ObservationIgnored var conversationRefreshAgain: UUID?
  /// While the stream is live, change notices drive updates and this slow poll covers a stream
  /// that fails unnoticed, matching the web's `LIVE_POLL_MS`.
  static let streamFallbackInterval: Duration = .seconds(120)
  static let streamSilence: Duration = .seconds(60)
  @ObservationIgnored var draftTask: Task<Void, Never>?
  /// Set while an edit waits for its save, so leaving can send it now instead of dropping it.
  @ObservationIgnored var scheduledDraftSave: UUID?
  @ObservationIgnored var draftBackgroundTask = UIBackgroundTaskIdentifier.invalid
  @ObservationIgnored var conversationCache: [String: Conversation] = [:]
  @ObservationIgnored var offlineLibraryRoot = OfflineLibrary.root
  var offlineSavedAt: Date?
  @ObservationIgnored var restoredRosterAt: Date?
  let offlineWriter = OfflineLibraryWriter()
  /// How long a changed offline snapshot waits before it is written; tests shorten it.
  var offlineWriteDelay: Duration {
    get { offlineWriter.delay }
    set { offlineWriter.delay = newValue }
  }
  @ObservationIgnored var conversationCapturedAt: [String: Date] = [:]
  /// Each assistant's recording file, which the composer asks for on every render: a SHA-256 and two
  /// path joins each time otherwise. Keyed by account, server and assistant, and checked against the
  /// sign-in it was made for, since the path names it.
  @ObservationIgnored var voiceRecordingURLs: [String: (token: String?, url: URL)] = [:]
  @ObservationIgnored var recentChats: [String] = []
  var cachedChats: Set<String> = [] { didSet { updateActivity() } }
  @ObservationIgnored var generation = UUID()
  @ObservationIgnored var selectionGeneration = UUID()
  @ObservationIgnored var fileTask: Task<Void, Never>?
  @ObservationIgnored var failures = 0
  /// Turns of history one request covers, the same page the web client uses.
  static let historyPageTurns = ConversationQuery.historyPageTurns
  /// How long bootstrap may go unrefreshed while the household stream is live and the runtime is
  /// connected, matching the web's `BOOTSTRAP_FALLBACK_MS`.
  static let bootstrapLiveInterval: Duration = .seconds(300)
  /// How long bootstrap may go unrefreshed when the household stream is down or after unwell
  /// retry backoff finishes. Actions that change it, a foreground return and pull to refresh all
  /// refresh it sooner.
  static let bootstrapInterval: Duration = .seconds(45)
  /// Backoff after consecutive unwell bootstrap answers (disconnected runtime or stale roster),
  /// matching the web's `BOOTSTRAP_RETRY_MS`.
  nonisolated static let bootstrapUnwellDelays: [Duration] = [
    .seconds(1), .seconds(2), .seconds(4), .seconds(8), .seconds(16),
  ]
  /// Tests substitute a clock they advance by hand.
  @ObservationIgnored var now: () -> ContinuousClock.Instant = { .now }
  /// The wait before reconnecting after repeated refused growth notices. A production timer;
  /// tests substitute one they control, so no test waits real seconds for the backoff.
  @ObservationIgnored var resyncPause: (Duration) async throws -> Void = { try await Task.sleep(for: $0) }
  @ObservationIgnored var bootstrapRefreshedAt: ContinuousClock.Instant?
  @ObservationIgnored var bootstrapReads = 0
  @ObservationIgnored var appliedBootstrapRead = 0
  /// Oldest loaded message per assistant. Polls ask for everything from there on, so the window
  /// grows with new turns instead of sliding past the turn being read, as on the web.
  @ObservationIgnored var historyStarts: [String: String] = [:]
  /// Bumped when earlier history is added, so a poll that asked for the narrower window earlier
  /// cannot replace it when its response arrives late.
  @ObservationIgnored var windowGeneration = 0
  /// Files from before the loaded window, fetched when the file list is opened. They are good
  /// while the message they were fetched before is still loaded, as on the web.
  var earlierFileCache: [String: EarlierFilePage] = [:] { didSet { cachedArtifacts = nil; refreshReplyFiles() } }
  struct EarlierFilePage {
    var sessionId: String?
    var before: String?
    var messages: [EarlierFiles.Entry]
  }
  var loadingEarlierFiles = false
  /// The bot and session whose earlier files failed to load, shown as a notice in the file list
  /// instead of an error banner. Opening the list again retries, as on the web.
  var earlierFilesFailure: String?
  var loadingEarlier = false
  /// The open assistant. One an unconfirmed roster left out keeps its last row, so its chat stays on screen.
  var bot: Bot? { selectedBotId.flatMap(knownBot) }
  /// An assistant this person may still have: one the roster lists, or one only an unconfirmed roster left out,
  /// on its last row. Nothing of the second is erased, cancelled or revoked until a connected roster
  /// leaves it out too.
  func knownBot(_ id: String) -> Bot? { bootstrap?.bots.first { $0.id == id } ?? unconfirmedDepartures[id] }
  /// The roster, then the assistants an unconfirmed roster left out.
  var knownBots: [Bot] {
    let listed = bootstrap?.bots ?? []
    let ids = Set(listed.map(\.id))
    return listed + unconfirmedDepartures.values.filter { !ids.contains($0.id) }.sorted { $0.id < $1.id }
  }
  /// Whether the open chat can act now: what gates Send, Stop and every write in it. A lost network or
  /// a failed read of the chat refuses them from the first moment, though the chat shows the loss only
  /// once an outage does. The household's own controls read `householdReachable`.
  var connected: Bool {
    householdReachable && !cachedChats.contains(selectedBotId ?? "") && !chatReadFailed
  }
  /// The open chat's latest read failed.
  var chatReadFailed: Bool { readFailedFor != nil && readFailedFor == selectedBotId }
  /// The open assistant's activity as the chat acts on it: what the runtime reports, or disconnected once
  /// the loss is on screen. During a loss's grace period it is still what the runtime last said, and the
  /// gates read `connected`. Stored, so a streamed reply patch that leaves it unchanged renders
  /// nothing that reads it, such as the composer.
  var activity: ActivityState = .disconnected
  /// The open assistant's activity as home lists it, which only the household's own loss changes.
  var listedActivity: ActivityState = .idle
  /// Set while several inputs of the connection's state change as one, so the outages never see the
  /// state between them; see `refreshBootstrap`.
  @ObservationIgnored var activityHeld = false
  /// Every input of the connection's state changed or may have: recompute the outages, then what
  /// the chat shows of its assistant.
  func updateActivity() {
    guard !activityHeld else { return }
    updateOutages()
    let known = conversation?.activity.state ?? bot?.activity ?? .idle
    // A sign-in that ended, no household yet, or a chat still showing its saved copy are no outage
    // to wait out: the chat is disconnected at once, as before.
    let untimed = sessionExpired || bootstrap == nil || cachedChats.contains(selectedBotId ?? "")
    let next: ActivityState = !connected && (untimed || connectionShown) ? .disconnected : known
    if next != activity { activity = next }
    if known != listedActivity { listedActivity = known }
  }
  var active: Bool { activity.active }
  /// The chat's activity row, which says what the assistant is doing. A lost connection is the notice's
  /// news, so the row stays hidden while one is on screen, including the second its notice lingers
  /// after the connection is back. The composer reads `activity`, which follows a recovery at once.
  var activityRowShown: Bool { !connectionShown && ![.idle, .done, .disconnected].contains(activity) }
  /// Chats read on this device since the roster last said otherwise; see `UnreadChats`.
  private(set) var readHere = UnreadChats()
  /// Whether home shows this assistant's chat as unread. The chat on screen never is.
  func unread(_ bot: Bot) -> Bool { readHere.unread(bot, open: followedBotId) }
  /// The chat on screen, and one just left, count as read here until their latest message changes.
  func noteRead(_ ids: [String?]) {
    var next = readHere
    next.keep(knownBots, user: bootstrap?.user.id)
    for case let id? in ids { if let bot = bootstrap?.bots.first(where: { $0.id == id }) { next.read(bot) } }
    if next != readHere { readHere = next }
  }
  private var selectedBot: Bot? {
    selectedBotId.flatMap { id in bootstrap?.bots.first { $0.id == id } }
  }
  var canSend: Bool {
    let activeAllowed = supports(.steering, for: selectedBot) || supports(.queueManagement, for: selectedBot)
    return draftReady && draft.awaitingRemote != true && draft.otherDraft == nil && connected && !sending && !uploads.blocksSend(to: selectedBotId) && pending == nil
      && draft.text.utf16.count <= Self.maxMessageLength
      && (!draft.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        || !draft.attachments.isEmpty)
      && (active ? activeAllowed : supports(.chat, for: selectedBot))
      && !sendAwaitsReview
  }
  /// An interrupted task holds the next message until its last actions are marked as reviewed.
  var sendAwaitsReview: Bool { activity == .interrupted && !interruptionReviewed }
  /// The server's limit, counted in UTF-16 code units as JavaScript counts string length.
  nonisolated static let maxMessageLength = 50_000
  func supports(_ key: CapabilityKey) -> Bool { bootstrap?[capability: key]?.supported == true }
  func supports(_ key: CapabilityKey, for bot: Bot?) -> Bool {
    bootstrap?.supports(key, for: bot) == true
  }
  func reason(_ key: CapabilityKey) -> String {
    bootstrap?[capability: key]?.reason
      ?? "This capability is unavailable on this WildBots server."
  }
  /// What the app keeps in UserDefaults per scope, optionally per assistant. `DeviceDefaults` holds
  /// the keys that outlive a scope.
  enum StorageKind: String {
    case draft, draftAdditions, sharedTextReceipts, sharedFileReceipts, pending, recovered, selected, notifications, notificationPrompt, goalResume, formReply, secondaryDraft, readingPlace
  }
  func key(_ kind: StorageKind, _ bot: String? = nil) -> String? {
    scope.map { "native.\($0).\(kind.rawValue)\(bot.map { ".\($0)" } ?? "")" }
  }
  func read<T: Decodable>(_ key: String?) -> T? {
    guard let key, let data = UserDefaults.standard.data(forKey: key) else { return nil }
    return try? JSONDecoder().decode(T.self, from: data)
  }
  func save<T: Encodable>(_ value: T?, _ key: String?) {
    guard let key else { return }
    if let value, let data = try? JSONEncoder().encode(value) {
      UserDefaults.standard.set(data, forKey: key)
    } else {
      UserDefaults.standard.removeObject(forKey: key)
    }
  }

  // MARK: State owned by the concern extensions
  // Internal rather than private only because an extension in another file reads and writes it.
  // Views change store state through its methods, never by assigning these.

  @ObservationIgnored var prefetchTask: Task<Void, Never>?
  @ObservationIgnored var prefetchRun: UUID?
  @ObservationIgnored var prefetchAgain = false
  /// When each chat was last read, by opening, polling or reading ahead.
  @ObservationIgnored var chatReadAt: [String: ContinuousClock.Instant] = [:]
  @ObservationIgnored var suspended = false
  @ObservationIgnored var cachedArtifacts: [Artifact]?
  /// Saves in flight per cached draft. A copy is not marked saved while an older save may land.
  /// A conversation read can echo a save's content before its acknowledgment.
  @ObservationIgnored var draftSavesInFlight: [String: [Draft]] = [:]
  /// Consecutive failed saves per cached draft, for the retry backoff: 1 s, 2 s, 4 s, up to 30 s.
  @ObservationIgnored var draftSaveFailures: [String: Int] = [:]
  /// When a failed draft may retry. Until then only a new edit saves it, not a poll.
  @ObservationIgnored var draftRetryAt: [String: ContinuousClock.Instant] = [:]
  /// Scheduled backoff retry tasks per cached draft, cancelled on suspend, offline, or account reset.
  @ObservationIgnored var draftRetryTasks: [String: Task<Void, Never>] = [:]
  /// The last edit sequence per cached draft, for the life of the store. A copy adopted from the
  /// server forgets its own, so a new edit never reuses one an older save in flight carries.
  @ObservationIgnored var draftSeqs: [String: Int] = [:]
  @ObservationIgnored var draftPersistTask: Task<Void, Never>?
  @ObservationIgnored var submissionChecks: [String: (count: Int, next: ContinuousClock.Instant)] = [:]
  var retryAttempt: RetryAttempt? { didSet { updateRetryChecks() } }
  @ObservationIgnored var retryChecks: Task<Void, Never>?
  @ObservationIgnored var retryCheckKey: String?
  /// Receipt checks for an unconfirmed retry: at once, then after 2 seconds, doubling to every 30.
  /// Tests shorten them.
  @ObservationIgnored var retryCheckDelays: (first: Duration, slowest: Duration) = (.seconds(2), .seconds(30))
  /// Set by `openConversation(botId:atMessage:)`; the conversation clears it once shown.
  var focusedMessage: MessageFocus?
  /// Asks the open conversation to scroll to its first pending question, secure request or approval,
  /// as the composer's status dock does.
  var attentionScrollRequest: UUID?
  @ObservationIgnored var openRequests = 0
  /// Counts selections, so an open-at bound to one notices any other.
  @ObservationIgnored var selections = 0
  @ObservationIgnored var requestedWindow: (botId: String, start: String, previous: String?, selection: Int, account: String?)?
  /// Conversation views on screen per assistant, counted because the next can appear before the
  /// last one disappears.
  var conversationScreens: [String: Int] = [:]
  /// The assistant `select` is opening; its own read makes the view's arrival need none.
  @ObservationIgnored var openingBotId: String?
  /// The chat on screen while the app is active. Reporting it keeps this person's other devices
  /// quiet about it and marks it read there, as the web does.
  @ObservationIgnored var viewingBotId: String?
  @ObservationIgnored var presenceBeat: Task<Void, Never>?
  /// Saves another member's token as they sign in. Tests watch the moment.
  @ObservationIgnored var saveToken: (String, String) throws -> Void = { try SecureToken.save($0, host: $1) }
  /// How long reading settles before its position is saved. Tests substitute a wait they control.
  @ObservationIgnored var readPause: (Duration) async throws -> Void = { try await Task.sleep(for: $0) }
  /// The account scope the chat on screen was opened under; presence goes out only while it is current.
  @ObservationIgnored var presenceScope: String?
  @ObservationIgnored var presenceReports: Task<Void, Never>?
  /// Sheets over the chat, such as settings or files. A covered chat is not being read, as on the web.
  var chatCovers = 0
  @ObservationIgnored var computerEpoch = 0
  /// The native desktop screen's exit cleanup still on its way. Sign-out waits for it, up to
  /// `desktopCleanupWait`, before revoking the session the cleanup's release needs.
  @ObservationIgnored var desktopCleanup: Task<Void, Never>?
  @ObservationIgnored var desktopCleanupWait: Duration = .seconds(5)
  /// How long another member's sign-in waits for the last member's session to end on the server.
  @ObservationIgnored var revokeWait: Duration = .seconds(5)
  /// Set while sign-out waits for that cleanup.
  @ObservationIgnored var awaitingDesktopCleanup = false
  @ObservationIgnored var computerWrites = 0

  // MARK: Derived presentation state

  /// After onlyLiveReplyGrew, the live row stays in its turn. Echoes can follow that turn and
  /// synthetic tool receipts can follow the row. Keep any tool details merged into the row.
  private func updateLiveReply() -> Bool {
    guard let reply = conversation?.messages.last else { return false }
    for turn in turns.indices.reversed() {
      guard let row = turns[turn].messages.lastIndex(where: { $0.role == "assistant" && $0.id == reply.id }) else { continue }
      var grown = turns[turn].messages[row]
      grown.text = reply.text
      grown.reasoning = reply.reasoning
      turns[turn].messages[row] = grown
      return true
    }
    return false
  }

  /// Follows each assistant's submissions and keeps each echo until the runtime's copy replaces it.
  /// Every input it reads calls it when it changes.
  /// `liveReplyOnly` says only the streamed reply's words grew, which moves no file chip or revision.
  func updateEcho(conversationChanged: Bool = false, liveReplyOnly: Bool = false) {
    let now = Date()
    // Only a conversation on screen is kept current, so only it can retire an echo or anchor one.
    let current = followedBotId == nil ? nil : conversation
    let sender = bootstrap.map { Sender(id: $0.user.id, name: $0.user.name) }
    // Each echo reads its own chat's send, so leaving a chat before the runtime answers keeps its echo and its record.
    let (next, sends) = SentEcho.advance(echoes, ownSends, chat: { [submissions] id in
      let submission = submissions[id]
      return SentEcho.ChatSend(pending: submission?.pending, receipt: submission?.receipt, sending: submission?.isSending == true)
    }, open: selectedBotId, conversation: current, sender: sender, now: now)
    if sends != ownSends { ownSends = sends }
    let rows = SentEcho.ownRows(sends, in: conversation)
    if rows != ownRows { ownRows = rows }
    let changed = next != echoes
    if changed { echoes = next }
    if changed || conversationChanged {
      transcript = SentEcho.transcript(conversation, echoes)
      let isEmpty = transcript?.messages.isEmpty ?? true
      if isEmpty != transcriptIsEmpty { transcriptIsEmpty = isEmpty }
      let count = transcript?.messages.count ?? 0
      if count != transcriptMessageCount { transcriptMessageCount = count }
      if changed || !liveReplyOnly || !updateLiveReply() {
        turns = transcript?.presentationTurns ?? []
        refreshReplyFiles()
        let revisions = DraftDiff.revisions(transcript?.messages ?? [])
        if revisions != draftRevisions { draftRevisions = revisions }
      }
    }
    // An accepted message that never shows is checked again once its patience runs out. Only the
    // open conversation can retire one, so another assistant's echo waits for its return.
    let deadline = next.filter { $0.status == .accepted && !$0.ran && $0.request.botId == current?.botId }
      .compactMap { $0.acceptedAt?.addingTimeInterval(SentEcho.patience + 0.1) }.min()
    guard deadline != echoDeadline else { return }
    echoTimer?.cancel()
    echoDeadline = deadline
    echoTimer = deadline.map { deadline in
      Task { [weak self] in
        try? await Task.sleep(for: .seconds(max(0, deadline.timeIntervalSince(now))))
        guard !Task.isCancelled else { return }
        self?.echoDeadline = nil
        self?.updateEcho()
      }
    }
  }
  func hearReplies(in value: Conversation, botId id: String) {
    let (next, reply) = ReplyWatch.next(replyWatch ?? ReplyWatch(), value, baseline: replyWatch == nil)
    replyWatch = next
    guard let reply else { return }
    announcements += 1
    replyAnnouncement = ReplyAnnouncement(id: announcements, botId: id, text: ReplyWatch.snippet(reply.text))
    if viewingBotId == id { buzz(.replied) }
  }

  // MARK: Writes and errors

  /// What a write needs to go out. A write in the open chat needs that chat (`connected`); an assistant's
  /// settings and anything else not aimed at the open chat need only the household (`householdReachable`),
  /// so one chat's failed read never refuses them.
  enum WriteGate { case openChat, household }
  /// A save of several steps, all through the client it started with. A sign-in between two steps retires that
  /// client, so the rest of the save stops instead of going out under the next account.
  @MainActor struct HouseholdSave {
    fileprivate let store: AppStore
    let api: APIClient
    /// A step that also needs the household, checked as it goes out.
    func perform<V: Encodable>(_ path: String, _ value: V, method: String) async throws {
      try await store.perform(path, value, method: method, gate: .household, via: api)
    }
  }
  func householdSave(_ steps: (HouseholdSave) async throws -> Void) async throws {
    guard let api else { return }
    try await steps(HouseholdSave(store: self, api: api))
  }
  /// Every write in the open chat and in an assistant's settings. It checks its gate again as it posts, so
  /// one confirmed after the connection it needs went down, as from an alert left open, is refused instead
  /// of sent.
  /// Work of several steps passes the `client` it started with, so a sign-in between them stops the rest.
  func perform<V: Encodable>(_ path: String, _ value: V, method: String = "POST", gate: WriteGate, via client: APIClient? = nil) async throws {
    guard let api = client ?? self.api else { throw APIError(message: "Connect to an app server first.", status: 0) }
    guard gate == .household ? householdReachable : connected else { throw connectionRefused() }
    let currentGeneration = generation
    do {
      let _: EmptyResponse = try await api.write(path, value, method: method)
      guard currentGeneration == generation else { throw CancellationError() }
    } catch {
      guard currentGeneration == generation else { throw CancellationError() }
      throw error
    }
  }
  /// A failed poll. One the person dismissed, or the same failure again, leaves the banner as it is.
  func reportPoll(_ failure: Error, _ read: PollRead) {
    if failure is CancellationError { return }
    let expired = (failure as? APIError)?.isSessionExpired ?? false
    if !expired, dismissedPolls.contains(read) || connectionError == read && error == failure.localizedDescription { return }
    report(failure)
    if error != nil, !sessionExpired { connectionError = read }
  }
  func pollSucceeded(_ read: PollRead) {
    dismissedPolls.remove(read)
    if connectionError == read { error = nil }
  }
  /// The error banner's close button. A poll error stays closed until its read works again.
  func dismissError() {
    if let connectionError { dismissedPolls.insert(connectionError) }
    error = nil
  }
  /// Routes a `401 session_expired` failure from any view or helper request through `report(_:)`
  /// when it belongs to the active client and token, immediately invalidating credentials and
  /// cross-process surfaces so concurrent in-flight responses cannot reindex private titles.
  func handleSessionExpiryIfCurrent(_ error: Error, client: APIClient, token: String?) {
    guard (error as? APIError)?.isSessionExpired == true,
      api === client,
      api?.token == token
    else { return }
    report(error)
  }

  func report(_ error: Error) {
    if error is CancellationError { return }
    if let apiError = error as? APIError, apiError.isSessionExpired {
      expireSession(message: error.localizedDescription, serverEnded: true)
    } else {
      self.error = error.localizedDescription
    }
  }
  /// The one path for an ended sign-in, whether the server said so (`401 session_expired`) or the
  /// stored expiry is about to pass. Invalidates credentials and clears every cross-process and
  /// system surface (widget snapshot + timeline reload, routines, Watch, Quick Actions,
  /// Spotlight, avatars, prefetch, alarms, biometric unlock, Live Activity) identically.
  /// `serverEnded` is true when the server already refused the token. When only the stored expiry
  /// is near, the session still works there, so the in-memory token stays long enough for the next
  /// sign-in or sign-out to end it on the server; its stored copy is removed either way.
  func expireSession(message: String, serverEnded: Bool = false) {
    self.error = message
    clearOfflineLibrary()
    clearNotificationPrefetch()
    if let api { try? SecureToken.save(nil, host: api.baseURL.absoluteString) }
    if serverEnded { api?.token = nil }
    stopPolling()
    sessionExpired = true
    publishWidgetSnapshot()
    CriticalAlarmManager.shared.cancelAll()
    BiometricGate.shared.lock()
    Task { await LiveActivityController.shared.endAll() }
    BackgroundRefresh.clearDelivered()
  }
}
/// Resumes a continuation exactly once, for whichever of several racing waits finishes first.
@MainActor final class ResumeOnce {
  private var continuation: CheckedContinuation<Void, Never>?
  init(_ continuation: CheckedContinuation<Void, Never>) { self.continuation = continuation }
  func resume() {
    continuation?.resume()
    continuation = nil
  }
}
struct PreviewFile: Identifiable {
  let id = UUID()
  var url: URL
  /// Optional matchedTransitionSource identifier for native iOS 18+ zoom transitions.
  var sourceId: String? = nil
}
/// A reply for VoiceOver to read, worded as the web's status region.
struct ReplyAnnouncement: Equatable {
  var id: Int
  var botId: String
  var text: String
}
extension AppStore {
  /// The account changed: its messages on their way, their records and the reply last announced for it go,
  /// so none of them shows or is read out in the next account's chats.
  func forgetSentEchoes() {
    echoTimer?.cancel()
    echoTimer = nil
    echoDeadline = nil
    echoes = []
    ownSends = []
    ownRows = []
    replyAnnouncement = nil
    updateEcho(conversationChanged: true)
  }
}
