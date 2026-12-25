import XCTest

@testable import WildBotsMacCore

final class UnattendedNotificationTests: XCTestCase {
  func testCoalescesActionsWithinWindowResetsAfterWindowAndSeparatesAssistants() {
    let batcher = UnattendedNotificationBatcher(window: 600)
    let start = Date(timeIntervalSince1970: 1_000_000)

    let first = batcher.record(assistantId: "patch", assistantName: "Patch", summary: "Read a.txt", at: start)
    XCTAssertEqual(first.identifier, "unattended-patch")
    XCTAssertEqual(first.threadIdentifier, "unattended-patch")
    XCTAssertEqual(first.title, "Patch acted unattended")
    XCTAssertEqual(first.body, "Read a.txt")
    XCTAssertEqual(first.count, 1)

    let second = batcher.record(
      assistantId: "patch", assistantName: "Patch", summary: "Read b.txt", at: start.addingTimeInterval(60))
    XCTAssertEqual(second.count, 2)
    XCTAssertEqual(second.body, "2 actions. Latest: Read b.txt")

    let third = batcher.record(
      assistantId: "patch", assistantName: "Patch", summary: "Ran npm test", at: start.addingTimeInterval(120))
    XCTAssertEqual(third.count, 3)
    XCTAssertEqual(third.body, "3 actions. Latest: Ran npm test")

    let other = batcher.record(
      assistantId: "kit", assistantName: "Kit", summary: "Listed dev", at: start.addingTimeInterval(150))
    XCTAssertEqual(other.identifier, "unattended-kit")
    XCTAssertEqual(other.threadIdentifier, "unattended-kit")
    XCTAssertEqual(other.title, "Kit acted unattended")
    XCTAssertEqual(other.count, 1)
    XCTAssertEqual(other.body, "Listed dev")

    // More than 10 minutes after Patch's last action starts a fresh count.
    let reset = batcher.record(
      assistantId: "patch", assistantName: "Patch", summary: "Ran git status", at: start.addingTimeInterval(120 + 600))
    XCTAssertEqual(reset.count, 1)
    XCTAssertEqual(reset.body, "Ran git status")
  }
}
