import XCTest
@testable import AgentInterface

private struct Envelope<T: Decodable>: Decodable { var request: String; var response: T }
private struct ConfirmationEnvelope: Decodable { var confirmation: ActionConfirmation }
private struct VoiceChoiceResponse: Decodable { var voice: String }
private struct PushTestResponse: Decodable { var ok: Bool; var detail: String }
private struct ChannelsResponse: Decodable { var channels: [TopicChannel] }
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
    "sessions": check(SignedInDevices.self, request: "GET /api/sessions") {
      XCTAssertEqual($0.sessions.map(\.name), ["WildBots on iPhone", "Chrome on Windows", "WildBots on iPad"])
      XCTAssertEqual($0.sessions.map(\.current), [true, false, false])
      XCTAssertEqual($0.sessions.map(\.kind), ["ios", "web", "ios"])
      XCTAssertNotNil($0.sessions[1].lastUsedAt.flatMap(ServerDate.parse))
    },
    "sessions-sign-out-others": check(SignedOutDevices.self, request: "POST /api/sessions/sign-out-others") {
      XCTAssertEqual($0.signedOut, 2)
    },
    "auth-config": check(AuthConfig.self) { XCTAssertEqual($0.nativeAuthVersion, 1); XCTAssertTrue($0.localDevAuth) },
    "auth-native-exchange": check(TokenExchange.self) {
      XCTAssertEqual($0.user.id, "local-one"); XCTAssertNil($0.user.picture)
      XCTAssertNotNil($0.expiresAt.flatMap(ServerDate.parse))
    },
    "automations-week": check(AutomationOverview.self) {
      XCTAssertEqual($0.days, 7)
      XCTAssertEqual(AutomationOverview.path(days: 7), "/automations?days=7")
      XCTAssertEqual(AutomationOverview.path(days: 90), "/automations?days=90")
      XCTAssertEqual(AutomationOverview.path(days: 30), "/automations")
    },
    "automations": check(AutomationOverview.self) {
      XCTAssertEqual($0.days, 30)
      XCTAssertEqual($0.routines.map(\.name), ["Watering reminder", "Morning brief"])
      let householdUsage = try XCTUnwrap($0.usage.first(where: { $0.botId == "household" }))
      XCTAssertEqual(householdUsage.inputTokens, 48000); XCTAssertNil(householdUsage.actualCost)
      XCTAssertEqual(householdUsage.cachedInputTokens, 120_000); XCTAssertEqual(householdUsage.estimatedCost, 0.42)
      XCTAssertEqual(SourceUsage.totals($0.usage).map(\.label), ["Chat"])
      XCTAssertEqual($0.backgroundLimit?.monthlyTokens, 5_000_000); XCTAssertNil($0.backgroundLimit?.paused)
      XCTAssertEqual($0.unavailableBots, ["archive"])
    },
    "bootstrap": check(Bootstrap.self) {
      XCTAssertEqual($0.canManageHousehold, true)
      XCTAssertEqual($0.bots.map(\.id), ["archive", "garden", "household"])
      XCTAssertEqual($0.bots.map(\.activity), [.idle, .blocked, .working])
      XCTAssertEqual($0.bots.map(\.avatar?.mode), [.portrait, .geometric, .geometric])
      XCTAssertEqual($0.bots[0].avatar?.origin, "generated")
      XCTAssertEqual($0.bots[1].avatar?.drawnShape, .fox); XCTAssertEqual($0.bots[1].ownerId, "local-one")
      XCTAssertEqual($0.bots[2].avatar?.drawnShape, .pebble); XCTAssertEqual($0.bots[2].avatar?.eyeSpacing, 1.2)
      XCTAssertEqual($0.household.count, 2); XCTAssertNotNil($0.user.picture); XCTAssertNil($0.csrfToken)
      XCTAssertEqual($0.preferences.notifications?.batchMinutes, 15); XCTAssertEqual($0.preferences.sections.first?.botIds, ["household", "garden"])
      XCTAssertEqual($0[capability: .avatarMetadata]?.supported, false)
      XCTAssertEqual($0[capability: .liveVoice]?.supported, true)
      XCTAssertEqual($0[capability: .imageGeneration]?.supported, true); XCTAssertNil($0[capability: .imageGeneration]?.reason)
      XCTAssertEqual(Set($0.capabilities.keys), Set(CapabilityKey.allCases.map(\.rawValue)), "CapabilityKey must list exactly the names the server reports")
      XCTAssertTrue($0.connection.connected); XCTAssertEqual($0.connection.code, "ready")
      XCTAssertFalse($0.servedFromCache)
      XCTAssertEqual($0.preferences.pinnedAssistants($0.bots).map(\.id), $0.preferences.favorites)
      XCTAssertEqual($0.nativeApp, NativeAppInfo(latestBuild: 12, updateUrl: "https://testflight.apple.com/join/CONTRACT"))
      XCTAssertEqual(AppUpdate.evaluate($0.nativeApp, installedBuild: 11), .available(URL(string: "https://testflight.apple.com/join/CONTRACT")!))
    },
    "bot-avatar": check(AvatarConfig.self) {
      XCTAssertEqual($0.shape, .pebble); XCTAssertEqual($0.accessory, .glasses)
      XCTAssertEqual($0.finish, .duotone); XCTAssertEqual($0.accentColor, "#38D6C4")
      XCTAssertEqual($0.pattern, .blush); XCTAssertEqual($0.mouth, .smile)
      XCTAssertEqual($0.eyeColor, "#FFF9EE"); XCTAssertEqual($0.headwear, .sprout)
      XCTAssertEqual($0.eyewear, .glasses); XCTAssertEqual($0.flair, .sparkles)
      XCTAssertEqual($0.vibe, .lively)
    },
    "bot-avatar-wisp": check(AvatarConfig.self) {
      XCTAssertEqual($0.mode, .wisp); XCTAssertEqual($0.variant, .loop)
      XCTAssertEqual($0.color, "#D97757"); XCTAssertEqual($0.inkColor, "#282C27")
      XCTAssertEqual($0.strokeStyle, .tapered); XCTAssertEqual($0.coreStyle, .solid)
      XCTAssertEqual($0.seed, 42); XCTAssertEqual($0.effectiveWispEyes, .spark)
      XCTAssertEqual($0.vibe, .calm); XCTAssertNil($0.shape)
    },
    "bot-create": check(Bot.self) {
      XCTAssertEqual($0.id, "pantry"); XCTAssertEqual($0.harness, "claude-code"); XCTAssertFalse($0.shared); XCTAssertEqual($0.ownerId, "local-one")
    },
    "bot-detail": check(Bot.self) {
      XCTAssertEqual($0.id, "household"); XCTAssertEqual($0.harness, "claude-code")
      XCTAssertEqual($0.availableMcpServers, ["calendar"]); XCTAssertEqual($0.enabledMcpServers, ["calendar"])
      XCTAssertEqual($0.voice, "sage")
      XCTAssertEqual($0.fallbacks?.targets.first, FallbackTarget(harness: "opencode", provider: "openrouter",
        model: "deepseek/deepseek-v4.1-flash", credentialId: "cred-openrouter"))
      XCTAssertEqual($0.fallbackCount, 0)
      XCTAssertNotNil($0.fallbackDefault)
      XCTAssertNil($0.fallbackDefault?.choice)
    },
    "bot-draft": check(SavedDraft?.self) { XCTAssertEqual($0?.text, "Add basil"); XCTAssertEqual($0?.revision, 2); XCTAssertEqual($0?.reason, "edit") },
    "bot-draft-conflict": check(DraftConflict.self) { XCTAssertEqual($0.draft.revision, 2); XCTAssertEqual($0.draft.sentRevision, 1) },
    "bot-draft-save": check(SavedDraft.self) { XCTAssertEqual($0.attachments.first?.id, "pantry.signature"); XCTAssertEqual($0.revision, 2) },
    "bot-files": check(EarlierFiles.self) {
      XCTAssertEqual($0.messages.map(\.id), ["message-user"]); XCTAssertEqual($0.messages.first?.files?.first?.id, "pantry.signature")
    },
    "bot-inference": check(InferenceSettings.self) {
      XCTAssertEqual($0.reasoning, "none"); XCTAssertEqual($0.speed, "normal")
      XCTAssertEqual($0.options?.reasoning, ["none", "low", "medium", "high"])
      XCTAssertEqual($0.options?.defaultReasoning, "medium")
    },
    "bot-inference-save": check(InferenceSettings.self) {
      XCTAssertEqual($0.reasoning, "high"); XCTAssertEqual($0.speed, "normal")
    },
    "bot-presence": check(EmptyResponse.self) { XCTAssertEqual($0.ok, true) },
    "bot-read-position": check(ReadPosition.self) { XCTAssertEqual($0.messageId, "message-assistant"); XCTAssertEqual($0.scrollTop, 240.5) },
    "bot-skills": check([CapabilityItem].self) {
      XCTAssertEqual($0.first?.id, "meal-planning"); XCTAssertEqual($0.first?.enabled, true)
    },
    "bot-update": check(Bot.self) {
      XCTAssertEqual($0.enabledMcpServers, ["calendar"]); XCTAssertEqual($0.activity, .idle); XCTAssertEqual($0.harness, "claude-code")
    },
    "bot-upload": check(FileRef.self) { XCTAssertEqual($0.mime, "text/plain"); XCTAssertNotNil($0.size) },
    "bot-upload-chunk": check(UploadReceipt.self) { XCTAssertEqual($0.offset, 1_048_576); XCTAssertNil($0.file) },
    "bot-upload-complete": check(UploadReceipt.self) {
      XCTAssertEqual($0.offset, 1_048_579); XCTAssertEqual($0.file?.size, $0.offset)
    },
    "bot-voice": check(VoiceChoiceResponse.self) { XCTAssertEqual($0.voice, "sage") },
    "card-state": check(ReplyCardState.self) { XCTAssertEqual($0.checkedIds, ["milk"]) },
    "card-state-save": check(ReplyCardState.self) { XCTAssertEqual($0.checkedIds, ["milk"]); XCTAssertTrue($0.notes.isEmpty) },
    "brain-dump": check(Receipt.self) {
      let request = try XCTUnwrap(BrainDumpRequest(notes: "  Plan a trip.\nCall the vet. ", requestId: $0.requestId))
      XCTAssertTrue($0.admitted)
      XCTAssertEqual(request.text, $0.text)
    },
    "channel-create": check(ChannelCreated.self, request: "POST /api/channels") {
      XCTAssertEqual($0.bot.id, $0.channel.botId)
      XCTAssertEqual($0.bot.ownerId, $0.channel.ownerId)
      XCTAssertFalse($0.bot.shared)
      XCTAssertEqual($0.channel.description, "Plan visits to public gardens.")
    },
    "channels": check(ChannelsResponse.self) {
      let channel = try XCTUnwrap($0.channels.first)
      XCTAssertEqual(channel.botId, "trips"); XCTAssertEqual(channel.parentBotId, "garden")
      XCTAssertEqual(channel.ownerId, "local-one"); XCTAssertEqual(channel.topic, "Trips")
      XCTAssertEqual(channel.name, "#Trips"); XCTAssertNotNil(ServerDate.parse(channel.createdAt))
    },
    "computer": check(ComputerStatus.self) {
      XCTAssertTrue($0.available); XCTAssertEqual($0.running, true); XCTAssertEqual($0.control.kind, "bot")
      XCTAssertEqual($0.detail, "Garden is using the computer")
    },
    "computer-control": check(ComputerStatus.self) {
      XCTAssertTrue($0.available); XCTAssertEqual($0.control.kind, "human"); XCTAssertEqual($0.control.mine, true)
      XCTAssertEqual($0.control.viewerId, "viewer_contractFixture01")
    },
    "computer-desktop": check(DesktopTicket.self) {
      XCTAssertTrue($0.path.hasPrefix("/api/computer/desktop/ws?ticket="))
      XCTAssertEqual($0.viewerId, "viewer_contractFixture01")
      XCTAssertNotNil(ServerDate.parse($0.expiresAt))
    },
    "computer-handoff": check(ComputerHandoffResult.self) { XCTAssertEqual($0.status, "ok") },
    "confirmation-decide": check(ConfirmationEnvelope.self) {
      XCTAssertEqual($0.confirmation.status, "approved"); XCTAssertEqual($0.confirmation.botId, "household")
    },
    "confirmations": check(ConfirmationsResponse.self) {
      let item = try XCTUnwrap($0.confirmations.first)
      XCTAssertEqual(item.botId, "household"); XCTAssertEqual(item.botName, "Household")
      XCTAssertEqual(item.kind, "send_email"); XCTAssertEqual(item.kindLabel, "Send email")
      XCTAssertEqual(item.title, "Send grocery order email"); XCTAssertEqual(item.target, "orders@coop.example.test")
      XCTAssertEqual(item.fields?.count, 2); XCTAssertEqual(item.status, "pending")
    },
    "connection-retry": check(RuntimeStatus.self) { XCTAssertTrue($0.connected); XCTAssertEqual($0.code, "ready") },
    "conversation": check(Conversation.self) {
      XCTAssertEqual($0.messages.first?.sender?.name, "Local member one")
      XCTAssertEqual($0.activity.state, .blocked); XCTAssertNotNil($0.activity.runId)
      XCTAssertEqual($0.attention?.compactMap(\.secure).filter(\.supported).count, 3)
      XCTAssertEqual($0.attention?.first?.questions?.first?.options, ["Market", "Co-op"])
      let extras = try XCTUnwrap($0.attention?.first?.questions?.last)
      XCTAssertEqual(extras.multiple, true); XCTAssertEqual(extras.options?.first, "Basil (Recommended)")
      XCTAssertEqual(extras.recommended, 0)
      XCTAssertEqual($0.messages.filter { $0.steered == true }.map(\.id), ["message-steer"])
      XCTAssertEqual($0.toolCalls?.map(\.id), ["call-search", "call-calendar"])
      XCTAssertEqual(
        $0.presentationTurns.flatMap(\.activityGroups).flatMap(\.messages).compactMap(\.toolCall).map(\.id),
        ["call-search", "call-search", "call-calendar", "call-search"]
      )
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
    "conversation-compact": check(Conversation.self, request: "GET /api/bots/household/conversation?compactTools=1&livePreviews=1") {
      // A settled call's long result arrives as a preview the folded receipt still reads, and a live one stays whole.
      let preview = try XCTUnwrap($0.messages.first { $0.id == "message-tool" }?.toolCall)
      XCTAssertEqual(preview.compacted, true)
      XCTAssertEqual(ActionReceiptView.receiptLabel(for: preview), "Tool reported success")
      XCTAssertTrue(preview.result?.hasSuffix("…\"}") == true)
      XCTAssertNil($0.messages.first { $0.id.hasSuffix("-call-calendar") }?.toolCall?.compacted)
    },
    "deliverables": check(DeliverablesResponse.self, request: "GET /api" + OutputFilter().path) {
      XCTAssertEqual(Set($0.items.compactMap(\.card?.type)), ["email", "event", "checklist", "itinerary"])
      XCTAssertEqual($0.items.first { $0.kind == "view" }?.inlineDoc?.html, "<p>$45</p>")
      XCTAssertTrue(ReplyCards.valid(ReplyCardDocument(version: 1, cards: $0.items.compactMap(\.card))))
      XCTAssertEqual($0.items.last?.file?.id, "plan.signature")
      XCTAssertEqual($0.items.last?.file?.mime, "application/pdf")
    },
    "deliverables-filtered": check(DeliverablesResponse.self,
      request: "GET /api" + OutputFilter(kind: .card, botId: "garden", query: " Itinerary ").path) {
      XCTAssertEqual($0.items.map(\.typeLabel), ["Itinerary"])
      XCTAssertEqual($0.items.first?.messageId, "garden-reply")
      XCTAssertEqual($0.items.first?.card?.items?.first?.title, "Botanical garden")
    },
    "device-activity": check(EmptyResponse.self) { XCTAssertEqual($0.ok, true) },
    "group-archive": check(GroupArchiveResponse.self) { XCTAssertTrue($0.archived) },
    "group-context": check(GroupContextSaved.self) {
      XCTAssertEqual($0.context, GroupContext(purpose: "Plan the week's dinners.", notes: "No mushrooms.", routing: "lead", lead_member_id: "garden"))
    },
    "group-create": check(GroupCreated.self) {
      XCTAssertEqual($0.room.name, "Weekend crew"); XCTAssertEqual($0.room.members.map(\.display_name), ["Household", "Garden"])
    },
    "group-log": check(GroupPage.self) {
      XCTAssertEqual($0.events.map(\.seq), [1, 2])
      XCTAssertEqual($0.events.last?.payload.text, "Plan dinners together")
      XCTAssertNotNil($0.events.last?.payload.thread_id)
      XCTAssertEqual($0.events.last?.sender?.id, "local-one")
      XCTAssertFalse($0.has_more)
    },
    "group-log-state": check(GroupPage.self) {
      XCTAssertEqual($0.events.map(\.seq), [1, 2]); XCTAssertEqual($0.state?.room.id, "room-dinner")
      XCTAssertEqual($0.state?.driver_status?.working, true)
      XCTAssertEqual($0.state?.context?.lead_member_id, "garden"); XCTAssertEqual($0.state?.driver_status?.member_activity?.count, 1)
    },
    "group-message": check(GroupAccepted.self) { XCTAssertTrue($0.accepted) },
    "group-state": check(GroupState.self) {
      XCTAssertEqual($0.driver_status?.working, true)
      XCTAssertEqual($0.driver_status?.blocked, false)
      XCTAssertEqual($0.driver_status?.max_rounds, 3)
      XCTAssertEqual($0.driver_status?.member_activity?.first?.member_id, "garden")
      XCTAssertEqual($0.driver_status?.member_activity?.first?.status, "running")
      XCTAssertEqual($0.context?.routing, "lead"); XCTAssertEqual($0.context?.notes, "No mushrooms.\nBudget is $120.")
    },
    "google": check(GoogleStatus.self) {
      XCTAssertTrue($0.configured); XCTAssertTrue($0.hasPersonalAssistant)
      XCTAssertEqual($0.services.map(\.service), ["calendar", "gmail"])
      XCTAssertEqual($0.services.last?.statusLabel, "Connected as one@gmail.example"); XCTAssertNotNil($0.services.last?.detail)
      XCTAssertNotNil($0.setup?.steps.compactMap(\.copy).first)
      XCTAssertNotNil($0.setup?.steps.compactMap(\.links).first?.first?.url)
    },
    "google-client-remove": check(GoogleStatus.self) { XCTAssertFalse($0.configured); XCTAssertNil($0.setup?.clientId); XCTAssertNotNil($0.message) },
    "google-client-save": check(GoogleStatus.self) { XCTAssertEqual($0.setup?.clientId, "1234-home.apps.googleusercontent.com") },
    "google-connect": check(GoogleConnectStart.self) { XCTAssertEqual(URL(string: $0.url)?.host, "accounts.google.com") },
    "google-disconnect": check(GoogleStatus.self) { XCTAssertEqual($0.services.map(\.status), ["not_connected", "not_connected"]) },
    "google-finish": check(GoogleStatus.self) { XCTAssertEqual($0.services.last?.status, "connected"); XCTAssertNotNil($0.message) },
    "group-stop": check([String: Int].self) { XCTAssertEqual($0["cancelled"], 1) },
    "group-update": check(GroupCreated.self) {
      XCTAssertEqual($0.room.id, "room-dinner"); XCTAssertEqual($0.room.name, "Dinner team"); XCTAssertEqual($0.room.members.count, 2)
    },
    "groups": check(GroupCatalog.self) {
      XCTAssertTrue($0.canSend); XCTAssertEqual($0.rooms.first?.members.count, 2)
      XCTAssertEqual($0.settings, true); XCTAssertEqual($0.routineDelivery, true)
    },
    "history": check(HistoryPage.self) {
      XCTAssertEqual($0.messages.first?.sender?.id, "local-one"); XCTAssertEqual($0.messages.count, 12); XCTAssertFalse($0.hasMore)
    },
    "integration-callback": check(IntegrationFlow.self) { XCTAssertEqual($0.kind, "redirect") },
    "integration-check": check(IntegrationConnection.self) {
      XCTAssertEqual($0.permissions.map(\.granted), [true, false, nil]); XCTAssertEqual($0.statusLabel, "Connected")
    },
    "integration-connect": check(IntegrationFlow.self) {
      XCTAssertEqual($0.userCode, "WXYZ-1234"); XCTAssertEqual($0.callbackInput, true); XCTAssertNotNil($0.expiresAt)
    },
    "integration-disconnect": check(IntegrationDisconnectResponse.self) { _ in },
    "integration-flow": check(IntegrationFlow.self) { XCTAssertEqual($0.flowId, "flow_a1b2c3d4e5f6g7h8i9j0") },
    "integration-flow-cancel": check(IntegrationFlow.self) { XCTAssertEqual($0.status, "cancelled") },
    "integration-mcp": check(CustomMcpResponse.self) { XCTAssertNil($0.flow) },
    "integrations": check(IntegrationCatalog.self) {
      XCTAssertTrue($0.canManage)
      XCTAssertEqual($0.connections.first?.owner, "WildBots")
      XCTAssertEqual($0.connections.first?.setup.first?.options?.first?.value, "primary")
      XCTAssertEqual($0.connections.first?.setup.first?.defaultValue, "primary")
      let key = $0.connections.first { $0.id == "key:openai" }
      XCTAssertEqual(key?.removal, "Remove household key")
      let warning = key?.removalPrompt { $0 == "garden" ? "Gardener" : "Home" }
      XCTAssertTrue(warning?.contains("Home, Gardener") == true)
      XCTAssertTrue(warning?.contains("host environment") == true)
    },
    "learning": check(LearningOverview.self, request: "GET /api" + LearningControls(botId: "household").path) {
      XCTAssertFalse($0.settings.autoApply)
      XCTAssertEqual($0.skills.map(\.slug), ["meal-planning"])
      XCTAssertEqual($0.skills.first?.status, "active")
      XCTAssertEqual($0.pending.map(\.name), ["meal-planning"])
      XCTAssertEqual($0.pending.first?.action, "update")
      XCTAssertEqual($0.pending.first?.targetLabel, "Skill")
    },
    "learning-approve": check(LearningDecisionResponse.self, request: "POST /api" + LearningControls(botId: "household").path + "/proposals/normalized-revision/approve") {
      XCTAssertEqual($0.revision.status, "applied")
      XCTAssertEqual($0.revision.name, "meal-planning")
    },
    "learning-reject": check(LearningDecisionResponse.self, request: "POST /api" + LearningControls(botId: "household").path + "/proposals/normalized-revision/reject") {
      XCTAssertEqual($0.revision.status, "rejected")
      XCTAssertEqual($0.revision.name, "meal-planning")
    },
    "learning-revisions": check(LearningRevisionList.self, request: "GET /api" + LearningControls(botId: "household").path + "/revisions") {
      XCTAssertGreaterThanOrEqual($0.revisions.count, 3)
      XCTAssertEqual($0.revisions.first?.name, "meal-planning")
    },
    "learning-settings": check(LearningSettings.self, request: "PUT /api" + LearningControls(botId: "household").path + "/settings") {
      XCTAssertFalse($0.autoApply)
      XCTAssertGreaterThan($0.skillCountBudget, 0)
    },
    "learning-undo": check(LearningDecisionResponse.self, request: "POST /api" + LearningControls(botId: "household").path + "/revisions/normalized-revision/undo") {
      XCTAssertEqual($0.revision.action, "undo")
      XCTAssertEqual($0.revision.status, "applied")
    },
    "live-activity": check(LiveActivityStatus.self) {
      XCTAssertTrue($0.available)
      let state: AssistantsActivityAttributes.ContentState = $0.state
      XCTAssertEqual(state.hero?.botId, "garden"); XCTAssertEqual(state.hero?.phase, .blocked)
      XCTAssertEqual(state.rows.map(\.phase), [.blocked, .working]); XCTAssertNil(state.rows[1].detail)
      XCTAssertEqual(state.updatedDate, Date(timeIntervalSince1970: 1790856000)); XCTAssertEqual(state.rows[0].color, "#FF9800")
      XCTAssertEqual(state.header(stale: false).text, "2 active"); XCTAssertEqual(state.header(stale: false).attention, " · 1 needs you")
      XCTAssertEqual(state.compactLabel(stale: false), "Input")
    },
    "live-activity-register": check(EmptyResponse.self) { XCTAssertEqual($0.ok, true) },
    "mac-devices": check(MacDeviceList.self) {
      XCTAssertTrue($0.available); XCTAssertEqual($0.summary, "1 Mac, offline")
      let mac = try XCTUnwrap($0.devices?.first)
      XCTAssertEqual(mac.id, "mac_contractFixtureDevice"); XCTAssertEqual(mac.name, "Household MacBook")
      XCTAssertEqual(mac.model, "Mac16,7"); XCTAssertEqual(mac.osVersion, "27.0.1"); XCTAssertEqual(mac.appVersion, "0.9")
      XCTAssertEqual(mac.availableVersion, "1.0")
      XCTAssertFalse(mac.online); XCTAssertNotNil(mac.lastSeenAt.flatMap(ServerDate.parse))
    },
    "memory": check(ProfileMemory.self) {
      XCTAssertEqual($0.owner, "WildBots")
      XCTAssertEqual($0.documents.map(\.target), ["memory", "user"])
      XCTAssertEqual($0.documents.first?.entries.count, 1)
    },
    "memory-delete": check(ProfileMemory.self) {
      XCTAssertEqual($0.owner, "WildBots")
      XCTAssertEqual($0.documents.first?.entries.count, 1)
      XCTAssertEqual($0.refresh?.state, "next_turn")
    },
    "memory-save": check(ProfileMemory.self) {
      XCTAssertEqual($0.owner, "WildBots")
      XCTAssertEqual($0.documents.first?.charLimit, 12000)
      XCTAssertEqual($0.documents.first?.entries.count, 2)
      XCTAssertEqual($0.refresh?.state, "next_turn")
    },
    "message-steer": check(Receipt.self) {
      XCTAssertEqual($0.status, "accepted"); XCTAssertEqual($0.steered, true); XCTAssertNotNil($0.runId)
    },
    "message-submit": check(Receipt.self) {
      XCTAssertEqual($0.status, "accepted"); XCTAssertEqual($0.turn, "started")
      XCTAssertTrue($0.messageId?.hasPrefix("harness-user-") == true)
    },
    "models": check(ModelCatalog.self) {
      XCTAssertEqual($0.harness, "claude-code"); XCTAssertEqual($0.credentialId, "cred-claude")
      XCTAssertEqual($0.providers.first?.matches("claude"), true)
      XCTAssertEqual($0.providers.first?.models.map(\.available), [true, false])
    },
    "native-routes": check(DirectRoutesResponse.self) {
      XCTAssertEqual($0.routes.map(\.kind), [.lan, .tailnet])
      XCTAssertEqual($0.routes.first?.url, URL(string: "https://127.0.0.1:3443"))
      XCTAssertEqual($0.routes.first?.certificateSha256, "q1Ue7mHzv1bS0n9yKXGJmWjv2sQxRZbL0dYc3Hc8V2E")
    },
    "preferences": check(Preferences.self) {
      XCTAssertEqual($0.presentation, "advanced"); XCTAssertEqual($0.startPage, "today"); XCTAssertEqual($0.notifications?.quietStart, "22:00")
    },
    "preferences-check-ins": check(Preferences.self) {
      XCTAssertEqual($0.mainBotId, "garden")
      XCTAssertEqual($0.checkIns, CheckInSettings(enabled: true, everyHours: 2, timezone: "America/Chicago", allowUnattendedActions: false))
    },
    "preferences-main": check(Preferences.self) {
      XCTAssertEqual($0.mainBotId, "garden")
    },
    "preferences-models": check(ModelFavorites.self) {
      XCTAssertEqual($0.modelFavorites, [ModelChoice(provider: "anthropic", model: "claude-sonnet")])
    },
    "preferences-morning-brief": check(Preferences.self) {
      XCTAssertEqual($0.mainBotId, "garden")
      XCTAssertEqual($0.morningBrief, MorningBriefSettings(enabled: true, timeOfDay: "07:30", timezone: "America/Chicago", allowUnattendedActions: false))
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
      XCTAssertEqual($0.methods.first?.capabilities?.imageInput, true)
      XCTAssertEqual($0.methods.first?.capabilities?.nativeImages, "image_generation")
      XCTAssertEqual($0.methods.first?.capabilities?.steering, true)
      XCTAssertEqual($0.methods.first?.capabilities?.resume, true)
      XCTAssertEqual($0.routing?.openaiConfigured, true)
      XCTAssertEqual($0.routing?.xaiConfigured, false)
      XCTAssertEqual($0.routing?.images, .preferNative)
      XCTAssertEqual($0.routing?.fallbacks, .serverDefault)
      XCTAssertNil($0.routing?.serverDefault.choice)
    },
    "provider-routing": check(HouseholdRouting.self, request: "PATCH /api/provider-accounts/routing") {
      XCTAssertEqual($0.images, .nativeOnly)
      XCTAssertEqual($0.fallbacks.targets.map(\.harness), ["opencode"])
      XCTAssertEqual($0.fallbacks.targets.first?.provider, "openrouter")
      XCTAssertEqual($0.fallbacks.targets.first?.credentialId, "router-household")
      XCTAssertEqual($0.fallbacks.targets.first?.model, "deepseek/deepseek-v4.1-flash-1214")
      XCTAssertNil($0.serverDefault.choice)
    },
    "provider-updates": check(ProviderUpdates.self, request: "GET /api/provider-accounts/updates") {
      XCTAssertEqual($0.available.map(\.harness), ["codex"])
      XCTAssertFalse($0.running)
      XCTAssertNil($0.batch)
    },
    "provider-updates-start": check(ProviderUpdates.self, request: "POST /api/provider-accounts/updates") {
      XCTAssertTrue($0.running)
      XCTAssertEqual($0.batch?.items.first?.harness, "codex")
      XCTAssertEqual($0.batch?.items.first?.state, .running)
    },
    "provider-update": check(ProviderUpdateResult.self) {
      XCTAssertEqual($0.message, "Updated Codex to v0.120.0.")
      XCTAssertEqual($0.method.harness, "codex")
      XCTAssertEqual($0.method.cliVersion, "0.120.0")
      XCTAssertEqual($0.method.update?.state, "succeeded")
      XCTAssertEqual($0.method.update?.updateAvailable, false)
    },
    "push-config": check(PushConfig.self) { XCTAssertTrue($0.available); XCTAssertEqual($0.environment, "sandbox") },
    "push-test": check(PushTestResponse.self) { XCTAssertTrue($0.ok); XCTAssertFalse($0.detail.isEmpty) },
    "queue": check(BotQueue.self) {
      XCTAssertEqual($0.items.count, 1)
      XCTAssertEqual($0.items.first?.text, "Also pick up olive oil")
      XCTAssertEqual($0.items.first?.senderId, "local-one")
      XCTAssertEqual($0.items.first?.priority, "normal")
      XCTAssertEqual($0.items.first?.attachments?.first?.id, "pantry.signature")
    },
    "conversation-failed": check(Conversation.self) {
      XCTAssertEqual($0.activity.state, .failed)
      XCTAssertEqual($0.activity.reference, "-cut-off")
    },
    "queue-paused": check(BotQueue.self) {
      XCTAssertEqual($0.paused, "interrupted")
      XCTAssertEqual($0.items.map(\.text), ["Restock rice"])
    },
    "queue-cancel": check(BotQueue.self) {
      XCTAssertEqual($0.items.count, 1)
      XCTAssertEqual($0.items.first?.text, "Also pick up extra-virgin olive oil")
    },
    "queue-edit": check(BotQueue.self) {
      XCTAssertEqual($0.items.count, 2)
      XCTAssertEqual($0.items.first?.text, "Also pick up extra-virgin olive oil")
      XCTAssertEqual($0.items.first?.editRevision, 2)
      XCTAssertEqual($0.items.last?.editRevision, 1)
    },
    "queue-reorder": check(BotQueue.self) {
      XCTAssertEqual($0.items.map(\.text), ["Grab sparkling water", "Also pick up extra-virgin olive oil"])
    },
    "queue-send-now": check(BotQueue.self) {
      XCTAssertEqual($0.items.first?.priority, "send_now")
      XCTAssertEqual($0.items.first?.text, "Grab sparkling water")
    },
    "routine-conflict": check([String: String].self) {
      XCTAssertEqual($0["code"], "routine_conflict")
      XCTAssertFalse(try XCTUnwrap($0["error"]).isEmpty)
    },
    "routine-create": check(Routine.self) {
      XCTAssertEqual($0.revision, 1)
      XCTAssertEqual($0.name, "Morning brief"); XCTAssertEqual($0.botId, "household")
      XCTAssertEqual($0.recipientIds, ["local-one", "local-two"]); XCTAssertEqual($0.roomIds, ["room-dinner"])
    },
    "routine-output": check(RoutineOutput.self) { XCTAssertEqual($0.messages.first?.role, "assistant"); XCTAssertFalse($0.previewOnly) },
    "routine-preview-weekly": check(SchedulePreview.self) { preview in
      XCTAssertEqual(RoutineSchedule(preview.schedule).label, "Every Sunday at 4:00 PM")
      XCTAssertEqual(preview.timezone, "America/Chicago")
      XCTAssertEqual(preview.nextRuns.suffix(2), ["2026-10-25T21:00:00.000Z", "2026-11-01T22:00:00.000Z"])
      let labels = preview.nextRuns.map { preview.runLabel($0, locale: Locale(identifier: "en_US")) }
      XCTAssertEqual(labels.filter { $0.contains("4:00:00\u{202F}PM") }.count, 5)
    },
    "routine-preview": check(SchedulePreview.self) { XCTAssertEqual($0.timezone, "Pacific/Honolulu"); XCTAssertTrue($0.nextRuns.first?.contains("T17:00:00") == true); XCTAssertEqual($0.nextRuns.count, 5) },
    "routine-results": check([RoutineResultRow].self) { XCTAssertEqual($0.first?.preview, "Five dinners and a grocery list."); XCTAssertEqual($0.first?.failedRooms?.map(\.id), ["room-dinner"]) },
    "routine-run": check(RoutineRunReceipt.self) { XCTAssertEqual($0.status, "accepted"); XCTAssertEqual($0.botId, "household"); XCTAssertFalse($0.requestId.isEmpty) },
    "routine-run-receipt": check(RoutineRunReceipt.self) { XCTAssertEqual($0.status, "completed"); XCTAssertNotNil($0.finishedAt); XCTAssertEqual($0.botId, "household") },
    "routine-runs": check(RoutineRunPage.self) {
      XCTAssertEqual($0.unavailable, [])
      XCTAssertEqual($0.runs.count, 1)
      XCTAssertEqual($0.runs.first?.routineName, "Morning brief")
      XCTAssertEqual($0.runs.first?.status, .succeeded)
      XCTAssertEqual($0.runs.first?.failedRooms.map(\.id), ["room-dinner"])
    },
    "lists": check(HouseholdListsResponse.self) {
      let items = try XCTUnwrap($0.lists.first?.items)
      XCTAssertEqual(items.map(\.text), ["Paper towels", "Coffee", "Batteries"])
      XCTAssertEqual(items[1].checked?.by.name, "Household for Local member two")
      XCTAssertNil(items[2].checked)
    },
    "list-create": check(HouseholdListResponse.self) { XCTAssertEqual($0.list.name, "Costco") },
    "list-add": check(AddedListItems.self) { XCTAssertEqual($0.added, 3); XCTAssertEqual($0.list.waiting, 3) },
    "list-check": check(HouseholdListResponse.self) { XCTAssertNotNil($0.list.items.first?.checked) },
    "list-remove": check(HouseholdListResponse.self) { XCTAssertEqual($0.list.items.count, 2) },
    "list-items-restore": check(HouseholdListResponse.self) { XCTAssertEqual($0.list.items.count, 3) },
    "list-clear": check(ClearedList.self) { XCTAssertEqual($0.cleared.count, 2); XCTAssertEqual($0.list.items.map(\.text), ["Batteries"]) },
    "list-delete": check(EmptyResponse.self) { XCTAssertEqual($0.ok, true) },
    "list-restore": check(HouseholdListResponse.self) { XCTAssertEqual($0.list.name, "Costco") },
    "reminders": check(ReminderList.self) {
      XCTAssertEqual($0.you, "local-one"); XCTAssertEqual($0.members.map(\.id), ["local-one", "local-two"])
      XCTAssertEqual($0.reminders.map(\.text), ["Move the sprinkler", "Bring in the mail"])
      XCTAssertEqual($0.reminders.last?.recipient.id, "local-two")
    },
    "reminder-create": check(ReminderResponse.self) { XCTAssertEqual($0.reminder.state, "scheduled") },
    "reminder-snooze": check(ReminderResponse.self) { XCTAssertEqual($0.reminder.at, "2026-10-02T23:00:00.000Z") },
    "reminder-done": check(ReminderResponse.self) { XCTAssertEqual($0.reminder.state, "done") },
    "reminder-cancel": check(ReminderResponse.self) { XCTAssertEqual($0.reminder.state, "cancelled") },
    "reminder-restore": check(ReminderResponse.self) { XCTAssertEqual($0.reminder.state, "scheduled") },
    "routine-save": check(Routine.self) {
      XCTAssertEqual($0.revision, 2)
      XCTAssertEqual($0.recipientIds, ["local-one", "local-two"]); XCTAssertEqual($0.roomIds, ["room-dinner"])
      XCTAssertEqual($0.timezone, "America/Chicago")
      XCTAssertEqual($0.quietHours, RoutineQuietHours(start: "22:00", end: "07:00"))
      XCTAssertEqual($0.missedPolicy, "skip")
      XCTAssertEqual($0.allowUnattendedActions, true)
    },
    "routine-stop": check(StopRunResponse.self) { XCTAssertFalse($0.stopped) },
    "routine-templates": check([RoutineTemplate].self) { XCTAssertEqual($0.map(\.id), ["upkeep", "meals", "school"]) },
    "routines": check([Routine].self) {
      XCTAssertEqual($0.map(\.name), ["Watering reminder", "Morning brief"])
      let garden = try XCTUnwrap($0.first)
      let morning = try XCTUnwrap($0.last)
      let body = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(morning)) as? [String: Any])
      XCTAssertEqual(body["revision"] as? Int, 2)
      XCTAssertEqual(morning.recipientIds, ["local-one", "local-two"])
      XCTAssertEqual(morning.roomIds, ["room-dinner"]); XCTAssertEqual(garden.roomIds, [])
      XCTAssertEqual(morning.timezone, "America/Chicago")
      XCTAssertEqual(morning.quietHours, RoutineQuietHours(start: "22:00", end: "07:00"))
      XCTAssertEqual(morning.missedPolicy, "skip")
      XCTAssertNil(garden.quietHours)
    },
    "saved-replies": check([SavedReplyID].self) {
      XCTAssertEqual($0.map(\.messageId), ["message-assistant"])
      XCTAssertFalse($0.first?.id.isEmpty ?? true)
    },
    "saved": check([SavedItem].self) { XCTAssertEqual($0.map(\.kind), ["routine", "session"]) },
    "saved-routine": check(SavedItem.self) { XCTAssertEqual($0.kind, "routine"); XCTAssertNotNil($0.routineId); XCTAssertNotNil($0.resultId) },
    "saved-session": check(SavedItem.self) { XCTAssertEqual($0.messageId, "message-assistant"); XCTAssertEqual($0.offset, 0) },
    "search": check(SearchResponse.self) {
      XCTAssertNotNil($0.hits.first?.seq)
      XCTAssertNotNil($0.hits.first(where: { $0.routineId != nil })?.updatedAt)
      XCTAssertTrue($0.hits.contains(where: { $0.routineId == nil && $0.messageId != nil }))
      XCTAssertTrue($0.hits.contains(where: { $0.routineId != nil && $0.resultId != nil }))
      XCTAssertEqual($0.unavailableBots, ["archive"])
    },
    "submission": check(Receipt.self) {
      XCTAssertEqual($0.status, "accepted"); XCTAssertEqual($0.turn, "started")
      XCTAssertNotNil($0.runId); XCTAssertEqual($0.text, "Plan five dinners")
    },
    "talk-ask": check(TalkAnswer.self) {
      XCTAssertEqual($0.state, .done); XCTAssertEqual($0.text, "We have basil and tomatoes ready.")
    },
    "talk-session": check(TalkSession.self) {
      XCTAssertEqual($0.clientSecret, "ek_contract_fixture"); XCTAssertEqual($0.model, "gpt-realtime")
      XCTAssertEqual($0.voice, "sage"); XCTAssertEqual($0.provider, "openai")
    },
    "task-create": check(TrackedTaskResponse.self) {
      XCTAssertEqual($0.task.title, "Inventory pantry"); XCTAssertEqual($0.task.revision, 1)
    },
    "task-follow-up": check(TrackedTaskResponse.self) {
      XCTAssertEqual($0.task.revision, 3)
      XCTAssertEqual($0.task.followUpAt, "2026-10-02T14:30:00.000Z")
      XCTAssertEqual($0.task.status, "ready_for_review")
    },
    "task-resume": check(TrackedTaskResponse.self) {
      XCTAssertEqual($0.task.revision, 5)
      XCTAssertEqual($0.task.status, "working"); XCTAssertEqual($0.task.label, "Open")
      XCTAssertEqual($0.task.delivery, "accepted")
    },
    "task-update": check(TrackedTaskResponse.self) {
      XCTAssertEqual($0.task.revision, 4)
      XCTAssertEqual($0.task.status, "done"); XCTAssertEqual($0.task.botId, "household")
    },
    "tasks": check(TrackedTaskList.self) {
      let task = try XCTUnwrap($0.tasks.first)
      XCTAssertEqual(task.revision, 3); XCTAssertEqual(task.followUpAt, "2026-10-02T14:30:00.000Z")
      XCTAssertEqual(task.replyLabel, "Request changes")
      XCTAssertEqual(task.botId, "household"); XCTAssertEqual(task.botName, "Household")
      XCTAssertEqual(task.title, "Compare grocery prices"); XCTAssertEqual(task.notes, "Check Market and Co-op weekly ads.")
      XCTAssertEqual(task.summary, "Co-op is $14 cheaper this week."); XCTAssertEqual(task.status, "ready_for_review")
    },
    "tool-call": check(ToolCall.self, request: "GET /api/bots/household/tool-calls/call-search?messageId=message-tool") {
      XCTAssertEqual($0.id, "call-search"); XCTAssertNil($0.compacted)
      XCTAssertEqual($0.result?.hasPrefix(#"{"ok":true,"url":"https://recipes.example.test","snippet":"#), true)
      XCTAssertGreaterThan($0.result?.count ?? 0, 512)
    },
    "today": check(TodayOverview.self) { overview in
      XCTAssertEqual(overview.taskCounts?.open, 0); XCTAssertEqual(overview.taskCounts?.completed, 0)
      XCTAssertEqual(overview.taskCounts?.due, 0); XCTAssertEqual(overview.taskCounts?.decisions, 0)
      XCTAssertNil(overview.nextTaskOffset)
      XCTAssertEqual(overview.items.map(\.botId), ["archive", "garden", "household"])
      XCTAssertNotNil(overview.items[0].error); XCTAssertEqual(overview.unavailableBots, ["archive"])
      XCTAssertTrue(overview.recentMessage(overview.items[2])?.id.hasPrefix("routine-run-") == true)
      XCTAssertTrue(overview.events.contains(where: { $0.routineId != nil }))
      // Reply titles from the turn engine read as the reply itself; a routine keeps its own name.
      XCTAssertEqual(overview.events.map(EventCopy.headline), [
        "Updated the five dinners for this week.", "Checked the raised beds.", "We have basil and tomatoes ready.",
        "Morning brief: Five dinners and a grocery list.",
        "Dinner plan ready: Five dinners and a grocery list.",
      ])
      let drafts = try XCTUnwrap(overview.readyDrafts)
      XCTAssertEqual(drafts.map(\.card.type), ["email", "event"])
      let email = try XCTUnwrap(drafts.first)
      XCTAssertEqual(email.id, TodayReadyDraft.ID(botId: "garden", messageId: "garden-draft-1", cardId: "pickup2__revises__pickup"))
      let changes = try XCTUnwrap(email.revisions[DraftDiff.key(email.messageId, email.card.id)]?.changes)
      XCTAssertTrue(changes.body.contains(DiffPart(kind: .removed, text: "Friday?")))
      XCTAssertTrue(changes.body.contains(DiffPart(kind: .added, text: "Saturday?")))
      XCTAssertEqual(drafts.last?.card.start, "2026-10-03T10:00:00-05:00")
      XCTAssertEqual(overview.upcoming?.count, 1)
      XCTAssertEqual(overview.frontier, "5"); XCTAssertFalse(overview.hasMore)
    },
    "today-reviewed": check(EmptyResponse.self) { XCTAssertEqual($0.ok, true) },
    "today-seen": check([String: Bool].self) { XCTAssertEqual($0["ok"], true) },
    "usage-accounts": check(UsageOverview.self) {
      XCTAssertEqual($0.accounts.map(\.provider), ["openai-codex"]); XCTAssertEqual($0.unavailableBots, [])
      XCTAssertEqual($0.accounts[0].plan, "Household Codex"); XCTAssertEqual($0.accounts[0].title, "Household Codex")
      XCTAssertFalse($0.accounts[0].fallbackOnly)
      XCTAssertTrue($0.accounts[0].windows.isEmpty)
      XCTAssertEqual($0.accounts[0].details.first, "CLI sign-in \u{B7} Household")
    },
    "vault": check(ProfileVault.self) {
      XCTAssertEqual($0.owner, "WildBots")
      XCTAssertEqual($0.items.first?.hasOtp, true)
      XCTAssertEqual($0.sources.map(\.name), ["local"])
      XCTAssertEqual($0.secrets?.first?.name, "GROCER_API_KEY")
      XCTAssertNotNil($0.secrets?.first?.serverId)
    },
    "vault-login-add": check(AddedVaultLogin.self) { XCTAssertEqual($0.id, "vault_000000000001") },
    "vault-login-remove": check(RemovedVaultLogin.self) { XCTAssertTrue($0.removed) },
    "vault-login-update": check(AddedVaultLogin.self) { XCTAssertEqual($0.id, "vault_000000000001") },
    "vault-secret-add": check(AddedVaultSecret.self) { XCTAssertEqual($0.name, "GROCER_API_KEY") },
    "vault-secret-remove": check(RemovedVaultLogin.self) { XCTAssertTrue($0.removed) },
    "vault-secure-answer": check(SecureRequestResult.self) { XCTAssertEqual($0.status, "ok") },
    "voice-speak": check(VoicePlayback.self) {
      XCTAssertTrue($0.url.hasPrefix("/api/voice/audio/"))
      XCTAssertEqual($0.mime, "audio/mpeg")
      XCTAssertNotNil($0.expiresAt.flatMap(ServerDate.parse))
    },
    "voice-transcript": check(VoiceTranscript.self) { XCTAssertEqual($0.text, "Add basil to the list."); XCTAssertEqual($0.provider, "whisper") },
  ] }

  func testFailedTaskDeliveryAndRevisionBoundReply() throws {
    let data = Data(#"{"id":"t","botId":"ranch","title":"Fence","status":"working","revision":4,"delivery":"failed","deliverySender":"one"}"#.utf8)
    var task = try JSONDecoder().decode(TodayNativeTask.self, from: data)
    XCTAssertEqual(task.label, "Delivery failed")
    XCTAssertEqual(task.deliverySender, "one")
    XCTAssertNil(task.replyLabel)
    task.status = "needs_input"
    task.delivery = "accepted"
    XCTAssertEqual(task.replyLabel, "Reply")
    let change = TaskChange.reply("Use oak", revision: try XCTUnwrap(task.revision))
    let body = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(change)) as? [String: Any])
    XCTAssertEqual(body["revision"] as? Int, 4)
    XCTAssertEqual(body["status"] as? String, "working")
    XCTAssertEqual(body["notify"] as? Bool, true)
    XCTAssertEqual(body["feedback"] as? String, "Use oak")
    XCTAssertNil(body["notes"])
  }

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
    XCTAssertEqual(bootstrap.response.bots.map(\.activity), [.idle, .blocked, .unknown])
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
