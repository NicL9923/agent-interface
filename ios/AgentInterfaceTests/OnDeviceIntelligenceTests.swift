import XCTest
@testable import AgentInterface

/// The on-device model helpers, which never change the person's words.
@MainActor final class OnDeviceIntelligenceTests: XCTestCase {
  func testOnDeviceIntelligenceHelpersPolishSuggestSummarizeAndPreserveWords() async {
    // Pure punctuation/capitalization cleanup succeeds.
    let polished = await OnDeviceIntelligence.polishTranscript("check the north gate tomorrow") { _, _ in
      "Check the north gate tomorrow."
    }
    XCTAssertEqual(polished, "Check the north gate tomorrow.")

    // Dropping a negation or altering any word falls back to the exact raw transcript!
    let droppedNegation = await OnDeviceIntelligence.polishTranscript("do not delete the invoice") { _, _ in
      "Delete the invoice."
    }
    XCTAssertEqual(droppedNegation, "do not delete the invoice")

    let runaway = await OnDeviceIntelligence.polishTranscript("hi") { _, _ in
      String(repeating: "very long hallucination ", count: 20)
    }
    XCTAssertEqual(runaway, "hi")

    let unavailable = await OnDeviceIntelligence.polishTranscript("raw words") { _, _ in nil }
    XCTAssertEqual(unavailable, "raw words")

    // Reference title strips quotes and respects 80-char limit; skips short text.
    let shortRef = await OnDeviceIntelligence.suggestReferenceTitle(for: "Too short") { _, _ in "Should not run" }
    XCTAssertNil(shortRef)

    let refTitle = await OnDeviceIntelligence.suggestReferenceTitle(for: "Here is a detailed comparison of ranch solar inverter battery backups for winter.") { _, _ in
      "\"Winter Solar Inverter Comparison\""
    }
    XCTAssertEqual(refTitle, "Winter Solar Inverter Comparison")

    // Group title requires 2+ members.
    let singleMember = await OnDeviceIntelligence.suggestGroupTitle(members: ["Kitchen"]) { _, _ in "Solo" }
    XCTAssertNil(singleMember)
    let groupTitle = await OnDeviceIntelligence.suggestGroupTitle(members: ["Kitchen", "Ranch"]) { _, _ in "Household Ops" }
    XCTAssertEqual(groupTitle, "Household Ops")

    // Share snippet summarization requires >=240 chars and rejects expansions.
    let longShare = String(repeating: "This is a long article paragraph about pasture irrigation schedules. ", count: 6)
    let summary = await OnDeviceIntelligence.summarizeSharedSnippet(longShare) { _, _ in
      "Summary of pasture irrigation schedules."
    }
    XCTAssertEqual(summary, "Summary of pasture irrigation schedules.")

    let expanded = await OnDeviceIntelligence.summarizeSharedSnippet(longShare) { _, _ in
      longShare + " extra"
    }
    XCTAssertNil(expanded)
  }
}
