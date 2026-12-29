import os
import XCTest
@testable import AgentInterface

/// The Shortcuts that act on the server: run a routine once and send a message.
@MainActor final class ShortcutIntentTests: DeviceTestCase {
  func testTryOnceIntentUsesScopedEntityIdAndRejectsCrossAccountOrUnscopedParameters() async throws {
    let defaults = isolatedDefaults()
    let originalSession = RoutineCatalog.session
    RoutineCatalog.session = { nil }
    defer { RoutineCatalog.session = originalSession }
    let dir = temporaryDirectory()
    let routinesURL = dir.appendingPathComponent("routines.json")
    RoutineEntityQuery.snapshotURL = routinesURL
    addTeardownBlock { RoutineEntityQuery.snapshotURL = RoutineSnapshotStore.defaultURL }

    let routineSnap = RoutineSnapshot(scope: "scope-1", updatedAt: Date(), routines: [
      .init(id: "r-morning", botId: "kitchen", botName: "Kitchen", name: "Morning brief", enabled: true),
    ])
    RoutineSnapshotStore.write(routineSnap, to: routinesURL)
    let queried = try await RoutineEntityQuery().suggestedEntities()
    XCTAssertEqual(queried.map(\.id), ["scope-1|r-morning"])

    let server = FakeServer { _ in
      .init(body: #"{"requestId":"req-1","routineId":"r-morning","botId":"kitchen","status":"accepted","message":"Started","startedAt":"2026-11-27T08:00:00Z"}"#)
    }
    let client = server.api(token: "tok")

    // Rejects unscoped legacy bare ID, cross-account persisted ID, and missing routine.
    for badId in ["r-morning", "scope-2|r-morning"] {
      do {
        _ = try await TryOnceIntent.execute(scopedRoutineId: badId, routineName: "Morning brief", snapshot: routineSnap, signedInScope: "scope-1", client: client, defaults: defaults)
        XCTFail("Expected signedOut for \(badId)")
      } catch let error as AssistantIntentError {
        XCTAssertEqual(String(describing: error), String(describing: AssistantIntentError.signedOut))
      }
    }
    do {
      _ = try await TryOnceIntent.execute(scopedRoutineId: "scope-1|missing", routineName: "Missing", snapshot: routineSnap, signedInScope: "scope-1", client: client, defaults: defaults)
      XCTFail("Expected missing")
    } catch let error as AssistantIntentError {
      XCTAssertEqual(String(describing: error), String(describing: AssistantIntentError.missing))
    }
    XCTAssertNil(server.lastRequest)

    // Valid scoped run posts to /api/routines/r-morning/run with a requestId.
    let dialog = try await TryOnceIntent.execute(scopedRoutineId: "scope-1|r-morning", routineName: "Morning brief", snapshot: routineSnap, signedInScope: "scope-1", client: client, defaults: defaults)
    XCTAssertEqual(dialog, "Started Morning brief.")
    XCTAssertEqual(server.lastRequest?.url?.path, "/api/routines/r-morning/run")

    // Sign-out clears RoutineSnapshotStore.
    RoutineSnapshotStore.write(nil, to: routinesURL)
    let afterSignOut = try await RoutineEntityQuery().suggestedEntities()
    XCTAssertEqual(afterSignOut, [])
  }

  func testSendAssistantMessageIntentEnforcesOptInScopeLengthAndPersistentRateLimit() async throws {
    let defaults = isolatedDefaults()
    let snap = WidgetSnapshot(scope: "scope-1", generatedAt: Date(), assistants: [
      .init(id: "kitchen", name: "Kitchen", activity: "idle", lastMessage: nil, lastMessageAt: nil, color: nil, pinned: true),
    ])
    let server = FakeServer { _ in
      .init(body: #"{"requestId":"r1","status":"accepted","turn":"started"}"#)
    }
    let client = server.api(token: "tok")
    let scopedKitchen = ScopedAssistantEntity.scopedId(scope: "scope-1", botId: "kitchen")

    // Disabled by default.
    do {
      _ = try await SendAssistantMessageIntent.execute(
        scopedAssistantId: scopedKitchen, assistantName: "Kitchen", message: "Start coffee",
        snapshot: snap, signedInScope: "scope-1", client: client, defaults: defaults
      )
      XCTFail("Expected sendDisabled by default")
    } catch let error as AssistantIntentError {
      XCTAssertEqual(String(describing: error), String(describing: AssistantIntentError.sendDisabled))
    }
    XCTAssertNil(server.lastRequest)

    // Enable opt-in for scope-1.
    ShortcutSendPolicy.setEnabled(true, for: "scope-1", defaults: defaults)

    // Cross-account persisted entity (account A saved "scope-A|kitchen") and unscoped "kitchen" are rejected!
    for badId in ["kitchen", "scope-A|kitchen"] {
      do {
        _ = try await SendAssistantMessageIntent.execute(
          scopedAssistantId: badId, assistantName: "Kitchen", message: "Hijack",
          snapshot: snap, signedInScope: "scope-1", client: client, defaults: defaults
        )
        XCTFail("Expected signedOut for \(badId)")
      } catch let error as AssistantIntentError {
        XCTAssertEqual(String(describing: error), String(describing: AssistantIntentError.signedOut))
      }
    }

    // Missing client fails BEFORE consuming a cooldown slot.
    let t0 = Date(timeIntervalSince1970: 1_800_000_000)
    do {
      _ = try await SendAssistantMessageIntent.execute(
        scopedAssistantId: scopedKitchen, assistantName: "Kitchen", message: "No client",
        snapshot: snap, signedInScope: "scope-1", client: nil, defaults: defaults, now: t0
      )
      XCTFail("Expected signedOut when client is nil")
    } catch let error as AssistantIntentError {
      XCTAssertEqual(String(describing: error), String(describing: AssistantIntentError.signedOut))
    }

    // Rejects overly long messages (> 4,000 chars).
    let longText = String(repeating: "a", count: ShortcutSendPolicy.maxMessageLength + 1)
    do {
      _ = try await SendAssistantMessageIntent.execute(
        scopedAssistantId: scopedKitchen, assistantName: "Kitchen", message: longText,
        snapshot: snap, signedInScope: "scope-1", client: client, defaults: defaults, now: t0
      )
      XCTFail("Expected sendTooLong")
    } catch let error as AssistantIntentError {
      XCTAssertEqual(String(describing: error), String(describing: AssistantIntentError.sendTooLong))
    }

    // Valid send succeeds at t0 (proving nil-client attempt did not consume the slot).
    let ok = try await SendAssistantMessageIntent.execute(
      scopedAssistantId: scopedKitchen, assistantName: "Kitchen", message: "Check grocery list",
      snapshot: snap, signedInScope: "scope-1", client: client, defaults: defaults, now: t0
    )
    XCTAssertEqual(ok, "Sent to Kitchen.")
    XCTAssertEqual(server.lastRequest?.url?.path, "/api/bots/kitchen/messages")

    // Immediate second send hits persisted cooldown in UserDefaults (survives process restart).
    XCTAssertGreaterThan(defaults.double(forKey: ShortcutSendPolicy.cooldownKey(scope: "scope-1", botId: "kitchen")), 0)
    do {
      _ = try await SendAssistantMessageIntent.execute(
        scopedAssistantId: scopedKitchen, assistantName: "Kitchen", message: "Again",
        snapshot: snap, signedInScope: "scope-1", client: client, defaults: defaults, now: t0.addingTimeInterval(2)
      )
      XCTFail("Expected rateLimited")
    } catch let error as AssistantIntentError {
      XCTAssertEqual(String(describing: error), String(describing: AssistantIntentError.rateLimited))
    }

    // After cooldown passes, send works again.
    let okAfter = try await SendAssistantMessageIntent.execute(
      scopedAssistantId: scopedKitchen, assistantName: "Kitchen", message: "After cooldown",
      snapshot: snap, signedInScope: "scope-1", client: client, defaults: defaults, now: t0.addingTimeInterval(6)
    )
    XCTAssertEqual(okAfter, "Sent to Kitchen.")
  }

  func testTryOnceIntentPersistsRecoveryIdOn504AndChecksWithoutPostingAgain() async throws {
    let defaults = isolatedDefaults()
    let routineSnap = RoutineSnapshot(scope: "scope-1", updatedAt: Date(), routines: [
      .init(id: "r-morning", botId: "kitchen", botName: "Kitchen", name: "Morning brief", enabled: true),
    ])
    let postCount = OSAllocatedUnfairLock(initialState: 0)
    let getCount = OSAllocatedUnfairLock(initialState: 0)
    let server = FakeServer { request in
      if request.httpMethod == "POST" {
        postCount.withLock { $0 += 1 }
        return .init(status: 504, body: #"{"error":"Gateway timeout"}"#)
      }
      if request.httpMethod == "GET" {
        getCount.withLock { $0 += 1 }
        let reqId = request.url?.lastPathComponent ?? ""
        return .init(body: #"{"requestId":"\#(reqId)","routineId":"r-morning","botId":"kitchen","status":"accepted","startedAt":"2026-12-01T08:00:00Z"}"#)
      }
      return .init(status: 404, body: "{}")
    }
    let client = server.api(token: "tok")
    defer { FakeExchange.remove(host: server.origin.host!) }

    // First attempt gets 504 -> preserves pending receipt instead of discarding requestId.
    do {
      _ = try await TryOnceIntent.execute(
        scopedRoutineId: "scope-1|r-morning", routineName: "Morning brief",
        snapshot: routineSnap, signedInScope: "scope-1", client: client, defaults: defaults
      )
      XCTFail("Expected failure on 504")
    } catch {}
    XCTAssertEqual(postCount.withLock { $0 }, 1)
    let saved = try XCTUnwrap(RoutineRunStore.load(scope: "scope-1", routineId: "r-morning", defaults: defaults))
    XCTAssertFalse(saved.finished)

    // Second invocation checks status via GET instead of posting a duplicate run.
    let recovered = try await TryOnceIntent.execute(
      scopedRoutineId: "scope-1|r-morning", routineName: "Morning brief",
      snapshot: routineSnap, signedInScope: "scope-1", client: client, defaults: defaults
    )
    XCTAssertEqual(recovered, "Started Morning brief.")
    XCTAssertEqual(postCount.withLock { $0 }, 1, "Must never POST a second time while previous run is unconfirmed")
    XCTAssertEqual(getCount.withLock { $0 }, 1)

    // Honest receipt interpretation for skipped/failed/completed/uncertain.
    let skipped = RoutineRunReceipt(requestId: "a", routineId: "r", botId: "b", status: "skipped", message: "Quiet hours", startedAt: "2026-12-01T08:00:00Z")
    XCTAssertEqual(RoutineRunStore.interpret(skipped, routineName: "Morning brief"), "Run skipped. Quiet hours")
    let failed = RoutineRunReceipt(requestId: "a", routineId: "r", botId: "b", status: "failed", message: "Boom", startedAt: "2026-12-01T08:00:00Z")
    XCTAssertEqual(RoutineRunStore.interpret(failed, routineName: "Morning brief"), "Run failed. Boom")
  }

  func testSendAndTellShortcutsReconcileAmbiguousGatewayAndDecodeFailures() async throws {
    let previousDelays = SendAssistantMessageIntent.confirmationDelays
    SendAssistantMessageIntent.confirmationDelays = [.zero]
    defer { SendAssistantMessageIntent.confirmationDelays = previousDelays }

    let snap = WidgetSnapshot(scope: "scope-1", generatedAt: Date(), assistants: [
      .init(id: "kitchen", name: "Kitchen", activity: "idle", lastMessage: nil, lastMessageAt: nil, color: nil, pinned: true),
    ])

    for (label, status, body) in [
      ("502", 502, #"{"error":"Bad gateway"}"#),
      ("503", 503, #"{"error":"Unavailable"}"#),
      ("504", 504, #"{"error":"Gateway timeout"}"#),
      ("invalid-json", 200, "not-json"),
    ] {
      let lookups = OSAllocatedUnfairLock(initialState: [String]())
      let server = FakeServer { request in
        if request.httpMethod == "POST" {
          return .init(status: status, body: body)
        }
        let id = request.url?.lastPathComponent ?? ""
        lookups.withLock { $0.append(id) }
        return .init(body: #"{"requestId":"\#(id)","status":"accepted","turn":"started"}"#)
      }
      defer { FakeExchange.remove(host: server.origin.host!) }
      let client = server.api(token: "tok")

      let result = try await SendAssistantMessageIntent.send("Hello", to: "kitchen", named: "Kitchen", using: client)
      XCTAssertEqual(result, "Sent to Kitchen.", label)
      let posted = zip(server.requests, server.bodies)
        .filter { $0.0.httpMethod == "POST" }
        .compactMap { _, data -> String? in
          (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["requestId"] as? String
        }
      let checked = lookups.withLock { $0 }
      XCTAssertEqual(posted.count, 1, "Must issue exactly one POST for \(label)")
      XCTAssertEqual(checked, posted, "Must look up the exact original requestId for \(label)")
    }

    // TellAssistantIntent shares the same send() reconciliation path.
    let tellServer = FakeServer { request in
      if request.httpMethod == "POST" { return .init(status: 502, body: #"{"error":"Bad gateway"}"#) }
      let id = request.url?.lastPathComponent ?? ""
      return .init(body: #"{"requestId":"\#(id)","status":"accepted","turn":"started"}"#)
    }
    defer { FakeExchange.remove(host: tellServer.origin.host!) }
    let tellClient = tellServer.api(token: "tok")
    let tellReply = try await TellAssistantIntent.execute(
      scopedAssistantId: ScopedAssistantEntity.scopedId(scope: "scope-1", botId: "kitchen"),
      assistantName: "Kitchen",
      message: "Start dinner",
      snapshot: { snap },
      session: { ("scope-1", tellClient) },
      confirm: { _ in }
    )
    XCTAssertEqual(tellReply, "Sent to Kitchen.")
    XCTAssertEqual(tellServer.requests.filter { $0.httpMethod == "POST" }.count, 1)
    XCTAssertEqual(tellServer.requests.filter { $0.httpMethod == "GET" }.count, 1)

    // Definitive 4xx fails immediately without lookup.
    let refusedServer = FakeServer { _ in .init(status: 400, body: #"{"error":"Bad request"}"#) }
    defer { FakeExchange.remove(host: refusedServer.origin.host!) }
    do {
      _ = try await SendAssistantMessageIntent.send("Bad", to: "kitchen", named: "Kitchen", using: refusedServer.api(token: "tok"))
      XCTFail("Expected failed on 400")
    } catch {}
    XCTAssertEqual(refusedServer.requests.filter { $0.httpMethod == "GET" }.count, 0)
  }
}
