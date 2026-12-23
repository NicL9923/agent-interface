import XCTest

@testable import AgentInterface

@MainActor final class SignedInDevicesTests: XCTestCase {
  private func device(current: Bool = false, lastUsedAt: String? = nil, kind: String = "web") -> SignedInDevice {
    SignedInDevice(id: "a", name: "Chrome on Windows", kind: kind, lastUsedAt: lastUsedAt, current: current)
  }

  func testEachDeviceSaysWhichItIsAndWhenItWasLastUsed() throws {
    let now = try XCTUnwrap(ServerDate.parse("2026-10-01T12:00:00.000Z"))
    XCTAssertEqual(device(current: true).lastUsed(now: now), "This device")
    XCTAssertEqual(device().lastUsed(now: now), "Not used recently")
    XCTAssertTrue(device(lastUsedAt: "2026-09-29T12:00:00.000Z").lastUsed(now: now).hasPrefix("Last used "))
    XCTAssertEqual(device().kindName, "Browser")
    XCTAssertEqual(device(kind: "ios").kindName, "iPhone or iPad app")
  }

  func testSigningOutNamesOneDeviceOrEveryOtherAndSaysWhatThisDeviceIs() async throws {
    let server = FakeServer()
    let api = server.api()
    server.reply = .init(body: #"{"ok":true}"#)
    try await SignedInDevices.signOut("0f/..", api: api)
    XCTAssertEqual(server.lastRequest?.httpMethod, "DELETE")
    XCTAssertEqual(server.lastRequest?.url?.path(percentEncoded: true), "/api/sessions/0f%2F%2E%2E")
    server.reply = .init(body: #"{"signedOut":2}"#)
    try await SignedInDevices.signOutOthers(api: api)
    XCTAssertEqual(server.lastRequest?.httpMethod, "POST")
    XCTAssertEqual(server.lastRequest?.url?.path, "/api/sessions/sign-out-others")
    XCTAssertTrue(["iPhone", "iPad", "Mac"].contains(server.lastRequest?.value(forHTTPHeaderField: "X-WildBots-Device") ?? ""))
  }

  func testARefusedSignOutReachesTheScreen() async throws {
    let server = FakeServer()
    server.reply = .init(status: 401, body: #"{"error":"Confirm it's you to sign out another device.","code":"reauthentication_required"}"#)
    do {
      try await SignedInDevices.signOut("a", api: server.api())
      XCTFail("a refused sign-out reported success")
    } catch {
      XCTAssertTrue(TerminalLink.needsConfirmation(error))
    }
  }
}
