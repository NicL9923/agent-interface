import Foundation
import XCTest

@testable import WildBotsMacCore

private struct LinkContract: Decodable {
  struct CloseCodes: Decodable {
    let unsupportedProtocol: Int
    let unauthorized: Int
    let notMember: Int
    let unavailable: Int
    let replaced: Int
  }

  struct StateLimitValues: Decodable {
    let maxFolders: Int
    let maxFolderNameLength: Int
    let maxFolderPathLength: Int
    let maxGrants: Int
    let maxAssistantIdLength: Int
  }

  struct ActionLimitValues: Decodable {
    let maxCommandLength: Int
    let minTimeoutSeconds: Int
    let maxTimeoutSeconds: Int
    let defaultTimeoutSeconds: Int
    let minReadLength: Int
    let maxReadLength: Int
    let defaultReadLength: Int
    let maxWriteBytes: Int
    let minListLimit: Int
    let maxListLimit: Int
    let defaultListLimit: Int
    let maxPathLength: Int
  }

  struct VersionComparison: Decodable {
    let latest: String
    let installed: String
    let newer: Bool
  }

  let `protocol`: Int
  let maxFrameBytes: Int
  let maxInFlight: Int
  let heartbeatMs: Int
  let staleMs: Int
  let closeCodes: CloseCodes
  let abilities: [String]
  let actionAbility: [String: String]
  let stateLimits: StateLimitValues
  let actionLimits: ActionLimitValues
  let versionComparisons: [VersionComparison]
}

final class LinkContractTests: XCTestCase {
  private func fixtureData() throws -> Data {
    let url = URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent()
      .appendingPathComponent("Fixtures/link-contract.json")
    return try Data(contentsOf: url)
  }

  func testConstantsAndTablesMatchServerContract() throws {
    let data = try fixtureData()
    let contract = try JSONDecoder().decode(LinkContract.self, from: data)

    XCTAssertEqual(linkProtocolVersion, contract.protocol)
    XCTAssertEqual(maxFrameBytes, contract.maxFrameBytes)
    XCTAssertEqual(Dispatcher.maxConcurrent, contract.maxInFlight)

    let timing = LinkClient.Timing()
    XCTAssertEqual(Int(timing.heartbeatInterval * 1000), contract.heartbeatMs)
    XCTAssertEqual(Int(timing.heartbeatTimeout * 1000), contract.staleMs)

    XCTAssertEqual(LinkCloseCode.unsupportedProtocol, contract.closeCodes.unsupportedProtocol)
    XCTAssertEqual(LinkCloseCode.unauthorized, contract.closeCodes.unauthorized)
    XCTAssertEqual(LinkCloseCode.notMember, contract.closeCodes.notMember)
    XCTAssertEqual(LinkCloseCode.unavailable, contract.closeCodes.unavailable)
    XCTAssertEqual(LinkCloseCode.replaced, contract.closeCodes.replaced)

    XCTAssertEqual(Ability.allCases.map(\.rawValue), contract.abilities)
    for (action, expectedAbility) in contract.actionAbility {
      XCTAssertEqual(ActionRequest.ability(for: action)?.rawValue, expectedAbility, "action \(action)")
    }

    XCTAssertEqual(StateLimits.maxFolders, contract.stateLimits.maxFolders)
    XCTAssertEqual(StateLimits.maxFolderNameLength, contract.stateLimits.maxFolderNameLength)
    XCTAssertEqual(StateLimits.maxFolderPathLength, contract.stateLimits.maxFolderPathLength)
    XCTAssertEqual(StateLimits.maxGrants, contract.stateLimits.maxGrants)
    XCTAssertEqual(StateLimits.maxAssistantIdLength, contract.stateLimits.maxAssistantIdLength)

    XCTAssertEqual(ActionLimits.commandLength.upperBound, contract.actionLimits.maxCommandLength)
    XCTAssertEqual(ActionLimits.timeoutSeconds.lowerBound, contract.actionLimits.minTimeoutSeconds)
    XCTAssertEqual(ActionLimits.timeoutSeconds.upperBound, contract.actionLimits.maxTimeoutSeconds)
    XCTAssertEqual(ActionLimits.defaultTimeoutSeconds, contract.actionLimits.defaultTimeoutSeconds)
    XCTAssertEqual(ActionLimits.readLength.lowerBound, contract.actionLimits.minReadLength)
    XCTAssertEqual(ActionLimits.readLength.upperBound, contract.actionLimits.maxReadLength)
    XCTAssertEqual(ActionLimits.defaultReadLength, contract.actionLimits.defaultReadLength)
    XCTAssertEqual(ActionLimits.writeBytes, contract.actionLimits.maxWriteBytes)
    XCTAssertEqual(ActionLimits.listLimit.lowerBound, contract.actionLimits.minListLimit)
    XCTAssertEqual(ActionLimits.listLimit.upperBound, contract.actionLimits.maxListLimit)
    XCTAssertEqual(ActionLimits.defaultListLimit, contract.actionLimits.defaultListLimit)
    XCTAssertEqual(ActionLimits.pathLength.upperBound, contract.actionLimits.maxPathLength)
  }

  func testServerSampleFramesDecodeCleanly() throws {
    let data = try fixtureData()
    let raw = try JSONValue.parse(String(decoding: data, as: UTF8.self))
    let frames = try XCTUnwrap(raw["serverFrames"]?.objectValue)

    func decode(_ key: String) throws -> InboundMessage {
      let frame = try XCTUnwrap(frames[key], "missing sample frame \(key)")
      return LinkCodec.decode(frame.serialized)
    }

    if case .welcome(let proto, let latest, let assistants) = try decode("welcome") {
      XCTAssertEqual(proto, linkProtocolVersion)
      XCTAssertEqual(latest, "1.2")
      XCTAssertEqual(assistants?.map(\.id), ["patch"])
    } else {
      XCTFail("expected welcome")
    }

    if case .assistants(let list) = try decode("assistants") {
      XCTAssertEqual(list.map(\.id), ["patch", "kit"])
    } else {
      XCTFail("expected assistants")
    }

    if case .accessRequested(let req) = try decode("access_requested") {
      XCTAssertEqual(req.assistantId, "patch")
      XCTAssertEqual(req.ability, .run)
    } else {
      XCTFail("expected accessRequested")
    }

    if case .invoke(let inv) = try decode("invoke") {
      XCTAssertEqual(inv.id, "inv-contract-1")
      XCTAssertEqual(inv.action, "run")
      XCTAssertEqual(inv.timeoutMs, 30_000)
    } else {
      XCTFail("expected invoke")
    }

    XCTAssertEqual(try decode("cancel"), .cancel(id: "inv-contract-1"))
    XCTAssertEqual(try decode("ack"), .ack(id: "inv-contract-1"))
    XCTAssertEqual(try decode("revoked"), .revoked)
  }

  func testVersionComparisonsMatchServer() throws {
    let data = try fixtureData()
    let contract = try JSONDecoder().decode(LinkContract.self, from: data)
    XCTAssertFalse(contract.versionComparisons.isEmpty)
    for row in contract.versionComparisons {
      XCTAssertEqual(
        AppVersion.isNewer(row.latest, than: row.installed), row.newer,
        "isNewer(\(row.latest), than: \(row.installed))")
    }
  }
}
