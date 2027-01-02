import XCTest
@testable import AgentInterface

@MainActor final class FallbackSettingsTests: XCTestCase {
  private let first = FallbackTarget(harness: "opencode", provider: "openrouter",
    model: "deepseek/deepseek-v4.1-flash", credentialId: "router")
  private let second = FallbackTarget(harness: "codex", provider: "openai", model: "other", credentialId: "work")

  func testSettingsPatchPreservesUnchangedListAndDistinguishesOffFromReset() throws {
    var saved = BotInput()
    saved.harness = "codex"
    saved.fallbacks = .ordered([first, second])
    var form = saved
    func patch() throws -> [String: Any] {
      let payload = try JSONEncoder().encode(form.patch(from: saved))
      return try XCTUnwrap(JSONSerialization.jsonObject(with: payload) as? [String: Any])
    }
    form.name = "New name"
    XCTAssertNil(try patch()["fallbacks"])
    form.fallbacks = .ordered([second, first])
    let items = try XCTUnwrap(try patch()["fallbacks"] as? [[String: String]])
    XCTAssertEqual(items.map { $0["credentialId"] }, ["work", "router"])
    XCTAssertEqual(items.last?["model"], "deepseek/deepseek-v4.1-flash")
    form.fallbacks = .ordered([])
    XCTAssertEqual((try patch()["fallbacks"] as? [Any])?.count, 0)
    form.fallbacks = .serverDefault
    XCTAssertTrue(try patch()["fallbacks"] is NSNull)
  }

  func testDefaultIsUnknownWhenMissingAndOffWhenNull() throws {
    func detail(_ extra: String) throws -> Bot {
      let json = """
        {"id":"test","name":"Test","model":"m","activity":"idle","shared":true\(extra)}
        """
      return try JSONDecoder().decode(Bot.self, from: Data(json.utf8))
    }
    XCTAssertNil(try detail("").fallbackDefault)
    XCTAssertNil(try detail(#","fallbackDefault":null"#).fallbacks, "Hidden account details stay hidden")
    XCTAssertEqual(try detail(#","fallbacks":null"#).fallbacks, .serverDefault)
    XCTAssertEqual(try detail(#","fallbacks":[]"#).fallbacks, .ordered([]))
    let off = try XCTUnwrap(detail(#","fallbackDefault":null"#).fallbackDefault)
    XCTAssertNil(off.choice)
    let configured = try detail(#","fallbackCount":3,"fallbackDefault":{"harness":"opencode","provider":"openrouter","model":"a/b"}"#)
    XCTAssertEqual(configured.fallbackCount, 3)
    XCTAssertEqual(configured.fallbackDefault?.choice, ModelChoice(provider: "openrouter", model: "a/b", harness: "opencode"))
  }

  func testDuplicatePrimaryIgnoresProviderAliasAndBillingAccount() {
    var form = BotInput()
    form.fallbacks = .ordered([first, second])
    form.harness = "codex"
    form.provider = "codex"
    form.model = second.model
    form.credentialId = "personal"
    XCTAssertTrue(form.repeatsPrimary)
    let saved = form
    form.name = "Changed in settings"
    XCTAssertFalse(form.introducesDuplicate(comparedTo: saved))
    form.fallbacks = .ordered([second, first])
    XCTAssertTrue(form.introducesDuplicate(comparedTo: saved))
    form.harness = "pi"
    XCTAssertFalse(form.repeatsPrimary)
  }

  func testAccountChoicesRequireConnectionAndMatchingAudienceAndHarness() {
    func account(_ id: String, source: String = "stored_key", mine: Bool = false,
      state: String = "connected", harness: String = "opencode", signInFor: String? = nil) -> ProviderAccount {
      ProviderAccount(id: id, label: id, vendor: "openrouter", harnesses: [harness], source: source,
        scope: mine ? "personal" : "household", mine: mine, state: state, usedBy: 0, canManage: true, signInFor: signInFor)
    }
    let summary = ProviderAccountsOverview(accounts: [
      account("key"), account("myKey", mine: true), account("notReady", state: "signed_out"),
      account("other", harness: "pi"), account("cli", source: "cli_login", harness: "codex", signInFor: "shared"),
      account("mine", source: "cli_login", mine: true, harness: "codex", signInFor: "mine"),
    ], methods: [
      ProviderMethodInfo(harness: "opencode", displayName: "OpenCode", vendor: "openrouter", cliAvailable: true, sources: ["stored_key"]),
      ProviderMethodInfo(harness: "pi", displayName: "Pi", vendor: "openrouter", cliAvailable: false, sources: ["stored_key"]),
      ProviderMethodInfo(harness: "codex", displayName: "Codex", vendor: "openai", cliAvailable: true, sources: ["cli_login"]),
    ], canManageHousehold: true)
    XCTAssertEqual(FallbackAccount.choices(summary, shared: true).map(\.account.id), ["key", "cli"])
    XCTAssertEqual(FallbackAccount.choices(summary, shared: false).map(\.account.id), ["key", "myKey", "mine"])
  }

  func testPiOnlyOffersConnectedProvidersForTheChosenKey() {
    var account = ProviderAccount(id: "router", label: "Router", vendor: "openrouter", harnesses: ["pi"], source: "stored_key",
      scope: "household", mine: false, state: "connected", usedBy: 0, canManage: true)
    var provider = ModelProviderInfo(id: "openai", name: "OpenAI", harness: "pi", authenticated: true,
      connection: ModelProviderConnection(state: "connected", accountId: "router"), models: [])
    let choice = FallbackAccount(account: account, harness: "pi")
    XCTAssertFalse(choice.permits(provider))
    account.vendor = "custom"
    XCTAssertTrue(FallbackAccount(account: account, harness: "pi").permits(provider))
    provider.id = "openrouter"
    XCTAssertTrue(choice.permits(provider))
    provider.connection?.state = "signed_out"
    XCTAssertFalse(choice.permits(provider))
    provider.connection?.state = "connected"
    provider.connection?.accountId = "different"
    XCTAssertFalse(choice.permits(provider))
  }

  func testOpenCodeOffersOnlyTheConnectedOpenRouterProvider() {
    var account = ProviderAccount(id: "key", label: "Router", vendor: "openrouter", harnesses: ["opencode"], source: "stored_key",
      scope: "household", mine: false, state: "connected", usedBy: 0, canManage: true)
    var provider = ModelProviderInfo(id: "openai", name: "OpenAI", harness: "opencode", authenticated: true,
      connection: ModelProviderConnection(state: "connected", accountId: "key"), models: [])
    let choice = FallbackAccount(account: account, harness: "opencode")
    XCTAssertFalse(choice.permits(provider))
    provider.id = "openrouter"
    XCTAssertTrue(choice.permits(provider))
    account.vendor = "custom"
    XCTAssertFalse(FallbackAccount(account: account, harness: "opencode").permits(provider))
  }

  func testHouseholdRoutingOnlySendsEditsAndPreservesAnExplicitReset() throws {
    let payload = """
      {"images":"prefer_native","fallbacks":[],"serverDefault":null,
       "openaiConfigured":true,"xaiConfigured":false}
      """
    let saved = try JSONDecoder().decode(HouseholdRouting.self, from: Data(payload.utf8))
    func encoded(_ fallbacks: FallbackSelection, _ images: ImageRouting) throws -> [String: Any] {
      let patch = RoutingPatch(saved: saved, fallbacks: fallbacks, images: images)
      return try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(patch)) as? [String: Any])
    }
    XCTAssertTrue(try encoded(.ordered([]), .preferNative).isEmpty)
    XCTAssertEqual(try encoded(.ordered([]), .nativeOnly) as? [String: String], ["images": "native_only"])
    let reset = try encoded(.serverDefault, .preferNative)
    XCTAssertTrue(reset["fallbacks"] is NSNull)
    XCTAssertNil(reset["images"])
    let updated = try encoded(.ordered([first, second]), .openai)
    XCTAssertEqual(updated["images"] as? String, "openai")
    XCTAssertEqual((updated["fallbacks"] as? [[String: String]])?.map { $0["credentialId"] }, ["router", "work"])
  }

  func testProviderCapabilitiesKeepImageInputSeparateFromNativeGeneration() throws {
    let payload = """
      {"mcp":true,"imageInput":true,"reasoning":false,"speed":false,
       "nativeVideo":"image_to_video, reference_to_video","steering":true,"resume":false}
      """
    let capabilities = try JSONDecoder().decode(ProviderCapabilities.self, from: Data(payload.utf8))
    XCTAssertTrue(capabilities.imageInput)
    XCTAssertNil(capabilities.nativeImages)
    XCTAssertEqual(capabilities.nativeVideo, "image_to_video, reference_to_video")
    XCTAssertEqual(capabilities.steering, true)
    XCTAssertEqual(capabilities.resume, false)
  }

  func testModelPreviewPinsTheRequestedAccountAndAudience() {
    let path = AppStore().modelCatalogPath(botId: nil, scopeAll: false, harness: "opencode", credentialId: "key&1", shared: true)
    XCTAssertEqual(path, "/models?harness=opencode&credentialId=key%261&shared=1")
  }
}
