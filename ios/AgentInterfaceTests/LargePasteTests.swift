import XCTest
@testable import AgentInterface

/// A long paste becomes an attachment.
@MainActor final class LargePasteTests: XCTestCase {
  func testPastesOf32KiBOfUTF8BecomeAnAttachment() {
    XCTAssertFalse(LargePaste.attaches(String(repeating: "a", count: 32 * 1024 - 1)))
    XCTAssertTrue(LargePaste.attaches(String(repeating: "a", count: 32 * 1024)))
    // Bytes, not characters: 10,923 euro signs are 32,769 bytes.
    let euros = String(repeating: "€", count: 10_923)
    XCTAssertLessThan(euros.count, LargePaste.threshold)
    XCTAssertTrue(LargePaste.attaches(euros))
  }

  func testALongPasteIsWrittenAsPastedTextInItsOwnFolder() throws {
    let text = String(repeating: "line\n", count: 7_000)
    let first = try LargePaste.file(text), second = try LargePaste.file(text)
    defer { for url in [first, second] { try? FileManager.default.removeItem(at: url.deletingLastPathComponent()) } }
    XCTAssertEqual(first.lastPathComponent, "Pasted text.txt")
    XCTAssertNotEqual(first.deletingLastPathComponent(), second.deletingLastPathComponent(), "Two pastes never collide")
    XCTAssertEqual(try String(contentsOf: first, encoding: .utf8), text)
    if case .failure(let problem) = UploadRules.prepare(name: first.lastPathComponent, mime: "text/plain", size: text.utf8.count) {
      XCTFail("The upload rules refuse a pasted text file: \(problem.message)")
    }
  }
}
