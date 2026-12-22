import XCTest

@testable import AgentInterface

final class ProviderAccountSignInTests: XCTestCase {
  private func overview(_ extra: String, method: String) throws -> ProviderAccountsOverview {
    let json = """
      {"accounts":[],"canManageHousehold":true\(extra),"methods":[{"harness":"codex","displayName":"Codex",
      "vendor":"openai","cliAvailable":true,"sources":["cli_login","stored_key"]\(method)}]}
      """
    return try JSONDecoder().decode(ProviderAccountsOverview.self, from: Data(json.utf8))
  }

  func testOffersOnlyTheAccountsThisPersonCanSignInFor() throws {
    let both = try overview(#","signInAccounts":{"mine":true,"shared":true}"#, method: #","accountSignIn":true"#)
    let own = try overview(#","signInAccounts":{"mine":true,"shared":false}"#, method: #","accountSignIn":true"#)
    XCTAssertEqual(ProviderAccountChoice.available(both.methods[0], try XCTUnwrap(both.signInAccounts)), [.own, .shared])
    XCTAssertEqual(ProviderAccountChoice.available(own.methods[0], try XCTUnwrap(own.signInAccounts)), [.own])
  }

  func testOffersNoAccountSignInForACliThatCannotDoOne() throws {
    let cannot = try overview(#","signInAccounts":{"mine":true,"shared":true}"#, method: #","accountSignIn":false"#)
    XCTAssertEqual(ProviderAccountChoice.available(cannot.methods[0], try XCTUnwrap(cannot.signInAccounts)), [])
  }

  func testAnInstallWithoutIsolationReadsAsBefore() throws {
    XCTAssertNil(try overview("", method: "").signInAccounts)
  }
}
