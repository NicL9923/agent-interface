import XCTest
@testable import AgentInterface

/// The model picker: older models, favorites, search, the warm cache and the speed choices.
@MainActor final class ModelPickerTests: NativeContractTestCase {
  // MARK: Older models fold

  private func model(_ id: String) -> ModelInfo { ModelInfo(id: id, name: id, available: true) }

  private func provider(_ id: String, harness: String? = nil, _ models: [String]) -> ModelProviderInfo {
    ModelProviderInfo(id: id, name: id, aliases: nil, harness: harness, authenticated: true, connection: nil, warning: nil,
      models: models.map(model))
  }

  func testModelIdsReadAsAFamilyAndAVersion() {
    let cases: [(String, String, [Int])] = [
      ("claude-opus-4-5", "claude-opus-#", [4, 5]),
      ("claude-opus-4-5-20251101", "claude-opus-#", [4, 5]),
      ("claude-3-5-sonnet-20241022", "claude-#-sonnet", [3, 5]),
      ("gpt-5.2-codex", "gpt-#-codex", [5, 2]),
      ("GPT-4o", "gpt-#o", [4]),
      ("llama-3.1-70b", "llama-#-70b", [3, 1]),
      ("gemini-2.5-pro-preview-06-05", "gemini-#-pro", [2, 5]),
      ("gemini-3-pro-latest", "gemini-#-pro", [3]),
      ("o4-mini", "o#-mini", [4]),
      ("openrouter/anthropic/claude-sonnet-4", "openrouter/anthropic/claude-sonnet-#", [4]),
    ]
    for (id, family, version) in cases {
      XCTAssertEqual(ModelLineage.parse(id), ModelLineage.Parsed(family: family, version: version), id)
    }
    XCTAssertNil(ModelLineage.parse("default"), "A name with no number has no lineage, so it never folds")
    XCTAssertTrue(ModelLineage.isEarlier([4], than: [4, 5]))
    XCTAssertFalse(ModelLineage.isEarlier([4, 0], than: [4]), "4 and 4.0 are the same version")
    XCTAssertFalse(ModelLineage.isEarlier([10], than: [9, 9]), "Versions compare as numbers, not text")
  }

  func testOnlyAModelWithANewerVersionOfItsOwnFamilyIsOlder() {
    let models = ["claude-opus-5-5", "claude-opus-4-5", "claude-opus-4-1", "claude-sonnet-4-5", "claude-haiku-4-5",
      "claude-3-7-sonnet", "claude-3-5-sonnet-20241022", "default", "gpt-5", "gpt-5-2025-08-07"].map(model)
    XCTAssertEqual(ModelLineage.older(in: models), ["claude-opus-4-5", "claude-opus-4-1", "claude-3-5-sonnet-20241022"])
    XCTAssertTrue(ModelLineage.older(in: []).isEmpty)
  }

  func testOlderModelsFoldBehindShowMoreButFavoritesTheSelectionAndSearchStayVisible() {
    let models = ["gpt-5.2", "gpt-5.1", "gpt-5", "gpt-4.1", "o3"].map(model)
    let older = ModelLineage.older(in: models)
    XCTAssertEqual(older, ["gpt-5.1", "gpt-5", "gpt-4.1"])

    let folded = ModelFold(models: models, older: older, pinned: [], searching: false, expanded: false)
    XCTAssertEqual(folded.shownIds, ["gpt-5.2", "o3"])
    XCTAssertEqual(folded.toggleable, 3)
    XCTAssertEqual(folded.toggleTitle, "Show more (3)")

    let open = ModelFold(models: models, older: older, pinned: [], searching: false, expanded: true)
    XCTAssertEqual(open.shownIds, ["gpt-5.2", "o3", "gpt-5.1", "gpt-5", "gpt-4.1"], "Older models follow, right above the toggle")
    XCTAssertEqual(open.toggleTitle, "Show less")

    let pinned = ModelFold(models: models, older: older, pinned: ["gpt-4.1"], searching: false, expanded: false)
    XCTAssertEqual(pinned.shownIds, ["gpt-5.2", "o3", "gpt-4.1"], "A favorite or the selected model never folds")
    XCTAssertEqual(pinned.toggleable, 2)

    let searching = ModelFold(models: Array(models.prefix(3)), older: older, pinned: [], searching: true, expanded: false)
    XCTAssertEqual(searching.shownIds, ["gpt-5.2", "gpt-5.1", "gpt-5"], "A search lists every match flat")
    XCTAssertEqual(searching.toggleable, 0, "No toggle while searching")

    let everyOlderPinned = ModelFold(models: models, older: older, pinned: older, searching: false, expanded: true)
    XCTAssertEqual(everyOlderPinned.toggleable, 0)
    XCTAssertFalse(everyOlderPinned.expanded, "Nothing to show or hide means no toggle and no expanded state")
  }

  func testTheCatalogFilterPinsFavoritesAndTheSelectionPerProvider() {
    let openai = provider("openai", harness: "codex", ["gpt-5.2", "gpt-5.1", "gpt-4.1"])
    let anthropic = provider("anthropic", harness: "claude-code", ["claude-opus-5-5", "claude-opus-4-5"])
    let favorites = [ModelChoice(provider: "openai", model: "gpt-4.1", harness: "codex")]
    let selection = ModelChoice(provider: "anthropic", model: "claude-opus-4-5", harness: "claude-code")

    let shown = ModelCatalogFilter(providers: [openai, anthropic], query: "", filter: "all", favorites: favorites,
      currentHarness: nil, selection: selection)
    XCTAssertEqual(shown.fold(openai, expanded: false).shownIds, ["gpt-5.2", "gpt-4.1"])
    XCTAssertEqual(shown.fold(openai, expanded: false).toggleable, 1)
    XCTAssertEqual(shown.fold(anthropic, expanded: false).shownIds, ["claude-opus-5-5", "claude-opus-4-5"])
    XCTAssertEqual(shown.fold(anthropic, expanded: false).toggleable, 0, "The only older model is selected, so nothing folds")

    let searched = ModelCatalogFilter(providers: [openai, anthropic], query: "gpt 5", filter: "all", favorites: [],
      currentHarness: nil, selection: selection)
    XCTAssertEqual(searched.fold(openai, expanded: false).shownIds, ["gpt-5.2", "gpt-5.1"])

    let otherHarness = ModelChoice(provider: "openai", model: "gpt-5.1", harness: "other")
    let unmatched = ModelCatalogFilter(providers: [openai], query: "", filter: "all", favorites: [], currentHarness: nil,
      selection: otherHarness)
    XCTAssertEqual(unmatched.fold(openai, expanded: false).shownIds, ["gpt-5.2"], "Another harness's selection pins nothing here")

    XCTAssertTrue(ModelPickerRules.olderStartsExpanded(models: anthropic.models, selectedModel: "claude-opus-4-5"))
    XCTAssertFalse(ModelPickerRules.olderStartsExpanded(models: anthropic.models, selectedModel: "claude-opus-5-5"))
    XCTAssertFalse(ModelPickerRules.olderStartsExpanded(models: anthropic.models, selectedModel: ""))

    let precomputed = Dictionary(uniqueKeysWithValues: [openai, anthropic].map { ($0.sectionKey, ModelLineage.older(in: $0.models)) })
    let shownCached = ModelCatalogFilter(providers: [openai, anthropic], query: "", filter: "all", favorites: favorites,
      currentHarness: nil, selection: selection, olderByProvider: precomputed)
    for p in [openai, anthropic] {
      for exp in [false, true] {
        XCTAssertEqual(shownCached.fold(p, expanded: exp).shownIds, shown.fold(p, expanded: exp).shownIds)
        XCTAssertEqual(shownCached.fold(p, expanded: exp).toggleable, shown.fold(p, expanded: exp).toggleable)
      }
    }
    let searchedCached = ModelCatalogFilter(providers: [openai, anthropic], query: "gpt 5", filter: "all", favorites: [],
      currentHarness: nil, selection: selection, olderByProvider: precomputed)
    XCTAssertEqual(searchedCached.fold(openai, expanded: false).shownIds, searched.fold(openai, expanded: false).shownIds)
    XCTAssertEqual(searchedCached.fold(openai, expanded: false).toggleable, 0)
    XCTAssertTrue(ModelPickerRules.olderStartsExpanded(older: precomputed[anthropic.sectionKey] ?? [], selectedModel: "claude-opus-4-5"))
    XCTAssertFalse(ModelPickerRules.olderStartsExpanded(older: precomputed[anthropic.sectionKey] ?? [], selectedModel: "claude-opus-5-5"))
  }

  func testTheCatalogFilterMatchesEveryWordAndKeepsFavoritesInTheFilter() {
    let openai = ModelProviderInfo(id: "openai", name: "OpenAI", aliases: nil, harness: "codex", authenticated: true, connection: nil, warning: nil,
      models: [ModelInfo(id: "gpt-5", name: "GPT-5", available: true), ModelInfo(id: "gpt-5-mini", name: "GPT-5 mini", available: true)])
    let anthropic = ModelProviderInfo(id: "anthropic", name: "Anthropic", aliases: nil, harness: "claude-code", authenticated: true, connection: nil,
      warning: nil, models: [ModelInfo(id: "claude-opus", name: "Claude Opus", available: true)])
    let favorites = [ModelChoice(provider: "openai", model: "gpt-5", harness: "codex"), ModelChoice(provider: "anthropic", model: "claude-opus", harness: "claude-code")]

    let all = ModelCatalogFilter(providers: [openai, anthropic], query: "", filter: "all", favorites: favorites, currentHarness: nil)
    XCTAssertEqual(all.visibleProviders.map(\.id), ["openai", "anthropic"])
    XCTAssertEqual(all.models(openai).map(\.id), ["gpt-5", "gpt-5-mini"])
    XCTAssertEqual(all.favoriteRows.map(\.model.id), ["gpt-5", "claude-opus"])

    let searched = ModelCatalogFilter(providers: [openai, anthropic], query: "  GPT mini ", filter: "all", favorites: favorites, currentHarness: nil)
    XCTAssertEqual(searched.visibleProviders.map(\.id), ["openai"], "A provider with no match is hidden while searching")
    XCTAssertEqual(searched.models(openai).map(\.id), ["gpt-5-mini"])
    XCTAssertTrue(searched.favoriteRows.isEmpty, "A favorite the search leaves out is not shown")

    let pill = ModelCatalogFilter(providers: [openai, anthropic], query: "", filter: anthropic.sectionKey, favorites: favorites, currentHarness: nil)
    XCTAssertEqual(pill.visibleProviders.map(\.id), ["anthropic"])
    XCTAssertEqual(pill.favoriteRows.map(\.model.id), ["claude-opus"])
  }

  // MARK: Warm cache

  func testTheLedgerKnowsFreshFromStale() {
    var ledger = WarmCacheLedger()
    let start = Date(timeIntervalSince1970: 1_000)
    XCTAssertFalse(ledger.isWarm("a", now: start), "Never fetched is cold")
    _ = ledger.touch("a", now: start)
    XCTAssertTrue(ledger.isWarm("a", now: start.addingTimeInterval(WarmCacheLedger.ttl - 1)))
    XCTAssertFalse(ledger.isWarm("a", now: start.addingTimeInterval(WarmCacheLedger.ttl)), "Five minutes on, a prefetch reads again")
    ledger.removeAll()
    XCTAssertFalse(ledger.isWarm("a", now: start))
  }

  func testTheLedgerEvictsTheOldestPastItsCap() {
    var ledger = WarmCacheLedger(capacity: 3)
    let start = Date(timeIntervalSince1970: 0)
    for (offset, key) in ["a", "b", "c"].enumerated() {
      XCTAssertEqual(ledger.touch(key, now: start.addingTimeInterval(Double(offset))), [])
    }
    // Refreshing "a" makes "b" the oldest.
    XCTAssertEqual(ledger.touch("a", now: start.addingTimeInterval(10)), [])
    XCTAssertEqual(ledger.touch("d", now: start.addingTimeInterval(11)), ["b"])
    XCTAssertEqual(Set(ledger.stamps.keys), ["a", "c", "d"])
  }

  func testTheStoresModelCatalogCacheStaysWithinItsCap() {
    let store = AppStore()
    let catalog = ModelCatalog(providers: [])
    for index in 0..<(WarmCacheLedger.capacity + 5) {
      store.setCachedModelCatalog(catalog, botId: "bot-\(index)", scopeAll: true)
    }
    XCTAssertEqual(store.modelCatalogCache.count, WarmCacheLedger.capacity)
    XCTAssertNil(store.cachedModelCatalog(botId: "bot-0", scopeAll: true), "The first stored goes first")
    XCTAssertNotNil(store.cachedModelCatalog(botId: "bot-\(WarmCacheLedger.capacity + 4)", scopeAll: true))
    for index in 0..<(WarmCacheLedger.capacity + 5) {
      store.setCachedInferenceSettings(InferenceSettings(reasoning: "high", speed: "fast"), botId: "bot-\(index)")
    }
    XCTAssertEqual(store.inferenceSettingsCache.count, WarmCacheLedger.capacity)
  }

  func testAWarmCatalogAndInferenceSkipThePrefetchAndAColdOneReads() async throws {
    let server = NativeMockServer(), value = try store(server); defer { clean(server, value) }
    XCTAssertNotNil(value.scope)
    value.setCachedModelCatalog(ModelCatalog(providers: []), botId: "bot", scopeAll: true)
    value.setCachedInferenceSettings(InferenceSettings(reasoning: "high", speed: "fast"), botId: "bot")
    await value.prefetchModelCatalog(botId: "bot", scopeAll: true)
    await value.prefetchInferenceSettings(botId: "bot")
    XCTAssertEqual(server.requestCount("/api/models"), 0, "A catalog fetched moments ago is used as it is")
    XCTAssertEqual(server.requestCount("/api/bots/bot/inference"), 0)

    await value.prefetchModelCatalog(botId: "other", scopeAll: true)
    XCTAssertEqual(server.requestCount("/api/models"), 1, "One never fetched is read")
    value.clearModelCache()
    await value.prefetchInferenceSettings(botId: "bot")
    XCTAssertEqual(server.requestCount("/api/bots/bot/inference"), 1, "Clearing the cache forgets that it was warm")
  }

  // MARK: Reasoning and speed

  func testAShortOptionListIsSegmentedAndALongOneStaysAMenu() {
    XCTAssertTrue(InferenceChoice.segmented(InferenceSettings.speeds.count))
    XCTAssertFalse(InferenceChoice.segmented(InferenceSettings.reasoningLevels.count))
    XCTAssertFalse(InferenceChoice.segmented(1))
  }

  func testSpeedsOfferAutoBeforeFastAndNeverTheFirstTurnOnlyMode() throws {
    // The server's `serviceTiers` is the contract: it answers 400 to any other word, and a
    // first-turn-only "cold" mode is deliberately not offered.
    XCTAssertEqual(InferenceSettings.speeds, ["normal", "auto", "fast", "ultrafast"])
    let auto = try JSONDecoder().decode(InferenceSettings.self, from: Data(#"{"reasoning":"high","speed":"auto"}"#.utf8))
    XCTAssertEqual(auto.speed, "auto")
    XCTAssertTrue(InferenceSettings.speeds.contains(auto.speed), "A saved Auto selects its segment instead of leaving none selected")
  }
}
