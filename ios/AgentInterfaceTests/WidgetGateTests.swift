import XCTest
@testable import AgentInterface

/// Widget timelines reload, and the widget refresh runs in the background, only while something can
/// show what they bring. The App Group snapshot itself is always kept: Siri, Shortcuts, Controls and
/// the Watch's refresh read it whether or not a widget is placed.
@MainActor final class WidgetGateTests: NativeContractTestCase {
  private var reloads = 0
  private var snapshotURL: URL!
  private var restore: () -> Void = {}

  override func setUp() async throws {
    reloads = 0
    snapshotURL = FileManager.default.temporaryDirectory.appendingPathComponent("widget-gate-\(UUID().uuidString)/snapshot.json")
    let present = InstalledWidgets.present, reload = InstalledWidgets.reload
    let watch = BackgroundRefresh.watchMayListen, alarms = BackgroundRefresh.alarmsOn
    restore = {
      InstalledWidgets.present = present; InstalledWidgets.reload = reload
      BackgroundRefresh.watchMayListen = watch; BackgroundRefresh.alarmsOn = alarms
    }
    InstalledWidgets.reload = { [weak self] in self?.reloads += 1 }
  }
  override func tearDown() async throws {
    restore()
    try? FileManager.default.removeItem(at: snapshotURL.deletingLastPathComponent())
  }

  private func publishingStore(_ server: NativeMockServer) throws -> AppStore {
    let value = try store(server)
    value.widgetSnapshotURL = snapshotURL
    reloads = 0
    return value
  }

  func testWithoutAWidgetTheSnapshotIsStillWrittenButNoTimelineReloads() throws {
    let server = NativeMockServer(), value = try publishingStore(server); defer { clean(server, value) }
    InstalledWidgets.present = false
    value.publishWidgetSnapshot()
    XCTAssertEqual(WidgetSnapshotStore.read(from: snapshotURL)?.assistants.map(\.id), ["bot"], "Siri and Shortcuts read the snapshot")
    XCTAssertEqual(reloads, 0)
  }

  func testWithAWidgetPlacedAChangedSnapshotReloadsTimelines() throws {
    let server = NativeMockServer(), value = try publishingStore(server); defer { clean(server, value) }
    InstalledWidgets.present = true
    value.publishWidgetSnapshot()
    XCTAssertEqual(reloads, 1)
    // An unchanged roster rewrites nothing, so nothing reloads.
    value.publishWidgetSnapshot()
    XCTAssertEqual(reloads, 1)
  }

  func testSigningOutClearsTheSnapshotAndReloadsEvenWithNoWidgetKnown() throws {
    let server = NativeMockServer(), value = try publishingStore(server); defer { clean(server, value) }
    InstalledWidgets.present = false
    value.publishWidgetSnapshot()
    XCTAssertNotNil(WidgetSnapshotStore.read(from: snapshotURL))
    value.bootstrap = nil
    value.publishWidgetSnapshot()
    XCTAssertNil(WidgetSnapshotStore.read(from: snapshotURL))
    XCTAssertEqual(reloads, 1, "A widget the lookup missed must not keep the last account's names")
  }

  func testUnknownWidgetsCountAsPlaced() async {
    let lookup = InstalledWidgets.lookup
    defer { InstalledWidgets.lookup = lookup }
    // Unit tests never ask WidgetKit, so nothing changes the safe default.
    InstalledWidgets.lookup = nil
    await InstalledWidgets.refresh()
    XCTAssertTrue(InstalledWidgets.present)
    InstalledWidgets.lookup = { false }
    await InstalledWidgets.refresh()
    XCTAssertFalse(InstalledWidgets.present)
  }

  func testTheBackgroundRefreshRunsWhileAWidgetAWatchOrCriticalAlarmsCanUseIt() {
    let cases: [(widgets: Bool, watch: Bool, alarms: Bool, wanted: Bool)] = [
      (false, false, false, false),
      (true, false, false, true),
      (false, true, false, true),
      (false, false, true, true),
    ]
    for item in cases {
      InstalledWidgets.present = item.widgets
      BackgroundRefresh.watchMayListen = { item.watch }
      BackgroundRefresh.alarmsOn = { item.alarms }
      XCTAssertEqual(BackgroundRefresh.wanted, item.wanted, "widgets \(item.widgets), watch \(item.watch), alarms \(item.alarms)")
    }
  }
}
