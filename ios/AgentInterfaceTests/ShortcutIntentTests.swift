import XCTest
@testable import AgentInterface

/// The Shortcuts that act on the server: run a routine once and send a message.
@MainActor final class ShortcutIntentTests: DeviceTestCase {
  func testTryOnceIntentUsesScopedEntityIdAndRejectsCrossAccountOrUnscopedParameters() async throws {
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
        _ = try await TryOnceIntent.execute(scopedRoutineId: badId, routineName: "Morning brief", snapshot: routineSnap, signedInScope: "scope-1", client: client)
        XCTFail("Expected signedOut for \(badId)")
      } catch let error as AssistantIntentError {
        XCTAssertEqual(String(describing: error), String(describing: AssistantIntentError.signedOut))
      }
    }
    do {
      _ = try await TryOnceIntent.execute(scopedRoutineId: "scope-1|missing", routineName: "Missing", snapshot: routineSnap, signedInScope: "scope-1", client: client)
      XCTFail("Expected missing")
    } catch let error as AssistantIntentError {
      XCTAssertEqual(String(describing: error), String(describing: AssistantIntentError.missing))
    }
    XCTAssertNil(server.lastRequest)

    // Valid scoped run posts to /api/routines/r-morning/run with a requestId.
    let dialog = try await TryOnceIntent.execute(scopedRoutineId: "scope-1|r-morning", routineName: "Morning brief", snapshot: routineSnap, signedInScope: "scope-1", client: client)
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
}
