import XCTest
@testable import AgentInterface

/// Stores against a server that holds chosen requests, so answers can arrive out of order.
@MainActor class HoldingHostTestCase: XCTestCase {
  /// A server that holds the requests `holding` names until the test releases them, so responses
  /// can arrive in another order than their requests.
  final class HoldingHost: FakeHost, @unchecked Sendable {
    let origin = URL(string: "https://hold-\(UUID().uuidString.lowercased()).example.test")!
    private let lock = NSLock()
    private var seen: [(request: URLRequest, body: Data?)] = []
    private var held: [(exchange: FakeExchange, reply: FakeServer.Reply, key: String)] = []
    private let answer: @Sendable (URLRequest, Data?) -> FakeServer.Reply
    private let holding: @Sendable (URLRequest, Data?) -> String?
    init(answer: @escaping @Sendable (URLRequest, Data?) -> FakeServer.Reply, holding: @escaping @Sendable (URLRequest, Data?) -> String? = { _, _ in nil }) {
      self.answer = answer
      self.holding = holding
    }
    func receive(_ exchange: FakeExchange) {
      let body = FakeExchange.body(exchange.request)
      let reply = answer(exchange.request, body), key = holding(exchange.request, body)
      lock.withLock {
        seen.append((exchange.request, body))
        if let key { held.append((exchange, reply, key)) }
      }
      if key == nil { exchange.respond(status: reply.status, data: Data(reply.body.utf8)) }
    }
    func release(_ key: String) {
      let ready = lock.withLock { () -> [(exchange: FakeExchange, reply: FakeServer.Reply, key: String)] in
        let ready = held.filter { $0.key == key }
        held.removeAll { $0.key == key }
        return ready
      }
      for item in ready { item.exchange.respond(status: item.reply.status, data: Data(item.reply.body.utf8)) }
    }
    func heldCount(_ key: String) -> Int { lock.withLock { held.filter { $0.key == key }.count } }
    var requests: [URLRequest] { lock.withLock { seen.map(\.request) } }
    func bodies(path: String) -> [[String: Any]] {
      lock.withLock { seen.filter { $0.request.url?.path == path }.compactMap { $0.body.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } } }
    }
    @MainActor func api() -> APIClient { FakeExchange.client(for: self) }
  }

  nonisolated static func json(_ object: Any) -> String {
    String(decoding: try! JSONSerialization.data(withJSONObject: object), as: UTF8.self)
  }

  var stores: [AppStore] = []

  var hosts: [HoldingHost] = []

  override func tearDown() async throws {
    for value in stores {
      value.suspend()
      if let scope = value.scope {
        for key in UserDefaults.standard.dictionaryRepresentation().keys where key.hasPrefix("native.\(scope).") { UserDefaults.standard.removeObject(forKey: key) }
      }
    }
    stores = []; hosts = []
    try await super.tearDown()
  }

  func store(_ host: HoldingHost) throws -> AppStore {
    let value = AppStore(); value.api = host.api()
    value.bootstrap = try JSONDecoder().decode(Bootstrap.self, from: Data(#"""
      {"user":{"id":"review-\#(UUID().uuidString)","name":"Tester","email":"t@example.test"},"household":[],
       "preferences":{"presentation":"simple","theme":"system","favorites":[],"sections":[],"followBots":[]},
       "bots":[{"id":"bot","name":"Bot","model":"test","shared":true,"activity":"idle"},
               {"id":"b","name":"B","model":"test","shared":true,"activity":"idle"}],
       "capabilities":{"chat":{"supported":true}},"connection":{"connected":true},"csrfToken":null}
      """#.utf8))
    stores.append(value); hosts.append(host)
    return value
  }
}
