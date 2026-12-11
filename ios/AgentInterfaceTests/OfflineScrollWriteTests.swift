import XCTest
@testable import AgentInterface

/// A debounced offline-library write waits while a scroll view is dragged or decelerating, then
/// lands once it settles. Writes made on leaving the app or the account never wait.
@MainActor final class OfflineScrollWriteTests: XCTestCase {
  private var root: URL!
  private var url: URL { OfflineLibrary.url(origin: "https://one.test", token: "session", root: root) }
  private var writer: OfflineLibraryWriter!

  override func setUp() async throws {
    writer = OfflineLibraryWriter()
    root = FileManager.default.temporaryDirectory.appendingPathComponent("offline-scroll-\(UUID().uuidString)", isDirectory: true)
    writer.delay = .milliseconds(20)
  }
  override func tearDown() async throws {
    try? FileManager.default.removeItem(at: root)
  }
  private func snapshot() throws -> OfflineLibrary {
    OfflineLibrary(savedAt: Date(), bootstrap: try JSONDecoder().decode(Bootstrap.self, from: NativeMockServer().bootstrapData()), conversations: [:])
  }
  private var written: Bool { FileManager.default.fileExists(atPath: url.path) }

  func testAWriteDueMidScrollWaitsForTheLastScrollToSettle() async throws {
    writer.scrollChanged(true); writer.scrollChanged(true)
    writer.replace(try snapshot(), at: url)
    // Absence check: the debounce has long passed, and the write is still held.
    try await Task.sleep(for: .milliseconds(300))
    XCTAssertFalse(written)
    writer.scrollChanged(false)
    // Absence check: one of two scrolls is still moving.
    try await Task.sleep(for: .milliseconds(150))
    XCTAssertFalse(written)
    writer.scrollChanged(false)
    try await until { self.written }
  }

  func testLeavingTheAppWritesAtOnceEvenMidScroll() async throws {
    writer.scrollChanged(true)
    writer.replace(try snapshot(), at: url, immediately: true)
    try await until { self.written }
  }

  func testAWriteHeldForAScrollIsDroppedWhenTheLibraryIsRemoved() async throws {
    writer.scrollChanged(true)
    writer.replace(try snapshot(), at: url)
    // Absence check: wait out the debounce, so the write is held for the scroll.
    try await Task.sleep(for: .milliseconds(150))
    writer.remove(at: url)
    writer.scrollChanged(false)
    // Absence check: nothing the removal dropped comes back.
    try await Task.sleep(for: .milliseconds(150))
    XCTAssertFalse(written)
  }

  func testWithoutAScrollTheDebouncedWriteLands() async throws {
    writer.replace(try snapshot(), at: url)
    try await until { self.written }
  }
}
