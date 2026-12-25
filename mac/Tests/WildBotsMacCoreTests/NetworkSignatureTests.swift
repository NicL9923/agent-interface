import XCTest

@testable import WildBotsMacCore

final class NetworkSignatureTests: XCTestCase {
  let wifi = NetworkSignature(
    satisfied: true, interfaceName: "en0", interfaceType: "wifi", supportsIPv4: true, supportsIPv6: true,
    gateways: ["192.168.1.1"])
  let ethernet = NetworkSignature(
    satisfied: true, interfaceName: "en1", interfaceType: "wiredEthernet", supportsIPv4: true, supportsIPv6: false,
    gateways: ["10.0.0.1"])
  let offline = NetworkSignature(satisfied: false)

  func testUnsatisfiedThenSatisfiedNudges() {
    var detector = NetworkChangeDetector()
    XCTAssertFalse(detector.observe(offline))
    XCTAssertTrue(detector.observe(wifi))
  }

  func testSatisfiedFirstDoesNotNudgeAndSameSignatureTwiceDoesNotNudge() {
    var detector = NetworkChangeDetector()
    XCTAssertFalse(detector.observe(wifi))
    XCTAssertFalse(detector.observe(wifi))
  }

  func testSwitchingBetweenWifiAndEthernetNudges() {
    var detector = NetworkChangeDetector()
    XCTAssertFalse(detector.observe(wifi))
    XCTAssertTrue(detector.observe(ethernet))
    XCTAssertFalse(detector.observe(ethernet))
    XCTAssertTrue(detector.observe(wifi))
  }

  func testDroppingOfflineAndReturningToSameSignatureNudges() {
    var detector = NetworkChangeDetector()
    XCTAssertFalse(detector.observe(wifi))
    XCTAssertFalse(detector.observe(offline))
    XCTAssertFalse(detector.observe(offline))
    XCTAssertTrue(detector.observe(wifi))
  }

  func testGatewayOrProtocolChangeNudges() {
    var detector = NetworkChangeDetector()
    XCTAssertFalse(detector.observe(wifi))
    var newGateway = wifi
    newGateway.gateways = ["192.168.2.1"]
    XCTAssertTrue(detector.observe(newGateway))
    var ipv4Only = newGateway
    ipv4Only.supportsIPv6 = false
    XCTAssertTrue(detector.observe(ipv4Only))
  }
}
