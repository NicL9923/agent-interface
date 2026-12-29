import SwiftUI
import XCTest
import UIKit
import ImageIO
import UniformTypeIdentifiers
@testable import AgentInterface
final class ShareInboxTests:XCTestCase {
  func testPortraitResizesAndPreservesTransparency() throws {
    let format = UIGraphicsImageRendererFormat()
    format.scale = 1
    let image = UIGraphicsImageRenderer(size: CGSize(width: 1600, height: 800), format: format).image { context in
      UIColor.green.setFill()
      context.fill(CGRect(x: 0, y: 0, width: 800, height: 800))
    }
    let data = try PortraitUpload.prepare(image.pngData()!)
    let resized = try XCTUnwrap(UIImage(data: data)?.cgImage)
    XCTAssertEqual(resized.width, 512)
    XCTAssertEqual(resized.height, 256)
    XCTAssertTrue([CGImageAlphaInfo.premultipliedFirst, .premultipliedLast, .first, .last].contains(resized.alphaInfo))
    XCTAssertLessThanOrEqual(data.count, 2_000_000)
    XCTAssertThrowsError(try PortraitUpload.prepare(Data("bad".utf8)))
    XCTAssertThrowsError(try PortraitUpload.prepare(Data(count: PortraitUpload.maxInputBytes + 1)))
    // The source limit is inclusive. PNG decoders tolerate trailing bytes.
    var exactLimit = image.pngData()!
    exactLimit.append(Data(count: PortraitUpload.maxInputBytes - exactLimit.count))
    XCTAssertNoThrow(try PortraitUpload.prepare(exactLimit))
  }
  func testRejectsTraversalAndInvalidCaptureIdentity() {
    var value=SharedCapture(id:UUID().uuidString,scope:"account",text:"Shared webpage",files:["shared-1.pdf"],createdAt:Date())
    XCTAssertTrue(ShareInbox.valid(value));value.files=["../outside.pdf"];XCTAssertFalse(ShareInbox.valid(value));value.files=["shared.pdf"];value.id="../outside";XCTAssertFalse(ShareInbox.valid(value))
  }
  func testImageDataKeepsSupportedMIMEAndConvertsHEIC() throws {
    let image=UIGraphicsImageRenderer(size:CGSize(width:30,height:20)).image { context in UIColor.green.setFill();context.fill(CGRect(x:0,y:0,width:30,height:20)) }
    let png=image.pngData()!;XCTAssertEqual(try ShareImage.prepare(png).ext,"png")
    let jpeg=image.jpegData(compressionQuality:0.9)!;XCTAssertEqual(try ShareImage.prepare(jpeg).ext,"jpg")
    let data=NSMutableData();let destination=CGImageDestinationCreateWithData(data,UTType.heic.identifier as CFString,1,nil)!
    CGImageDestinationAddImage(destination,image.cgImage!,nil)
    XCTAssertTrue(CGImageDestinationFinalize(destination));let converted=try ShareImage.prepare(data as Data);XCTAssertEqual(converted.ext,"jpg");XCTAssertNotNil(UIImage(data:converted.data))
    XCTAssertThrowsError(try ShareImage.prepare(Data("not an image".utf8)))
  }
  func testASharedFileKeepsItsNameMadeSafe() {
    func name(_ suggested: String?, _ ext: String = "pdf", taken: [String] = []) -> String {
      ShareInbox.fileName(suggested, ext: ext, index: 1, taken: taken)
    }
    XCTAssertEqual(name("School calendar.pdf"), "School calendar.pdf")
    XCTAssertEqual(name("School calendar"), "School calendar.pdf")
    XCTAssertEqual(name("IMG_0042.HEIC", "jpg"), "IMG_0042.jpg", "The name says what was saved")
    XCTAssertEqual(name("Report v1.2"), "Report v1.2.pdf", "A version number is not a file type")
    XCTAssertEqual(name("../../etc/.hidden"), "hidden.pdf")
    XCTAssertEqual(name("invoice\u{202E}fdp.exe"), "invoicefdp.pdf", "No direction override, and the saved type ends the name")
    XCTAssertEqual(name("a\u{0}b\nc"), "abc.pdf")
    XCTAssertEqual(name(nil), "shared-1.pdf")
    XCTAssertEqual(name("  ...  "), "shared-1.pdf")
    XCTAssertEqual(name("Plan.pdf", taken: ["plan.pdf", "Plan (2).pdf"]), "Plan (3).pdf")
    XCTAssertLessThanOrEqual(name(String(repeating: "長", count: 500)).utf8.count, 200)
    for hostile in ["..", ".", "/", "\\", "a/..", ""] {
      let value = SharedCapture(id: UUID().uuidString, scope: "a", text: "", files: [name(hostile)], createdAt: Date())
      XCTAssertTrue(ShareInbox.valid(value), hostile)
    }
  }
  func testTheShareSheetStartsOnTheMainAssistantThenTheLastOneSharedTo() throws {
    var context = ShareContext(scope: "a", bots: [.init(id: "ranch", name: "Ranch"), .init(id: "kitchen", name: "Kitchen")])
    XCTAssertNil(context.preselected(lastUsed: nil), "Nothing to go on, so the person chooses")
    XCTAssertNil(context.preselected(lastUsed: "removed"))
    XCTAssertEqual(context.preselected(lastUsed: "kitchen")?.id, "kitchen")
    context.mainBotId = "ranch"
    XCTAssertEqual(context.preselected(lastUsed: "kitchen")?.id, "ranch")
    context.mainBotId = "removed"
    XCTAssertEqual(context.preselected(lastUsed: "kitchen")?.id, "kitchen")
    context.bots = [.init(id: "only", name: "Only")]
    XCTAssertEqual(context.preselected(lastUsed: nil)?.id, "only")
    // A share saved by an older sheet asks as before.
    let older = try JSONDecoder().decode(SharedCapture.self, from: Data(#"{"id":"x","scope":"a","text":"t","files":[],"createdAt":0}"#.utf8))
    XCTAssertNil(older.addsToDraft)
  }
  func testActualAppGroupQueueHonorsAccountAndExpiration() throws {
    let root=try XCTUnwrap(ShareInbox.root);try FileManager.default.createDirectory(at:root,withIntermediateDirectories:true)
    let scope=UUID().uuidString
    let capture=SharedCapture(id:UUID().uuidString,scope:scope,botId:"ranch",text:"https://example.invalid/shared",files:[],createdAt:Date())
    defer { ShareInbox.remove(capture) }
    try JSONEncoder().encode(capture).write(to:root.appendingPathComponent(capture.id + ".json"),options:.atomic)
    XCTAssertTrue(ShareInbox.pending(scope:scope).contains {$0.id==capture.id})
    XCTAssertFalse(ShareInbox.pending(scope:"another-account").contains {$0.id==capture.id})
    XCTAssertFalse(FileManager.default.fileExists(atPath:root.appendingPathComponent(capture.id + ".json").path))
  }
  func testBoundedCapture() {
    let value=SharedCapture(id:UUID().uuidString,scope:"account",text:"",files:Array(repeating:"a.pdf",count:11),createdAt:Date());XCTAssertFalse(ShareInbox.valid(value))
  }
  func testPruneOrphansDeletesOnlyStaleUnsavedUUIDDirectories() throws {
    let manager = FileManager.default
    let root = manager.temporaryDirectory.appendingPathComponent("share-inbox-\(UUID().uuidString)", isDirectory: true)
    let outside = manager.temporaryDirectory.appendingPathComponent("share-inbox-outside-\(UUID().uuidString)", isDirectory: true)
    try manager.createDirectory(at: root, withIntermediateDirectories: true)
    try manager.createDirectory(at: outside, withIntermediateDirectories: true)
    defer {
      try? manager.removeItem(at: root)
      try? manager.removeItem(at: outside)
    }
    let now = Date()
    func folder(_ name: String = UUID().uuidString, age: TimeInterval = 0) throws -> URL {
      let path = root.appendingPathComponent(name, isDirectory: true)
      try manager.createDirectory(at: path, withIntermediateDirectories: true)
      try manager.setAttributes([.creationDate: now.addingTimeInterval(-age)], ofItemAtPath: path.path)
      try Data("private shared content".utf8).write(to: path.appendingPathComponent("item.txt"))
      return path
    }
    let orphan = try folder(age: 172_800)
    let fresh = try folder()
    let saved = try folder(age: 172_800)
    try Data("{}".utf8).write(to: root.appendingPathComponent(saved.lastPathComponent + ".json"))
    let unrelated = try folder("unrelated", age: 172_800)
    try manager.setAttributes([.creationDate: now.addingTimeInterval(-172_800)], ofItemAtPath: outside.path)
    let link = root.appendingPathComponent(UUID().uuidString)
    try manager.createSymbolicLink(at: link, withDestinationURL: outside)

    ShareInbox.pruneOrphans(in: root, now: now)

    XCTAssertFalse(manager.fileExists(atPath: orphan.path), "Old unsaved files were retained")
    XCTAssertTrue(manager.fileExists(atPath: fresh.path), "A share still being prepared was removed")
    XCTAssertTrue(manager.fileExists(atPath: saved.path), "A saved draft's files were removed")
    XCTAssertTrue(manager.fileExists(atPath: unrelated.path), "An unrelated directory was removed")
    XCTAssertTrue(manager.fileExists(atPath: link.path), "A symbolic link was removed")
    XCTAssertTrue(manager.fileExists(atPath: outside.path), "A symbolic link target outside the inbox was removed")
  }
  func testSaveReopensEditsAndRejectsBlockedOrUnsafeCaptures() throws {
    let manager = FileManager.default
    let root = manager.temporaryDirectory.appendingPathComponent("share-inbox-\(UUID().uuidString)", isDirectory: true)
    try manager.createDirectory(at: root, withIntermediateDirectories: true)
    defer { try? manager.removeItem(at: root) }
    let now = Date()
    let capture = SharedCapture(id: UUID().uuidString, scope: "account", text: "Review before sending", files: ["item.txt"], createdAt: now)
    XCTAssertTrue(ShareInbox.valid(capture), "Valid share refused")
    try ShareInbox.save(capture, in: root)
    var edited = capture
    edited.text = "My edited shared text"
    edited.botId = "garden"
    try ShareInbox.save(edited, in: root)
    let restored = try JSONDecoder().decode(SharedCapture.self, from: Data(contentsOf: root.appendingPathComponent(capture.id + ".json")))
    XCTAssertEqual(restored.text, edited.text, "Edits were lost when reopening a saved share")
    XCTAssertEqual(restored.botId, "garden", "Assistant assignment was lost when reopening a saved share")

    let blocked = root.appendingPathComponent("not-a-directory")
    try Data().write(to: blocked)
    XCTAssertThrowsError(try ShareInbox.save(edited, in: blocked), "A failed save was reported as successful")

    let unsafe = SharedCapture(id: UUID().uuidString, scope: "account", text: "Review before sending", files: ["../outside.txt"], createdAt: now)
    XCTAssertFalse(ShareInbox.valid(unsafe), "A file escaped its capture directory")
    XCTAssertThrowsError(try ShareInbox.save(unsafe, in: root), "An invalid share was written")
    XCTAssertFalse(manager.fileExists(atPath: root.appendingPathComponent(unsafe.id + ".json").path), "An invalid share file was created")
  }
  func testTransferTextClearsOnSaveFailureAndPreservesRejectedText() throws {
    let manager = FileManager.default
    let root = manager.temporaryDirectory.appendingPathComponent("share-inbox-\(UUID().uuidString)", isDirectory: true)
    try manager.createDirectory(at: root, withIntermediateDirectories: true)
    defer { try? manager.removeItem(at: root) }
    let blocked = root.appendingPathComponent("not-a-directory")
    try Data().write(to: blocked)
    let capture = SharedCapture(id: UUID().uuidString, scope: "account", text: "Review before sending", files: ["item.txt"], createdAt: Date())

    var importing = capture
    var held: [String] = []
    XCTAssertThrowsError(
      try ShareInbox.transferText(&importing, hold: { held.append($0.text); return true }, save: { try ShareInbox.save($0, in: blocked) }),
      "A failed capture update was reported as successful"
    )
    XCTAssertTrue(importing.text.isEmpty, "Accepted text must be cleared even when saving fails")
    XCTAssertEqual(held, [capture.text], "Accepted text must be held once")

    try ShareInbox.save(importing, in: root)
    _ = try ShareInbox.transferText(&importing, hold: { held.append($0.text); return true }, save: { try ShareInbox.save($0, in: root) })
    let afterRetry = try JSONDecoder().decode(SharedCapture.self, from: Data(contentsOf: root.appendingPathComponent(capture.id + ".json")))
    XCTAssertEqual(held, [capture.text], "Retry must save the cleared capture without holding text twice")
    XCTAssertTrue(afterRetry.text.isEmpty, "Retry must keep the cleared text empty")

    var rejected = capture
    let accepted = try ShareInbox.transferText(&rejected, hold: { _ in false }, save: { _ in XCTFail("Rejected text was saved") })
    XCTAssertFalse(accepted, "Rejected transfer must report false")
    XCTAssertEqual(rejected.text, capture.text, "Rejected text must remain in the capture")
  }
  func testSharedTextReceiptMatchesOnlyItsCaptureAndPrunesExpiredReceipts() throws {
    let now = Date()
    let capture = SharedCapture(id: UUID().uuidString, scope: "account", text: "Review before sending", files: ["item.txt"], createdAt: now)
    var edited = capture
    edited.text = "My edited shared text"
    var twin = capture
    twin.id = UUID().uuidString

    // A receipt read back after a relaunch still knows its share's text, and only that share's text.
    let receipt = SharedTextReceipt(capture: capture.id, text: capture.text, at: now)
    let reread = try JSONDecoder().decode([SharedTextReceipt].self, from: JSONEncoder().encode([receipt]))
    let decoded = try XCTUnwrap(reread.first)
    XCTAssertTrue(decoded.matches(capture), "A saved receipt no longer matched its share")
    XCTAssertFalse(decoded.matches(edited), "New words typed into a share matched the text it already added")
    XCTAssertFalse(decoded.matches(twin), "The same words from another share matched")

    let stale = SharedTextReceipt(capture: twin.id, text: twin.text, at: now.addingTimeInterval(-ShareInbox.lifetime - 1))
    let kept = SharedTextReceipt.recording([receipt], in: [stale], now: now)
    XCTAssertEqual(kept, [receipt], "A receipt outlived the shares it can match, or a new one was dropped")
  }

  @MainActor func testShareCaptureGatesUploadsByTargetBotAndHouseholdReachability() throws {
    let store = AppStore()
    store.widgetSnapshotURL = nil
    var kitchen = fixtureBot("kitchen")
    kitchen.capabilities = ["uploads": Capability(supported: false, reason: "No uploads")]
    var ranch = fixtureBot("ranch", shared: false, owner: "one")
    ranch.capabilities = ["uploads": Capability(supported: true)]
    store.bootstrap = try minimalBootstrap(
      bots: [kitchen, ranch], capabilities: ["uploads": Capability(supported: false, reason: "Global off")])
    store.selectedBotId = "kitchen"

    // Target bot capability overrides both global uploads=false and the main window's selected bot.
    let ranchFiles = ShareCaptureView.addToDraftState(store: store, botId: "ranch", hasFiles: true, busy: false, waitingForSend: false)
    XCTAssertTrue(ranchFiles.enabled)
    XCTAssertNil(ranchFiles.hint)

    let kitchenFiles = ShareCaptureView.addToDraftState(store: store, botId: "kitchen", hasFiles: true, busy: false, waitingForSend: false)
    XCTAssertFalse(kitchenFiles.enabled)
    XCTAssertEqual(kitchenFiles.hint, "This assistant can't receive files.")

    let kitchenTextOnly = ShareCaptureView.addToDraftState(store: store, botId: "kitchen", hasFiles: false, busy: false, waitingForSend: false)
    XCTAssertTrue(kitchenTextOnly.enabled)
    XCTAssertNil(kitchenTextOnly.hint)

    // Main window chat read failure (store.connected == false) does not block Share when household is reachable.
    store.readFailedFor = "kitchen"
    XCTAssertFalse(store.connected)
    XCTAssertTrue(store.householdReachable)
    let stillReachable = ShareCaptureView.addToDraftState(store: store, botId: "ranch", hasFiles: true, busy: false, waitingForSend: false)
    XCTAssertTrue(stillReachable.enabled)
    XCTAssertNil(stillReachable.hint)

    // Device offline and session expiry block Share with the reconnect hint.
    store.deviceOffline = true
    let offline = ShareCaptureView.addToDraftState(store: store, botId: "ranch", hasFiles: true, busy: false, waitingForSend: false)
    XCTAssertFalse(offline.enabled)
    XCTAssertEqual(offline.hint, "Connect to add this. It stays saved here.")

    store.deviceOffline = false
    store.sessionExpired = true
    let expired = ShareCaptureView.addToDraftState(store: store, botId: "ranch", hasFiles: true, busy: false, waitingForSend: false)
    XCTAssertFalse(expired.enabled)
    XCTAssertEqual(expired.hint, "Connect to add this. It stays saved here.")
    store.suspend()
  }

  func testShareCaptureReadSharedFileLoadsAndEnforcesLimit() async throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("share-read-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }

    let smallURL = dir.appendingPathComponent("note.txt")
    let payload = Data("hello share".utf8)
    try payload.write(to: smallURL)
    let read = try await ShareCaptureView.readSharedFile(at: smallURL)
    XCTAssertEqual(read, payload)

    let largeURL = dir.appendingPathComponent("too-big.bin")
    FileManager.default.createFile(atPath: largeURL.path, contents: nil)
    let handle = try FileHandle(forWritingTo: largeURL)
    try handle.truncate(atOffset: UInt64(ShareImage.maxUploadBytes + 1))
    try handle.close()
    do {
      _ = try await ShareCaptureView.readSharedFile(at: largeURL)
      XCTFail("Expected fileReadTooLarge for oversized share file")
    } catch let error as CocoaError {
      XCTAssertEqual(error.code, .fileReadTooLarge)
    }
  }

  @MainActor func testReadAndUploadSharedFileAbortsWith409WhenDestinationChangesDuringRead() async throws {
    let fake = FakeServer { _ in
      .init(body: #"{"id":"file-1","name":"secret.txt","mime":"text/plain","size":6}"#)
    }
    let api = fake.api()
    let store = AppStore()
    store.widgetSnapshotURL = nil
    store.api = api
    let uploads = ["uploads": Capability(supported: true)]
    var mine = fixtureBot("private-bot", name: "Private", shared: false, owner: "one")
    mine.capabilities = uploads
    var shared = fixtureBot("shared-bot", name: "Shared")
    shared.capabilities = uploads
    store.bootstrap = try minimalBootstrap(bots: [mine, shared], capabilities: uploads)
    let expectedScope = try XCTUnwrap(store.scope)
    let fileURL = URL(fileURLWithPath: "/tmp/secret.txt")

    // Case 1: Picker choice (`currentBotId`) changes while the file read is suspended.
    final class PickerBot: @unchecked Sendable {
      private let lock = NSLock()
      private var id: String
      init(_ id: String) { self.id = id }
      var value: String {
        get { lock.withLock { id } }
        set { lock.withLock { id = newValue } }
      }
    }
    store.selectedBotId = "private-bot"
    let gen1 = store.generation
    let activePickerBot = PickerBot("private-bot")
    do {
      _ = try await ShareCaptureView.readAndUploadSharedFile(
        api: api,
        store: store,
        targetBotId: "private-bot",
        expectedScope: expectedScope,
        expectedGeneration: gen1,
        currentBotId: { activePickerBot.value },
        name: "secret.txt",
        url: fileURL,
        readFile: { _ in
          activePickerBot.value = "shared-bot"
          return Data("secret".utf8)
        }
      )
      XCTFail("Expected 409 when picker bot changed during suspended read")
    } catch let error as APIError {
      XCTAssertEqual(error.status, 409)
    }

    // Case 2: Store's selected assistant changes while the file read is suspended.
    store.selectedBotId = "private-bot"
    let gen2 = store.generation
    do {
      _ = try await ShareCaptureView.readAndUploadSharedFile(
        api: api,
        store: store,
        targetBotId: "private-bot",
        expectedScope: expectedScope,
        expectedGeneration: gen2,
        currentBotId: { "private-bot" },
        name: "secret.txt",
        url: fileURL,
        readFile: { _ in
          await MainActor.run { store.selectedBotId = "shared-bot" }
          return Data("secret".utf8)
        }
      )
      XCTFail("Expected 409 when selectedBotId changed during suspended read")
    } catch let error as APIError {
      XCTAssertEqual(error.status, 409)
    }

    // Case 3: Account generation changes while the file read is suspended.
    store.selectedBotId = "private-bot"
    let gen3 = store.generation
    do {
      _ = try await ShareCaptureView.readAndUploadSharedFile(
        api: api,
        store: store,
        targetBotId: "private-bot",
        expectedScope: expectedScope,
        expectedGeneration: gen3,
        currentBotId: { "private-bot" },
        name: "secret.txt",
        url: fileURL,
        readFile: { _ in
          await MainActor.run { store.generation = UUID() }
          return Data("secret".utf8)
        }
      )
      XCTFail("Expected 409 when generation changed during suspended read")
    } catch let error as APIError {
      XCTAssertEqual(error.status, 409)
    }

    XCTAssertTrue(fake.requests.isEmpty, "Zero uploads may fire after a destination change")
    store.suspend()
  }
}

/// A share saved with its assistant already chosen joins that chat without another tap, and only an empty one.
@MainActor final class ShareAutoAddTests: NativeContractTestCase {
  private func show(_ text: String, in store: AppStore) throws -> (window: UIWindow, capture: SharedCapture) {
    var capture = SharedCapture(id: UUID().uuidString, scope: try XCTUnwrap(store.scope), botId: "bot", text: text, files: [], createdAt: Date())
    capture.addsToDraft = true
    let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
    let window = UIWindow(windowScene: scene)
    window.rootViewController = UIHostingController(rootView: ShareCaptureView(capture: capture).appStore(store))
    window.isHidden = false
    return (window, capture)
  }

  func testAnEmptyChatTakesTheShareAtOnceAndNothingIsSent() async throws {
    let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
    server.versionDrafts()  // An assistant with nothing in its draft.
    value.draft = Draft(text: "", attachments: [], dirty: false)
    let shown = try show("Shared link", in: value)
    defer { shown.window.isHidden = true; ShareInbox.remove(shown.capture) }
    try await until { value.draft.text == "Shared link" }
    XCTAssertEqual(server.requestCount("/api/bots/bot/messages"), 0)
  }

  func testAChatWithAnUnfinishedMessageWaitsForTheAddButton() async throws {
    let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
    server.versionDrafts(text: "Half written", revision: 1)
    value.draft = Draft(text: "", attachments: [], dirty: false)
    let shown = try show("Shared link", in: value)
    defer { shown.window.isHidden = true; ShareInbox.remove(shown.capture) }
    try await until { value.draft.text == "Half written" }
    try await Task.sleep(for: .seconds(1))  // Absence: nothing joins a message the person is writing.
    XCTAssertEqual(value.draft.text, "Half written")
  }
}

final class Utf16LimitTests: XCTestCase {
  func testEmojiCountsUtf16UnitsAndClipNeverSplitsEmoji() {
    XCTAssertTrue(Utf16Limit.fits(String(repeating: "🐴", count: 25_000), 50_000))
    XCTAssertFalse(Utf16Limit.fits(String(repeating: "🐴", count: 25_001), 50_000))
    let clipped = Utf16Limit.clip(String(repeating: "🐴", count: 9), to: 5)
    XCTAssertEqual(clipped, "🐴🐴")
    XCTAssertEqual(clipped.utf16.count, 4)
  }

  func testCrlfCountsTwoUtf16UnitsPerLineEndingAndShareInboxRefusesOverflow() {
    // 9,000 lines of "abcd\r\n" is 45,000 Swift Characters, but 54,000 UTF-16 code units.
    let crlfText = String(repeating: "abcd\r\n", count: 9_000)
    XCTAssertEqual(crlfText.count, 45_000)
    XCTAssertEqual(crlfText.utf16.count, 54_000)
    XCTAssertFalse(Utf16Limit.fits(crlfText, 50_000))
    let capture = SharedCapture(
      id: UUID().uuidString,
      scope: "test",
      botId: nil,
      text: crlfText,
      files: [],
      createdAt: Date()
    )
    XCTAssertFalse(ShareInbox.valid(capture))
    // Clipping at an odd boundary before "\r\n" drops the whole CRLF grapheme instead of splitting it.
    XCTAssertEqual(Utf16Limit.clip("a\r\nb", to: 2), "a")
    XCTAssertEqual(Utf16Limit.clip("a\r\nb", to: 3), "a\r\n")
  }

  func testDraftCompositionCountsRealSeparatorsAndStagedUploads() {
    // Empty destination must NOT charge the 2-unit separator.
    XCTAssertTrue(DraftComposition.fits(
      existingText: "", existingAttachmentCount: 0,
      addingText: String(repeating: "a", count: 50_000), addingFileCount: 0, stagedUploads: 0))
    // 49,999 + separator (2) + 1 = 50,002 -> rejected.
    XCTAssertFalse(DraftComposition.fits(
      existingText: String(repeating: "a", count: 49_999), existingAttachmentCount: 0,
      addingText: "x", addingFileCount: 0, stagedUploads: 0))
    // 49,997 + separator (2) + 1 = 50,000 -> accepted.
    XCTAssertTrue(DraftComposition.fits(
      existingText: String(repeating: "a", count: 49_997), existingAttachmentCount: 0,
      addingText: "x", addingFileCount: 0, stagedUploads: 0))
    // Emoji counts as 2 UTF-16 code units.
    XCTAssertFalse(DraftComposition.fits(
      existingText: String(repeating: "🐴", count: 25_000), existingAttachmentCount: 0,
      addingText: "x", addingFileCount: 0, stagedUploads: 0))
    // Single-file addition respects stagedUploads capacity.
    let existing = Draft(text: "hi", attachments: (0..<9).map { FileRef(id: "f\($0)", name: "a.txt", mime: "text/plain") })
    XCTAssertNil(DraftComposition.prospectiveDraft(
      existing: existing, addingFiles: [FileRef(id: "new", name: "b.txt", mime: "text/plain")], stagedUploads: 1))
    // Duplicate file ID does not consume an extra slot.
    XCTAssertNotNil(DraftComposition.prospectiveDraft(
      existing: existing, addingFiles: [FileRef(id: "f0", name: "a.txt", mime: "text/plain")], stagedUploads: 1))
  }

  func testSharedFileReceiptAndRetentionCopyFromCreationTime() {
    let now = Date(timeIntervalSince1970: 1_800_000_000)
    let sixDaysAgo = now.addingTimeInterval(-6 * 86_400)
    let copy = ShareCaptureView.laterRetentionCopy(createdAt: sixDaysAgo, now: now)
    XCTAssertTrue(copy.contains("1 day"), copy)
    XCTAssertTrue(copy.contains("7 days after sharing"), copy)
    XCTAssertTrue(copy.contains("switch accounts"), copy)
    let expired = ShareCaptureView.laterRetentionCopy(createdAt: now.addingTimeInterval(-8 * 86_400), now: now)
    XCTAssertTrue(expired.contains("due to expire"), expired)

    let fresh = SharedFileReceipt(capture: "c1", fileName: "doc.pdf", at: now)
    let old = SharedFileReceipt(capture: "c2", fileName: "old.pdf", at: now.addingTimeInterval(-ShareInbox.lifetime - 1))
    let kept = SharedFileReceipt.recording(fresh, in: [old], now: now)
    XCTAssertEqual(kept, [fresh])
    XCTAssertTrue(fresh.matches(capture: "c1", fileName: "doc.pdf"))
    XCTAssertFalse(fresh.matches(capture: "c1", fileName: "other.pdf"))
  }

  @MainActor func testAddSharedFilePersistsImmediatelyAndRejectsOverflow() throws {
    let store = AppStore()
    store.widgetSnapshotURL = nil
    store.api = APIClient(baseURL: URL(string: "https://share-persist.invalid")!)
    store.bootstrap = try minimalBootstrap(bots: [fixtureBot("kitchen")])
    store.selectedBotId = "kitchen"
    store.draftReady = true
    store.draft = Draft(text: String(repeating: "a", count: 49_999), attachments: [], dirty: false)
    let draftKey = try XCTUnwrap(store.key(.draft, "kitchen"))
    let receiptKey = try XCTUnwrap(store.key(.sharedFileReceipts))
    defer {
      UserDefaults.standard.removeObject(forKey: draftKey)
      UserDefaults.standard.removeObject(forKey: receiptKey)
      store.suspend()
    }

    // 49,999 + "\n\n" + "x" = 50,002 -> refused, draft stays valid/sendable.
    XCTAssertFalse(store.addShared(text: "x", botId: "kitchen"))
    XCTAssertEqual(store.draft.text.utf16.count, 49_999)

    // File with persistImmediately writes to UserDefaults synchronously before returning.
    store.draft = Draft(text: "", attachments: [], dirty: false)
    let file = FileRef(id: "f-sync", name: "photo.jpg", mime: "image/jpeg")
    XCTAssertTrue(store.addShared(file: file, botId: "kitchen", persistImmediately: true))
    let saved: Draft = try XCTUnwrap(store.read(draftKey))
    XCTAssertEqual(saved.attachments.map(\.id), ["f-sync"])

    // Transfer receipt prevents duplicate import on reopen.
    store.recordSharedFile("cap-1", fileName: "photo.jpg")
    let capture = SharedCapture(id: "cap-1", scope: try XCTUnwrap(store.scope), botId: "kitchen", text: "", files: ["photo.jpg"], createdAt: Date())
    XCTAssertTrue(store.sharedFileAdded(capture, fileName: "photo.jpg"))
    XCTAssertFalse(store.sharedFileAdded(capture, fileName: "other.jpg"))
  }
}
