import CryptoKit
import ImageIO
import os
import UIKit
import UniformTypeIdentifiers
import XCTest
@testable import AgentInterface

/// Picked photos are staged from files on disk, never whole in memory, and no picker copy is left behind.
final class AttachmentStagingTests: XCTestCase {
  private var directory: URL!
  private let now = Date(timeIntervalSince1970: 1_800_000_000)

  override func setUpWithError() throws {
    directory = FileManager.default.temporaryDirectory.appendingPathComponent("staging-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
  }
  override func tearDownWithError() throws {
    try? FileManager.default.removeItem(at: directory)
  }

  /// Writes a solid image of `width` by `height` as `type` into its own folder, as a picker hands one over.
  private func image(_ type: UTType, width: Int = 4, height: Int = 4, name: String = "picked") throws -> URL {
    let folder = directory.appendingPathComponent("picked-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    let url = folder.appendingPathComponent("\(name).\(type.preferredFilenameExtension ?? "img")")
    let context = try XCTUnwrap(CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
      space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
    context.setFillColor(red: 0.2, green: 0.5, blue: 0.3, alpha: 1)
    context.fill(CGRect(x: 0, y: 0, width: width, height: height))
    let destination = try XCTUnwrap(CGImageDestinationCreateWithURL(url as CFURL, type.identifier as CFString, 1, nil))
    CGImageDestinationAddImage(destination, try XCTUnwrap(context.makeImage()), nil)
    XCTAssertTrue(CGImageDestinationFinalize(destination))
    return url
  }
  private func pixelSize(_ url: URL) throws -> (Int, Int) {
    let source = try XCTUnwrap(CGImageSourceCreateWithURL(url as CFURL, nil))
    let properties = try XCTUnwrap(CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any])
    return (properties[kCGImagePropertyPixelWidth] as? Int ?? 0, properties[kCGImagePropertyPixelHeight] as? Int ?? 0)
  }
  private func clean(_ staging: AttachmentUploads.Staging) {
    for file in staging.staged { try? FileManager.default.removeItem(at: file.url.deletingLastPathComponent()) }
  }

  func testAPhotoTheServerTakesMovesIntoItsUploadFolderUnchangedAndNamed() throws {
    let picked = try image(.jpeg)
    let bytes = try Data(contentsOf: picked)
    let staging = AttachmentUploads.stageImageFiles([picked], named: "Photo", at: now, slots: 10)
    defer { clean(staging) }
    let staged = try XCTUnwrap(staging.staged.first)
    XCTAssertEqual(staging.problems, [])
    XCTAssertEqual(staged.name, UploadRules.imageName("Photo", at: now, index: 0, ext: "jpg"))
    XCTAssertEqual(staged.mime, "image/jpeg")
    XCTAssertEqual(staged.size, bytes.count)
    XCTAssertEqual(try Data(contentsOf: staged.url), bytes, "Sent as picked, not re-encoded")
    XCTAssertFalse(FileManager.default.fileExists(atPath: picked.path), "Moved, so no second copy is left")
  }

  /// A camera-like source standing in for HEIC, which only a Mac can encode: noisy pixels, EXIF
  /// orientation and a location, optionally with transparent pixels.
  private func photo(width: Int = 400, height: Int = 300, alpha: Bool = false, transparent: Bool = false,
    orientation: Int = 1) throws -> Data {
    var pixels = [UInt8](repeating: 255, count: width * height * 4)
    var seed: UInt32 = 7
    for index in stride(from: 0, to: pixels.count, by: 4) {
      seed = seed &* 1_103_515_245 &+ 12_345
      // Soft gradients with a little grain, as a camera's picture has.
      let x = (index / 4) % width, y = (index / 4) / width, grain = Int(seed >> 16) % 8
      pixels[index] = UInt8((x / 2 + grain) % 256)
      pixels[index + 1] = UInt8((y / 2 + grain) % 256)
      pixels[index + 2] = UInt8(((x + y) / 3 + grain) % 256)
    }
    // Premultiplied, so a transparent pixel is all zeroes.
    if transparent { for index in 0..<(width * 4 * (height / 4)) { pixels[index] = 0 } }
    let info: CGImageAlphaInfo = alpha ? .premultipliedLast : .noneSkipLast
    let provider = try XCTUnwrap(CGDataProvider(data: Data(pixels) as CFData))
    let image = try XCTUnwrap(CGImage(width: width, height: height, bitsPerComponent: 8, bitsPerPixel: 32,
      bytesPerRow: width * 4, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGBitmapInfo(rawValue: info.rawValue),
      provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent))
    let data = NSMutableData()
    let destination = try XCTUnwrap(CGImageDestinationCreateWithData(data, UTType.tiff.identifier as CFString, 1, nil))
    CGImageDestinationAddImage(destination, image, [
      kCGImagePropertyOrientation: orientation,
      kCGImagePropertyGPSDictionary: [kCGImagePropertyGPSLatitude: 30.5, kCGImagePropertyGPSLatitudeRef: "N",
        kCGImagePropertyGPSLongitude: 97.7, kCGImagePropertyGPSLongitudeRef: "W"],
    ] as CFDictionary)
    XCTAssertTrue(CGImageDestinationFinalize(destination))
    return data as Data
  }
  private func properties(_ data: Data) throws -> [CFString: Any] {
    let source = try XCTUnwrap(CGImageSourceCreateWithData(data as CFData, nil))
    return try XCTUnwrap(CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any])
  }
  private func file(_ data: Data, ext: String = "tiff") throws -> URL {
    let url = directory.appendingPathComponent("\(UUID().uuidString).\(ext)")
    try data.write(to: url)
    return url
  }

  func testAPhotoTheServerCannotTakeIsSentAsABoundedJPEG() throws {
    let picked = try image(.tiff, width: 5_000, height: 20)
    let staging = AttachmentUploads.stageImageFiles([picked], named: "Photo", at: now, slots: 10)
    defer { clean(staging) }
    let staged = try XCTUnwrap(staging.staged.first)
    XCTAssertEqual(staged.mime, "image/jpeg")
    XCTAssertEqual(staged.name, UploadRules.imageName("Photo", at: now, index: 0, ext: "jpg"))
    let (width, height) = try pixelSize(staged.url)
    XCTAssertEqual(width, UploadImageFile.maxPixelSize, "The longest side is bounded")
    XCTAssertLessThan(height, 20)
    XCTAssertEqual(staged.size, try XCTUnwrap(staged.url.resourceValues(forKeys: [.fileSizeKey]).fileSize))
  }

  /// Both routes a photo takes: from a picked file, and from bytes as a paste or drop hands them over.
  func testConvertedPhotosAreSmallUprightAndCarryNoLocation() throws {
    let source = try photo(alpha: false, orientation: 6)
    XCTAssertNotNil(try properties(source)[kCGImagePropertyGPSDictionary], "The source has a location to lose")
    let fromFile = AttachmentUploads.stageImageFiles([try file(source)], named: "Photo", at: now, slots: 10)
    let fromData = AttachmentUploads.stageImages([source], named: "Photo", at: now, slots: 10)
    defer { clean(fromFile); clean(fromData) }
    for staging in [fromFile, fromData] {
      let staged = try XCTUnwrap(staging.staged.first)
      XCTAssertEqual(staged.mime, "image/jpeg")
      let sent = try Data(contentsOf: staged.url)
      XCTAssertLessThan(sent.count, source.count / 3, "A fraction of the lossless size")
      let values = try properties(sent)
      XCTAssertNil(values[kCGImagePropertyGPSDictionary])
      XCTAssertEqual(values[kCGImagePropertyPixelWidth] as? Int, 300, "Turned upright")
      XCTAssertEqual(values[kCGImagePropertyPixelHeight] as? Int, 400)
    }
  }

  func testOnlyAnImageWithTransparentPixelsStaysPNG() throws {
    for (alpha, transparent, mime) in [(true, true, "image/png"), (true, false, "image/jpeg"), (false, false, "image/jpeg")] {
      let source = try photo(alpha: alpha, transparent: transparent)
      let fromFile = AttachmentUploads.stageImageFiles([try file(source)], named: "Photo", at: now, slots: 10)
      let fromData = AttachmentUploads.stageImages([source], named: "Photo", at: now, slots: 10)
      defer { clean(fromFile); clean(fromData) }
      for staging in [fromFile, fromData] {
        let staged = try XCTUnwrap(staging.staged.first)
        XCTAssertEqual(staged.mime, mime, "alpha \(alpha), transparent \(transparent)")
        guard mime == "image/png" else { continue }
        let kept = try XCTUnwrap(CGImageSourceCreateWithURL(staged.url as CFURL, nil).flatMap { CGImageSourceCreateImageAtIndex($0, 0, nil) })
        XCTAssertNotEqual(kept.alphaInfo, .none)
        XCTAssertNotEqual(kept.alphaInfo, .noneSkipLast)
        XCTAssertNotEqual(kept.alphaInfo, .noneSkipFirst)
      }
    }
  }

  /// A photo pasted or shared as a decoded image follows the same rule; a PNG, such as a screenshot, stays one.
  func testADecodedImageIsEncodedByWhatItIs() throws {
    let format = UIGraphicsImageRendererFormat()
    format.scale = 1
    format.opaque = true
    let solid = UIGraphicsImageRenderer(size: CGSize(width: 20, height: 20), format: format).image { context in
      UIColor.green.setFill(); context.fill(CGRect(x: 0, y: 0, width: 20, height: 20))
    }
    format.opaque = false
    let clear = UIGraphicsImageRenderer(size: CGSize(width: 20, height: 20), format: format).image { context in
      UIColor.green.setFill(); context.fill(CGRect(x: 0, y: 0, width: 10, height: 20))
    }
    func kind(_ image: UIImage, _ types: [String]) throws -> String {
      let data = try XCTUnwrap(ShareImage.encode(image, registeredTypes: types))
      return try XCTUnwrap(CGImageSourceCreateWithData(data as CFData, nil).flatMap(CGImageSourceGetType)) as String
    }
    XCTAssertEqual(try kind(solid, [UTType.heic.identifier]), UTType.jpeg.identifier)
    XCTAssertEqual(try kind(solid, [UTType.image.identifier]), UTType.jpeg.identifier)
    XCTAssertEqual(try kind(solid, [UTType.png.identifier]), UTType.png.identifier)
    XCTAssertEqual(try kind(clear, [UTType.heic.identifier]), UTType.png.identifier)
  }

  func testAFileThatIsNoImageIsNamedInTheNoticeAndLeavesNoFolder() throws {
    let picked = directory.appendingPathComponent("not-an-image.jpg")
    try Data("plain words".utf8).write(to: picked)
    let before = try FileManager.default.contentsOfDirectory(atPath: FileManager.default.temporaryDirectory.path).filter { $0.hasPrefix("image-") }
    let staging = AttachmentUploads.stageImageFiles([picked], named: "Photo", at: now, slots: 10)
    XCTAssertEqual(staging.staged.count, 0)
    XCTAssertEqual(staging.problems, ["\(UploadRules.imageName("Photo", at: now, index: 0, ext: "png")) can't be attached. Use \(UploadRules.kinds)."])
    let after = try FileManager.default.contentsOfDirectory(atPath: FileManager.default.temporaryDirectory.path).filter { $0.hasPrefix("image-") }
    XCTAssertEqual(Set(after), Set(before), "The upload folder made for it is removed")
  }

  func testPhotosBeyondTheFreeSlotsAreCountedButNotKept() throws {
    let picks = try (0..<3).map { try image(.png, name: "p\($0)") }
    let staging = AttachmentUploads.stageImageFiles(picks, named: "Photo", at: now, slots: 2)
    defer { clean(staging) }
    XCTAssertEqual(staging.accepted, 3)
    XCTAssertEqual(staging.staged.map(\.name), [0, 1].map { UploadRules.imageName("Photo", at: now, index: $0, ext: "png") })
  }

  func testAFileImporterInboxCopyIsMovedAndAnyOtherPickIsCopiedAndLeftAlone() throws {
    let temporary = FileManager.default.temporaryDirectory
    let inbox = temporary.appendingPathComponent("test-\(UUID().uuidString.prefix(6))-Inbox", isDirectory: true)
    try FileManager.default.createDirectory(at: inbox, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: inbox) }
    let copy = inbox.appendingPathComponent("notes.txt"), elsewhere = directory.appendingPathComponent("plan.txt")
    try Data("inbox".utf8).write(to: copy)
    try Data("kept".utf8).write(to: elsewhere)
    XCTAssertTrue(AttachmentUploads.isImporterCopy(copy))
    XCTAssertFalse(AttachmentUploads.isImporterCopy(elsewhere))
    let staging = AttachmentUploads.stageCopies(of: [copy, elsewhere], slots: 10)
    defer { clean(staging) }
    XCTAssertEqual(staging.staged.map(\.name), ["notes.txt", "plan.txt"])
    XCTAssertEqual(try staging.staged.map { String(decoding: try Data(contentsOf: $0.url), as: UTF8.self) }, ["inbox", "kept"])
    XCTAssertFalse(FileManager.default.fileExists(atPath: copy.path), "The Inbox copy does not outlive staging")
    XCTAssertTrue(FileManager.default.fileExists(atPath: elsewhere.path), "A file the app does not own stays where it was")
  }

  func testAnInboxCopyThatCannotBeAttachedIsStillRemoved() throws {
    let inbox = FileManager.default.temporaryDirectory.appendingPathComponent("test-\(UUID().uuidString.prefix(6))-Inbox", isDirectory: true)
    try FileManager.default.createDirectory(at: inbox, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: inbox) }
    let rejected = inbox.appendingPathComponent("archive.zip"), beyond = inbox.appendingPathComponent("second.txt")
    let first = inbox.appendingPathComponent("first.txt")
    for url in [rejected, first, beyond] { try Data("x".utf8).write(to: url) }
    let staging = AttachmentUploads.stageCopies(of: [rejected, first, beyond], slots: 1)
    defer { clean(staging) }
    XCTAssertEqual(staging.staged.map(\.name), ["first.txt"])
    XCTAssertEqual(staging.problems.count, 1)
    for url in [rejected, first, beyond] { XCTAssertFalse(FileManager.default.fileExists(atPath: url.path), url.lastPathComponent) }
  }

  func testOnlyAFolderDirectlyInTheTemporaryDirectoryNamedInboxCounts() {
    let temporary: URL = directory
    XCTAssertTrue(AttachmentUploads.isImporterCopy(temporary.appendingPathComponent("app-Inbox/a.pdf"), temporary: temporary))
    XCTAssertFalse(AttachmentUploads.isImporterCopy(temporary.appendingPathComponent("a.pdf"), temporary: temporary), "Not in a folder")
    XCTAssertFalse(AttachmentUploads.isImporterCopy(temporary.appendingPathComponent("upload-1/a-Inbox/a.pdf"), temporary: temporary), "Deeper")
    XCTAssertFalse(AttachmentUploads.isImporterCopy(temporary.appendingPathComponent("app-Inbox"), temporary: temporary), "The folder itself")
    XCTAssertFalse(AttachmentUploads.isImporterCopy(URL(fileURLWithPath: "/Documents/app-Inbox/a.pdf"), temporary: temporary), "Elsewhere")
    XCTAssertFalse(AttachmentUploads.isImporterCopy(URL(string: "https://example.test/app-Inbox/a.pdf")!, temporary: temporary))
  }

  @MainActor func testResumableFileUploadSkipsConfirmedChunksAndKeepsItsIdentity() async throws {
    let url = directory.appendingPathComponent("notes.txt")
    let chunk = UploadRules.chunkBytes
    var payload = Data(count: 2 * chunk)
    payload.append(contentsOf: "last".utf8)
    try payload.write(to: url)
    let server = FakeServer { request in
      switch request.value(forHTTPHeaderField: "Upload-Offset") {
      case "0": return .init(body: #"{"offset":2097152}"#)
      case "2097152":
        return .init(body: #"{"offset":2097156,"file":{"id":"done","name":"notes.txt","mime":"text/plain","size":2097156}}"#)
      default: return .init(status: 400, body: #"{"error":"Unexpected offset"}"#)
      }
    }
    defer { FakeExchange.remove(host: server.origin.host!) }
    let id = UUID()
    let file = try await server.api().upload(botId: "ranch", name: "notes.txt", mime: "text/plain", fileURL: url, uploadId: id)
    XCTAssertEqual(file.id, "done")
    XCTAssertEqual(server.requests.map(\.httpMethod), ["PUT", "PUT"])
    for request in server.requests {
      XCTAssertEqual(request.value(forHTTPHeaderField: "Upload-Id"), id.uuidString.lowercased())
      XCTAssertEqual(request.value(forHTTPHeaderField: "Upload-Length"), String(payload.count))
      XCTAssertEqual(request.value(forHTTPHeaderField: "Upload-Checksums")?.split(separator: ",").count, 3)
    }
    let tail = try XCTUnwrap(server.lastBody)
    XCTAssertNotNil(tail.range(of: Data("\r\n\r\nlast\r\n".utf8)))
    XCTAssertLessThan(tail.count, 1024)
  }

  @MainActor func testRejectedChunkDoesNotRetryAsAWholeFileUnlessServerLacksPut() async throws {
    let bytes = Data(count: UploadRules.chunkBytes + 1)
    for status in [409, 405] {
      let server = FakeServer { request in
        if request.httpMethod == "PUT" { return .init(status: status, body: #"{"error":"Rejected chunk"}"#) }
        return .init(body: #"{"id":"old","name":"notes.txt","mime":"text/plain"}"#)
      }
      defer { FakeExchange.remove(host: server.origin.host!) }
      do {
        let file = try await server.api().upload(botId: "ranch", name: "notes.txt", mime: "text/plain", data: bytes, uploadId: UUID())
        XCTAssertEqual(status, 405)
        XCTAssertEqual(file.id, "old")
        XCTAssertEqual(server.requests.map(\.httpMethod), ["PUT", "POST"])
        XCTAssertGreaterThan(try XCTUnwrap(server.lastBody).count, bytes.count)
      } catch let error as APIError {
        XCTAssertEqual(status, 409)
        XCTAssertEqual(error.status, 409)
        XCTAssertEqual(server.requests.map(\.httpMethod), ["PUT"])
      }
    }
  }

  @MainActor func testFileUploadProducesIdenticalMultipartBytesAndCleansUpTemporaryBody() async throws {
    let folder = directory.appendingPathComponent("upload-stream-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    let fileURL = folder.appendingPathComponent("report.txt")
    // Span multiple 64 KB chunks so chunked streaming is exercised.
    let payload = Data((0..<(150 * 1024)).map { UInt8($0 % 251) })
    try payload.write(to: fileURL)

    let failUpload = OSAllocatedUnfairLock(initialState: false)
    let server = FakeServer { _ in
      if failUpload.withLock({ $0 }) {
        return .init(status: 503, body: #"{"error":"server busy"}"#)
      }
      return .init(body: #"{"id":"file-1","name":"report.txt","mime":"text/plain","size":153600}"#)
    }
    defer { FakeExchange.remove(host: server.origin.host!) }
    let api = server.api(token: "tok-upload")

    let uploaded = try await api.upload(botId: "ranch", name: "report.txt", mime: "text/plain", fileURL: fileURL)
    XCTAssertEqual(uploaded.id, "file-1")

    let request = try XCTUnwrap(server.lastRequest)
    let contentType = try XCTUnwrap(request.value(forHTTPHeaderField: "Content-Type"))
    let boundary = try XCTUnwrap(contentType.split(separator: "boundary=").last.map(String.init))
    let (header, footer) = APIClient.multipartParts(boundary: boundary, name: "report.txt", mime: "text/plain")
    var expected = Data()
    expected.append(header)
    expected.append(payload)
    expected.append(footer)
    XCTAssertEqual(server.lastBody, expected, "File-backed upload must emit identical multipart bytes")

    let remaining = try FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)
    XCTAssertEqual(remaining.map(\.lastPathComponent), ["report.txt"], "Temporary multipart file must be removed after upload")

    // Failure also cleans up the temporary multipart body file.
    failUpload.withLock { $0 = true }
    do {
      _ = try await api.upload(botId: "ranch", name: "report.txt", mime: "text/plain", fileURL: fileURL)
      XCTFail("Expected upload to fail with 503")
    } catch {}
    let remainingAfterError = try FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)
    XCTAssertEqual(remainingAfterError.map(\.lastPathComponent), ["report.txt"], "Temporary multipart file must be removed on failure")
  }

}

/// Files staged for a chat or a session that is gone by the time they are ready.
@MainActor final class AttachmentFinishTests: NativeContractTestCase {
  func testStagedFilesSurviveRelaunchInOrderAndWaitForRetryUntilSignOut() async throws {
    let server = NativeMockServer(), value = try store(server)
    defer { clean(server, value) }
    value.bootstrap?.connection.connected = false
    let source = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: source, withIntermediateDirectories: true)
    let files = ["a.txt", "b.txt"].map { source.appendingPathComponent($0) }
    for file in files { try Data(file.lastPathComponent.utf8).write(to: file) }
    await value.uploads.attach(urls: files)
    try FileManager.default.removeItem(at: source)
    let ids = value.uploads.items.map(\.id)
    XCTAssertEqual(ids.count, 2)

    let other = AttachmentUploads()
    other.open(scope: AppStore.scope(server: server.origin, userId: "two"))
    XCTAssertTrue(other.items.isEmpty)
    let resumed = try store(server)
    let queue = resumed.uploads
    XCTAssertEqual(queue.items.map(\.id), ids)
    XCTAssertEqual(queue.items.map(\.name), ["a.txt", "b.txt"])
    XCTAssertTrue(queue.items.allSatisfy { $0.botId == "bot" && $0.status == .failed })
    let pending = try XCTUnwrap(queue.items.last)
    XCTAssertEqual(try Data(contentsOf: pending.url), Data("b.txt".utf8))
    await queue.drain()
    XCTAssertEqual(server.requestCount("/api/bots/bot/uploads"), 0)
    await queue.retry(try XCTUnwrap(ids.first))
    XCTAssertEqual(resumed.draft.attachments.count, 1)
    XCTAssertEqual(queue.items.map(\.id), [pending.id])
    XCTAssertEqual(server.requestCount("/api/bots/bot/messages"), 0)
    let signedOut = await resumed.signOut(localOnly: true)
    XCTAssertTrue(signedOut)
    XCTAssertFalse(FileManager.default.fileExists(atPath: pending.url.path))
    let reopened = AttachmentUploads()
    reopened.open(scope: value.scope)
    XCTAssertTrue(reopened.items.isEmpty)
  }

  func testSnapshotOnlyHoldsSendForTheOwningChat() async throws {
    let server = NativeMockServer(), value = try store(server)
    defer { clean(server, value) }
    let path = "/api/bots/bot/uploads"
    server.hold(path)
    let sharing = Task { try await value.attachAppleSnapshot(Data("Today".utf8), botId: "bot") }
    try await server.waitForHeld(path)
    XCTAssertFalse(value.canSend)
    await value.select("other")
    value.editComposer { $0.text = "Now" }
    XCTAssertTrue(value.canSend)
    server.release(path)
    try await sharing.value
    XCTAssertTrue(value.draft.attachments.isEmpty)
    XCTAssertEqual(value.draft.text, "Now")
  }

  func testAttachmentFinishDiscardsStagedFilesWhenChatOrSessionChanged() async throws {
    let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent("staged-guard-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    let file = folder.appendingPathComponent("pic.jpg")
    try Data([0xFF, 0xD8, 0xFF]).write(to: file)
    let staging = AttachmentUploads.Staging(
      staged: [AttachmentUploads.Staged(url: file, name: "pic.jpg", mime: "image/jpeg", size: 3)],
      problems: [],
      accepted: 1
    )
    value.sessionExpired = true
    await value.uploads.finish(staging, botId: "bot", problems: [], generation: value.generation)
    XCTAssertTrue(value.uploads.items.isEmpty, "Expired session must reject staged uploads")
    XCTAssertFalse(FileManager.default.fileExists(atPath: folder.path), "Rejected staged folder must be cleaned up")

    let folder2 = FileManager.default.temporaryDirectory.appendingPathComponent("staged-bot-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: folder2, withIntermediateDirectories: true)
    let file2 = folder2.appendingPathComponent("pic2.jpg")
    try Data([0xFF, 0xD8, 0xFF]).write(to: file2)
    let staging2 = AttachmentUploads.Staging(
      staged: [AttachmentUploads.Staged(url: file2, name: "pic2.jpg", mime: "image/jpeg", size: 3)],
      problems: [],
      accepted: 1
    )
    value.sessionExpired = false
    await value.uploads.finish(staging2, botId: "other-bot", problems: [], generation: value.generation)
    XCTAssertTrue(value.uploads.items.isEmpty, "Switched chat must reject staged uploads for the prior bot")
    XCTAssertFalse(FileManager.default.fileExists(atPath: folder2.path))
  }

  func testOpenDropsMissingAndWrongSizeEntriesAndPersistsQueue() throws {
    let scope = "queue-prune-\(UUID().uuidString)"
    defer { AttachmentUploads.clear(scope: scope) }
    let digest = SHA256.hash(data: Data(scope.utf8)).map { String(format: "%02x", $0) }.joined()
    let queueDir = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
      .appendingPathComponent("PendingUploads", isDirectory: true)
      .appendingPathComponent(digest, isDirectory: true)
    let fm = FileManager.default
    try fm.createDirectory(at: queueDir, withIntermediateDirectories: true)

    let validId = UUID(), missingId = UUID(), wrongSizeId = UUID()
    let validDir = queueDir.appendingPathComponent(validId.uuidString, isDirectory: true)
    let wrongSizeDir = queueDir.appendingPathComponent(wrongSizeId.uuidString, isDirectory: true)
    try fm.createDirectory(at: validDir, withIntermediateDirectories: true)
    try fm.createDirectory(at: wrongSizeDir, withIntermediateDirectories: true)
    try Data("12345".utf8).write(to: validDir.appendingPathComponent("upload"))
    try Data("12".utf8).write(to: wrongSizeDir.appendingPathComponent("upload"))

    let entries: [[String: Any]] = [
      ["id": validId.uuidString, "botId": "bot", "name": "ok.txt", "mime": "text/plain", "size": 5],
      ["id": missingId.uuidString, "botId": "bot", "name": "gone.txt", "mime": "text/plain", "size": 5],
      ["id": wrongSizeId.uuidString, "botId": "bot", "name": "short.txt", "mime": "text/plain", "size": 5],
    ]
    let queueFile = queueDir.appendingPathComponent("queue.json")
    try JSONSerialization.data(withJSONObject: entries).write(to: queueFile)

    let first = AttachmentUploads()
    first.open(scope: scope)
    XCTAssertEqual(first.items.map(\.name), ["ok.txt"])
    XCTAssertEqual(first.notice.count, 2)

    let second = AttachmentUploads()
    second.open(scope: scope)
    XCTAssertEqual(second.items.map(\.name), ["ok.txt"])
    XCTAssertTrue(second.notice.isEmpty, "Dropped entries must not re-announce on next launch")

    try fm.removeItem(at: validDir)
    let third = AttachmentUploads()
    third.open(scope: scope)
    XCTAssertTrue(third.items.isEmpty)
    XCTAssertEqual(third.notice.count, 1)
    XCTAssertFalse(fm.fileExists(atPath: queueFile.path), "Empty queue removes queue.json")

    let fourth = AttachmentUploads()
    fourth.open(scope: scope)
    XCTAssertTrue(fourth.items.isEmpty)
    XCTAssertTrue(fourth.notice.isEmpty)
  }
}
