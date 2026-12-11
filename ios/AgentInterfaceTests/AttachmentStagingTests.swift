import ImageIO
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

  func testAFormatTheServerCannotTakeIsConvertedFromDiskToABoundedPNG() throws {
    let picked = try image(.tiff, width: 5_000, height: 20)
    let staging = AttachmentUploads.stageImageFiles([picked], named: "Photo", at: now, slots: 10)
    defer { clean(staging) }
    let staged = try XCTUnwrap(staging.staged.first)
    XCTAssertEqual(staged.mime, "image/png")
    XCTAssertTrue(staged.name.hasSuffix(".png"))
    let (width, height) = try pixelSize(staged.url)
    XCTAssertEqual(width, UploadImageFile.maxPixelSize, "The longest side is bounded")
    XCTAssertLessThan(height, 20)
    XCTAssertEqual(staged.size, try XCTUnwrap(staged.url.resourceValues(forKeys: [.fileSizeKey]).fileSize))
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
}
