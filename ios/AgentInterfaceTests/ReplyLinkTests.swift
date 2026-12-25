import XCTest
@testable import AgentInterface

/// Where a link in a reply opens.
@MainActor final class ReplyLinkTests: XCTestCase {
  func testReplyLinksCallAfterAskingOpenAppPagesAndLeaveTheRestToTheSystem() throws {
    let origin = try XCTUnwrap(URL(string: "https://home.example.test"))
    func link(_ value: String) throws -> ReplyLink { ReplyLink.of(try XCTUnwrap(URL(string: value)), origin: origin) }
    XCTAssertEqual(try link("tel:+1-555-0100"), .call(number: "+1-555-0100"))
    XCTAssertEqual(try link("tel:%2B1%20555%200100"), .call(number: "+1 555 0100"))
    XCTAssertEqual(try link("/?view=today"), .inApp("/?view=today"))
    XCTAssertEqual(try link("?bot=ranch&routine=r1"), .inApp("/?bot=ranch&routine=r1"))
    XCTAssertEqual(try link("https://home.example.test/?view=outputs"), .inApp("/?view=outputs"))
    XCTAssertEqual(try link("https://elsewhere.example.test/?view=today"), .system)
    XCTAssertEqual(try link("https://home.example.test/help"), .system)
    XCTAssertEqual(try link("mailto:a@example.test"), .system)
    XCTAssertEqual(try link("/home/assistant/notes.md"), .none)
    XCTAssertEqual(try link("#heading"), .none, "No heading has an address on either client")
    XCTAssertEqual(try link("javascript:alert(1)"), .none)
  }
}
