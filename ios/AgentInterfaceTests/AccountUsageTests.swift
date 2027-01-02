import Foundation
import XCTest

@testable import AgentInterface

/// The Swift port of `src/shared/account-usage.ts`: the same cutoffs and the same words as the web's Usage panel.
@MainActor final class AccountUsageTests: XCTestCase {
  private func window(_ label: String, _ used: Double?, _ scope: UsageWindow.Scope = .account) -> UsageWindow {
    UsageWindow(label: label, usedPercent: used, scope: scope)
  }
  private func account(_ provider: String = "openai-codex", windows: [UsageWindow] = [], bots: [String] = [], fetched: String = "2026-10-01T11:59:00.000Z") -> UsageAccount {
    UsageAccount(key: provider + "-key", provider: provider, plan: nil, title: "Account limits", fetchedAt: fetched, windows: windows, details: [],
      unavailableReason: nil, botIds: bots, fallbackOnly: false)
  }

  // MARK: Reset phrase

  private let now = ISO8601DateFormatter().date(from: "2026-10-01T12:00:00Z")!
  private func phrase(afterSeconds seconds: TimeInterval, zone: String = "America/Chicago") -> String {
    AccountUsage.resetPhrase(ServerDate.string(now.addingTimeInterval(seconds)), now: now, locale: Locale(identifier: "en_US"), timeZone: TimeZone(identifier: zone)!)
      .replacingOccurrences(of: "\u{202F}", with: " ")
  }

  func testResetPhraseCountsMinutesUpToAnHourThenHoursAndMinutesUpToADay() {
    XCTAssertEqual(phrase(afterSeconds: -60), "Resets any moment", "A reset time already past")
    XCTAssertEqual(phrase(afterSeconds: 0), "Resets any moment", "Zero minutes left is not 'in 0 min'")
    XCTAssertEqual(phrase(afterSeconds: 1), "Resets in 1 min", "A part of a minute counts as the whole minute")
    XCTAssertEqual(phrase(afterSeconds: 59 * 60), "Resets in 59 min")
    XCTAssertEqual(phrase(afterSeconds: 60 * 60), "Resets in 1 hr", "The hour boundary drops the zero minutes")
    XCTAssertEqual(phrase(afterSeconds: 61 * 60), "Resets in 1 hr 1 min")
    XCTAssertEqual(phrase(afterSeconds: (23 * 60 + 59) * 60), "Resets in 23 hr 59 min", "Last minute before a day")
  }
  func testResetPhraseNamesTheWeekdayAndLocalTimeFromADayOnAndFollowsTheTimeZone() {
    // 12:00Z on Thursday Oct 1 plus a day is 12:00Z Friday: 7:00 AM in Chicago, 1:00 AM in Auckland, which is east of UTC.
    XCTAssertEqual(phrase(afterSeconds: 24 * 3600), "Resets Fri 7:00 AM", "A full day is the first time that names the weekday")
    XCTAssertEqual(phrase(afterSeconds: 24 * 3600, zone: "Pacific/Auckland"), "Resets Sat 1:00 AM", "The weekday is the local one, not UTC's")
  }
  func testResetPhraseIsEmptyForATimeItCannotRead() {
    XCTAssertEqual(AccountUsage.resetPhrase("soon", now: now), "")
    XCTAssertEqual(AccountUsage.resetPhrase("", now: now), "")
  }

  // MARK: Windows and levels

  func testUsageLevelWarnsAtHalfAndAlarmsAtEightyPercent() {
    XCTAssertEqual([0, 49.9, 50, 79.9, 80, 100].map(AccountUsage.level), [.ok, .ok, .warn, .warn, .alarm, .alarm])
  }
  func testTightestWindowPrefersLimitsThatStopTheWholeAccountAndSkipsUnreportedOnes() {
    let model = window("Opus week", 100, .model), weekly = window("Weekly", 40), session = window("Session", 40.5)
    XCTAssertEqual(AccountUsage.tightestWindow(account(windows: [model, weekly, session]))?.label, "Session", "A full model-only limit never outranks an account limit")
    XCTAssertEqual(AccountUsage.tightestWindow(account(windows: [window("Opus week", 30, .model), window("Sonnet week", 70, .model)]))?.label, "Sonnet week", "With no account limit, any limit counts")
    XCTAssertEqual(AccountUsage.tightestWindow(account(windows: [window("A", 50), window("B", 50)]))?.label, "A", "A tie keeps the first, as on the web")
    XCTAssertNil(AccountUsage.tightestWindow(account(windows: [window("Quota", nil)])))
    XCTAssertNil(AccountUsage.tightestWindow(account()))
  }

  // MARK: Names and the menu summary

  func testAccountNameUsesPeopleWordsForKnownProvidersAndTitleCasesTheRest() {
    XCTAssertEqual(["openai-codex", "anthropic", "xai", "custom", "my-new_provider", ""].map(AccountUsage.name),
      ["ChatGPT", "Claude", "Grok", "Custom", "My New Provider", ""])
  }
  func testSummaryNamesTheAccountClosestToALimit() {
    XCTAssertNil(AccountUsage.summary([]))
    XCTAssertNil(AccountUsage.summary([account(windows: [window("Quota", nil)]), account("custom")]), "Nothing reports a percentage")
    let chatgpt = account("openai-codex", windows: [window("Session", 40), window("Opus week", 100, .model), window("Weekly", 62.5)])
    let openrouter = account("openrouter", windows: [window("API key quota", 25)])
    XCTAssertEqual(AccountUsage.summary([openrouter, chatgpt]), "ChatGPT · 63% of weekly", "62.5 rounds up, and the label is lowercased")
    let tied = account("anthropic", windows: [window("Session", 62.5)])
    XCTAssertEqual(AccountUsage.summary([tied, chatgpt]), "Claude · 63% of session", "A tie keeps the earlier account")
  }

  // MARK: Rows

  func testUsedByNamesTheAssistantsStillListedAndSkipsUnknownIds() throws {
    let bots = try JSONDecoder().decode([Bot].self, from: Data(#"[{"id":"household","name":"Household","model":"m","shared":true,"activity":"idle"},{"id":"garden","name":"Garden","model":"m","shared":true,"activity":"idle"}]"#.utf8))
    XCTAssertEqual(AccountUsage.assistantNames(account(bots: ["garden", "gone", "household"]), bots: bots), ["Garden", "Household"])
    XCTAssertEqual(AccountUsage.assistantNames(account(bots: ["gone"]), bots: bots), [])
  }
  func testUpdatedUsesTheNewestReadAndIgnoresAnUnreadableOne() {
    XCTAssertNil(AccountUsage.newestFetch([]))
    let newest = AccountUsage.newestFetch([account(fetched: "2026-10-01T11:00:00Z"), account(fetched: "nonsense"), account(fetched: "2026-10-01T11:59:00.000Z")])
    XCTAssertEqual(newest, ISO8601DateFormatter().date(from: "2026-10-01T11:59:00Z"))
  }
  func testUpdatedLabelNeverPointsIntoTheFuture() {
    let en = Locale(identifier: "en_US")
    XCTAssertEqual(UsageView.relative(now.addingTimeInterval(-120), now: now, locale: en), "2 minutes ago")
    XCTAssertEqual(UsageView.relative(now.addingTimeInterval(30), now: now, locale: en), "now", "A read stamped ahead of this clock is not 'in 30 seconds'")
  }

  // MARK: Decoding

  func testAScopeTheAppDoesNotKnowDegradesInsteadOfFailingTheResponse() throws {
    let decoded = try JSONDecoder().decode(UsageWindow.self, from: Data(#"{"label":"Pool","usedPercent":null,"resetsAt":null,"detail":null,"scope":"team"}"#.utf8))
    XCTAssertEqual(decoded.scope, .model, "An unknown scope never raises an account-wide alarm")
  }

  // MARK: Store

  private static func fixtureResponse(_ name: String) throws -> String {
    let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("Contract/\(name).json")
    let envelope = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
    return String(decoding: try JSONSerialization.data(withJSONObject: try XCTUnwrap(envelope["response"])), as: UTF8.self)
  }
  private func store(_ server: FakeServer) throws -> AppStore {
    let value = AppStore()
    value.widgetSnapshotURL = nil
    value.api = server.api()
    value.bootstrap = try minimalBootstrap(capabilities: ["chat": Capability(supported: true)])
    return value
  }
  private func clean(_ server: FakeServer, _ value: AppStore) {
    value.suspend()
    if let api = value.api { UserDefaults.standard.removeObject(forKey: DeviceDefaults.expiry(api.baseURL)) }
    FakeExchange.remove(host: server.origin.host!)
  }

  func testRefreshAsksForTheProvidersAgainOnlyWhenToldTo() async throws {
    let server = FakeServer(), value = try store(server)
    defer { clean(server, value) }
    server.reply = .init(body: try Self.fixtureResponse("usage-accounts"))
    let failure = await value.refreshAccountUsage()
    XCTAssertNil(failure)
    XCTAssertEqual(value.accountUsage?.accounts.map(\.provider), ["openai-codex"])
    XCTAssertEqual(server.lastRequest?.url?.query, nil)
    _ = await value.refreshAccountUsage(refresh: true)
    XCTAssertEqual(server.lastRequest?.url?.path, "/api/usage/accounts")
    XCTAssertEqual(server.lastRequest?.url?.query, "refresh=1")
  }
  func testTheMenuReadsAgainOnlyOnceTheLastReadIsAMinuteOld() async throws {
    let server = FakeServer(), value = try store(server)
    defer { clean(server, value) }
    server.reply = .init(body: try Self.fixtureResponse("usage-accounts"))
    await value.refreshAccountUsageIfStale()
    let readAt = try XCTUnwrap(value.accountUsageReadAt)
    await value.refreshAccountUsageIfStale(now: readAt.addingTimeInterval(59))
    XCTAssertEqual(server.requests.count, 1)
    await value.refreshAccountUsageIfStale(now: readAt.addingTimeInterval(60))
    XCTAssertEqual(server.requests.count, 2)
  }
  func testAFailedReadReportsTheServersWordsAndKeepsWhatWasShown() async throws {
    let server = FakeServer(), value = try store(server)
    defer { clean(server, value) }
    server.reply = .init(body: try Self.fixtureResponse("usage-accounts"))
    _ = await value.refreshAccountUsage()
    server.reply = .init(status: 502, body: #"{"error":"WildBots is not reachable."}"#)
    let failure = await value.refreshAccountUsage(refresh: true)
    XCTAssertEqual(failure, "WildBots is not reachable.")
    XCTAssertEqual(value.accountUsage?.accounts.count, 1, "The last good read stays on screen")
  }
  /// The server answers from its kept read while it asks the providers again (`refreshing`); Usage reads again quietly until the new one lands.
  func testFollowingReadsAgainWhileTheServerRefreshesAndStopsOnTheNewAnswer() async throws {
    let fixture = try Self.fixtureResponse("usage-accounts")
    let kept = fixture.replacingOccurrences(of: #""unavailableBots":[]"#, with: #""unavailableBots":[],"refreshing":true"#)
    XCTAssertNotEqual(kept, fixture, "The fixture names its unavailable assistants")
    let server = FakeServer(), value = try store(server)
    defer { clean(server, value) }
    server.reply = .init(body: kept)
    _ = await value.refreshAccountUsage()
    XCTAssertEqual(value.accountUsage?.refreshing, true)
    server.reply = .init(body: fixture)
    await value.followAccountUsage(every: .milliseconds(1))
    XCTAssertNil(value.accountUsage?.refreshing, "A current answer leaves the flag out")
    XCTAssertEqual(server.requests.count, 2, "Following stops once the server has the new numbers")
    XCTAssertEqual(server.requests.compactMap { $0.url?.query }, [], "Following never asks the providers to answer now")
  }
  func testFollowingSettlesForTheKeptNumbersAfterItsLimit() async throws {
    let kept = try Self.fixtureResponse("usage-accounts")
      .replacingOccurrences(of: #""unavailableBots":[]"#, with: #""unavailableBots":[],"refreshing":true"#)
    let server = FakeServer(), value = try store(server)
    defer { clean(server, value) }
    server.reply = .init(body: kept)
    _ = await value.refreshAccountUsage()
    await value.followAccountUsage(every: .milliseconds(1), limit: 2)
    XCTAssertEqual(server.requests.count, 3)
    XCTAssertEqual(value.accountUsage?.accounts.count, 1)
  }
  func testUsageSourcesAddUpAcrossAssistantsAndNoLimitIsSentAsNull() throws {
    func row(_ source: String, _ input: Int) -> SourceUsage {
      SourceUsage(source: source, inputTokens: input, cachedInputTokens: 1, outputTokens: 2)
    }
    func summary(_ rows: [SourceUsage]) -> UsageSummary {
      UsageSummary(botId: "b", sessions: 1, inputTokens: 0, outputTokens: 0, partial: false, bySource: rows)
    }
    let totals = SourceUsage.totals([summary([row("chat", 10), row("learning", 50)]), summary([row("chat", 20)])])
    XCTAssertEqual(totals.map(\.label), ["Learning and memory", "Chat"])
    XCTAssertEqual(totals.map(\.inputTokens), [50, 30])
    let off = try JSONEncoder().encode(BackgroundLimit.change(nil))
    XCTAssertEqual(String(data: off, encoding: .utf8), #"{"monthlyTokens":null}"#)
  }
}

extension AccountUsageTests {
  func testProviderUpdatesRequireAdminAndCannotBeStartedTwice() async throws {
    let server = FakeServer(), value = try store(server)
    defer { clean(server, value) }
    server.reply = .init(body: try Self.fixtureResponse("provider-updates"))
    for allowed in [nil, false] as [Bool?] {
      value.bootstrap?.canManageHousehold = allowed
      await value.refreshProviderUpdates()
      XCTAssertTrue(server.requests.isEmpty)
    }
    value.bootstrap?.canManageHousehold = true
    await value.refreshProviderUpdates()
    XCTAssertEqual(value.providerUpdates?.banner, "1 provider update available")
    XCTAssertEqual(server.lastRequest?.httpMethod, "GET")
    server.reply = .init(body: try Self.fixtureResponse("provider-updates-start"))
    await value.refreshProviderUpdates(start: true)
    XCTAssertEqual(server.lastRequest?.httpMethod, "POST")
    XCTAssertEqual(server.lastRequest?.url?.path, "/api/provider-accounts/updates")
    XCTAssertEqual(value.providerUpdates?.running, true)
    await value.refreshProviderUpdates(start: true)
    XCTAssertEqual(server.requests.count, 2)
    value.bootstrap = nil
    XCTAssertNil(value.providerUpdates)
  }

  func testBatchSummaryOnlyOffersAutomaticUpdatesAndRetriesFailures() throws {
    var updates = try JSONDecoder().decode(ProviderUpdates.self, from: Data(Self.fixtureResponse("provider-updates-start").utf8))
    var signedIn = updates.methods[0]
    signedIn.hostLoginLabel = "own account"
    updates.methods[0].hostLoginLabel = nil
    updates.methods[0].cliVersion = "1.0"
    let merged = updates.applyingVersions(to: [signedIn])
    XCTAssertEqual(merged.first?.hostLoginLabel, "own account")
    XCTAssertEqual(merged.first?.cliVersion, "1.0")
    updates.methods[1].update?.updateAvailable = true
    updates.methods[0].update?.canUpdate = false
    updates.batch?.items[0].state = .queued
    XCTAssertTrue(updates.running)
    XCTAssertNotNil(updates.banner)
    updates.batch?.items[0].state = .succeeded
    updates.methods[0].update?.updateAvailable = false
    XCTAssertNil(updates.banner)
    XCTAssertEqual(updates.summary.map(\.harness), ["codex", "claude-code"])
    updates.batch?.items[0].state = .failed
    updates.methods[0].cliAvailable = false
    XCTAssertEqual(updates.result(for: updates.summary[0])?.state, .failed)
    XCTAssertEqual(updates.banner, "Provider update failed")
    updates.methods[0].cliAvailable = true
    updates.methods[0].update?.canUpdate = true
    updates.methods[0].update?.updateAvailable = true
    XCTAssertEqual(updates.available.map(\.harness), ["codex"])
    XCTAssertEqual(updates.banner, "1 provider update available")
  }
}
