import Darwin
import Foundation

/// The journal holds something other than whole records. Only this can be moved aside: a journal
/// that merely cannot be opened still has every ID in it and is left alone.
public struct DamagedJournal: Error, Equatable, LocalizedError {
  public let url: URL
  public let message: String
  public var errorDescription: String? { message }
}

/// A durable record of every invocation this Mac accepted, as JSON lines in Application Support.
///
/// - An ID is written, and synced, before any work starts, so it never runs twice.
/// - Its result is written when it finishes and kept until the server acknowledges it. After
///   that only the fact that it finished, or that it may have run, remains.
/// - An ID that was accepted but has no result when the app starts again gets `uncertain`.
/// - A journal that exists but cannot be read stops the app from starting rather than being
///   replaced by an empty one, which would forget every ID it held.
/// - A write that fails part way is cut off again, so it never damages the next record.
public final class InvocationJournal: @unchecked Sendable {
  public enum Lookup: Equatable {
    /// Recorded now; the caller runs it.
    case started
    case inProgress
    case finished(ActionOutcome)
    /// The ID was used before with different arguments.
    case mismatch
  }

  struct Entry {
    var id: String
    var fingerprint: String
    var acceptedAt: Date
    var outcome: ActionOutcome?
    var finishedAt: Date?
    var acked = false
    var resultBytes = 0
  }

  public typealias Write = @Sendable (Int32, UnsafeRawPointer, Int) -> Int

  /// Every accepted ID is remembered this long from its acceptance, so a repeat is answered, not rerun.
  public static let ackedRetention: TimeInterval = 30 * 24 * 3600
  /// An unacknowledged result older than this loses its value, because the server's call ended
  /// long ago. Its ID stays for `ackedRetention` and a repeat answers `uncertain`.
  public static let unackedRetention: TimeInterval = 7 * 24 * 3600
  static let expiredOutcome = ActionOutcome.failure(
    ActionError(.uncertain, "This action finished more than 7 days ago and its result is no longer available."))
  static let compactAfterLines = 4000
  /// A delivered result larger than this is removed from the file at once, not at the next rewrite.
  static let compactAfterResultBytes = 4096
  static let deliveredOutcome = ActionOutcome.failure(
    ActionError(.failed, "This action already finished and its result was delivered."))
  /// Marks an ID salvaged from a damaged journal: what was asked is lost, so no request matches
  /// or mismatches it, and none runs.
  static let unknownFingerprint = "unknown"
  static let damagedOutcome = ActionOutcome.failure(
    ActionError(.uncertain, "The record of this action was damaged, so it may or may not have run."))

  /// What stays once the server has a result: never its content. "It may have run" stays as it is.
  static func retained(_ outcome: ActionOutcome) -> ActionOutcome {
    outcome.errorCode == .uncertain ? outcome : deliveredOutcome
  }

  private let url: URL
  private let now: @Sendable () -> Date
  private let lock = NSLock()
  private var entries: [String: Entry] = [:]
  private var order: [String] = []
  private var linesSinceCompaction = 0
  private let write: Write
  /// Where a failed append left a fragment that could not be cut off at once.
  private var truncateTo: off_t?

  public convenience init(url: URL, now: @escaping @Sendable () -> Date = Date.init) throws {
    try self.init(url: url, now: now, write: { Darwin.write($0, $1, $2) })
  }

  init(url: URL, now: @escaping @Sendable () -> Date = Date.init, write: @escaping Write) throws {
    self.url = url
    self.now = now
    self.write = write
    try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
    try load()
    // Anything accepted without a result was cut off by a quit or crash: it may have run.
    for id in order where entries[id]?.outcome == nil {
      entries[id]?.outcome = .failure(
        ActionError(.uncertain, "WildBots for Mac stopped while this action was running, so it may or may not have finished."))
      entries[id]?.finishedAt = now()
    }
    try compact()
  }

  /// Records `id` as accepted, or reports what is already known about it.
  public func begin(id: String, fingerprint: String) throws -> Lookup {
    try lock.withLock {
      if let entry = entries[id] {
        guard entry.fingerprint == fingerprint || entry.fingerprint == Self.unknownFingerprint else { return .mismatch }
        if let outcome = entry.outcome { return .finished(outcome) }
        return .inProgress
      }
      try append(["t": "accepted", "id": .string(id), "fp": .string(fingerprint), "at": .number(now().timeIntervalSince1970)])
      entries[id] = Entry(id: id, fingerprint: fingerprint, acceptedAt: now())
      order.append(id)
      return .started
    }
  }

  public func finish(id: String, outcome: ActionOutcome) throws {
    try lock.withLock {
      guard entries[id] != nil, entries[id]?.outcome == nil else { return }
      let finished = now()
      // Remembered first: the action has happened whether or not that can be written down.
      entries[id]?.outcome = outcome
      entries[id]?.finishedAt = finished
      let bytes = try append(
        ["t": "result", "id": .string(id), "outcome": outcome.json, "at": .number(finished.timeIntervalSince1970)])
      entries[id]?.resultBytes = bytes
    }
  }

  public func acknowledge(id: String) throws {
    let large = try lock.withLock { () -> Bool in
      guard let entry = entries[id], entry.outcome != nil, !entry.acked else { return false }
      // Dropped from memory first: a failed write only means it is sent once more after a restart.
      markDelivered(id)
      try append(["t": "acked", "id": .string(id)])
      return entry.resultBytes > Self.compactAfterResultBytes
    }
    if large || lock.withLock({ linesSinceCompaction }) >= Self.compactAfterLines { try? compact() }
  }

  private func markDelivered(_ id: String) {
    entries[id]?.acked = true
    if let outcome = entries[id]?.outcome { entries[id]?.outcome = Self.retained(outcome) }
  }

  /// Marks every waiting result delivered. Used when this Mac links again as a new device: the
  /// old device's results mean nothing to the new link. The IDs stay recorded and never rerun.
  public func discardUnacknowledged() throws {
    for (id, _) in unacknowledged() { try acknowledge(id: id) }
  }

  /// Results to send again after reconnecting, oldest first.
  public func unacknowledged() -> [(id: String, outcome: ActionOutcome)] {
    lock.withLock {
      order.compactMap { id in
        guard let entry = entries[id], !entry.acked, let outcome = entry.outcome else { return nil }
        return (id, outcome)
      }
    }
  }

  // MARK: Storage

  @discardableResult
  private func append(_ record: JSONValue) throws -> Int {
    let bytes = Array((record.serialized + "\n").utf8)
    let fd = open(url.path, O_WRONLY | O_APPEND | O_CREAT | O_CLOEXEC, 0o600)
    guard fd >= 0 else { throw ActionError(.failed, "The invocation journal could not be opened.") }
    defer { close(fd) }
    if let length = truncateTo {
      guard ftruncate(fd, length) == 0 else { throw ActionError(.failed, "The invocation journal could not be repaired.") }
      truncateTo = nil
    }
    let start = lseek(fd, 0, SEEK_END)
    guard start >= 0 else { throw ActionError(.failed, "The invocation journal could not be opened.") }
    do {
      try Self.writeAll(fd, bytes, with: write)
      guard fsync(fd) == 0 else { throw ActionError(.failed, "The invocation journal could not be saved.") }
    } catch {
      // A fragment left behind would be joined to the next record and read as damage.
      if ftruncate(fd, start) != 0 { truncateTo = start }
      throw error
    }
    linesSinceCompaction += 1
    return bytes.count
  }

  private static func writeAll(_ fd: Int32, _ bytes: [UInt8], with write: Write) throws {
    var written = 0
    while written < bytes.count {
      let result = bytes.withUnsafeBytes { buffer -> Int in
        guard let base = buffer.baseAddress else { return 0 }
        return write(fd, base + written, bytes.count - written)
      }
      if result < 0, errno == EINTR { continue }
      guard result > 0 else { throw ActionError(.failed, "The invocation journal could not be written.") }
      written += result
    }
  }

  /// Puts `lines` at `url` in one step: a whole new journal or the old one, never part of one.
  private static func replace(_ url: URL, with lines: [String], write: Write) throws {
    let temp = url.deletingLastPathComponent().appendingPathComponent(".journal-\(UUID().uuidString)")
    let failure = ActionError(.failed, "The invocation journal could not be rewritten.")
    let fd = open(temp.path, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0o600)
    guard fd >= 0 else { throw failure }
    defer { close(fd) }
    do {
      try writeAll(fd, Array(lines.map { $0 + "\n" }.joined().utf8), with: write)
      guard fsync(fd) == 0, rename(temp.path, url.path) == 0 else { throw failure }
    } catch {
      unlink(temp.path)
      throw error
    }
  }

  /// Reads the journal record by record. Only a torn final record, cut off by a crash in the
  /// middle of an append, is skipped; any other damage, or a journal that exists but cannot be
  /// read, throws so nothing is compacted over it and no action runs.
  private func load() throws {
    let fd = open(url.path, O_RDONLY | O_CLOEXEC)
    if fd < 0 {
      let code = errno
      if code == ENOENT { return }
      throw unreadable(String(cString: strerror(code)))
    }
    defer { close(fd) }
    var data = Data()
    var buffer = [UInt8](repeating: 0, count: 1 << 16)
    while true {
      let count = buffer.withUnsafeMutableBytes { read(fd, $0.baseAddress, $0.count) }
      if count < 0 {
        if errno == EINTR { continue }
        throw unreadable(String(cString: strerror(errno)))
      }
      if count == 0 { break }
      data.append(contentsOf: buffer[0..<count])
    }
    let records = data.split(separator: UInt8(ascii: "\n"), omittingEmptySubsequences: false)
    for (index, raw) in records.enumerated() where !raw.isEmpty {
      guard let text = String(data: Data(raw), encoding: .utf8), let record = try? JSONValue.parse(text) else {
        // Only the last record can lack its newline, and only a crash mid-append leaves it so.
        if index == records.count - 1 { continue }
        throw damaged("record \(index + 1) is damaged")
      }
      let last = index == records.count - 1
      guard let id = record["id"]?.stringValue, !id.isEmpty else {
        if last { continue }
        throw damaged("record \(index + 1) has no invocation ID")
      }
      switch record["t"]?.stringValue {
      case "accepted":
        // An accepted record is what stops an ID from running twice, so a malformed or repeated one
        // is damage, never something to skip.
        guard entries[id] == nil, let fingerprint = record["fp"]?.stringValue, !fingerprint.isEmpty,
          let seconds = record["at"]?.doubleValue
        else {
          if last { continue }
          throw damaged("record \(index + 1) is not a valid accepted invocation")
        }
        let at = Date(timeIntervalSince1970: seconds)
        entries[id] = Entry(id: id, fingerprint: fingerprint, acceptedAt: at)
        order.append(id)
      case "result":
        guard entries[id] != nil, let outcome = record["outcome"].flatMap(ActionOutcome.init(json:)) else { continue }
        entries[id]?.outcome = outcome
        entries[id]?.finishedAt = Date(
          timeIntervalSince1970: record["at"]?.doubleValue ?? 0)
        entries[id]?.resultBytes = raw.count
      case "acked":
        markDelivered(id)
      default:
        // An unknown or missing type may be a damaged acceptance; only a torn last record is skipped.
        if last { continue }
        throw damaged("record \(index + 1) has no known type")
      }
    }
  }

  private func unreadable(_ reason: String) -> ActionError { ActionError(.failed, explain(reason)) }
  private func damaged(_ reason: String) -> DamagedJournal { DamagedJournal(url: url, message: explain(reason)) }
  private func explain(_ reason: String) -> String {
    "The invocation journal at \(ActionError.quoted(url.path)) could not be read (\(reason)). WildBots for Mac runs no "
      + "actions until it can, so that none runs twice."
  }

  // MARK: Moving a damaged journal aside

  /// The person's explicit choice for a journal that stops the app. Keeps the damaged file beside
  /// the journal and starts a new one that holds every ID that can still be read from it.
  @discardableResult
  public static func moveAside(_ damage: DamagedJournal, now: Date = Date()) throws -> URL {
    let data = try Data(contentsOf: damage.url)
    let aside = damage.url.deletingLastPathComponent()
      .appendingPathComponent("journal-damaged-\(Int(now.timeIntervalSince1970))-\(UUID().uuidString.prefix(8)).jsonl")
    // A second name for the old file first, so the journal's own path never stands empty.
    guard Darwin.link(damage.url.path, aside.path) == 0 else {
      throw ActionError(.failed, "The damaged journal could not be kept, so it was not replaced.")
    }
    try replace(damage.url, with: salvage(data, now: now), write: { Darwin.write($0, $1, $2) })
    return aside
  }

  /// Every ID a damaged journal mentions, with whatever can still be trusted about it.
  private static func salvage(_ data: Data, now: Date) -> [String] {
    var order: [String] = []
    var found: [String: Entry] = [:]
    func remember(_ id: String) {
      guard !id.isEmpty, found[id] == nil else { return }
      found[id] = Entry(id: id, fingerprint: unknownFingerprint, acceptedAt: now)
      order.append(id)
    }
    func apply(_ record: JSONValue) {
      guard let id = record["id"]?.stringValue, !id.isEmpty else { return }
      remember(id)
      switch record["t"]?.stringValue {
      case "accepted":
        guard let fingerprint = record["fp"]?.stringValue, !fingerprint.isEmpty, let seconds = record["at"]?.doubleValue
        else { return }
        found[id]?.fingerprint = fingerprint
        found[id]?.acceptedAt = Date(timeIntervalSince1970: seconds)
      case "result": found[id]?.outcome = record["outcome"].flatMap(ActionOutcome.init(json:))
      case "acked": found[id]?.acked = true
      default: break
      }
    }
    let mentioned = try? NSRegularExpression(pattern: #""id":"([^"\\]{1,200})""#)
    for raw in data.split(separator: UInt8(ascii: "\n")) {
      let line = String(decoding: raw, as: UTF8.self)
      if let record = try? JSONValue.parse(line) {
        apply(record)
        continue
      }
      for match in mentioned?.matches(in: line, range: NSRange(line.startIndex..., in: line)) ?? [] {
        if let range = Range(match.range(at: 1), in: line) { remember(String(line[range])) }
      }
      // A fragment can be followed on its line by a whole record.
      var from = line.startIndex
      while let start = line.range(of: "{\"", range: from..<line.endIndex) {
        if let record = try? JSONValue.parse(String(line[start.lowerBound...])) { apply(record) }
        from = start.upperBound
      }
    }
    return order.flatMap { id -> [String] in
      guard let entry = found[id] else { return [] }
      let lost = entry.fingerprint == unknownFingerprint
      let outcome = lost ? damagedOutcome : entry.outcome.map { entry.acked ? retained($0) : $0 }
      var lines = [accepted(entry)]
      if let outcome { lines.append(result(id, outcome, at: entry.acceptedAt)) }
      if entry.acked { lines.append(acked(id)) }
      return lines
    }
  }

  private static func accepted(_ entry: Entry) -> String {
    JSONValue.object([
      "t": "accepted", "id": .string(entry.id), "fp": .string(entry.fingerprint),
      "at": .number(entry.acceptedAt.timeIntervalSince1970),
    ]).serialized
  }
  private static func result(_ id: String, _ outcome: ActionOutcome, at: Date) -> String {
    JSONValue.object(["t": "result", "id": .string(id), "outcome": outcome.json, "at": .number(at.timeIntervalSince1970)])
      .serialized
  }
  private static func acked(_ id: String) -> String {
    JSONValue.object(["t": "acked", "id": .string(id)]).serialized
  }

  /// Rewrites the journal with only what is still needed: unacknowledged results in full for 7
  /// days, and every ID with its fingerprint and whether it finished for 30 days from acceptance.
  public func compact() throws {
    try lock.withLock {
      let current = now()
      var keptOrder: [String] = []
      var lines: [String] = []
      for id in order {
        guard var entry = entries[id] else { continue }
        let finished = entry.finishedAt ?? entry.acceptedAt
        if entry.outcome != nil, current.timeIntervalSince(entry.acceptedAt) > Self.ackedRetention {
          entries[id] = nil
          continue
        }
        if !entry.acked, entry.outcome != nil, current.timeIntervalSince(finished) > Self.unackedRetention {
          // The value goes; the ID stays, so a late repeat is answered and never rerun.
          entry.outcome = Self.expiredOutcome
          entry.acked = true
          entries[id] = entry
        }
        keptOrder.append(id)
        lines.append(Self.accepted(entry))
        if let outcome = entry.outcome {
          lines.append(Self.result(id, entry.acked ? Self.retained(outcome) : outcome, at: finished))
          if entry.acked { lines.append(Self.acked(id)) }
        }
      }
      order = keptOrder
      try Self.replace(url, with: lines, write: write)
      truncateTo = nil
      linesSinceCompaction = 0
    }
  }
}
