import XCTest
@testable import AgentInterface

private struct Envelope<T: Decodable>: Decodable { var request: String; var response: T }
private struct TasksResponse: Decodable { var tasks: [TodayNativeTask] }
private struct ConfirmationsResponse: Decodable { var confirmations: [ActionConfirmation] }
private struct DeliverableContractItem: Decodable {
  var id: String; var kind: String; var botId: String; var botName: String; var messageId: String
  var createdAt: String?; var title: String; var subtitle: String?; var file: FileRef?
}
private struct DeliverablesResponse: Decodable { var items: [DeliverableContractItem] }
private struct TopicChannelContract: Decodable {
  var botId: String; var parentBotId: String; var ownerId: String; var topic: String
  var name: String; var description: String; var createdAt: String
}
private struct ChannelsResponse: Decodable { var channels: [TopicChannelContract] }
private typealias Check = @MainActor (Data) throws -> Void
/// Decodes a fixture's response through the app's own decoding path, then runs `verify`.
@MainActor private func check<T: Decodable>(
  _ type: T.Type,
  request expectedRequest: String? = nil,
  _ verify: @escaping @MainActor (T) throws -> Void
) -> Check {
  { data in
    let envelope: Envelope<T> = try APIClient.decode(data, from: "fixture")
    if let expectedRequest {
      XCTAssertEqual(envelope.request, expectedRequest)
    }
    try verify(envelope.response)
  }
}

/// Decodes every server-generated fixture in `Contract/` into the app's real types.
/// `tests/native-contract.test.ts` writes the fixtures from the real server; regenerate them with
/// `UPDATE_CONTRACT=1 pnpm exec vitest run tests/native-contract.test.ts`.
@MainActor final class ContractFixtureTests: XCTestCase {
  private static let directory = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
    .appendingPathComponent("Contract", isDirectory: true)
  private func fixture(_ name: String) throws -> Data {
    try Data(contentsOf: Self.directory.appendingPathComponent(name + ".json"))
  }

  /// One entry per fixture. The test fails when a fixture has no entry, so new endpoints get decoded.
  private var checks: [String: Check] { [
    "auth-config": check(AuthConfig.self) { XCTAssertEqual($0.nativeAuthVersion, 1); XCTAssertTrue($0.localDevAuth) },
    "auth-native-exchange": check(TokenExchange.self) {
      XCTAssertEqual($0.user.id, "local-one"); XCTAssertNil($0.user.picture)
      XCTAssertNotNil($0.expiresAt.flatMap(ServerDate.parse))
    },
    "automations": check(AutomationOverview.self) {
      XCTAssertEqual($0.routines.map(\.id), ["routine-morning", "routine-garden"])
      XCTAssertEqual($0.usage.first?.actualCost, 1.25); XCTAssertNil($0.usage.last?.estimatedCost)
      XCTAssertEqual($0.unavailableBots, ["archive"])
    },
    "bootstrap": check(Bootstrap.self) {
      XCTAssertEqual($0.bots.map(\.activity), [.working, .waiting, .done])
      XCTAssertEqual($0.bots.map(\.avatar?.mode), [.geometric, .geometric, .portrait])
      XCTAssertEqual($0.bots[0].avatar?.drawnShape, .pebble)
      XCTAssertEqual($0.bots[1].avatar?.drawnShape, .fox); XCTAssertEqual($0.bots[2].avatar?.origin, "generated")
      XCTAssertEqual($0.bots[0].avatar?.eyeSpacing, 1.2); XCTAssertEqual($0.bots[1].ownerId, "local-one")
      XCTAssertEqual($0.household.count, 2); XCTAssertNotNil($0.user.picture); XCTAssertNil($0.csrfToken)
      XCTAssertEqual($0.preferences.notifications?.batchMinutes, 15); XCTAssertEqual($0.preferences.sections.first?.botIds, ["household", "garden"])
      XCTAssertEqual($0[capability: .imageGeneration]?.supported, false); XCTAssertNotNil($0[capability: .imageGeneration]?.reason)
      XCTAssertEqual(Set($0.capabilities.keys), Set(CapabilityKey.allCases.map(\.rawValue)), "CapabilityKey must list exactly the names the server reports")
      XCTAssertEqual($0.connection.code, "ready"); XCTAssertNotNil($0.connection.lastConnectedAt)
      XCTAssertFalse($0.servedFromCache)
      XCTAssertEqual($0.preferences.pinnedAssistants($0.bots).map(\.id), $0.preferences.favorites)
      XCTAssertEqual($0.nativeApp, NativeAppInfo(latestBuild: 12, updateUrl: "https://testflight.apple.com/join/CONTRACT"))
      XCTAssertEqual(AppUpdate.evaluate($0.nativeApp, installedBuild: 11), .available(URL(string: "https://testflight.apple.com/join/CONTRACT")!))
    },
    "bot-avatar": check(AvatarConfig.self) { XCTAssertEqual($0.shape, .pebble); XCTAssertEqual($0.accessory, .glasses) },
    "bot-draft": check(SavedDraft?.self) { XCTAssertEqual($0?.text, "Add basil"); XCTAssertEqual($0?.revision, 2); XCTAssertEqual($0?.reason, "edit") },
    "bot-draft-conflict": check(DraftConflict.self) { XCTAssertEqual($0.draft.revision, 2); XCTAssertEqual($0.draft.sentRevision, 1) },
    "bot-draft-save": check(SavedDraft.self) { XCTAssertEqual($0.attachments.first?.id, "pantry.signature"); XCTAssertEqual($0.revision, 2) },
    "bot-files": check(EarlierFiles.self) {
      XCTAssertEqual($0.messages.map(\.id), ["message-user"]); XCTAssertEqual($0.messages.first?.files?.first?.id, "pantry.signature")
    },
    "bot-presence": check(EmptyResponse.self) { XCTAssertEqual($0.ok, true) },
    "bot-read-position": check(ReadPosition.self) { XCTAssertEqual($0.messageId, "message-assistant"); XCTAssertEqual($0.scrollTop, 240.5) },
    "bot-skills": check([CapabilityItem].self) { XCTAssertEqual($0.first?.required, true) },
    "bot-update": check(Bot.self) { XCTAssertEqual($0.enabledMcpServers, ["calendar"]); XCTAssertEqual($0.activity, .working) },
    "bot-upload": check(FileRef.self) { XCTAssertEqual($0.mime, "text/plain"); XCTAssertNotNil($0.size) },
    "card-state": check(ReplyCardState.self) { XCTAssertEqual($0.checkedIds, ["milk"]) },
    "card-state-save": check(ReplyCardState.self) { XCTAssertEqual($0.checkedIds, ["milk"]); XCTAssertTrue($0.notes.isEmpty) },
    "channels": check(ChannelsResponse.self) {
      let channel = try XCTUnwrap($0.channels.first)
      XCTAssertEqual(channel.botId, "household"); XCTAssertEqual(channel.parentBotId, "garden")
      XCTAssertEqual(channel.ownerId, "local-one"); XCTAssertEqual(channel.topic, "meals")
      XCTAssertEqual(channel.name, "Household"); XCTAssertNotNil(ServerDate.parse(channel.createdAt))
    },
    "computer": check(ComputerStatus.self) {
      XCTAssertTrue($0.available); XCTAssertEqual($0.running, true); XCTAssertEqual($0.control.kind, "bot")
      XCTAssertEqual($0.detail, "Garden is using the computer")
    },
    "confirmations": check(ConfirmationsResponse.self) {
      let item = try XCTUnwrap($0.confirmations.first)
      XCTAssertEqual(item.botId, "household"); XCTAssertEqual(item.botName, "Household")
      XCTAssertEqual(item.kind, "send_email"); XCTAssertEqual(item.kindLabel, "Send email")
      XCTAssertEqual(item.title, "Send grocery order email"); XCTAssertEqual(item.target, "orders@coop.example.test")
      XCTAssertEqual(item.fields?.count, 2); XCTAssertEqual(item.status, "pending")
    },
    "connection-retry": check(RuntimeStatus.self) { XCTAssertTrue($0.connected); XCTAssertNotNil($0.retryAt) },
    "conversation": check(Conversation.self) {
      XCTAssertEqual($0.messages.first?.sender?.name, "Local member one")
      XCTAssertEqual($0.activity.state, .working); XCTAssertEqual($0.activity.runId, "run-dinner")
      XCTAssertEqual($0.attention?.compactMap(\.secure).filter(\.supported).count, 3)
      XCTAssertEqual($0.attention?.first?.questions?.first?.options, ["Market", "Co-op"])
      let extras = try XCTUnwrap($0.attention?.first?.questions?.last)
      XCTAssertEqual(extras.multiple, true); XCTAssertEqual(extras.options?.first, "Basil (Recommended)")
      XCTAssertEqual($0.messages.filter { $0.steered == true }.map(\.id), ["message-steer"])
      XCTAssertEqual($0.activityMessages.compactMap(\.toolCall).map(\.id), ["call-search", "call-calendar"])
      XCTAssertEqual($0.toolCalls?.last?.error, "Calendar access expired.")
      XCTAssertEqual($0.draft?.text, "Add basil"); XCTAssertEqual($0.readPosition?.scrollTop, 240.5)
      // A progress line is the assistant talking before it works, and never its reply.
      let progress = try XCTUnwrap($0.messages.first { $0.id == "message-progress" })
      XCTAssertEqual(progress.interim, true); XCTAssertTrue(progress.isProgressLine)
      XCTAssertEqual($0.messages.filter(\.isProgressLine).map(\.id), ["message-progress"])
      let reply = try XCTUnwrap($0.messages.first { $0.id == "message-assistant" })
      XCTAssertEqual(reply.reasoning, "Balanced the week around the pantry list."); XCTAssertEqual(reply.files?.first?.size, 18432)
      XCTAssertEqual(ReplyCards.parse(reply.text).compactMap(\.cards).flatMap { $0 }.map(\.id), ["groceries"])
    },
    "deliverables": check(DeliverablesResponse.self) {
      XCTAssertEqual($0.items.map(\.kind), ["card", "file"])
      XCTAssertEqual($0.items.first?.title, "Groceries")
      XCTAssertEqual($0.items.last?.file?.id, "plan.signature")
      XCTAssertEqual($0.items.last?.file?.mime, "application/pdf")
    },
    "live-activity": check(LiveActivityStatus.self) {
      XCTAssertTrue($0.available)
      let state: AssistantsActivityAttributes.ContentState = $0.state
      XCTAssertEqual(state.hero?.botId, "garden"); XCTAssertEqual(state.hero?.phase, .waiting)
      XCTAssertEqual(state.rows.map(\.phase), [.waiting, .working]); XCTAssertEqual(state.rows[1].detail, "Comparing recipes")
      XCTAssertEqual(state.updatedDate, Date(timeIntervalSince1970: 1790856000)); XCTAssertEqual(state.rows[0].color, "#FF9800")
      XCTAssertEqual(state.header(stale: false).text, "2 active"); XCTAssertEqual(state.header(stale: false).attention, " · 1 needs you")
      XCTAssertEqual(state.compactLabel(stale: false), "Approval")
    },
    "learning": check(LearningOverview.self, request: "GET /api" + LearningControls(botId: "household").path) {
      XCTAssertFalse($0.settings.autoApply)
      XCTAssertEqual($0.skills.map(\.slug), ["meal-planning"])
      XCTAssertEqual($0.skills.first?.status, "active")
      XCTAssertEqual($0.pending.map(\.name), ["meal-planning"])
      XCTAssertEqual($0.pending.first?.action, "update")
      XCTAssertEqual($0.pending.first?.targetLabel, "Skill")
    },
    "learning-settings": check(LearningSettings.self, request: "PUT /api" + LearningControls(botId: "household").path + "/settings") {
      XCTAssertFalse($0.autoApply)
      XCTAssertGreaterThan($0.skillCountBudget, 0)
    },
    "learning-approve": check(LearningDecisionResponse.self, request: "POST /api" + LearningControls(botId: "household").path + "/proposals/normalized-revision/approve") {
      XCTAssertEqual($0.revision.status, "applied")
      XCTAssertEqual($0.revision.name, "meal-planning")
    },
    "learning-revisions": check(LearningRevisionList.self, request: "GET /api" + LearningControls(botId: "household").path + "/revisions") {
      XCTAssertGreaterThanOrEqual($0.revisions.count, 2)
      XCTAssertEqual($0.revisions.first?.name, "meal-planning")
    },
    "learning-undo": check(LearningDecisionResponse.self, request: "POST /api" + LearningControls(botId: "household").path + "/revisions/normalized-revision/undo") {
      XCTAssertEqual($0.revision.action, "undo")
      XCTAssertEqual($0.revision.status, "applied")
    },
    "live-activity-register": check(EmptyResponse.self) { XCTAssertEqual($0.ok, true) },
    "group-context": check(GroupContextSaved.self) {
      XCTAssertEqual($0.context, GroupContext(purpose: "Plan the week's dinners.", notes: "No mushrooms.", routing: "lead", lead_member_id: "garden"))
    },
    "group-create": check(GroupCreated.self) { XCTAssertEqual($0.room.members.map(\.display_name), ["Household", "Garden"]) },
    "group-log": check(GroupPage.self) {
      XCTAssertEqual($0.events.first?.payload.thread_id, "thread-1"); XCTAssertEqual($0.events.first?.created_at, 1790852400.5)
      XCTAssertEqual($0.events.first?.payload.files?.map(\.name), ["dinner-plan.pdf"])
      XCTAssertFalse($0.has_more)
    },
    "group-log-state": check(GroupPage.self) {
      XCTAssertEqual($0.events.map(\.seq), [1]); XCTAssertEqual($0.state?.room.id, "room-dinner")
      XCTAssertEqual($0.state?.driver_status?.pending_actions.first?.execution_generation, 1)
      XCTAssertEqual($0.state?.context?.lead_member_id, "garden"); XCTAssertEqual($0.state?.driver_status?.member_activity?.count, 2)
    },
    "group-message": check(GroupAccepted.self) { XCTAssertTrue($0.accepted) },
    "group-state": check(GroupState.self) {
      let action = try XCTUnwrap($0.driver_status?.pending_actions.first)
      XCTAssertEqual(action.execution_generation, 1); XCTAssertEqual(action.approval?.command, "grocer order --items 12")
      XCTAssertEqual($0.driver_status?.blocked, true)
      XCTAssertEqual($0.driver_status?.max_rounds, 3)
      XCTAssertEqual($0.driver_status?.member_activity?.first, GroupMemberActivity(member_id: "garden", status: "running", thread_id: "thread-1", round_index: 1, started_at: 1790852410.25, tool: "web_search"))
      XCTAssertEqual($0.context?.routing, "lead"); XCTAssertEqual($0.context?.notes, "No mushrooms.\nBudget is $120.")
    },
    "group-stop": check([String: Int].self) { XCTAssertEqual($0["cancelled"], 1) },
    "groups": check(GroupCatalog.self) {
      XCTAssertTrue($0.canSend); XCTAssertEqual($0.rooms.first?.members.count, 2); XCTAssertNotNil($0.reason)
      XCTAssertEqual($0.settings, true); XCTAssertEqual($0.routineDelivery, true)
    },
    "history": check(HistoryPage.self) { XCTAssertEqual($0.messages.first?.sender?.id, "local-two"); XCTAssertTrue($0.hasMore) },
    "integration-callback": check(IntegrationFlow.self) { XCTAssertEqual($0.kind, "redirect") },
    "integration-check": check(IntegrationConnection.self) {
      XCTAssertEqual($0.permissions.map(\.granted), [true, false, nil]); XCTAssertEqual($0.statusLabel, "Connected")
    },
    "integration-connect": check(IntegrationFlow.self) {
      XCTAssertEqual($0.userCode, "WXYZ-1234"); XCTAssertEqual($0.callbackInput, true); XCTAssertNotNil($0.expiresAt)
    },
    "integration-flow": check(IntegrationFlow.self) { XCTAssertEqual($0.flowId, "flow_a1b2c3d4e5f6g7h8i9j0") },
    "integration-flow-cancel": check(IntegrationFlow.self) { XCTAssertEqual($0.status, "cancelled") },
    "integration-mcp": check(CustomMcpResponse.self) { XCTAssertNil($0.flow) },
    "integrations": check(IntegrationCatalog.self) {
      XCTAssertTrue($0.canManage)
      XCTAssertEqual($0.connections.first?.setup.first?.options?.first?.value, "primary")
      XCTAssertEqual($0.connections.first?.setup.first?.defaultValue, "primary")
    },
    "mac-devices": check(MacDeviceList.self) {
      XCTAssertTrue($0.available); XCTAssertEqual($0.summary, "1 Mac, offline")
      let mac = try XCTUnwrap($0.devices?.first)
      XCTAssertEqual(mac.id, "mac_contractFixtureDevice"); XCTAssertEqual(mac.name, "Household MacBook")
      XCTAssertEqual(mac.model, "Mac16,7"); XCTAssertEqual(mac.osVersion, "27.0.1"); XCTAssertEqual(mac.appVersion, "1.0")
      XCTAssertFalse(mac.online); XCTAssertNotNil(mac.lastSeenAt.flatMap(ServerDate.parse))
    },
    "memory": check(ProfileMemory.self) { XCTAssertEqual($0.documents.map(\.target), ["memory", "user"]); XCTAssertEqual($0.documents.first?.entries.count, 1) },
    "memory-save": check(ProfileMemory.self) { XCTAssertEqual($0.documents.first?.charLimit, 2200) },
    "message-submit": check(Receipt.self) { XCTAssertEqual($0.status, "accepted"); XCTAssertEqual($0.messageId, "message-user") },
    "models": check(ModelCatalog.self) {
      XCTAssertEqual($0.providers.first?.matches("claude"), true)
      XCTAssertEqual($0.providers.first?.models.map(\.available), [true, false])
    },
    "preferences": check(Preferences.self) {
      XCTAssertEqual($0.presentation, "advanced"); XCTAssertEqual($0.startPage, "today"); XCTAssertEqual($0.notifications?.quietStart, "22:00")
    },
    "preferences-morning-brief": check(Preferences.self) {
      XCTAssertEqual($0.mainBotId, "garden")
      XCTAssertEqual($0.morningBrief, MorningBriefSettings(enabled: true, timeOfDay: "07:30", timezone: "America/Chicago"))
    },
    "provider-accounts": check(ProviderAccountsOverview.self) {
      XCTAssertTrue($0.canManageHousehold)
      XCTAssertEqual($0.accounts.first?.id, "cred-codex-1")
      XCTAssertEqual($0.accounts.first?.useHostHome, true)
      XCTAssertEqual($0.methods.map(\.harness), ["codex", "claude-code"])
      XCTAssertEqual($0.methods.first?.cliVersion, "0.119.0")
      XCTAssertEqual($0.methods.first?.update?.latestVersion, "0.120.0")
      XCTAssertEqual($0.methods.first?.update?.updateAvailable, true)
      XCTAssertEqual($0.methods.first?.update?.canUpdate, true)
      XCTAssertEqual($0.methods.last?.update?.updateAvailable, false)
    },
    "provider-update": check(ProviderUpdateResult.self) {
      XCTAssertEqual($0.message, "Updated Codex to v0.120.0.")
      XCTAssertEqual($0.method.harness, "codex")
      XCTAssertEqual($0.method.cliVersion, "0.120.0")
      XCTAssertEqual($0.method.update?.state, "succeeded")
      XCTAssertEqual($0.method.update?.updateAvailable, false)
    },
    "native-routes": check(DirectRoutesResponse.self) {
      XCTAssertEqual($0.routes.map(\.kind), [.lan, .tailnet])
      XCTAssertEqual($0.routes.first?.url, URL(string: "https://127.0.0.1:3443"))
      XCTAssertEqual($0.routes.first?.certificateSha256, "q1Ue7mHzv1bS0n9yKXGJmWjv2sQxRZbL0dYc3Hc8V2E")
    },
    "push-config": check(PushConfig.self) { XCTAssertTrue($0.available); XCTAssertEqual($0.environment, "sandbox") },
    "queue": check(BotQueue.self) {
      XCTAssertEqual($0.items.count, 1)
      XCTAssertEqual($0.items.first?.text, "Also pick up olive oil")
      XCTAssertEqual($0.items.first?.senderId, "local-one")
      XCTAssertEqual($0.items.first?.priority, "normal")
      XCTAssertEqual($0.items.first?.attachments?.first?.id, "pantry.signature")
    },
    "routine-output": check(RoutineOutput.self) { XCTAssertEqual($0.messages.first?.role, "assistant"); XCTAssertFalse($0.previewOnly) },
    "routine-preview": check(SchedulePreview.self) { XCTAssertEqual($0.timezone, "America/Chicago"); XCTAssertEqual($0.nextRuns.count, 2) },
    "routine-results": check([RoutineResultRow].self) { XCTAssertEqual($0.first?.preview, "Five dinners and a grocery list.") },
    "routine-run": check(RoutineRunReceipt.self) { XCTAssertEqual($0.status, "completed") },
    "routine-run-receipt": check(RoutineRunReceipt.self) { XCTAssertNotNil($0.finishedAt); XCTAssertEqual($0.routineId, "routine-morning") },
    "routine-save": check(Routine.self) {
      XCTAssertEqual($0.recipientIds, ["local-one", "local-two"]); XCTAssertEqual($0.roomIds, ["room-dinner"])
      XCTAssertEqual($0.timezone, "America/Chicago")
      XCTAssertEqual($0.quietHours, RoutineQuietHours(start: "22:00", end: "07:00"))
      XCTAssertEqual($0.missedPolicy, "skip")
    },
    "routine-templates": check([RoutineTemplate].self) { XCTAssertEqual($0.map(\.id), ["morning", "meals", "health"]) },
    "routines": check([Routine].self) {
      XCTAssertEqual($0.first?.recipientIds, ["local-one", "local-two"]); XCTAssertNotNil($0.first?.lastDeliveryError)
      XCTAssertEqual($0.first?.roomIds, ["room-dinner"]); XCTAssertNil($0.last?.roomIds)
      XCTAssertEqual($0.first?.timezone, "America/Chicago")
      XCTAssertEqual($0.first?.quietHours, RoutineQuietHours(start: "22:00", end: "07:00"))
      XCTAssertEqual($0.first?.missedPolicy, "skip")
      XCTAssertNil($0.last?.timezone); XCTAssertNil($0.last?.quietHours); XCTAssertNil($0.last?.missedPolicy)
    },
    "saved": check([SavedItem].self) { XCTAssertEqual($0.map(\.kind), ["routine", "session"]) },
    "saved-routine": check(SavedItem.self) { XCTAssertEqual($0.resultId, "result-1") },
    "saved-session": check(SavedItem.self) { XCTAssertEqual($0.messageId, "message-assistant"); XCTAssertEqual($0.offset, 0) },
    "search": check(SearchResponse.self) {
      XCTAssertEqual($0.hits.map(\.routineId), [nil, "routine-morning"]); XCTAssertEqual($0.unavailableBots, ["archive"])
    },
    "submission": check(Receipt.self) { XCTAssertEqual($0.runId, "run-dinner"); XCTAssertNotNil($0.message); XCTAssertEqual($0.text, "Plan five dinners") },
    "tasks": check(TasksResponse.self) {
      let task = try XCTUnwrap($0.tasks.first)
      XCTAssertEqual(task.botId, "household"); XCTAssertEqual(task.botName, "Household")
      XCTAssertEqual(task.title, "Compare grocery prices"); XCTAssertEqual(task.notes, "Check Market and Co-op weekly ads.")
      XCTAssertEqual(task.summary, "Co-op is $14 cheaper this week."); XCTAssertEqual(task.status, "ready_for_review")
    },
    "today": check(TodayOverview.self) { overview in
      XCTAssertEqual(overview.items.map(\.botId), ["household", "garden", "archive"])
      XCTAssertEqual(overview.recentMessage(overview.items[0])?.id, "message-assistant")
      XCTAssertNotNil(overview.items[2].error); XCTAssertEqual(overview.unavailableBots, ["archive"])
      XCTAssertEqual(overview.events.first?.routineId, "routine-morning"); XCTAssertEqual(overview.upcoming?.count, 1)
      XCTAssertEqual(overview.frontier, "1"); XCTAssertFalse(overview.hasMore)
    },
    "today-seen": check([String: Bool].self) { XCTAssertEqual($0["ok"], true) },
    "usage-accounts": check(UsageOverview.self) {
      XCTAssertEqual($0.accounts.map(\.provider), ["openai-codex"]); XCTAssertEqual($0.unavailableBots, [])
      XCTAssertEqual($0.accounts[0].plan, "Household Codex"); XCTAssertEqual($0.accounts[0].title, "Household Codex")
      XCTAssertFalse($0.accounts[0].fallbackOnly)
      XCTAssertTrue($0.accounts[0].windows.isEmpty)
      XCTAssertEqual($0.accounts[0].details.first, "CLI sign-in \u{B7} Household")
    },
    "vault": check(ProfileVault.self) {
      XCTAssertEqual($0.items.first?.hasOtp, true)
      XCTAssertEqual($0.sources.map(\.name), ["local"])
      if let secret = $0.secrets?.first { XCTAssertFalse(secret.id.isEmpty) }
    },
    "vault-login-add": check(AddedVaultLogin.self) { XCTAssertEqual($0.id, "login-new") },
    "vault-login-remove": check(RemovedVaultLogin.self) { XCTAssertTrue($0.removed) },
    "vault-secure-answer": check(SecureRequestResult.self) { XCTAssertEqual($0.status, "ok") },
    "voice-transcript": check(VoiceTranscript.self) { XCTAssertEqual($0.text, "Add basil to the list."); XCTAssertEqual($0.provider, "whisper") },
  ] }

  func testEveryServerFixtureDecodesIntoTheAppTypes() throws {
    let names = Set(try FileManager.default.contentsOfDirectory(at: Self.directory, includingPropertiesForKeys: nil)
      .filter { $0.pathExtension == "json" }.map { $0.deletingPathExtension().lastPathComponent })
    XCTAssertFalse(names.isEmpty, "Generate fixtures with UPDATE_CONTRACT=1 pnpm exec vitest run tests/native-contract.test.ts")
    XCTAssertEqual(names.subtracting(checks.keys).sorted(), [], "Add a decoding check for each new fixture")
    XCTAssertEqual(Set(checks.keys).subtracting(names).sorted(), [], "Remove checks for fixtures the server no longer writes")
    for name in names.sorted() {
      guard let check = checks[name] else { continue }
      do { try check(try fixture(name)) } catch {
        XCTFail("\(name): \((error as? APIError)?.detail ?? String(describing: error))")
      }
    }
  }

  func testUnrecognizedActivityStateDegradesInsteadOfFailingTheResponse() throws {
    let text = try XCTUnwrap(String(data: try fixture("bootstrap"), encoding: .utf8))
    let newer = text.replacingOccurrences(of: #""activity": "working""#, with: #""activity": "daydreaming""#)
    XCTAssertNotEqual(newer, text)
    let bootstrap: Envelope<Bootstrap> = try APIClient.decode(Data(newer.utf8), from: "/api/bootstrap")
    XCTAssertEqual(bootstrap.response.bots.map(\.activity), [.unknown, .waiting, .done])
    XCTAssertEqual(ActivityState.unknown.label, "Status unknown")
    XCTAssertFalse(ActivityState.unknown.active)
    XCTAssertEqual(ActivityState.allCases.count, 9, "Pickers and specimens list only server-defined states")
    XCTAssertFalse(ActivityState.allCases.contains(.unknown))
    XCTAssertTrue(AvatarMotion.timelinePaused(.unknown, reduceMotion: false, visible: true, active: true, settling: true))
    XCTAssertEqual(AvatarMotion.pose(.unknown, 1.2, reduce: false), AvatarMotion.restingPose)
  }

  func testUnreadableResponsesReportTheFailingCodingPathWithoutValues() {
    func detail<T: Decodable>(_ json: String, as type: T.Type) -> String? {
      do { let _: T = try APIClient.decode(Data(json.utf8), from: "/api/example?q=private"); return nil } catch {
        let error = error as? APIError
        XCTAssertEqual(error?.code, "INVALID_RESPONSE")
        XCTAssertEqual(error?.message, "The app server returned an unreadable response. Check that its version supports this client.")
        return error?.detail
      }
    }
    XCTAssertEqual(detail(#"{"googleClientId": "secret-value"}"#, as: Bootstrap.self), "user is missing")
    XCTAssertEqual(detail(#"[{"id": 1, "title": "t", "prompt": "p"}]"#, as: [Starter].self), "[0].id is not String")
    XCTAssertEqual(detail(#"{"user": {"id": "one"}}"#, as: Bootstrap.self), "user.name is missing")
    XCTAssertEqual(detail("not json", as: RuntimeStatus.self), "response is not valid JSON")
  }
}
