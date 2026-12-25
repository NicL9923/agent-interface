import UIKit
import XCTest
@testable import AgentInterface

/// Picture decode sizes and the disk cache of authenticated images.
@MainActor final class ImageCacheTests: XCTestCase {
  private func png(width: Int, height: Int) -> Data {
    let format = UIGraphicsImageRendererFormat()
    format.scale = 1
    format.opaque = true
    return UIGraphicsImageRenderer(size: CGSize(width: width, height: height), format: format).pngData { context in
      UIColor.systemGreen.setFill()
      context.fill(CGRect(x: 0, y: 0, width: width, height: height))
    }
  }

  private func temporaryDirectory() throws -> URL {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("image-cache-\(UUID().uuidString)", isDirectory: true)
    addTeardownBlock { try? FileManager.default.removeItem(at: url) }
    return url
  }

  private func pixels(_ image: UIImage?) throws -> (width: Int, height: Int) {
    let cgImage = try XCTUnwrap(image?.cgImage)
    return (cgImage.width, cgImage.height)
  }

  // MARK: Authenticated images

  /// An avatar's small decode and a transcript's full one are cached apart, as are two accounts' copies of one path.
  func testTheImageCacheKeepsDecodeSizesAndAccountsApart() {
    let path = "/api/files/barn"
    let small = AuthenticatedImage.cacheKey(path, scope: "ranch|member", maxPixelSize: 96)
    let full = AuthenticatedImage.cacheKey(path, scope: "ranch|member", maxPixelSize: AuthenticatedImage.maxPixelSize)
    XCTAssertNotEqual(small, full)
    XCTAssertNotEqual(small, AuthenticatedImage.cacheKey(path, scope: "ranch|other", maxPixelSize: 96))
    XCTAssertNotEqual(small, AuthenticatedImage.cacheKey("/api/files/barn2", scope: "ranch|member", maxPixelSize: 96))
    XCTAssertEqual(small, AuthenticatedImage.cacheKey(path, scope: "ranch|member", maxPixelSize: 96), "The same picture finds itself again")
  }

  /// Avatars decode at three pixels a point, never under 96, instead of as a 1600-pixel transcript picture.
  func testAvatarsDecodeAtTheSizeTheyAreDrawn() {
    XCTAssertEqual(AuthenticatedImage.pixelSize(forPoints: 24), 96)
    XCTAssertEqual(AuthenticatedImage.pixelSize(forPoints: 32), 96)
    XCTAssertEqual(AuthenticatedImage.pixelSize(forPoints: 52), 156)
    XCTAssertEqual(AuthenticatedImage.pixelSize(forPoints: 84.2), 253, "Rounded up, so the picture is never upscaled")
  }

  func testDownsamplingHoldsTheLongestSideToTheDecodeSize() throws {
    let data = png(width: 400, height: 200)
    let small = try pixels(AuthenticatedImage.downsampled(data, maxPixelSize: 96))
    XCTAssertEqual(small.width, 96)
    XCTAssertEqual(small.height, 48)
    let full = try pixels(AuthenticatedImage.downsampled(data))
    XCTAssertEqual(full.width, 400, "A picture smaller than the decode size keeps its own size")
    XCTAssertEqual(full.height, 200)
  }

  /// A load asked for at a small size decodes small, and the same bytes at another size are another load.
  func testImageLoadsDecodeAtTheSizeTheyWereAskedFor() async throws {
    defer { AuthenticatedImage.disk.removeAll() }
    let loads = AuthenticatedImage.ImageLoads()
    let data = png(width: 640, height: 320)
    var fetches = 0
    let fetch: @MainActor () async throws -> Data = { fetches += 1; return data }
    let path = "/api/files/size-\(UUID().uuidString)"
    let small = try await loads.image(
      AuthenticatedImage.cacheKey(path, scope: "s", maxPixelSize: 96) as NSString, maxPixelSize: 96, fetch: fetch)
    let large = try await loads.image(
      AuthenticatedImage.cacheKey(path, scope: "s", maxPixelSize: 320) as NSString, maxPixelSize: 320, fetch: fetch)
    XCTAssertEqual(try pixels(small).width, 96)
    XCTAssertEqual(try pixels(large).width, 320)
    XCTAssertEqual(fetches, 2)
  }

  func testDraftAttachmentChipDecodesAtThumbnailSize() {
    let file = FileRef(id: "photo-1", name: "barn.jpg", mime: "image/jpeg", size: 420_000)
    let image = DraftAttachmentChip.thumbnailImage(for: file)
    XCTAssertEqual(image.maxPixelSize, AuthenticatedImage.pixelSize(forPoints: 40))
    XCTAssertLessThan(image.maxPixelSize, AuthenticatedImage.maxPixelSize)
    let key = AuthenticatedImage.cacheKey(image.path, scope: "acct", maxPixelSize: image.maxPixelSize)
    XCTAssertEqual(key, "acct:/api/files/photo-1@120")
  }

  // MARK: Disk cache

  /// A clear advances the disk cache's generation, so an in-flight decode started before sign-out cannot write back.
  func testDiskCacheRejectsStaleWriteAfterClear() throws {
    let cache = ImageDiskCache(directory: try temporaryDirectory())
    let image = try XCTUnwrap(AuthenticatedImage.downsampled(png(width: 80, height: 80)))
    let beforeClear = cache.currentGeneration
    cache.removeAll()
    XCTAssertNotEqual(cache.currentGeneration, beforeClear)
    cache.store(image, for: "stale-key", expectedGeneration: beforeClear)
    XCTAssertNil(cache.image(for: "stale-key"), "A store from an earlier generation must not repopulate after clear")
    cache.store(image, for: "fresh-key", expectedGeneration: cache.currentGeneration)
    XCTAssertNotNil(cache.image(for: "fresh-key"))
  }

  func testTheDiskCacheReturnsAPictureItStored() throws {
    let cache = ImageDiskCache(directory: try temporaryDirectory())
    let image = try XCTUnwrap(AuthenticatedImage.downsampled(png(width: 120, height: 60)))
    XCTAssertNil(cache.image(for: "scope:/api/files/a@96"))
    cache.store(image, for: "scope:/api/files/a@96")
    XCTAssertEqual(try pixels(cache.image(for: "scope:/api/files/a@96")).width, 120)
    XCTAssertNil(cache.image(for: "scope:/api/files/a@1600"), "Another decode size is another file")
    XCTAssertNil(cache.image(for: "other:/api/files/a@96"), "Another account's key finds nothing")
  }

  func testTheDiskCacheNamesFilesWithoutPathsOrAccounts() throws {
    let cache = ImageDiskCache(directory: try temporaryDirectory())
    let name = cache.url(for: "ranch|member:/api/files/barn@96").lastPathComponent
    XCTAssertFalse(name.contains("barn") || name.contains("ranch"), name)
    XCTAssertEqual(name.count, 64, "A SHA-256 in hex")
  }

  func testTheDiskCacheDropsPicturesPastTheirAge() throws {
    let directory = try temporaryDirectory()
    let cache = ImageDiskCache(directory: directory, maxAge: 60)
    let image = try XCTUnwrap(AuthenticatedImage.downsampled(png(width: 40, height: 40)))
    let now = Date()
    cache.store(image, for: "old", now: now)
    XCTAssertNotNil(cache.image(for: "old", now: now.addingTimeInterval(59)))
    // Reading it counted as a use, so age is measured from the read.
    XCTAssertNil(cache.image(for: "old", now: now.addingTimeInterval(59 + 61)))
    XCTAssertFalse(FileManager.default.fileExists(atPath: cache.url(for: "old").path), "An expired file is removed when read")
  }

  func testTrimmingKeepsTheMostRecentlyUsedPicturesUnderTheLimit() throws {
    let directory = try temporaryDirectory()
    let image = try XCTUnwrap(AuthenticatedImage.downsampled(png(width: 200, height: 200)))
    let unbounded = ImageDiskCache(directory: directory)
    let start = Date()
    for (index, key) in ["a", "b", "c"].enumerated() {
      unbounded.store(image, for: key)
      try FileManager.default.setAttributes([.modificationDate: start.addingTimeInterval(Double(index))], ofItemAtPath: unbounded.url(for: key).path)
    }
    let size = try XCTUnwrap(try unbounded.url(for: "a").resourceValues(forKeys: [.totalFileAllocatedSizeKey]).totalFileAllocatedSize)
    ImageDiskCache(directory: directory, byteLimit: size * 2).trim(now: start.addingTimeInterval(10))
    let left = ["a", "b", "c"].filter { FileManager.default.fileExists(atPath: unbounded.url(for: $0).path) }
    XCTAssertEqual(left, ["b", "c"], "The least recently used picture goes first")
  }
}
