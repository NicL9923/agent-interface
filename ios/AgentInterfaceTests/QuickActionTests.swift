import UIKit
import XCTest
@testable import AgentInterface

/// Home Screen quick actions.
@MainActor final class QuickActionTests: DeviceTestCase {
  func testQuickActionsPreferMainThenPinnedAndMapToDeepLinks() throws {
    let signedOut = QuickActions.items(for: nil)
    XCTAssertEqual(signedOut.map(\.type), [QuickActions.todayType, QuickActions.searchType])

    let pinnedOnly = try sampleBootstrap(pinned: ["kitchen"], main: nil)
    let pinnedItems = QuickActions.items(for: pinnedOnly)
    XCTAssertEqual(pinnedItems.count, 3)
    XCTAssertEqual(pinnedItems[2].localizedTitle, "Talk to Kitchen")
    XCTAssertEqual(QuickActions.url(for: pinnedItems[0]), DeepLink.today)
    XCTAssertEqual(QuickActions.url(for: pinnedItems[1]), DeepLink.search)
    XCTAssertEqual(QuickActions.url(for: pinnedItems[2]), DeepLink.bot("kitchen", listen: true))

    let withMain = try sampleBootstrap(pinned: ["kitchen"], main: "ranch")
    let mainItems = QuickActions.items(for: withMain)
    XCTAssertEqual(mainItems[2].localizedTitle, "Talk to Ranch")
    XCTAssertEqual(QuickActions.url(for: mainItems[2]), DeepLink.bot("ranch", listen: true))

    let unknown = UIApplicationShortcutItem(type: "dev.agentinterface.ios.quick.unknown", localizedTitle: "Other")
    XCTAssertNil(QuickActions.url(for: unknown))
  }
}
