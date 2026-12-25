import XCTest
@testable import AgentInterface

/// Cross-platform single-source-of-truth parity tests driven by `Vectors/single-source-parity.json`.
@MainActor final class SingleSourceParityTests: XCTestCase {
  private struct Vectors: Decodable {
    struct FormatBytesCase: Decodable { var name: String; var bytes: Int; var expected: String }
    struct AccountNameCase: Decodable { var provider: String; var expected: String }
    struct WindowSubtitleGroup: Decodable {
      struct Case: Decodable { var name: String; var resetsAt: String?; var detail: String?; var expected: String? }
      var now: String
      var cases: [Case]
    }
    struct VaultSafetyGroup: Decodable {
      struct StatusCase: Decodable { var status: Int; var expected: Bool }
      struct SecretKeyCase: Decodable { var backend: String?; var scope: String?; var name: String; var expected: String }
      var uncertainStatus: [StatusCase]
      var secretKeys: [SecretKeyCase]
    }
    struct MentionsGroup: Decodable {
      struct QueryCase: Decodable { var name: String; var text: String; var expected: String? }
      struct SuggestionCase: Decodable { var name: String; var query: String; var expected: [String] }
      var members: [GroupMember]
      var queries: [QueryCase]
      var suggestions: [SuggestionCase]
    }
    struct InlineUiGroup: Decodable {
      struct ParseCase: Decodable { var name: String; var source: String; var expectedTitle: String? }
      struct DraftCase: Decodable {
        var name: String
        var raw: String?
        var expected: String?
        var prefix: String?
        var repeatString: String?
        var repeatCount: Int?
        var expectedUtf16Length: Int?
        enum CodingKeys: String, CodingKey {
          case name, raw, expected, prefix, repeatCount, expectedUtf16Length
          case repeatString = "repeat"
        }
      }
      var parse: [ParseCase]
      var sanitizeDraft: [DraftCase]
    }
    struct ReplyCardsGroup: Decodable {
      struct ChecklistLengthCase: Decodable {
        var name: String; var prefix: String; var repeatString: String; var repeatCount: Int; var suffix: String; var valid: Bool
        enum CodingKeys: String, CodingKey {
          case name, prefix, repeatCount, suffix, valid
          case repeatString = "repeat"
        }
      }
      struct LinkCase: Decodable { var name: String; var raw: String; var valid: Bool; var cleaned: String? }
      struct EventLocationCase: Decodable {
        var name: String; var repeatString: String; var repeatCount: Int; var valid: Bool
        enum CodingKeys: String, CodingKey {
          case name, repeatCount, valid
          case repeatString = "repeat"
        }
      }
      var checklistLength: [ChecklistLengthCase]
      var links: [LinkCase]
      var eventLocationUtf16: [EventLocationCase]
    }
    struct DiscoveryGroup: Decodable {
      struct ReplyTitleCase: Decodable { var name: String; var markdown: String; var expected: String }
      struct ReceiptCase: Decodable {
        var name: String; var status: String; var result: String?; var error: String?
        var expectedLabel: String; var expectedText: String
      }
      struct BotTagCase: Decodable { var raw: String; var expected: String; var activityTitle: String }
      var replyTitle: [ReplyTitleCase]
      var receipt: [ReceiptCase]
      var withoutBotTag: [BotTagCase]
    }
    struct SectionNameGroup: Decodable {
      struct Existing: Decodable { var id: String; var name: String }
      struct Case: Decodable {
        var name: String; var input: String?; var repeatString: String?; var repeatCount: Int?
        var exceptId: String?; var valid: Bool; var normalized: String?
        enum CodingKeys: String, CodingKey {
          case name, input, repeatCount, exceptId, valid, normalized
          case repeatString = "repeat"
        }
      }
      var existing: [Existing]
      var cases: [Case]
    }
    struct CrashRedactionCase: Decodable { var name: String; var input: String; var stack: Bool; var expected: String }
    struct TalkVoicesGroup: Decodable {
      var openai: [String]
      var xai: [String]
      var defaultOpenai: String
      var defaultXai: String
    }

    var formatBytes: [FormatBytesCase]
    var accountNames: [AccountNameCase]
    var windowSubtitle: WindowSubtitleGroup
    var vaultSafety: VaultSafetyGroup
    var mentions: MentionsGroup
    var inlineUi: InlineUiGroup
    var replyCards: ReplyCardsGroup
    var discovery: DiscoveryGroup
    var sectionName: SectionNameGroup
    var crashRedaction: [CrashRedactionCase]
    var talkVoices: TalkVoicesGroup
  }

  private func loadVectors() throws -> Vectors {
    let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("Vectors/single-source-parity.json")
    return try JSONDecoder().decode(Vectors.self, from: Data(contentsOf: url))
  }

  func testFormatBytesMatchesUploadRulesAndWeb() throws {
    let vectors = try loadVectors()
    XCTAssertFalse(vectors.formatBytes.isEmpty)
    for item in vectors.formatBytes {
      XCTAssertEqual(UploadRules.formatBytes(item.bytes), item.expected, item.name)
      XCTAssertEqual(Artifacts.size(item.bytes), item.expected, item.name)
    }
  }

  func testAccountNamesAndWindowSubtitleMatchWeb() throws {
    let vectors = try loadVectors()
    for item in vectors.accountNames {
      XCTAssertEqual(AccountUsage.name(item.provider), item.expected, item.provider)
    }
    let now = try XCTUnwrap(ServerDate.parse(vectors.windowSubtitle.now))
    for item in vectors.windowSubtitle.cases {
      let actual = AccountUsage.windowSubtitle(
        resetsAt: item.resetsAt,
        detail: item.detail,
        now: now,
        locale: Locale(identifier: "en_US"),
        timeZone: TimeZone(identifier: "UTC")!
      )
      XCTAssertEqual(actual, item.expected, item.name)
    }
  }

  func testVaultSafetyUncertaintyAndSecretCompositeKey() throws {
    let vectors = try loadVectors()
    for item in vectors.vaultSafety.uncertainStatus {
      XCTAssertEqual(VaultSafety.uncertain(APIError(message: "status \(item.status)", status: item.status)), item.expected, "status \(item.status)")
    }
    for item in vectors.vaultSafety.secretKeys {
      let secret = VaultSecret(name: item.name, createdAt: "", updatedAt: "", scope: item.scope, backend: item.backend, canRemove: true)
      XCTAssertEqual(secret.id, item.expected)
    }
  }

  func testGroupMentionsMatchWebRules() throws {
    let vectors = try loadVectors()
    for item in vectors.mentions.queries {
      XCTAssertEqual(GroupMentions.query(in: item.text), item.expected, item.name)
    }
    for item in vectors.mentions.suggestions {
      XCTAssertEqual(GroupMentions.suggestions(for: item.query, members: vectors.mentions.members).map(\.handle), item.expected, item.name)
    }
  }

  func testInlineUiParseAndSanitizeDraft() throws {
    let vectors = try loadVectors()
    for item in vectors.inlineUi.parse {
      XCTAssertEqual(InlineDocument.parse(item.source)?.title, item.expectedTitle, item.name)
    }
    for item in vectors.inlineUi.sanitizeDraft {
      if let raw = item.raw {
        XCTAssertEqual(InlineDocument.sanitizeDraft(raw), item.expected, item.name)
      } else {
        let input = (item.prefix ?? "") + String(repeating: item.repeatString ?? "", count: item.repeatCount ?? 0)
        let sanitized = try XCTUnwrap(InlineDocument.sanitizeDraft(input), item.name)
        XCTAssertEqual(sanitized.utf16.count, item.expectedUtf16Length, item.name)
      }
    }
  }

  func testReplyCardsUtf16AndLinkParity() throws {
    let vectors = try loadVectors()
    for item in vectors.replyCards.checklistLength {
      let text = item.prefix + String(repeating: item.repeatString, count: item.repeatCount) + item.suffix
      let payload = try JSONSerialization.data(withJSONObject: [
        "version": 1,
        "cards": [[
          "id": "list",
          "type": "checklist",
          "title": "Tasks",
          "items": [["id": "i1", "text": text]],
        ]],
      ])
      let parsed = ReplyCards.parse("```agent-ui\n" + String(decoding: payload, as: UTF8.self) + "\n```").first?.cards
      if item.valid {
        let card = try XCTUnwrap(parsed?.first, item.name)
        XCTAssertEqual(card.items?.first?.text, JS.trim(text), item.name)
      } else {
        XCTAssertNil(parsed, item.name)
      }
    }
    for item in vectors.replyCards.links {
      XCTAssertEqual(ReplyCards.safeLink(item.raw), item.valid, item.name)
      XCTAssertEqual(ReplyCards.cleanedLink(item.raw), item.cleaned, item.name)
      let payload = try JSONSerialization.data(withJSONObject: [
        "version": 1,
        "cards": [[
          "id": "trip",
          "type": "itinerary",
          "title": "Trip",
          "items": [["id": "stop1", "title": "Stop", "url": item.raw]],
        ]],
      ])
      let parsed = ReplyCards.parse("```agent-ui\n" + String(decoding: payload, as: UTF8.self) + "\n```").first?.cards
      if item.valid {
        XCTAssertEqual(parsed?.first?.items?.first?.url, item.cleaned, item.name)
      } else {
        XCTAssertNil(parsed, item.name)
      }
    }
    for item in vectors.replyCards.eventLocationUtf16 {
      let location = String(repeating: item.repeatString, count: item.repeatCount)
      let payload = try JSONSerialization.data(withJSONObject: [
        "version": 1,
        "cards": [[
          "id": "ev",
          "type": "event",
          "title": "Dinner",
          "start": "2026-10-03T18:00:00Z",
          "location": location,
        ]],
      ])
      let parsed = ReplyCards.parse("```agent-ui\n" + String(decoding: payload, as: UTF8.self) + "\n```").first?.cards
      XCTAssertEqual(parsed != nil, item.valid, item.name)
    }
  }

  func testDiscoveryReplyTitleReceiptAndBotTag() throws {
    let vectors = try loadVectors()
    for item in vectors.discovery.replyTitle {
      XCTAssertEqual(DiscoveryView.replyTitle(item.markdown), item.expected, item.name)
    }
    for item in vectors.discovery.receipt {
      let call = ToolCall(id: "c1", name: "tool", status: item.status, result: item.result, error: item.error)
      XCTAssertEqual(ActionReceiptView.receiptLabel(for: call), item.expectedLabel, item.name)
      XCTAssertEqual(ActionReceiptView.receiptText(for: call), item.expectedText, item.name)
    }
    for item in vectors.discovery.withoutBotTag {
      XCTAssertEqual(EventCopy.withoutBotTag(item.raw), item.expected)
      XCTAssertEqual(HistoryMessageRow.activityTitle(item.raw), item.activityTitle)
    }
    // SearchHit.id distinguishes multiple hits in the same session.
    let first = try JSONDecoder().decode(SearchHit.self, from: Data(#"{"botId":"b","botName":"B","sessionId":"s","title":"T","snippet":"1","messageId":"m1"}"#.utf8))
    let second = try JSONDecoder().decode(SearchHit.self, from: Data(#"{"botId":"b","botName":"B","sessionId":"s","title":"T","snippet":"2","messageId":"m2"}"#.utf8))
    XCTAssertNotEqual(first.id, second.id)
  }

  func testHomeSectionNameValidation() throws {
    let vectors = try loadVectors()
    var prefs = Preferences()
    prefs.sections = vectors.sectionName.existing.map { BotSection(id: $0.id, name: $0.name, botIds: []) }
    for item in vectors.sectionName.cases {
      let input = item.input ?? String(repeating: item.repeatString ?? "", count: item.repeatCount ?? 0)
      let check = prefs.checkSectionName(input, exceptId: item.exceptId)
      if item.valid {
        XCTAssertEqual(check, .valid(item.normalized ?? ""), item.name)
      } else if case .valid = check {
        XCTFail("Expected invalid for \(item.name)")
      }
    }
  }

  func testCrashRedactionMatchesWithoutUrlQueries() throws {
    let vectors = try loadVectors()
    for item in vectors.crashRedaction where !item.stack {
      XCTAssertEqual(CrashReport.clean(item.input, limit: CrashReport.maxMessage), item.expected, item.name)
    }
  }

  func testTalkVoicesMatchWeb() throws {
    let vectors = try loadVectors()
    XCTAssertEqual(TalkVoice.all, vectors.talkVoices.openai)
    XCTAssertEqual(TalkVoice.grokAll, vectors.talkVoices.xai)
    XCTAssertEqual(TalkVoice.default, vectors.talkVoices.defaultOpenai)
    XCTAssertEqual(TalkVoice.grokDefault, vectors.talkVoices.defaultXai)
  }

  func testRoutineFieldsEncodeExplicitNullAndRoundTrip() throws {
    var routine = Routine.empty(botId: "ranch")
    routine.timezone = "America/Chicago"
    routine.quietHours = RoutineQuietHours(start: "22:00", end: "07:00")
    routine.missedPolicy = "run_once"
    let encoded = try JSONEncoder().encode(routine)
    let decoded = try JSONDecoder().decode(Routine.self, from: encoded)
    XCTAssertEqual(decoded.timezone, "America/Chicago")
    XCTAssertEqual(decoded.quietHours, RoutineQuietHours(start: "22:00", end: "07:00"))
    XCTAssertEqual(decoded.missedPolicy, "run_once")

    routine.timezone = nil
    routine.quietHours = nil
    routine.missedPolicy = nil
    let cleared = try JSONSerialization.jsonObject(with: JSONEncoder().encode(routine)) as? [String: Any]
    XCTAssertTrue(cleared?["timezone"] is NSNull)
    XCTAssertTrue(cleared?["quietHours"] is NSNull)
    XCTAssertTrue(cleared?["missedPolicy"] is NSNull)

    // A routine read from an older server saves without the key; a chosen value is sent.
    XCTAssertNil(cleared?["allowUnattendedActions"])
    routine.allowUnattendedActions = false
    let chosen = try JSONSerialization.jsonObject(with: JSONEncoder().encode(routine)) as? [String: Any]
    XCTAssertEqual(chosen?["allowUnattendedActions"] as? Bool, false)
  }

  func testAppBadgeCountsOpenChatConfirmations() throws {
    let store = AppStore()
    let bootJson = #"{"user":{"id":"one","name":"One","email":"one@example.test"},"household":[],"preferences":{"presentation":"simple","theme":"system","favorites":[],"sections":[],"followBots":[]},"bots":[{"id":"a","name":"A","model":"m","shared":true,"activity":"idle"}],"capabilities":{},"connection":{"connected":true},"csrfToken":null}"#
    store.bootstrap = try JSONDecoder().decode(Bootstrap.self, from: Data(bootJson.utf8))
    store.selectedBotId = "a"
    store.conversationShown("a", true)
    let emptyConvoJson = #"{"botId":"a","messages":[],"activity":{"state":"idle"},"files":[],"confirmations":[]}"#
    store.conversation = try JSONDecoder().decode(Conversation.self, from: Data(emptyConvoJson.utf8))
    XCTAssertEqual(store.badgeCount, 0)
    let convoJson = #"{"botId":"a","messages":[],"activity":{"state":"idle"},"files":[],"confirmations":[{"id":"c1","botId":"a","title":"Send email","summary":"To Bob","status":"pending"}]}"#
    store.conversation = try JSONDecoder().decode(Conversation.self, from: Data(convoJson.utf8))
    XCTAssertEqual(store.badgeCount, 1)
  }

  func testSharedConstantsStaySingleSource() {
    XCTAssertEqual(UploadRules.maxBytes, ShareImage.maxUploadBytes)
    XCTAssertEqual(VoiceController.maxVoiceBytes, SpeechController.maxVoiceBytes)
    XCTAssertEqual(InlineDocument.maxBytes, 100_000)
    XCTAssertFalse(Harness.supportsIsolatedCliLogin("antigravity"))
    XCTAssertFalse(Harness.supportsIsolatedCliLogin("pi"))
    XCTAssertTrue(Harness.supportsIsolatedCliLogin("codex"))
    XCTAssertTrue(Harness.supportsIsolatedCliLogin("claude-code"))
    XCTAssertTrue(Harness.supportsIsolatedCliLogin("grok"))
  }

  func testSharedLimitsMatchVectors() throws {
    let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("Vectors/limits.json")
    let expected = try JSONDecoder().decode([String: Int].self, from: Data(contentsOf: url))
    let actual: [String: Int] = [
      "accountLabelMax": Harness.maxAccountLabel,
      "botDescriptionMax": SettingsLimits.description,
      "botInstructionsMax": SettingsLimits.instructions,
      "botNameMax": SettingsLimits.name,
      "clientErrorMessageMax": CrashReport.maxMessage,
      "clientErrorReleaseMax": CrashReport.maxRelease,
      "clientErrorStackMax": CrashReport.maxStack,
      "diffCellLimit": DraftDiff.cellLimit,
      "groupDefaultMaxRounds": GroupLimits.defaultMaxRounds,
      "groupMaxRounds": GroupLimits.maxRounds,
      "groupMessageMax": GroupLimits.message,
      "groupNameMax": GroupLimits.name,
      "groupNotesBytesMax": GroupActivity.notesByteLimit,
      "groupPurposeMax": GroupActivity.purposeLimit,
      "inlineUiDraftMax": InlineDocument.maxDraftLength,
      "inlineUiMax": InlineDocument.maxBytes,
      "listItemsPerAdd": ListRules.itemsPerAdd,
      "listNameMax": ListRules.nameMax,
      "listTextMax": ListRules.textMax,
      "messageTextMax": AppStore.maxMessageLength,
      "modelFavoriteMax": ModelPickerRules.favoriteLimit,
      "reminderTextMax": ReminderRules.textMax,
      "replyCardFormAnswerMax": ReplyCardLimits.formAnswer,
      "replyCardNoteMax": ReplyCardLimits.note,
      "replyChipLimit": Artifacts.replyChipLimit,
      "routineNameMax": RoutineLimits.name,
      "routinePromptMax": RoutineLimits.prompt,
      "routineScheduleMax": RoutineLimits.schedule,
      "routineScriptMax": RoutineLimits.script,
      "searchQueryMax": DiscoveryView.queryLimit,
      "sectionMax": Preferences.sectionLimit,
      "sectionNameMax": Preferences.sectionNameLimit,
      "spokenTextMax": SpeechController.maxSpokenText,
      "talkHeardMax": TalkLoop.maxHeard,
      "taskFeedbackMax": TaskLimits.feedbackMax,
      "taskNotesMax": TaskLimits.notesMax,
      "taskTitleMax": TaskLimits.titleMax,
      "uploadAttachmentsMax": UploadRules.maxAttachments,
      "uploadBytesMax": UploadRules.maxBytes,
      "voiceBytesMax": SpeechController.maxVoiceBytes,
      "voiceRecordingSecondsMax": VoiceController.maxRecordingSeconds,
    ]
    XCTAssertEqual(actual, expected)
  }
}
