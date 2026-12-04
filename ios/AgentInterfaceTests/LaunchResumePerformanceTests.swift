import Foundation
import SwiftUI
import UIKit
import XCTest

@testable import AgentInterface

/// Tests for warm-resume blackholed socket eviction, speculative SSE reconnect, synchronous
/// Frame-0 `BootSnapshot` hydration and isolation, and parallelized launch/resume networking.
@MainActor final class LaunchResumePerformanceTests: XCTestCase {
  private func temporaryDirectory() -> URL {
    let url = FileManager.default.temporaryDirectory
      .appendingPathComponent("launch-resume-perf-\(UUID().uuidString)", isDirectory: true)
    addTeardownBlock { try? FileManager.default.removeItem(at: url) }
    return url
  }

  nonisolated private static func json(_ object: Any) -> String {
    String(decoding: try! JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]), as: UTF8.self)
  }

  nonisolated private static func bootstrapJSON(
    user: String = "one",
    bots: [String] = ["bot"]
  ) -> String {
    json([
      "user": ["id": user, "name": user.capitalized, "email": "\(user)@example.test"],
      "household": [],
      "preferences": ["presentation": "simple", "theme": "system", "favorites": [], "sections": [], "followBots": []],
      "bots": bots.map {
        ["id": $0, "name": $0.capitalized, "model": "test", "shared": true, "activity": "idle"] as [String: Any]
      },
      "capabilities": ["chat": ["supported": true]],
      "connection": ["connected": true],
      "csrfToken": "secret-csrf-token",
    ])
  }

  nonisolated private static func conversationJSON(
    botId: String = "bot",
    messages: [[String: Any]]
  ) -> String {
    json([
      "botId": botId,
      "messages": messages,
      "activity": ["state": "idle"],
      "approvals": [],
      "files": [],
      "draft": ["text": "", "attachments": []],
    ])
  }

  private func decode<T: Decodable>(_ text: String) throws -> T {
    try JSONDecoder().decode(T.self, from: Data(text.utf8))
  }

  private func clean(_ origin: URL, _ store: AppStore? = nil) {
    store?.suspend()
    UserDefaults.standard.removeObject(forKey: DeviceDefaults.expiry(origin))
    UserDefaults.standard.removeObject(forKey: DeviceDefaults.signedInScope)
    for user in ["one", "two"] {
      let scope = AppStore.scope(server: origin, userId: user)
      for key in UserDefaults.standard.dictionaryRepresentation().keys where key.hasPrefix("native.\(scope).") {
        UserDefaults.standard.removeObject(forKey: key)
      }
    }
    if let host = origin.host { FakeExchange.remove(host: host) }
  }

  // MARK: 1. Warm-resume socket eviction & bounded SSE connect timeout

  func testEvictConnectionsRotatesOwnedSessionsPreservesInjectedAndRespectsRetirement() {
    let origin = URL(string: "https://evict-\(UUID().uuidString.lowercased()).example.test")!
    let owned = APIClient(baseURL: origin)
    let firstSession = owned.session
    let firstStream = owned.streamSession
    XCTAssertEqual(owned.sessionGeneration, 0)

    owned.evictConnections()
    XCTAssertEqual(owned.sessionGeneration, 1)
    XCTAssertFalse(owned.session === firstSession, "Owned session must rotate on eviction")
    XCTAssertFalse(owned.streamSession === firstStream, "Owned stream session must rotate on eviction")
    XCTAssertTrue(
      owned.session.configuration.httpCookieStorage === firstSession.configuration.httpCookieStorage,
      "Cookie storage is preserved across rotation for localCookieAuth"
    )

    // Successor inherits session ownership cleanly; retiring the predecessor must not cancel the successor.
    let successor = owned.successor(token: "next-token")
    let successorSession = successor.session
    owned.retire()
    let retiredGen = owned.sessionGeneration
    owned.evictConnections()
    XCTAssertEqual(owned.sessionGeneration, retiredGen, "Retired client ignores eviction")
    XCTAssertTrue(successor.session === successorSession)
    successor.evictConnections()
    XCTAssertFalse(successor.session === successorSession, "Successor owns and rotates its session")
    successor.retire()

    // Injected test sessions without a sessionFactory remain intact while bumping sessionGeneration.
    let server = FakeServer()
    defer { FakeExchange.remove(host: server.origin.host!) }
    let injected = server.api()
    let injectedSession = injected.session
    injected.evictConnections()
    XCTAssertEqual(injected.sessionGeneration, 1)
    XCTAssertTrue(injected.session === injectedSession, "Injected test session is preserved")
  }

  func testResumeAndNetworkChangeEvictConnectionsAndKeepInFlightRequestsSafe() async throws {
    let server = FakeServer { request in
      if request.url?.path == "/api/bootstrap" { return .init(body: Self.bootstrapJSON(bots: ["bot"])) }
      if request.url?.path == "/api/bots/bot/conversation" {
        return .init(body: Self.conversationJSON(botId: "bot", messages: [["id": "m1", "role": "assistant", "text": "Hi"]]))
      }
      return .init(body: #"{"ok":true}"#)
    }
    let store = AppStore()
    store.widgetSnapshotURL = nil
    let api = server.api()
    var factoryCalls = 0
    api.sessionFactory = {
      factoryCalls += 1
      let config = URLSessionConfiguration.ephemeral
      config.protocolClasses = [FakeExchange.self]
      config.httpCookieStorage = nil
      config.urlCache = nil
      return URLSession(configuration: config)
    }
    store.api = api
    store.bootstrap = try decode(Self.bootstrapJSON(bots: ["bot"]))
    store.selectedBotId = "bot"
    store.conversationShown("bot", true)
    store.draftReady = true
    defer { clean(server.origin, store) }

    // Start an in-flight request before rotating sessions on resume.
    let releaseInFlight = server.hold(path: "/api/in-flight")
    let inFlight = Task { try await api.data(path: "/api/in-flight") }
    try await until { server.requests.contains { $0.url?.path == "/api/in-flight" } }

    store.suspend()
    let beforeGen = api.sessionGeneration
    await store.resume()
    XCTAssertEqual(api.sessionGeneration, beforeGen + 1, "Warm resume evicts connections")
    XCTAssertGreaterThanOrEqual(factoryCalls, 1)

    // The in-flight request started on the previous URLSession must finish cleanly (not be aborted).
    releaseInFlight()
    let payload = try await inFlight.value
    XCTAssertEqual(String(decoding: payload, as: UTF8.self), #"{"ok":true}"#)

    // Network path change also rotates connections.
    let beforePathGen = api.sessionGeneration
    api.networkChanged()
    XCTAssertEqual(api.sessionGeneration, beforePathGen + 1)
    api.routeCheck?.cancel()
  }

  func testStreamConnectTimeoutAbortsStalledStreamInsteadOfWaiting70Seconds() async throws {
    final class HangingStreamHost: FakeHost, @unchecked Sendable {
      let origin = URL(string: "https://hang-\(UUID().uuidString.lowercased()).example.test")!
      private let lock = NSLock()
      private var exchanges: [FakeExchange] = []
      var received: Int { lock.withLock { exchanges.count } }
      func receive(_ exchange: FakeExchange) {
        // Deliberately never send response headers (simulates a blackholed TCP socket).
        lock.withLock { exchanges.append(exchange) }
      }
    }
    let host = HangingStreamHost()
    defer { FakeExchange.remove(host: host.origin.host!) }
    let api = FakeExchange.client(for: host)
    api.streamConnectTimeout = .milliseconds(80)

    let started = ContinuousClock.now
    do {
      _ = try await api.events("/api/events?ping=10&state=1")
      XCTFail("Expected stalled SSE handshake to time out")
    } catch let error as URLError {
      XCTAssertEqual(error.code, .timedOut)
    }
    XCTAssertLessThan(ContinuousClock.now - started, .seconds(2))
    XCTAssertEqual(host.received, 1)
  }

  func testSpeculativeSSEReconnectHandsOffWithoutFlashingDisconnectedUI() async throws {
    final class StreamHost: FakeHost, @unchecked Sendable {
      let origin = URL(string: "https://spec-\(UUID().uuidString.lowercased()).example.test")!
      private let lock = NSLock()
      private var rosterStreams: [FakeExchange] = []
      private var chatStreams: [FakeExchange] = []
      var failNextChatStream = false
      var rosterCount: Int { lock.withLock { rosterStreams.count } }
      var chatCount: Int { lock.withLock { chatStreams.count } }
      func firstChatStream() -> FakeExchange? { lock.withLock { chatStreams.first } }
      func lastChatStream() -> FakeExchange? { lock.withLock { chatStreams.last } }
      func receive(_ exchange: FakeExchange) {
        let path = exchange.request.url?.path ?? ""
        if path == "/api/events" {
          lock.withLock { rosterStreams.append(exchange) }
          exchange.openStream()
          exchange.send("event: ping\ndata: 10\n\n")
          return
        }
        if path == "/api/bots/bot/events" {
          let shouldFail = lock.withLock { () -> Bool in
            if failNextChatStream {
              failNextChatStream = false
              return true
            }
            chatStreams.append(exchange)
            return false
          }
          if shouldFail {
            exchange.fail(URLError(.cannotConnectToHost))
            return
          }
          exchange.openStream()
          exchange.send("event: ping\ndata: 10\n\n")
          return
        }
        if path == "/api/bootstrap" {
          exchange.respond(status: 200, data: Data(LaunchResumePerformanceTests.bootstrapJSON(bots: ["bot"]).utf8))
          return
        }
        if path == "/api/bots/bot/conversation" {
          exchange.respond(
            status: 200,
            data: Data(LaunchResumePerformanceTests.conversationJSON(botId: "bot", messages: [["id": "m1", "role": "assistant", "text": "Hi"]]).utf8)
          )
          return
        }
        exchange.respond(status: 200, data: Data("{}".utf8))
      }
    }

    let host = StreamHost()
    let store = AppStore()
    store.widgetSnapshotURL = nil
    let api = FakeExchange.client(for: host)
    store.api = api
    store.bootstrap = try decode(Self.bootstrapJSON(bots: ["bot"]))
    store.selectedBotId = "bot"
    store.conversation = try decode(Self.conversationJSON(botId: "bot", messages: [["id": "m1", "role": "assistant", "text": "Hi"]]))
    store.draftReady = true
    store.conversationShown("bot", true)
    defer { clean(host.origin, store) }

    store.startPolling()
    try await until { host.rosterCount == 1 && host.chatCount == 1 && store.streamHeardAt != nil }
    let firstChat = try XCTUnwrap(host.firstChatStream())
    XCTAssertEqual(store.effectiveStreamSilence, .seconds(25), "?ping=10 tightens silence threshold to 25s")

    // A failing challenger must leave the healthy existing stream open and never flash outage UI.
    host.failNextChatStream = true
    store.speculativeReconnectStreams()
    try await until { store.conversationSpeculativeTask == nil }
    XCTAssertFalse(firstChat.stopped, "Failing challenger must not kill the healthy stream")
    XCTAssertNotNil(store.streamHeardAt)
    XCTAssertFalse(store.connectionShown)

    // Network path change triggers a successful speculative handoff without flashing disconnected UI.
    api.networkChanged()
    try await until { host.chatCount == 2 && firstChat.stopped }
    let secondChat = try XCTUnwrap(host.lastChatStream())
    XCTAssertFalse(secondChat.stopped)
    XCTAssertNotNil(store.streamHeardAt, "Speculative handoff never drops streamHeardAt to nil")
    XCTAssertFalse(store.connectionShown, "Healthy handoff never flashes disconnected UI")
    api.routeCheck?.cancel()
  }

  // MARK: 2. Synchronous Frame-0 BootSnapshot hydration & security/expiry/account isolation

  func testFrame0BootSnapshotHydratesSynchronouslyAndCapsMessagesAndBytes() throws {
    let root = temporaryDirectory()
    let origin = URL(string: "https://boot-\(UUID().uuidString.lowercased()).example.test")!
    let token = "valid-session-token"
    let bootURL = BootSnapshot.url(origin: origin.absoluteString, token: token, root: root)
    defer { clean(origin) }

    let bootstrap: Bootstrap = try decode(Self.bootstrapJSON(user: "one", bots: ["bot", "garden"]))
    let messages = (1...35).map { index in
      ["id": "m\(index)", "role": index % 2 == 0 ? "assistant" : "user", "text": "Message \(index)"] as [String: Any]
    }
    var chat: Conversation = try decode(Self.conversationJSON(botId: "bot", messages: messages))
    chat.messages.append(Message(id: "live-inflight", role: "assistant", text: "streaming"))

    let snapshot = BootSnapshot(savedAt: Date(), bootstrap: bootstrap, selected: "bot", conversation: chat)
    snapshot.write(bootURL)

    // Verify sanitization, message cap (~20), and size cap on disk.
    let raw = try Data(contentsOf: bootURL)
    XCTAssertLessThanOrEqual(raw.count, BootSnapshot.maximumBytes)
    XCTAssertFalse(String(decoding: raw, as: UTF8.self).contains("secret-csrf-token"))

    // Configure valid unexpired session + matching scope.
    UserDefaults.standard.set(ServerDate.string(Date(timeIntervalSinceNow: 3600)), forKey: DeviceDefaults.expiry(origin))
    UserDefaults.standard.set(AppStore.scope(server: origin, userId: "one"), forKey: DeviceDefaults.signedInScope)

    let server = FakeServer()
    defer { FakeExchange.remove(host: server.origin.host!) }
    // Frame 0: synchronous init — NO await, NO .task!
    let launched = AppStore(
      host: origin.absoluteString,
      offlineLibraryRoot: root,
      widgetSnapshotURL: nil,
      makeClient: { url in
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [FakeExchange.self]
        let client = APIClient(baseURL: url, session: URLSession(configuration: config))
        client.token = token
        return client
      },
      hydrateBootSnapshot: true
    )
    defer { launched.suspend() }

    XCTAssertNotNil(launched.bootstrap, "Frame 0 must paint real household UI synchronously")
    XCTAssertFalse(launched.connectingToHousehold, "LaunchStateView must not flash on Frame 0")
    XCTAssertEqual(launched.selectedBotId, "bot")
    XCTAssertEqual(launched.conversation?.messages.count, BootSnapshot.maximumMessages)
    XCTAssertEqual(launched.conversation?.messages.first?.id, "m16")
    XCTAssertEqual(launched.conversation?.messages.last?.id, "m35")
    XCTAssertFalse(launched.connected, "Read-only boot snapshot never authorizes writes before live refresh")
    XCTAssertFalse(launched.connectionShown, "Cold launch from boot snapshot does not flash outage banner")
  }

  func testBootSnapshotRefusesExpiredMismatchedAccountOrDifferentOriginAndWipesOnSignOut() async throws {
    let root = temporaryDirectory()
    let origin = URL(string: "https://iso-\(UUID().uuidString.lowercased()).example.test")!
    let token = "account-one-token"
    let bootURL = BootSnapshot.url(origin: origin.absoluteString, token: token, root: root)
    defer { clean(origin) }

    let bootstrap: Bootstrap = try decode(Self.bootstrapJSON(user: "one", bots: ["bot"]))
    let chat: Conversation = try decode(Self.conversationJSON(botId: "bot", messages: [["id": "m1", "role": "assistant", "text": "Private"]]))
    BootSnapshot(savedAt: Date(), bootstrap: bootstrap, selected: "bot", conversation: chat).write(bootURL)

    let makeClient: (URL) -> APIClient = { url in
      let config = URLSessionConfiguration.ephemeral
      config.protocolClasses = [FakeExchange.self]
      let client = APIClient(baseURL: url, session: URLSession(configuration: config))
      client.token = token
      return client
    }

    // 1. Expired session expiry refuses Frame-0 hydration.
    UserDefaults.standard.set(ServerDate.string(Date(timeIntervalSinceNow: -60)), forKey: DeviceDefaults.expiry(origin))
    let expiredStore = AppStore(host: origin.absoluteString, offlineLibraryRoot: root, widgetSnapshotURL: nil, makeClient: makeClient, hydrateBootSnapshot: true)
    XCTAssertNil(expiredStore.bootstrap, "Expired session must not hydrate Frame 0")

    // 2. Account-switch scope mismatch refuses Frame-0 hydration.
    UserDefaults.standard.set(ServerDate.string(Date(timeIntervalSinceNow: 3600)), forKey: DeviceDefaults.expiry(origin))
    UserDefaults.standard.set(AppStore.scope(server: origin, userId: "two"), forKey: DeviceDefaults.signedInScope)
    let switchedStore = AppStore(host: origin.absoluteString, offlineLibraryRoot: root, widgetSnapshotURL: nil, makeClient: makeClient, hydrateBootSnapshot: true)
    XCTAssertNil(switchedStore.bootstrap, "Mismatched signedInScope must block another member's snapshot")

    // 3. Different token scopes to a different file and refuses hydration.
    UserDefaults.standard.set(AppStore.scope(server: origin, userId: "one"), forKey: DeviceDefaults.signedInScope)
    let wrongTokenStore = AppStore(
      host: origin.absoluteString,
      offlineLibraryRoot: root,
      widgetSnapshotURL: nil,
      makeClient: { url in
        let c = makeClient(url); c.token = "different-token"; return c
      },
      hydrateBootSnapshot: true
    )
    XCTAssertNil(wrongTokenStore.bootstrap, "Different token must never read previous token's boot snapshot")

    // 4. Sign-out wipes BootSnapshot from disk.
    let validStore = AppStore(host: origin.absoluteString, offlineLibraryRoot: root, widgetSnapshotURL: nil, makeClient: makeClient, hydrateBootSnapshot: true)
    XCTAssertNotNil(validStore.bootstrap)
    XCTAssertTrue(FileManager.default.fileExists(atPath: bootURL.path))
    _ = await validStore.signOut(localOnly: true)
    XCTAssertFalse(FileManager.default.fileExists(atPath: bootURL.path), "Sign-out must wipe BootSnapshot")
  }

  // MARK: 3. Parallelized launch, non-blocking renewal, and redundant refetch elimination

  func testRestoreStartsBootstrapConversationAndStreamsConcurrentlyWithoutWaitingForRenewal() async throws {
    let root = temporaryDirectory()
    final class ParallelHost: FakeHost, @unchecked Sendable {
      let origin = URL(string: "https://par-\(UUID().uuidString.lowercased()).example.test")!
      private let lock = NSLock()
      private var seenPaths: [String] = []
      private var held: [String: DispatchSemaphore] = [:]
      private var streams: [FakeExchange] = []
      func hold(_ path: String) -> () -> Void {
        let gate = DispatchSemaphore(value: 0)
        lock.withLock { held[path] = gate }
        return { gate.signal() }
      }
      func count(_ path: String) -> Int { lock.withLock { seenPaths.filter { $0 == path }.count } }
      func receive(_ exchange: FakeExchange) {
        let path = exchange.request.url?.path ?? ""
        let gate = lock.withLock { () -> DispatchSemaphore? in
          seenPaths.append(path)
          return held.removeValue(forKey: path)
        }
        let respond = {
          if path == "/api/events" || path == "/api/bots/bot/events" {
            self.lock.withLock { self.streams.append(exchange) }
            exchange.openStream()
            exchange.send("event: ping\ndata: 10\n\n")
          } else if path == "/api/bootstrap" {
            exchange.respond(status: 200, data: Data(LaunchResumePerformanceTests.bootstrapJSON(bots: ["bot"]).utf8))
          } else if path == "/api/bots/bot/conversation" {
            exchange.respond(
              status: 200,
              data: Data(LaunchResumePerformanceTests.conversationJSON(botId: "bot", messages: [["id": "live-1", "role": "assistant", "text": "Fresh live reply"]]).utf8)
            )
          } else if path == "/api/auth/native/renew" {
            let renewed = ServerDate.string(Date(timeIntervalSinceNow: 7 * 24 * 3600))
            exchange.respond(status: 200, data: Data(LaunchResumePerformanceTests.json(["expiresAt": renewed]).utf8))
          } else {
            exchange.respond(status: 200, data: Data("{}".utf8))
          }
        }
        if let gate {
          DispatchQueue.global().async { gate.wait(); respond() }
        } else {
          respond()
        }
      }
    }

    let host = ParallelHost()
    let token = "parallel-token"
    let boot: Bootstrap = try decode(Self.bootstrapJSON(bots: ["bot"]))
    let cachedChat: Conversation = try decode(Self.conversationJSON(botId: "bot", messages: [["id": "cached-1", "role": "assistant", "text": "Cached"]]))
    BootSnapshot(savedAt: Date(), bootstrap: boot, selected: "bot", conversation: cachedChat)
      .write(BootSnapshot.url(origin: host.origin.absoluteString, token: token, root: root))
    // Expiry is 24h away (inside the 2-day renewal window, outside the <60s critical window).
    UserDefaults.standard.set(ServerDate.string(Date(timeIntervalSinceNow: 24 * 3600)), forKey: DeviceDefaults.expiry(host.origin))
    UserDefaults.standard.set(AppStore.scope(server: host.origin, userId: "one"), forKey: DeviceDefaults.signedInScope)

    let store = AppStore(
      host: host.origin.absoluteString,
      offlineLibraryRoot: root,
      widgetSnapshotURL: nil,
      makeClient: { _ in FakeExchange.client(for: host, token: token) },
      hydrateBootSnapshot: true
    )
    store.conversationShown("bot", true)
    defer { clean(host.origin, store) }

    // Hold both `/api/bootstrap` and `/api/auth/native/renew` to prove conversation refresh and SSE
    // streams start and finish concurrently without waiting behind either!
    let releaseBootstrap = host.hold("/api/bootstrap")
    let releaseRenew = host.hold("/api/auth/native/renew")
    defer { releaseBootstrap(); releaseRenew() }

    let restoreTask = Task { await store.restore() }

    // Active conversation updates AND both SSE streams connect BEFORE bootstrap or renewal answer!
    try await until {
      store.conversation?.messages.last?.text == "Fresh live reply"
        && host.count("/api/events") == 1
        && host.count("/api/bots/bot/events") == 1
        && host.count("/api/bootstrap") == 1
        && host.count("/api/auth/native/renew") == 1
    }

    releaseBootstrap()
    releaseRenew()
    await restoreTask.value
    // Absence check: confirm no delayed duplicate bootstrap or conversation fetch fires after connect.
    try await Task.sleep(for: .milliseconds(100))

    // Neither SSE connect fired a redundant duplicate bootstrap or conversation fetch!
    XCTAssertEqual(host.count("/api/bootstrap"), 1, "No duplicate bootstrap fetch on initial SSE connect")
    XCTAssertEqual(host.count("/api/bots/bot/conversation"), 1, "No duplicate conversation fetch on initial SSE connect")
  }

  /// Tapping a bot on Home calls `prepareSelection(..., navigate: false)` synchronously before
  /// pushing `.chat` onto `NavigationStack`. State (`selectedBotId`, `bot`, `conversation`, `turns`,
  /// `openingBotId`) must already match the tapped assistant before any async read runs, without
  /// triggering a redundant `conversationRequest`, and superseding an earlier preparation must not
  /// let the older task clear the newer `openingBotId`.
  func testPrepareSelectionSwitchesStateSynchronouslyAndPreservesNewerOpeningBotId() async throws {
    let root = temporaryDirectory()
    final class SelectionHost: FakeHost, @unchecked Sendable {
      let origin = URL(string: "https://select-\(UUID().uuidString.lowercased()).example.test")!
      func receive(_ exchange: FakeExchange) {
        let path = exchange.request.url?.path ?? ""
        if path == "/api/bootstrap" {
          exchange.respond(status: 200, data: Data(LaunchResumePerformanceTests.bootstrapJSON(bots: ["alpha", "beta"]).utf8))
        } else if path == "/api/bots/alpha/conversation" {
          exchange.respond(
            status: 200,
            data: Data(LaunchResumePerformanceTests.conversationJSON(botId: "alpha", messages: [
              ["id": "a-live", "role": "assistant", "text": "Alpha live"],
            ]).utf8)
          )
        } else if path == "/api/bots/beta/conversation" {
          exchange.respond(
            status: 200,
            data: Data(LaunchResumePerformanceTests.conversationJSON(botId: "beta", messages: [
              ["id": "b-live", "role": "assistant", "text": "Beta live"],
            ]).utf8)
          )
        } else if path.hasSuffix("/draft") {
          exchange.respond(status: 200, data: Data("null".utf8))
        } else {
          exchange.respond(status: 200, data: Data("{}".utf8))
        }
      }
    }

    let host = SelectionHost()
    let store = AppStore(
      host: host.origin.absoluteString,
      offlineLibraryRoot: root,
      widgetSnapshotURL: nil,
      makeClient: { _ in FakeExchange.client(for: host, token: "tok") },
      hydrateBootSnapshot: false
    )
    defer { clean(host.origin, store) }
    store.api = FakeExchange.client(for: host, token: "tok")
    store.bootstrap = try decode(Self.bootstrapJSON(bots: ["alpha", "beta"]))
    let cachedAlpha: Conversation = try decode(Self.conversationJSON(botId: "alpha", messages: [
      ["id": "a-1", "role": "assistant", "text": "Alpha cached"],
    ]))
    let cachedBeta: Conversation = try decode(Self.conversationJSON(botId: "beta", messages: [
      ["id": "b-1", "role": "assistant", "text": "Beta cached"],
    ]))
    store.conversationCache["alpha"] = cachedAlpha
    store.conversationCache["beta"] = cachedBeta
    await store.select("alpha", navigate: false)
    store.conversationRequest = nil

    // Synchronous switch to beta before pushing NavigationStack: Frame 0 sees beta, never alpha.
    let betaPrep = store.prepareSelection("beta", navigate: false)
    XCTAssertEqual(store.selectedBotId, "beta")
    XCTAssertEqual(store.bot?.id, "beta")
    XCTAssertEqual(store.conversation?.botId, "beta")
    XCTAssertEqual(store.turns.last?.messages.last?.text, "Beta cached")
    XCTAssertEqual(store.openingBotId, "beta")
    XCTAssertNil(store.conversationRequest, "Explicit navigation must not fire a redundant conversationRequest")

    // Superseding betaPrep with an alpha preparation: completing stale betaPrep must not clear alpha's openingBotId.
    let alphaPrep = store.prepareSelection("alpha", navigate: false)
    XCTAssertEqual(store.openingBotId, "alpha")
    await store.completeSelection(betaPrep)
    XCTAssertEqual(store.openingBotId, "alpha", "Stale selection completion must not clear a newer selection's openingBotId")

    await store.completeSelection(alphaPrep)
    XCTAssertNil(store.openingBotId)
    XCTAssertEqual(store.conversation?.messages.last?.text, "Alpha live")
  }

  /// Plain-text fast paths in `Markdown.attributed`, background `MarkdownCache.prewarm`, and cached
  /// `SolidBubble.fill` preserve exact rendering while avoiding redundant parser/regex/OKLab work.
  func testMarkdownFastPathCachePrewarmAndSolidBubbleCache() {
    let plain = "Sounds good, let us check the gate at 3pm."
    XCTAssertEqual(String(Markdown.attributed(plain).characters), plain)
    XCTAssertTrue(Markdown.bareLinks(plain).isEmpty)

    let entity = Markdown.attributed("Fish &amp; chips")
    XCTAssertEqual(String(entity.characters), "Fish & chips")

    let linked = Markdown.attributed("See https://example.com/status and ops@example.com.")
    XCTAssertEqual(linked.runs.compactMap { $0.link?.absoluteString }, [
      "https://example.com/status",
      "mailto:ops@example.com",
    ])

    let formatted = Markdown.attributed("Use **bold** and `code`")
    XCTAssertEqual(String(formatted.characters), "Use bold and code")

    MarkdownCache.shared.clear()
    let messages = [
      Message(id: "u1", role: "user", text: "Can you summarize **today**?"),
      Message(id: "a1", role: "assistant", text: "## Summary\n\nCheck https://example.com for details."),
    ]
    MarkdownCache.shared.prewarm(messages: messages)
    XCTAssertEqual(MarkdownCache.shared.blocks(messages[1].text).count, 2)
    XCTAssertEqual(String(MarkdownCache.shared.attributed("Summary").characters), "Summary")

    let firstFill = SolidBubble.fill("#2f6f4e")
    let secondFill = SolidBubble.fill("#2f6f4e")
    XCTAssertNotNil(firstFill)
    XCTAssertEqual(firstFill, secondFill)
  }

  /// `TranscriptTurns` treats a nil `unreadAnchor` and a caught-up `unreadAnchor` (both yielding a
  /// nil unread divider index) as equal so opening a caught-up chat does not re-render every turn on Frame 1.
  func testTranscriptTurnsEquatableIgnoresCaughtUpUnreadAnchor() {
    let turns = [
      ConversationTurn(id: "u1", messages: [
        Message(id: "u1", role: "user", text: "Hi", createdAt: "2026-11-10T09:00:00Z"),
        Message(id: "a1", role: "assistant", text: "Hello", createdAt: "2026-11-10T09:00:05Z"),
      ]),
      ConversationTurn(id: "u2", messages: [
        Message(id: "u2", role: "user", text: "Update?", createdAt: "2026-11-10T10:00:00Z"),
        Message(id: "a2", role: "assistant", text: "All clear", createdAt: "2026-11-10T10:00:05Z"),
      ]),
    ]
    let caughtUp = TranscriptUnreadAnchor(readAt: "2026-11-10T10:00:05Z", readMessageId: "a2")
    let unread = TranscriptUnreadAnchor(readAt: "2026-11-10T09:00:05Z", readMessageId: "a1")

    let beforeAnchor = TranscriptTurns(turns: turns, advanced: false, unreadAnchor: nil)
    let afterCaughtUp = TranscriptTurns(turns: turns, advanced: false, unreadAnchor: caughtUp)
    let withUnread = TranscriptTurns(turns: turns, advanced: false, unreadAnchor: unread)

    XCTAssertEqual(beforeAnchor, afterCaughtUp)
    XCTAssertNotEqual(beforeAnchor, withUnread)
  }

  /// Opening a cached 20-turn rich Markdown chat must switch selection synchronously and lay out
  /// Frame 0 of `ConversationView` without blocking the main thread on off-screen turns.
  func testConversationViewFrameZeroLayoutWithTwentyRichMarkdownTurns() throws {
    let root = temporaryDirectory()
    let origin = URL(string: "https://layout-\(UUID().uuidString.lowercased()).example.test")!
    let store = AppStore(
      host: origin.absoluteString,
      offlineLibraryRoot: root,
      widgetSnapshotURL: nil,
      hydrateBootSnapshot: false
    )
    defer { clean(origin, store) }
    store.bootstrap = try decode(Self.bootstrapJSON(bots: ["alpha", "beta"]))
    var rawMessages: [[String: Any]] = []
    for index in 1...20 {
      rawMessages.append([
        "id": "u-\(index)",
        "role": "user",
        "text": "Turn \(index): Please compare options for **scheduling** and summarize the trade-offs in a quick note.",
        "createdAt": String(format: "2026-11-10T10:%02d:00Z", index),
      ])
      rawMessages.append([
        "id": "a-\(index)",
        "role": "assistant",
        "text": """
          ### Plan \(index)

          Here is a breakdown for step \(index) with **bold** highlights, `inline_code`, and a link to https://example.com/plan/\(index).

          - First item covering the morning checklist and timing details
          - Second item covering coordination notes across the household
          - Third item verifying completion before evening

          ```swift
          let step = \(index)
          print("Step \\(step) ready")
          ```
          """,
        "createdAt": String(format: "2026-11-10T10:%02d:30Z", index),
      ])
    }
    let richChat: Conversation = try decode(Self.conversationJSON(botId: "beta", messages: rawMessages))
    store.conversationCache["beta"] = richChat
    MarkdownCache.shared.prewarm(messages: richChat.messages)

    let clock = ContinuousClock()
    func measureLayout<V: View>(_ label: String, _ view: V) -> Double {
      let start = clock.now
      let host = UIHostingController(rootView: view)
      let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 393, height: 852))
      window.rootViewController = host
      window.makeKeyAndVisible()
      host.view.layoutIfNeeded()
      let elapsed = start.duration(to: clock.now)
      window.isHidden = true
      let ms = Double(elapsed.components.seconds) * 1000 + Double(elapsed.components.attoseconds) / 1e15
      print(String(format: "[LaunchResumePerf] %@=%.2fms", label, ms))
      return ms
    }

    // Warm up UIKit/SwiftUI hosting once so we separate one-time process init from actual per-open cost.
    _ = measureLayout("warmupEmptyText", Text("Warmup"))

    // 1. Measure ConversationView with 0 messages (shell + header + ComposerView + UITextView)
    store.conversationCache["alpha"] = try decode(Self.conversationJSON(botId: "alpha", messages: []))
    _ = store.prepareSelection("alpha", navigate: false)
    let alphaBot = try XCTUnwrap(store.bot)
    _ = measureLayout("conv0TurnsFirst", NavigationStack { ConversationView(bot: alphaBot, edit: {}).appStore(store) })
    _ = measureLayout("conv0TurnsSecond", NavigationStack { ConversationView(bot: alphaBot, edit: {}).appStore(store) })

    // 2. Measure ConversationView with 3 turns vs 20 turns
    let threeTurnsChat: Conversation = try decode(Self.conversationJSON(botId: "beta", messages: Array(rawMessages.suffix(6))))
    store.conversationCache["beta"] = threeTurnsChat
    _ = store.prepareSelection("beta", navigate: false)
    let betaBot = try XCTUnwrap(store.bot)
    _ = measureLayout("conv3Turns", NavigationStack { ConversationView(bot: betaBot, edit: {}).appStore(store) })

    store.conversationCache["beta"] = richChat
    let selectStart = clock.now
    let prep = store.prepareSelection("beta", navigate: false)
    let selectElapsed = selectStart.duration(to: clock.now)
    XCTAssertEqual(prep.id, "beta")
    XCTAssertEqual(store.turns.count, 20)
    let selectMs = Double(selectElapsed.components.seconds) * 1000 + Double(selectElapsed.components.attoseconds) / 1e15
    print(String(format: "[LaunchResumePerf] prepareSelection=%.2fms", selectMs))

    let layout20Ms = measureLayout("conv20TurnsColdCode", NavigationStack { ConversationView(bot: betaBot, edit: {}).appStore(store) })
    _ = measureLayout("conv20TurnsWarmSecond", NavigationStack { ConversationView(bot: betaBot, edit: {}).appStore(store) })

    // 3. Isolate ScrollView { VStack } vs ScrollView { LazyVStack } vs no-defaultScrollAnchor on 20 turns
    let turns = store.turns
    _ = measureLayout("bareVStack20", ScrollView {
      VStack(alignment: .leading, spacing: 18) {
        TranscriptTurns(turns: turns, advanced: false, botId: "beta")
      }.padding(16)
    }.appStore(store))
    _ = measureLayout("bareLazyVStack20NoAnchor", ScrollView {
      LazyVStack(alignment: .leading, spacing: 18) {
        TranscriptTurns(turns: turns, advanced: false, botId: "beta")
      }.padding(16)
    }.appStore(store))
    _ = measureLayout("bareLazyVStack20BottomAnchor", ScrollView {
      LazyVStack(alignment: .leading, spacing: 18) {
        TranscriptTurns(turns: turns, advanced: false, botId: "beta")
      }.padding(16)
    }.transcriptInitialBottomAnchor().appStore(store))

    // 4. Isolate single turn components: ReplyContentView vs MessageView vs ComposerView
    let sampleMessage = richChat.messages.last!
    _ = measureLayout("singleReplyContent", ReplyContentView(message: sampleMessage, bubbles: true).appStore(store))
    _ = measureLayout("singleMessageView", MessageView(message: sampleMessage).appStore(store))
    _ = measureLayout("singleComposer", ComposerView(bot: betaBot, focused: .constant(false), onSent: {}).appStore(store))

    XCTAssertLessThan(selectMs, 100, "Synchronous prepareSelection took \(selectMs)ms")
    XCTAssertGreaterThan(layout20Ms, 0)
  }
}
