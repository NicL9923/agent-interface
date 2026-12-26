import CryptoKit
import Foundation
import UIKit
import OSLog
import Security

struct APIError: Error, LocalizedError {
  var message: String
  var status: Int
  var code: String? = nil
  var confirmRequired = false
  /// Short technical context, such as the JSON coding path an unreadable response failed at.
  var detail: String? = nil
  /// The error response body, such as the current draft with a draft conflict.
  var body: Data? = nil
  var errorDescription: String? { message }
  /// The code the app server puts on a genuine "sign in required" 401. Other 401s, such as a
  /// rejected upstream call, are ordinary failures and must not sign the person out.
  static let sessionExpiredCode = "session_expired"
  /// What a read says when the app did not answer. The screen showing it reads again (`readsAgainOnReconnect`).
  static let unreachableRead = "Can't reach the app server. We'll reconnect automatically."
  /// Whether an error on screen says the app did not answer: nothing did, or a proxy in front of it did
  /// without a reason. A refusal from the app itself carries its own words.
  static func saysUnreachable(_ message: String?) -> Bool {
    guard let message else { return false }
    return message == unreachableRead || [502, 503, 504].contains { message == requestFailed($0) }
  }
  static func requestFailed(_ status: Int) -> String { "Request failed (\(status))." }
  var isSessionExpired: Bool { status == 401 && code == Self.sessionExpiredCode }
}
struct SecureToken {
  static let service = "dev.agentinterface.native"
  static func read(host: String) -> String? {
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
      kSecAttrAccount as String: host, kSecReturnData as String: true,
      kSecMatchLimit as String: kSecMatchLimitOne,
    ]
    var item: CFTypeRef?
    guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess,
      let data = item as? Data,
      let token = String(data: data, encoding: .utf8)
    else { return nil }
    // Keep the notification extension's shared Keychain copy in sync for existing sign-ins after upgrade.
    if PrefetchKeychain.read(host: host) != token {
      PrefetchKeychain.save(token, host: host)
    }
    return token
  }
  static func save(_ token: String?, host: String) throws {
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
      kSecAttrAccount as String: host,
    ]
    SecItemDelete(query as CFDictionary)
    PrefetchKeychain.save(token, host: host)
    guard let token else { return }
    var value = query
    value[kSecValueData as String] = Data(token.utf8)
    value[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
    let status = SecItemAdd(value as CFDictionary, nil)
    guard status == errSecSuccess else {
      PrefetchKeychain.save(nil, host: host)
      throw APIError(
        message: "The sign-in token could not be saved in Keychain (\(status)).", status: 0)
    }
  }
}
struct PKCE {
  let verifier: String
  let state: String
  init() throws {
    func random() throws -> String {
      var bytes = [UInt8](repeating: 0, count: 32)
      guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else {
        throw APIError(message: "Could not create a secure sign-in request.", status: 0)
      }
      return Data(bytes).base64URLEncoded
    }
    verifier = try random()
    state = try random()
  }
  var challenge: String { Data(SHA256.hash(data: Data(verifier.utf8))).base64URLEncoded }
  func code(from url: URL) throws -> String {
    guard url.scheme == "agentinterface", url.host == "auth", url.path == "/callback",
      let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
      components.queryItems?.first(where: { $0.name == "state" })?.value == state,
      let code = components.queryItems?.first(where: { $0.name == "code" })?.value, !code.isEmpty
    else {
      throw APIError(
        message: "The sign-in response did not match this device's request. Start sign-in again.",
        status: 401)
    }
    return code
  }
}
extension Data {
  var base64URLEncoded: String {
    base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(
      of: "/", with: "_"
    ).replacingOccurrences(of: "=", with: "")
  }

  init?(base64URLEncoded value: String) {
    var base64 = value.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
    let remainder = base64.count % 4
    if remainder == 1 { return nil }
    if remainder > 0 { base64 += String(repeating: "=", count: 4 - remainder) }
    self.init(base64Encoded: base64)
  }
}

/// The most one request may take in all. A connection that stops moving ends far sooner, at the
/// request's own idle limit: 20 seconds for a read and 60 for a write.
struct RequestLimits: Sendable {
  var api: TimeInterval = 60
  /// Uploads and file downloads. At this length a 100 MB file arrives at a quarter of a megabit a second.
  var file: TimeInterval = 60 * 60
}

@MainActor final class APIClient {
  nonisolated private static let log = Logger(subsystem: "dev.agentinterface.ios", category: "api")
  /// Paths kept for conditional GETs. Polling uses a handful; the bound covers browsing.
  static let conditionalCacheLimit = 64
  /// Bodies kept for conditional GETs, in bytes. Long chats with many files reach megabytes each,
  /// so the path bound alone could hold far more than the app needs; the oldest go first.
  static let conditionalCacheByteLimit = 16 * 1024 * 1024
  private struct Validated { var etag: String; var data: Data; var started: UInt64 }
  /// Called immediately when any authenticated request (other than `/api/auth/logout`) receives
  /// HTTP `401` with `code == "session_expired"`, passing the error, client, and token that sent it
  /// so `AppStore` invalidates the session regardless of which view or request wrapper called it.
  var onSessionExpired: (@MainActor (APIError, APIClient, String?) -> Void)?
  /// Called when `NWPathMonitor` reports a network path change so `AppStore` can speculatively
  /// race fresh SSE streams on the rotated connection pool without flashing disconnected UI.
  var onNetworkChanged: (@MainActor () -> Void)?
  /// One server per client: changing servers creates a new client and a new cache.
  let baseURL: URL
  var token: String? {
    // A cached body belongs to the identity that fetched it. A route is chosen per sign-in.
    didSet { if token != oldValue { clearConditionalCache(); activeRoute = nil; routeGeneration += 1 } }
  }
  var csrf: String?
  var localCookieAuth = false
  private(set) var session: URLSession
  private let cookieStorage: HTTPCookieStorage?
  /// Incremented on every connection pool eviction (foreground resume or network path change).
  private(set) var sessionGeneration = 0
  /// Optional test hook for observing and supplying rotated `URLSession` instances.
  var sessionFactory: (() -> URLSession)?
  /// Upper bound for SSE response headers so a blackholed socket/route never stalls for the
  /// 70-second stream read timeout.
  var streamConnectTimeout: Duration = .seconds(10)
  private var ownsSession = false
  private var validated: [String: Validated] = [:]
  private var validatedOrder: [String] = []
  /// Sum of `validated` bodies' sizes, held under `conditionalCacheByteLimit`.
  private(set) var validatedBytes = 0
  /// Bumped on every clear, so a response that was in flight for an earlier identity is not cached.
  private var validatedGeneration = 0
  /// Monotonic start order for conditional GET reads so slower older responses cannot overwrite
  /// entries validated by reads that started later, matching `src/client-api.ts`.
  private var readSequence: UInt64 = 0
  private func nextReadSequence() -> UInt64 {
    readSequence &+= 1
    return readSequence
  }
  // Direct routes (DirectRoutes.swift). `baseURL` stays this server's identity; only API requests
  // travel over `activeRoute` when one is set, each with its route's pin in its own delegate.
  var directRoutes: [DirectRoute] = [] {
    didSet {
      if directRoutes != oldValue { storeRoutes() }
      if let activeRoute, !directRoutes.contains(activeRoute) { self.activeRoute = nil }
    }
  }
  /// The route API requests use now; nil is the primary origin.
  var activeRoute: DirectRoute?
  var routeCooldowns: [DirectRoute: Date] = [:]
  var routesCheckedAt: Date?
  var routeCheck: Task<Void, Never>?
  var routeRecheckQueued = false
  /// Bumped by a network change or another sign-in, so a route check that began before it is ignored.
  var routeGeneration = 0
  var pathWatch: NetworkPathWatch?
  /// Tests replace the clock; they also supply their own session, which turns off path watching.
  var now: () -> Date = Date.init
  var watchesNetwork: Bool { !injectedSession }
  /// Set when another sign-in replaces this client. A retired client sends nothing, and an answer it
  /// was still waiting for ends as `CancellationError`, so work started under one account can neither
  /// write as the next one nor change that account's state with an old answer.
  private(set) var retired = false
  let limits: RequestLimits
  private static func makeSession(baseURL: URL, cookieStorage: HTTPCookieStorage?, limit: TimeInterval) -> URLSession {
    let config = URLSessionConfiguration.ephemeral
    config.urlCache = nil
    config.requestCachePolicy = .reloadIgnoringLocalCacheData
    config.timeoutIntervalForRequest = 20
    config.timeoutIntervalForResource = limit
    config.httpCookieStorage = cookieStorage
    return URLSession(
      configuration: config, delegate: APISessionDelegate(origin: baseURL),
      delegateQueue: nil)
  }
  private static func makeStreamSession(baseURL: URL, cookieStorage: HTTPCookieStorage?) -> URLSession {
    let config = URLSessionConfiguration.ephemeral
    config.urlCache = nil
    config.requestCachePolicy = .reloadIgnoringLocalCacheData
    // The server pings every 10–25 seconds; a longer silence is a dead connection.
    config.timeoutIntervalForRequest = 70
    config.timeoutIntervalForResource = 24 * 60 * 60
    config.httpCookieStorage = cookieStorage
    return URLSession(
      configuration: config, delegate: APISessionDelegate(origin: baseURL),
      delegateQueue: nil)
  }
  init(baseURL: URL, session: URLSession? = nil, limits: RequestLimits = RequestLimits()) {
    self.baseURL = baseURL
    self.limits = limits
    if let session {
      self.session = session
      self.cookieStorage = session.configuration.httpCookieStorage
      injectedSession = true
      ownsSession = false
    } else {
      let cookies = HTTPCookieStorage()
      self.cookieStorage = cookies
      self.session = Self.makeSession(baseURL: baseURL, cookieStorage: cookies, limit: limits.api)
      injectedSession = false
      ownsSession = true
    }
    token = SecureToken.read(host: baseURL.absoluteString)
    directRoutes = Self.storedRoutes(for: baseURL)
  }
  /// The client for the next sign-in on this server: the same connection, routes and settings, with
  /// `token` and nothing cached. The store retires this one as it installs that one.
  private init(succeeding previous: APIClient, token: String?) {
    baseURL = previous.baseURL
    limits = previous.limits
    session = previous.session
    cookieStorage = previous.cookieStorage
    injectedSession = previous.injectedSession
    ownsSession = previous.ownsSession
    previous.ownsSession = false
    _streamSession = previous._streamSession
    ownsStreamSession = previous.ownsStreamSession
    previous.ownsStreamSession = false
    _fileSession = previous._fileSession
    ownsFileSession = previous.ownsFileSession
    previous.ownsFileSession = false
    sessionGeneration = previous.sessionGeneration
    sessionFactory = previous.sessionFactory
    streamConnectTimeout = previous.streamConnectTimeout
    onNetworkChanged = previous.onNetworkChanged
    self.token = token
    localCookieAuth = previous.localCookieAuth
    now = previous.now
    directRoutes = previous.directRoutes
    routeCooldowns = previous.routeCooldowns
  }
  func successor(token: String?) -> APIClient { APIClient(succeeding: self, token: token) }
  /// Rotates the client's `URLSession` pools on warm-resume or network path change so new requests
  /// and SSE streams never stall on half-open or NAT-blackholed keep-alive sockets. Old sessions
  /// finish any in-flight tasks safely (`finishTasksAndInvalidate`), while injected test sessions
  /// without a custom `sessionFactory` are preserved intact.
  func evictConnections(cancelStreams: Bool = false) {
    guard !retired else { return }
    sessionGeneration += 1
    if let factory = sessionFactory {
      let previous = session
      session = factory()
      if ownsSession { previous.finishTasksAndInvalidate() }
      ownsSession = true
    } else if !injectedSession {
      let previous = session
      session = Self.makeSession(baseURL: baseURL, cookieStorage: cookieStorage, limit: limits.api)
      if ownsSession { previous.finishTasksAndInvalidate() }
      ownsSession = true
    }
    if let previousStream = _streamSession {
      if ownsStreamSession {
        if cancelStreams {
          previousStream.invalidateAndCancel()
        } else {
          previousStream.finishTasksAndInvalidate()
        }
      }
      _streamSession = nil
      ownsStreamSession = false
    }
    // A transfer under way finishes on its old connection; the next one opens a new one.
    if ownsFileSession { _fileSession?.finishTasksAndInvalidate() }
    _fileSession = nil
    ownsFileSession = false
  }
  /// Ends this client's sign-in on this device: it forgets the token and stops checking routes, and
  /// every request through it from now on, or still waiting for its answer, ends as cancelled.
  func retire() {
    retired = true
    token = nil
    csrf = nil
    onNetworkChanged = nil
    routeCheck?.cancel()
    routeCheck = nil
    pathWatch = nil
    if ownsStreamSession {
      _streamSession?.invalidateAndCancel()
      _streamSession = nil
      ownsStreamSession = false
    }
    if ownsFileSession {
      _fileSession?.invalidateAndCancel()
      _fileSession = nil
      ownsFileSession = false
    }
    if ownsSession {
      session.invalidateAndCancel()
      ownsSession = false
    }
  }
  /// Runs one request for a caller. Nothing is sent through a retired client, and an answer or a
  /// failure that arrives after retirement is dropped.
  private func live<T>(_ work: () async throws -> T) async throws -> T {
    guard !retired else { throw CancellationError() }
    do {
      let value = try await work()
      guard !retired else { throw CancellationError() }
      return value
    } catch {
      if retired { throw CancellationError() }
      throw error
    }
  }
  nonisolated static func component(_ value: String) -> String {
    ConversationQuery.component(value)
  }
  func url(_ path: String) throws -> URL {
    guard path.hasPrefix("/"), !path.hasPrefix("//"),
      let url = URL(string: path, relativeTo: baseURL)?.absoluteURL, url.host == baseURL.host,
      url.scheme == baseURL.scheme, url.port == baseURL.port
    else { throw APIError(message: "Invalid application file address.", status: 0) }
    return url
  }
  func clearConditionalCache() {
    validatedGeneration += 1
    validated.removeAll()
    validatedOrder.removeAll()
    validatedBytes = 0
  }
  /// Frees the kept bodies under memory pressure. Unlike `clearConditionalCache` the identity is
  /// unchanged, so reads in flight may still keep theirs; a 304 to a purged body reads in full.
  func purgeConditionalCache() {
    validated.removeAll()
    validatedOrder.removeAll()
    validatedBytes = 0
  }
  /// Seeds the conditional cache with a validated body obtained outside this client (such as a
  /// notification-extension prefetch) so the next GET carries `If-None-Match`.
  func seedValidated(path: String, etag: String, data: Data) {
    remember(path, etag: etag, data: data, started: nextReadSequence())
  }
  func clearValidated(path: String) {
    validatedOrder.removeAll { $0 == path }
    if let old = validated.removeValue(forKey: path) { validatedBytes -= old.data.count }
  }
  private func remember(_ path: String, etag: String?, data: Data, started: UInt64) {
    if let current = validated[path], current.started > started { return }
    validatedOrder.removeAll { $0 == path }
    if let old = validated.removeValue(forKey: path) { validatedBytes -= old.data.count }
    // A body over the whole budget would evict everything else and still not fit.
    guard let etag, !etag.isEmpty, data.count <= Self.conditionalCacheByteLimit else { return }
    validated[path] = Validated(etag: etag, data: data, started: started)
    validatedOrder.append(path)
    validatedBytes += data.count
    while validatedOrder.count > Self.conditionalCacheLimit || validatedBytes > Self.conditionalCacheByteLimit {
      if let gone = validated.removeValue(forKey: validatedOrder.removeFirst()) { validatedBytes -= gone.data.count }
    }
  }
  /// Uploads and file downloads go on their own session, with a limit long enough for a large file on
  /// a slow connection. The API's short limit would cut one off while it was still moving.
  private var ownsFileSession = false
  private var _fileSession: URLSession?
  var fileSession: URLSession {
    // A supplied session carries every request.
    if injectedSession && sessionFactory == nil { return session }
    if let existing = _fileSession { return existing }
    let created = sessionFactory?() ?? Self.makeSession(baseURL: baseURL, cookieStorage: cookieStorage, limit: limits.file)
    _fileSession = created
    ownsFileSession = true
    return created
  }
  /// A file's bytes, such as an attachment, a picture or a recording.
  func file(_ path: String, authenticated: Bool = true) async throws -> Data {
    try await live {
      try await exchange(
        path: path, method: "GET", body: nil, contentType: nil, authenticated: authenticated,
        conditional: true, transfersFile: true).data
    }
  }
  /// One API call. `method` has no default, so a file is read with `file(_:)` and its longer limit.
  func data(
    path: String, method: String, body: Data? = nil, contentType: String? = nil,
    authenticated: Bool = true, primaryOriginOnly: Bool = false, transfersFile: Bool = false
  ) async throws -> Data {
    try await live {
      try await exchange(
        path: path, method: method, body: body, contentType: contentType,
        authenticated: authenticated, conditional: method == "GET",
        primaryOriginOnly: primaryOriginOnly, transfersFile: transfersFile).data
    }
  }
  private func request(path: String, method: String, contentType: String?, authenticated: Bool, route: DirectRoute? = nil) throws -> URLRequest {
    guard !retired else { throw CancellationError() }
    var request = URLRequest(url: try transportURL(path, on: route))
    // A direct route refuses cookies; it takes only the bearer.
    if route != nil { request.httpShouldHandleCookies = false }
    request.httpMethod = method
    request.timeoutInterval = method == "GET" ? 20 : 60
    // Without a local HTTP cache, a 304 reaches the app instead of being replaced by a cached body.
    request.cachePolicy = .reloadIgnoringLocalCacheData
    if authenticated, let token {
      request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    }
    if localCookieAuth && method != "GET" {
      request.setValue(baseURL.absoluteString, forHTTPHeaderField: "Origin")
      request.setValue(csrf, forHTTPHeaderField: "X-CSRF-Token")
    }
    if let contentType { request.setValue(contentType, forHTTPHeaderField: "Content-Type") }
    request.setValue("no-store", forHTTPHeaderField: "Cache-Control")
    // Names this device in the person's list of signed-in devices.
    request.setValue(Self.deviceKind, forHTTPHeaderField: "X-WildBots-Device")
    return request
  }
  private static var deviceKind: String {
    if ProcessInfo.processInfo.isiOSAppOnMac { return "Mac" }
    return UIDevice.current.userInterfaceIdiom == .pad ? "iPad" : "iPhone"
  }
  /// Only a write has a draft and a sent message to reassure about; a read just needs another try,
  /// as the web's client says it.
  static func unreachable(_ error: Error, read: Bool) -> Error {
    if error is CancellationError || (error as? URLError)?.code == .cancelled { return CancellationError() }
    return APIError(
      message: read
        ? APIError.unreachableRead
        : "Can't reach the app server. Your draft is kept; sent messages will be checked before retrying.",
      status: 503, code: "CONNECTION_UNAVAILABLE")
  }
  /// A direct route's listener refused the request before handling it; see docs/native-api.md.
  static func refusedByRoute(_ status: Int, _ data: Data) -> Bool {
    status == 403 && failure(status, data).code == "direct_route_refused"
  }
  private static func failure(_ status: Int, _ data: Data) -> APIError {
    let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    return APIError(
      message: object?["detail"] as? String ?? object?["error"] as? String
        ?? APIError.requestFailed(status), status: status,
      code: object?["code"] as? String,
      confirmRequired: object?["confirmRequired"] as? Bool ?? false, body: data)
  }
  /// The body with its ETag: a 304 answers with the validated body and its tag.
  private func exchange(
    path: String, method: String, body: Data?, contentType: String?, authenticated: Bool,
    conditional: Bool, primaryOriginOnly: Bool = false, transfersFile: Bool = false, sameBodyAs: String? = nil
  ) async throws -> (data: Data, etag: String?) {
    // Signed-out requests, such as sign-in, and primary-origin-only reads (such as route/pin
    // discovery) stay on the primary origin; a direct route refuses signed-out calls and cannot
    // advertise new pins.
    let route = !primaryOriginOnly && authenticated && token != nil ? activeRoute : nil
    // A request sent again on the primary origin goes only under the identity that first sent it.
    let sentToken = token
    let pinning = route.map { DirectTaskDelegate(pin: $0.certificateSha256) }
    var request = try self.request(path: path, method: method, contentType: contentType, authenticated: authenticated, route: route)
    request.httpBody = body
    // The entry whose validator goes out, which is the only body a 304 may answer with.
    let source = validated[path] != nil ? path : sameBodyAs ?? path
    let sent = conditional ? validated[source] : nil
    let generation = validatedGeneration
    let seq = nextReadSequence()
    if let sent { request.setValue(sent.etag, forHTTPHeaderField: "If-None-Match") }
    let (data, response): (Data, URLResponse)
    do { (data, response) = try await (transfersFile ? fileSession : session).data(for: request, delegate: pinning) } catch {
      if let route, token == sentToken, directRouteFailed(route, error: error, unsent: pinning?.refused == true, method: method) {
        return try await exchange(
          path: path, method: method, body: body, contentType: contentType,
          authenticated: authenticated, conditional: conditional,
          primaryOriginOnly: primaryOriginOnly, transfersFile: transfersFile, sameBodyAs: sameBodyAs)
      }
      throw Self.unreachable(error, read: method == "GET")
    }
    guard let response = response as? HTTPURLResponse else {
      throw APIError(message: "The server returned an invalid response.", status: 502)
    }
    // The server stopped serving this route to the app before handling the request.
    if let route, Self.refusedByRoute(response.statusCode, data) {
      _ = directRouteFailed(route, unsent: true, method: method)
      guard token == sentToken else { throw Self.failure(response.statusCode, data) }
      return try await exchange(
        path: path, method: method, body: body, contentType: contentType,
        authenticated: authenticated, conditional: conditional,
        primaryOriginOnly: primaryOriginOnly, transfersFile: transfersFile, sameBodyAs: sameBodyAs)
    }
    if response.statusCode == 304, conditional {
      // Reuse the body only if it is still the one this request validated. A sign-out or
      // identity change while the request was in flight clears it; then ask again in full.
      if let sent, let current = validated[source], current.etag == sent.etag {
        remember(path, etag: current.etag, data: current.data, started: seq)
        return (current.data, current.etag)
      }
      return try await exchange(
        path: path, method: method, body: body, contentType: contentType,
        authenticated: authenticated, conditional: false,
        primaryOriginOnly: primaryOriginOnly, transfersFile: transfersFile)
    }
    guard (200..<300).contains(response.statusCode) else {
      let failure = Self.failure(response.statusCode, data)
      // An assistant turned private while this read ran; the server dropped it, so read once more.
      if method == "GET", conditional, response.statusCode == 503, failure.code == "assistants_changed" {
        return try await exchange(
          path: path, method: method, body: body, contentType: contentType,
          authenticated: authenticated, conditional: false,
          primaryOriginOnly: primaryOriginOnly, transfersFile: transfersFile)
      }
      if authenticated, failure.isSessionExpired, path != "/api/auth/logout" {
        onSessionExpired?(failure, self, sentToken)
      }
      throw failure
    }
    // Only JSON is kept; file downloads can be large and are never polled.
    let etag = method == "GET" && response.mimeType == "application/json" ? response.value(forHTTPHeaderField: "ETag") : nil
    if method == "GET", generation == validatedGeneration { remember(path, etag: etag, data: data, started: seq) }
    return (data, etag)
  }
  /// Event streams stay open for hours, so they get their own session without the resource
  /// timeout. Tests that supply a session stream through it. Shared across `successor(token:)`
  /// clients and invalidated when a discarded client retires.
  private var injectedSession = false
  private var ownsStreamSession = false
  private var _streamSession: URLSession?
  var streamSession: URLSession {
    if let existing = _streamSession { return existing }
    if let factory = sessionFactory {
      let created = factory()
      _streamSession = created
      ownsStreamSession = true
      return created
    }
    if injectedSession {
      _streamSession = session
      return session
    }
    let created = Self.makeStreamSession(baseURL: baseURL, cookieStorage: cookieStorage)
    _streamSession = created
    ownsStreamSession = true
    return created
  }
  @MainActor private final class TimeoutFlag { var fired = false }
  /// Opens SSE response headers bounded by `streamConnectTimeout`, preventing a blackholed socket
  /// or stale direct route from stalling for the 70-second stream read timeout.
  private func openStreamBytes(
    for request: URLRequest,
    delegate: (any URLSessionTaskDelegate)?
  ) async throws -> (URLSession.AsyncBytes, URLResponse) {
    guard !retired, !Task.isCancelled else { throw CancellationError() }
    let expectedGeneration = sessionGeneration
    let timeout = streamConnectTimeout
    let connectTask = Task { @MainActor in
      // Re-check retirement and session generation right before creating the URLSession task so
      // an invalidated session is never passed to `bytes(for:delegate:)`.
      guard !self.retired, !Task.isCancelled, self.sessionGeneration == expectedGeneration else {
        throw CancellationError()
      }
      return try await self.streamSession.bytes(for: request, delegate: delegate)
    }
    let timedOut = TimeoutFlag()
    let watchdog = Task { @MainActor in
      try? await Task.sleep(for: timeout)
      guard !Task.isCancelled else { return }
      timedOut.fired = true
      connectTask.cancel()
    }
    defer { watchdog.cancel() }
    do {
      return try await withTaskCancellationHandler {
        try await connectTask.value
      } onCancel: {
        connectTask.cancel()
        watchdog.cancel()
      }
    } catch {
      if timedOut.fired { throw URLError(.timedOut) }
      throw error
    }
  }
  /// An open server event stream; read its `lines`. Anything but an open stream throws. A reader
  /// that stops before the stream ends cancels its `task`, so the connection closes with it.
  func events(_ path: String) async throws -> URLSession.AsyncBytes {
    try await live { try await openEvents(path) }
  }
  private func openEvents(_ path: String) async throws -> URLSession.AsyncBytes {
    guard !retired else { throw CancellationError() }
    let route = token != nil ? activeRoute : nil
    let sentToken = token
    let pinning = route.map { DirectTaskDelegate(pin: $0.certificateSha256) }
    var request = URLRequest(url: try transportURL(path, on: route))
    if route != nil { request.httpShouldHandleCookies = false }
    request.cachePolicy = .reloadIgnoringLocalCacheData
    request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
    if let token { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
    let (bytes, response): (URLSession.AsyncBytes, URLResponse)
    do { (bytes, response) = try await openStreamBytes(for: request, delegate: pinning) } catch {
      if let route, token == sentToken, directRouteFailed(route, error: error, unsent: pinning?.refused == true, method: "GET") {
        return try await openEvents(path)
      }
      throw error
    }
    let http = response as? HTTPURLResponse
    // The stream body is not read here. Event routes answer 401 or 404 themselves, so a 403 on a
    // route is the listener refusing it.
    if let route, http?.statusCode == 403 {
      bytes.task.cancel()
      _ = directRouteFailed(route, unsent: true, method: "GET")
      // Reopened only for the account that asked; another sign-in opens its own stream.
      guard token == sentToken else { throw APIError(message: "The change stream is unavailable.", status: 403) }
      return try await openEvents(path)
    }
    guard http?.statusCode == 200, http?.mimeType == "text/event-stream" else {
      if http?.statusCode == 401 {
        var body = Data()
        for try await byte in bytes {
          body.append(byte)
          if body.count >= 4096 { break }
        }
        bytes.task.cancel()
        let failure = Self.failure(401, body)
        if failure.isSessionExpired {
          onSessionExpired?(failure, self, sentToken)
        }
        throw failure
      }
      bytes.task.cancel()
      throw APIError(message: "The change stream is unavailable.", status: http?.statusCode ?? 0)
    }
    return bytes
  }
  func get<T: Decodable & SendableMetatype>(_ path: String, primaryOriginOnly: Bool = false) async throws -> T {
    try await live {
      let body = try await data(path: "/api" + path, method: "GET", primaryOriginOnly: primaryOriginOnly)
      return try await Self.decoded(body, from: "/api" + path)
    }
  }
  /// A poll read that skips decoding when the response is the body the caller last applied, named
  /// by its ETag, whether it came back as a 304 or in full. The value is nil then; otherwise it
  /// comes with the ETag to pass next time. A server without ETags always decodes.
  ///
  /// `sameBodyAs` names another path that may hold this read's body, such as a chat page asked for two
  /// ways. A path with no body of its own yet offers that one's validator, and takes its body if the
  /// server says nothing differs.
  func changed<T: Decodable & SendableMetatype>(
    _ path: String, since applied: String?, sameBodyAs other: String? = nil
  ) async throws -> (value: T?, etag: String?) {
    try await live {
      let response = try await exchange(
        path: "/api" + path, method: "GET", body: nil, contentType: nil, authenticated: true, conditional: true,
        sameBodyAs: other.map { "/api" + $0 })
      if let applied, response.etag == applied { return (nil, applied) }
      return (try await Self.decoded(response.data, from: "/api" + path), response.etag)
    }
  }
  func publicGet<T: Decodable & SendableMetatype>(_ path: String) async throws -> T {
    try await live { try await Self.decoded(await data(path: "/api" + path, method: "GET", authenticated: false), from: "/api" + path) }
  }
  func publicWrite<T: Decodable & SendableMetatype, V: Encodable>(_ path: String, _ value: V) async throws -> T {
    try await live {
      try await Self.decoded(
        await data(
          path: "/api" + path, method: "POST", body: JSONEncoder().encode(value),
          contentType: "application/json", authenticated: false), from: "/api" + path)
    }
  }
  func write<T: Decodable & SendableMetatype, V: Encodable>(
    _ path: String, _ value: V, method: String = "POST", contentType: String = "application/json"
  ) async throws -> T {
    try await live {
      try await Self.decoded(
        await data(
          path: "/api" + path, method: method, body: JSONEncoder().encode(value),
          contentType: contentType), from: "/api" + path)
    }
  }
  func delete(_ path: String) async throws {
    _ = try await data(path: "/api" + path, method: "DELETE")
  }
  /// `decode` away from the main actor. A long conversation, or a streamed reply patch four times
  /// a second, is large enough to cost frames there.
  static func decoded<T: Decodable & SendableMetatype>(_ data: Data, from path: String) async throws -> T {
    try await offMain { try decode(data, from: path) }
  }
  @concurrent nonisolated private static func offMain<R>(_ work: sending () throws -> sending R) async throws -> sending R {
    try work()
  }
  /// Decodes a server response. The person sees a friendly message; the log and `detail`
  /// keep the coding path that failed, so a contract break is diagnosable.
  nonisolated static func decode<T: Decodable>(_ data: Data, from path: String) throws -> T {
    do { return try JSONDecoder().decode(T.self, from: data) } catch {
      let detail = decodingDetail(error)
      let route = path.split(separator: "?", maxSplits: 1).first.map(String.init) ?? path
      log.error(
        "Could not decode \(String(describing: T.self), privacy: .public) from \(route, privacy: .public): \(detail, privacy: .public). \(String(describing: error), privacy: .private)"
      )
      throw APIError(
        message:
          "The app server returned an unreadable response. Check that its version supports this client.",
        status: 502, code: "INVALID_RESPONSE", detail: detail)
    }
  }
  /// The failing JSON location and reason, without any response values.
  nonisolated static func decodingDetail(_ error: Error) -> String {
    func path(_ keys: [CodingKey]) -> String {
      let joined = keys.map { $0.intValue.map { "[\($0)]" } ?? ".\($0.stringValue)" }.joined()
      let trimmed = joined.hasPrefix(".") ? String(joined.dropFirst()) : joined
      return trimmed.isEmpty ? "response" : trimmed
    }
    switch error as? DecodingError {
    case .keyNotFound(let key, let context): return "\(path(context.codingPath + [key])) is missing"
    case .valueNotFound(_, let context): return "\(path(context.codingPath)) is null"
    case .typeMismatch(let type, let context):
      return "\(path(context.codingPath)) is not \(String(describing: type))"
    case .dataCorrupted(let context):
      return context.codingPath.isEmpty ? "response is not valid JSON" : "\(path(context.codingPath)) is invalid"
    case .none: return String(describing: type(of: error))
    @unknown default: return "response could not be decoded"
    }
  }
  /// Builds the exact multipart header and footer shared by in-memory and file-backed uploads.
  nonisolated static func multipartParts(boundary: String, name: String, mime: String) -> (header: Data, footer: Data) {
    let safeName = name.replacingOccurrences(of: "\"", with: "_").replacingOccurrences(
      of: "\r", with: "_"
    ).replacingOccurrences(of: "\n", with: "_")
    let header = Data(
      "--\(boundary)\r\nContent-Disposition: form-data; name=\"file\"; filename=\"\(safeName)\"\r\nContent-Type: \(mime)\r\n\r\n"
        .utf8)
    let footer = Data("\r\n--\(boundary)--\r\n".utf8)
    return (header, footer)
  }

  /// Writes a multipart body to a sibling temporary file in fixed-size chunks so large uploads
  /// never hold copies of the file in memory.
  nonisolated static func writeMultipartBody(
    from fileURL: URL, boundary: String, name: String, mime: String, chunkSize: Int = 64 * 1024
  ) throws -> URL {
    let bodyURL = fileURL.deletingLastPathComponent()
      .appendingPathComponent(".multipart-\(UUID().uuidString).tmp")
    let (header, footer) = multipartParts(boundary: boundary, name: name, mime: mime)
    guard FileManager.default.createFile(atPath: bodyURL.path, contents: nil) else {
      throw APIError(message: "Couldn't prepare \(name) for upload.", status: 0)
    }
    do {
      let reader = try FileHandle(forReadingFrom: fileURL)
      defer { try? reader.close() }
      let writer = try FileHandle(forWritingTo: bodyURL)
      defer { try? writer.close() }
      try writer.write(contentsOf: header)
      var copied = 0
      while true {
        try Task.checkCancellation()
        guard let chunk = try reader.read(upToCount: chunkSize), !chunk.isEmpty else { break }
        copied += chunk.count
        if copied > UploadRules.maxBytes {
          throw APIError(
            message: "\(name) is larger than \(UploadRules.formatBytes(UploadRules.maxBytes)).",
            status: 413)
        }
        try writer.write(contentsOf: chunk)
      }
      try writer.write(contentsOf: footer)
      return bodyURL
    } catch {
      try? FileManager.default.removeItem(at: bodyURL)
      throw error
    }
  }

  /// Uploads one staged file by streaming its multipart body from a temporary file next to
  /// `fileURL`, deleting the temporary file on completion, failure, or cancellation.
  func upload(
    botId: String, name: String, mime: String, fileURL: URL,
    progress: (@MainActor @Sendable (Double) -> Void)? = nil
  ) async throws -> FileRef {
    try await live {
      try await sendUploadFile(botId: botId, name: name, mime: mime, fileURL: fileURL, progress: progress)
    }
  }

  private func sendUploadFile(
    botId: String, name: String, mime: String, fileURL: URL,
    progress: (@MainActor @Sendable (Double) -> Void)?
  ) async throws -> FileRef {
    guard UploadRules.mimeTypes.contains(mime) else {
      throw APIError(message: "Use \(UploadRules.kinds).", status: 415)
    }
    if let size = (try? fileURL.resourceValues(forKeys: [.fileSizeKey]).fileSize), size > UploadRules.maxBytes {
      throw APIError(
        message: "\(name) is larger than \(UploadRules.formatBytes(UploadRules.maxBytes)).",
        status: 413)
    }
    let boundary = "AgentInterface-\(UUID().uuidString)"
    let bodyURL = try await Task.detached(priority: .userInitiated) {
      try Self.writeMultipartBody(from: fileURL, boundary: boundary, name: name, mime: mime)
    }.value
    defer { try? FileManager.default.removeItem(at: bodyURL) }
    try Task.checkCancellation()
    let path = "/api/bots/\(Self.component(botId))/uploads"
    return try await performFileUpload(path: path, bodyURL: bodyURL, boundary: boundary, progress: progress)
  }

  private func performFileUpload(
    path: String, bodyURL: URL, boundary: String,
    progress: (@MainActor @Sendable (Double) -> Void)?
  ) async throws -> FileRef {
    let route = token != nil ? activeRoute : nil
    let sentToken = token
    let pinning = route.map { DirectTaskDelegate(pin: $0.certificateSha256, report: progress) }
    let taskDelegate: (any URLSessionTaskDelegate)?
    if let pinning { taskDelegate = pinning } else { taskDelegate = progress.map { UploadProgressDelegate(report: $0) } }
    var request = try self.request(
      path: path, method: "POST", contentType: "multipart/form-data; boundary=\(boundary)", authenticated: true, route: route)
    #if DEBUG
      if request.url?.host?.hasSuffix(".native-fixture.invalid") == true,
        let body = try? Data(contentsOf: bodyURL),
        let mutable = (request as NSURLRequest).mutableCopy() as? NSMutableURLRequest
      {
        URLProtocol.setProperty(body, forKey: "fixtureUploadBody", in: mutable)
        request = mutable as URLRequest
      }
    #endif
    let (result, response): (Data, URLResponse)
    do {
      (result, response) = try await fileSession.upload(
        for: request, fromFile: bodyURL, delegate: taskDelegate)
    } catch {
      if let route, token == sentToken, directRouteFailed(route, error: error, unsent: pinning?.refused == true, method: "POST") {
        return try await performFileUpload(path: path, bodyURL: bodyURL, boundary: boundary, progress: progress)
      }
      throw Self.unreachable(error, read: false)
    }
    guard let response = response as? HTTPURLResponse else {
      throw APIError(message: "The server returned an invalid response.", status: 502)
    }
    if let route, Self.refusedByRoute(response.statusCode, result) {
      _ = directRouteFailed(route, unsent: true, method: "POST")
      guard token == sentToken else { throw Self.failure(response.statusCode, result) }
      return try await performFileUpload(path: path, bodyURL: bodyURL, boundary: boundary, progress: progress)
    }
    guard (200..<300).contains(response.statusCode) else {
      let failure = Self.failure(response.statusCode, result)
      if failure.isSessionExpired { onSessionExpired?(failure, self, sentToken) }
      throw failure
    }
    return try await Self.decoded(result, from: path)
  }

  /// Uploads one attachment. `progress` hears the share of the request body sent, from 0 to 1.
  func upload(
    botId: String, name: String, mime: String, data: Data,
    progress: (@MainActor @Sendable (Double) -> Void)? = nil
  ) async throws -> FileRef {
    try await live { try await sendUpload(botId: botId, name: name, mime: mime, data: data, progress: progress) }
  }
  private func sendUpload(
    botId: String, name: String, mime: String, data: Data,
    progress: (@MainActor @Sendable (Double) -> Void)?
  ) async throws -> FileRef {
    guard UploadRules.mimeTypes.contains(mime) else {
      throw APIError(message: "Use \(UploadRules.kinds).", status: 415)
    }
    guard data.count <= UploadRules.maxBytes else {
      throw APIError(message: "\(name) is larger than \(UploadRules.formatBytes(UploadRules.maxBytes)).", status: 413)
    }
    let boundary = "AgentInterface-\(UUID().uuidString)"
    let (header, footer) = Self.multipartParts(boundary: boundary, name: name, mime: mime)
    var body = Data(capacity: header.count + data.count + footer.count)
    body.append(header)
    body.append(data)
    body.append(footer)
    let path = "/api/bots/\(Self.component(botId))/uploads"
    let route = token != nil ? activeRoute : nil
    let sentToken = token
    let pinning = route.map { DirectTaskDelegate(pin: $0.certificateSha256, report: progress) }
    // A direct route's delegate also reports progress; only one delegate fits a task.
    let taskDelegate: (any URLSessionTaskDelegate)?
    if let pinning { taskDelegate = pinning } else { taskDelegate = progress.map { UploadProgressDelegate(report: $0) } }
    var request = try self.request(
      path: path, method: "POST", contentType: "multipart/form-data; boundary=\(boundary)", authenticated: true, route: route)
    #if DEBUG
      // URLProtocol may not receive an upload task's body. Preserve the exact multipart bytes
      // only for the invalid-host fixture transport; Release uses the ordinary upload request.
      if request.url?.host?.hasSuffix(".native-fixture.invalid") == true,
        let mutable = (request as NSURLRequest).mutableCopy() as? NSMutableURLRequest
      {
        URLProtocol.setProperty(body, forKey: "fixtureUploadBody", in: mutable)
        request = mutable as URLRequest
      }
    #endif
    let (result, response): (Data, URLResponse)
    do {
      (result, response) = try await fileSession.upload(
        for: request, from: body, delegate: taskDelegate)
    } catch {
      if let route, token == sentToken, directRouteFailed(route, error: error, unsent: pinning?.refused == true, method: "POST") {
        return try await sendUpload(botId: botId, name: name, mime: mime, data: data, progress: progress)
      }
      throw Self.unreachable(error, read: false)
    }
    guard let response = response as? HTTPURLResponse else {
      throw APIError(message: "The server returned an invalid response.", status: 502)
    }
    if let route, Self.refusedByRoute(response.statusCode, result) {
      _ = directRouteFailed(route, unsent: true, method: "POST")
      guard token == sentToken else { throw Self.failure(response.statusCode, result) }
      return try await sendUpload(botId: botId, name: name, mime: mime, data: data, progress: progress)
    }
    guard (200..<300).contains(response.statusCode) else {
      let failure = Self.failure(response.statusCode, result)
      if failure.isSessionExpired { onSessionExpired?(failure, self, sentToken) }
      throw failure
    }
    return try await Self.decoded(result, from: path)
  }
}

/// Reports an upload's progress on the main actor. Checked Sendable: its only state is immutable.
private final class UploadProgressDelegate: NSObject, URLSessionTaskDelegate, Sendable {
  let report: @MainActor @Sendable (Double) -> Void
  init(report: @escaping @MainActor @Sendable (Double) -> Void) { self.report = report }
  func urlSession(
    _ session: URLSession, task: URLSessionTask, didSendBodyData bytesSent: Int64,
    totalBytesSent: Int64, totalBytesExpectedToSend: Int64
  ) {
    guard totalBytesExpectedToSend > 0 else { return }
    let fraction = Double(totalBytesSent) / Double(totalBytesExpectedToSend)
    Task { @MainActor in self.report(fraction) }
  }
}
