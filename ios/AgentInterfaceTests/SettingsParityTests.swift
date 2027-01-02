import XCTest
@testable import AgentInterface

final class SettingsParityTests: XCTestCase {
  func testSettingsListsFiveSectionsWithTheWebLabelsAndSummaries() {
    XCTAssertEqual(SettingsSection.allCases.map(\.label), ["Profile", "Behavior", "Access", "Automation", "Memory & learning"])
    XCTAssertEqual(SettingsSection.allCases.map(\.rawValue), ["profile", "behavior", "access", "automation", "memory"], "Ids match the web's section ids")
    XCTAssertEqual(SettingsSection.profile.summary(shared: true, modelName: "x"), "Shared with your household")
    XCTAssertEqual(SettingsSection.profile.summary(shared: false, modelName: "x"), "Personal")
    XCTAssertEqual(SettingsSection.behavior.summary(shared: true, modelName: "Claude Sonnet"), "Claude Sonnet")
    XCTAssertEqual(SettingsSection.access.summary(shared: true, modelName: ""), "Logins and MCP servers")
    XCTAssertEqual(SettingsSection.automation.summary(shared: true, modelName: ""), "Scheduled routines")
    XCTAssertEqual(SettingsSection.memory.summary(shared: true, modelName: ""), "What it remembers and learns")
  }
  func testFormerTabNamesOpenTheSectionThatHoldsTheirContent() {
    XCTAssertEqual(SettingsRoute.path(for: "Avatar"), [.section(.profile)])
    XCTAssertEqual(SettingsRoute.path(for: "Skills"), [.section(.behavior)])
    XCTAssertEqual(SettingsRoute.path(for: "Logins"), [.section(.access), .logins])
    XCTAssertNil(SettingsRoute.path(for: "Work"), "Goals, tasks and triggers are gone")
    XCTAssertNil(SettingsRoute.path(for: "Connections"), "The integrations manager is gone")
    XCTAssertEqual(SettingsRoute.path(for: "Memory"), [.section(.memory), .memory])
    XCTAssertEqual(SettingsRoute.path(for: "Learning"), [.section(.memory), .learning])
    XCTAssertNil(SettingsRoute.path(for: "More"))
  }
  /// The same rules as `harnessChoices` in src/app/harness.ts.
  func testHarnessChoicesOfferNativeHarnesses() {
    let ids = { (choices: [Harness.Choice]) in choices.map { "\($0.id)\($0.available ? "" : "-off")" } }
    XCTAssertEqual(ids(Harness.choices(nil, saved: nil)), ["antigravity-off", "codex-off", "claude-code-off", "grok-off", "pi-off", "opencode-off"])
    XCTAssertEqual(Harness.defaultChoice(nil), "antigravity")
    let advertised = [HarnessOption(id: "codex", available: true), HarnessOption(id: "grok", available: false, reason: "Sign in first."),
      HarnessOption(id: "opencode", available: true)]
    XCTAssertEqual(ids(Harness.choices(advertised, saved: nil)), ["antigravity-off", "codex", "claude-code-off", "grok-off", "pi-off", "opencode"])
    XCTAssertEqual(Harness.defaultChoice(advertised), "codex")
    XCTAssertEqual(Harness.choices(advertised, saved: nil).first { $0.id == "grok" }?.reason, "Sign in first.")
    XCTAssertEqual(Harness.label("opencode"), "OpenCode")
    XCTAssertFalse(Harness.supportsCliLogin("opencode"))
    XCTAssertFalse(Harness.supportsIsolatedCliLogin("opencode"))
    XCTAssertEqual(Harness.label("unlisted"), "unlisted")
  }
  func testBotQueueFollowsCapabilities() throws {
    var bot = Bot(id: "ranch", name: "Ranch", model: "m", shared: true, activity: .idle)
    let boot = try minimalBootstrap(capabilities: ["queueManagement": Capability(supported: true)])
    XCTAssertTrue(boot.supportsQueue(bot))
    bot.harness = "codex"
    XCTAssertTrue(boot.supportsQueue(bot))
    bot.capabilities = ["queueManagement": Capability(supported: false)]
    XCTAssertFalse(boot.supportsQueue(bot), "The bot's own harness wins over the bootstrap")
  }
  func testSavingWithoutChoosingAHarnessNeverSendsOne() throws {
    var input = BotInput(bot: Bot(id: "ranch", name: "Ranch", model: "m", shared: true, activity: .idle, harness: "codex"))
    let encoded = { (value: BotInput) in try JSONSerialization.jsonObject(with: JSONEncoder().encode(value)) as? [String: Any] ?? [:] }
    XCTAssertNil(try encoded(input)["harness"], "The composer's model picker saves through BotInput(bot:) and must not switch harnesses")
    input.harness = "claude-code"
    XCTAssertEqual(try encoded(input)["harness"] as? String, "claude-code")
  }
  func testOnlyPersonalSetupStartsANewAssistantPrivate() throws {
    let encoded = { (value: BotInput) in try JSONSerialization.jsonObject(with: JSONEncoder().encode(value)) as? [String: Any] ?? [:] }
    let personal = BotInput(newPersonal: true)
    XCTAssertEqual(try encoded(personal)["shared"] as? Bool, false)
    XCTAssertEqual(try encoded(BotInput())["shared"] as? Bool, true)
    let sharedBot = Bot(id: "ranch", name: "Ranch", model: "m", shared: true, activity: .idle)
    XCTAssertTrue(BotInput(bot: sharedBot, newPersonal: true).shared)
  }
  func testBotInputOmitsEnabledMcpServersWhenNilAndEncodesWhenProvided() throws {
    let encoded = { (value: BotInput) in try JSONSerialization.jsonObject(with: JSONEncoder().encode(value)) as? [String: Any] ?? [:] }
    let created = BotInput(bot: nil)
    XCTAssertNil(created.enabledMcpServers)
    XCTAssertNil(try encoded(created)["enabledMcpServers"], "POST /bots must omit enabledMcpServers on create so the server defaults wildbots")
    let existing = BotInput(bot: Bot(id: "ranch", name: "Ranch", model: "m", enabledMcpServers: ["wildbots", "calendar"], shared: true, activity: .idle))
    XCTAssertEqual(try encoded(existing)["enabledMcpServers"] as? [String], ["wildbots", "calendar"])
    let cleared = BotInput(bot: Bot(id: "ranch", name: "Ranch", model: "m", enabledMcpServers: [], shared: true, activity: .idle))
    XCTAssertEqual(try encoded(cleared)["enabledMcpServers"] as? [String], [])
  }
  func testMcpSwitchesListEveryServerOnceSortedAndToggleOnlyTheirOwn() {
    XCTAssertEqual(McpServerChoices.names(available: ["github", "calendar"], enabled: ["retired", "calendar"]), ["calendar", "github", "retired"],
      "An enabled server the profile no longer lists stays visible so it can be turned off")
    XCTAssertEqual(McpServerChoices.names(available: [], enabled: []), [])
    XCTAssertEqual(McpServerChoices.toggled(["calendar"], "github", on: true), ["calendar", "github"])
    XCTAssertEqual(McpServerChoices.toggled(["calendar", "github"], "github", on: true), ["calendar", "github"])
    XCTAssertEqual(McpServerChoices.toggled(["calendar", "github"], "calendar", on: false), ["github"])
  }
  func testBotDetailDecodesAvailableMcpServersAndOlderServersOmitThem() throws {
    let base = #"{"id":"ranch","name":"Ranch hand","model":"m","shared":true,"activity":"idle","enabledMcpServers":["calendar"]"#
    let detail = try JSONDecoder().decode(Bot.self, from: Data((base + #","availableMcpServers":["calendar","files"]}"#).utf8))
    XCTAssertEqual(detail.availableMcpServers, ["calendar", "files"])
    XCTAssertNil(try JSONDecoder().decode(Bot.self, from: Data((base + "}").utf8)).availableMcpServers)
  }
  func testSaveNoticeMentionsSharingOnlyWhenTheAssistantItselfSaved() {
    XCTAssertEqual(settingsSavedNotice(patched: true, shared: true), "Changes saved for both household members.")
    XCTAssertEqual(settingsSavedNotice(patched: true, shared: false), "Assistant saved.")
    XCTAssertEqual(settingsSavedNotice(patched: false, shared: true), "Saved")
  }
  func testNewMemoryEntriesAreSavedWithoutAnIdAndExistingOnesKeepTheirs() throws {
    let document = MemoryDocument(target: "memory", label: "Memory", revision: "r1", enabled: true, entries: [MemoryEntry(id: String(repeating: "a", count: 64), text: "Old")], charLimit: 2200, charCount: 3)
    var drafts = document.drafts()
    XCTAssertFalse(document.isChanged(drafts))
    var added = MemoryDraft(); added.text = "New"
    drafts.append(added)
    XCTAssertTrue(document.isChanged(drafts))
    let json = try JSONSerialization.jsonObject(with: JSONEncoder().encode(MemorySave(revision: "r1", drafts: drafts))) as? [String: Any]
    let entries = try XCTUnwrap(json?["entries"] as? [[String: Any]])
    XCTAssertEqual(entries[0]["id"] as? String, String(repeating: "a", count: 64))
    XCTAssertNil(entries[1]["id"])
    XCTAssertEqual(entries[1]["text"] as? String, "New")
  }
  func testRunSummaryMatchesWebStatusCopyAndAppendsTheServersMessage() {
    func receipt(_ status: String, _ message: String?) -> RoutineRunReceipt {
      RoutineRunReceipt(requestId: "r", routineId: "x", botId: "b", status: status, message: message, startedAt: "2026-10-01T12:00:00Z")
    }
    XCTAssertEqual(receipt("completed", "Done.").summary, "Run completed. Done.")
    XCTAssertEqual(receipt("accepted", nil).summary, "Run started. WildBots will finish it even if you close this screen.")
    XCTAssertEqual(receipt("uncertain", "").summary, "The run's outcome is unknown. Review its result before starting another.")
    let skipped = receipt("skipped", "Quiet hours prevented this run.")
    XCTAssertTrue(skipped.finished)
    XCTAssertTrue(skipped.summary.contains("Quiet hours"))
    XCTAssertTrue(receipt("failed", nil).finished)
    XCTAssertFalse(receipt("accepted", nil).finished)
  }
  func testWeeklySchedulesKeepTheirClockAndLeaveOtherExpressionsCustom() {
    var routine = Routine.empty(botId: "ranch")
    routine.schedule = "0 16 * * SUN"
    XCTAssertEqual(routine.scheduleLabel, "Every Sunday at 4:00 PM")
    XCTAssertEqual(routine.saveLabel(wasEnabled: false), "Save paused routine")
    routine.enabled = true
    XCTAssertEqual(routine.saveLabel(wasEnabled: false), "Enable weekly routine")
    XCTAssertEqual(routine.saveLabel(wasEnabled: true), "Save routine")
    var weekly = RoutineSchedule(routine.schedule)
    XCTAssertEqual(weekly.expression, "0 16 * * 0")
    weekly.day = 2
    weekly.clock = Date(timeIntervalSinceReferenceDate: 8 * 3600 + 15 * 60)
    XCTAssertEqual(weekly.expression, "15 8 * * 2")
    XCTAssertEqual(weekly.label, "Every Tuesday at 8:15 AM")
    XCTAssertEqual(RoutineSchedule("0 0 * * 7").label, "Every Sunday at 12:00 AM")
    XCTAssertEqual(RoutineSchedule("0 12 * * *").label, "Daily at 12:00 PM")
    XCTAssertEqual(RoutineSchedule("59 23 * * 1-5").label, "Weekdays at 11:59 PM")
    for raw in ["0 24 * * 1", "60 7 * * 1", "0 7 * * 8", "0 7 * * XXX", "0 7 * * MON,WED", "0 7 1 * 0", "every 15m", "2027-05-01T12:30:00Z"] {
      routine.schedule = raw
      XCTAssertNil(RoutineSchedule(raw).expression, raw)
      XCTAssertEqual(routine.scheduleLabel, raw)
    }
  }
  func testRunNowExplainsTheEffectOnTheSavedSchedule() {
    var routine = Routine.empty(botId: "ranch")
    routine.schedule = "0 16 * * 0"
    XCTAssertEqual(routine.runImpact, "This routine stays paused.")
    routine.enabled = true
    XCTAssertEqual(routine.runImpact, "The next scheduled run stays in place.")
    for once in ["2027-01-01T12:00:00Z", "once 2027-01-01T12:00:00Z"] {
      routine.schedule = once
      XCTAssertEqual(routine.runImpact, "This replaces the scheduled one-time run.")
    }
  }
  func testSchedulePreviewMustMatchTheSelectedTimezone() throws {
    var routine = Routine.empty(botId: "ranch")
    routine.schedule = "0 7 * * *"
    let inherited = RoutineScheduleRequest(routine)
    routine.timezone = "Pacific/Honolulu"
    let selected = RoutineScheduleRequest(routine)
    XCTAssertNotEqual(inherited, selected)
    let body = try JSONDecoder().decode([String: String].self, from: JSONEncoder().encode(selected))
    XCTAssertEqual(body, ["botId": "ranch", "schedule": "0 7 * * *", "timezone": "Pacific/Honolulu"])
    routine.timezone = "America/Chicago"
    XCTAssertNotEqual(selected, RoutineScheduleRequest(routine))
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
  // MARK: Computer

  func testComputerRowDescribesAvailabilityAndWhoHasControl() throws {
    func status(_ json: String) throws -> ComputerStatus { try JSONDecoder().decode(ComputerStatus.self, from: Data(json.utf8)) }
    XCTAssertEqual(try status(#"{"available":false,"reason":"The desktop is stopped.","control":{"kind":"idle"}}"#).detail, "The desktop is stopped.")
    XCTAssertEqual(try status(#"{"available":false,"control":{"kind":"idle"}}"#).detail, "Desktop unavailable")
    XCTAssertEqual(try status(#"{"available":true,"control":{"kind":"bot","name":"Ranch hand"}}"#).detail, "Ranch hand is using the computer")
    XCTAssertEqual(try status(#"{"available":true,"control":{"kind":"bot"}}"#).detail, "An assistant is using the computer")
    XCTAssertEqual(try status(#"{"available":true,"control":{"kind":"human","name":"Sam","mine":false}}"#).detail, "Sam has control")
    XCTAssertEqual(try status(#"{"available":true,"control":{"kind":"human","mine":true}}"#).detail, "Watching. Take over to control the desktop.")
    XCTAssertEqual(try status(#"{"available":true,"control":{"kind":"idle"}}"#).detail, "Watching. Assistants can use this computer.")
  }

  func testComputerRowOpensWhileEitherDesktopOrTerminalIsAvailable() throws {
    func status(_ json: String) throws -> ComputerStatus { try JSONDecoder().decode(ComputerStatus.self, from: Data(json.utf8)) }
    XCTAssertTrue(try status(#"{"available":true,"control":{"kind":"idle"},"terminal":{"available":true}}"#).opensAnything)
    XCTAssertTrue(try status(#"{"available":true,"control":{"kind":"idle"},"terminal":{"available":false}}"#).opensAnything)
    XCTAssertTrue(try status(#"{"available":false,"control":{"kind":"idle"},"terminal":{"available":true}}"#).opensAnything)
    XCTAssertFalse(try status(#"{"available":false,"control":{"kind":"idle"},"terminal":{"available":false}}"#).opensAnything)
    XCTAssertTrue(try status(#"{"available":true,"control":{"kind":"idle"}}"#).opensAnything)
    XCTAssertFalse(try status(#"{"available":false,"control":{"kind":"idle"}}"#).opensAnything)
  }

  // MARK: Macs

  func testMacsRowSummarizesLinkedMacsAndEachShowsOnlineOrLastSeen() throws {
    func list(_ json: String) throws -> MacDeviceList { try JSONDecoder().decode(MacDeviceList.self, from: Data(json.utf8)) }
    XCTAssertEqual(try list(#"{"available":true,"devices":[]}"#).summary, "No Macs linked")
    let two = try list(#"{"available":true,"devices":[{"id":"mac_1","name":"Studio","online":true},{"id":"mac_2","name":"Laptop","online":false,"lastSeenAt":"2026-11-08T10:00:00.000Z"}]}"#)
    XCTAssertEqual(two.summary, "2 Macs, 1 online")
    XCTAssertEqual(try list(#"{"available":true,"devices":[{"id":"m","name":"Laptop","online":false}]}"#).summary, "1 Mac, offline")
    XCTAssertEqual(two.devices?[0].status(), "Online")
    let now = try XCTUnwrap(ServerDate.parse("2026-11-08T12:00:00.000Z"))
    XCTAssertEqual(two.devices?[1].status(now: now), "Last seen 2 hours ago")
    XCTAssertEqual(try list(#"{"available":true,"devices":[{"id":"m","name":"New","online":false}]}"#).devices?[0].status(), "Never connected")
    // A server without a link key answers available false and no devices; Settings hides the row.
    let off = try list(#"{"available":false,"reason":"Mac links are not configured."}"#)
    XCTAssertFalse(off.available)
    XCTAssertNil(off.devices)
  }

  func testAMacWithANewerVersionToInstallSaysSoAndACurrentOneDoesNot() throws {
    let list = try JSONDecoder().decode(MacDeviceList.self, from: Data(#"{"available":true,"devices":[{"id":"a","name":"Old","online":false,"appVersion":"1.0","availableVersion":"1.1"},{"id":"b","name":"Current","online":false,"appVersion":"1.1"}]}"#.utf8))
    XCTAssertEqual(list.devices?.first?.updateLine, "Update available: version 1.1")
    XCTAssertNil(list.devices?.last?.updateLine)
  }

  @MainActor func testMacLoadDistinguishesUnavailableFromFailedAndDatesLastKnownDevices() async {
    let server = FakeServer(), store = AppStore(), state = MacSettingsState()
    store.api = server.api()
    server.reply = .init(status: 503)
    await state.load(store)
    XCTAssertTrue(state.failed)
    XCTAssertNil(state.list)
    server.reply = .init(body: #"{"available":true,"devices":[{"id":"m","name":"Studio","online":true}]}"#)
    await state.load(store)
    let checked = state.checked
    XCTAssertNotNil(checked)
    XCTAssertFalse(state.failed)
    server.reply = .init(status: 503)
    await state.load(store)
    XCTAssertTrue(state.failed)
    XCTAssertEqual(state.checked, checked)
    XCTAssertEqual(state.list?.devices?.first?.name, "Studio")
    server.reply = .init(body: #"{"available":false,"devices":[]}"#)
    await state.load(store)
    XCTAssertFalse(state.failed)
    XCTAssertNil(state.list)
  }

  @MainActor func testRevokingAMacDeletesThatMacByItsEscapedId() async throws {
    let server = FakeServer()
    server.reply = .init(status: 200, body: #"{"ok":true}"#)
    try await MacDeviceList.revoke("mac_1/../x", api: server.api())
    XCTAssertEqual(server.lastRequest?.httpMethod, "DELETE")
    XCTAssertEqual(server.lastRequest?.url?.path(percentEncoded: true), "/api/mac/devices/mac_1%2F..%2Fx")
    server.reply = .init(status: 404, body: #"{"error":"Not found"}"#)
    do {
      try await MacDeviceList.revoke("mac_2", api: server.api())
      XCTFail("a refused revoke reported success")
    } catch {
      XCTAssertEqual((error as? APIError)?.status, 404)
    }
  }

  // MARK: Talk voice

  func testBotDecodesItsTalkVoiceAndOlderServersOmitIt() throws {
    let base = #"{"id":"ranch","name":"Ranch hand","model":"m","shared":true,"activity":"idle""#
    XCTAssertEqual(try JSONDecoder().decode(Bot.self, from: Data((base + #","voice":"cedar"}"#).utf8)).voice, "cedar")
    XCTAssertNil(try JSONDecoder().decode(Bot.self, from: Data((base + "}").utf8)).voice)
  }
  func testTalkVoiceProviderAndTitleFormatting() {
    XCTAssertEqual(TalkVoice.provider(for: "eve"), .xai)
    XCTAssertEqual(TalkVoice.provider(for: "marin"), .openai)
    XCTAssertEqual(TalkVoice.title("shimmer"), "Shimmer")
  }
  func testUnavailableLiveTalkNoteNamesTheReasonAndOnlyShowsWhenUnsupported() {
    XCTAssertEqual(TalkVoice.unavailableNote(Capability(supported: false, reason: "Add an OpenAI key.")), "Live Talk isn't available yet. Add an OpenAI key.")
    XCTAssertEqual(TalkVoice.unavailableNote(Capability(supported: false, reason: nil)), "Live Talk isn't available yet.")
    XCTAssertNil(TalkVoice.unavailableNote(Capability(supported: true, reason: nil)))
    XCTAssertNil(TalkVoice.unavailableNote(nil))
  }
  @MainActor func testChoosingAVoiceSavesItAtOnceWithAnEscapedPath() async throws {
    let server = FakeServer()
    server.reply = .init(status: 200, body: #"{"voice":"cedar"}"#)
    let model = TalkVoiceModel(botId: "ranch/../x", voice: nil)
    model.api = server.api()
    XCTAssertEqual(model.chosen, "marin")
    let saved = await model.choose("cedar")
    XCTAssertTrue(saved)
    XCTAssertEqual(model.chosen, "cedar")
    XCTAssertEqual(server.lastRequest?.httpMethod, "PUT")
    XCTAssertEqual(server.lastRequest?.url?.path(percentEncoded: true), "/api/bots/ranch%2F%2E%2E%2Fx/voice")
    XCTAssertEqual(try server.lastJSON()["voice"] as? String, "cedar")
    // The voice already chosen sends nothing.
    let again = await model.choose("cedar")
    XCTAssertFalse(again)
    XCTAssertEqual(server.requests.count, 1)
  }
  @MainActor func testAFailedVoiceSaveRollsBackAndSaysWhy() async throws {
    let server = FakeServer()
    server.reply = .init(status: 503, body: #"{"error":"The server is restarting."}"#)
    let model = TalkVoiceModel(botId: "ranch", voice: "ash")
    model.api = server.api()
    let saved = await model.choose("coral")
    XCTAssertFalse(saved)
    XCTAssertEqual(model.chosen, "ash")
    XCTAssertEqual(model.error, "Coral wasn't saved: The server is restarting.")
    XCTAssertNil(model.saving)
    // The next successful save clears the message.
    server.reply = .init(status: 200, body: #"{"voice":"coral"}"#)
    let retried = await model.choose("coral")
    XCTAssertTrue(retried)
    XCTAssertEqual(model.error, "")
  }
  @MainActor func testASampleThatCannotLoadReportsItAndPlaysNothing() async throws {
    let server = FakeServer()
    server.reply = .init(status: 404, body: #"{"error":"Not found"}"#)
    let model = TalkVoiceModel(botId: "ranch", voice: nil)
    model.api = server.api()
    model.toggleSample("echo")
    XCTAssertEqual(model.playing, "echo")
    try await until { model.failed == "echo" }
    XCTAssertNil(model.playing)
    // The sample is public: it is fetched without the session token.
    XCTAssertEqual(server.lastRequest?.url?.path, "/voice-previews/echo.m4a")
    XCTAssertNil(server.lastRequest?.value(forHTTPHeaderField: "Authorization"))
  }
  @MainActor func testStoppingASampleReleasesTheSharedAudioClaim() async throws {
    let server = FakeServer()
    server.reply = .init(status: 404, body: "{}")
    let model = TalkVoiceModel(botId: "ranch", voice: nil)
    model.api = server.api()
    model.toggleSample("echo")
    XCTAssertNotNil(MicrophoneOwnership.shared.stopPlayback)
    model.stop()
    XCTAssertNil(model.playing)
    XCTAssertNil(MicrophoneOwnership.shared.stopPlayback)
  }

  // MARK: Vault

  func testVaultSourceStatusAndLoginBackendUseTheWebWording() {
    func source(_ name: String, installed: Bool = true, enabled: Bool = true) -> VaultSource {
      VaultSource(name: name, displayName: name, enabled: enabled, installed: installed)
    }
    XCTAssertEqual(source("local", enabled: false).statusText, "Available to this assistant")
    XCTAssertEqual(source("headnet").statusText, "Read-only remote vault")
    XCTAssertEqual(source("other", installed: false).statusText, "Not installed")
    XCTAssertEqual(source("other", enabled: false).statusText, "Disabled")
    func login(_ backend: String) -> VaultLogin {
      VaultLogin(id: "i", kind: "login", label: "L", origin: "https://a.test", createdAt: "", identifier: "me", identifierType: "email", hasOtp: false, backend: backend, canRemove: true)
    }
    XCTAssertEqual(login("local").backendLabel, "WildBots vault")
    XCTAssertEqual(login("headnet").backendLabel, "Headnet vault")
  }
  func testDroppedConnectionLocksTheVault() {
    XCTAssertTrue(VaultSafety.uncertain(URLError(.networkConnectionLost)))
  }
  func testAddLoginDefaultsToEmailAndNamesTheBadOriginProblem() {
    XCTAssertEqual(AddVaultLogin.defaultIdentifierType, "email")
    XCTAssertEqual(VaultSafety.invalidOriginMessage, "Enter the website address through the hostname, such as https://example.com.")
    XCTAssertTrue(VaultSafety.validOrigin("https://example.com"))
    XCTAssertFalse(VaultSafety.validOrigin("https://example.com/login"))
    XCTAssertFalse(VaultSafety.validOrigin("example.com"))
  }

  // MARK: Assistant settings

  func testSaveProgressShowsSavingThenSavedOnlyOnTheButtonThatSaved() {
    var progress = SaveProgress()
    XCTAssertEqual(progress.label("details", idle: "Save changes"), "Save changes")
    progress.begin("details")
    XCTAssertEqual(progress.label("details", idle: "Save changes"), "Saving…")
    XCTAssertEqual(progress.label("avatar", idle: "Save avatar"), "Save avatar")
    progress.succeed("details")
    XCTAssertEqual(progress.label("details", idle: "Save changes"), "Saved")
    progress.expire("avatar")
    XCTAssertEqual(progress.label("details", idle: "Save changes"), "Saved", "Another button's timer cannot clear this one")
    progress.begin("avatar")
    progress.expire("details")
    XCTAssertEqual(progress.label("avatar", idle: "Save avatar"), "Saving…", "An old timer cannot end a newer save")
    progress.fail("avatar")
    XCTAssertEqual(progress.label("avatar", idle: "Save avatar"), "Save avatar")
    progress.begin("tools"); progress.succeed("tools"); progress.expire("tools")
    XCTAssertEqual(progress.label("tools", idle: "Save tools"), "Save tools")
  }
  func testLengthLimitsStaySilentUntilNearThenCountThenExplain() {
    let limit = SettingsLimits.instructions
    XCTAssertNil(SettingsLimits.message("Instructions are", count: 100, limit: limit))
    XCTAssertEqual(SettingsLimits.message("Instructions are", count: 45_000, limit: limit), "45,000 of 50,000 characters")
    XCTAssertEqual(SettingsLimits.message("Instructions are", count: 50_000, limit: limit), "50,000 of 50,000 characters")
    XCTAssertEqual(SettingsLimits.message("Instructions are", count: 50_012, limit: limit), "Instructions are 12 characters over the 50,000 limit. Shorten the text to save.")
  }
  @MainActor func testPausingOrResumingARoutinePatchesOnlyEnabledState() async throws {
    let server = FakeServer(), store = AppStore()
    server.reply = .init(status: 200, body: #"{"ok":true}"#)
    try await RoutineSettingsActions.setEnabled(false, for: "r1/../x", api: server.api(), store: store)
    XCTAssertEqual(server.lastRequest?.httpMethod, "PATCH")
    XCTAssertEqual(server.lastRequest?.url?.path(percentEncoded: true), "/api/routines/r1%2F%2E%2E%2Fx/state")
    let pausedBody = try server.lastJSON()
    XCTAssertEqual(Set(pausedBody.keys), ["enabled"])
    XCTAssertEqual(pausedBody["enabled"] as? Bool, false)

    try await RoutineSettingsActions.setEnabled(true, for: "r1", api: server.api(), store: store)
    XCTAssertEqual(server.lastRequest?.httpMethod, "PATCH")
    XCTAssertEqual(server.lastRequest?.url?.path(percentEncoded: true), "/api/routines/r1/state")
    let resumedBody = try server.lastJSON()
    XCTAssertEqual(Set(resumedBody.keys), ["enabled"])
    XCTAssertEqual(resumedBody["enabled"] as? Bool, true)
  }
  func testRoutineEditorDirtyRuleTracksEditableFieldsAndIgnoresReadOnlyChanges() {
    let opened = Routine(
      id: "r1", botId: "ranch", name: "Morning", prompt: "Check the gate",
      schedule: "0 7 * * *", enabled: false, recipientIds: ["two", "one"], roomIds: ["barn", "team"],
      skills: nil, model: nil, provider: nil, script: nil, noAgent: nil, contextFrom: ["self"]
    )
    XCTAssertFalse(RoutineEditorRules.isDirty(current: opened, initial: opened))

    // Read-only fields and normalized defaults never mark the routine dirty.
    var equivalent = opened
    equivalent.nextRunAt = "2026-11-01T12:00:00Z"
    equivalent.lastStatus = "ok"
    equivalent.lastError = "Earlier timeout"
    equivalent.running = true
    equivalent.scriptOwner = "Admin"
    equivalent.timezone = ""
    equivalent.allowUnattendedActions = false
    equivalent.noAgent = false
    equivalent.script = ""
    equivalent.provider = ""
    equivalent.model = ""
    equivalent.skills = []
    equivalent.missedPolicy = ""
    equivalent.recipientIds = ["one", "two"]
    equivalent.roomIds = ["team", "barn"]
    XCTAssertFalse(RoutineEditorRules.isDirty(current: equivalent, initial: opened))

    // Any change to an editable field marks it dirty, and restoring it clears dirty.
    var edited = opened
    edited.prompt = "Check the south fence"
    XCTAssertTrue(RoutineEditorRules.isDirty(current: edited, initial: opened))
    edited.prompt = opened.prompt
    XCTAssertFalse(RoutineEditorRules.isDirty(current: edited, initial: opened))

    var withTimezone = opened
    withTimezone.timezone = "America/Chicago"
    XCTAssertTrue(RoutineEditorRules.isDirty(current: withTimezone, initial: opened))

    var withQuietHours = opened
    withQuietHours.quietHours = RoutineQuietHours(start: "22:00", end: "07:00")
    XCTAssertTrue(RoutineEditorRules.isDirty(current: withQuietHours, initial: opened))

    var withRecipients = opened
    withRecipients.recipientIds = ["one"]
    XCTAssertTrue(RoutineEditorRules.isDirty(current: withRecipients, initial: opened))

    var withUnattended = opened
    withUnattended.allowUnattendedActions = true
    XCTAssertTrue(RoutineEditorRules.isDirty(current: withUnattended, initial: opened))
  }
  // MARK: Model picker

  func testModelPickerRefreshAndStarFollowTheWebRules() {
    XCTAssertTrue(ModelPickerRules.refreshVisible(error: nil, providerCount: 2))
    XCTAssertFalse(ModelPickerRules.refreshVisible(error: "Offline", providerCount: 2), "Retry replaces Refresh in an error state")
    XCTAssertFalse(ModelPickerRules.refreshVisible(error: nil, providerCount: 0))
    XCTAssertFalse(ModelPickerRules.starDisabled(saving: false, favoriteCount: 3, isFavorite: false), "Blocked model changes do not block starring")
    XCTAssertTrue(ModelPickerRules.starDisabled(saving: true, favoriteCount: 3, isFavorite: true))
    XCTAssertTrue(ModelPickerRules.starDisabled(saving: false, favoriteCount: 100, isFavorite: false))
    XCTAssertFalse(ModelPickerRules.starDisabled(saving: false, favoriteCount: 100, isFavorite: true), "A full list can still remove a favorite")
    XCTAssertFalse(ModelPickerRules.showFilterPills(providerCount: 1, query: ""))
    XCTAssertTrue(ModelPickerRules.showFilterPills(providerCount: 2, query: ""))
    XCTAssertFalse(ModelPickerRules.showFilterPills(providerCount: 2, query: "sonnet"))
    let codex = ModelProviderInfo(id: "openai", name: "OpenAI", aliases: nil, harness: "codex", authenticated: true, connection: nil, warning: nil, models: [])
    let claude = ModelProviderInfo(id: "anthropic", name: "Anthropic", aliases: nil, harness: "claude-code", authenticated: true, connection: nil, warning: nil, models: [])
    XCTAssertEqual(ModelPickerRules.effectiveFilter(active: "codex:openai", providers: [codex, claude]), "codex:openai")
    XCTAssertEqual(ModelPickerRules.effectiveFilter(active: "antigravity:google", providers: [codex, claude]), "all")
  }
  @MainActor func testModelCatalogAndInferenceCacheClearsExplicitly() {
    let store = AppStore()
    let catalog = ModelCatalog(providers: [
      ModelProviderInfo(id: "openai", name: "OpenAI", aliases: nil, harness: "codex", authenticated: true, connection: nil, warning: nil, models: [
        ModelInfo(id: "gpt-5", name: "GPT-5", available: true),
      ]),
    ])
    let inference = InferenceSettings(reasoning: "high", speed: "fast")
    store.setCachedModelCatalog(catalog, botId: "ranch", scopeAll: true)
    store.setCachedInferenceSettings(inference, botId: "ranch")
    XCTAssertEqual(store.cachedModelCatalog(botId: "ranch", scopeAll: true)?.providers.first?.id, "openai")
    XCTAssertNil(store.cachedModelCatalog(botId: "other", scopeAll: true))
    XCTAssertEqual(store.cachedInferenceSettings(botId: "ranch"), inference)
    store.clearModelCache()
    XCTAssertNil(store.cachedModelCatalog(botId: "ranch", scopeAll: true))
    XCTAssertNil(store.cachedInferenceSettings(botId: "ranch"))
  }
  func testProviderCliUpdateRulesMatchWebPanel() {
    let updatable = ProviderMethodInfo(
      harness: "codex", displayName: "Codex", vendor: "openai", cliAvailable: true, cliVersion: "0.119.0",
      sources: ["cli_login"], update: ProviderUpdateInfo(latestVersion: "0.120.0", updateAvailable: true, canUpdate: true, state: "idle")
    )
    let upToDate = ProviderMethodInfo(
      harness: "claude-code", displayName: "Claude Code", vendor: "anthropic", cliAvailable: true, cliVersion: "2.1.50",
      sources: ["cli_login"], update: ProviderUpdateInfo(latestVersion: "2.1.50", updateAvailable: false, canUpdate: false, state: "idle")
    )
    let installedNoCheck = ProviderMethodInfo(
      harness: "pi", displayName: "Pi", vendor: "openai", cliAvailable: true, cliVersion: "1.0.0", sources: ["stored_key"]
    )
    let missing = ProviderMethodInfo(
      harness: "grok", displayName: "Grok", vendor: "xai", cliAvailable: false, cliReason: "Not installed", sources: ["stored_key"]
    )
    XCTAssertTrue(ProviderUpdateRules.canUpdate(method: updatable, canManageHousehold: true))
    XCTAssertFalse(ProviderUpdateRules.canUpdate(method: updatable, canManageHousehold: false))
    XCTAssertEqual(ProviderUpdateRules.subtitle(for: updatable), "Update available: v0.120.0")
    XCTAssertEqual(ProviderUpdateRules.updateButtonLabel(for: updatable, updating: false), "Update to v0.120.0")
    XCTAssertEqual(ProviderUpdateRules.updateButtonLabel(for: updatable, updating: true), "Updating…")
    XCTAssertEqual(ProviderUpdateRules.statusBadge(for: updatable), .init(label: "v0.120.0 available", tone: .update))
    XCTAssertEqual(ProviderUpdateRules.subtitle(for: upToDate), "Up to date")
    XCTAssertEqual(ProviderUpdateRules.statusBadge(for: upToDate), .init(label: "Up to date", tone: .connected))
    XCTAssertEqual(ProviderUpdateRules.subtitle(for: installedNoCheck), "Installed")
    XCTAssertEqual(ProviderUpdateRules.statusBadge(for: installedNoCheck), .init(label: "Ready", tone: .connected))
    XCTAssertEqual(ProviderUpdateRules.subtitle(for: missing), "Not installed")
    XCTAssertEqual(ProviderUpdateRules.statusBadge(for: missing), .init(label: "Unavailable", tone: .unavailable))
  }

  func testMemoryFilterKeepsFocusAndDirtyOrEmptyReplacements() {
    let document = MemoryDocument(target: "user", label: "Profile", revision: "initial", enabled: true,
      entries: [MemoryEntry(id: "1", text: "Austin")], charLimit: 50, charCount: 6)
    var item = document.drafts()[0]
    XCTAssertTrue(document.visible(item, filter: "aUSTin", focus: nil))
    XCTAssertFalse(document.visible(item, filter: "Dallas", focus: nil))
    XCTAssertTrue(document.visible(item, filter: "Dallas", focus: item.id))
    for replacement in ["", "D", "Dallas"] {
      item.text = replacement
      XCTAssertTrue(document.visible(item, filter: "Boston", focus: nil))
    }
  }

  // MARK: Integrations

  func testIntegrationsSummaryFlowHeadingAndAssistantFallback() throws {
    func connection(_ status: String, bots: [String]) -> IntegrationConnection {
      IntegrationConnection(id: status, name: "N", category: "c", owner: "WildBots", profile: "p", status: status, detail: "", permissions: [],
        actions: IntegrationActions(connect: true, check: true, disconnect: true), setup: [], capabilities: [], botIds: bots)
    }
    let catalog = IntegrationCatalog(profile: "p", canManage: true, connections: [connection("connected", bots: []), connection("expired", bots: ["a"]), connection("connected", bots: ["a"])])
    XCTAssertEqual(catalog.connectedSummary, "2 connected")
    XCTAssertEqual(connection("connected", bots: []).assistantsLabel { _ in nil }, "This assistant")
    XCTAssertEqual(connection("connected", bots: ["a", "b"]).assistantsLabel { $0 == "a" ? "Ranch hand" : nil }, "Ranch hand, b")
    func flow(_ kind: String, _ status: String) -> IntegrationFlow { IntegrationFlow(kind: kind, status: status, message: "") }
    XCTAssertEqual(flow("instructions", "approved").heading, "Connection ready")
    XCTAssertEqual(flow("connected", "pending").heading, "Connection ready")
    XCTAssertEqual(flow("device", "pending").heading, "Finish connecting your account")
    XCTAssertEqual(flow("device", "denied").heading, "Sign-in status")
  }
  func testAToolServersSignInComesBackToTheApp() throws {
    func answers(_ text: String) throws -> Bool { IntegrationReturn.isAnswer(try XCTUnwrap(URL(string: text))) }
    XCTAssertTrue(try answers("agentinterface://integrations/callback?state=s1&code=c1"))
    XCTAssertFalse(try answers("agentinterface://google/callback?state=s1&code=c1"))
    XCTAssertFalse(try answers("https://integrations/callback?state=s1&code=c1"))
    func returns(_ input: some Encodable) throws -> Bool? {
      (try JSONSerialization.jsonObject(with: JSONEncoder().encode(input)) as? [String: Any])?["appReturn"] as? Bool
    }
    XCTAssertEqual(try returns(IntegrationConnectInput(profile: "ranch", fields: [:])), true)
    XCTAssertEqual(try returns(CustomMcpRequest(profile: "ranch", name: "tools", url: "https://mcp.example.com", auth: "oauth")), true)
  }

  func testCustomMcpAddressNeedsAFullWebAddress() {
    XCTAssertTrue(IntegrationInput.validServerURL("https://mcp.example.com/sse"))
    XCTAssertTrue(IntegrationInput.validServerURL(" http://localhost:8080 "))
    XCTAssertFalse(IntegrationInput.validServerURL("mcp.example.com"))
    XCTAssertFalse(IntegrationInput.validServerURL("https://"))
    XCTAssertFalse(IntegrationInput.validServerURL("ftp://example.com"))
    XCTAssertFalse(IntegrationInput.validServerURL(""))
  }
}
