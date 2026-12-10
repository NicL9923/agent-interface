import XCTest

@testable import AgentInterface

/// What a test's uplink sent, kept on the main actor where the uplink delivers.
@MainActor private final class SentEvents { var events: [String] = [] }

/// The pure rules behind the secondary surfaces: the Talk meter's audio level, the model picker's
/// warm cache, assistant settings keeping edits through a reload, schedule preview formatting, and
/// the quick switcher's keyboard highlight.
@MainActor final class SecondarySurfacesUXTests: NativeContractTestCase {

  // MARK: Talk audio level

  private func pcm(_ samples: [Int16]) -> Data {
    samples.withUnsafeBufferPointer { Data(buffer: $0) }
  }
  /// A 440 Hz tone at `amplitude` of full scale, 24 kHz mono 16-bit.
  private func tone(amplitude: Double, frames: Int = 2_400) -> [Int16] {
    (0..<frames).map { Int16((amplitude * 32_767 * sin(2 * .pi * 440 * Double($0) / 24_000)).rounded()) }
  }

  func testSilenceReadsAsAnEmptyMeterAndSpeechFillsItWithinBounds() {
    XCTAssertEqual(TalkLevel.level(pcm: pcm(Array(repeating: 0, count: 2_400))), 0)
    XCTAssertEqual(TalkLevel.level(pcm: Data()), 0, "No audio is silence, not a crash")
    XCTAssertEqual(TalkLevel.level(pcm: Data([7])), 0, "A lone byte is no sample")
    // Faint hiss under the floor stays empty, so a quiet room does not twitch the bars.
    XCTAssertEqual(TalkLevel.level(pcm: pcm(tone(amplitude: 0.001))), 0)

    let speech = TalkLevel.level(pcm: pcm(tone(amplitude: 0.05)))
    XCTAssertGreaterThan(speech, 0)
    XCTAssertLessThan(speech, 1)
    XCTAssertGreaterThan(TalkLevel.level(pcm: pcm(tone(amplitude: 0.2))), speech, "Louder speech reads higher")
    XCTAssertEqual(TalkLevel.level(pcm: pcm(Array(repeating: .min, count: 480))), 1, "Full scale is capped at 1")
  }

  func testRootMeanSquareMatchesASineWave() {
    // A sine's RMS is its amplitude over the square root of two.
    XCTAssertEqual(TalkLevel.rms(pcm: pcm(tone(amplitude: 0.5, frames: 24_000))), 0.5 / 2.0.squareRoot(), accuracy: 0.001)
    let samples = tone(amplitude: 0.5, frames: 24_000)
    let viaPointer = samples.withUnsafeBufferPointer { TalkLevel.rms($0) }
    XCTAssertEqual(viaPointer, TalkLevel.rms(pcm: pcm(samples)), accuracy: 1e-9, "The audio thread's path agrees with the playback path")
  }

  func testSmoothingRisesFastFallsSlowlyAndStaysInRange() {
    let up = TalkLevel.smoothed(0, toward: 1)
    let down = TalkLevel.smoothed(1, toward: 0)
    XCTAssertEqual(up, TalkLevel.attack, accuracy: 1e-9)
    XCTAssertEqual(down, 1 - TalkLevel.release, accuracy: 1e-9)
    XCTAssertGreaterThan(up, 1 - down, "The meter jumps up with a word and eases down after it")
    for reading in [-3.0, 0.4, 7.0, .infinity] {
      let value = TalkLevel.smoothed(0.5, toward: reading)
      XCTAssertTrue((0...1).contains(value), "\(reading) gave \(value)")
    }
  }

  func testThePlaybackEnvelopeFollowsWhatPlaysNotWhatArrived() {
    var envelope = TalkPlaybackEnvelope()
    let loud = pcm(tone(amplitude: 0.3, frames: 2_400)), quiet = pcm(Array(repeating: 0, count: 2_400))
    envelope.schedule(pcm: loud, at: 1_000)
    // Queued behind the loud chunk, so it plays from frame 3,400.
    envelope.schedule(pcm: quiet, at: 1_100)
    XCTAssertEqual(envelope.level(at: 999), 0, "Nothing plays before the first chunk")
    XCTAssertGreaterThan(envelope.level(at: 2_000), 0)
    XCTAssertEqual(envelope.level(at: 4_000), 0, "The silent chunk reads silent when it plays")
    XCTAssertEqual(envelope.level(at: 10_000), 0, "The voice ran dry")
    // A chunk after a gap starts at the clock, not where the last one ended.
    envelope.schedule(pcm: loud, at: 20_000)
    XCTAssertGreaterThan(envelope.level(at: 20_100), 0)
    envelope.reset()
    XCTAssertEqual(envelope.level(at: 20_100), 0, "An interruption stops the meter with the voice")
  }

  func testTheMeterBarsStayWithinTheirFrameInEveryMode() {
    for mode in [TalkMeter.Mode.level, .breathing, .resting] {
      for energy in [-1.0, 0, 0.5, 1, 4] {
        for index in 0..<5 {
          for time in stride(from: 0.0, to: 2, by: 0.13) {
            let height = TalkMeter.height(index, mode: mode, energy: energy, time: time)
            XCTAssertTrue((TalkMeter.rest...1).contains(height), "\(mode) \(energy) \(index) \(time): \(height)")
          }
        }
      }
    }
    XCTAssertEqual(TalkMeter.height(2, mode: .level, energy: 0, time: 1), TalkMeter.rest, "Silence rests, it does not wave")
    XCTAssertGreaterThan(TalkMeter.height(2, mode: .level, energy: 1, time: 1), TalkMeter.height(2, mode: .level, energy: 0.2, time: 1))
  }

  func testMicrophoneChunksAreSentInOrderAsAppendEvents() async throws {
    let box = SentEvents()
    let uplink = TalkUplink { box.events.append($0) }
    let chunks = (0..<20).map { Data([UInt8($0), 0]) }
    for chunk in chunks { uplink.push(chunk) }
    try await until { box.events.count == chunks.count }
    XCTAssertEqual(box.events, chunks.map(TalkUplink.event))
    XCTAssertEqual(TalkUplink.event(Data([1, 0, 2, 0])), #"{"type":"input_audio_buffer.append","audio":"AQACAA=="}"#)
    uplink.close()
    uplink.push(Data([9, 9]))
    // Absence: a chunk after close must never be sent.
    try await Task.sleep(for: .milliseconds(100))
    XCTAssertEqual(box.events.count, chunks.count)
  }

  // MARK: Model picker warm cache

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

  // MARK: Assistant settings keep edits through a reload

  func testAReadOverAnUntouchedFormReplacesIt() {
    var summary = BotInput(); summary.name = "Ranch"
    var loaded = summary; loaded.instructions = "Mind the gate."
    let result = SettingsDetailMerge.apply(loaded: loaded, form: summary, saved: summary)
    XCTAssertEqual(result.form, loaded)
    XCTAssertEqual(result.saved, loaded)
  }

  func testAReadAfterAnEditKeepsTheEditAndTakesTheRest() {
    var saved = BotInput(); saved.name = "Ranch"; saved.instructions = "Old"; saved.model = "gpt-5"
    var form = saved; form.name = "Ranch hand"
    var loaded = saved; loaded.instructions = "Mind the gate."; loaded.model = "gpt-5.1"
    let result = SettingsDetailMerge.apply(loaded: loaded, form: form, saved: saved)
    XCTAssertEqual(result.form.name, "Ranch hand", "The person's edit survives the read")
    XCTAssertEqual(result.form.instructions, "Mind the gate.", "Fields they did not touch take the server's value")
    XCTAssertEqual(result.form.model, "gpt-5.1")
    XCTAssertEqual(result.saved, loaded, "Save compares against what the server now holds")
    XCTAssertNotEqual(result.form, result.saved, "The edit is still unsaved")
  }

  func testEveryBotInputFieldIsCarriedThroughARebase() {
    XCTAssertEqual(Mirror(reflecting: BotInput()).children.count, BotInput.rebasedFieldCount,
      "A new BotInput field needs a line in rebased(from:onto:), or a reload would drop its edit")
    let base = BotInput()
    var edited = base
    edited.confirmModel = true; edited.name = "n"; edited.description = "d"; edited.instructions = "i"; edited.model = "m"
    edited.provider = "p"; edited.enabledMcpServers = ["s"]; edited.shared = false; edited.confirmPrivate = true
    edited.confirmMainCleared = true; edited.harness = "codex"; edited.credentialId = "c"
    var loaded = BotInput(); loaded.name = "server"; loaded.provider = "server"
    XCTAssertEqual(edited.rebased(from: base, onto: loaded), edited)
  }

  // MARK: Schedule preview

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

  func testCachedScheduleLabelsMatchAFreshFormatterRowAfterRow() {
    let en = Locale(identifier: "en_US")
    let preview = SchedulePreview(botId: "b", schedule: "0 7 * * *", timezone: "America/Chicago",
      nextRuns: ["2027-01-04T13:00:00Z", "2027-01-05T13:00:00Z", "2027-07-05T12:00:00Z"], kind: "cron")
    let labels = preview.nextRuns.map { preview.label($0, locale: en) }
    XCTAssertEqual(labels, ["1/4/2027, 7:00:00\u{202F}AM", "1/5/2027, 7:00:00\u{202F}AM", "7/5/2027, 7:00:00\u{202F}AM"],
      "Daylight saving is the zone's, row after row from one formatter")
    XCTAssertEqual(preview.nextRuns.map { preview.label($0, locale: en) }, labels, "A redraw reads the same")
    let unknown = SchedulePreview(botId: "b", schedule: "0 7 * * *", timezone: "Not/AZone", nextRuns: [], kind: "cron")
    XCTAssertEqual(unknown.label("2027-01-04T13:00:00Z", locale: en), "1/4/2027, 1:00:00\u{202F}PM UTC")
    XCTAssertEqual(preview.label("not a date", locale: en), "not a date")
  }

  // MARK: Quick switcher keyboard highlight

  func testArrowKeysMoveTheHighlightAndReturnOpensIt() {
    let entries = QuickSwitch.places
    XCTAssertEqual(QuickSwitch.active(entries, highlighted: nil)?.target, .today, "Nothing highlighted opens the first")
    let down = QuickSwitch.moved(entries, from: nil, by: 1)
    XCTAssertEqual(down, .search)
    XCTAssertEqual(QuickSwitch.active(entries, highlighted: down)?.target, .search)
    XCTAssertEqual(QuickSwitch.moved(entries, from: .today, by: -1), .today, "Up stops at the top")
    XCTAssertEqual(QuickSwitch.moved(entries, from: .settings, by: 1), .settings, "Down stops at the bottom")
    XCTAssertEqual(QuickSwitch.active(entries, highlighted: .bot("gone"))?.target, .today, "A highlight filtered away falls back to the first")
    XCTAssertNil(QuickSwitch.moved([], from: nil, by: 1))
  }
}
