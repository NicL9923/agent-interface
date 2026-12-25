import XCTest
@testable import AgentInterface

/// Search answers, and which results open the live chat.
@MainActor final class SearchTests: RosterTestCase {
  func testASubmittedSearchOvertakenByTypingNeverReplacesTheShownQuery() {
    var requests = SearchRequests()
    // "gate" is shown. "hay" is submitted, then the person types "gate" back before it answers.
    let hay = requests.start()
    requests.queryChanged()
    XCTAssertFalse(requests.applies(hay, asked: "hay", query: "gate"), "The hay answer is stale under the gate query")
    XCTAssertFalse(requests.applies(hay, asked: "hay", query: "hay"), "Stale even if the query came back to hay")
    let gate = requests.start()
    XCTAssertTrue(requests.applies(gate, asked: "gate", query: " gate "))
    XCTAssertFalse(requests.applies(gate, asked: "gate", query: "gat"), "Only for the query it was asked for")
  }

  func testSavedReplyNeedsBothTheAssistantAndItsCurrentSessionForLiveNavigation() throws {
    let bots = [try bot("ranch", session: "current")]
    var item = SavedItem(id: "id", botId: "ranch", kind: "session", sessionId: "current",
      messageId: "message", title: "North fence", createdAt: "")
    XCTAssertEqual(DiscoveryView.liveMessage(item, bots: bots), "message")
    item.botId = "other"
    XCTAssertNil(DiscoveryView.liveMessage(item, bots: bots))
    item.botId = "ranch"
    item.sessionId = "archive"
    XCTAssertNil(DiscoveryView.liveMessage(item, bots: bots))
    item.sessionId = "current"
    item.kind = "routine"
    XCTAssertNil(DiscoveryView.liveMessage(item, bots: bots))
    item.kind = "session"
    item.messageId = nil
    XCTAssertNil(DiscoveryView.liveMessage(item, bots: bots))
  }

  func testOnlyHitsInTheAssistantsCurrentSessionOpenTheLiveChat() throws {
    func hit(_ session: String, message: String? = "m1", routine: String? = nil) throws -> SearchHit {
      var fields = #""botId":"ranch","botName":"Ranch","sessionId":"\#(session)","title":"t","snippet":"s""#
      if let message { fields += #","messageId":"\#(message)""# }
      if let routine { fields += #","routineId":"\#(routine)""# }
      return try JSONDecoder().decode(SearchHit.self, from: Data("{\(fields)}".utf8))
    }
    let bots = [try bot("ranch", session: "live")]
    XCTAssertEqual(DiscoveryView.liveMessage(try hit("live"), bots: bots), "m1")
    XCTAssertNil(DiscoveryView.liveMessage(try hit("old"), bots: bots), "Another session opens its history")
    XCTAssertNil(DiscoveryView.liveMessage(try hit("live", message: nil), bots: bots))
    XCTAssertNil(DiscoveryView.liveMessage(try hit("live", routine: "r"), bots: bots))
    XCTAssertNil(DiscoveryView.liveMessage(try hit("live"), bots: [try bot("ranch")]), "No known session is never live")
    XCTAssertEqual(DiscoveryView.minimumQuery, 2)
    XCTAssertEqual(DiscoveryView.searchDelay, .milliseconds(300))
    XCTAssertEqual(DiscoveryView.resultsAnnouncement(1), "1 result")
  }
}
