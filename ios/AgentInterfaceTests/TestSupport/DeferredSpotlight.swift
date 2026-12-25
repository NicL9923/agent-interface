import XCTest
@testable import AgentInterface

final class DeferredSpotlight: SpotlightIndexing, @unchecked Sendable {
  private let lock = NSLock()
  var events: [String] = []
  var nextDeleteAllOk = true
  private var heldIndex: (@Sendable (Bool) -> Void)?
  func index(_ records: [SpotlightRecord]) {}
  func delete(ids: [String]) {}
  func deleteAll() {}
  func index(_ records: [SpotlightRecord], completion: @escaping @Sendable (Bool) -> Void) {
    lock.withLock {
      events.append("index:\(records.map(\.id).joined(separator: ","))")
      heldIndex = completion
    }
  }
  func delete(ids: [String], completion: @escaping @Sendable (Bool) -> Void) {
    lock.withLock { events.append("delete:\(ids.joined(separator: ","))") }
    completion(true)
  }
  func deleteAll(completion: @escaping @Sendable (Bool) -> Void) {
    let ok = lock.withLock { () -> Bool in
      events.append("deleteAll:\(nextDeleteAllOk)")
      return nextDeleteAllOk
    }
    completion(ok)
  }
  func finishHeldIndex(ok: Bool = true) {
    let cb = lock.withLock { () -> (@Sendable (Bool) -> Void)? in
      let c = heldIndex
      heldIndex = nil
      return c
    }
    cb?(ok)
  }
  var isHolding: Bool { lock.withLock { heldIndex != nil } }
}
