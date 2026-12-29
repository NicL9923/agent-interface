import CryptoKit
import Foundation
import UniformTypeIdentifiers

struct SharedCapture: Codable, Identifiable {
  var id: String
  var scope: String
  var botId: String?
  var text: String
  var files: [String]
  var createdAt: Date
  /// Saved with an assistant already chosen, so the app adds it to that chat's draft without asking again
  /// when the draft is empty. Nothing is sent. Cleared once tried, or by Later.
  var addsToDraft: Bool? = nil
}
/// Shared text that already joined an assistant's draft. The app keeps these per account, so a share
/// retried after the app stopped before saving its emptied inbox copy adds its text once. A receipt
/// matches its share and that exact text: the same words from another share, or new words typed into
/// this one, still join. It is kept for as long as the inbox keeps a share.
struct SharedTextReceipt: Codable, Equatable {
  var capture: String
  var hash: String
  var at: Date
  init(capture: String, text: String, at: Date = Date()) {
    self.capture = capture
    hash = Self.hash(text)
    self.at = at
  }
  func matches(_ value: SharedCapture) -> Bool { capture == value.id && hash == Self.hash(value.text) }
  private static func hash(_ text: String) -> String { SHA256.hash(data: Data(text.utf8)).map { String(format: "%02x", $0) }.joined() }
  /// The receipts still worth keeping, with these added: a share older than the inbox keeps is gone.
  static func recording(_ new: [SharedTextReceipt], in kept: [SharedTextReceipt], now: Date = Date()) -> [SharedTextReceipt] {
    kept.filter { now.timeIntervalSince($0.at) < ShareInbox.lifetime } + new
  }
}
/// A shared file already durably added to an assistant's draft, so a crash before removing it
/// from the inbox does not re-upload or duplicate it on reopen.
struct SharedFileReceipt: Codable, Equatable {
  var capture: String
  var fileName: String
  var at: Date
  init(capture: String, fileName: String, at: Date = Date()) {
    self.capture = capture
    self.fileName = fileName
    self.at = at
  }
  func matches(capture id: String, fileName name: String) -> Bool { capture == id && fileName == name }
  static func recording(_ new: SharedFileReceipt, in kept: [SharedFileReceipt], now: Date = Date()) -> [SharedFileReceipt] {
    let live = kept.filter { now.timeIntervalSince($0.at) < ShareInbox.lifetime }
    return live.contains { $0.matches(capture: new.capture, fileName: new.fileName) } ? live : live + [new]
  }
}
struct ShareContext: Codable {
  struct Assistant: Codable, Identifiable { var id: String; var name: String }
  var scope: String
  var bots: [Assistant]
  var mainBotId: String? = nil
  /// The assistant the share sheet starts on: the main one, else the one last shared to, else the only one.
  func preselected(lastUsed: String?) -> Assistant? {
    for id in [mainBotId, lastUsed] {
      if let bot = bots.first(where: { $0.id == id }) { return bot }
    }
    return bots.count == 1 ? bots[0] : nil
  }
}
enum ShareInbox {
  static let group = "group.dev.agentinterface.shared"
  /// How long a share waits in the inbox before it is removed unread.
  static let lifetime: TimeInterval = 86400 * 7
  static var root: URL? { FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group)?.appendingPathComponent("ShareInbox", isDirectory: true) }
  static func context() -> ShareContext? { guard let root, let data = try? Data(contentsOf: root.appendingPathComponent("context.json")) else { return nil }; return try? JSONDecoder().decode(ShareContext.self, from: data) }
  static func setContext(_ value: ShareContext?) {
    guard let root else { return }
    try? FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    if let value, let data = try? JSONEncoder().encode(value) { try? data.write(to: root.appendingPathComponent("context.json"), options: .atomic) }
    else { try? FileManager.default.removeItem(at: root.appendingPathComponent("context.json")) }
  }
  static func save(_ capture: SharedCapture, in directory: URL? = Self.root) throws {
    guard valid(capture) else { throw CocoaError(.fileWriteInvalidFileName) }
    guard let directory else { throw CocoaError(.fileNoSuchFile) }
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    try JSONEncoder().encode(capture).write(to: directory.appendingPathComponent(capture.id + ".json"), options: .atomic)
  }
  /// Once accepted, clear the in-memory text before saving. If saving fails, the caller must
  /// keep this capture open and retry that save before allowing another import. `hold` must
  /// accept a share it already took without adding it again, because a relaunch can find the
  /// saved copy still holding text that was taken just before the app stopped.
  static func transferText(_ capture: inout SharedCapture, hold: (SharedCapture) -> Bool, save: (SharedCapture) throws -> Void) throws -> Bool {
    guard !capture.text.isEmpty else { return true }
    guard hold(capture) else { return false }
    capture.text = ""
    try save(capture)
    return true
  }
  static func pending(scope: String) -> [SharedCapture] {
    guard let root else { return [] }
    pruneOrphans(in: root)
    let files = (try? FileManager.default.contentsOfDirectory(at: root, includingPropertiesForKeys: nil)) ?? []
    return files.filter { $0.pathExtension == "json" && $0.lastPathComponent != "context.json" }.compactMap { url in
      guard let data = try? Data(contentsOf: url), let capture = try? JSONDecoder().decode(SharedCapture.self, from: data), valid(capture) else { return nil }
      if capture.scope != scope || Date().timeIntervalSince(capture.createdAt) > lifetime { remove(capture); return nil }
      return capture
    }.sorted { $0.createdAt < $1.createdAt }
  }
  /// An interrupted extension can leave files without a saved draft. Keep current
  /// work and any directory owned by a JSON capture; prune only old UUID folders.
  static func pruneOrphans(in directory: URL, now: Date = Date()) {
    let manager = FileManager.default
    let entries = (try? manager.contentsOfDirectory(at: directory,
      includingPropertiesForKeys: [.isDirectoryKey, .isSymbolicLinkKey, .creationDateKey])) ?? []
    for entry in entries where UUID(uuidString: entry.lastPathComponent) != nil {
      guard let values = try? entry.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey, .creationDateKey]),
        values.isDirectory == true, values.isSymbolicLink != true,
        let created = values.creationDate, now.timeIntervalSince(created) > 86400,
        !manager.fileExists(atPath: directory.appendingPathComponent(entry.lastPathComponent + ".json").path)
      else { continue }
      try? manager.removeItem(at: entry)
    }
  }
  /// The name a shared item keeps: what the other app called it, made safe to store beside the draft and
  /// to show in a chat, with the extension of what was actually saved. `taken` are this share's other names.
  static func fileName(_ suggested: String?, ext: String, index: Int, taken: [String]) -> String {
    var stem = suggested?.split(whereSeparator: { $0 == "/" || $0 == "\\" }).last.map(String.init) ?? ""
    // Control and direction-changing characters can make a name read as something else.
    stem.unicodeScalars.removeAll { CharacterSet.controlCharacters.contains($0) }
    let own = (stem as NSString).pathExtension
    if !own.isEmpty, UTType(filenameExtension: own)?.isDeclared == true { stem = (stem as NSString).deletingPathExtension }
    stem = String(stem.drop(while: { $0 == "." || $0.isWhitespace }).prefix(100))
    while stem.utf8.count > 180 { stem.removeLast() }
    stem = stem.trimmingCharacters(in: .whitespacesAndNewlines)
    if stem.isEmpty { stem = "shared-\(index)" }
    let cleaned = String(ext.filter { $0.isASCII && ($0.isLetter || $0.isNumber) }.prefix(10))
    let suffix = cleaned.isEmpty ? "bin" : cleaned
    var name = "\(stem).\(suffix)", number = 2
    while taken.contains(where: { $0.caseInsensitiveCompare(name) == .orderedSame }) {
      name = "\(stem) (\(number)).\(suffix)"
      number += 1
    }
    return name
  }
  static func valid(_ value: SharedCapture) -> Bool {
    UUID(uuidString: value.id) != nil && value.files.count <= 10 && Utf16Limit.fits(value.text, 50_000) && value.files.allSatisfy { !$0.isEmpty && !$0.contains("/") && !$0.contains("\\") && $0 != "." && $0 != ".." }
  }
  static func remove(_ value: SharedCapture) {
    guard valid(value), let root else { return }
    try? FileManager.default.removeItem(at: root.appendingPathComponent(value.id, isDirectory: true))
    try? FileManager.default.removeItem(at: root.appendingPathComponent(value.id + ".json"))
  }
  static func fileURLs(_ value: SharedCapture) -> [URL] {
    guard valid(value), let root else { return [] }
    return value.files.map { root.appendingPathComponent(value.id, isDirectory: true).appendingPathComponent($0) }
  }
}
