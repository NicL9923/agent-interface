import Foundation

@testable import AgentInterface

/// Records what the app asks Spotlight to do. A test can fail deletes, or hold the end of an index
/// write to order it against sign-out.
final class RecordingSpotlight: SpotlightIndexing, @unchecked Sendable {
  private enum Call {
    case index([SpotlightRecord]), delete([String]), deleteAll(succeeded: Bool)
  }
  private let lock = NSLock()
  private var log: [Call] = []
  private var held: (@Sendable (Bool) -> Void)?
  private var deletesFail = false
  private var deleteAllSucceeds = true
  private let holdsIndex: Bool
  init(holdingIndex: Bool = false) { holdsIndex = holdingIndex }

  var failDeletes: Bool { get { lock.withLock { deletesFail } } set { lock.withLock { deletesFail = newValue } } }
  var nextDeleteAllOk: Bool { get { lock.withLock { deleteAllSucceeds } } set { lock.withLock { deleteAllSucceeds = newValue } } }

  /// One line per call, naming each indexed record's title.
  var calls: [String] {
    lock.withLock {
      log.map {
        switch $0 {
        case .index(let records): "index " + records.map { "\($0.id)=\($0.title)" }.joined(separator: ",")
        case .delete(let ids): "delete " + ids.joined(separator: ",")
        case .deleteAll: "deleteAll"
        }
      }
    }
  }
  /// One line per call, saying whether a delete of everything succeeded.
  var events: [String] {
    lock.withLock {
      log.map {
        switch $0 {
        case .index(let records): "index:" + records.map(\.id).joined(separator: ",")
        case .delete(let ids): "delete:" + ids.joined(separator: ",")
        case .deleteAll(let succeeded): "deleteAll:\(succeeded)"
        }
      }
    }
  }
  var indexed: [[SpotlightRecord]] { lock.withLock { log.compactMap { if case .index(let records) = $0 { records } else { nil } } } }
  var deleted: [[String]] { lock.withLock { log.compactMap { if case .delete(let ids) = $0 { ids } else { nil } } } }
  var deleteAllCount: Int { lock.withLock { log.count { if case .deleteAll = $0 { true } else { false } } } }
  func clear() { lock.withLock { log = [] } }

  var isHolding: Bool { lock.withLock { held != nil } }
  func finishHeldIndex(ok: Bool = true) {
    let completion = lock.withLock {
      defer { held = nil }
      return held
    }
    completion?(ok)
  }

  func index(_ records: [SpotlightRecord]) { lock.withLock { log.append(.index(records)) } }
  func delete(ids: [String]) { lock.withLock { log.append(.delete(ids)) } }
  func deleteAll() { lock.withLock { log.append(.deleteAll(succeeded: true)) } }
  func index(_ records: [SpotlightRecord], completion: @escaping @Sendable (Bool) -> Void) {
    index(records)
    if holdsIndex { lock.withLock { held = completion } } else { completion(true) }
  }
  func delete(ids: [String], completion: @escaping @Sendable (Bool) -> Void) {
    delete(ids: ids)
    completion(!failDeletes)
  }
  func deleteAll(completion: @escaping @Sendable (Bool) -> Void) {
    let succeeded = lock.withLock {
      let succeeded = deleteAllSucceeds && !deletesFail
      log.append(.deleteAll(succeeded: succeeded))
      return succeeded
    }
    completion(succeeded)
  }
}
