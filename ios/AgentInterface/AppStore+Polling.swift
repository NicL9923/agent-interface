import SwiftUI

/// Shared SSE liveness, backoff, and silence-watchdog policy matching `src/client-api.ts`.
/// Used by `AppStore.watchRoster`, `AppStore.watchConversation`, and `GroupWatch`.
enum SSESupport {
  static let defaultPingInterval: Duration = .seconds(10)
  static let legacyPingInterval: Duration = .seconds(25)
  static let legacySilenceTimeout: Duration = .seconds(60)
  static let retryBaseSeconds: TimeInterval = 2.0
  static let maxRetrySeconds: TimeInterval = 300.0

  /// Two pings plus five seconds of delivery grace when `?ping=10` is active; 60 seconds for legacy 25s pings.
  static func silenceTimeout(pingInterval: Duration) -> Duration {
    pingInterval <= .seconds(10) ? (pingInterval * 2 + .seconds(5)) : legacySilenceTimeout
  }

  /// Equal-jitter exponential backoff in `[ceiling/2, ceiling]`, doubling from 2s up to 5 minutes.
  static func retryDelay(
    failures: Int,
    random: () -> Double = { Double.random(in: 0..<1) }
  ) -> Duration {
    let exponent = min(max(1, failures) - 1, 30)
    let ceiling = min(retryBaseSeconds * pow(2.0, Double(exponent)), maxRetrySeconds)
    let sample = max(0.0, min(1.0, random()))
    let ms = ((ceiling / 2.0) + (ceiling / 2.0) * sample) * 1000.0
    return .milliseconds(Int64(ms.rounded()))
  }

  /// Reset failures only after a frame or ping arrives at least half a ping interval after open,
  /// so a server that sends headers (and optional greeting) and then stalls keeps backing off.
  static func shouldResetFailures(
    openedAt: ContinuousClock.Instant,
    now: ContinuousClock.Instant,
    pingInterval: Duration
  ) -> Bool {
    now - openedAt >= pingInterval / 2
  }

  @MainActor static func sleep(failures: Int) async throws {
    let delay = retryDelay(failures: failures, random: SSESilenceWatchdog.randomSource)
    if let override = SSESilenceWatchdog.retrySleepOverride {
      try await override(delay)
    } else {
      try await Task.sleep(for: delay)
    }
  }
}

/// Parses SSE `event:` / `data:` lines shared by household, main-chat, and secondary-window streams.
struct SSEFrameParser {
  private(set) var event = ""

  enum Frame: Equatable {
    case ping(seconds: Int?)
    case data(event: String, payload: String, rawLine: String)
  }

  mutating func feed(_ line: String) -> Frame? {
    if line.hasPrefix("event:") {
      event = String(line.dropFirst(6)).trimmingCharacters(in: .whitespaces)
      return nil
    }
    guard line.hasPrefix("data:") else { return nil }
    let currentEvent = event
    event = ""
    let payload = String(line.dropFirst(5)).trimmingCharacters(in: .whitespaces)
    if currentEvent == "ping" || line == "data: ping" {
      let seconds = Int(payload).flatMap { (1...60).contains($0) ? $0 : nil }
      return .ping(seconds: seconds)
    }
    return .data(event: currentEvent, payload: payload, rawLine: line)
  }
}

/// Cancels a hung SSE stream task when no bytes/frames arrive within the silence timeout.
/// Updates `lastHeardAt` cheaply on every line without rescheduling the timer on busy streams.
@MainActor final class SSESilenceWatchdog {
  /// Optional test hooks for deterministic watchdog and backoff tests.
  static var silenceTimeoutOverride: Duration?
  static var retrySleepOverride: (@MainActor (Duration) async throws -> Void)?
  static var randomSource: () -> Double = { Double.random(in: 0..<1) }

  private let clock: () -> ContinuousClock.Instant
  private let onTimeout: @MainActor () -> Void
  private var lastHeardAt: ContinuousClock.Instant
  private var timeout: Duration
  private var timerTask: Task<Void, Never>?
  private var stopped = false
  private(set) var didTimeout = false

  init(
    timeout: Duration,
    clock: @escaping () -> ContinuousClock.Instant = { ContinuousClock.now },
    onTimeout: @escaping @MainActor () -> Void
  ) {
    self.timeout = Self.silenceTimeoutOverride ?? timeout
    self.clock = clock
    self.lastHeardAt = clock()
    self.onTimeout = onTimeout
    schedule()
  }

  func heard() {
    guard !stopped else { return }
    lastHeardAt = clock()
  }

  func updateTimeout(_ next: Duration) {
    guard !stopped else { return }
    let effective = Self.silenceTimeoutOverride ?? next
    guard effective != timeout else { return }
    timeout = effective
    schedule()
  }

  func stop() {
    stopped = true
    timerTask?.cancel()
    timerTask = nil
  }

  private func schedule() {
    timerTask?.cancel()
    timerTask = Task { @MainActor [weak self] in
      while !Task.isCancelled {
        guard let self, !self.stopped else { return }
        let remaining = self.timeout - (self.clock() - self.lastHeardAt)
        if remaining <= .zero {
          self.didTimeout = true
          self.stopped = true
          self.timerTask = nil
          self.onTimeout()
          return
        }
        do {
          try await Task.sleep(for: remaining)
        } catch {
          return
        }
      }
    }
  }
}

// The poll loop, the household and conversation change streams, and the bootstrap they refresh.
extension AppStore {
  func startPolling() {
    guard !suspended else { return }
    stopPolling()
    pollTask = Task { [weak self] in
      while !Task.isCancelled {
        guard let self, await self.pollOnce() else { break }
        await self.pollPause(self.nextPollDelay)
      }
      // Ended by itself, as an expiring sign-in ends it. One that was stopped or replaced is not the handle's.
      if !Task.isCancelled { self?.pollTask = nil }
    }
  }
  /// The pace of a pass with work in hand: a send to confirm, a stream not yet connected, a file waiting.
  nonisolated static let pollActiveDelay: Duration = .milliseconds(1_500)
  /// The longest a healthy, idle foreground waits between passes. Both streams carry every change
  /// meanwhile, and a stream that ends, a chat that opens, a send or a network change wakes the loop
  /// at once, so the wait only saves wakeups the radio and CPU would otherwise spend on nothing.
  nonisolated static let pollIdleCeiling: Duration = .seconds(12)
  /// The wait before the next pass. After failed bootstraps it is the same waits as a failed
  /// conversation read, so a loss that is already over clears inside the grace period; the first
  /// retry is a second after the failure. Otherwise it is short while there is work in hand, and
  /// while idle it lasts until the next refresh falls due, at most `pollIdleCeiling`.
  nonisolated static func pollDelay(failures: Int) -> Duration {
    pollDelay(failures: failures, idle: false, nextDue: nil)
  }
  nonisolated static func pollDelay(failures: Int, idle: Bool, nextDue: Duration? = nil) -> Duration {
    guard failures == 0 else { return ReadRetry.delay(after: failures) }
    guard idle else { return pollActiveDelay }
    return min(pollIdleCeiling, max(pollActiveDelay, nextDue ?? pollIdleCeiling))
  }
  /// Whether sign-in expiry needs the next pass soon for renewal or expiration.
  private var signInNeedsPassSoon: Bool {
    guard let api,
      let expiry = UserDefaults.standard.string(forKey: DeviceDefaults.expiry(api.baseURL)),
      let expiresAt = ServerDate.parse(expiry)
    else { return false }
    if expiresAt.timeIntervalSinceNow < 60 + Double(Self.pollIdleCeiling.components.seconds) { return true }
    return SignInRenewal.due(expiresAt: expiresAt, lastAttempt: renewalAttemptedAt, now: date())
  }
  /// Interval before the next automatic bootstrap read, shared by `bootstrapDue` and `nextPollDue`.
  var currentBootstrapInterval: Duration {
    if unwellBootstrapCount > 0 {
      let index = unwellBootstrapCount - 1
      return index < Self.bootstrapUnwellDelays.count
        ? Self.bootstrapUnwellDelays[index]
        : Self.bootstrapInterval
    }
    if rosterStreamLive, bootstrap?.connection.connected == true, !rosterFromCache {
      return Self.bootstrapLiveInterval
    }
    return Self.bootstrapInterval
  }
  /// Interval before the next automatic fallback read of the open chat while its stream is live.
  func currentConversationInterval(for botId: String) -> Duration? {
    streamingChanges(of: botId) ? Self.streamFallbackInterval : nil
  }
  /// The wait the loop takes after the pass that just ended, from the state that pass left.
  var nextPollDelay: Duration {
    if failures > 0 { return Self.pollDelay(failures: failures, idle: false, nextDue: nil) }
    // A connected runtime can still answer for the open chat, which nothing else follows without its stream.
    let chatNeedsReads = bootstrap?.connection.connected == true && followedBotId.map { !streamingChanges(of: $0) } == true
    if unwellBootstrapCount > 0, !chatNeedsReads, !appUnavailable, !deviceOffline, !sessionExpired,
      backgroundRenewalTask == nil, pendings.isEmpty, !uploads.uploading,
      !uploads.items.contains(where: { $0.status == .queued }),
      !signInNeedsPassSoon,
      let last = bootstrapRefreshedAt
    {
      let interval = currentBootstrapInterval
      let remaining = interval - (now() - last)
      return remaining > .zero ? remaining : min(Self.pollActiveDelay, interval)
    }
    return Self.pollDelay(failures: failures, idle: pollIdle, nextDue: nextPollDue)
  }
  /// Whether nothing needs the loop soon: the household stream and, when a chat is on screen, its
  /// stream are both connected and recently heard, the roster is connected, nothing waits to be
  /// confirmed or uploaded, and the sign-in is not about to need renewing.
  var pollIdle: Bool {
    guard failures == 0, !appUnavailable, !deviceOffline, !sessionExpired, rosterStreamLive,
      bootstrap?.connection.connected == true, !rosterFromCache, unwellBootstrapCount == 0,
      bootstrapRefreshedAt != nil, backgroundRenewalTask == nil,
      pendings.isEmpty, !uploads.uploading,
      !uploads.items.contains(where: { $0.status == .queued })
    else { return false }
    if let followed = followedBotId {
      guard eventTask != nil, eventBotId == followed, !chatReadWaits, !chatReadFailed,
        conversationRefreshedAt != nil, let heard = streamHeardAt, now() - heard < effectiveStreamSilence
      else { return false }
    }
    if signInNeedsPassSoon { return false }
    return true
  }
  /// How long until the soonest refresh a pass would make falls due: the bootstrap, the open chat's
  /// fallback read, or the point its stream would count as silent.
  var nextPollDue: Duration? {
    let current = now()
    var due: [Duration] = []
    if let last = bootstrapRefreshedAt { due.append(currentBootstrapInterval - (current - last)) }
    if let followed = followedBotId {
      if let interval = currentConversationInterval(for: followed), let refreshed = conversationRefreshedAt {
        due.append(interval - (current - refreshed))
      }
      if let heard = streamHeardAt { due.append(effectiveStreamSilence - (current - heard)) }
    }
    return due.min()
  }
  /// Sleeps between passes. `wakePoll()` ends an extended idle wait early; stopping polling ends any wait.
  func pollPause(_ delay: Duration) async {
    guard delay > Self.pollActiveDelay else {
      try? await Task.sleep(for: delay)
      return
    }
    let sleeper = Task<Void, Never> { _ = try? await Task.sleep(for: delay) }
    pollSleep = sleeper
    await withTaskCancellationHandler {
      await sleeper.value
    } onCancel: {
      sleeper.cancel()
    }
    if pollSleep == sleeper { pollSleep = nil }
  }
  /// Starts the next pass now when the loop is waiting: something changed that a pass acts on.
  func wakePoll() {
    pollSleep?.cancel()
  }
  /// One pass of the poll loop. Returns false once the sign-in is expiring, which ends polling.
  func pollOnce() async -> Bool {
    let currentGeneration = generation
    guard !suspended, !Task.isCancelled, api?.token != nil else { return false }
    if let api,
      let expiry = UserDefaults.standard.string(forKey: DeviceDefaults.expiry(api.baseURL)),
      let expiresAt = ServerDate.parse(expiry)
    {
      if expiresAt.timeIntervalSinceNow < 60 {
        // Critical expiry window (< 60s): await renewal before deciding whether to expire.
        await renewSignInIfDue()
        guard !suspended, !Task.isCancelled, api.token != nil else { return false }
        guard generation == currentGeneration else { return true }
        let updated = UserDefaults.standard.string(forKey: DeviceDefaults.expiry(api.baseURL))
          .flatMap { ServerDate.parse($0) }
        if let updated, updated.timeIntervalSinceNow < 60 {
          expireSession(
            message:
              "Your sign-in is expiring. Sign in again to keep using this server. Your drafts are saved.")
          return false
        }
      } else if SignInRenewal.due(expiresAt: expiresAt, lastAttempt: renewalAttemptedAt, now: date()),
        backgroundRenewalTask == nil
      {
        // Normal renewal window (>= 60s left): run off the critical path so SSE streams and
        // bootstrap start immediately without blocking behind `/api/auth/native/renew`.
        backgroundRenewalTask = Task { [weak self] in
          defer { self?.backgroundRenewalTask = nil }
          await self?.renewSignInIfDue()
        }
      }
    }
    guard !suspended, !Task.isCancelled, api?.token != nil else { return false }
    guard generation == currentGeneration else { return true }
    // Finds a LAN or tailnet route to this server, at most every couple of minutes.
    api?.checkRoutes()
    watchRoster()
    watchConversation()
    await refreshBootstrap(ifDue: true)
    guard !suspended, !Task.isCancelled, api?.token != nil else { return false }
    guard generation == currentGeneration else { return true }
    // The bootstrap may have waited long enough for the app to leave or the network to drop.
    // Skip when a launch/resume conversation refresh is already in flight.
    if followedBotId != nil, conversationDue, !chatReadWaits, !conversationRefreshing {
      await refreshConversation(automatic: currentGeneration)
    }
    await reconcilePending()
    // Files added while the connection was down start once it returns, as on the web.
    if connected, !uploads.uploading, uploads.items.contains(where: { $0.status == .queued }) {
      Task { await self.uploads.drain() }
    }
    return true
  }
  /// Ends polling and the change stream together, so neither outlives the other.
  func stopPolling() {
    pollTask?.cancel()
    pollTask = nil
    pollSleep?.cancel()
    pollSleep = nil
    backgroundRenewalTask?.cancel()
    backgroundRenewalTask = nil
    stopStream()
  }
  func stopStream() {
    rosterSpeculativeTask?.cancel()
    rosterSpeculativeTask = nil
    conversationSpeculativeTask?.cancel()
    conversationSpeculativeTask = nil
    rosterTask?.cancel()
    rosterTask = nil
    rosterStreamLive = false
    rosterStreamHeardAt = nil
    resetTurnState()
    eventTask?.cancel()
    eventTask = nil
    eventBotId = nil
    streamHeardAt = nil
    streamPingInterval = .seconds(25)
  }
  /// Clears per-open-chat turn and live-reply stream state. Growth still gathering is shown first,
  /// so the chat being left keeps every word it received in its cached copy.
  func resetTurnState() {
    flushLive()
    latestInflight = nil
    heldTurn = nil
    pendingTurn = nil
    conversationBoot = nil
  }
  /// When the server announces `?ping=10`, silence detection tightens to 25 seconds (matching web);
  /// servers using the legacy 25-second ping keep the 60-second threshold.
  var effectiveStreamSilence: Duration {
    SSESupport.silenceTimeout(pingInterval: streamPingInterval)
  }
  /// Whether the followed chat's change stream is open and speaking, so what it announces need not be polled for.
  func streamingChanges(of botId: String) -> Bool {
    guard let heard = streamHeardAt, eventBotId == botId else { return false }
    return now() - heard < effectiveStreamSilence
  }
  /// Without a live stream the conversation is polled every pass, as before streams existed.
  private var conversationDue: Bool {
    guard let followed = followedBotId,
      let interval = currentConversationInterval(for: followed),
      let refreshed = conversationRefreshedAt
    else { return true }
    return now() - refreshed >= interval
  }
  /// Called when `NWPathMonitor` reports a network interface change while the app is active.
  func handleNetworkPathChanged() {
    guard !suspended, !sessionExpired, api?.token != nil, bootstrap != nil else { return }
    unwellBootstrapCount = 0
    guard pollTask != nil else { return }
    speculativeReconnectStreams()
    wakePoll()
  }
  /// Races fresh SSE challenger connections on the evicted `URLSession` pool against currently open
  /// streams. Existing streams keep running and `streamHeardAt` stays intact while challengers
  /// connect so healthy handoffs never flash disconnected UI.
  func speculativeReconnectStreams() {
    guard !suspended, !sessionExpired, let api, api.token != nil, pollTask != nil else { return }
    let currentGeneration = generation
    if rosterTask != nil, rosterSpeculativeTask == nil {
      rosterSpeculativeTask = Task { [weak self] in
        defer { self?.rosterSpeculativeTask = nil }
        guard let challenger = try? await api.events("/api/events?ping=10&state=1") else { return }
        guard let self, !Task.isCancelled, self.generation == currentGeneration, self.api === api,
          !self.suspended, !self.sessionExpired, self.pollTask != nil
        else {
          challenger.task.cancel()
          return
        }
        self.rosterTask?.cancel()
        self.rosterTask = nil
        self.watchRoster(initialStream: challenger, isSpeculativeHandoff: true)
      }
    }
    if eventTask != nil, let id = followedBotId, eventBotId == id, conversationSpeculativeTask == nil {
      let selectedGeneration = selectionGeneration
      conversationSpeculativeTask = Task { [weak self] in
        defer { self?.conversationSpeculativeTask = nil }
        guard let challenger = try? await api.events("/api/bots/\(APIClient.component(id))/events?inflight=3&ping=10&state=1&queue=1&livePreviews=1") else { return }
        guard let self, !Task.isCancelled, self.generation == currentGeneration,
          self.selectionGeneration == selectedGeneration, self.api === api,
          self.followedBotId == id, !self.suspended, !self.sessionExpired, self.pollTask != nil
        else {
          challenger.task.cancel()
          return
        }
        self.watchConversation(initialStream: challenger, isSpeculativeHandoff: true)
      }
    }
  }
  /// Refreshes the household roster when its visible assistants change, and the group catalog when
  /// the rooms this person can see change. Other notices, such as ones from a newer server, are ignored.
  private func watchRoster(
    initialStream: URLSession.AsyncBytes? = nil,
    isSpeculativeHandoff: Bool = false
  ) {
    guard rosterTask == nil || initialStream != nil, let api else {
      initialStream?.task.cancel()
      return
    }
    rosterTask?.cancel()
    rosterTask = Task { [weak self] in
      var pendingStream = initialStream
      var hadConnected = isSpeculativeHandoff
      var failures = 0
      while !Task.isCancelled {
        do {
          let stream: URLSession.AsyncBytes
          if let ready = pendingStream {
            stream = ready
            pendingStream = nil
          } else {
            stream = try await api.events("/api/events?ping=10&state=1")
          }
          guard let self, !Task.isCancelled, self.api === api else {
            stream.task.cancel()
            return
          }
          let isReconnect = hadConnected
          hadConnected = true
          let openedAt = self.now()
          var rosterPingInterval = SSESupport.legacyPingInterval
          var rosterHeardAt = openedAt
          var recovered = false
          let watchdog = SSESilenceWatchdog(
            timeout: SSESupport.silenceTimeout(pingInterval: rosterPingInterval)
          ) { [weak self] in
            stream.task.cancel()
            guard let self, self.api === api else { return }
            self.rosterStreamLive = false
            self.wakePoll()
          }
          defer { watchdog.stop() }
          // Notices sent before the subscription are lost, so reconnecting counts as one. On an
          // initial connect right alongside an already-in-flight or just-completed launch/resume
          // bootstrap, skip the redundant duplicate fetch.
          // A server that sends `groups` sends one on every connect, so each connect proves it again.
          self.groupNoticeScope = nil
          let recentBootstrap = self.bootstrapRefreshing
            || (self.bootstrap != nil && !self.appUnavailable && self.failures == 0
              && self.bootstrapRefreshStartedAt.map { self.now() - $0 < Self.connectRefreshDedupeWindow } == true)
          if isReconnect || !recentBootstrap {
            self.requestBootstrapRefresh()
          }
          var parser = SSEFrameParser()
          for try await line in stream.lines {
            guard !Task.isCancelled, self.api === api else {
              stream.task.cancel()
              return
            }
            let heardAt = self.now()
            rosterHeardAt = heardAt
            self.rosterStreamHeardAt = heardAt
            watchdog.heard()
            guard let frame = parser.feed(line) else { continue }
            switch frame {
            case .ping(let seconds):
              if let seconds {
                rosterPingInterval = .seconds(seconds)
                watchdog.updateTimeout(SSESupport.silenceTimeout(pingInterval: rosterPingInterval))
              }
            case .data(let event, let payload, let rawLine):
              if event == "state" {
                if let data = payload.data(using: .utf8),
                  let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
                  let digest = object["rosterDigest"] as? String
                {
                  self.lastRosterDigest = digest
                }
              } else if rawLine == "data: roster" {
                self.requestBootstrapRefresh()
              } else if rawLine == "data: groups" {
                self.groupNoticeScope = self.scope
                self.requestGroupsRefresh()
              }
            }
            self.rosterStreamLive = true
            if !recovered, SSESupport.shouldResetFailures(
              openedAt: openedAt,
              now: rosterHeardAt,
              pingInterval: rosterPingInterval
            ) {
              recovered = true
              failures = 0
            }
          }
        } catch {}
        guard let self, !Task.isCancelled, !self.sessionExpired, self.api === api else { return }
        // The household stream ended: an idle poll loop carries the roster until it is back.
        self.rosterStreamLive = false
        self.wakePoll()
        failures += 1
        try? await SSESupport.sleep(failures: failures)
      }
    }
  }
  /// Follows the change stream of the conversation on screen, reconnecting with a growing delay.
  /// The stream sends each running turn whole with its saved messages and version (`?inflight=3`),
  /// then only what the live reply grew by (`inflight-delta`), so replies keep streaming across
  /// tool calls without waiting for a refetch.
  func watchConversation(
    initialStream: URLSession.AsyncBytes? = nil,
    isSpeculativeHandoff: Bool = false
  ) {
    let followed = followedBotId
    if initialStream == nil {
      guard eventBotId != followed || eventTask == nil else { return }
      conversationSpeculativeTask?.cancel()
      conversationSpeculativeTask = nil
      eventTask?.cancel()
      streamHeardAt = nil
      streamPingInterval = .seconds(25)
      eventBotId = followed
      flushLive()
      latestInflight = nil
      if followed == nil || conversation?.botId != followed {
        heldTurn = nil
        pendingTurn = nil
        conversationBoot = nil
      }
    } else {
      // Speculative handoff for the currently open chat: keep `streamHeardAt` and turn state so
      // swapping in the challenger never flashes disconnected UI.
      eventTask?.cancel()
      eventBotId = followed
      streamHeardAt = now()
    }
    guard let id = followed, let api else {
      initialStream?.task.cancel()
      eventTask = nil
      return
    }
    eventTask = Task { [weak self] in
      var pendingStream = initialStream
      var hadConnected = isSpeculativeHandoff
      var failures = 0
      // Growth notices refused since one last applied. The first reconnects at once; repeats wait
      // longer each time, so a reply this app cannot read never reconnects on every tick.
      var refused = 0
      while !Task.isCancelled {
        var resync = false
        do {
          let stream: URLSession.AsyncBytes
          if let ready = pendingStream {
            stream = ready
            pendingStream = nil
          } else {
            stream = try await api.events("/api/bots/\(APIClient.component(id))/events?inflight=3&ping=10&state=1&queue=1&livePreviews=1")
          }
          guard let self, !Task.isCancelled, self.api === api else {
            stream.task.cancel()
            return
          }
          let isReconnect = hadConnected
          hadConnected = true
          let openedAt = self.now()
          var recovered = false
          let watchdog = SSESilenceWatchdog(timeout: self.effectiveStreamSilence) { [weak self] in
            stream.task.cancel()
            guard let self, self.api === api else { return }
            self.streamHeardAt = nil
            self.wakePoll()
          }
          defer { watchdog.stop() }
          self.streamHeardAt = openedAt
          // So the queue panel reads: a queue change before the subscription is never announced.
          self.queueNotices += 1
          // Notices sent before the subscription are lost, so reconnecting counts as one. On an
          // initial connect right alongside an in-flight or just-started launch/resume/open read
          // for this chat, skip the duplicate immediate fetch. A new stream always starts from a
          // whole turn or reply, so nothing held from the last one is extended.
          self.flushLive()
          self.latestInflight = nil
          let recentChat = ((self.conversationRefreshing || self.conversationReadsInFlight > 0) && self.conversationRefreshBotId == id)
            || (self.conversation?.botId == id && !self.chatReadFailed && self.conversationRefreshBotId == id
              && self.conversationRefreshStartedAt.map { self.now() - $0 < Self.connectRefreshDedupeWindow } == true)
          if isReconnect || !recentChat {
            self.requestConversationRefresh()
          }
          var parser = SSEFrameParser()
          reading: for try await line in stream.lines {
            guard !Task.isCancelled, self.api === api else {
              stream.task.cancel()
              return
            }
            let heardAt = self.now()
            self.streamHeardAt = heardAt
            watchdog.heard()
            guard let frame = parser.feed(line) else { continue }
            switch frame {
            case .ping(let seconds):
              if let seconds {
                self.streamPingInterval = .seconds(seconds)
                watchdog.updateTimeout(self.effectiveStreamSilence)
              }
            case .data(let event, _, let rawLine):
              if event == "turn" {
                // The running turn whole (saved messages + live reply), decoded away from the main actor.
                var decodedTurn: TurnEvent?
                if let data = String(rawLine.dropFirst(5)).data(using: .utf8),
                  let decoded: TurnEvent = try? await APIClient.decoded(data, from: "/api/bots/events")
                {
                  decodedTurn = decoded
                }
                guard !Task.isCancelled else { return }
                // A whole turn replaces the live reply, so growth still gathering shows first, in order.
                self.flushLive()
                if let decodedTurn {
                  if self.selectedBotId == decodedTurn.botId {
                    self.showTurn(decodedTurn)
                  } else {
                    self.latestInflight = nil
                  }
                } else {
                  self.latestInflight = nil
                  self.requestConversationRefresh()
                }
              } else if event == "inflight" {
                // The whole reply so far (older `?inflight=2` / `?inflight=1` servers), decoded away from the main actor.
                var patch: Inflight?
                if let data = String(rawLine.dropFirst(5)).data(using: .utf8),
                  let decoded: Inflight = try? await APIClient.decoded(data, from: "/api/bots/events") {
                  patch = decoded
                }
                guard !Task.isCancelled else { return }
                // Growth notices extend exactly this reply. One this app cannot read, or one for
                // another chat, leaves nothing to extend, so the next notice reconnects.
                self.flushLive()
                if let patch, self.selectedBotId == patch.botId { self.showLive(patch) } else { self.latestInflight = nil }
              } else if event == "inflight-delta" {
                // Decoded away from the main actor like the whole events, so a fast reply's growth
                // never parses JSON on it. The next line waits for this one, so order holds.
                var delta: InflightDelta?
                if let data = String(rawLine.dropFirst(5)).data(using: .utf8),
                  let decoded: InflightDelta = try? await APIClient.decoded(data, from: "/api/bots/events")
                {
                  delta = decoded
                }
                guard !Task.isCancelled else { return }
                // Applies only when it continues exactly the reply held. Anything else is not
                // guessed at: drop the reply, close this stream and open a new one, whose connect
                // reads the conversation and whose server starts again from a whole event.
                guard let delta,
                  let before = self.latestInflight,
                  let next = before.extended(by: delta)
                else {
                  self.flushLive()
                  self.latestInflight = nil
                  resync = true
                  stream.task.cancel()
                  break reading
                }
                refused = 0
                if let held = self.heldTurn {
                  let grown = held.growing(from: before, to: next)
                  if grown != held { self.heldTurn = grown }
                }
                if let pending = self.pendingTurn {
                  let grown = pending.turn.growing(from: before, to: next)
                  if grown != pending.turn { self.pendingTurn = PendingTurn(turn: grown, ask: pending.ask) }
                }
                self.showLive(next, coalesce: true)
              } else if event == "queue" {
                // Only the queue changed; the conversation is as it was.
                self.queueNotices += 1
              } else if event == "state" {
                // Initial state hint carries no conversation change of its own.
              } else {
                // The read this notice asks for lays the live reply over its own, so what has
                // grown so far shows before it.
                self.flushLive()
                // On `?inflight=3`, versions say which read a live reply belongs with, and the
                // server keeps sending deltas against it across change notices. Drop only an
                // unversioned legacy reply.
                if self.latestInflight?.version == nil { self.latestInflight = nil }
                // The conversation changed, so an unconfirmed send there is worth asking about now.
                if let pending = self.pendings[id] { self.submissionChecks[pending.requestId] = nil }
                self.requestConversationRefresh()
              }
            }
            if !recovered, SSESupport.shouldResetFailures(
              openedAt: openedAt,
              now: heardAt,
              pingInterval: self.streamPingInterval
            ) {
              recovered = true
              failures = 0
            }
          }
        } catch {}
        guard let self, !Task.isCancelled, !self.sessionExpired, self.api === api else { return }
        // The stream ended: what it grew shows now rather than after the reconnect.
        self.flushLive()
        self.streamHeardAt = nil
        // An idle poll loop reads this chat every pass again until its stream is back.
        self.wakePoll()
        if resync {
          refused += 1
          // Timer: the first reconnect after a refused notice is immediate; repeats back off.
          if refused > 1 { try? await self.resyncPause(.seconds(min(30, 3 * (refused - 1)))) }
          continue
        }
        failures += 1
        try? await SSESupport.sleep(failures: failures)
      }
    }
  }
  /// Shows a live reply from the stream and keeps it for conversation reads to lay over theirs.
  /// Growth (`coalesce`) is held at once in `latestInflight`, which the next delta extends and any
  /// read lays over its own, but renders at most once per `liveCoalescing`: a fast reply's tokens
  /// lay the transcript out once a frame or two instead of once each. Anything else renders now.
  func showLive(_ patch: Inflight, coalesce: Bool = false) {
    latestInflight = patch
    guard coalesce, liveCoalescing > .zero else {
      flushLive()
      commitLive()
      return
    }
    guard liveFlush == nil else { return }
    let delay = liveCoalescing
    liveFlush = Task { [weak self] in
      // Timer: the coalescing window, ended early by `flushLive`.
      try? await Task.sleep(for: delay)
      guard !Task.isCancelled, let self else { return }
      self.liveFlush = nil
      self.commitLive()
    }
  }
  /// Shows growth still gathering at once, as a whole turn, a change notice, the stream's end, a
  /// selection or a reset needs before it changes the live reply.
  func flushLive() {
    guard let pending = liveFlush else { return }
    pending.cancel()
    liveFlush = nil
    commitLive()
  }
  /// Lays the held live reply over the open conversation, comparing the two once.
  private func commitLive() {
    guard let patch = latestInflight, let current = conversation, current.botId == patch.botId else { return }
    let value = patch.applying(to: current)
    if value != current {
      conversationChangeChecked = true
      conversation = value
    }
    conversationCache[patch.botId] = value
  }
  /// Applies a whole running turn from a `?inflight=3` stream, matching `showTurn` in
  /// src/app/use-conversation.ts.
  func showTurn(_ turn: TurnEvent) {
    flushLive()
    let from = ConversationVersion.boot(turn.version)
    // Growth on the stream continues this reply. It shows only beside a read of its own version.
    latestInflight = turn.inflight
    // From another server process than the view's, or before any read: wait for a read asked after it.
    if let from, from != conversationBoot {
      if pendingTurn != nil {
        pendingTurn?.turn = turn
        return
      }
      requestConversationRefresh()
      pendingTurn = PendingTurn(turn: turn, ask: conversationReadAsks)
      return
    }
    guard let held = conversation, held.botId == turn.botId else {
      heldTurn = turn
      return
    }
    guard let placed = held.applying(turn: turn) else {
      heldTurn = nil
      requestConversationRefresh()
      return
    }
    heldTurn = turn
    let value = latestInflight?.applying(to: placed) ?? placed
    if conversation != value {
      conversationChangeChecked = true
      conversation = value
    }
    conversationCache[turn.botId] = value
  }
  /// One refresh at a time; a notice during one asks for one more after it. Each read is checked as
  /// it sets out, not when it was asked for, so one queued just before a loss or a suspension stays home.
  /// One more is checked against the session that asked for it: a refresh still running from the account
  /// before a switch reads for the new one when the new one asked, and never for the old one.
  func requestConversationRefresh() {
    let session = generation
    conversationReadAsks += 1
    conversationRefreshStartedAt = now()
    conversationRefreshBotId = selectedBotId
    if conversationRefreshing { conversationRefreshAgain = session; return }
    conversationRefreshing = true
    Task {
      var nextSession: UUID? = session
      while let currentSession = nextSession {
        // A second request can arrive before this Task begins; capture the latest session and ask
        // right as this read starts, matching `use-conversation.ts`.
        let targetSession = conversationRefreshAgain ?? currentSession
        conversationRefreshAgain = nil
        let ask = conversationReadAsks
        await refreshConversation(automatic: targetSession, ask: ask)
        nextSession = conversationRefreshAgain
      }
      conversationRefreshing = false
    }
  }
  /// A conversation read nobody asked for, from the poll, a stream notice or a retry, goes out only in
  /// the foreground, with a network, in the session it was asked for. Opening a chat, pull to refresh
  /// and Reconnect now read anyway.
  func automaticReadAllowed(in session: UUID) -> Bool {
    !Task.isCancelled && !suspended && !deviceOffline && generation == session && api?.token != nil && !sessionExpired
  }
  /// `forBackground` is false for `.inactive`, such as Control Center or a banner over the app:
  /// the app stays on screen and its connections stay warm. See `resume()`.
  func suspend(forBackground: Bool = true) {
    if !forBackground {
      persistDraft()
      flushDraft(inBackground: true)
      saveOfflineLibrary()
      return
    }
    leftForBackground = true
    suspended = true
    cancelPrefetch()
    stopPolling()
    cancelDraftRetries()
    // The next poll loop starts with a fresh bootstrap and conversation read.
    bootstrapRefreshedAt = nil
    conversationRefreshedAt = nil
    persistDraft()
    flushDraft(inBackground: true)
    saveOfflineLibrary(immediately: true)
  }
  /// One bootstrap refresh at a time for household stream notices; notices arriving while a read
  /// is running coalesce into one follow-up checked against the session that asked for it.
  func requestBootstrapRefresh() {
    let session = generation
    if bootstrapNoticeRefreshing {
      bootstrapNoticeRefreshAgain = session
      return
    }
    bootstrapNoticeRefreshing = true
    Task {
      if let inflight = self.bootstrapRefreshTask {
        await inflight.value
      }
      var nextSession: UUID? = session
      while let currentSession = nextSession {
        let targetSession = self.bootstrapNoticeRefreshAgain ?? currentSession
        self.bootstrapNoticeRefreshAgain = nil
        if self.automaticReadAllowed(in: targetSession) {
          await self.refreshBootstrap()
        }
        nextSession = self.bootstrapNoticeRefreshAgain
      }
      self.bootstrapNoticeRefreshing = false
    }
  }
  /// Bootstrap costs the server a roster read and harness probes, so the poll loop asks for it only when it
  /// is due. A failure, an outage or a missing roster is always due, because recovery needs it.
  private var bootstrapDue: Bool {
    guard let last = bootstrapRefreshedAt, bootstrap != nil, failures == 0, !appUnavailable else { return true }
    if unwellBootstrapCount == 0, bootstrap?.connection.connected != true || rosterFromCache { return true }
    return now() - last >= currentBootstrapInterval
  }
  func refreshBootstrap(ifDue: Bool = false) async {
    guard let api, api.token != nil, !ifDue || bootstrapDue else { return }
    // A due poll joins an already-in-flight launch/resume bootstrap instead of sending a duplicate.
    if ifDue, let inflight = bootstrapRefreshTask {
      await inflight.value
      return
    }
    let startedAt = now()
    bootstrapRefreshedAt = startedAt
    bootstrapRefreshStartedAt = startedAt
    let currentGeneration = generation
    bootstrapReads += 1
    let bootstrapRead = bootstrapReads
    let preferenceOrder = preferenceSaves, preferencesMark = preferenceOrder.mark
    bootstrapRefreshing = true
    let work = Task { @MainActor in
      defer {
        if self.bootstrapReads == bootstrapRead { self.bootstrapRefreshing = false }
      }
      do {
        let response: (value: Bootstrap?, etag: String?) = try await api.changed("/bootstrap?roster=lean", since: appliedBootstrapTag)
        guard generation == currentGeneration, bootstrapRead > appliedBootstrapRead else { return }
        appliedBootstrapRead = bootstrapRead
        pollSucceeded(.roster)
        // The body applied last time, unchanged: nothing to decode, merge or publish to views.
        guard var value = response.value ?? bootstrap else { return }
        defer { updateActivity() }
        var applied = false
        // A roster `servedFromCache` marks: the runtime is not connected (closing or not configured), or a row is
        // `disconnected` because the server is closing or that assistant's harness has no driver. The server lists
        // from its database either way, but such a roster is treated as unconfirmed. An unchanged body is the
        // roster applied last, whose rows may carry what they were doing.
        let cached = response.value?.servedFromCache ?? rosterFromCache
        if response.value != nil {
          // Assistants a connected roster says left this person's roster.
          var removed: Set<String> = []
          // The web's `rosterFrom`. Who is listed is the server's word: it filters the roster for each member.
          // A bootstrap that is not connected and lists no one keeps the rows as they were. The server lists
          // from its database even when not connected, so only an installation with no assistants sends that.
          if let previous = bootstrap, previous.user.id == value.user.id {
            let carried = carryActivity(value.bots, from: previous.bots)
            let knowsNoRoster = !value.connection.connected && value.bots.isEmpty
            value.bots = knowsNoRoster ? previous.bots : carried
            let listed = Set(value.bots.map(\.id))
            if cached {
              // Left out of an unconfirmed roster is not proof of leaving: each keeps its last row, and nothing of it
              // is cleared, until a connected roster says so.
              for bot in previous.bots where !listed.contains(bot.id) { unconfirmedDepartures[bot.id] = bot }
            } else {
              removed = Set(previous.bots.map(\.id)).union(unconfirmedDepartures.keys).subtracting(listed)
              unconfirmedDepartures = [:]
            }
          } else {
            staleRosterSince = nil
            unconfirmedDepartures = [:]
          }
          if !removed.isEmpty {
            removeDeliveredChats(removed, NotificationActions.accountMarker(value.user.id))
            clearOfflineLibrary(includingVoice: false)
            for id in removed {
              conversationCache[id] = nil; cachedChats.remove(id); conversationCapturedAt[id] = nil
              appliedConversationTags[id] = nil
              removePrefetchedConversation(id)
              if let url = offlineURL { try? OfflineCopies(library: url, botId: id).remove() }
              if let clip = voiceClipURL(botId: id) { try? FileManager.default.removeItem(at: clip) }
            }
            recentChats.removeAll { removed.contains($0) }
            // Recheck redacted references without destroying the open view or its scroll anchor.
            conversationRefreshedAt = nil
          }
          if let previous = bootstrap, previous.user.id != value.user.id { leaveAccount(nextToken: api.token) }
          // After any account change above, which starts the outages over.
          bootstrapAnswered = true
          if value.connection.connected { everConnected = true }
          // The answer and the app's availability change as one. Assigned apart, a bootstrap answering
          // past a grace period whose timer has not run yet would show the loss it ends, then say it is over.
          activityHeld = true
          if appUnavailable {
            appUnavailable = false
            // Server just became reachable again: recheck any unconfirmed sends without waiting
            // out a backoff accumulated while offline.
            submissionChecks = [:]
          }
          // Before the roster is applied, which publishes it to the widgets.
          rosterFromCache = cached
          // A preferences save that overlapped this read may be newer than its copy, so the saved one stays.
          let stalePreferences = preferenceOrder === preferenceSaves && !preferenceOrder.fresh(preferencesMark)
          if stalePreferences, let previous = bootstrap {
            value.preferences = previous.preferences
          } else {
            // Keep bootstrap.preferences as the authoritative server copy; only update preferencesSync's draft.
            _ = preferencesSync.reconcile(with: value.preferences)
          }
          if bootstrap != value { bootstrap = value; applied = true }
          activityHeld = false
          updateActivity()
          // A stale roster is read whole each time, so the end of its carry is judged on it. A read whose
          // preferences were set aside keeps no tag either, so the next read applies them even when unchanged.
          appliedBootstrapTag = stalePreferences || staleRosterSince != nil ? nil : response.etag
        }
        // Publishing follows a changed roster; an unchanged one still renews the widgets' freshness.
        if !applied { publishWidgetSnapshot() }
        restoredRosterAt = nil
        if offlineSavedAt != nil, !cachedChats.contains(selectedBotId ?? "") { offlineSavedAt = nil }
        self.api?.csrf = value.csrfToken
        Task { await self.uploads.drain() }
        if appUnavailable {
          appUnavailable = false
          submissionChecks = [:]
        }
        failures = 0
        if cached {
          unwellBootstrapCount += 1
        } else {
          unwellBootstrapCount = 0
        }
        saveOfflineLibrary()
        loadPendings(value.bots)
        // A chat off a connected roster leaves, as its assistant did; leaving drops any read on its way. One a
        // unconfirmed roster leaves out stays open on its last row, as the web keeps it behind its notice.
        if let open = selectedBotId, !cached, !value.bots.contains(where: { $0.id == open }) {
          await leave(open)
        } else if !stayHome, selectedBotId == nil, automaticReadAllowed(in: generation) {
          // Opening a chat nobody tapped reads it, so not while the app is away or offline; the next
          // bootstrap that answers then chooses.
          let last: String? = read(key(.selected))
          let next =
            value.bots.first { $0.id == last }?.id ?? value.bots.first {
              $0.id == value.preferences.defaultBotId
            }?.id ?? value.bots.first?.id
          await select(next, navigate: false, automatic: generation)
        }
      } catch is CancellationError {} catch {
        guard generation == currentGeneration, bootstrapRead > appliedBootstrapRead else { return }
        failures += 1
        bootstrapAnswered = true
        appUnavailable = true
        updateActivity()
        reportPoll(error, .roster)
      }
    }
    bootstrapRefreshTask = work
    await work.value
    if bootstrapReads == bootstrapRead {
      bootstrapRefreshTask = nil
    }
  }
  /// How long after the first stale roster in a row each row keeps what its assistant was doing,
  /// as the web's `ROSTER_CARRY_MS`. The server marks a row `disconnected` while it is closing
  /// or when that assistant's harness has no driver. Longer than a
  /// bootstrap's retries take, so one stale roster never dims anyone; short enough that an
  /// assistant is not shown working long after nobody can tell.
  static let rosterCarry: Duration = .seconds(30)
  /// The roster a connected bootstrap brings. Who is on it is the server's word. What each assistant
  /// is doing is the server's word only when it knows: a stale row keeps the activity it had here
  /// while `rosterCarry` holds, and whether the app shows a loss is the outages' business.
  func carryActivity(_ next: [Bot], from previous: [Bot]) -> [Bot] {
    guard next.contains(where: { $0.activity == .disconnected }) else { staleRosterSince = nil; return next }
    let since = staleRosterSince ?? now()
    staleRosterSince = since
    guard now() - since < Self.rosterCarry else { return next }
    let before = Dictionary(previous.map { ($0.id, $0.activity) }, uniquingKeysWith: { first, _ in first })
    return next.map { bot in
      guard bot.activity == .disconnected, let activity = before[bot.id] else { return bot }
      var kept = bot
      kept.activity = activity
      return kept
    }
  }
  func reconnect() async {
    guard let api else { return }
    let currentGeneration = generation
    do {
      let _: RuntimeStatus = try await api.write("/connection/retry", [String: String]())
      guard currentGeneration == generation else { return }
      submissionChecks = [:]
      unwellBootstrapCount = 0
      await refreshBootstrap()
      if groupCatalog != nil { await refreshGroups() }
      await refreshConversation()
      await reconcilePending()
    } catch { if currentGeneration == generation { report(error) } }
  }
}
