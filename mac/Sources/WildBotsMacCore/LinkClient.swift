import Foundation

/// What the Mac keeps after linking: the server it linked to and its own device credential.
public struct DeviceCredential: Codable, Equatable, Sendable {
  public var server: String
  public var deviceId: String
  public var credential: String
  public var name: String
  public init(server: String, deviceId: String, credential: String, name: String) {
    self.server = server
    self.deviceId = deviceId
    self.credential = credential
    self.name = name
  }
  public var authorization: String { "Device \(deviceId).\(credential)" }
}

public protocol CredentialStore: Sendable {
  func load() throws -> DeviceCredential?
  func save(_ credential: DeviceCredential) throws
  func delete()
}

/// Close codes the server uses on the link socket.
public enum LinkCloseCode {
  public static let unsupportedProtocol = 4400
  public static let unauthorized = 4401
  public static let notMember = 4403
  public static let unavailable = 4404
  public static let replaced = 4409
  /// Used by this app when it drops a silent socket.
  static let heartbeatTimeout = 4000
  /// Used by this app when a send fails, so the socket is replaced and the journal resends.
  static let sendFailed = 4001
}

public struct LinkClosed: Error, Equatable {
  public var code: Int?
  public init(code: Int?) { self.code = code }
}

public protocol LinkSocket: AnyObject, Sendable {
  func send(_ text: String) async throws
  /// The next text frame. Throws `LinkClosed` with the close code when the socket ends.
  func receive() async throws -> String
  func ping() async throws
  func close(code: Int)
}

public protocol LinkConnector: Sendable {
  func connect(url: URL, authorization: String) async throws -> LinkSocket
}

public enum LinkStatus: Equatable, Sendable {
  case unlinked(reason: String?)
  case connecting
  case linked
  case retrying(at: Date, reason: String)
  /// macOS announced sleep: the link is closed on purpose until wake.
  case sleeping
  /// The server refused this Mac in a way retrying cannot fix; reconnecting needs the person.
  case stopped(reason: String)
}

public enum Backoff {
  /// 1, 2, 4, 8, 16, 32, then 60 seconds after each consecutive failure.
  public static func delay(afterFailures failures: Int) -> TimeInterval {
    guard failures > 0 else { return 0 }
    return min(60, pow(2, Double(min(failures, 7) - 1)))
  }
}

public enum LinkEndpoint {
  /// `https://host` becomes `wss://host/api/mac/link`; `http` (loopback only) becomes `ws`.
  public static func url(server: String) -> URL? {
    guard var components = URLComponents(string: server), let scheme = components.scheme?.lowercased() else { return nil }
    components.scheme = scheme == "http" ? "ws" : "wss"
    components.path = "/api/mac/link"
    components.query = nil
    components.fragment = nil
    return components.url
  }
}

/// Keeps one link socket open while the Mac is linked: hello, resend unacknowledged results,
/// answer invocations, reconnect with backoff, and drop a socket that has gone silent.
public actor LinkClient {
  public struct Timing: Sendable {
    public var heartbeatInterval: TimeInterval = 20
    public var heartbeatTimeout: TimeInterval = 60
    /// Multiplies every backoff delay; tests shrink it.
    public var backoffScale: Double = 1
    /// How long the Mac may stay awake after announcing sleep before the link reconnects anyway,
    /// in case the sleep or its wake notification never happens.
    public var sleepLimit: TimeInterval = 60
    public init() {}
  }

  private let connector: LinkConnector
  private let credentials: CredentialStore
  private let dispatcher: Dispatcher
  private let journal: InvocationJournal
  private let appVersion: String
  private let state: @Sendable () -> MacState
  private let onStatus: @Sendable (LinkStatus) -> Void
  private let onRevoked: @Sendable () -> Void
  private let onAssistants: @Sendable ([KnownAssistant]) -> Void
  private let onLatestVersion: @Sendable (String?) -> Void
  private let timing: Timing

  private var loop: Task<Void, Never>?
  /// An in-flight connection attempt, so Stop and a nudge can abort it promptly.
  private var connectTask: Task<LinkSocket, Error>?
  /// The open socket, set once its hello is sent, so a result never goes out before hello.
  private var socket: LinkSocket?
  /// A socket still sending its hello, so Stop and a nudge can close it too.
  private var settingUp: LinkSocket?
  /// The device `socket` speaks for. A result is only sent as the device that ran it.
  private var socketDeviceId: String?
  private var stateDirty = false
  private var restartRequested = false
  private var generation = 0
  private var failures = 0
  private var lastActivity = Date()
  private var wake: CheckedContinuation<Void, Never>?
  private var wakeRequested = false
  private var sleepToken = 0
  private var revokedByServer = false
  private var asleep = false
  public private(set) var status: LinkStatus = .unlinked(reason: nil)

  public init(
    connector: LinkConnector, credentials: CredentialStore, dispatcher: Dispatcher, journal: InvocationJournal,
    appVersion: String, timing: Timing = Timing(), state: @escaping @Sendable () -> MacState,
    onStatus: @escaping @Sendable (LinkStatus) -> Void = { _ in }, onRevoked: @escaping @Sendable () -> Void = {},
    onAssistants: @escaping @Sendable ([KnownAssistant]) -> Void = { _ in },
    onLatestVersion: @escaping @Sendable (String?) -> Void = { _ in }
  ) {
    self.connector = connector
    self.credentials = credentials
    self.dispatcher = dispatcher
    self.journal = journal
    self.appVersion = appVersion
    self.timing = timing
    self.state = state
    self.onStatus = onStatus
    self.onRevoked = onRevoked
    self.onAssistants = onAssistants
    self.onLatestVersion = onLatestVersion
  }

  public func start() {
    guard loop == nil else { return }
    failures = 0
    wakeRequested = false
    asleep = false
    loop = Task { await self.run() }
  }

  public func stop() {
    loop?.cancel()
    loop = nil
    connectTask?.cancel()
    connectTask = nil
    settingUp?.close(code: 1000)
    settingUp = nil
    socket?.close(code: 1000)
    socket = nil
    socketDeviceId = nil
    generation += 1
    wakeUp()
    publish(.unlinked(reason: nil))
  }

  /// After wake or a network change: reconnect at once. A socket that looks open may have died
  /// with the old network, so an open one is closed and replaced rather than trusted until the
  /// heartbeat gives up on it. Actions still running deliver on the new socket; finished results
  /// not yet acknowledged go out after its hello.
  public func nudge() {
    // A network change while the Mac is going to sleep must not bring the link back.
    guard !asleep else { return }
    failures = 0
    if socket == nil, let connecting = connectTask {
      restartRequested = true
      generation += 1
      connectTask = nil
      connecting.cancel()
      return
    }
    if socket == nil, let starting = settingUp {
      restartRequested = true
      generation += 1
      settingUp = nil
      starting.close(code: 1000)
      return
    }
    guard let socket else { return wakeUp() }
    restartRequested = true
    generation += 1
    self.socket = nil
    socketDeviceId = nil
    socket.close(code: 1000)
  }

  /// macOS is about to sleep: close the link now, so the server answers `mac_offline` at once
  /// instead of waiting out a silent socket. Running actions finish and report after wake.
  public func suspendForSleep() {
    guard loop != nil, !asleep else { return }
    asleep = true
    wakeRequested = false
    generation += 1
    connectTask?.cancel()
    connectTask = nil
    settingUp?.close(code: 1000)
    settingUp = nil
    socket?.close(code: 1000)
    socket = nil
    socketDeviceId = nil
    publish(.sleeping)
    // Cuts a backoff wait short. A wake left pending would instead end the sleep wait at once.
    wakeUp()
    wakeRequested = false
  }

  /// The Mac woke: reconnect at once, replacing whatever socket survived.
  public func resumeAfterSleep() {
    guard asleep else { return nudge() }
    asleep = false
    failures = 0
    wakeUp()
  }

  /// Display woke: reconnect only if the link was suspended for system sleep.
  public func wakeIfAsleep() {
    guard asleep else { return }
    resumeAfterSleep()
  }

  /// Tells the server the Mac's state changed (pause, lock, folders, grants).
  public func sendState() async {
    guard let socket, status == .linked else {
      stateDirty = true
      return
    }
    _ = await sendCurrentState(on: socket)
  }

  private func sendCurrentState(on socket: LinkSocket) async -> Bool {
    do {
      try await socket.send(LinkCodec.state(state()))
      return true
    } catch {
      if !(error is CancellationError) {
        stateDirty = true
        socket.close(code: LinkCloseCode.sendFailed)
      }
      return false
    }
  }

  // MARK: Loop

  private func run() async {
    while !Task.isCancelled {
      if asleep {
        // The suspending clock stands still while the Mac sleeps.
        await sleep(timing.sleepLimit)
        if Task.isCancelled { return }
        asleep = false
        continue
      }
      let loaded: DeviceCredential?
      do {
        loaded = try credentials.load()
      } catch {
        failures += 1
        let delay = Backoff.delay(afterFailures: failures) * timing.backoffScale
        publish(.retrying(at: Date().addingTimeInterval(delay), reason: "This Mac's link could not be read from the Keychain."))
        await sleep(delay)
        continue
      }
      guard let credential = loaded, let url = LinkEndpoint.url(server: credential.server) else {
        publish(.unlinked(reason: nil))
        loop = nil
        return
      }
      publish(.connecting)
      restartRequested = false
      let code = await session(url: url, credential: credential)
      if Task.isCancelled { return }
      if asleep { continue }
      let reason: String
      switch code {
      case LinkCloseCode.unsupportedProtocol:
        publish(.stopped(reason: "Update WildBots for Mac to connect to this server."))
        loop = nil
        return
      case LinkCloseCode.unauthorized:
        endLink(reason: "This Mac was unlinked from WildBots.")
        return
      case LinkCloseCode.notMember:
        publish(.stopped(reason: "The account that linked this Mac is no longer in the household."))
        loop = nil
        return
      case LinkCloseCode.replaced:
        publish(.stopped(reason: "Another copy of WildBots connected with this Mac's link. Reconnect to take it back."))
        loop = nil
        return
      case LinkCloseCode.unavailable:
        reason = "The server has Mac links turned off."
      default:
        if restartRequested {
          restartRequested = false
          continue
        }
        reason = "Could not reach the server."
      }
      failures += 1
      let delay = Backoff.delay(afterFailures: failures) * timing.backoffScale
      publish(.retrying(at: Date().addingTimeInterval(delay), reason: reason))
      await sleep(delay)
    }
  }

  private func endLink(reason: String) {
    credentials.delete()
    dispatcher.closeAdmission()
    socket = nil
    socketDeviceId = nil
    loop = nil
    publish(.unlinked(reason: reason))
    onRevoked()
  }

  /// One socket's life. Returns its close code, or nil for a network failure or a silent socket.
  private func session(url: URL, credential: DeviceCredential) async -> Int? {
    let connector = self.connector
    generation += 1
    let current = generation
    let task = Task { try await connector.connect(url: url, authorization: credential.authorization) }
    connectTask = task
    let socket: LinkSocket
    do {
      socket = try await task.value
    } catch {
      if generation == current { connectTask = nil }
      return (error as? LinkClosed)?.code
    }
    if generation == current { connectTask = nil }
    if Task.isCancelled || generation != current {
      socket.close(code: 1000)
      return nil
    }
    revokedByServer = false
    lastActivity = Date()
    settingUp = socket
    do {
      stateDirty = false
      try await socket.send(LinkCodec.hello(appVersion: appVersion, state: state()))
      // Stop, a nudge or a newer session may have run while hello was sent; this socket is then
      // stale and must not become the one results go out on.
      guard !Task.isCancelled, generation == current else {
        if settingUp === socket { settingUp = nil }
        socket.close(code: 1000)
        return nil
      }
      settingUp = nil
      // From here every result that finishes is sent on this socket by `deliver`, and every one
      // that finished earlier is in the journal read just below; none waits for a reconnect.
      self.socket = socket
      socketDeviceId = credential.deviceId
      for (id, outcome) in journal.unacknowledged() {
        try await socket.send(LinkCodec.result(id: id, outcome: outcome))
      }
    } catch {
      socket.close(code: 1000)
      if settingUp === socket { settingUp = nil }
      if self.socket === socket {
        self.socket = nil
        socketDeviceId = nil
      }
      return (error as? LinkClosed)?.code
    }
    let deviceId = credential.deviceId
    let code = await withTaskGroup(of: Int?.self) { group -> Int? in
      group.addTask { await self.receiveLoop(socket, deviceId: deviceId) }
      group.addTask { await self.heartbeat(socket, generation: current) }
      let first = await group.next() ?? nil
      group.cancelAll()
      return first
    }
    socket.close(code: 1000)
    if self.socket === socket {
      self.socket = nil
      socketDeviceId = nil
    }
    return revokedByServer ? LinkCloseCode.unauthorized : code
  }

  private func receiveLoop(_ socket: LinkSocket, deviceId: String) async -> Int? {
    while !Task.isCancelled {
      let text: String
      do {
        text = try await socket.receive()
      } catch {
        return (error as? LinkClosed)?.code
      }
      lastActivity = Date()
      let message = LinkCodec.decode(text)
      switch message {
      case .welcome(_, let latestVersion, let assistants):
        failures = 0
        wakeRequested = false
        onLatestVersion(latestVersion)
        if let assistants { onAssistants(assistants) }
        if stateDirty {
          stateDirty = false
          guard await sendCurrentState(on: socket) else { continue }
        }
        publish(.linked)
        if stateDirty {
          stateDirty = false
          _ = await sendCurrentState(on: socket)
        }
      case .ack(let id):
        try? journal.acknowledge(id: id)
      case .cancel(let id):
        dispatcher.cancel(id: id)
      case .revoked:
        revokedByServer = true
        dispatcher.closeAdmission()
        socket.close(code: 1000)
        return LinkCloseCode.unauthorized
      case .invoke(let invocation):
        let flag = dispatcher.prepareCancellation(id: invocation.id)
        Task {
          guard let answer = await dispatcher.handle(message, cancel: flag) else { return }
          await self.deliver(id: answer.id, outcome: answer.outcome, deviceId: deviceId)
        }
      case .malformedInvoke:
        Task {
          guard let answer = await dispatcher.handle(message) else { return }
          await self.deliver(id: answer.id, outcome: answer.outcome, deviceId: deviceId)
        }
      case .assistants(let assistants):
        onAssistants(assistants)
      case .accessRequested(let request):
        dispatcher.recordAccessRequest(request)
      case .ignored:
        continue
      }
    }
    return nil
  }

  /// Sends a result on whichever socket is open now, which may be newer than the one the
  /// invocation arrived on: the server's call is still waiting for it. With no socket open, the
  /// result waits in the journal and goes out after the next hello. A result for a device this
  /// Mac no longer is (it linked again) means nothing to the new link and is dropped.
  private func deliver(id: String, outcome: ActionOutcome, deviceId: String) async {
    guard let socket else {
      if let current = (try? credentials.load())?.deviceId, current != deviceId { try? journal.acknowledge(id: id) }
      return
    }
    guard socketDeviceId == deviceId else {
      try? journal.acknowledge(id: id)
      return
    }
    do {
      try await socket.send(LinkCodec.result(id: id, outcome: outcome))
    } catch {
      // A socket that cannot send is dead or going away. Close it so the loop reconnects; the
      // result stays unacknowledged in the journal and goes out again after the next hello.
      if !(error is CancellationError) { socket.close(code: LinkCloseCode.sendFailed) }
    }
  }

  private func heartbeat(_ socket: LinkSocket, generation: Int) async -> Int? {
    // Pings are tracked so none outlives this socket's session, and one still waiting when the
    // next is due is replaced; the heartbeat timeout below is what ends a silent socket.
    var pings: [Task<Void, Never>] = []
    defer { pings.forEach { $0.cancel() } }
    while !Task.isCancelled {
      try? await Task.sleep(nanoseconds: UInt64(timing.heartbeatInterval * 1_000_000_000))
      if Task.isCancelled { return nil }
      if Date().timeIntervalSince(lastActivity) > timing.heartbeatTimeout {
        socket.close(code: LinkCloseCode.heartbeatTimeout)
        return nil
      }
      pings.forEach { $0.cancel() }
      pings = [
        Task {
          do {
            try await socket.ping()
            self.touch(generation: generation)
          } catch {
            // A ping that cannot be sent means the socket is gone; a cancelled one was replaced.
            if !(error is CancellationError), !Task.isCancelled { socket.close(code: LinkCloseCode.sendFailed) }
          }
        }
      ]
    }
    return nil
  }

  private func touch(generation: Int) {
    if generation == self.generation { lastActivity = Date() }
  }

  // MARK: Helpers

  private func publish(_ status: LinkStatus) {
    self.status = status
    onStatus(status)
  }

  private func sleep(_ seconds: TimeInterval) async {
    if wakeRequested {
      wakeRequested = false
      return
    }
    sleepToken += 1
    let token = sleepToken
    await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
      wake = continuation
      Task {
        try? await Task.sleep(for: .seconds(max(0, seconds)), clock: SuspendingClock())
        self.timerFired(token: token)
      }
    }
  }

  private func timerFired(token: Int) {
    guard token == sleepToken, let wake else { return }
    self.wake = nil
    wake.resume()
  }

  /// Ends a backoff wait now, or makes the next one end at once when none is in progress.
  private func wakeUp() {
    if let wake {
      self.wake = nil
      wake.resume()
    } else {
      wakeRequested = true
    }
  }
}
