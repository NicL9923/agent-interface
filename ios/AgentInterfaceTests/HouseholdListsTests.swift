import Observation
import os
import XCTest
@testable import AgentInterface

/// Shared lists, matching the web's tests/household/lists-ui.test.ts.
@MainActor final class HouseholdListsTests: XCTestCase {
  private let milk = #"{"id":"milk","text":"Milk","addedBy":{"person":"One"},"addedAt":"2026-11-07T18:00:00.000Z"}"#
  private var list: String { #"{"id":"g","name":"Groceries","items":["# + milk + "]}" }

  func testAttributionAndSavedWording() {
    XCTAssertEqual(ListActor(person: "Kit", assistant: "Ranch Hand").name, "Ranch Hand for Kit")
    XCTAssertEqual(ListActor(assistant: "Ranch Hand").name, "Ranch Hand")
    XCTAssertEqual(ListActor().name, "an assistant")
    XCTAssertEqual(ListRules.saved("Groceries", added: 1, sent: 3), "Added 1 item to Groceries. 2 already there.")
    XCTAssertEqual(ListRules.saved("Groceries", added: 3, sent: 3), "Added 3 items to Groceries.")
    XCTAssertEqual(ListRules.saved("Groceries", added: 0, sent: 3), "Already on Groceries.")
  }

  func testAFailedSaveIsReportedAndARetrySendsTheSameItem() async throws {
    let refuse = OSAllocatedUnfairLock(initialState: true)
    let lists = #"{"lists":["# + list + "]}"
    let added = #"{"list":"# + list + #","added":1}"#
    let server = FakeServer { request in
      if request.httpMethod == "GET" { return .init(body: lists) }
      return refuse.withLock { $0 } ? .init(status: 409, body: #"{"error":"This list is full."}"#) : .init(body: added)
    }
    let store = AppStore()
    store.widgetSnapshotURL = nil
    defer { FakeExchange.remove(host: server.origin.host!) }
    store.api = server.api()
    store.bootstrap = try contractBootstrap()
    let model = HouseholdListsModel()
    await model.load(store)
    XCTAssertEqual(model.list?.items.map(\.text), ["Milk"])

    let refused = await model.add(store, "Eggs")
    XCTAssertFalse(refused, "The words stay in the field")
    XCTAssertEqual(model.error, "Couldn't add Eggs. This list is full.")
    refuse.withLock { $0 = false }
    let saved = await model.add(store, "Eggs")
    XCTAssertTrue(saved)
    XCTAssertNil(model.error)
    let ids = zip(server.requests, server.bodies).filter { $0.0.httpMethod == "POST" }.compactMap { _, body -> String? in
      let object = try? JSONSerialization.jsonObject(with: body) as? [String: Any]
      return (object?["items"] as? [[String: Any]])?.first?["id"] as? String
    }
    XCTAssertEqual(ids.count, 2)
    XCTAssertEqual(ids.first, ids.last, "A retry names the same item, so it is added once")

    let item = try XCTUnwrap(model.list?.items.first)
    refuse.withLock { $0 = true }
    await model.setChecked(store, item, true)
    XCTAssertEqual(model.error, "Couldn't check off Milk. This list is full.")
    XCTAssertNil(model.saving["milk"], "The box goes back to what the server has")
  }

  func testAnotherListGetsItsOwnItemID() async throws {
    let lists = #"{"lists":["# + list + #",{"id":"h","name":"Hardware","items":[]}]}"#
    let server = FakeServer { request in
      request.httpMethod == "GET" ? .init(body: lists) : .init(status: 503, body: #"{"error":"Try again."}"#)
    }
    let store = AppStore()
    store.widgetSnapshotURL = nil
    defer { FakeExchange.remove(host: server.origin.host!) }
    store.api = server.api()
    store.bootstrap = try contractBootstrap()
    let model = HouseholdListsModel()
    await model.load(store)

    _ = await model.add(store, "Eggs")
    model.selected = "h"
    _ = await model.add(store, "Eggs")

    let posts = zip(server.requests, server.bodies).filter { $0.0.httpMethod == "POST" }
    XCTAssertEqual(posts.map { $0.0.url!.path }, ["/api/lists/g/items", "/api/lists/h/items"])
    let ids = posts.compactMap { _, body -> String? in
      let object = try? JSONSerialization.jsonObject(with: body) as? [String: Any]
      return (object?["items"] as? [[String: Any]])?.first?["id"] as? String
    }
    XCTAssertEqual(ids.count, 2)
    XCTAssertNotEqual(ids.first, ids.last, "The server refuses an ID another list knows")
  }

  func testASecondTapWhileSavingIsSentAfterTheFirst() async throws {
    let lists = #"{"lists":["# + list + "]}"
    let response = #"{"list":"# + list + "}"
    let server = FakeServer { request in .init(body: request.httpMethod == "GET" ? lists : response) }
    let store = AppStore()
    store.widgetSnapshotURL = nil
    defer { FakeExchange.remove(host: server.origin.host!) }
    store.api = server.api()
    store.bootstrap = try contractBootstrap()
    let model = HouseholdListsModel()
    await model.load(store)
    let milk = try XCTUnwrap(model.list?.items.first)
    let release = server.hold(path: "/api/lists/g/items/milk")

    let first = Task { await model.setChecked(store, milk, true) }
    try await until { server.requests.contains { $0.httpMethod == "PATCH" } }
    await model.setChecked(store, milk, false)
    XCTAssertEqual(model.saving["milk"], false, "The box shows the last choice")
    release()
    await first.value

    let choices = zip(server.requests, server.bodies).filter { $0.0.httpMethod == "PATCH" }.compactMap { _, body -> Bool? in
      (try? JSONSerialization.jsonObject(with: body) as? [String: Any])?["checked"] as? Bool
    }
    XCTAssertEqual(choices, [true, false])
    XCTAssertNil(model.saving["milk"])
  }

  func testRemovingOffersUndo() async throws {
    let lists = #"{"lists":["# + list + "]}"
    let response = #"{"list":"# + list + "}"
    let server = FakeServer { request in .init(body: request.httpMethod == "GET" ? lists : response) }
    let store = AppStore()
    store.widgetSnapshotURL = nil
    defer { FakeExchange.remove(host: server.origin.host!) }
    store.api = server.api()
    store.bootstrap = try contractBootstrap()
    let model = HouseholdListsModel()
    await model.load(store)
    await model.remove(store, try XCTUnwrap(model.list?.items.first))
    XCTAssertEqual(model.undo, .init(what: .items(list: "g", ids: ["milk"]), message: "Removed Milk."))
    await model.restore(store)
    XCTAssertNil(model.undo)
    XCTAssertEqual(server.requests.filter { $0.httpMethod != "GET" }.map { "\($0.httpMethod!) \($0.url!.path)" },
      ["DELETE /api/lists/g/items/milk", "POST /api/lists/g/items/restore"])
  }

  func testInitialLoadErrorClearsAfterRecoveryWhileMutationErrorStays() async throws {
    let failGet = OSAllocatedUnfairLock(initialState: true)
    let lists = #"{"lists":["# + list + "]}"
    let server = FakeServer { request in
      if request.httpMethod == "GET" {
        return failGet.withLock { $0 }
          ? .init(status: 503, body: #"{"error":"Lists are temporarily unavailable."}"#)
          : .init(body: lists)
      }
      return .init(status: 409, body: #"{"error":"This list is full."}"#)
    }
    let store = AppStore()
    store.widgetSnapshotURL = nil
    defer { FakeExchange.remove(host: server.origin.host!) }
    store.api = server.api()
    store.bootstrap = try contractBootstrap()
    let model = HouseholdListsModel()

    await model.load(store)
    XCTAssertNil(model.lists)
    XCTAssertEqual(model.error, "Lists are temporarily unavailable.")

    failGet.withLock { $0 = false }
    await model.load(store)
    XCTAssertEqual(model.lists?.count, 1)
    XCTAssertNil(model.error, "Recovering from a failed initial read clears the loading error")

    let added = await model.add(store, "Eggs")
    XCTAssertFalse(added)
    XCTAssertEqual(model.error, "Couldn't add Eggs. This list is full.")

    await model.load(store)
    XCTAssertEqual(model.error, "Couldn't add Eggs. This list is full.", "A good poll leaves a mutation error on screen")
  }

  func testSelectedListIsRememberedPerScopeAndClearedOnSignOut() async throws {
    let suiteName = "HouseholdListsTests.\(UUID().uuidString)"
    let defaults = try XCTUnwrap(UserDefaults(suiteName: suiteName))
    defer { defaults.removePersistentDomain(forName: suiteName) }

    let lists = #"{"lists":["# + list + #",{"id":"h","name":"Hardware","items":[]}]}"#
    let firstServer = FakeServer { _ in .init(body: lists) }
    let secondServer = FakeServer { _ in .init(body: lists) }
    defer {
      FakeExchange.remove(host: firstServer.origin.host!)
      FakeExchange.remove(host: secondServer.origin.host!)
    }

    let firstStore = AppStore()
    firstStore.widgetSnapshotURL = nil
    firstStore.api = firstServer.api()
    firstStore.bootstrap = try contractBootstrap()

    let secondStore = AppStore()
    secondStore.widgetSnapshotURL = nil
    secondStore.api = secondServer.api()
    secondStore.bootstrap = try contractBootstrap()
    XCTAssertNotEqual(firstStore.scope, secondStore.scope)

    let firstModel = HouseholdListsModel(defaults: defaults)
    await firstModel.load(firstStore)
    XCTAssertEqual(firstModel.list?.id, "g")
    firstModel.selected = "h"

    let reopened = HouseholdListsModel(defaults: defaults)
    await reopened.load(firstStore)
    XCTAssertEqual(reopened.list?.id, "h", "A new model for the same scope reopens the saved list")

    let otherScope = HouseholdListsModel(defaults: defaults)
    await otherScope.load(secondStore)
    XCTAssertEqual(otherScope.list?.id, "g", "Another scope does not inherit the first scope's list")

    // Sign-out clears the saved list selection in UserDefaults.standard for the leaving scope.
    let standardModel = HouseholdListsModel()
    await standardModel.load(firstStore)
    standardModel.selected = "h"
    let savedScope = try XCTUnwrap(firstStore.scope)
    defer { HouseholdListsModel.clearSelection(for: savedScope) }
    XCTAssertEqual(UserDefaults.standard.string(forKey: HouseholdListsModel.selectionKey(for: savedScope)), "h")
    _ = await firstStore.signOut(localOnly: true)
    XCTAssertNil(UserDefaults.standard.string(forKey: HouseholdListsModel.selectionKey(for: savedScope)))
  }

  func testIdenticalListPollsDoNotTriggerObservationChanges() async throws {
    let payload = OSAllocatedUnfairLock(initialState: #"{"lists":["# + list + "]}")
    let server = FakeServer { _ in .init(body: payload.withLock { $0 }) }
    let store = AppStore()
    store.widgetSnapshotURL = nil
    defer { FakeExchange.remove(host: server.origin.host!) }
    store.api = server.api()
    store.bootstrap = try contractBootstrap()
    let model = HouseholdListsModel()
    await model.load(store)

    let changed = OSAllocatedUnfairLock(initialState: 0)
    withObservationTracking { _ = model.lists; _ = model.stale } onChange: { changed.withLock { $0 += 1 } }
    await model.load(store)
    XCTAssertEqual(changed.withLock { $0 }, 0, "Identical list poll must not publish")

    payload.withLock { $0 = #"{"lists":[]}"# }
    await model.load(store)
    XCTAssertEqual(changed.withLock { $0 }, 1, "Different list poll must publish")
  }

  func testChecklistSaveToListRetainsRowIdsAcrossFailureAndReordering() async throws {
    let shouldFail = OSAllocatedUnfairLock(initialState: true)
    let listJSON = list
    let server = FakeServer { request in
      if shouldFail.withLock({ $0 }) {
        return .init(status: 503, body: #"{"error":"Try again"}"#)
      }
      return .init(body: #"{"list":"# + listJSON + #","added":2}"#)
    }
    let store = AppStore()
    store.widgetSnapshotURL = nil
    defer { FakeExchange.remove(host: server.origin.host!); store.suspend() }
    store.api = server.api()
    store.bootstrap = try contractBootstrap()

    let groceries = HouseholdList(id: "g", name: "Groceries", items: [])
    let hardware = HouseholdList(id: "h", name: "Hardware", items: [])
    let milk = ChecklistListItem(id: "row-milk", text: "Milk")
    let eggs = ChecklistListItem(id: "row-eggs", text: "Eggs")

    let saver = SaveToListModel()
    // Attempt 1: only Milk unchecked -> fails.
    let a1 = await saver.save(items: [milk], to: groceries, using: store)
    XCTAssertFalse(a1)
    // Attempt 2: Eggs unchecked ahead of Milk -> Milk must keep its original UUID!
    let a2 = await saver.save(items: [eggs, milk], to: groceries, using: store)
    XCTAssertFalse(a2)
    // Attempt 3: Different destination list gets distinct UUIDs.
    let a3 = await saver.save(items: [eggs, milk], to: hardware, using: store)
    XCTAssertFalse(a3)
    // Attempt 4: Groceries succeeds -> retires pending UUIDs.
    shouldFail.withLock { $0 = false }
    let a4 = await saver.save(items: [eggs, milk], to: groceries, using: store)
    XCTAssertTrue(a4)
    // Attempt 5: Intentional new save after success gets fresh UUIDs.
    let a5 = await saver.save(items: [milk], to: groceries, using: store)
    XCTAssertTrue(a5)

    let posts: [[[String: String]]] = zip(server.requests, server.bodies)
      .filter { $0.0.httpMethod == "POST" }
      .compactMap { _, body in
        (try? JSONSerialization.jsonObject(with: body) as? [String: Any])?["items"] as? [[String: String]]
      }
    XCTAssertEqual(posts.count, 5)
    let firstMilkId = try XCTUnwrap(posts[0].first?["id"])
    let secondEggsId = try XCTUnwrap(posts[1].first { $0["text"] == "Eggs" }?["id"])
    let secondMilkId = try XCTUnwrap(posts[1].first { $0["text"] == "Milk" }?["id"])
    XCTAssertEqual(secondMilkId, firstMilkId, "Row identity must keep Milk's UUID even when Eggs appears before it")
    XCTAssertNotEqual(secondEggsId, firstMilkId)

    let hardwareMilkId = try XCTUnwrap(posts[2].first { $0["text"] == "Milk" }?["id"])
    XCTAssertNotEqual(hardwareMilkId, firstMilkId, "Different list must get a fresh UUID")

    let successMilkId = try XCTUnwrap(posts[3].first { $0["text"] == "Milk" }?["id"])
    XCTAssertEqual(successMilkId, firstMilkId)

    let freshMilkId = try XCTUnwrap(posts[4].first?["id"])
    XCTAssertNotEqual(freshMilkId, firstMilkId, "New save after confirmed success must get a fresh UUID")
  }

  func testChecklistSaveToListAvoidsDelimiterCollisions() async throws {
    let server = FakeServer { _ in .init(status: 503, body: #"{"error":"Try again"}"#) }
    let store = AppStore()
    store.widgetSnapshotURL = nil
    defer { FakeExchange.remove(host: server.origin.host!); store.suspend() }
    store.api = server.api()
    store.bootstrap = try contractBootstrap()

    let saver = SaveToListModel()
    let firstList = HouseholdList(id: "a|b", name: "First", items: [])
    let secondList = HouseholdList(id: "a", name: "Second", items: [])
    let first = await saver.save(items: [ChecklistListItem(id: "c", text: "d")], to: firstList, using: store)
    let second = await saver.save(items: [ChecklistListItem(id: "b|c", text: "d")], to: secondList, using: store)
    XCTAssertFalse(first)
    XCTAssertFalse(second)

    let posts: [[[String: String]]] = zip(server.requests, server.bodies)
      .filter { $0.0.httpMethod == "POST" }
      .compactMap { _, body in
        (try? JSONSerialization.jsonObject(with: body) as? [String: Any])?["items"] as? [[String: String]]
      }
    XCTAssertEqual(posts.count, 2)
    let firstId = try XCTUnwrap(posts[0].first?["id"])
    let secondId = try XCTUnwrap(posts[1].first?["id"])
    XCTAssertNotEqual(firstId, secondId, "List and row IDs containing '|' must not collide")
  }
}
