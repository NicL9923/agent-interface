import XCTest
@testable import AgentInterface

/// The Focus filter's choice of assistants and approvals.
@MainActor final class FocusFilterTests: XCTestCase {
  func testAFocusLetsChosenAssistantsHouseholdNewsAndOptionallyEveryApprovalThrough() {
    let open = FocusChoice()
    XCTAssertFalse(open.active)
    XCTAssertTrue(open.predicate.evaluate(with: "garden"))
    let focus = FocusChoice(assistantIds: ["kitchen"], allApprovals: true)
    XCTAssertTrue(focus.predicate.evaluate(with: "kitchen"))
    XCTAssertTrue(focus.predicate.evaluate(with: "household"))
    XCTAssertTrue(focus.predicate.evaluate(with: "approval:garden"), "Work waiting on a decision is never stranded")
    XCTAssertFalse(focus.predicate.evaluate(with: "garden"))
    let strict = FocusChoice(assistantIds: ["kitchen"], allApprovals: false)
    XCTAssertTrue(strict.predicate.evaluate(with: "approval:kitchen"))
    XCTAssertFalse(strict.predicate.evaluate(with: "approval:garden"))
    XCTAssertTrue(strict.predicate.evaluate(with: "household"))
  }

  func testAFocusNarrowsHomeUnlessItNamesNobodyHereAndIsSavedUntilItEnds() throws {
    let bots = try JSONDecoder().decode(Bootstrap.self, from: Data(bootstrapJSON().utf8)).bots
    XCTAssertEqual(FocusChoice(assistantIds: ["kitchen"]).shown(bots).map(\.id), ["kitchen"])
    XCTAssertEqual(FocusChoice(assistantIds: ["someone-else"]).shown(bots).map(\.id), ["kitchen"], "Another account's choice shows everyone")
    let defaults = try XCTUnwrap(UserDefaults(suiteName: "focus-\(UUID().uuidString)"))
    FocusChoice(assistantIds: ["kitchen"], allApprovals: false).save(defaults)
    XCTAssertEqual(FocusChoice.saved(defaults), FocusChoice(assistantIds: ["kitchen"], allApprovals: false))
    FocusChoice().save(defaults)
    XCTAssertEqual(FocusChoice.saved(defaults), FocusChoice())
  }
}
