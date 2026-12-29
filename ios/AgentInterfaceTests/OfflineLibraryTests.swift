import XCTest
@testable import AgentInterface

private struct OfflineFixture<T: Decodable>: Decodable { var response: T }
final class OfflineLibraryTests: XCTestCase {
  private func fixture<T: Decodable>(_ name: String, as type: T.Type) throws -> T {
    let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("Contract/" + name + ".json")
    return try JSONDecoder().decode(OfflineFixture<T>.self, from: Data(contentsOf: url)).response
  }
  func testProtectedSnapshotExcludesAuthoritySecurePromptsAndStreamingContent() throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: root) }
    let url = OfflineLibrary.url(origin: "https://one.test", token: "session", root: root)
    var bootstrap = try fixture("bootstrap", as: Bootstrap.self)
    bootstrap.csrfToken = "must-not-persist"
    var chat = try fixture("conversation", as: Conversation.self)
    chat.messages.append(Message(id: "stream-inflight", role: "assistant", text: "unfinished"))
    chat.messages.append(Message(id: "kept-note", role: "assistant", text: "I'll check first.", interim: true))
    let snapshot = OfflineLibrary(savedAt: Date(), bootstrap: bootstrap, conversations: [chat.botId: chat], selected: chat.botId)
    snapshot.write(url)
    let restored = try XCTUnwrap(OfflineLibrary.read(url))
    XCTAssertFalse(restored.bootstrap.connection.connected)
    XCTAssertTrue(restored.bootstrap.capabilities.isEmpty)
    XCTAssertNil(restored.bootstrap.csrfToken)
    let copy = try XCTUnwrap(restored.conversations[chat.botId])
    XCTAssertNil(copy.attention); XCTAssertNil(copy.draft); XCTAssertNil(copy.toolCalls)
    XCTAssertFalse(copy.messages.contains { $0.id == "stream-inflight" || $0.reasoning != nil || $0.toolCall != nil })
    // A saved progress line stays one, so it does not come back from the library as the assistant's answer.
    XCTAssertEqual(copy.messages.first { $0.id == "kept-note" }?.interim, true)
    XCTAssertFalse(String(decoding: try Data(contentsOf: url), as: UTF8.self).contains("must-not-persist"))
    XCTAssertNotEqual(url, OfflineLibrary.url(origin: "https://two.test", token: "session", root: root))
    XCTAssertNotEqual(url, OfflineLibrary.url(origin: "https://one.test", token: "different-account-session", root: root))
  }
  func testOldCorruptAndOversizedSnapshotsDoNotRestore() throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: root) }
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    let url = root.appendingPathComponent("snapshot.json")
    let snapshot = OfflineLibrary(savedAt: Date(timeIntervalSinceNow: -8 * 86400), bootstrap: try fixture("bootstrap", as: Bootstrap.self), conversations: [:])
    snapshot.write(url); XCTAssertNil(OfflineLibrary.read(url))
    try Data("broken".utf8).write(to: url); XCTAssertNil(OfflineLibrary.read(url))
    try Data(repeating: 0, count: OfflineLibrary.maximumBytes + 1).write(to: url); XCTAssertNil(OfflineLibrary.read(url))
  }
  func testByteBoundDropsWholeChatsRatherThanCuttingAnswers() throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: root) }
    let url = root.appendingPathComponent("snapshot.json")
    var chat = try fixture("conversation", as: Conversation.self)
    chat.messages = [Message(id: "large", role: "assistant", text: String(repeating: "a", count: OfflineLibrary.maximumBytes + 100))]
    OfflineLibrary(savedAt: Date(), bootstrap: try fixture("bootstrap", as: Bootstrap.self), conversations: [chat.botId: chat], selected: chat.botId).write(url)
    XCTAssertTrue(try XCTUnwrap(OfflineLibrary.read(url)).conversations.isEmpty)
    XCTAssertLessThanOrEqual(try Data(contentsOf: url).count, OfflineLibrary.maximumBytes)
  }
}


extension OfflineLibraryTests {
  func testRewritingAnotherChatDoesNotExtendAnOldChatsRetention() throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: root) }
    let url = root.appendingPathComponent("snapshot.json")
    let chat = try fixture("conversation", as: Conversation.self)
    let snapshot = OfflineLibrary(savedAt: Date(), bootstrap: try fixture("bootstrap", as: Bootstrap.self),
      conversations: ["old": chat, "fresh": chat], capturedAt: ["old": Date(timeIntervalSinceNow: -8 * 86400), "fresh": Date()])
    snapshot.write(url)
    let restored = try XCTUnwrap(OfflineLibrary.read(url))
    XCTAssertNil(restored.conversations["old"]); XCTAssertNotNil(restored.conversations["fresh"])
  }

  @MainActor func testWriterSkipsReencodingUnchangedSnapshotsIncludingImmediateSaves() async throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("offline-encode-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: root) }
    let url = OfflineLibrary.url(origin: "https://one.test", token: "session", root: root)
    let bootstrap = try fixture("bootstrap", as: Bootstrap.self)
    var chat = try fixture("conversation", as: Conversation.self)
    let writer = OfflineLibraryWriter()
    writer.delay = .milliseconds(20)

    let first = OfflineLibrary(savedAt: Date(timeIntervalSince1970: 1_000), bootstrap: bootstrap,
      conversations: [chat.botId: chat], selected: chat.botId, capturedAt: [chat.botId: Date(timeIntervalSince1970: 1_000)],
      recent: [chat.botId])
    writer.replace(first, at: url)
    try await until { FileManager.default.fileExists(atPath: url.path) && writer.encodeCount == 1 }
    let originalBytes = try Data(contentsOf: url)

    // Saving an unchanged snapshot with newer timestamps neither re-encodes nor rewrites the file.
    let sameContent = OfflineLibrary(savedAt: Date(timeIntervalSince1970: 2_000), bootstrap: bootstrap,
      conversations: [chat.botId: chat], selected: chat.botId, capturedAt: [chat.botId: Date(timeIntervalSince1970: 2_000)],
      recent: [chat.botId])
    writer.replace(sameContent, at: url)
    // Absence: no write follows, well past the writer's 20 ms delay.
    try await Task.sleep(for: .milliseconds(120))
    XCTAssertEqual(writer.encodeCount, 1)
    XCTAssertEqual(try Data(contentsOf: url), originalBytes)

    // An immediate save after an unchanged snapshot skips the delay without bypassing the unchanged check.
    writer.replace(sameContent, at: url, immediately: true)
    // Absence: no write follows, well past the writer's 20 ms delay.
    try await Task.sleep(for: .milliseconds(120))
    XCTAssertEqual(writer.encodeCount, 1)
    XCTAssertEqual(try Data(contentsOf: url), originalBytes)

    // A changed message encodes and writes.
    chat.messages.append(Message(id: "new-msg", role: "assistant", text: "Updated reply"))
    let changed = OfflineLibrary(savedAt: Date(timeIntervalSince1970: 3_000), bootstrap: bootstrap,
      conversations: [chat.botId: chat], selected: chat.botId, capturedAt: [chat.botId: Date(timeIntervalSince1970: 3_000)],
      recent: [chat.botId])
    writer.replace(changed, at: url, immediately: true)
    try await until { writer.encodeCount == 2 }
    XCTAssertNotEqual(try Data(contentsOf: url), originalBytes)
  }

  func testLibraryWithoutRecentFieldDecodesAndOrdersByCapturedAt() throws {
    let bootstrap = try fixture("bootstrap", as: Bootstrap.self)
    let chat = try fixture("conversation", as: Conversation.self)
    let now = Date()
    let library = OfflineLibrary(
      savedAt: now,
      bootstrap: bootstrap,
      conversations: ["zulu": chat, "alpha": chat, "mike": chat],
      selected: "alpha",
      capturedAt: [
        "zulu": now.addingTimeInterval(-300),
        "mike": now.addingTimeInterval(-200),
        "alpha": now.addingTimeInterval(-100),
      ],
      recent: nil
    )
    let encoded = try XCTUnwrap(library.encoded())
    var raw = try XCTUnwrap(JSONSerialization.jsonObject(with: encoded) as? [String: Any])
    raw.removeValue(forKey: "recent")
    let legacyData = try JSONSerialization.data(withJSONObject: raw)
    let decoded = try JSONDecoder().decode(OfflineLibrary.self, from: legacyData)
    XCTAssertNil(decoded.recent)
    XCTAssertEqual(decoded.orderedRecentKeys, ["zulu", "mike", "alpha"])
  }
}

extension OfflineLibraryTests {
  @MainActor
  func testKeptChatAndFileSurviveRecentEvictionAndAreRemovedOnSignOut() async throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: root) }
    let url = OfflineLibrary.url(origin: "https://one.test", token: "session", root: root)
    var chat = try fixture("conversation", as: Conversation.self)
    let file = FileRef(id: "file", name: "report.pdf", mime: "application/pdf")
    chat.messages = [Message(id: "reply", role: "assistant", text: "Report", files: [file]),
      Message(id: "new-inflight", role: "assistant", text: "unfinished")]
    let disk = OfflineCopies(library: url, botId: chat.botId)
    let copy = OfflineCopy(chat, at: Date())
    let staged = try await OfflineCopies.stage(copy)
    try disk.install(staged)
    let bytes = Data("report bytes".utf8)
    let download = try await OfflineCopies.stage(bytes)
    try disk.install(download, fileId: file.id)
    OfflineLibrary(savedAt: Date(), bootstrap: try fixture("bootstrap", as: Bootstrap.self),
      conversations: [:]).write(url)
    XCTAssertEqual(disk.read()?.chat.messages.map(\.text), ["Report"])
    XCTAssertNil(disk.read()?.chat.confirmations)
    XCTAssertNil(disk.read()?.chat.draft)
    XCTAssertEqual(try disk.data(file.id), bytes)
    XCTAssertNil(disk.read(now: copy.expires))
    XCTAssertNil(OfflineCopies(library: url, botId: "another").read())
    let other = OfflineLibrary.url(origin: "https://one.test", token: "another", root: root)
    XCTAssertNil(OfflineCopies(library: other, botId: chat.botId).read())
    try disk.remove(file.id)
    XCTAssertThrowsError(try disk.data(file.id))
    XCTAssertNotNil(disk.read())
    OfflineLibraryWriter().remove(at: url)
    XCTAssertNil(disk.read())
    XCTAssertEqual(try disk.usage(), 0)
  }

  func testPruneExpiredRemovesOldCopiesAndKeepsFreshOnes() async throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("prune-copies-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: root) }
    let url = OfflineLibrary.url(origin: "https://one.test", token: "session", root: root)
    let now = Date()

    var oldChat = try fixture("conversation", as: Conversation.self)
    oldChat.botId = "old-bot"
    let oldDisk = OfflineCopies(library: url, botId: "old-bot")
    let oldStaged = try await OfflineCopies.stage(OfflineCopy(oldChat, at: now.addingTimeInterval(-8 * 86400)))
    try oldDisk.install(oldStaged)

    var freshChat = try fixture("conversation", as: Conversation.self)
    freshChat.botId = "fresh-bot"
    let freshDisk = OfflineCopies(library: url, botId: "fresh-bot")
    let freshStaged = try await OfflineCopies.stage(OfflineCopy(freshChat, at: now))
    try freshDisk.install(freshStaged)

    let keptRoot = url.deletingPathExtension().appendingPathExtension("kept")
    for dir in try FileManager.default.contentsOfDirectory(at: keptRoot, includingPropertiesForKeys: nil) {
      let manifest = dir.appendingPathComponent("chat.json")
      let data = try Data(contentsOf: manifest)
      if let copy = try? JSONDecoder().decode(OfflineCopy.self, from: data), copy.chat.botId == "old-bot" {
        try FileManager.default.setAttributes([.modificationDate: now.addingTimeInterval(-8 * 86400)], ofItemAtPath: manifest.path)
      }
    }

    OfflineCopies.pruneExpired(library: url, now: now)
    XCTAssertNil(oldDisk.read(now: now))
    XCTAssertNotNil(freshDisk.read(now: now))
  }
}
