import AuthenticationServices
import SwiftUI
import WidgetKit

// Connecting to a server, signing in and out, and keeping the sign-in renewed.
extension AppStore {

  /// Synchronously hydrates Frame 0 from the tiny, bounded `BootSnapshot` during `AppStore.init`
  /// when a valid, unexpired saved host + session token + matching account scope exist.
  /// Leaves `bootstrap == nil` whenever credentials are missing, expired, or belong to another
  /// server/account so stale or cross-account data can never flash on screen.
  func hydrateBootSnapshotSynchronously() {
    guard bootstrap == nil, !host.isEmpty,
      let baseURL = try? ConnectionAddress.parse(host)
    else { return }
    guard let expiry = UserDefaults.standard.string(forKey: DeviceDefaults.expiry(baseURL)),
      let expires = ServerDate.parse(expiry), expires > date()
    else { return }
    let savedScope = UserDefaults.standard.string(forKey: DeviceDefaults.signedInScope)
    if let savedScope, !savedScope.isEmpty, !Self.scope(savedScope, matchesServer: baseURL) {
      return
    }
    let client = api ?? makeClient(baseURL)
    guard let token = client.token, !token.isEmpty else { return }
    let bootURL = BootSnapshot.url(origin: baseURL.absoluteString, token: token, root: offlineLibraryRoot)
    guard let snapshot = BootSnapshot.read(bootURL, now: date()) else { return }
    let snapshotScope = Self.scope(server: baseURL, userId: snapshot.bootstrap.user.id)
    if let savedScope, !savedScope.isEmpty, savedScope != snapshotScope {
      return
    }
    if api == nil { api = client }
    activityHeld = true
    // The saved roster is what widgets, Watch and Spotlight already show; the live one publishes.
    hydratingBootSnapshot = true
    defer { hydratingBootSnapshot = false }
    bootstrap = snapshot.bootstrap
    unconfirmedDepartures = snapshot.departed ?? [:]
    // Sends still unsettled come back before any draft is ready, so nothing joins a sent copy.
    loadPendings(knownBots)
    if let id = snapshot.selected, knownBot(id) != nil {
      selectedBotId = id
      if let chat = snapshot.conversation, chat.botId == id {
        conversationCache[id] = chat
        conversationCapturedAt[id] = snapshot.conversationCapturedAt ?? snapshot.savedAt
        cachedChats = [id]
        recentChats = [id]
        conversation = chat
        prewarmConversation(chat)
      }
      let cachedDraft: Draft? = read(key(.draft, id))
      draft = cachedDraft ?? Draft(awaitingRemote: true)
      draftReady = true
    }
    restoredRosterAt = snapshot.savedAt
    offlineSavedAt = snapshot.selected.flatMap { conversationCapturedAt[$0] } ?? snapshot.savedAt
    appUnavailable = true
    bootSnapshotHydrated = true
    activityHeld = false
    updateActivity()
    // Chats the notification extension saved meanwhile are read off the main actor by `restore()`.
  }

  /// Applies a full `OfflineLibrary` snapshot when Frame 0 had no `BootSnapshot`.
  private func applyOfflineLibrary(_ snapshot: OfflineLibrary) {
    activityHeld = true
    bootstrap = snapshot.bootstrap
    unconfirmedDepartures = snapshot.departed ?? [:]
    // Sends still unsettled come back before any draft is ready, so nothing joins a sent copy.
    loadPendings(knownBots)
    conversationCache = snapshot.conversations
    for chat in snapshot.conversations.values { prewarmConversation(chat) }
    conversationCapturedAt = snapshot.capturedAt
    cachedChats = Set(snapshot.conversations.keys)
    recentChats = snapshot.orderedRecentKeys
    restoredRosterAt = snapshot.savedAt
    offlineSavedAt = snapshot.selected.flatMap { snapshot.capturedAt[$0] } ?? snapshot.savedAt
    appUnavailable = true
    if let id = snapshot.selected, knownBot(id) != nil {
      selectedBotId = id
      conversation = conversationCache[id]
      let cachedDraft: Draft? = read(key(.draft, id))
      draft = cachedDraft ?? Draft(awaitingRemote: true)
      draftReady = true
    }
    activityHeld = false
    updateActivity()
  }

  /// Backfills additional cached conversations from `OfflineLibrary` after Frame 0 already booted
  /// from `BootSnapshot`, never clobbering any conversation that live refresh or prefetch updated.
  private func mergeOfflineLibraryBackfill(_ snapshot: OfflineLibrary, api expectedAPI: APIClient, generation expectedGeneration: UUID) {
    guard self.api === expectedAPI, generation == expectedGeneration, !sessionExpired else { return }
    var added: [String] = []
    for botId in snapshot.orderedRecentKeys where knownBot(botId) != nil {
      guard let cachedChat = snapshot.conversations[botId] else { continue }
      let cachedAt = snapshot.capturedAt[botId] ?? snapshot.savedAt
      if conversationCache[botId] == nil {
        conversationCache[botId] = cachedChat
        conversationCapturedAt[botId] = cachedAt
        cachedChats.insert(botId)
        if !recentChats.contains(botId) { added.append(botId) }
        prewarmConversation(cachedChat)
      } else if botId == selectedBotId,
        cachedChats.contains(botId),
        offlineSavedAt != nil,
        cachedChat.messages.count > (conversationCache[botId]?.messages.count ?? 0),
        (conversationCapturedAt[botId] ?? .distantPast) <= cachedAt
      {
        // Upgrade the Frame-0 20-message slice to the fuller offline cache only if live refresh
        // has not already replaced it.
        conversationCache[botId] = cachedChat
        conversationCapturedAt[botId] = cachedAt
        conversation = cachedChat
        prewarmConversation(cachedChat)
      }
    }
    if !added.isEmpty { recentChats.insert(contentsOf: added, at: 0) }
    while recentChats.count > OfflineLibrary.maximumChats {
      let discardIndex = recentChats.firstIndex { $0 != selectedBotId } ?? 0
      forgetEvictedChat(recentChats.remove(at: discardIndex))
    }
  }

  /// Reopens the saved server. A stored sign-in goes straight to bootstrap, because
  /// `/auth/config` only matters for signing in and an outage there must not strand the person.
  /// Live bootstrap, active conversation refresh, SSE stream startup, and `OfflineLibrary` decoding
  /// run concurrently rather than serializing behind one another.
  func restore() async {
    guard !restoring else { return }
    if host.isEmpty { host = serverAddress.read() }
    // Read as signed out here, a locked launch would ask for the server address and lose the session.
    awaitingUnlock = api == nil && signInAccess.unreadable(host: host)
    if awaitingUnlock { return }
    if host.isEmpty {
      spotlight?.sync(nil)
      return
    }
    restoring = true
    defer { restoring = false }
    serverAddress.keepCopy(host)
    do {
      if api == nil { api = makeClient(try ConnectionAddress.parse(host)) }
      error = nil
      if let started = api, started.token != nil {
        let launchGeneration = generation
        var pendingOpen: Task<Void, Never>?
        var offlineLoad: Task<OfflineLibrary?, Never>?
        if let url = offlineURL,
          let expiry = UserDefaults.standard.string(forKey: DeviceDefaults.expiry(started.baseURL)),
          let expires = ServerDate.parse(expiry), expires > date()
        {
          Task.detached(priority: .utility) { OfflineCopies.pruneExpired(library: url) }
          offlineLoad = Task { await OfflineLibrary.load(url) }
        }
        // Start live bootstrap immediately in parallel with OfflineLibrary decoding and SSE startup.
        let bootstrapTask = Task { await self.refreshBootstrap() }
        if bootSnapshotHydrated, bootstrap != nil {
          // Read and decoded off the main actor; a notification tap opens on what it brings.
          await absorbPrefetchedConversationsInBackground()
          pendingOpen = onBootstrapReady?()
          if pendingOpen == nil, selectedBotId != nil, !deviceOffline, !suspended, !sessionExpired {
            requestConversationRefresh()
          }
          if !suspended, !sessionExpired { startPolling() }
          if let offlineLoad {
            Task { [weak self] in
              guard let snapshot = await offlineLoad.value, let self else { return }
              self.mergeOfflineLibraryBackfill(snapshot, api: started, generation: launchGeneration)
            }
          }
        } else {
          if !suspended, !sessionExpired { startPolling() }
          if let offlineLoad, let snapshot = await offlineLoad.value,
            bootstrap == nil, self.api === started, generation == launchGeneration
          {
            applyOfflineLibrary(snapshot)
            await absorbPrefetchedConversationsInBackground()
            pendingOpen = onBootstrapReady?()
            if pendingOpen == nil, selectedBotId != nil, !deviceOffline, !suspended, !sessionExpired {
              requestConversationRefresh()
            }
            if !suspended, !sessionExpired, pollTask != nil { watchConversation() }
          }
        }
        await bootstrapTask.value
        await pendingOpen?.value
        // A sign-in meanwhile polls for itself, and a poll already running goes on for an account the
        // bootstrap changed to. One with no poll yet starts here.
        if let api, api.token != nil, !suspended, !sessionExpired, pollTask == nil { startPolling() }
      } else {
        // Signed-out launch: retry any pending Spotlight clear (e.g., if `deleteAll` failed on sign-out).
        spotlight?.sync(nil)
        try await ensureAuthConfig()
      }
    } catch { report(error) }
  }
  /// Retries a launch that could not reach the server. Called when the app returns to the foreground.
  ///
  /// Only a return from the background, or a connection that is already failing, rotates the
  /// connection pool and checks routes again: a glance at Control Center or a notification banner
  /// (`.inactive` only) keeps warm keep-alives, whose rebuild costs a TLS handshake per host.
  func resume() async {
    let wasSuspended = suspended
    let wasBackgrounded = leftForBackground
    suspended = false
    leftForBackground = false
    unwellBootstrapCount = 0
    if awaitingUnlock { return await restore() }
    // Chats the notification extension saved while away, read and decoded off the main actor.
    await absorbPrefetchedConversationsInBackground()
    if !sessionExpired {
      if wasBackgrounded, let url = offlineURL {
        Task.detached(priority: .utility) { OfflineCopies.pruneExpired(library: url) }
      }
      let failing = failures > 0 || appUnavailable || chatReadWaits || deviceOffline
      // Rotate URLSession pools so warm-resume never stalls on half-open/blackholed keep-alives.
      if wasBackgrounded || failing { api?.evictConnections() }
      // The network may have changed while the app was away.
      api?.checkRoutes(force: wasBackgrounded || failing)
    }
    // A chat whose read failed waits for no retry: returning reads it at once. The poll leaves it alone.
    if chatReadWaits, !deviceOffline, !sessionExpired { requestConversationRefresh() }
    if bootstrap != nil {
      if !sessionExpired {
        // Refresh the open conversation alongside bootstrap rather than waiting behind it.
        if followedBotId != nil, !chatReadWaits, !deviceOffline { requestConversationRefresh() }
        if !deviceOffline { flushDirtyDrafts() }
        if wasSuspended || pollTask == nil {
          startPolling()
        } else {
          // Streams stayed open across a quick resume: race fresh challengers without flashing UI.
          speculativeReconnectStreams()
        }
      }
    } else if api != nil, !sessionExpired {
      await restore()
    }
  }
  /// Sign-in needs the server's native-auth version. Fetch it when needed instead of at launch.
  @discardableResult func ensureAuthConfig() async throws -> AuthConfig {
    if let authConfig { return authConfig }
    guard let requested = api else {
      throw APIError(message: "Connect to an app server first.", status: 0)
    }
    let config: AuthConfig = try await requested.publicGet("/auth/config")
    guard api === requested else { throw CancellationError() }
    guard config.nativeAuthVersion == 1 else {
      throw APIError(
        message: "Update this app server to a version with native iOS sign-in support.",
        status: 409)
    }
    authConfig = config
    return config
  }
  func connect() async {
    guard !loading else { return }
    loading = true
    defer { loading = false }
    var candidate: APIClient?
    do {
      let url = try ConnectionAddress.parse(host)
      let client = makeClient(url)
      candidate = client
      let config: AuthConfig = try await client.publicGet("/auth/config")
      guard config.nativeAuthVersion == 1 else {
        throw APIError(
          message:
            "Update this app server to a version with native iOS sign-in support, then retry.",
          status: 409)
      }
      let previous = api
      api = client
      candidate = nil
      previous?.retire()
      authConfig = config
      host = url.absoluteString
      serverAddress.save(host)
      error = nil
      if client.token != nil {
        await refreshBootstrap()
        startPolling()
      }
    } catch {
      candidate?.retire()
      report(error)
    }
  }
  func signIn() async {
    guard let api, !signingIn else { return }
    signingIn = true
    error = nil
    defer {
      signingIn = false
      authSession = nil
    }
    let authGeneration = generation
    do {
      try await ensureAuthConfig()
      let (code, pkce) = try await authorize(api: api)
      let result: TokenExchange = try await api.publicWrite(
        "/auth/native/exchange", ["code": code, "state": pkce.state, "codeVerifier": pkce.verifier])
      guard generation == authGeneration, self.api === api else { return }
      // Each sign-in gets its own client, and the last one is retired: work started under it can no
      // longer send, and its late answers cannot touch this session. Another member also takes over
      // an account the last one leaves, so nothing of theirs, such as a failed settings save or an
      // unsaved draft, stays to be sent. The same member keeps their draft and failed save.
      let nextScope = AppStore.scope(server: api.baseURL, userId: result.user.id)
      let priorScope = UserDefaults.standard.string(forKey: DeviceDefaults.signedInScope)
      let switchedUser = (bootstrap?.user.id != nil && bootstrap?.user.id != result.user.id)
        || (priorScope != nil && priorScope != nextScope)
      if switchedUser {
        // While the last member's token still works, as in the minute before it expires, it ends their
        // session here, which also releases this device's push registration for them.
        if bootstrap?.user.id != nil {
          await revokeSession(api)
          guard generation == authGeneration, self.api === api else { return }
        }
        // Before the new token is saved, clear every cross-process and account-scoped surface so
        // Shortcuts, widgets, Watch, and extensions can never pair the new member's token with the
        // prior member's saved scope or snapshots.
        clearNotificationPrefetch()
        if WidgetSnapshotStore.write(nil, to: widgetSnapshotURL) { WidgetCenter.shared.reloadAllTimelines() }
        RoutineSnapshotStore.write(nil)
        WatchBridge.shared.sync(nil)
        QuickActions.sync(nil)
        BiometricGate.shared.lock()
        CriticalAlarmManager.shared.cancelAll()
        UserDefaults.standard.set(nextScope, forKey: DeviceDefaults.signedInScope)
        try saveToken(result.token, api.baseURL.absoluteString)
        if let priorScope { AttachmentUploads.clear(scope: priorScope) }
        leaveAccount(nextToken: result.token)
      } else {
        UserDefaults.standard.set(nextScope, forKey: DeviceDefaults.signedInScope)
        try SecureToken.save(result.token, host: api.baseURL.absoluteString)
        replaceClient(token: result.token)
      }
      sessionExpired = false
      renewalAttemptedAt = nil
      UserDefaults.standard.set(
        result.expiresAt, forKey: DeviceDefaults.expiry(api.baseURL))
      await refreshBootstrap()
      startPolling()
      // Signing out removed the list Shortcuts reads. Queued, so it runs once this sign-in has finished.
      Task { await self.refreshSavedRoutines() }
    } catch {
      guard generation == authGeneration else { return }
      if (error as? ASWebAuthenticationSessionError)?.code != .canceledLogin { report(error) }
    }
  }
  /// Runs the system sign-in browser and returns the one-time code with the PKCE request that
  /// owns it. `purpose` only changes the page's wording (`confirm` asks the same household
  /// account to prove it is them again); the code is redeemed by the caller.
  func authorize(api: APIClient, purpose: String? = nil) async throws -> (code: String, pkce: PKCE) {
    let pkce = try PKCE()
    #if DEBUG
      // UI tests cannot drive the system sign-in browser; the fixture server accepts any code.
      if api.baseURL.host?.hasSuffix(".native-fixture.invalid") == true { return ("fixture-code", pkce) }
    #endif
    var url = URLComponents(url: try api.url("/native/sign-in"), resolvingAgainstBaseURL: false)!
    url.queryItems = [
      URLQueryItem(name: "state", value: pkce.state),
      URLQueryItem(name: "code_challenge", value: pkce.challenge),
      URLQueryItem(name: "code_challenge_method", value: "S256"),
    ] + (purpose.map { [URLQueryItem(name: "purpose", value: $0)] } ?? [])
    let callback = try await browserReturn(from: url.url!)
    return (try pkce.code(from: callback), pkce)
  }
  /// Opens `url` in the system sign-in browser and returns the app address it came back to.
  func browserReturn(from url: URL) async throws -> URL {
    try await withCheckedThrowingContinuation { continuation in
      // Sendable: the session may answer off the main actor, and only resumes the continuation.
      let session = ASWebAuthenticationSession(url: url, callbackURLScheme: "agentinterface")
      { @Sendable url, error in
        if let url {
          continuation.resume(returning: url)
        } else {
          continuation.resume(
            throwing: error ?? APIError(message: "Sign-in was cancelled.", status: 0))
        }
      }
      session.presentationContextProvider = self
      // On purpose: household iPads are shared, and a persistent browser session would hand the
      // next member this member's Google sign-in. Renewal keeps active members signed in instead.
      session.prefersEphemeralWebBrowserSession = true
      authSession = session
      if !session.start() {
        continuation.resume(
          throwing: APIError(message: "Could not open the system sign-in browser.", status: 0))
      }
    }
  }
  /// Extends this device's sign-in in place while it is in use, so an active member never meets the
  /// weekly sign-in again. The poll loop asks, which covers launch, the foreground and every pass;
  /// `SignInRenewal` keeps it to once an hour. A failure stays quiet and retries later, and a 401
  /// means the session is gone, so it signs out as an expired session does.
  func renewSignInIfDue() async {
    guard let api, let token = api.token, !sessionExpired else { return }
    let key = DeviceDefaults.expiry(api.baseURL)
    let expiry = UserDefaults.standard.string(forKey: key).flatMap { ServerDate.parse($0) }
    guard SignInRenewal.due(expiresAt: expiry, lastAttempt: renewalAttemptedAt, now: date()) else { return }
    renewalAttemptedAt = date()
    let currentGeneration = generation
    do {
      let renewed: TokenRenewal = try await api.write("/auth/native/renew", [String: String]())
      guard generation == currentGeneration, self.api === api, api.token == token,
        ServerDate.parse(renewed.expiresAt) != nil
      else { return }
      UserDefaults.standard.set(renewed.expiresAt, forKey: key)
    } catch {
      guard generation == currentGeneration, self.api === api, api.token == token,
        var failure = error as? APIError, failure.status == 401
      else { return }
      failure.code = APIError.sessionExpiredCode
      report(failure)
    }
  }
  func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
    UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.flatMap(\.windows)
      .first { $0.isKeyWindow } ?? ASPresentationAnchor()
  }

  struct LocalSignOutWork: Equatable {
    var primary = false
    var secondaryBotIds: [String] = []
    var any: Bool { primary || !secondaryBotIds.isEmpty }
  }

  /// Read account-scoped records once when the sign-out sheet opens, including chats off screen.
  func localSignOutWork() -> LocalSignOutWork {
    guard let draftPrefix = key(.draft, ""), let formPrefix = key(.formReply, ""),
      let secondaryPrefix = key(.secondaryDraft, "") else { return LocalSignOutWork() }
    var work = LocalSignOutWork()
    var secondaryBots = Set<String>()
    for name in UserDefaults.standard.dictionaryRepresentation().keys {
      if name.hasPrefix(draftPrefix), let saved: Draft = read(name), saved.dirty == true || saved.otherDraft != nil {
        work.primary = true
      }
      if name.hasPrefix(formPrefix), let form: SavedFormReply = read(name), form.elsewhere != true,
        form.state == "editing" || form.state == "checking" {
        work.primary = true
      }
      if name.hasPrefix(secondaryPrefix), let saved: SecondaryChatDraftState = read(name),
        !saved.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || saved.pending != nil {
        let botId = String(name.dropFirst(secondaryPrefix.count))
        if !botId.isEmpty { secondaryBots.insert(botId) }
      }
    }
    work.secondaryBotIds = secondaryBots.sorted()
    return work
  }

  func hasLocalSignOutWork() -> Bool { localSignOutWork().any }

  /// Revokes this device's server session, then clears it locally. If the server cannot be
  /// reached the token is kept and this returns false, unless `localOnly` accepts that the
  /// server-side session stays valid until it expires.
  @discardableResult func signOut(localOnly: Bool = false) async -> Bool {
    persistDraft()
    // A sign-out ends the session it started on. If another sign-in replaced it meanwhile, this one
    // has nothing left to end and must not clear the new one.
    let started = api
    await awaitDesktopCleanup()
    guard api === started else { return false }
    var replaced = false
    if let api, api.token != nil {
      var revoked = true
      do { let _: EmptyResponse = try await api.write("/auth/logout", [String: String]()) } catch {
        if error is CancellationError || self.api !== api { return false }
        // A session the server already rejected has nothing left to revoke.
        if !((error as? APIError)?.isSessionExpired ?? false) { revoked = false }
        if !revoked && !localOnly {
          let failure = error as? APIError
          if failure == nil || failure?.code == "CONNECTION_UNAVAILABLE" || failure?.status == 502 || failure?.status == 504 {
            do {
              let _: Bootstrap = try await api.get("/bootstrap?roster=lean")
            } catch {
              guard self.api === api, !(error is CancellationError) else { return false }
              if (error as? APIError)?.isSessionExpired == true { revoked = true }
              else {
                self.error = "Couldn’t confirm sign-out. Reconnect and try again."
                return false
              }
            }
          }
          guard self.api === api else { return false }
          if !revoked {
            self.error = "You’re still signed in. Try again."
            return false
          }
        }
      }
      guard self.api === api else { return false }
      let leavingScope = scope
      if let owner = leavingScope ?? UserDefaults.standard.string(forKey: DeviceDefaults.signedInScope) {
        AttachmentUploads.clear(scope: owner)
      }
      clearOfflineLibrary()
      clearNotificationPrefetch()
      SecondaryChatModel.clearAll(forScope: leavingScope)
      try? SecureToken.save(nil, host: api.baseURL.absoluteString)
      HouseholdListsModel.clearSelection(for: scope)
      UserDefaults.standard.removeObject(forKey: DeviceDefaults.signedInScope)
      replaceClient(token: nil)
      replaced = true
      if revoked { self.error = nil } else {
        self.error =
          "Signed out on this device only. The server could not be reached, so this device's session stays valid there until it expires, and notifications may still be delivered. Sign in on that server again to revoke it."
      }
    }
    // Work the signed-out session started holds its client; retired, it can send nothing more.
    if !replaced { replaceClient(token: nil) }
    stopPolling()
    resetAccountContent()
    return true
  }
  /// Leaves the signed-in account for another member's: drops its offline copy and the conversations the
  /// notification extension fetched for it, keeps its drafts in both windows on this device under that account's name, hands the server a new client signed in with `nextToken`,
  /// then clears what the account owns.
  func leaveAccount(nextToken: String?) {
    clearOfflineLibrary()
    clearNotificationPrefetch()
    persistDraft()
    replaceClient(token: nextToken)
    resetAccountContent()
  }
  /// The one way a sign-in changes on a client: the store gets a new client for `token`, and the old one
  /// is retired with every request still waiting on it. The change streams it held close, and the poll
  /// loop opens them again on the new client.
  func replaceClient(token: String?) {
    guard let previous = api else { return }
    stopStream()
    api = previous.successor(token: token)
    previous.retire()
  }
  /// Ends `client`'s server session, if it still has a token, waiting at most `revokeWait`. Unreachable
  /// or already expired, it leaves the server to end the session when it expires.
  func revokeSession(_ client: APIClient) async {
    guard client.token != nil else { return }
    let wait = revokeWait
    await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
      let once = ResumeOnce(continuation)
      let deadline = Task { @MainActor in
        // Timer: another member's sign-in never waits longer than this for the last member's session to end.
        try? await Task.sleep(for: wait)
        once.resume()
      }
      Task { @MainActor in
        let _: EmptyResponse? = try? await client.write("/auth/logout", [String: String]())
        deadline.cancel()
        once.resume()
      }
    }
  }
  /// Every account boundary clears the same account-owned content and async request identities.
  func resetAccountContent() {
    // The outages start over once everything else is gone. A step between, with the account still loaded,
    // would show its loss again and then call the end of the account a recovery.
    activityHeld = true
    cachedChats.removeAll()
    unconfirmedDepartures = [:]
    leftBotId = nil
    deletedBotId = nil
    openedFile = nil
    searchRequest = nil
    savedRequest = nil
    savedItemRequest = nil
    automationsRequest = nil
    outputsRequest = nil
    listsRequest = nil
    todayRequest = nil
    homeRequest = nil
    modelAccountsRequested = false
    openGroupRoomId = nil
    retryAttempt = nil
    focusedMessage = nil
    conversationRefreshedAt = nil
    conversationRefreshStartedAt = nil
    conversationRefreshBotId = nil
    bootSnapshotHydrated = false
    hydratingBootSnapshot = false
    leftForBackground = false
    appliedConversationTags.removeAll()
    voiceRecordingURLs = [:]
    liveFlush?.cancel()
    liveFlush = nil
    routineAlarmRefresh = nil
    bootstrapRefreshing = false
    // Do not cancel `bootstrapRefreshTask` here: `refreshBootstrap()` calls `leaveAccount()` ->
    // `resetAccountContent()` mid-task when bootstrap answers as another member, and still needs
    // to finish opening that member's default chat. Dropping the reference stops due polls from
    // coalescing onto the old account's read while `generation` fences any late writes.
    bootstrapRefreshTask = nil
    bootstrapRefreshStartedAt = nil
    bootstrapNoticeRefreshAgain = nil
    groupsNoticeRefreshAgain = nil
    unwellBootstrapCount = 0
    rosterStreamHeardAt = nil
    backgroundRenewalTask?.cancel()
    backgroundRenewalTask = nil
    lastRosterDigest = nil
    streamPingInterval = .seconds(25)
    earlierFilesFailure = nil
    endPresence()
    preferenceSaves = PreferenceSaveOrder()
    interruptionReviewed = false
    NotificationController.shared.clearPendingNavigation()
    draftTask?.cancel()
    scheduledDraftSave = nil
    cancelDraftRetries(clearBackoff: true)
    fileTask?.cancel()
    generation = UUID()
    selectionGeneration = UUID()
    bootstrap = nil
    resetTurnState()
    conversation = nil
    conversationCache.removeAll()
    conversationCapturedAt.removeAll()
    toolCallDetails = ToolCallDetailCache()
    clearModelCache()
    AuthenticatedImage.clearCaches()
    resetPrefetch()
    recentChats.removeAll()
    historyStarts.removeAll()
    earlierFileCache.removeAll()
    bootstrapRefreshedAt = nil
    selectedBotId = nil
    stayHome = false
    notice = nil
    draft = Draft()
    draftReady = false
    submissions = [:]
    earlyAdditions = []
    submissionChecks = [:]
    uploads.reset()
    uploads.notice = []
    appUnavailable = false
    sessionExpired = false
    dismissedPolls = []
    renewalAttemptedAt = nil
    computerStatus = nil; openComputer = nil; openTerminal = nil
    resetPreferenceSaves()
    listenRequest = nil
    routineResult = nil
    BiometricGate.shared.lock()
    CriticalAlarmManager.shared.cancelAll()
    RoutineSnapshotStore.write(nil)
    WatchBridge.shared.sync(nil)
    QuickActions.sync(nil)
    replyWatch = nil
    failures = 0
    forgetSentEchoes()
    resetOutages()
    // Every surface was cleared above or by `bootstrap = nil`; the next account publishes in full.
    publishedSurfaces = PublishedSurfaces()
    updateConversationSummary()
    activityHeld = false
    updateActivity()
  }
  /// Returns false when the server could not be reached to revoke the session. The caller
  /// then asks before repeating with `localOnly`, which still lets the person leave.
  @discardableResult func changeConnection(localOnly: Bool = false) async -> Bool {
    guard await signOut(localOnly: localOnly) else { return false }
    let previous = api
    api = nil
    previous?.retire()
    authConfig = nil
    return true
  }
}
