import XCTest
@testable import AgentInterface

/// Schedule preview labels.
@MainActor final class SchedulePreviewTests: XCTestCase {
  func testScheduleLabelsReuseOneFormatterPerLocaleAndZone() {
    let cache = ScheduleFormatterCache()
    let en = Locale(identifier: "en_US"), chicago = TimeZone(identifier: "America/Chicago")!
    let first = cache.formatter(locale: en, zone: chicago)
    XCTAssertTrue(first === cache.formatter(locale: en, zone: chicago), "The same locale and zone reuse one formatter")
    XCTAssertFalse(first === cache.formatter(locale: en, zone: .gmt))
    XCTAssertFalse(first === cache.formatter(locale: Locale(identifier: "de_DE"), zone: chicago))
    for index in 0..<(ScheduleFormatterCache.capacity * 2) {
      _ = cache.formatter(locale: Locale(identifier: "en_US"), zone: TimeZone(secondsFromGMT: index * 60)!)
    }
    XCTAssertLessThanOrEqual(cache.count, ScheduleFormatterCache.capacity, "The cache never grows past its cap")
  }
}
