import XCTest
import os
@testable import AgentInterface

@MainActor final class HouseholdOutputsTests: XCTestCase {
  private func home() throws -> Bootstrap {
    try JSONDecoder().decode(Bootstrap.self, from: Data(#"""
      {
        "user":{"id":"me","name":"Me","email":"me@example.test"},"household":[],
        "preferences":{"presentation":"simple","theme":"system","favorites":["trip"],"sections":[],"followBots":[],"mainBotId":"sage"},
        "bots":[
          {"id":"sage","name":"Sage","model":"m","shared":false,"ownerId":"me","activity":"idle"},
          {"id":"trip","name":"#Trip","model":"m","shared":false,"ownerId":"me","activity":"idle"},
          {"id":"shared","name":"Shared","model":"m","shared":true,"activity":"idle"}
        ],
        "channels":[{"botId":"trip","parentBotId":"sage","ownerId":"me","topic":"Trip","name":"#Trip","description":"","createdAt":"2026-12-01T12:00:00Z"}],
        "capabilities":{},"connection":{"connected":true}
      }
      """#.utf8))
  }

  func testTopicNestingRequiresVisibleParentChildAndMatchingOwner() throws {
    var boot = try home()
    let topic = try XCTUnwrap(boot.channels?.first)
    var wrongParent = topic, otherOwner = topic, selfLink = topic
    wrongParent.parentBotId = "previous"
    otherOwner.ownerId = "someone-else"
    selfLink.botId = "sage"
    boot.channels = [wrongParent, otherOwner, selfLink, topic, topic]
    XCTAssertEqual(boot.topics(in: boot.bots), [topic])
    XCTAssertEqual(boot.preferences.pinnedAssistants(boot.homeRows(in: boot.bots).roster).map(\.id), ["sage"])
    XCTAssertEqual(boot.homeRows(in: boot.bots.filter { $0.id != "sage" }).roster.map(\.id), ["trip", "shared"])
    XCTAssertTrue(boot.topics(in: boot.bots.filter { $0.id != "sage" }).isEmpty)
    XCTAssertTrue(boot.topics(in: boot.bots.filter { $0.id != "trip" }).isEmpty)
    boot.bots[0].shared = true
    XCTAssertTrue(boot.topics(in: boot.bots).isEmpty)
  }

  func testChannelCleansPrefixesOmitsEmptyFocusAndEnforcesServerLimits() throws {
    let channel = try XCTUnwrap(ChannelInput(topic: "  ### Trip ", focus: " \n"))
    XCTAssertEqual(try JSONSerialization.jsonObject(with: JSONEncoder().encode(channel)) as? [String: String], ["topic": "Trip"])
    let name = String(repeating: "🌵", count: 30), focus = String(repeating: "a", count: 400)
    XCTAssertEqual(ChannelInput(topic: name, focus: " \(focus) ")?.description, focus)
    XCTAssertNil(ChannelInput(topic: name + "a", focus: ""))
    XCTAssertNil(ChannelInput(topic: name, focus: focus + "b"))
    XCTAssertNil(ChannelInput(topic: "  ###  ", focus: "Goals"))
  }

  func testPendingRequestIdReusesOnRetryAndRotatesOnEditOrReset() {
    var pending = PendingRequestId<String>()
    var seq = 0
    let make = { () -> String in seq += 1; return "id-\(seq)" }
    XCTAssertEqual(pending.id(for: "same", make: make), "id-1")
    XCTAssertEqual(pending.id(for: "same", make: make), "id-1")
    XCTAssertEqual(pending.id(for: "edited", make: make), "id-2")
    pending.reset()
    XCTAssertEqual(pending.id(for: "edited", make: make), "id-3")
  }

  func testTaskAndChannelCreatesFallBackWhenOlderServerRejectsRequestId() async throws {
    let taskJSON = """
      {"task":{"id":"t1","botId":"sage","title":"Fix fence","status":"working","revision":1}}
      """
    let taskCalls = OSAllocatedUnfairLock(initialState: 0)
    let taskServer = FakeServer { _ in
      let attempt = taskCalls.withLock { count -> Int in count += 1; return count }
      if attempt == 1 { return .init(status: 400, body: #"{"error":"Invalid request"}"#) }
      return .init(status: 200, body: taskJSON)
    }
    defer { FakeExchange.remove(host: taskServer.origin.host!) }
    let createdTask = try await NewTaskRequest.create(
      NewTaskRequest(requestId: "00000000-0000-4000-8000-000000000001", botId: "sage", title: "Fix fence", notes: ""),
      api: taskServer.api()
    )
    XCTAssertEqual(createdTask.task.id, "t1")
    XCTAssertEqual(taskServer.bodies.count, 2)
    let firstTaskBody = try XCTUnwrap(JSONSerialization.jsonObject(with: taskServer.bodies[0]) as? [String: Any])
    let retryTaskBody = try XCTUnwrap(JSONSerialization.jsonObject(with: taskServer.bodies[1]) as? [String: Any])
    XCTAssertEqual(firstTaskBody["requestId"] as? String, "00000000-0000-4000-8000-000000000001")
    XCTAssertNil(retryTaskBody["requestId"])

    let channelJSON = """
      {"channel":{"botId":"trips","parentBotId":"sage","ownerId":"me","topic":"Trips","name":"#Trips","description":"","createdAt":"2026-12-01T12:00:00Z"},"bot":{"id":"trips","name":"#Trips","model":"m","shared":false,"ownerId":"me","activity":"idle"}}
      """
    let channelCalls = OSAllocatedUnfairLock(initialState: 0)
    let channelServer = FakeServer { _ in
      let attempt = channelCalls.withLock { count -> Int in count += 1; return count }
      if attempt == 1 { return .init(status: 400, body: #"{"error":"Invalid request"}"#) }
      return .init(status: 200, body: channelJSON)
    }
    defer { FakeExchange.remove(host: channelServer.origin.host!) }
    let channelInput = try XCTUnwrap(ChannelInput(topic: "Trips", focus: "", requestId: "00000000-0000-4000-8000-000000000002"))
    let createdChannel = try await ChannelInput.create(channelInput, api: channelServer.api())
    XCTAssertEqual(createdChannel.channel.botId, "trips")
    XCTAssertEqual(channelServer.bodies.count, 2)
    let firstChannelBody = try XCTUnwrap(JSONSerialization.jsonObject(with: channelServer.bodies[0]) as? [String: Any])
    let retryChannelBody = try XCTUnwrap(JSONSerialization.jsonObject(with: channelServer.bodies[1]) as? [String: Any])
    XCTAssertEqual(firstChannelBody["requestId"] as? String, "00000000-0000-4000-8000-000000000002")
    XCTAssertNil(retryChannelBody["requestId"])
  }

  func testBrainDumpRetriesKeepTheirIdentityAndDoNotClearChatDrafts() throws {
    var draft = BrainDumpDraft()
    XCTAssertNil(draft.request)
    draft.notes = "  Errands "
    let first = try XCTUnwrap(draft.request)
    let body = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(first)) as? [String: Any])
    XCTAssertEqual(Set(body.keys), ["text", "requestId", "attachments"])
    XCTAssertEqual(body["attachments"] as? [String], [])
    draft.checkingDelivery = true
    draft.appendTranscript("  ")
    XCTAssertEqual(draft.request?.requestId, first.requestId)
    XCTAssertTrue(draft.checkingDelivery)
    draft.appendTranscript(" Call the vet. ")
    XCTAssertFalse(draft.checkingDelivery)
    XCTAssertEqual(draft.notes, "Errands\n\nCall the vet.")
    XCTAssertNotEqual(try XCTUnwrap(draft.request).requestId, first.requestId)
    draft.notes = String(repeating: "🌵", count: 10_000)
    XCTAssertNotNil(draft.request)
    draft.notes += "x"
    XCTAssertNil(draft.request)
  }

  func testOutputSearchEncodesQueryAndAssistantIndependently() {
    let filter = OutputFilter(kind: .file, botId: "a/b", query: "  x+y & z? ")
    XCTAssertEqual(filter.path, "/deliverables?kind=file&botId=a%2Fb&q=x%2By%20%26%20z%3F")
    XCTAssertEqual(OutputFilter(kind: .view, query: " \n").path, "/deliverables?kind=view")
  }

  func testOutputDraftBelongsToItsSourceAndCannotCrossAccounts() async throws {
    let store = AppStore(), server = FakeServer()
    store.api = server.api()
    store.bootstrap = try home()
    let scope = try XCTUnwrap(store.scope)
    defer {
      for key in UserDefaults.standard.dictionaryRepresentation().keys where key.hasPrefix("native.\(scope).") {
        UserDefaults.standard.removeObject(forKey: key)
      }
    }
    store.selectedBotId = "shared"
    let source = OutputSource(scope: scope, botId: "trip")
    let main = MainAssistantTarget(scope: scope, botId: "sage")
    XCTAssertTrue(main.isCurrent(store))
    XCTAssertTrue(store.addOutputDraft("Change the trip", source: source))
    XCTAssertEqual(store.additions.map(\.botId), ["trip"])
    XCTAssertEqual(store.additions.first?.text, "Change the trip")
    XCTAssertEqual(store.draft.text, "")
    store.brainDumpDrafts["sage"] = BrainDumpDraft()
    store.brainDumpDrafts["sage"]?.notes = "Personal notes"
    store.bootstrap?.preferences.mainBotId = "trip"
    XCTAssertEqual(store.brainDumpDrafts["sage"]?.notes, "Personal notes")
    XCTAssertNil(store.brainDumpDrafts["trip"])
    XCTAssertFalse(main.isCurrent(store))
    store.bootstrap?.user.id = "other"
    XCTAssertTrue(store.brainDumpDrafts.isEmpty)
    XCTAssertFalse(store.addOutputDraft("Private notes", source: source))
    await source.open(store, messageId: "reply")
    XCTAssertEqual(store.selectedBotId, "shared")
    XCTAssertTrue(store.additions.isEmpty)
    XCTAssertTrue(server.requests.isEmpty)
  }

  func testQuickSwitchAddsCaptureAndChannelsOnlyForAnAvailableMainAssistant() throws {
    let boot = try home()
    XCTAssertEqual(QuickSwitch.entries(query: "Brain dump", bots: boot.bots, pinned: [], main: "sage").first?.target, .mainAction(.capture))
    XCTAssertEqual(QuickSwitch.entries(query: "channel", bots: boot.bots, pinned: [], main: "sage").first?.target, .mainAction(.channel))
    XCTAssertTrue(QuickSwitch.entries(query: "Brain dump", bots: boot.bots, pinned: [], main: "gone").isEmpty)
  }
}
