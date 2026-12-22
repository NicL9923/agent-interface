import XCTest
@testable import AgentInterface

/// After a restart and before the first unlock, settings and the Keychain read as empty. A launch then
/// must neither ask for the server address nor lose the sign-in.
@MainActor final class LaunchBeforeUnlockTests: XCTestCase {
  private var suite: String!
  private var defaults: UserDefaults!

  override func setUp() async throws {
    suite = "locked-launch-" + UUID().uuidString
    defaults = UserDefaults(suiteName: suite)
  }
  override func tearDown() async throws { defaults.removePersistentDomain(forName: suite) }
  /// What the device will answer, which the access closures read as it changes.
  @MainActor private final class Device { var available = false, locked = true, unreadable = true }

  private func store(_ server: FakeServer, clients: @escaping () -> Void = {}) -> AppStore {
    let store = AppStore(
      host: "", makeClient: { _ in clients(); let api = server.api(); api.token = nil; return api },
      hydrateBootSnapshot: false)
    store.serverAddress = ServerAddressStore(defaults: defaults, copy: nil)
    return store
  }
  private func server() -> FakeServer {
    let server = FakeServer()
    server.reply.body = #"{"googleClientId":null,"localDevAuth":true,"nativeAuthVersion":1}"#
    return server
  }

  func testAnAddressThatReadsAsEmptyWhileLockedWaitsForTheUnlock() async {
    let server = server(), device = Device()
    var made = 0
    let store = store(server) { made += 1 }
    store.signInAccess = SavedSignInAccess(protectedDataAvailable: { device.available }, tokenLocked: { _ in false })
    await store.restore()
    XCTAssertTrue(store.awaitingUnlock, "Not the connect screen")
    XCTAssertNil(store.api)
    XCTAssertEqual(made, 0)

    device.available = true
    defaults.set(server.origin.absoluteString, forKey: DeviceDefaults.host)
    await store.resume()
    XCTAssertFalse(store.awaitingUnlock)
    XCTAssertEqual(store.host, server.origin.absoluteString)
    XCTAssertEqual(made, 1, "Opening the app after the unlock reopens the saved server")
  }

  func testASignInTheKeychainWillNotGiveOutYetIsNotReadAsSignedOut() async {
    let server = server(), device = Device()
    var made = 0
    defaults.set(server.origin.absoluteString, forKey: DeviceDefaults.host)
    let store = store(server) { made += 1 }
    store.host = server.origin.absoluteString
    store.signInAccess = SavedSignInAccess(protectedDataAvailable: { false }, tokenLocked: { _ in device.locked })
    await store.restore()
    XCTAssertTrue(store.awaitingUnlock)
    XCTAssertEqual(made, 0, "A client built now would hold no token for good")
    XCTAssertEqual(server.requests, [])

    device.locked = false
    await store.restore()
    XCTAssertFalse(store.awaitingUnlock)
    XCTAssertEqual(made, 1)
  }

  func testAnUnlockedDeviceThatNeverConnectedAsksForTheServer() async {
    let store = store(server())
    store.signInAccess = SavedSignInAccess(protectedDataAvailable: { true }, tokenLocked: { _ in false })
    await store.restore()
    XCTAssertFalse(store.awaitingUnlock)
    XCTAssertNil(store.api)
  }

  func testTheAddressSurvivesSettingsThatReadAsEmpty() throws {
    let file = FileManager.default.temporaryDirectory.appendingPathComponent("address-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: file) }
    let address = ServerAddressStore(defaults: defaults, copy: file)
    address.save("https://home.example.test")
    defaults.removeObject(forKey: DeviceDefaults.host)
    XCTAssertEqual(address.read(), "https://home.example.test")
    address.clear()
    XCTAssertEqual(address.read(), "", "Cleared means cleared in both places")
  }

  func testNoDeviceIDIsSavedWhileASavedOneMightBeUnreadable() {
    let locked = SavedSignInAccess(protectedDataAvailable: { false }, tokenLocked: { _ in false })
    let unlocked = SavedSignInAccess(protectedDataAvailable: { true }, tokenLocked: { _ in false })
    _ = installId("push.deviceId", defaults: defaults, access: locked)
    XCTAssertNil(defaults.string(forKey: "push.deviceId"))
    let saved = installId("push.deviceId", defaults: defaults, access: unlocked)
    XCTAssertEqual(defaults.string(forKey: "push.deviceId"), saved)
    XCTAssertEqual(installId("push.deviceId", defaults: defaults, access: locked), saved)
  }

  func testALiveActivityIsNotEndedWhileTheSignInCannotBeRead() {
    let device = Device()
    let controller = LiveActivityController()
    controller.savedScope = { nil }
    controller.backgroundClient = { nil }
    controller.serverHost = { "" }
    controller.signInAccess = SavedSignInAccess(protectedDataAvailable: { !device.unreadable }, tokenLocked: { _ in false })
    XCTAssertFalse(controller.ends(scope: "one", among: []), "Nobody can be judged signed out yet")
    XCTAssertTrue(controller.ends(scope: "one", among: [(id: "old", scope: "one")]), "A second one still goes")
    device.unreadable = false
    XCTAssertTrue(controller.ends(scope: "one", among: []), "Signed out for real")
  }

  func testTheWatchIsNotSignedOutWhileTheSignInCannotBeRead() {
    let device = Device()
    let transport = SystemWatchTransport(defaults: defaults, savedScope: { nil }, signInUnreadable: { device.unreadable })
    XCTAssertNil(transport.authoritativeContextToFlush())
    device.unreadable = false
    XCTAssertEqual(transport.authoritativeContextToFlush(), .signedOut, "Signed out for real")
    device.unreadable = true
    transport.updateApplicationContext([WatchPayload.signedOutKey: true])
    let asked = SystemWatchTransport(defaults: defaults, savedScope: { nil }, signInUnreadable: { true })
    XCTAssertEqual(asked.authoritativeContextToFlush(), .signedOut, "A sign-out asked for still goes")
  }
}
