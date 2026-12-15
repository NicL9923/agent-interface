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
    XCTAssertTrue(CGImageDestinationFinalize(destination));let converted=try ShareImage.prepare(data as Data);XCTAssertEqual(converted.ext,"png");XCTAssertNotNil(UIImage(data:converted.data))
    XCTAssertThrowsError(try ShareImage.prepare(Data("not an image".utf8)))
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
}
