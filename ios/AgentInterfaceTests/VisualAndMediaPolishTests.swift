import SwiftUI
import UIKit
import XCTest
@testable import AgentInterface

/// Image decode sizes and the disk cache, home's swipe action and undo toast, and the avatar's emphasis marks.
@MainActor final class VisualAndMediaPolishTests: XCTestCase {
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

  // MARK: Disk cache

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

  // MARK: Swipe action

  /// The commit point is a finger distance, the same at every text size.
  func testTheSwipeThresholdIsAFixedDistance() {
    XCTAssertEqual(SwipeAction.threshold, 96)
    XCTAssertEqual(SwipeAction.offset(forTravel: 50), -50)
    XCTAssertEqual(SwipeAction.offset(forTravel: 96), -96)
    XCTAssertEqual(SwipeAction.offset(forTravel: 196), -121, "Past the threshold the row moves a quarter as far")
    XCTAssertEqual(SwipeAction.offset(forTravel: -40), 0, "A drag back to the right never pushes the row right")
  }

  func testOnlyMostlyLeftwardDragsTrackAndCommit() {
    XCTAssertTrue(SwipeAction.shouldTrack(CGSize(width: -40, height: 10)))
    XCTAssertFalse(SwipeAction.shouldTrack(CGSize(width: -40, height: 50)), "Mostly vertical is a scroll")
    XCTAssertFalse(SwipeAction.shouldTrack(CGSize(width: 40, height: 0)), "Rightward is not this action")
    XCTAssertTrue(SwipeAction.commits(CGSize(width: -100, height: 4), axis: .horizontal, enabled: true))
    XCTAssertTrue(SwipeAction.commits(CGSize(width: -100, height: 140), axis: .horizontal, enabled: true),
      "An armed horizontal swipe that drifted down still commits on lift")
    XCTAssertFalse(SwipeAction.commits(CGSize(width: -110, height: 4), axis: .vertical, enabled: true),
      "A vertical scroll that drifted left never commits")
    XCTAssertFalse(SwipeAction.commits(CGSize(width: -110, height: 4), axis: nil, enabled: true),
      "An unlocked drag never commits")
    XCTAssertFalse(SwipeAction.commits(CGSize(width: -90, height: 4), axis: .horizontal, enabled: true), "Short of the threshold")
    XCTAssertFalse(SwipeAction.commits(CGSize(width: -100, height: 4), axis: .horizontal, enabled: false))
  }

  /// A drag keeps the axis its first movement chose, so a scroll that drifts sideways never pulls the row, and a swipe
  /// that drifts down keeps following the finger.
  func testADragKeepsTheAxisItStartedOn() {
    var scroll = SwipeAction.next(CGSize(width: -10, height: 40), enabled: true, from: .init())
    XCTAssertEqual(scroll.axis, .vertical)
    scroll = SwipeAction.next(CGSize(width: -120, height: 40), enabled: true, from: scroll)
    XCTAssertEqual(scroll.offset, 0, "A scroll stays a scroll")

    var swipe = SwipeAction.next(CGSize(width: -30, height: 5), enabled: true, from: .init())
    XCTAssertEqual(swipe.axis, .horizontal)
    XCTAssertEqual(swipe.offset, -30)
    swipe = SwipeAction.next(CGSize(width: -60, height: 70), enabled: true, from: swipe)
    XCTAssertEqual(swipe.offset, -60, "A swipe keeps following the finger")

    XCTAssertEqual(SwipeAction.next(CGSize(width: -60, height: 0), enabled: false, from: .init()).offset, 0)
  }

  // MARK: Undo toast

  func testTheUndoToastStaysLongerForVoiceOver() {
    XCTAssertEqual(UndoToast.duration(voiceOver: false), .seconds(5))
    XCTAssertEqual(UndoToast.duration(voiceOver: true), .seconds(10))
    let toast = UndoToast(message: "Pinned Ranch", change: .pin(botId: "b", pinned: true))
    XCTAssertEqual(toast.announcement(voiceOver: true), "Pinned Ranch. Undo is available for 10 seconds.")
    XCTAssertEqual(toast.announcement, "Pinned Ranch. Undo is available for 5 seconds.")
  }

  func testTheUndoToastSwipesAwayDownOrToEitherSide() {
    XCTAssertTrue(UndoToastView.dismisses(CGSize(width: 0, height: 50)))
    XCTAssertTrue(UndoToastView.dismisses(CGSize(width: -100, height: 0)))
    XCTAssertTrue(UndoToastView.dismisses(CGSize(width: 100, height: 0)))
    XCTAssertFalse(UndoToastView.dismisses(CGSize(width: 30, height: 20)), "A small nudge leaves it")
    XCTAssertFalse(UndoToastView.dismisses(CGSize(width: 0, height: -80)), "Up is toward the content, not away")
  }

  // MARK: Avatar emphasis marks

  /// The marks drawn each frame are the same strokes as the web's path text, built without formatting or parsing it.
  func testTickPathsDrawTheSameStrokesAsTheirPathText() {
    for (level, side, top) in [(0.4, 1.0, 10.0), (1.0, -1.0, 2.0), (0.75, 1.0, 22.5)] {
      let segments = AvatarMotion.tickSegments(level: level, side: side, top: top)
      let text = AvatarMotion.tickMarks(level: level, side: side, top: top)
      XCTAssertEqual(segments.count, 3)
      XCTAssertEqual(text.count, segments.count)
      for (string, (start, end)) in zip(text, segments) {
        let numbers = string.split(whereSeparator: { "ML ".contains($0) }).compactMap { Double($0) }
        XCTAssertEqual(numbers.count, 4, string)
        for (parsed, exact) in zip(numbers, [start.x, start.y, end.x, end.y]) {
          XCTAssertEqual(parsed, Double(exact), accuracy: 0.005, string)
        }
      }
      let drawn = AvatarMotion.tickPath(level: level, side: side, top: top).boundingRect
      let parsed = SVGPath.parse(text.joined(separator: " ")).boundingRect
      for (a, b) in [(drawn.minX, parsed.minX), (drawn.minY, parsed.minY), (drawn.maxX, parsed.maxX), (drawn.maxY, parsed.maxY)] {
        XCTAssertEqual(a, b, accuracy: 0.01, "level \(level) side \(side) top \(top)")
      }
    }
    XCTAssertTrue(AvatarMotion.tickPath(level: 0.01, side: 1, top: 10).isEmpty, "No marks at rest")
    XCTAssertTrue(AvatarMotion.tickMarks(level: 0.01, side: 1, top: 10).isEmpty)
  }
}
