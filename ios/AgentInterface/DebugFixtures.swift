#if DEBUG
  import Foundation
  import CryptoKit
  import UIKit
  import UserNotifications

  /// UI test transport only. Shipping Release builds contain no fixture transport.
  /// Simulator results validate native interaction, not the server's harnesses or APNs execution.
  @MainActor enum DebugFixtures {
    /// Direct simulator captures can open a settings page without XCTest navigation.
    static var captureSettingsTab: String? {
      let environment = ProcessInfo.processInfo.environment
      guard environment["AGENT_INTERFACE_UI_FIXTURE"] == "1",
        let tab = environment["AGENT_INTERFACE_UI_CAPTURE_SETTINGS_TAB"], !tab.isEmpty else { return nil }
      return tab
    }
    /// Direct captures of the discovery tabs use the same synthetic transport.
    static var captureDiscoveryTab: String? {
      let environment = ProcessInfo.processInfo.environment
      guard environment["AGENT_INTERFACE_UI_FIXTURE"] == "1",
        let tab = environment["AGENT_INTERFACE_UI_CAPTURE_DISCOVERY_TAB"],
        ["search", "saved", "automations", "history"].contains(tab) else { return nil }
      return tab
    }
    static var captureConnectionPage: Bool {
      ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_FIXTURE"] == "1"
        && ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_CAPTURE_CONNECTION"] == "1"
    }
    static var captureNotificationsPage: Bool {
      ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_FIXTURE"] == "1"
        && ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_CAPTURE_NOTIFICATIONS"] == "1"
    }
    static var captureApplePage: Bool {
      ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_FIXTURE"] == "1"
        && ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_CAPTURE_APPLE"] == "1"
    }
    static var captureComputerPage: Bool {
      ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_FIXTURE"] == "1"
        && ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_CAPTURE_COMPUTER"] == "1"
    }
    static var capturePreferencesPage: Bool {
      let environment = ProcessInfo.processInfo.environment
      return environment["AGENT_INTERFACE_UI_FIXTURE"] == "1" && environment["AGENT_INTERFACE_UI_CAPTURE_PREFERENCES"] == "1"
    }
    /// Direct captures can open the Usage sheet without XCTest navigation.
    static var captureUsagePage: Bool {
      ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_FIXTURE"] == "1"
        && ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_CAPTURE_USAGE"] == "1"
    }
    static var captureGroupPage: Bool {
      let environment = ProcessInfo.processInfo.environment
      return environment["AGENT_INTERFACE_UI_FIXTURE"] == "1" && environment["AGENT_INTERFACE_UI_CAPTURE_GROUP"] == "1"
    }
    /// Test-only file selection. The normal importer stays unchanged without an explicit fixture.
    static func portraitUploadURL() throws -> URL? {
      let environment = ProcessInfo.processInfo.environment
      guard environment["AGENT_INTERFACE_UI_FIXTURE"] == "1",
        let encoded = environment["AGENT_INTERFACE_UI_DESIGN_UPLOAD"], let data = Data(base64Encoded: encoded) else { return nil }
      let url = FileManager.default.temporaryDirectory.appendingPathComponent("fixture-uploaded-portrait.png")
      try data.write(to: url, options: .atomic)
      return url
    }
    /// UI tests cannot press a Control Center control, so this stands in for Talk to assistant.
    static var talkControl: String? {
      let environment = ProcessInfo.processInfo.environment
      guard environment["AGENT_INTERFACE_UI_FIXTURE"] == "1" else { return nil }
      return environment["AGENT_INTERFACE_UI_TALK_CONTROL"]
    }
    static var captureSurvival: String? {
      let environment = ProcessInfo.processInfo.environment
      guard environment["AGENT_INTERFACE_UI_FIXTURE"] == "1" else { return nil }
      guard let mode = environment["AGENT_INTERFACE_UI_CAPTURE_SURVIVAL"], !mode.isEmpty else { return nil }
      return mode
    }
    static func configure(_ store: AppStore) async -> Bool {
      let environment = ProcessInfo.processInfo.environment
      if environment["AGENT_INTERFACE_UI_RESET"] == "1" {
        store.serverAddress.clear()
        store.host = ""
      }
      guard environment["AGENT_INTERFACE_UI_FIXTURE"] == "1" else { return false }
      // Increase Contrast for screenshots, which a UI test cannot switch on in Settings.
      if environment["AGENT_INTERFACE_UI_INCREASE_CONTRAST"] == "1" {
        for case let scene as UIWindowScene in UIApplication.shared.connectedScenes { scene.traitOverrides.accessibilityContrast = .high }
      }
      VoiceController.fixtureRecording = true
      TalkController.fixture = true
      let config = URLSessionConfiguration.ephemeral
      config.protocolClasses = [FixtureProtocol.self]
      let session = URLSession(configuration: config)
      let identifier = environment["AGENT_INTERFACE_UI_SCOPE"] ?? UUID().uuidString.lowercased()
      let client = APIClient(
        baseURL: URL(string: "https://\(identifier).native-fixture.invalid")!, session: session)
      client.token = "native-ui-fixture"
      store.api = client
      store.host = client.baseURL.absoluteString
      store.authConfig = AuthConfig(googleClientId: nil, localDevAuth: true, nativeAuthVersion: 1)
      if environment["AGENT_INTERFACE_UI_SHARE"] == "1",let root=ShareInbox.root {
        try? FileManager.default.createDirectory(at:root,withIntermediateDirectories:true)
        let scope=Data((client.baseURL.absoluteString + "|native-test").utf8).base64URLEncoded
        let capture=SharedCapture(id:UUID().uuidString,scope:scope,botId:"ranch",text:"https://example.invalid/shared-page",files:[],createdAt:Date())
        try? JSONEncoder().encode(capture).write(to:root.appendingPathComponent(capture.id + ".json"),options:.atomic)
      }
      // Seeded under the lock its requests take, so no request reads it half written.
      FixtureProtocol.lock.withLock {
        if let preferences = FixtureProtocol.designFixture?["preferences"] as? [String: Any] {
          FixtureProtocol.preferences.merge(preferences) { _, new in new }
        }
        if FixtureProtocol.designFixture?["screen"] as? String == "models" {
          for kind in ["skills"] {
            FixtureProtocol.designCatalogs[kind] = FixtureProtocol.designFixture?[kind] as? [[String: Any]] ?? []
          }
          if let inference = FixtureProtocol.designFixture?["inference"] as? [String: Any] {
            FixtureProtocol.inference = inference
          }
        }
        if let presentation = environment["AGENT_INTERFACE_UI_PRESENTATION"] {
          FixtureProtocol.preferences["presentation"] = presentation
        }
        if environment["AGENT_INTERFACE_UI_ROUTINE_CONFLICT"] == "1", !FixtureProtocol.routines.isEmpty {
          FixtureProtocol.routines[0]["revision"] = 1
        }
        if environment["AGENT_INTERFACE_UI_AUTOMATION"] == "1" {
          FixtureProtocol.automation = AutomationDebugFixture()
          FixtureProtocol.routines = [["id": "trial", "botId": "ranch", "name": "Morning brief trial",
            "prompt": "Inspect the pasture.", "schedule": "0 7 * * *", "enabled": false, "recipientIds": [],
            "provider": "openrouter", "model": "fixture-fast", "contextFrom": ["self"]]]
        }
        // The main assistant: "1" makes My assistant main with check-ins on, a check-in and a handoff in its chat;
        // "suggest" leaves it unchosen so home suggests one.
        if let main = environment["AGENT_INTERFACE_UI_MAIN"] {
          FixtureProtocol.routines = []
          // "switch" is "1" with the morning brief on and a second personal assistant to switch to.
          if main == "switch" {
            FixtureProtocol.preferences["morningBrief"] = ["enabled": true, "timeOfDay": "07:30", "timezone": "America/Chicago"]
            FixtureProtocol.createdBots = [["id": "helper", "name": "Errand helper", "model": "configured-model",
              "shared": false, "ownerId": "native-test", "activity": "idle"]]
          }
          if main == "1" || main == "switch" {
            FixtureProtocol.preferences["mainBotId"] = "personal"
            FixtureProtocol.preferences["checkIns"] = ["enabled": true, "everyHours": 2, "timezone": "America/Chicago", "allowUnattendedActions": false]
            FixtureProtocol.routines = [["id": "checkin", "botId": "personal", "name": "Check-ins", "prompt": "[WildBots check-in for member native-test]",
              "schedule": "every 120m", "enabled": true, "recipientIds": ["native-test"], "managed": "check-in"]]
            FixtureProtocol.messages = [
              ["id": "ask", "role": "user", "text": "Can the ranch hand fix the north gate Tuesday?", "sender": ["id": "native-test", "name": "Local test member"], "createdAt": "2026-11-08T14:00:00Z"],
              ["id": "handoff", "role": "assistant", "text": "", "toolName": "message_agent", "createdAt": "2026-11-08T14:00:05Z",
                "toolCall": ["id": "dm-1", "name": "message_agent", "status": "completed", "arguments": "{\"target\":\"ranch\",\"message\":\"Can you fix the north gate on Tuesday morning?\"}", "result": "Ranch hand: Tuesday at 9 works."]],
              ["id": "done", "role": "assistant", "text": "Ranch hand will fix the north gate Tuesday at 9.", "createdAt": "2026-11-08T14:01:00Z"],
              ["id": "check", "role": "assistant", "text": "Your 3 PM dentist moved to 4 PM, which overlaps soccer pickup. Want me to ask Ranch hand to cover pickup?",
                "origin": ["kind": "scheduled", "visibility": "conversation", "title": "Check-ins"], "createdAt": "2026-11-08T16:00:00Z"],
            ]
          }
        }
        // Assistants stopped for three different reasons, two of them pinned, for home.
        if environment["AGENT_INTERFACE_UI_STOPPED"] == "1" {
          FixtureProtocol.createdBots = [("bank", "Bank helper", "blocked"), ("garden", "Garden planner", "waiting"), ("cook", "Trail cook", "failed")].map { id, name, activity in
            ["id": id, "name": name, "model": "configured-model", "shared": true, "activity": activity]
          }
          FixtureProtocol.preferences["favorites"] = ["bank", "garden"]
        }
        if environment["AGENT_INTERFACE_UI_OUTPUTS_RETRY"] == "1" {
          FixtureProtocol.messages = [
            ["id": "ask", "role": "user", "text": "Plan our Saturday in Austin."],
            ["id": "check", "role": "assistant", "text": "Start at the botanical garden before the crowds arrive."],
          ]
        }
        if environment["AGENT_INTERFACE_UI_COORDINATION"] == "1" {
          FixtureProtocol.messages = [
            ["id": "cron", "role": "user", "text": "Scheduled job handoff: hay, water, and bunny check", "origin": ["kind": "scheduled", "visibility": "activity", "title": "Bunny care"]],
            ["id": "answer", "role": "assistant", "text": "Start with the bunnies, then choose one small task.\n\n- Top up hay.\n- Refresh water.", "origin": ["kind": "scheduled", "visibility": "conversation"]],
            ["id": "dm", "role": "user", "text": "Message from 🤖 Planner (@planner): Peppers are covered.", "origin": ["kind": "agent", "visibility": "activity", "name": "Planner"]],
            ["id": "dm-reply", "role": "assistant", "text": "Thanks, I will check the gate.", "origin": ["kind": "agent", "visibility": "activity", "name": "Planner"]],
            ["id": "dm-out", "role": "tool", "text": "", "toolCall": ["id": "dm-kitchen", "name": "message_agent", "status": "failed", "arguments": "{\"target\":\"kitchen\",\"message\":\"Peppers are covered.\"}", "error": "Kitchen companion is offline."]],
            ["id": "child", "role": "user", "text": "Hay and pellets are stocked.", "origin": ["kind": "subagent", "visibility": "activity", "title": "Supply check completed"]],
            ["id": "process", "role": "user", "text": "Inventory process exited successfully.", "origin": ["kind": "process", "visibility": "activity"]],
            ["id": "diagnostic", "role": "assistant", "text": "Internal delivery retry details.", "origin": ["kind": "diagnostic", "visibility": "activity"]],
          ]
        }
        if environment["AGENT_INTERFACE_UI_RECALL"] == "1" {
          // Two of this person's messages and one from another household member, for prompt recall.
          FixtureProtocol.messages = [
            ["id": "recall-1", "role": "user", "text": "Fixture first note: check the hay", "sender": ["id": "native-test", "name": "Local test member"]],
            ["id": "recall-1-reply", "role": "assistant", "text": "Hay is stocked."],
            ["id": "recall-other", "role": "user", "text": "Fixture note from someone else", "sender": ["id": "native-test-two", "name": "Second test member"]],
            ["id": "recall-2", "role": "user", "text": "Fixture second note: water the garden", "sender": ["id": "native-test", "name": "Local test member"]],
            ["id": "recall-2-reply", "role": "assistant", "text": "Garden watered."],
          ]
        }
        if environment["AGENT_INTERFACE_UI_UNKNOWN_SENDER"] == "1" {
          // A row saved without a sender, as the retired runtime saved some; this person's own sends name them.
          FixtureProtocol.messages = [
            ["id": "unknown-native", "role": "user", "text": "Fixture note from a native client"],
            ["id": "unknown-native-reply", "role": "assistant", "text": "Noted the native note."],
            ["id": "unknown-own", "role": "user", "text": "Fixture note from me", "sender": ["id": "native-test", "name": "Local test member"]],
            ["id": "unknown-own-reply", "role": "assistant", "text": "Noted your note."],
          ]
        }
        if environment["AGENT_INTERFACE_UI_GROUP"] == "1" {
          FixtureProtocol.groupRooms = [["room_id": "fixture-room", "name": "Supper planning", "members": [
            ["member_id": "ranch", "profile": "ranch", "handle": "ranch", "display_name": "Ranch hand"],
            ["member_id": "kitchen", "profile": "kitchen", "handle": "kitchen", "display_name": "Kitchen companion"]],
            "latest": ["text": "Brisket, if the smoker is free.", "at": "2026-10-31T10:00:00.000Z", "author": "Kitchen companion"]]]
          if environment["AGENT_INTERFACE_UI_PRIVATE_GROUP"] == "1" {
            var members = FixtureProtocol.groupRooms[0]["members"] as! [[String: Any]]
            members.append(["member_id": "personal", "profile": "personal", "handle": "personal", "display_name": "My assistant"])
            FixtureProtocol.groupRooms[0]["members"] = members
          }
          FixtureProtocol.groupEvents = [
            ["event_id": "group-1", "seq": 1, "kind": "message.user", "created_at": 1_790_000_000, "sender": ["id": "native-test-two", "name": "Second test member"],
             "payload": ["text": "What should we cook on Sunday?", "thread_id": "thread-1"]],
            ["event_id": "group-2", "seq": 2, "kind": "message.member", "created_at": 1_790_000_060, "actor": ["kind": "member", "id": "kitchen"],
             "payload": ["text": "Brisket, if the smoker is free.", "thread_id": "thread-1", "member_id": "kitchen"]],
          ]
          if environment["AGENT_INTERFACE_UI_GROUP_WORKING"] == "1" {
            // A routine's post, as the server writes one for `deliver: room:<id>`.
            FixtureProtocol.groupEvents.append(["event_id": "cron-post:1", "seq": 3, "kind": "message.user", "created_at": 1_790_000_120,
              "actor": ["kind": "user", "id": "cron:fixture-job", "display_name": "[bot:ranch] Morning brief"],
              "payload": ["text": "Fixture routine post: the smoker is free Sunday.", "thread_id": "cron-1"]])
          }
          if environment["AGENT_INTERFACE_UI_GROUP_INK"] == "1" {
            // The prose with colors of its own, in the person's bubble: a link, inline code and a checked box.
            FixtureProtocol.groupEvents.append(["event_id": "group-ink", "seq": FixtureProtocol.groupEvents.count + 1, "kind": "message.user",
              "created_at": 1_790_000_900, "sender": ["id": "native-test", "name": "Local test member"],
              "payload": ["text": "See [the plan](https://example.com/plan) and `gate 4`.\n\n- [x] Brisket ordered\n- [ ] Beans soaked", "thread_id": "thread-ink"]])
          }
          if environment["AGENT_INTERFACE_UI_GROUP_BUBBLES"] == "1" {
            // Every kind of speaker for the chat styles: a routine's post, the person's reply in a thread, an assistant's
            // reply holding a table, and the person's quote holding nested lists.
            let own: [String: Any] = ["id": "native-test", "name": "Local test member"]
            for (id, kind, extra, payload) in [
              ("cron-post:2", "message.user", ["actor": ["kind": "user", "id": "cron:fixture-job", "display_name": "[bot:ranch] Morning brief"]],
               ["text": "Fixture routine post: the smoker is free Sunday.", "thread_id": "cron-2"]),
              ("group-own-1", "message.user", ["sender": own], ["text": "I can light the smoker at six. Who brings the **rub**?", "thread_id": "thread-1"]),
              ("group-ranch-1", "message.member", ["actor": ["kind": "member", "id": "ranch"]],
               ["text": "Here is the plan so far:\n\n| Dish | Who |\n| --- | --- |\n| Brisket | Kitchen companion |\n| Beans | Ranch hand |\n\nI'll post a reminder Saturday.",
                "thread_id": "thread-1", "member_id": "ranch"]),
              ("group-own-2", "message.user", ["sender": own], ["text": "> - Gates\n>   - North\n>     - Width is fine.\n\nThen the trailer fits through.", "thread_id": "thread-2"]),
            ] as [(String, String, [String: Any], [String: Any])] {
              let seq = FixtureProtocol.groupEvents.count + 1
              FixtureProtocol.groupEvents.append(["event_id": id, "seq": seq, "kind": kind, "created_at": 1_790_000_000 + seq * 60, "payload": payload]
                .merging(extra) { current, _ in current })
            }
          }
          if environment["AGENT_INTERFACE_UI_LONG_GROUP"] == "1" {
            let own: [String: Any] = ["id": "native-test", "name": "Local test member"]
            FixtureProtocol.groupEvents = (1...30).map { i in
              let isUser = i.isMultiple(of: 2)
              let text = i == 30
                ? "Final group message 30."
                : "Group turn \(i).\n\n" + Array(repeating: "Synthetic group conversation line so the room scrolls across several screens.", count: 3).joined(separator: "\n\n")
              var event: [String: Any] = [
                "event_id": "group-ev-\(i)", "seq": i,
                "kind": isUser ? "message.user" : "message.member",
                "created_at": 1_790_000_000 + i * 60,
                "payload": isUser ? ["text": text, "thread_id": "thread-1"] : ["text": text, "thread_id": "thread-1", "member_id": "ranch"],
              ]
              if isUser { event["sender"] = own } else { event["actor"] = ["kind": "member", "id": "ranch"] }
              return event
            }
          }
        }
        if environment["AGENT_INTERFACE_UI_LONG_HISTORY"] == "1" {
          // Enough turns for three history pages, with replies tall enough to scroll.
          if let read = environment["AGENT_INTERFACE_UI_READ_THROUGH"] { FixtureProtocol.readPosition = ["messageId": read] }
          FixtureProtocol.messages = (1...60).flatMap { turn -> [[String: Any]] in
            [["id": "prompt-\(turn)", "role": "user", "text": "Fixture question \(turn)"],
             ["id": "reply-\(turn)", "role": "assistant", "text": "Fixture answer \(turn).\n\n" + Array(repeating: "A line of synthetic history so each turn takes some room.", count: 4).joined(separator: "\n\n")]]
          }
        }
        if environment["AGENT_INTERFACE_UI_RICH_HISTORY"] == "1" {
          // Mixed-height turns (tall code/table/work turns first, short one-line replies last) so
          // LazyVStack estimated heights overshoot sharply on open.
          let codeBlock = "```swift\n" + (1...45).map { "let line\($0) = computeStep(\($0), label: \"ranch-check-\($0)\")" }.joined(separator: "\n") + "\n```"
          let tableBlock = "| Section | Status | Notes |\n| --- | --- | --- |\n" + (1...12).map { "| Gate \($0) | Ready | Checked morning voltage and latch |" }.joined(separator: "\n")
          FixtureProtocol.messages = (1...30).flatMap { turn -> [[String: Any]] in
            let isTall = turn <= 20
            var rows: [[String: Any]] = [["id": "rich-prompt-\(turn)", "role": "user", "text": "Rich question \(turn)"]]
            if isTall && turn.isMultiple(of: 3) {
              rows.append(["id": "rich-tool-\(turn)", "role": "tool", "text": "Tool check \(turn) done.",
                "toolCall": ["id": "rich-call-\(turn)", "name": "fixture_inspect", "status": "completed", "result": "Checked fence line \(turn)."]])
            }
            let replyText: String
            if turn == 30 {
              replyText = "Final rich answer 30."
            } else if isTall {
              replyText = "### Report \(turn)\n\n" + (turn.isMultiple(of: 2) ? codeBlock : tableBlock) + "\n\nSummary for turn \(turn)."
            } else {
              replyText = "Ok. Noted \(turn)."
            }
            rows.append(["id": "rich-reply-\(turn)", "role": "assistant", "text": replyText])
            return rows
          }
        }
        if environment["AGENT_INTERFACE_UI_TALL_TAIL_HISTORY"] == "1" {
          // Real-world mixed-height chat where the latest turns are tall code/table replies.
          let codeBlock = "```swift\n" + (1...35).map { "let step\($0) = evaluate(\($0), tag: \"tail-check-\($0)\")" }.joined(separator: "\n") + "\n```"
          let tableBlock = "| Metric | Value | Notes |\n| --- | --- | --- |\n" + (1...10).map { "| Row \($0) | OK | Measured on morning pass |" }.joined(separator: "\n")
          FixtureProtocol.messages = (1...25).flatMap { turn -> [[String: Any]] in
            let isTall = turn > 12
            let replyText: String
            if turn == 25 {
              replyText = "### Final report\n\n" + codeBlock + "\n\n" + tableBlock + "\n\nEnd of final tall reply."
            } else if isTall {
              replyText = "### Detail \(turn)\n\n" + (turn.isMultiple(of: 2) ? codeBlock : tableBlock) + "\n\nFinished turn \(turn)."
            } else {
              replyText = "Short reply \(turn)."
            }
            return [
              ["id": "tail-prompt-\(turn)", "role": "user", "text": "Tail question \(turn)"],
              ["id": "tail-reply-\(turn)", "role": "assistant", "text": replyText],
            ]
          }
        }
        if environment["AGENT_INTERFACE_UI_MIXED_TOOL"] == "1" {
          FixtureProtocol.preferences["presentation"] = "advanced"
          FixtureProtocol.messages = [
            ["id": "mixed", "role": "assistant", "text": "Fixture single visible reply", "reasoning": "Fixture grouped reasoning", "toolCall": ["id": "mixed-call", "name": "fixture_search", "status": "completed", "result": "Fixture tool result"]],
            ["id": "tool-file", "role": "assistant", "text": "", "toolCall": ["id": "file-call", "name": "fixture_file_tool", "status": "completed", "result": "Fixture file result"], "files": [["id": "fixture-file", "name": "Fixture output.txt", "mime": "text/plain"]]],
          ]
        }
        // Transcript fixtures (chat UX catch-up, I1): a finished turn whose work folds, with
        // timestamps for its duration, a code block and a table; a failed turn to retry.
        if environment["AGENT_INTERFACE_UI_WORK"] == "1" {
          FixtureProtocol.preferences["presentation"] = environment["AGENT_INTERFACE_UI_WORK_PRESENTATION"] ?? "simple"
          FixtureProtocol.messages = TranscriptFixtures.work
        }
        if environment["AGENT_INTERFACE_UI_CODE_FIGURES"] == "1" {
          let code = (1...25).map { "let step\($0) = checkGate(\($0))" }.joined(separator: "\n")
          FixtureProtocol.messages = [
            ["id": "cf-ask", "role": "user", "text": "Show the gate check script and diagram."],
            ["id": "cf-reply", "role": "assistant", "text": "```swift\n\(code)\n```\n\n```mermaid\nflowchart LR\n  A[Start] --> B[Done]\n```"],
          ]
        }
        // A finished turn with progress lines before and between its tool work, then a Markdown answer.
        if environment["AGENT_INTERFACE_UI_PROGRESS"] == "1" {
          FixtureProtocol.preferences["presentation"] = environment["AGENT_INTERFACE_UI_WORK_PRESENTATION"] ?? "simple"
          FixtureProtocol.messages = TranscriptFixtures.progress
        }
        // A reply whose list holds a code block, then the person's follow-up and a short answer last.
        if environment["AGENT_INTERFACE_UI_NESTED_CODE"] == "1" { FixtureProtocol.messages = TranscriptFixtures.nestedCode }
        // A scheduled delivery holding a table, then a reply whose quoted prose a table follows.
        if environment["AGENT_INTERFACE_UI_BUBBLE_REVIEW"] == "1" { FixtureProtocol.messages = TranscriptFixtures.bubbleReview }
        // The same chat, then a reply that streams over the chat's event stream and is saved.
        if environment["AGENT_INTERFACE_UI_STREAM_SETTLE"] == "1" { FixtureProtocol.messages = TranscriptFixtures.bubbleReview + [TranscriptFixtures.streamAsk] }
        // "short": only the question, so the chat fits on screen, then a reply taller than the screen.
        if environment["AGENT_INTERFACE_UI_STREAM_SETTLE"] == "short" { FixtureProtocol.messages = [TranscriptFixtures.streamAsk] }
        if environment["AGENT_INTERFACE_UI_RETRY"] != nil { FixtureProtocol.messages = TranscriptFixtures.failed }
        if let presentation = environment["AGENT_INTERFACE_UI_LONG_TOOL"] {
          FixtureProtocol.preferences["presentation"] = presentation
          let output = (1...120).map { "Fixture output line \($0): synthetic tool details stay readable and scroll inside this receipt." }.joined(separator: "\n") + "\nEND OF FIXTURE OUTPUT"
          FixtureProtocol.messages = [
            ["id": "intro", "role": "assistant", "text": "Fixture tools have finished."],
            ["id": "short-tool", "role": "tool", "text": "Short fixture tool result", "toolCall": ["id": "short-call", "name": "fixture_short", "status": "completed", "result": "Short fixture tool result"]],
            ["id": "long-tool", "role": "tool", "text": output, "toolCall": ["id": "long-call", "name": "fixture_long", "status": "completed", "result": output]],
            ["id": "final", "role": "assistant", "text": "Fixture final answer follows the tool results."],
          ]
        }
      }
      if environment["AGENT_INTERFACE_UI_PUSH"] == "1" {
        // iOS permission starts undecided; Enable grants it, as tapping Allow would.
        var status: UNAuthorizationStatus = environment["AGENT_INTERFACE_UI_PUSH_BLOCKED"] == "1" ? .denied : .notDetermined
        NotificationController.shared.useFixtureSystem(permissions: NotificationPermissions(
          status: { status }, request: { status = .authorized; return true }))
      }
      if captureNotificationsPage {
        FixtureProtocol.preferences["notifications"] = ["timezone": "America/Chicago", "batchMinutes": 5, "quietStart": "22:00", "quietEnd": "07:00"]
      }
      await store.refreshBootstrap()
      if let raw = environment["AGENT_INTERFACE_UI_SIGN_OUT_WORK"], let scope = store.scope {
        let kinds = Set(raw.split(separator: ",").map(String.init))
        if kinds.contains("primary") {
          store.save(Draft(text: "Unsynced note", dirty: true), store.key(.draft, "ranch"))
        }
        if kinds.contains("secondary") {
          let state = SecondaryChatDraftState(draft: "Window note", pending: nil, pendingDraftText: nil)
          store.save(state, SecondaryChatModel.storageKey(scope: scope, botId: "kitchen"))
        }
        if kinds.contains("brain_dump") {
          var dump = BrainDumpDraft()
          dump.notes = "Unsynced brain dump"
          store.brainDumpDrafts["ranch"] = dump
        }
      }
      if environment["AGENT_INTERFACE_UI_HOME"] != "1" { await store.select(store.selectedBotId) }
      store.startPolling()
      return true
    }
  }
  private final class FixtureProtocol: URLProtocol, @unchecked Sendable {
    static let lock = NSLock()
    nonisolated(unsafe) static var automation = AutomationDebugFixture()
    // The fixture server's state. Unchecked because `lock` guards every access: requests read and
    // write it only inside `startLoading`, and `configure` seeds it under the same lock.
    /// A T3 Code thread launch, an email draft and a form, as `AGENT_INTERFACE_UI_CHAT_CARDS` shows them.
    /// Sending the form appends its answers through the ordinary message route.
    nonisolated(unsafe) static var chatCardMessages: [[String: Any]] = {
      let json = { (value: Any) -> String in String(decoding: try! JSONSerialization.data(withJSONObject: value), as: UTF8.self) }
      let fence = { (card: [String: Any]) -> String in "```agent-ui\n" + json(["version": 1, "cards": [card]]) + "\n```" }
      let launch: [String: Any] = ["title": "Fix the north gate sensor", "message": "The north gate sensor reports open when the gate is shut. Find the cause and fix it.",
        "workspaceStrategy": ["type": "worktree", "branch": "fix/north-gate-sensor"]]
      let answer: [String: Any] = ["threadId": "t-1", "link": "https://app.t3.codes/threads/env-1/t-1", "projectId": "p",
        "modelSelection": ["model": "claude-opus-5-5"], "runId": "r", "status": "queued"]
      let email: [String: Any] = ["id": "sam", "type": "email", "title": "Hay delivery on Saturday", "to": ["sam@example.com"], "subject": "Saturday hay delivery",
        "body": "Hi Sam,\n\nSaturday works. Could you bring 40 bales instead of 30?\n\nThanks,\nNicolas"]
      let form: [String: Any] = ["id": "trip", "type": "form", "title": "Marfa weekend", "fields": [
        ["id": "city", "label": "Destination", "kind": "text", "required": true],
        ["id": "lodging", "label": "Lodging", "kind": "choice", "options": ["Hotel in town", "Cabin outside town"], "required": true],
        ["id": "dog", "label": "Bringing Biscuit", "kind": "toggle", "value": true],
        // The same word spelled two ways: two options on the web, so two here.
        ["id": "cafe", "label": "Stop at", "kind": "multi", "options": ["Caf\u{E9}", "Cafe\u{301}"]],
      ]]
      let me: [String: Any] = ["id": "native-test", "name": "Local test member"]
      return [
        ["id": "cards-q1", "role": "user", "text": "Start a T3 Code thread to fix the north gate sensor.", "sender": me],
        ["id": "cards-t1", "role": "tool", "text": "", "toolName": "mcp_t3code_t3_thread_launch", "toolCall": ["id": "launch-1", "name": "mcp_t3code_t3_thread_launch",
          "status": "completed", "arguments": json(launch), "result": json(["result": json(answer)])]],
        ["id": "cards-a1", "role": "assistant", "text": "Started Fix the north gate sensor in a new worktree."],
        ["id": "cards-q2", "role": "user", "text": "Draft a reply to Sam.", "sender": me],
        ["id": "cards-a2", "role": "assistant", "text": "Here's a draft.\n\n" + fence(email)],
        ["id": "cards-q3", "role": "user", "text": "Help me plan a Marfa weekend.", "sender": me],
        ["id": "cards-a3", "role": "assistant", "text": "A few details first.\n\n" + fence(form)],
      ]
    }()
    /// A reply with six generated files and a revised email draft, as `AGENT_INTERFACE_UI_REPLY_EXTRAS` shows them.
    nonisolated(unsafe) static let replyExtraMessages: [[String: Any]] = {
      let json = { (value: Any) -> String in String(decoding: try! JSONSerialization.data(withJSONObject: value), as: UTF8.self) }
      let fence = { (card: [String: Any]) -> String in "```agent-ui\n" + json(["version": 1, "cards": [card]]) + "\n```" }
      let file = { (id: String, name: String, mime: String) -> [String: Any] in ["id": id, "name": name, "mime": mime, "size": 2048, "url": "/api/files/\(id)"] }
      let first: [String: Any] = ["id": "sam1", "type": "email", "title": "Fence help", "to": ["sam@example.com"], "subject": "Fence work Saturday",
        "body": "Hi Sam,\n\nCan you come Saturday at 9? Bring your post driver.\n\nThanks,\nNicolas"]
      var second = first
      second["id"] = "sam2__revises__sam1"; second["to"] = ["sam@example.com", "kim@example.com"]
      second["subject"] = "Fence work Sunday"; second["body"] = "Hi Sam,\n\nCan you come Sunday at 10 instead? Kim will join us. Bring your post driver.\n\nThanks,\nNicolas"
      let me: [String: Any] = ["id": "native-test", "name": "Local test member"]
      return [
        ["id": "extra-q1", "role": "user", "text": "Walk the north fence and send me what you found.", "sender": me],
        ["id": "extra-t1", "role": "tool", "text": "Rendered the survey.", "toolName": "image_generate",
          "files": [file("fence-chart", "north-fence-posts.png", "image/png"), file("fence-csv", "fence-inspection.csv", "text/csv"),
            file("supply-quote", "supply-quote.pdf", "application/pdf"), file("gate-audio", "gate-hinge.m4a", "audio/mp4"),
            file("post-photos", "post-photos.png", "image/png"), file("weather", "weather-window.txt", "text/plain")]],
        // The reply's own attachments show once, as attachment rows, never again as chips.
        ["id": "extra-a1", "role": "assistant", "text": "Done. Post 2 was leaning and post 3 was rotted through, so I replaced it.",
          "files": [file("pasture-map", "pasture-map.pdf", "application/pdf"), file("repair-notes", "repair-notes.md", "text/markdown")]],
        ["id": "extra-q2", "role": "user", "text": "Draft a note asking Sam to help.", "sender": me],
        ["id": "extra-a2", "role": "assistant", "text": "Here's a draft.\n\n" + fence(first)],
        ["id": "extra-q3", "role": "user", "text": "Make it Sunday at 10 and copy Kim.", "sender": me],
        ["id": "extra-a3", "role": "assistant", "text": "Updated.\n\n" + fence(second)],
      ]
    }()
    nonisolated(unsafe) static var messages: [[String: Any]] = [
      [
        "id": "welcome", "role": "assistant",
        "text":
          "# Your household assistant\n\nI can help with everyday questions, images, and documents. **Your conversation stays here.**\n\n| Task | Result |\n| --- | --- |\n| Read PDF | Ready |\n| Generate image | |\n\n```swift\nlet answer = 42\n```",
        "createdAt": "2026-09-30T12:30:00.125Z",
      ]
    ]
    nonisolated(unsafe) static var receipts: [String: [String: Any]] = [:]
    nonisolated(unsafe) static var questionAnswered = false
    nonisolated(unsafe) static var questionFailed = false
    nonisolated(unsafe) static var retried = false
    nonisolated(unsafe) static var retryClaim: [String: Any]?
    nonisolated(unsafe) static var draft: [String: Any] = ["text": "", "attachments": []]
    nonisolated(unsafe) static var readPosition: [String: Any] = [:]
    nonisolated(unsafe) static var preferences: [String: Any] = {
      let environment = ProcessInfo.processInfo.environment
      var preferences: [String: Any] = [
        "startPage": "assistant", "presentation": "simple", "theme": environment["AGENT_INTERFACE_UI_THEME"] ?? "system", "favorites": [], "sections": [],
        "followBots": [],
      ]
      // Absent unless set, as from a server before chat styles.
      preferences["chatStyle"] = environment["AGENT_INTERFACE_UI_CHAT_STYLE"]
      preferences["ownBubble"] = environment["AGENT_INTERFACE_UI_OWN_BUBBLE"]
      return preferences
    }()
    nonisolated(unsafe) static var items: [[String: Any]] = [
      [
        "id": "web", "name": "Web search",
        "description": "Search the web when current information matters.", "enabled": true,
      ],
      [
        "id": "shell", "name": "Terminal", "description": "Run commands on the assistant's server.",
        "enabled": false,
      ],
    ]
    nonisolated(unsafe) static var designCatalogs: [String: [[String: Any]]] = [:]
    nonisolated(unsafe) static var designFailures: Set<String> = []
    nonisolated(unsafe) static var routines: [[String: Any]] = ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_EXPERIENCE"] == "1" ? [["id": "trial", "botId": "ranch", "name": "Morning brief trial", "prompt": "Report today's tasks. Do not modify anything.", "schedule": "0 7 * * *", "enabled": false, "recipientIds": []]] : []
    nonisolated(unsafe) static var trialRequestId: String?
    nonisolated(unsafe) static var trialCount = 0
    nonisolated(unsafe) static var groupRooms: [[String: Any]] = []
    nonisolated(unsafe) static var groupEvents: [[String: Any]] = []
    /// An assistant's answer to the last group message, announced on the next watching stream.
    nonisolated(unsafe) static var groupReplyPending = false
    /// Another member makes a room once home has read the catalog, and every household stream from
    /// then on opens with a `groups` notice, as the server's does: on with AGENT_INTERFACE_UI_GROUP_NOTICE=1.
    static let groupNotices = ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_GROUP_NOTICE"] == "1"
    nonisolated(unsafe) static var groupNoticeRoomMade = false
    nonisolated(unsafe) static var groupCatalogReads = 0
    /// Who has the shared desktop: an assistant until this person takes over.
    /// AGENT_INTERFACE_UI_COMPUTER_HELD: another household member has it instead.
    nonisolated(unsafe) static var computerControl: [String: Any] =
      ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_COMPUTER_HELD"] == "1"
      ? ["kind": "human", "name": "Kim", "mine": false] : ["kind": "bot", "name": "Ranch hand"]
    nonisolated(unsafe) static var desktopTickets = 0
    /// The system terminal: this session's sign-in is confirmed once /api/auth/native/confirm ran,
    /// and the shell has ended after /api/computer/terminal/end until the next ticket.
    nonisolated(unsafe) static var terminalConfirmed = false
    nonisolated(unsafe) static var terminalTickets = 0
    nonisolated(unsafe) static var terminalEnded = 0
    static var terminalStatus: [String: Any] {
      if ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_TERMINAL_UNAVAILABLE"] == "1" {
        return ["available": false, "target": "", "reason": "The system terminal is limited to household administrators."]
      }
      var status: [String: Any] = ["available": true, "target": "wildbots@fixture-host"]
      if !terminalConfirmed && ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_TERMINAL_CONFIRMED"] != "1" { status["confirmationRequired"] = true }
      return status
    }
    /// Room settings, which the server always sends: on with AGENT_INTERFACE_UI_GROUP=1.
    nonisolated(unsafe) static var groupContext: [String: Any]? = ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_GROUP"] == "1"
      ? ["purpose": "", "notes": "", "routing": "everyone", "lead_member_id": ""] : nil
    static var groupState: [String: Any] {
      // AGENT_INTERFACE_UI_GROUP_WORKING=1 shows two assistants at work, for screenshots of the activity lines.
      let working = ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_GROUP_WORKING"] == "1"
      var driver: [String: Any] = ["working": working, "blocked": false, "pending_actions": [], "max_rounds": 3]
      if working { driver["member_activity"] = [["member_id": "kitchen", "status": "running", "round_index": 1, "tool": "web_search"], ["member_id": "ranch", "status": "queued", "round_index": 1]] }
      var state: [String: Any] = ["room": groupRooms.first ?? [:], "driver_status": driver]
      if let groupContext { state["context"] = groupContext }
      return state
    }
    nonisolated(unsafe) static var designMemory: [String: Any]?
    nonisolated(unsafe) static var memoryEntries: [[String: Any]] = [["id": "m1", "text": "Weeknight dinners under 30 minutes"]]
    nonisolated(unsafe) static var vaultItems: [[String: Any]] = [["id": "fixture-login", "kind": "login", "label": "Fixture school portal", "origin": "https://school.example.test", "createdAt": "2026-10-02T12:00:00Z", "identifier": "fixture.parent@example.test", "identifierType": "email", "hasOtp": false, "backend": "local", "canRemove": true]]
    nonisolated(unsafe) static var secureIndex = 0
    /// AGENT_INTERFACE_UI_HANDOFF: an assistant's computer handoff until it is handed back or declined.
    nonisolated(unsafe) static var handoffOpen = true
    nonisolated(unsafe) static var trackedTasks: [[String: Any]] = []
    static var testingDecisions: Bool { ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_DECISIONS"] == "1" }
    nonisolated(unsafe) static var unexpectedDecision = false
    nonisolated(unsafe) static var decided = false
    static var confirmations: [[String: Any]] {
      decided ? [] : [["id": "invoice", "botId": "ranch", "botName": "Ranch hand", "kind": "send_email",
        "title": "Send invoice", "summary": "Invoice 12", "target": "store@example.test", "status": "pending"]]
    }
    static var learningChange: [String: Any] {
      ["id": "gate", "target": "memory", "itemId": "gate-1", "name": "Gates", "version": 2,
       "action": "update", "status": "pending", "reason": "Pasture access", "actor": "learning",
       "createdAt": "2026-10-01T12:00:00Z", "previous": ["status": "active", "text": "Keep gate closed."],
       "next": ["status": "active", "text": "Line one\nLine two\nLine three\nLine four\nLine five\nLock the shed."]]
    }
    nonisolated(unsafe) static var reviewedCards = Set<String>()
    nonisolated(unsafe) static var failedReview = false
    static func reviewOverview() -> [String: Any] {
      let previous: [String: Any] = ["type": "email", "id": "pickup", "title": "Pickup", "body": "Meet Friday"]
      let email: [String: Any] = ["type": "email", "id": "pickup2__revises__pickup", "title": "Pickup", "body": "Meet Saturday"]
      let event: [String: Any] = ["type": "event", "id": "visit", "title": "Farm visit", "start": "2026-10-03T10:00:00-05:00"]
      let source: [String: Any] = ["botId": "ranch", "botName": "Ranch hand", "messageId": "fixture-cards", "createdAt": "2026-10-01T13:00:00Z"]
      let drafts = [email, event].compactMap { card -> [String: Any]? in
        guard let id = card["id"] as? String, !reviewedCards.contains(id) else { return nil }
        var draft = source
        draft["card"] = card
        if id != "visit" { draft["previous"] = previous }
        return draft
      }
      var brief = source
      brief["text"] = "Plans for this week.\n```agent-ui\n{\"cards\":[]}\n```"
      brief["cards"] = [email, event]
      return ["readyDrafts": drafts, "morningBrief": brief, "items": [], "events": [], "unavailableBots": [],
        "generatedAt": "2026-10-01T13:30:00Z", "since": todaySince, "frontier": "0", "hasMore": false]
    }
    nonisolated(unsafe) static var todayReads = 0
    nonisolated(unsafe) static var todayFrontier = "0"
    nonisolated(unsafe) static var todaySince = "2026-09-30T13:30:00Z"
    nonisolated(unsafe) static var failedChecklistOnce = false
    nonisolated(unsafe) static var cardState: [String: Any] = ["checkedIds": [], "notes": [:]]
    nonisolated(unsafe) static var integrationChecked = false
    nonisolated(unsafe) static var integrationDisconnected = false
    nonisolated(unsafe) static var googleConnected: Set<String> = []
    nonisolated(unsafe) static var googlePending: String?
    static func googleStatus(_ message: String? = nil) -> [String: Any] {
      var status: [String: Any] = ["configured": true, "hasPersonalAssistant": true,
        "setup": ["clientId": "fixture.apps.googleusercontent.com", "redirectUri": "https://home.example.test/google/callback",
          "steps": [["title": "Make the sign-in client", "detail": "Choose Web application and add this redirect address.",
            "copy": ["label": "Copy redirect address", "text": "https://home.example.test/google/callback"]]]],
        "services": [["calendar", "Google Calendar"], ["gmail", "Gmail"]].map { pair -> [String: Any] in
          var item: [String: Any] = ["service": pair[0], "name": pair[1], "access": "Reads only. It can't change anything.",
            "status": googleConnected.contains(pair[0]) ? "connected" : "not_connected"]
          if googleConnected.contains(pair[0]) { item["account"] = "test@localhost.invalid" }
          return item
        }]
      status["message"] = message
      return status
    }
    nonisolated(unsafe) static var avatar: [String: Any] = [
      "mode": "geometric", "shape": "blob", "color": "#1084FE", "eyes": "oval", "accessory": "none",
    ]
    /// Assistants made through New assistant, and how many of their avatar saves should fail.
    nonisolated(unsafe) static var createdBots: [[String: Any]] = []
    static var stoppedChats: [String: [String: Any]] {
      func chat(_ id: String, state: String, detail: String? = nil, attention: [[String: Any]] = []) -> [String: Any] {
        var activity: [String: Any] = ["state": state]
        activity["detail"] = detail
        return ["botId": id, "messages": [], "files": [], "activity": activity, "attention": attention]
      }
      return [
        "bank": chat("bank", state: "blocked", attention: [["id": "sign-in", "kind": "secure", "title": "Sign in to your bank", "detail": ""]]),
        "garden": chat("garden", state: "waiting", attention: [["id": "beds", "kind": "clarify", "title": "Question", "detail": "",
          "questions": [["id": "1", "prompt": "Which beds should get compost?"]]]]),
        "cook": chat("cook", state: "failed", detail: "The sign-in for this assistant ran out."),
      ]
    }
    nonisolated(unsafe) static var channels: [[String: Any]] = []
    nonisolated(unsafe) static var failedOutputsOnce = false
    nonisolated(unsafe) static var settingsOverrides: [String: [String: Any]] = [:]
    nonisolated(unsafe) static var settingsLoadFailed = false
    nonisolated(unsafe) static var settingsSaveFailed = false
    nonisolated(unsafe) static var deletedSettingsBotIds: Set<String> = []
    nonisolated(unsafe) static var uploadedPortraits: [String: Data] = [:]
    nonisolated(unsafe) static var designAvatarSaveFailed = false
    /// How many avatar saves fail: "1", or a larger count for repeated retries.
    nonisolated(unsafe) static var avatarFailures = Int(ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_AVATAR_FAILURE"] ?? "") ?? 0
    nonisolated(unsafe) static var avatarFailuresSeen = 0
    /// Each failure after the first says so, so a test can tell a retry was really sent.
    static func avatarFailure() -> [String: Any] {
      avatarFailures -= 1; avatarFailuresSeen += 1
      return ["error": avatarFailuresSeen == 1 ? "Fixture avatar save failed" : "Fixture avatar save failed again"]
    }
    /// The first assistant detail read fails, for the settings load retry.
    nonisolated(unsafe) static var detailFailures = ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_DETAIL_FAILURE"] == "1" ? 1 : 0
    static let currentRevision = "3f9c2a71b0d4e8f6a5c3b2d1e0f9a8b7c6d5e4f3"
    nonisolated(unsafe) static var preferencesFailures = ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_PREFERENCES_FAILURE"] == "1" ? 1 : 0
    nonisolated(unsafe) static var inference: [String: Any] = ["reasoning": "medium", "speed": "normal"]
    nonisolated(unsafe) static var savedFallbacks: [[String: String]]?
    nonisolated(unsafe) static var routing: [String: Any] = [
      "images": "prefer_native", "fallbacks": NSNull(), "serverDefault": NSNull(),
      "openaiConfigured": true, "xaiConfigured": false,
    ]
    nonisolated(unsafe) static var ranchModel = (provider: "openrouter", model: "configured-model")
    nonisolated(unsafe) static var providerCliUpdated = false
    nonisolated(unsafe) static var providerBatchStarted = false
    /// Fixed, so opening the unread chat reads it until a newer reply arrives.
    static let personalReplyAt = ISO8601DateFormatter().string(from: Date().addingTimeInterval(-600))
    // Immutable JSON, read only by requests while FixtureProtocol.lock is held.
    nonisolated(unsafe) static let designFixture = (ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_DESIGN_FIXTURE"] ?? ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_TODAY_DESIGN"])
      .flatMap { $0.data(using: .utf8) }
      .flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
    /// The Usage sheet's synthetic accounts: the contract's shape and values, with times relative to now so the phrases read.
    static var usageOverview: [String: Any] {
      func iso(_ seconds: TimeInterval) -> String { ISO8601DateFormatter().string(from: Date().addingTimeInterval(seconds)) }
      let fetched = iso(-120)
      let chatgpt: [String: Any] = [
        "key": String(repeating: "c", count: 32), "provider": "openai-codex", "plan": "Pro", "title": "Account limits", "fetchedAt": fetched,
        "windows": [
          ["label": "Session", "usedPercent": 100, "resetsAt": iso(2 * 3600 + 20 * 60), "detail": NSNull(), "scope": "account"],
          ["label": "Weekly", "usedPercent": 62.5, "resetsAt": iso(3 * 86400), "detail": NSNull(), "scope": "account"],
        ], "details": ["Credits balance: $4.00"], "unavailableReason": NSNull(),
        "botIds": ["ranch", "kitchen"], "fallbackOnly": false,
      ]
      let openrouter: [String: Any] = [
        "key": String(repeating: "b", count: 32), "provider": "openrouter", "plan": NSNull(), "title": "Account limits", "fetchedAt": fetched,
        "windows": [
          ["label": "API key quota", "usedPercent": 25, "resetsAt": NSNull(), "detail": "$15.00 of $20.00 remaining", "scope": "account"],
          ["label": "Opus week", "usedPercent": NSNull(), "resetsAt": NSNull(), "detail": NSNull(), "scope": "model"],
        ], "details": ["Credits balance: $12.00"], "unavailableReason": NSNull(), "botIds": ["ranch"], "fallbackOnly": true,
      ]
      let custom: [String: Any] = [
        "key": String(repeating: "d", count: 32), "provider": "custom", "plan": NSNull(), "title": "Account limits", "fetchedAt": fetched,
        "windows": [], "details": [], "unavailableReason": "This provider does not report plan limits or credits.",
        "botIds": ["kitchen"], "fallbackOnly": true,
      ]
      return ["accounts": [chatgpt, openrouter, custom], "unavailableBots": ["archive"]]
    }
    /// Talk voices chosen through `PUT /api/bots/:id/voice`, by assistant id.
    nonisolated(unsafe) static var voices: [String: String] = [:]
    static var bots: [[String: Any]] {
      baseBots.map { bot in
        guard let voice = voices[bot["id"] as? String ?? ""] else { return bot }
        return bot.merging(["voice": voice]) { $1 }
      }
    }
    private static var baseBots: [[String: Any]] {
      if let bots = designFixture?["bots"] as? [[String: Any]] {
        return (bots.map { settingsOverrides[$0["id"] as? String ?? ""] ?? $0 } + createdBots)
          .filter { !deletedSettingsBotIds.contains($0["id"] as? String ?? "") }
      }
      return [
        [
          "id": "ranch", "name": "Ranch hand", "description": "Everyday household help",
          "model": ranchModel.model,
          "provider": ranchModel.provider, "shared": true, "activity": "idle", "avatar": avatar, "sessionId": "ranch-canonical",
          "lastMessage": ["text": "The north gate battery needs replacing.", "at": ISO8601DateFormatter().string(from: Date())],
        ],
        [
          "id": "kitchen", "name": "Kitchen companion", "model": "configured-model", "shared": true,
          "activity": "idle",
          "avatar": [
            "mode": "geometric", "shape": "bear", "color": "#FF9800", "eyes": "round",
            "accessory": "none",
          ],
        ],
        [
          "id": "personal", "name": "My assistant", "model": "configured-model", "shared": false,
          "ownerId": "native-test", "activity": "idle", "unread": true,
          "lastMessage": ["text": "Your library books are due Friday.", "at": personalReplyAt],
        ],
      ] + variedRoster + createdBots
    }
    /// More assistants for screenshots of the avatar set, with AGENT_INTERFACE_UI_ROSTER=varied.
    /// Other UI tests count on the three above, so these stay opt-in.
    private static var variedRoster: [[String: Any]] {
      guard ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_ROSTER"] == "varied" else { return [] }
      let looks: [(String, String, String, [String: String])] = [
        ("garden", "Garden helper", "sprout", ["color": "#1FBF68"]),
        ("coffee", "Coffee run", "mug", ["color": "#F4F4F4", "eyes": "round"]),
        ("trail", "Trail boss", "cactus", ["color": "#1FBF68", "accessory": "hat"]),
        ("tars", "TARS", "tars", ["color": "#7A7A7A", "eyes": "visor"]),
        ("rocky", "Rocky", "rocky", ["color": "#97683D", "accessory": "glasses"]),
      ]
      return looks.map { entry -> [String: Any] in
        let (id, name, shape, look) = entry
        let base: [String: Any] = ["mode": "geometric", "shape": shape, "color": "#1084FE", "eyes": "oval", "accessory": "none"]
        let avatar = base.merging(look.mapValues { $0 as Any }) { $1 }
        // A very light body that needs help shows its exclamation mark with the body's soft edge.
        let activity = id == "coffee" ? "blocked" : "idle"
        return ["id": id, "name": name, "model": "configured-model", "shared": true, "activity": activity, "avatar": avatar]
      }
    }
    nonisolated(unsafe) static let user: [String: Any] = [
      "id": "native-test", "name": "Local test member", "email": "test@localhost.invalid",
    ]
    override class func canInit(with request: URLRequest) -> Bool {
      request.url?.host?.hasSuffix(".native-fixture.invalid") == true
    }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
      Self.lock.lock()
      defer { Self.lock.unlock() }
      let path = request.url!.path
      // A send that the server never answers, so the message stays on its way.
      if ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_SEND_HOLD"] == "1", request.httpMethod == "POST", path.hasSuffix("/messages") { return }
      // A connection lost on cue; see `UIConnectionLoss`.
      switch UIConnectionLoss.now {
      case .app?, .offline?:
        client?.urlProtocol(self, didFailWithError: URLError(UIConnectionLoss.now == .offline ? .notConnectedToInternet : .cannotConnectToHost)); return
      case .chat?, .runtime?:
        guard path.hasSuffix("/conversation") else { break }
        // What the server answers when a runtime call fails: a 502 with its generic message.
        let data = try! JSONSerialization.data(withJSONObject: ["error": "The operation could not be completed"])
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: 502, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: data); client?.urlProtocolDidFinishLoading(self); return
      case .signIn?:
        let data = try! JSONSerialization.data(withJSONObject: ["error": "Sign in required", "code": APIError.sessionExpiredCode])
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: 401, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: data); client?.urlProtocolDidFinishLoading(self); return
      default: break
      }
      if let data = Self.uploadedPortraits[path] {
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "image/png"])!, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: data); client?.urlProtocolDidFinishLoading(self); return
      }
      if let encoded = (Self.designFixture?["images"] as? [String: String])?[path], let data = Data(base64Encoded: encoded) {
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "image/png"])!, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: data)
        client?.urlProtocolDidFinishLoading(self)
        return
      }
      if let file = (Self.designFixture?["fileResponses"] as? [String: [String: Any]])?[path], let body = file["body"] as? String {
        print("DESIGN_FILE_RESPONSE \(path)")
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: file["status"] as? Int ?? 200, httpVersion: nil, headerFields: ["Content-Type": file["mime"] as? String ?? "text/plain"])!, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(body.utf8)); client?.urlProtocolDidFinishLoading(self); return
      }
      if Self.designFixture?["screen"] as? String == "details", path.hasSuffix("/files") {
        let failed = Self.designFixture?["earlierFilesError"] as? Bool == true
        let payload: [String: Any] = failed ? ["error": "Earlier files unavailable."] : ["messages": []]
        let data = try! JSONSerialization.data(withJSONObject: payload)
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: failed ? 503 : 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: data); client?.urlProtocolDidFinishLoading(self); return
      }
      let method = request.httpMethod ?? "GET"
      // A chat on screen reports presence: its parked conversation reads go on.
      if Self.conversationDelay != nil, method == "PUT", path.hasPrefix("/api/bots/"), path.hasSuffix("/presence") {
        let botId = path.components(separatedBy: "/")[3]
        Self.openedChats.insert(botId)
        for read in Self.parkedReads where read.botId == botId { read.answer(after: Self.conversationDelay ?? 0) }
        Self.parkedReads.removeAll { $0.botId == botId }
      }
      var object: Any = ["ok": true]
      var status = 200
      let body: [String: Any]
      var requestData = request.httpBody ?? Data()
      if let data = request.httpBody {
        body = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
      } else if let stream = request.httpBodyStream {
        stream.open()
        defer { stream.close() }
        var data = Data()
        var buffer = [UInt8](repeating: 0, count: 4096)
        while stream.hasBytesAvailable {
          let count = stream.read(&buffer, maxLength: buffer.count)
          if count <= 0 { break }
          data.append(buffer, count: count)
        }
        requestData = data
        body = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
      } else {
        body = [:]
      }
      if requestData.isEmpty { requestData = URLProtocol.property(forKey: "fixtureUploadBody", in: request) as? Data ?? Data() }
      if Self.designFixture?["screen"] as? String == "work", path.hasPrefix("/api/bots/"), path.contains("/learning"), !requestData.isEmpty {
        precondition((try? JSONSerialization.jsonObject(with: requestData)) is [String: Any], "Work request body must be a JSON object")
      }
      if path == "/api/events", let room = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?.queryItems?.first(where: { $0.name == "group" })?.value {
        // A watching stream: one notice when an assistant answered, then the stream ends and the
        // app reconnects, as after a dropped connection.
        var stream = ": watching\n\n"
        if Self.groupReplyPending {
          Self.groupReplyPending = false
          Self.groupEvents.append(["event_id": "group-reply-\(Self.groupEvents.count + 1)", "seq": Self.groupEvents.count + 1, "kind": "message.member",
            "created_at": Date().timeIntervalSince1970, "actor": ["kind": "member", "id": "ranch"],
            "payload": ["text": "Fixture live reply: the smoker is free Sunday.", "thread_id": "thread-1", "member_id": "ranch"]])
          stream += "event: group\ndata: {\"roomId\":\"\(room)\",\"latestSeq\":\(Self.groupEvents.count)}\n\n"
        }
        respond(raw: Data(stream.utf8), type: "text/event-stream")
        return
      }
      if path == "/api/events", Self.groupNotices, Self.groupCatalogReads > 0 {
        // The household stream: another member made a room. The notice, then the stream ends and the
        // app reconnects, as after a dropped connection, and hears it again.
        if !Self.groupNoticeRoomMade {
          Self.groupNoticeRoomMade = true
          Self.groupRooms.append(["room_id": "fixture-notice-room", "name": "Garden crew", "members": [
            ["member_id": "ranch", "profile": "ranch", "handle": "ranch", "display_name": "Ranch hand"],
            ["member_id": "kitchen", "profile": "kitchen", "handle": "kitchen", "display_name": "Kitchen companion"]]])
        }
        respond(raw: Data("event: groups\ndata: groups\n\n".utf8), type: "text/event-stream")
        return
      }
      if ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_STREAM_SETTLE"] != nil, path.hasPrefix("/api/bots/"), path.hasSuffix("/events") {
        streamReplyThenSave(started: Self.streamStarted)
        Self.streamStarted = true
        return
      }
      if path.hasPrefix("/voice-previews/") {
        respond(raw: Self.silence(seconds: 5), type: "audio/wav")
        return
      }
      if path.hasPrefix("/api/voice/audio/") {
        // Ten seconds of quiet, so a test can stop the reply while it plays.
        respond(raw: Self.silence(seconds: 10), type: "audio/wav")
        return
      }
      if let fixture = Self.automation.response(path: path, method: method, body: body, url: request.url!) {
        status = fixture.status; object = fixture.object
      } else if path.hasSuffix("/voice"), method == "PUT", path.hasPrefix("/api/bots/"), let voice = body["voice"] as? String {
        if TalkVoice.all.contains(voice) {
          Self.voices[path.split(separator: "/")[2].description] = voice; object = ["voice": voice]
        } else { status = 400; object = ["error": "Choose one of the supported voices."] }
      } else if path.hasSuffix("/voice/transcribe") {
        object = ["text": "Fixture transcript: check the north gate."]
      } else if path.hasSuffix("/talk/session") {
        object = ["clientSecret": "fixture-talk-secret", "expiresAt": 1_791_000_000, "model": "gpt-realtime-2.1", "voice": "marin"]
      } else if path.hasSuffix("/talk/ask") {
        precondition(body["requestId"] is String && body["request"] is String, "Talk asks carry a request ID and the request")
        object = ["state": "done", "text": "The north gate is closed."]
      } else if path.hasSuffix("/voice/speak") {
        object = ["url": "/api/voice/audio/\(UUID().uuidString.lowercased())", "mime": "audio/wav", "expiresAt": "2026-10-02T12:05:00Z"]
      } else if path == "/api/deliverables" {
        if ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_OUTPUTS_RETRY"] == "1", !Self.failedOutputsOnce {
          Self.failedOutputsOnce = true
          status = 503
          object = ["error": "Outputs are temporarily unavailable."]
        } else {
          let params = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?.queryItems ?? []
          func value(_ key: String) -> String? { params.first { $0.name == key }?.value }
          let rows: [[String: Any]] = [
            ["id": "map", "botId": "ranch", "botName": "Ranch hand", "kind": "file", "messageId": "done",
             "title": "Trail map.pdf", "file": ["id": "map", "name": "Trail map.pdf", "mime": "application/pdf"]],
            ["id": "trip", "botId": "personal", "botName": "My assistant", "kind": "card", "messageId": "check",
             "title": "Saturday in Austin", "subtitle": "Itinerary",
             "card": ["type": "itinerary", "id": "trip", "title": "Saturday in Austin", "items": [["id": "stop", "title": "Botanical garden"]]]],
          ]
          object = ["items": rows.filter { row in
            let title = [row["title"], row["subtitle"]].compactMap { $0 as? String }.joined(separator: " ")
            return (value("kind") == "all" || row["kind"] as? String == value("kind"))
              && (value("botId") == nil || row["botId"] as? String == value("botId"))
              && (value("q").map { title.localizedStandardContains($0) } ?? true)
          }]
        }
      } else if path == "/api/channels", method == "POST", let topic = body["topic"] as? String {
        let id = topic.lowercased()
        if Self.bots.contains(where: { $0["id"] as? String == id }) {
          status = 409
          object = ["error": "An assistant already uses this name."]
        } else {
          let bot: [String: Any] = ["id": id, "name": "#\(topic)", "model": "configured-model", "shared": false,
            "ownerId": "native-test", "activity": "idle"]
          let channel: [String: Any] = ["botId": id, "parentBotId": "personal", "ownerId": "native-test", "topic": topic,
            "name": "#\(topic)", "description": body["description"] ?? "", "createdAt": "2026-12-01T12:00:00Z"]
          Self.createdBots.append(bot)
          Self.channels.append(channel)
          object = ["channel": channel, "bot": bot]
        }
      } else if path == "/api/search", let hits = TranscriptFixtures.searchHits(request.url!, Self.messages) {
        object = ["hits": hits, "unavailableBots": []]
      } else if path == "/api/search", ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_SEARCH_PAGES"] == "1" {
        let older = request.url?.query?.contains("cursor=older") == true
        var page: [String: Any] = ["hits": [["botId": "ranch", "botName": "Ranch", "sessionId": older ? "past" : "recent",
          "title": older ? "Past gate" : "Recent gate", "snippet": "Gate work"]], "unavailableBots": [], "routinesUnavailable": !older]
        if !older { page["nextCursor"] = "older" }
        object = page
      } else if path == "/api/search" {
        // The second hit is in Ranch hand's current conversation, so it opens the live chat.
        object = ["hits":[["botId":"ranch","botName":"Ranch","sessionId":"history-1","title":"Saved dinner plan","snippet":"Five easy dinners and a grocery list.","updatedAt":"2026-10-28T12:00:00Z","messageId":"history-saved","offset":0],
          ["botId":"ranch","botName":"Ranch","sessionId":"ranch-canonical","title":"Your household assistant","snippet":"I can help with everyday questions.","messageId":"welcome","offset":0]],"unavailableBots":[]]
      } else if path.contains("/history/") {
        // A person's Markdown stays literal, an assistant's exchange is its card, and the saved
        // reply sits below the fold so opening it has to scroll there.
        let filler: [[String: Any]] = (1...12).map { ["id": "history-filler-\($0)", "role": "assistant", "text": "History filler \($0).\n\n" + Array(repeating: "Earlier dinner planning notes.", count: 6).joined(separator: "\n\n")] }
        let lead: [[String: Any]] = [["id":"history-reply","role":"assistant","text":"Fixture: five easy dinners."],
          ["id":"history-user","role":"user","text":"Use **only** pantry staples"],
          ["id":"history-agent","role":"user","text":"Pantry list is ready","origin":["kind":"agent","visibility":"conversation","name":"Kitchen companion"]]]
        let saved: [[String: Any]] = [["id":"history-saved","role":"assistant","text":"Fixture saved reply: brisket on Sunday."]]
        if ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_MISSING_SEARCH_TARGET"] == "1",
          URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?.queryItems?.contains(where: { $0.name == "messageId" }) == true {
          status = 404; object = ["error":"The original message is no longer available."]
        } else {
          object = ["botId":"ranch","sessionId":"history-1","offset":0,"hasMore":false,"messages":lead + filler + saved]
        }
      } else if path == "/api/saved" {
        if method == "POST" { object = ["id":"saved-1","botId":"ranch","kind":"session","sessionId":"history-1","title":"Saved conversation","createdAt":"2026-10-02T12:00:00Z"] }
        else { object = [["id":"saved-1","botId":"ranch","kind":"session","sessionId":"history-1","title":"Saved conversation","createdAt":"2026-10-02T12:00:00Z"],
          ["id":"saved-2","botId":"ranch","kind":"session","sessionId":"history-1","messageId":"history-saved","offset":0,"title":"Brisket reply","createdAt":"2026-10-02T12:05:00Z"]] }
      } else if path.hasSuffix("/starters") {
        object = [["id":"meals","title":"Plan dinners","prompt":"Help me plan five easy dinners. Ask about our preferences first."]]
      } else if path == "/api/usage/accounts" {
        object = Self.usageOverview
      } else if path == "/api/automations" {
        object = ["routines":[["id":"routine-1","botId":"ranch","name":"Morning report","prompt":"Report","schedule":"0 7 * * *","enabled":true,"recipientIds":["fixture-user"],"nextRunAt":"2026-10-03T12:00:00Z","lastStatus":"delivery_failed","lastDeliveryError":"Fixture: notification destination unavailable"]],"usage":[["botId":"ranch","sessions":4,"inputTokens":1200,"cachedInputTokens":8400,"outputTokens":400,"actualCost":NSNull(),"estimatedCost":0.02,"partial":true,"bySource":[["source":"chat","inputTokens":900,"cachedInputTokens":8000,"outputTokens":300,"turns":3],["source":"learning","inputTokens":300,"cachedInputTokens":400,"outputTokens":100,"turns":1]]]],"unavailableBots":[],"backgroundLimit":["monthlyTokens":5000000,"usedTokens":1200,"canChange":true]]
      } else if path == "/api/bootstrap" {
        if ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_LIVE_ACTIVITY"] == "1" {
          Self.preferences["presentation"] = "advanced"
        }
        object = [
          "user": Self.user,
          "canManageHousehold": ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_PROVIDER_UPDATES"] == "1",
          "channels": Self.channels,
          "household": [
            Self.user,
            [
              "id": "native-test-two", "name": "Second test member",
              "email": "two@localhost.invalid",
            ],
          ], "bots": ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_CAPTURE_SURVIVAL"] == "empty" ? [] : Self.bots, "preferences": Self.preferences,
          "connection": ["connected": true, "code": "ready", "version": Self.currentRevision, "revisionDate": "2026-10-14T16:20:00Z"],
          "csrfToken": NSNull(), "formKey": "fixture-form-key",
          "capabilities": Dictionary(
            uniqueKeysWithValues: CapabilityKey.allCases.map { ($0.rawValue, ["supported": true]) }),
        ]
        if ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_CAPTURE_SURVIVAL"] == "share-offline", var bootstrap = object as? [String: Any] {
          bootstrap["connection"] = ["connected": false, "code": "closed"]
          object = bootstrap
        }
        if ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_LIVE_VOICE"] == "off", var bootstrap = object as? [String: Any],
          var capabilities = bootstrap["capabilities"] as? [String: Any] {
          capabilities["liveVoice"] = ["supported": false, "reason": "Configure OPENAI_API_KEY or XAI_API_KEY for live voice."]
          bootstrap["capabilities"] = capabilities; object = bootstrap
        }
        if Self.designFixture?["approvalSupported"] as? Bool == false {
          var bootstrap = object as! [String: Any]
          var capabilities = bootstrap["capabilities"] as! [String: Any]
          capabilities["approvals"] = ["supported": false, "reason": Self.designFixture?["unsupportedReason"] ?? "Approval decisions are unavailable."]
          bootstrap["capabilities"] = capabilities; object = bootstrap
        }
        if Self.designFixture?["retrySupported"] as? Bool == false {
          var bootstrap = object as! [String: Any]
          var capabilities = bootstrap["capabilities"] as! [String: Any]
          capabilities["idempotency"] = ["supported": false, "reason": "This connection cannot look up requests."]
          bootstrap["capabilities"] = capabilities; object = bootstrap
        }
        if Self.designFixture?["settingsSupported"] as? Bool == false {
          var bootstrap = object as! [String: Any]
          var capabilities = bootstrap["capabilities"] as! [String: Any]
          capabilities["botConfiguration"] = ["supported": false, "reason": Self.designFixture?["unsupportedReason"] ?? "Assistant configuration is unavailable."]
          bootstrap["capabilities"] = capabilities; object = bootstrap
        }
        if Self.designFixture?["catalogUnsupported"] as? Bool == true {
          var bootstrap = object as! [String: Any]
          var capabilities = bootstrap["capabilities"] as! [String: Any]
          for kind in ["tools", "skills"] {
            capabilities[kind] = ["supported": false, "reason": Self.designFixture?["capabilityUnsupportedReason"] ?? "This catalog is unavailable."]
          }
          bootstrap["capabilities"] = capabilities; object = bootstrap
        }
        if Self.designFixture?["portraitUnsupported"] as? Bool == true {
          var bootstrap = object as! [String: Any]
          var capabilities = bootstrap["capabilities"] as! [String: Any]
          capabilities["uploads"] = ["supported": false, "reason": Self.designFixture?["uploadsReason"] ?? "Portrait uploads are unavailable."]
          capabilities["portraitGeneration"] = ["supported": false, "reason": Self.designFixture?["generationReason"] ?? "Portrait generation is unavailable."]
          bootstrap["capabilities"] = capabilities; object = bootstrap
        }
        // A distributed build newer than any local build, so the update banner shows.
        if ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_APP_UPDATE"] == "1" {
          object = (object as! [String: Any]).merging(["nativeApp": ["latestBuild": 999, "updateUrl": "https://testflight.apple.com/join/FIXTURE"]]) { $1 }
        }
        if UIConnectionLoss.now == .runtime, var bootstrap = object as? [String: Any] {
          bootstrap["connection"] = ["connected": false, "code": "closed"]
          object = bootstrap
        }
        if ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_OUTAGE"] == "1" {
          status = 503; object = ["error": "Fixture: the app server is unreachable"]
        } else if ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_DISCONNECTED"] == "1" {
          // A fresh installation with no harness set up (`not_configured`).
          object = (object as! [String: Any]).merging(["bots": [], "connection": ["connected": false, "code": "not_configured", "detail": "Fixture: no assistant harness is set up."]]) { $1 }
        }
      } else if Self.testingDecisions && path == "/api/bots/ranch/confirmations/invoice" {
        if !Self.unexpectedDecision && body["decision"] as? String == "declined" && body["note"] as? String == "Wait" {
          Self.decided = true
          object = ["ok": true]
        } else {
          status = 409
          Self.unexpectedDecision = true
          object = ["error": "Unexpected decision"]
        }
      } else if Self.testingDecisions && path == "/api/bots/ranch/learning" {
        object = ["settings": ["autoApply": false, "memoryCharBudget": 12000, "skillCountBudget": 40] as [String: Any],
          "entries": [], "skills": [], "pending": [Self.learningChange]]
      } else if Self.testingDecisions && path == "/api/today" {
        object = ["confirmations": Self.confirmations, "items": [], "events": [], "unavailableBots": [],
          "learningProposals": [["botId": "ranch", "botName": "Ranch hand", "revision": Self.learningChange] as [String: Any]],
          "generatedAt": "2026-10-01T13:30:00Z", "since": Self.todaySince, "frontier": "0", "hasMore": false]
      } else if Self.testingDecisions && path == "/api/bots/ranch/conversation" {
        object = ["botId": "ranch", "messages": [], "activity": ["state": "blocked"], "files": [],
          "attention": [], "draft": Self.draft, "confirmations": Self.confirmations]
      } else if ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_STOPPED"] == "1",
        let stopped = Self.stoppedChats[path.components(separatedBy: "/").dropLast().last ?? ""], path.hasSuffix("/conversation") {
        object = stopped
      } else if path.hasSuffix("/conversation"), Self.createdBots.contains(where: { path == "/api/bots/\($0["id"] as? String ?? "")/conversation" }) {
        // A newly made assistant has no messages yet.
        object = ["botId": path.components(separatedBy: "/")[3], "messages": [], "activity": ["state": "idle"],
          "approvals": [], "files": [], "attention": [], "draft": Self.draft, "readPosition": Self.readPosition]
      } else if path.hasSuffix("/conversation") {
        if let delay = Self.conversationDelay, Self.delayedReads.remove(ObjectIdentifier(self)) == nil {
          // Each read is answered after the delay, and a read of a chat not on screen yet, as Home's
          // read-ahead is, only once it shows, so a slow host's tap still finds the chat uncached. Reads
          // wait without blocking the one thread the fixture's reads share.
          let read = Parked(read: self, runLoop: CFRunLoopGetCurrent(), botId: path.components(separatedBy: "/")[3])
          if Self.openedChats.contains(read.botId) { read.answer(after: delay) } else { Self.parkedReads.append(read) }
          return
        }
        object = [
          "botId": path.components(separatedBy: "/")[3], "messages": Self.messages,
          // The streamed reply's run stays active until its saved copy lands, so the live reply applies.
          "activity": ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_STREAM_SETTLE"] != nil && !Self.streamSaved
            ? ["state": "thinking", "runId": "stream-run"] : ["state": "idle"],
          "approvals": [], "files": [], "attention": [],
          "draft": Self.draft, "readPosition": Self.readPosition,
        ]
        if ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_ROUTINE_RUNS"] == "1" {
          object = ["botId": path.components(separatedBy: "/")[3], "messages": TranscriptFixtures.routineMessages, "earlier": 0,
            "activity": ["state": "idle"], "approvals": [], "files": [], "attention": [], "draft": Self.draft]
        }
        if let conversation = Self.designFixture?["conversation"] as? [String: Any] {
          object = Self.questionAnswered && Self.designFixture?["screen"] as? String == "questions"
            ? Self.designFixture?["afterAnswer"] ?? conversation : conversation
        }
        if Self.designFixture?["screen"] as? String == "recovery" {
          var value = (Self.retried ? Self.designFixture?["afterRetry"] : Self.designFixture?["conversation"]) as! [String: Any]
          value["draft"] = Self.draft
          if let claim = Self.retryClaim { value["retry"] = claim }
          object = value
        }
        if let questions = ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_QUESTION"] {
          // "2" asks three questions: one choice, several choices, and a written answer.
          let asked: [[String: Any]] = questions == "2" ? TranscriptFixtures.questions : [["id": "plan", "prompt": "Your plan", "options": ["First", "Second"]]]
          object = ["botId": "ranch", "messages": Self.questionAnswered ? Self.messages : [],
            "activity": ["state": Self.questionAnswered ? "idle" : "blocked"], "approvals": [], "files": [],
            "attention": Self.questionAnswered ? [] : [["id": "fixture-question", "kind": "clarify", "title": "Which plan?", "detail": "Choose a suggestion or write your own answer.", "questions": asked]],
            "draft": Self.draft]
        }
        if ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_RETRY"] != nil {
          var value = object as! [String: Any]
          value["activity"] = ["state": Self.retried ? "idle" : "failed", "detail": Self.retried ? NSNull() as Any : "The weather service did not answer." as Any]
          if let claim = Self.retryClaim { value["retry"] = claim }
          object = value
        }
        if ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_LONG_HISTORY"] == "1" {
          // The server's history window (src/shared/history.ts): `start` pins the oldest loaded
          // message, `turns` adds that many turns above it, and no start means the latest page.
          // `before` reads only the turns before that message, and the answer names it.
          let query = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?.queryItems ?? []
          let before = query.first { $0.name == "before" }?.value
          let start = before ?? query.first { $0.name == "start" }?.value
          var turns = Int(query.first { $0.name == "turns" }?.value ?? "") ?? 0
          var end = start.flatMap { id in Self.messages.firstIndex { $0["id"] as? String == id } } ?? -1
          let page = before != nil && end >= 0
          if end < 0 { end = Self.messages.count; turns = max(turns, 20) }
          var from = end
          while from > 0 && turns > 0 { from -= 1; if Self.messages[from]["role"] as? String == "user" { turns -= 1 } }
          var window = object as! [String: Any]
          window["messages"] = Array(Self.messages[from..<(page ? end : Self.messages.count)]); window["earlier"] = from; window["earlierFiles"] = 0
          if page { window["before"] = before }
          window["sessionId"] = TranscriptFixtures.longSession
          object = window
        }
        if ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_LIVE_ACTIVITY"] == "1" {
          object = [
            "botId": path.components(separatedBy: "/")[3],
            "messages": [["id": "fixture-answer", "role": "assistant", "text": "I'll check the current weather for the ranch.", "reasoning": "Fixture exposed reasoning: current weather needs a fresh forecast."]],
            "activity": ["state": "working", "detail": "Checking the latest forecast"],
            "toolCalls": [["id": "fixture-search", "name": "web_search", "arguments": "{\"query\":\"Texas ranch weather forecast\"}", "status": "running"]],
            "approvals": [], "files": [], "attention": [], "draft": Self.draft, "readPosition": Self.readPosition,
          ]
        }
        if ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_EXPERIENCE"] == "1" {
          object = ["botId": path.components(separatedBy: "/")[3], "messages": [["id": "fixture-cards", "role": "assistant", "text": "Fixture grocery suggestion.\n```agent-ui\n{\"version\":1,\"cards\":[{\"id\":\"groceries\",\"type\":\"checklist\",\"title\":\"Grocery checklist\",\"items\":[{\"id\":\"milk\",\"text\":\"Milk\"},{\"id\":\"eggs\",\"text\":\"Eggs\"}]}]}\n```"]], "activity": ["state": "idle"], "approvals": [], "files": [], "attention": [], "draft": Self.draft, "readPosition": Self.readPosition]
        }
        if ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_CHAT_CARDS"] == "1" {
          object = ["botId": path.components(separatedBy: "/")[3], "messages": Self.chatCardMessages, "activity": ["state": "idle"],
            "approvals": [], "files": [], "attention": [], "draft": Self.draft, "readPosition": Self.readPosition]
        }
        if ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_REPLY_EXTRAS"] == "1" {
          let messages = Self.replyExtraMessages
          let files = messages.flatMap { $0["files"] as? [[String: Any]] ?? [] }
          object = ["botId": path.components(separatedBy: "/")[3], "messages": messages, "activity": ["state": "idle"],
            "approvals": [], "files": files, "attention": [], "draft": Self.draft, "readPosition": Self.readPosition]
        }
        if ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_INLINE_UI"] == "1" {
          let html = "<h3>Hay supply planner</h3><p>Explicit simulator fixture.</p><button id='compare' onclick=\"document.getElementById('days').textContent='40 days';document.getElementById('extra').hidden=false\">Compare supply</button><p id='days'>24 days</p><p id='extra' hidden>At half a bale per day, twenty bales lasts forty days.</p>"
          let payload: [String: Any] = ["version": 1, "title": "Hay supply planner", "html": html]
          let data = try! JSONSerialization.data(withJSONObject: payload)
          let text = "Twelve bales lasts about 24 days. Compare a larger supply below.\n\n```wildbots-html\n" + String(decoding: data, as: UTF8.self) + "\n```"
          object = ["botId": path.components(separatedBy: "/")[3], "messages": [["id": "inline-fixture", "role": "assistant", "text": text]], "activity": ["state": "idle"], "approvals": [], "files": [], "attention": [], "draft": Self.draft, "readPosition": Self.readPosition]
        }
        if ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_HANDOFF"] == "1" {
          let attention: [[String: Any]] = Self.handoffOpen ? [["id": "fixture-handoff", "kind": "computer", "title": "Take over the computer?",
            "detail": "The fixture bank wants a code from your phone.",
            "computer": ["epoch": "fixture-epoch", "sessionId": "fixture-session", "reason": "The fixture bank wants a code from your phone.",
              "whatToDo": "Enter the code, then press Hand back."]]] : []
          object = ["botId": path.components(separatedBy: "/")[3], "sessionId": "fixture-session",
            "messages": [["id": "handoff-fixture", "role": "assistant", "text": Self.handoffOpen ? "The bank sign-in needs you." : "Thanks, I'll check the page again."]],
            "activity": ["state": Self.handoffOpen ? "blocked" : "idle"], "files": [], "attention": attention,
            "draft": Self.draft, "readPosition": Self.readPosition]
        }
        if ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_LIVE_COMPUTER"] == "1" {
          object = ["botId": path.components(separatedBy: "/")[3], "messages": [["id": "fixture-answer", "role": "assistant", "text": "Opening the supply site."]],
            "activity": ["state": "working", "detail": "Opening the supply site"],
            "toolCalls": [["id": "fixture-browse", "name": "browser_navigate", "arguments": "{\"url\":\"https://supply.example.test\"}", "status": "running"]],
            "files": [], "attention": [], "draft": Self.draft, "readPosition": Self.readPosition]
        }
        if ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_VAULT"] == "1" {
          let requests: [[String: Any]] = [
            ["method": "vault.save_login", "origin": "https://school.example.test", "site": "Fixture school portal"],
            ["method": "vault.code", "origin": "https://school.example.test", "site": "school.example.test", "hint": "Enter the fixture verification code."],
            ["method": "secret", "envVar": "FIXTURE_API_TOKEN", "prompt": "Enter an explicit fixture token."]
          ]
          var attention: [[String: Any]] = []
          if Self.secureIndex < requests.count {
            var secure = requests[Self.secureIndex]; secure["epoch"] = "fixture-epoch"; secure["sessionId"] = "fixture-session"
            attention = [["id": "fixture-secure-\(Self.secureIndex)", "kind": "secure", "title": "WildBots needs secure input", "detail": "Explicit simulator fixture request.", "secure": secure]]
          }
          object = ["botId": path.components(separatedBy: "/")[3], "sessionId": "fixture-session", "messages": [["id": "vault-fixture", "role": "assistant", "text": "Fixture browser task needs a login. Enter it in the secure request below."]], "activity": ["state": attention.isEmpty ? "idle" : "blocked"], "files": [], "attention": attention, "draft": Self.draft, "readPosition": Self.readPosition]
        }
      } else if path.hasSuffix("/vault") {
        object = ["botId": path.components(separatedBy: "/")[3], "profile": "default", "scope": "profile", "owner": "WildBots", "notice": "Explicit simulator fixture. Logins belong to this profile and follow its household access.", "items": Self.vaultItems, "sources": [
          ["name": "local", "displayName": "WildBots saved logins", "enabled": true, "installed": true]
        ]]
      } else if path.hasSuffix("/requests/fixture-question"), method == "POST" {
        if let error = Self.designFixture?["answerError"] as? String, !Self.questionFailed {
          Self.questionFailed = true; status = 503; object = ["error": error]
        } else {
          Self.questionAnswered = true
          let answers = body["answers"] as? [String: String] ?? [:]
          Self.messages = [["id": "answer-received", "role": "assistant", "text": answers.count > 1
            ? answers.keys.sorted().map { "\($0): \(answers[$0] ?? "")" }.joined(separator: "; ")
            : "Received plan: \(answers["plan"] ?? "")"]]
          object = ["ok": true]
        }
      } else if path.hasSuffix("/vault/logins"), method == "POST" {
        Self.vaultItems.append(["id": "added-login", "kind": "login", "label": body["label"] ?? "", "origin": body["origin"] ?? "", "createdAt": "2026-10-02T12:00:00Z", "identifier": body["identifier"] ?? "", "identifierType": body["identifierType"] ?? "username", "hasOtp": false, "backend": "local", "canRemove": true])
        if ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_VAULT_ADD_CANCELLED"] == "1" {
          client?.urlProtocol(self, didFailWithError: URLError(.cancelled)); return
        }
        object = ["id": "added-login"]
      } else if path.contains("/vault/logins/"), method == "DELETE" {
        Self.vaultItems.removeAll { $0["id"] as? String == request.url!.lastPathComponent }; object = ["removed": true]
      } else if path.contains("/secure-requests/") {
        if ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_SECURE_UNCERTAIN"] == "1" {
          status = 502; object = ["error": "Synthetic secret echo must never appear: fixture-password"]
        } else {
          Self.secureIndex += 1; object = ["status": "ok"]
        }
      } else if path == "/api/groups" {
        if method == "POST" {
          let room: [String: Any] = ["room_id": body["requestId"] ?? "room", "name": body["name"] ?? "Group", "members": (body["botIds"] as? [String] ?? []).map { id -> [String: Any] in ["member_id": id, "profile": id, "handle": id, "display_name": Self.bots.first { $0["id"] as? String == id }?["name"] ?? id] }]
          Self.groupRooms.append(room); object = ["room": room]
        } else { Self.groupCatalogReads += 1; object = ["supported": true, "canSend": true, "rooms": Self.groupRooms] }
      } else if path.hasPrefix("/api/groups/") {
        if method == "PATCH", let ids = body["botIds"] as? [String], !Self.groupRooms.isEmpty {
          let review = body["rosterReview"] as? [String: Any]
          if review?["shareConversation"] as? Bool == true && ids == ["ranch", "kitchen"] {
            Self.groupRooms[0]["members"] = ids.map { ["member_id": $0, "profile": $0, "handle": $0] }
            object = ["room": Self.groupRooms[0]]
          } else {
            status = 409
            object = ["error": "Review the current group."]
          }
        } else if path.hasSuffix("/messages") {
          let event: [String: Any] = ["event_id": body["requestId"] ?? "event", "seq": Self.groupEvents.count + 1, "kind": "message.user", "created_at": Date().timeIntervalSince1970, "payload": ["text": body["text"] ?? "", "thread_id": body["threadId"] ?? "thread-1"],
            "sender": ["id": "native-test", "name": "Local test member"]]
          Self.groupEvents.append(event); object = ["accepted": true]
          if ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_GROUP"] == "1" { Self.groupReplyPending = true }
        } else if path.hasSuffix("/context") {
          let lead = body["leadMemberId"] as? String
          let context: [String: Any] = ["purpose": body["purpose"] ?? "", "notes": body["notes"] ?? "", "routing": lead == nil ? "everyone" : "lead", "lead_member_id": lead ?? ""]
          Self.groupContext = context
          object = ["context": context, "event": ["event_id": "context-\(Self.groupEvents.count + 1)", "seq": Self.groupEvents.count + 1, "kind": "room.context_set", "created_at": Date().timeIntervalSince1970, "payload": context]]
        } else if path.hasSuffix("/log") {
          var page: [String: Any] = ["events": Self.groupEvents, "cursor": Self.groupEvents.count, "has_more": false]
          // Like the app server, `state=1` brings the room state along.
          if request.url?.query?.contains("state=1") == true { page["state"] = Self.groupState }
          object = page
        } else { object = Self.groupState }
      } else if path.hasSuffix("/routine-runs") {
        // Routine runs among the turns: on with AGENT_INTERFACE_UI_ROUTINE_RUNS=1, empty otherwise.
        object = ["runs": ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_ROUTINE_RUNS"] == "1" ? TranscriptFixtures.routineRuns : [], "unavailable": []]
      } else if path.hasSuffix("/results/rr-quiet") {
        object = ["messages": [], "previewOnly": false]
      } else if path.contains("/routines/") && path.contains("/results/"), let output = TranscriptFixtures.routineOutputs[request.url!.lastPathComponent] {
        object = ["messages": [["id": "\(request.url!.lastPathComponent)-output", "role": "assistant", "text": output]], "previewOnly": false]
      } else if path.contains("/routines/") && path.hasSuffix("/results") {
        object = [["id": "fixture-run", "title": "Morning brief", "startedAt": "2026-10-02T12:00:00Z", "previewOnly": false]]
      } else if path.contains("/routines/") && path.contains("/results/") {
        object = ["messages": [["id": "fixture-output", "role": "assistant", "text": "Fixture saved routine output: the pasture gate is closed."]], "previewOnly": false]
      } else if path == "/api/tasks", method == "POST", let title = body["title"] as? String,
        let botId = body["botId"] as? String, body["notify"] as? Bool == true {
        let task: [String: Any] = ["id": "tracked-1", "title": title, "botId": botId, "botName": "Ranch hand",
          "status": "working", "revision": 1, "delivery": "accepted"]
        Self.trackedTasks.append(task)
        object = ["task": task]
      } else if path == "/api/tasks/tracked-1", method == "PATCH", var task = Self.trackedTasks.first,
        let revision = task["revision"] as? Int, revision == body["revision"] as? Int {
        task["revision"] = revision + 1
        if let followUp = body["followUpAt"] { task["followUpAt"] = followUp }
        if body["resume"] as? Bool == true {
          task["status"] = "working"
          task["summary"] = "Fixture resume sent"
        } else if body["reopen"] as? Bool == true { task["status"] = "working" }
        else if let next = body["status"] as? String { task["status"] = next }
        Self.trackedTasks[0] = task
        object = ["task": task]
      } else if path == "/api/tasks/tracked-1", method == "DELETE", let revision = Self.trackedTasks.first?["revision"] as? Int,
        request.url?.query == "revision=\(revision)" {
        Self.trackedTasks.removeFirst()
        object = ["ok": true]
      } else if path == "/api/tasks", method == "GET", request.url?.query == "status=done" {
        object = ["tasks": Self.trackedTasks.filter { $0["status"] as? String == "done" }]
      } else if path == "/api/lists", method == "GET" {
        let item: [String: Any] = ["id": "fixture-milk", "text": "Milk", "addedBy": ["person": "Fixture"], "addedAt": "2026-10-01T12:00:00.000Z"]
        object = ["lists": [["id": "fixture-groceries", "name": "Groceries", "items": [item]]]]
      } else if path == "/api/reminders", method == "GET" {
        object = ["you": "fixture@example.com", "members": [[String: Any]](), "reminders": [[String: Any]]()]
      } else if path == "/api/today", ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_TODAY_REVIEW"] == "1" {
        object = Self.reviewOverview()
      } else if path == "/api/today/reviewed", method == "PUT" {
        if body["botId"] as? String != "ranch" || body["messageId"] as? String != "fixture-cards" {
          status = 400; object = ["error": "Unexpected source"]
        } else if !Self.failedReview {
          Self.failedReview = true
          status = 409; object = ["error": "Review unavailable. Try again."]
        } else if let id = body["cardId"] as? String {
          Self.reviewedCards.insert(id)
        }
      } else if path == "/api/today", let overview = Self.designFixture?["overview"] {
        // Design-only transport states. A pending response lets the tour capture real loading UI.
        if Self.designFixture?["mode"] as? String == "loading" { return }
        Self.todayReads += 1
        if Self.designFixture?["mode"] as? String == "stale", Self.todayReads > 1 {
          status = 503; object = ["error": "Fixture connection interrupted."]
        } else { object = overview }
      } else if path == "/api/today" {
        let events: [[String: Any]] = Self.todayFrontier == "0" ? [["id": "fixture-completed", "botId": "ranch", "kind": "completed", "title": "Fixture routine completed", "occurredAt": "2026-10-01T13:00:00Z"]] : Self.todayFrontier == "1" ? [["id": "fixture-late-import", "botId": "ranch", "kind": "completed", "title": "Fixture late imported completion", "occurredAt": "2026-09-28T13:00:00Z"]] : []
        object = ["tasks": Self.trackedTasks.filter { $0["status"] as? String != "done" }, "generatedAt": "2026-10-01T13:30:00Z", "since": Self.todaySince, "frontier": Self.todayFrontier == "0" ? "1" : "2", "hasMore": Self.todayFrontier == "0", "items": [["botId": "ranch", "botName": "Ranch hand", "activity": ["state": "done"], "approvals": [], "attention": [], "files": [], "latestMessage": ["id": "fixture-today", "text": "Fixture: pasture inspection finished.", "createdAt": "2026-10-01T13:00:00Z"]]], "events": events, "unavailableBots": []]
      } else if path == "/api/today/seen" {
        let expectedFrontier = Self.todayFrontier == "0" ? "1" : "2"
        if body["frontier"] as? String != expectedFrontier || body["seenAt"] as? String != "2026-10-01T13:30:00Z" {
          status = 400; object = ["error": "Acknowledge the exact returned snapshot frontier and time"]
        } else { Self.todayFrontier = expectedFrontier; Self.todaySince = body["seenAt"] as? String ?? Self.todaySince }
      } else if Self.designFixture?["screen"] as? String == "memory", path.hasPrefix("/api/bots/ranch/memory") {
        if method == "GET", Self.designFixture?["mode"] as? String == "loading" {
          return // Dedicated loading capture: no response until this fixture process terminates.
        }
        let result = Self.memoryResponse(path: path, method: method, body: body)
        if method != "GET", result.status == 200, let delay = Self.designFixture?["memoryWriteDelayMs"] as? Double {
          Self.lock.unlock(); Thread.sleep(forTimeInterval: delay / 1000); Self.lock.lock()
        }
        status = result.status; object = result.object
      } else if path.hasSuffix("/memory") || path.hasSuffix("/memory/memory") {
        if method == "PATCH" { Self.memoryEntries = (body["entries"] as? [[String: Any]] ?? []).enumerated().map { index, entry in var entry = entry; if entry["id"] == nil { entry["id"] = "m-new-\(index)" }; return entry } }
        if method == "DELETE" { Self.memoryEntries.removeAll { $0["id"] as? String == body["entryId"] as? String } }
        object = ["botId": "ranch", "profile": "default", "scope": "profile", "owner": "WildBots", "documents": [["target": "memory", "label": "Memory", "revision": "fixture-revision", "enabled": true, "entries": Self.memoryEntries, "charLimit": 2200, "charCount": 42]], "notice": "Explicit simulator fixture. Saved edits refresh at the next safe turn boundary without changing chat history."]
      } else if path.hasSuffix("/cards/trip/state"), path != "/api/bots/personal/messages/check/cards/trip/state" {
        status = 404
        object = ["error": "Itinerary belongs to a different message."]
      } else if path.contains("/cards/") && path.hasSuffix("/state") {
        if method == "PUT", ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_CHECKLIST_RETRY"] == "1",
          !Self.failedChecklistOnce {
          Self.failedChecklistOnce = true
          Self.lock.unlock(); Thread.sleep(forTimeInterval: 2); Self.lock.lock()
          status = 409
          object = ["error": "Fixture save failed."]
        } else {
          if method == "PUT" { Self.cardState = body }
          object = Self.cardState
        }
      } else if path.hasSuffix("/run") && path.hasPrefix("/api/routines/") {
        let nextId = body["requestId"] as? String ?? ""
        if nextId == Self.trialRequestId { status = 409; object = ["error": "A completed run needs a new request ID"] }
        else {
          Self.trialCount += 1; Self.trialRequestId = nextId
          if Self.trialCount == 1 { status = 503; object = ["error": "Fixture uncertain admission"] }
          else { object = ["requestId": nextId, "routineId": "trial", "botId": "ranch", "status": "completed", "message": "Fixture second run uses a fresh request ID", "startedAt": "2026-10-01T13:00:00Z", "finishedAt": "2026-10-01T13:01:00Z"] }
        }
      } else if path.contains("/runs/") && path.hasPrefix("/api/routines/") {
        object = ["requestId": Self.trialRequestId ?? "", "routineId": "trial", "botId": "ranch", "status": "completed", "message": "Fixture first run completed", "startedAt": "2026-10-01T13:00:00Z", "finishedAt": "2026-10-01T13:01:00Z"]
      } else if path == "/api/routines/templates" {
        object = [
          ["id": "morning", "name": "Morning brief", "schedule": "0 7 * * *", "description": "Fixture morning brief from connected sources.", "prompt": "Read the calendar and report today's household tasks. Do not modify anything."],
          ["id": "meals", "name": "Weekly meal plan", "schedule": "0 16 * * 0", "description": "Dinner ideas on Sunday.", "prompt": "Plan weeknight dinners and a grocery list."],
        ]
      } else if path == "/api/routines/preview" {
        let weekly = body["schedule"] as? String == "0 16 * * 0"
        let dates = weekly ? ["2026-10-25T21:00:00Z", "2026-11-01T22:00:00Z"] : ["2026-10-02T12:00:00Z", "2026-10-03T12:00:00Z", "2026-10-04T12:00:00Z"]
        object = ["botId": body["botId"] ?? "ranch", "schedule": body["schedule"] ?? "0 7 * * *", "timezone": body["timezone"] ?? "America/Chicago", "nextRuns": dates, "kind": "cron"]
      } else if path == "/api/google" {
        object = Self.googleStatus()
      } else if path.hasPrefix("/api/google/") && path.hasSuffix("/connect") {
        Self.googlePending = path.split(separator: "/").dropLast().last.map(String.init)
        object = ["url": "https://accounts.google.com/o/oauth2/v2/auth?state=fixture"]
      } else if path == "/api/google/finish", method == "POST" {
        if let service = Self.googlePending { Self.googleConnected.insert(service) }
        object = Self.googleStatus("Connected.")
      } else if path.hasPrefix("/api/google/") && path.hasSuffix("/disconnect") {
        if let service = path.split(separator: "/").dropLast().last { Self.googleConnected.remove(String(service)) }
        object = Self.googleStatus("Disconnected.")
      } else if path == "/api/integrations" {
        object = ["profile": "ranch", "canManage": true, "connections": [
          ["id": "workspace", "name": "Google Workspace", "category": "productivity", "owner": "WildBots", "profile": "ranch", "account": "test@localhost.invalid", "status": Self.integrationDisconnected ? "not_connected" : Self.integrationChecked ? "connected" : "configured", "detail": "Explicit simulator fixture. Credentials are configured; permissions are checked separately.", "permissions": [["id": "drive", "name": "Drive", "granted": NSNull()]], "actions": ["connect": true, "check": true, "disconnect": !Self.integrationDisconnected], "setup": [], "capabilities": [], "botIds": ["ranch"]],
          ["id": "github", "name": "GitHub", "category": "development", "owner": "WildBots", "profile": "ranch", "status": "expired", "detail": "This fixture account needs to sign in again.", "permissions": [], "actions": ["connect": true, "check": true, "disconnect": false], "setup": [], "capabilities": [], "botIds": ["ranch"]]
        ]]
      } else if path.hasPrefix("/api/integrations/") && path.hasSuffix("/connect") {
        object = ["kind": "instructions", "status": "pending", "flowId": "fixture-flow", "userCode": "WXYZ-1234", "message": "Enter this code on the sign-in page to finish connecting."]
      } else if path.hasPrefix("/api/integrations/flows/") {
        if method == "DELETE" {
          object = ["kind": "instructions", "status": "cancelled", "flowId": "fixture-flow", "message": "Sign-in cancelled."]
        } else {
          object = ["kind": "instructions", "status": "pending", "flowId": "fixture-flow", "userCode": "WXYZ-1234", "message": "Enter this code on the sign-in page to finish connecting."]
        }
      } else if path.hasPrefix("/api/integrations/") && path.hasSuffix("/disconnect") {
        Self.integrationDisconnected = true
        object = ["kind": "instructions", "status": "approved", "message": "Removed this profile's local Google grant."]
      } else if path.hasPrefix("/api/integrations/") && path.hasSuffix("/check") {
        Self.integrationChecked = true
        object = ["id": "workspace", "name": "Google Workspace", "category": "productivity", "owner": "WildBots", "profile": "ranch", "status": "connected", "detail": "Fixture check passed.", "permissions": [], "actions": ["connect": true, "check": true, "disconnect": false], "setup": [], "capabilities": [], "botIds": ["ranch"]]
      } else if path == "/api/computer" {
        let unavailable = ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_COMPUTER_UNAVAILABLE"] == "1"
        object = ["available": !unavailable, "running": !unavailable, "browserReady": !unavailable, "label": "Fixture host",
          "reason": unavailable ? "The fixture desktop is stopped." as Any : NSNull(),
          "control": Self.computerControl,
          "terminal": Self.terminalStatus]
      } else if path == "/api/computer/desktop", method == "POST" {
        Self.desktopTickets += 1
        object = ["path": "/api/computer/desktop/ws?ticket=fixture-\(Self.desktopTickets)",
          "expiresAt": ISO8601DateFormatter().string(from: Date().addingTimeInterval(30)), "viewerId": body["viewerId"] ?? "fixture-viewer-000001"]
      } else if path == "/api/auth/native/confirm", method == "POST" {
        Self.terminalConfirmed = true
        object = ["confirmedAt": ISO8601DateFormatter().string(from: Date())]
      } else if path == "/api/computer/terminal", method == "POST" {
        if (Self.terminalStatus["confirmationRequired"] as? Bool) == true {
          status = 401; object = ["error": "Confirm it's you to open the terminal.", "code": "reauthentication_required"]
        } else {
          Self.terminalTickets += 1
          // A real ticket is 43 base64url characters; the app refuses anything else.
          let ticket = "fixtureterminalticket" + String(repeating: "x", count: 19) + String(format: "%03d", Self.terminalTickets)
          object = ["path": "/api/computer/terminal/ws?ticket=\(ticket)",
            "expiresAt": ISO8601DateFormatter().string(from: Date().addingTimeInterval(30)),
            "sessionId": "fixture-terminal-session", "target": "wildbots@fixture-host"]
        }
      } else if path == "/api/computer/terminal/end", method == "POST" {
        if body["sessionId"] as? String == "fixture-terminal-session" { Self.terminalEnded += 1; object = ["ok": true] }
        else { status = 403; object = ["error": "This terminal belongs to another household member."] }
      } else if path.contains("/computer-handoffs/"), method == "POST" {
        object = ["status": Self.handoffOpen ? "ok" : "expired"]; Self.handoffOpen = false
      } else if path == "/api/computer/control", method == "POST" {
        // Handing back answers an open handoff, as the server does.
        if body["action"] as? String == "release" { Self.handoffOpen = false }
        Self.computerControl = body["action"] as? String == "take" ? ["kind": "human", "name": "Local test member", "mine": true] : ["kind": "idle"]
        object = ["available": true, "running": true, "browserReady": true, "label": "Fixture host", "reason": NSNull(),
          "control": Self.computerControl, "terminal": Self.terminalStatus]
      } else if path.hasSuffix("/draft") {
        if method == "PUT", ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_DRAFT_CONFLICT"] == "1",
          body["baseRevision"] as? Int == 0 {
          Self.draft = ["text": "Saved on my laptop", "attachments": [], "revision": 1, "reason": "edit", "sentRevision": 0]
          status = 409
          object = ["code": "draft_conflict", "error": "Draft changed", "draft": Self.draft]
        } else {
          if method == "PUT" { Self.draft = body }
          object = Self.draft
        }
      } else if path.hasSuffix("/read-position") {
        if method == "PUT" { Self.readPosition = body }
        object = Self.readPosition
      } else if path == "/api/connection/retry" {
        object = ["connected": true, "code": "ready", "version": Self.currentRevision, "revisionDate": "2026-10-14T16:20:00Z"]
      } else if path.hasSuffix("/messages"), let retryOf = body["retryOf"] as? String {
        // A retry repeats the person's message and, this time, the assistant answers. The draft stays.
        let id = body["requestId"] as? String ?? UUID().uuidString
        // "refused": the server refuses the retry, which the conversation then records as its claim.
        if ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_RETRY"] == "refused" || Self.designFixture?["retryMode"] as? String == "refused" {
          let receipt: [String: Any] = ["requestId": id, "status": "rejected", "message": "The gate service is offline."]
          Self.retryClaim = receipt.merging(["retryOf": retryOf]) { $1 }
          Self.receipts[id] = receipt
          object = receipt
        } else if Self.designFixture?["retryMode"] as? String == "checking" {
          let receipt: [String: Any] = ["requestId": id, "status": "uncertain"]
          Self.retryClaim = receipt.merging(["retryOf": retryOf]) { $1 }; Self.receipts[id] = receipt; object = receipt
        } else {
          Self.retried = true
          Self.messages += [["id": id, "role": "user", "text": body["text"] ?? "", "sender": ["id": "native-test", "name": "Local test member"]],
            ["id": "retry-answer", "role": "assistant", "text": "Retried \(retryOf): the north gate is closed and the battery reads 80%."]]
          let receipt: [String: Any] = ["requestId": id, "status": "accepted", "messageId": id]
          Self.receipts[id] = receipt
          object = receipt
        }
      } else if path.hasSuffix("/messages") {
        let id = body["requestId"] as? String ?? UUID().uuidString
        // `turn: none`, as the retired runtime answered a typed stop phrase: accepted, but nothing was admitted or saved.
        if ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_STOP_PHRASE"] == "1" {
          let receipt: [String: Any] = ["requestId": id, "status": "accepted", "turn": "none", "message": "Voice chat ended. Nothing was sent to the assistant."]
          Self.receipts[id] = receipt
          object = receipt
        } else {
        if ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_CHAT_CARDS"] == "1" {
          Self.chatCardMessages.append(["id": id, "role": "user", "text": body["text"] ?? "", "sender": ["id": "native-test", "name": "Local test member"]])
        }
        Self.messages.append([
          "id": id, "role": "user", "text": body["text"] ?? "",
          "sender": ["id": "native-test", "name": "Local test member"],
        ])
        Self.draft = ["text": "", "attachments": []]
        let receipt: [String: Any] = ["requestId": id, "status": "accepted", "messageId": id]
        Self.receipts[id] = receipt
        object = receipt
        }
      } else if path.hasPrefix("/api/submissions/") {
        object =
          Self.receipts[request.url!.lastPathComponent] ?? [
            "requestId": request.url!.lastPathComponent, "status": "uncertain",
          ]
      } else if path.hasSuffix("/skills") {
        if Self.designFixture?["screen"] as? String == "models" {
          let kind = request.url!.lastPathComponent
          if method == "PUT" { print("DESIGN_CATALOG_PUT \(kind) \((body["ids"] as? [String] ?? []).sorted())") }
          let failureKey = "\(method == "GET" ? "load" : "save")-\(kind)"
          if Self.designFixture?["failCapability"] as? String == failureKey,
            Self.designFailures.insert(failureKey).inserted {
            status = 503
            let errorKey = method == "GET" ? "capabilityLoadError" : kind == "skills" ? "skillSaveError" : "capabilitySaveError"
            object = ["error": Self.designFixture?[errorKey] ?? "Catalog request failed."]
          } else if method == "GET" {
            object = Self.designCatalogs[kind] ?? []
          } else {
            let ids = body["ids"] as? [String] ?? []
            let items = Self.designCatalogs[kind] ?? []
            let known = Set(items.compactMap { $0["id"] as? String })
            if !Set(ids).isSubset(of: known) {
              status = 422; object = ["error": "Unknown catalog choice."]
            } else {
              Self.designCatalogs[kind] = items.map { item in
                var value = item; value["enabled"] = ids.contains(item["id"] as? String ?? ""); return value
              }
              object = ["ok": true]
            }
          }
        } else if ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_CATALOG_FAILURE"] == "1",
          method == "GET"
        {
          status = 503
          object = ["error": "Catalog unavailable for this test"]
        } else if method == "GET" {
          // With the automation fixture, one catalog skill is also the assistant's installed ranch/fences skill.
          object = path.hasSuffix("/skills") && ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_AUTOMATION"] == "1"
            ? Self.items + [["id": "ranch/fences", "name": "ranch/fences", "description": "Fixture pasture inspection instructions", "enabled": true]]
            : Self.items
        } else {
          let ids = body["ids"] as? [String] ?? []
          Self.items = Self.items.map {
            var item = $0
            item["enabled"] = ids.contains(item["id"] as? String ?? "")
            return item
          }
        }
      } else if path == "/api/preferences/main" {
        // As the server: only the member's own personal assistant, and a new one starts without check-ins.
        let botId = body["botId"] as? String
        if let botId, botId != "personal", !Self.createdBots.contains(where: {
          $0["id"] as? String == botId && $0["ownerId"] as? String == "native-test" && $0["shared"] as? Bool == false
        }) {
          status = 409; object = ["error": "That assistant can't be your main assistant. Shared with the household.", "code": "main_not_personal"]
        } else {
          if Self.preferences["mainBotId"] as? String != botId {
            Self.preferences["checkIns"] = nil
            Self.preferences["morningBrief"] = nil
          }
          Self.preferences["mainBotId"] = botId
          object = Self.preferences
        }
      } else if path == "/api/preferences/check-ins" {
        // The server keeps the allowance when a save leaves it out, and starts it off.
        var saved = body
        saved["allowUnattendedActions"] = body["allowUnattendedActions"]
          ?? (Self.preferences["checkIns"] as? [String: Any])?["allowUnattendedActions"] ?? false
        Self.preferences["checkIns"] = saved
        object = Self.preferences
      } else if path == "/api/preferences/morning-brief" {
        Self.preferences["morningBrief"] = body
        object = Self.preferences
      } else if path == "/api/preferences/models" {
        if Self.designFixture?["screen"] as? String == "models" { print("DESIGN_FAVORITES_PUT \(body)") }
        if Self.designFixture?["failFavorite"] as? Bool == true, Self.designFailures.insert("favorite").inserted {
          status = 503; object = ["error": Self.designFixture?["favoriteError"] ?? "Favorites could not be saved."]
        } else {
          Self.preferences["modelFavorites"] = body["modelFavorites"]
          object = ["modelFavorites": Self.preferences["modelFavorites"] ?? []]
        }
      } else if path.hasSuffix("/inference") {
        if method == "PATCH", body["reasoning"] as? String == "ultra", Self.designFixture?["failInference"] as? Bool == true,
          Self.designFailures.insert("inference").inserted {
          status = 503; object = ["error": Self.designFixture?["inferenceError"] ?? "The conversation setting could not be saved."]
        } else {
          if method == "PATCH" { for (key, value) in body { Self.inference[key] = value } }
          object = Self.inference
        }
      } else if path == "/api/preferences" {
        // A slow settings save, so a test can change a choice again while one is out.
        if method == "PATCH", let delay = ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_PREFERENCES_DELAY_MS"].flatMap(Double.init) {
          Self.lock.unlock(); Thread.sleep(forTimeInterval: delay / 1000); Self.lock.lock()
        }
        if method == "PATCH" && Self.preferencesFailures > 0 {
          Self.preferencesFailures -= 1; status = 503; object = ["error": "Fixture settings save failed"]
        } else {
          if method == "PATCH" {
            // RFC 7396 merge-patch matching `PATCH /api/preferences`: omitted keys keep their saved
            // values, explicit JSON `null` removes nullable keys, and server-owned keys stay intact.
            let protectedKeys: Set<String> = ["modelFavorites", "mainBotId", "checkIns", "morningBrief"]
            for (key, value) in body where !protectedKeys.contains(key) {
              if value is NSNull {
                Self.preferences.removeValue(forKey: key)
              } else if key == "notifications", let patchDict = value as? [String: Any] {
                var merged = (Self.preferences["notifications"] as? [String: Any]) ?? [:]
                for (nKey, nVal) in patchDict {
                  if nVal is NSNull { merged.removeValue(forKey: nKey) }
                  else { merged[nKey] = nVal }
                }
                Self.preferences["notifications"] = merged
              } else {
                Self.preferences[key] = value
              }
            }
          }
          object = Self.preferences
        }
      } else if path.hasSuffix("/uploads"), method == "POST", Self.designFixture?["screen"] as? String == "avatar" {
        if let start = requestData.range(of: Data("\r\n\r\n".utf8)),
          let end = requestData.range(of: Data("\r\n--".utf8), options: .backwards), start.upperBound <= end.lowerBound,
          String(decoding: requestData[..<start.lowerBound], as: UTF8.self).contains("image/png")
        {
          let data = requestData.subdata(in: start.upperBound..<end.lowerBound)
          let id = "fixture-upload-\(Self.uploadedPortraits.count + 1)"
          Self.uploadedPortraits["/api/files/\(id)"] = data
          object = ["id": id, "name": "fixture-uploaded-portrait.png", "mime": "image/png", "size": data.count, "url": "/api/files/\(id)"]
          print("DESIGN_PORTRAIT_UPLOAD \(id) \(data.count)")
        } else {
          print("DESIGN_PORTRAIT_UPLOAD_EMPTY body=\(request.httpBody?.count ?? -1) stream=\(request.httpBodyStream != nil) bytes=\(requestData.count)")
          status = 400; object = ["error": "Fixture expected a PNG multipart upload."]
        }
      } else if path.hasSuffix("/avatar"), method == "PUT", Self.designFixture?["screen"] as? String == "avatar",
        let bot = Self.bots.first(where: { path == "/api/bots/\($0["id"] as? String ?? "")/avatar" }), let id = bot["id"] as? String
      {
        if let error = Self.designFixture?["failAvatarSave"] as? String, !Self.designAvatarSaveFailed {
          Self.designAvatarSaveFailed = true; status = 503; object = ["error": error]
          print("DESIGN_AVATAR_PUT_FAILED \(id)")
        } else {
          Self.settingsOverrides[id] = bot.merging(["avatar": body]) { $1 }; object = body
          print("DESIGN_AVATAR_PUT \(id) \(String(data: try! JSONSerialization.data(withJSONObject: body, options: [.sortedKeys]), encoding: .utf8)!)")
        }
      } else if path.hasSuffix("/avatar"), let index = Self.createdBots.firstIndex(where: { path.hasPrefix("/api/bots/\($0["id"] as? String ?? "")/") }) {
        if Self.avatarFailures > 0 {
          status = 503; object = Self.avatarFailure()
        } else {
          Self.createdBots[index]["avatar"] = body
          object = body
        }
      } else if path.hasSuffix("/avatar") {
        if Self.avatarFailures > 0 {
          status = 503; object = Self.avatarFailure()
        } else {
          Self.avatar = body
          object = body
        }
      } else if path == "/api/routines", method == "GET", Self.designFixture?["screen"] as? String == "work", Self.designFixture?["mode"] as? String == "routines-error" {
        status = 409; object = ["error": "routines is unavailable"]
      } else if path == "/api/routines", method == "GET", Self.designFixture?["screen"] as? String == "work", Self.designFixture?["mode"] as? String == "no-routines" {
        object = []
      } else if path == "/api/routines", method == "GET" {
        object = Self.routines
      } else if path == "/api/routines/trial", method == "PUT", body["revision"] as? Int == 1,
                ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_ROUTINE_CONFLICT"] == "1",
                let index = Self.routines.firstIndex(where: { $0["id"] as? String == "trial" }) {
        Self.routines[index]["revision"] = 2
        Self.routines[index]["name"] = "Changed elsewhere"
        status = 409
        object = ["code": "routine_conflict", "error": "Reopen this routine to see the latest version."]
      } else if path == "/api/routines" || path.hasPrefix("/api/routines/") {
        if method == "DELETE" {
          Self.routines.removeAll { $0["id"] as? String == request.url!.lastPathComponent }
        } else {
          var routine = body
          routine["id"] = method == "POST" ? UUID().uuidString : request.url!.lastPathComponent
          Self.routines.removeAll { $0["id"] as? String == routine["id"] as? String }
          Self.routines.append(routine)
          object = routine
        }
      } else if path == "/api/native/live-activity" {
        // Unavailable unless asked for, so other tests never start a real Live Activity.
        if method == "GET" {
          let now = Date().timeIntervalSince1970
          object = ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_ACTIVITY_SERVER"] == "1"
            ? ["available": true, "state": ["title": "Ranch hand needs you", "activeCount": 2, "attentionCount": 1, "updatedAt": now, "rows": [
              ["botId": "ranch", "name": "Ranch hand", "phase": "waiting", "status": "Needs approval", "detail": "Order hay delivery", "since": now - 95, "color": "#1084FE"],
              ["botId": "kitchen", "name": "Kitchen companion", "phase": "working", "status": "Working", "detail": "Planning this week's dinners", "since": now - 312, "color": "#FF9800"],
            ]] as [String: Any]]
            : ["available": false, "state": ["title": "", "activeCount": 0, "attentionCount": 0, "updatedAt": now, "rows": []] as [String: Any]]
        }
      } else if path == "/api/native/push/device" {
        object = ["ok": true]
      } else if path == "/api/native/push/config" {
        object = ["available": ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_PUSH"] == "1", "environment": "sandbox"]
      } else if path.hasPrefix("/api/bots/"), path.split(separator: "/").count == 3, method == "DELETE",
        Self.designFixture?["screen"] as? String == "settings" {
        let id = request.url!.lastPathComponent
        Self.deletedSettingsBotIds.insert(id)
        Self.settingsOverrides.removeValue(forKey: id)
        object = ["ok": true]
      } else if path.hasPrefix("/api/bots/"), path.split(separator: "/").count == 3, method == "GET" {
        var detail = Self.bots.first { $0["id"] as? String == path.components(separatedBy: "/").last } ?? Self.bots[0]
        detail["instructions"] = detail["instructions"] ?? "Be clear and useful."
        detail["enabledMcpServers"] = ["existing-calendar"]
        detail["availableMcpServers"] = ["existing-calendar", "household-files"]
        detail["enabledTools"] = ["terminal"]
        detail["enabledSkills"] = []
        detail["fallbacks"] = Self.savedFallbacks as Any? ?? NSNull()
        detail["fallbackDefault"] = NSNull()
        object = detail
        if Self.detailFailures > 0 {
          Self.detailFailures -= 1; status = 503; object = ["error": "Fixture settings unavailable"]
        } else if Self.designFixture?["settingsLoadError"] as? Bool == true, (!Self.settingsLoadFailed || Self.designFixture?["settingsLoadAlways"] as? Bool == true) {
          Self.settingsLoadFailed = true; status = 503
          object = ["error": Self.designFixture?["loadError"] ?? "Settings could not be loaded."]
        }
      } else if path == "/api/bots", method == "POST" {
        var bot = body
        bot["id"] = "created-\(Self.createdBots.count + 1)"
        bot["activity"] = "idle"
        if bot["shared"] as? Bool == false { bot["ownerId"] = "native-test" }
        bot.removeValue(forKey: "confirmModel")
        Self.createdBots.append(bot)
        object = bot
      } else if path == "/api/sessions" {
        object = ["sessions": [
          ["id": String(repeating: "a", count: 32), "name": "WildBots on iPhone", "kind": "ios", "current": true],
          ["id": String(repeating: "b", count: 32), "name": "Chrome on Windows", "kind": "web", "lastUsedAt": "2026-10-01T09:15:00.000Z", "current": false],
        ]]
      } else if path == "/api/mac/devices" {
        if ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_MAC_RETRY"] == "1" {
          if Self.designFailures.insert("mac-list").inserted {
            status = 503; object = ["error": "Could not load devices"]
          } else { object = ["available": true, "devices": [["id": "mac-one", "name": "Studio", "online": true]]] }
        } else { object = ["available": false, "devices": []] }
      } else if path == "/api/auth/logout", ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_FAILED_LOGOUT"] == "1" {
        status = 503; object = ["error": "Sign-out unavailable"]
      } else if path == "/api/provider-accounts/routing", method == "PATCH" {
        Self.routing.merge(body) { _, value in value }
        object = Self.routing
      } else if path == "/api/provider-accounts" || path == "/api/provider-accounts/updates" {
        if path == "/api/provider-accounts/updates" {
          if method == "POST" { Self.providerBatchStarted = true }
          else if Self.providerBatchStarted { Self.providerCliUpdated = true }
        }
        let codexVersion = Self.providerCliUpdated ? "0.120.0" : "0.119.0"
        let codexUpdate: [String: Any] = [
          "latestVersion": "0.120.0",
          "updateAvailable": !Self.providerCliUpdated,
          "canUpdate": !Self.providerCliUpdated,
          "state": Self.providerCliUpdated ? "succeeded" : "idle",
        ]
        let claudeUpdate: [String: Any] = [
          "latestVersion": "2.1.50",
          "updateAvailable": false,
          "canUpdate": false,
          "state": "idle",
        ]
        object = [
          "canManageHousehold": true,
          "routing": Self.routing,
          "accounts": [
            [
              "id": "fixture-router",
              "label": "Ranch OpenRouter",
              "vendor": "openrouter",
              "harnesses": ["opencode"],
              "source": "stored_key",
              "scope": "household",
              "mine": false,
              "state": "connected",
              "usedBy": 0,
              "canManage": true,
            ],
            [
              "id": "fixture-codex",
              "label": "Household Codex",
              "vendor": "openai",
              "harnesses": ["codex"],
              "source": "cli_login",
              "useHostHome": true,
              "scope": "household",
              "mine": true,
              "state": "connected",
              "accountLabel": "test@localhost.invalid",
              "usedBy": 1,
              "canManage": true,
            ],
          ],
          "methods": [
            [
              "harness": "opencode",
              "displayName": "OpenCode",
              "capabilities": ["mcp": true, "imageInput": true, "reasoning": false, "speed": false],
              "vendor": "openrouter",
              "cliAvailable": true,
              "sources": ["stored_key", "host_env"],
            ],
            [
              "harness": "codex",
              "displayName": "Codex",
              "vendor": "openai",
              "cliAvailable": true,
              "cliVersion": codexVersion,
              "sources": ["cli_login", "stored_key", "host_env"],
              "defaultEnvVar": "OPENAI_API_KEY",
              "hostLoginDetected": true,
              "hostLoginLabel": "test@localhost.invalid",
              "update": codexUpdate,
            ],
            [
              "harness": "claude-code",
              "displayName": "Claude Code",
              "vendor": "anthropic",
              "cliAvailable": true,
              "cliVersion": "2.1.50",
              "sources": ["cli_login", "stored_key"],
              "update": claudeUpdate,
            ],
          ],
        ]
        if path == "/api/provider-accounts/updates", let overview = object as? [String: Any] {
          var response = ["methods": overview["methods"]!]
          if Self.providerBatchStarted {
            let item = Self.providerCliUpdated
              ? ["harness": "codex", "state": "succeeded", "message": "Updated Codex to v0.120.0."]
              : ["harness": "codex", "state": "running"]
            response["batch"] = ["id": "fixture", "items": [item]] as [String: Any]
          }
          object = response
        }
      } else if path == "/api/provider-accounts/providers/codex/update", method == "POST" {
        Self.providerCliUpdated = true
        object = [
          "message": "Updated Codex to v0.120.0.",
          "method": [
            "harness": "codex",
            "displayName": "Codex",
            "vendor": "openai",
            "cliAvailable": true,
            "cliVersion": "0.120.0",
            "sources": ["cli_login", "stored_key"],
            "hostLoginDetected": true,
            "hostLoginLabel": "test@localhost.invalid",
            "update": [
              "latestVersion": "0.120.0",
              "updateAvailable": false,
              "canUpdate": false,
              "state": "succeeded",
            ],
          ],
        ]
      } else if path == "/api/models" {
        let isRefresh = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?.queryItems?.contains(where: { $0.name == "refresh" && $0.value == "1" }) == true
        if Self.designFixture?["failModels"] as? Bool == true, !isRefresh {
          status = 503; object = ["error": Self.designFixture?["catalogError"] ?? "Models could not be loaded."]
        } else if let catalog = Self.designFixture?["catalog"] as? [String: Any] {
          object = catalog
        } else if URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?.queryItems?.contains(
          where: { $0.name == "credentialId" && $0.value == "fixture-router" }) == true {
          object = ["providers": [[
            "id": "openrouter", "name": "OpenRouter", "harness": "opencode", "authenticated": true,
            "connection": ["state": "connected", "accountId": "fixture-router", "accountLabel": "Ranch OpenRouter"],
            "models": [
              ["id": "deepseek/deepseek-v4.1-flash", "name": "DeepSeek Flash", "available": true],
              ["id": "z-ai/glm-5.3-flash", "name": "GLM Flash", "available": true],
            ],
          ]]]
        } else if ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_MULTI_PROVIDER"] == "1" {
          object = [
            "provider": "openrouter",
            "model": Self.ranchModel.model,
            "providers": [
              [
                "id": "openrouter",
                "name": "OpenRouter",
                "harness": "codex",
                "authenticated": true,
                "models": [
                  ["id": "configured-model", "name": "Configured model", "available": true],
                  ["id": "fixture-fast", "name": "Fixture fast model", "available": true],
                ],
              ],
              [
                "id": "anthropic",
                "name": "Anthropic",
                "harness": "claude-code",
                "authenticated": true,
                "models": [
                  ["id": "claude-sonnet", "name": "Claude Sonnet", "available": true],
                ],
              ],
            ],
          ]
        } else {
          object = ["provider": "openrouter", "model": Self.ranchModel.model, "providers": [
          ["id": "openrouter", "name": "OpenRouter", "authenticated": true, "models": [
            ["id": "configured-model", "name": "Configured model", "available": true],
            ["id": "fixture-fast", "name": "Fixture fast model", "available": true],
          ]],
          ]]
        }
        if Self.designFixture?["screen"] as? String == "models" { print("DESIGN_MODELS_GET \(status == 200 ? "ok" : "failed")") }
      } else if path.hasPrefix("/api/bots/"), method == "PATCH" {
        if Self.designFixture?["screen"] as? String == "models" {
          print("DESIGN_MODEL_PATCH \(body["provider"] ?? "") \(body["model"] ?? "") \(body["confirmModel"] ?? false)")
        }
        if request.url!.lastPathComponent == "ranch", let model = body["model"] as? String {
          Self.ranchModel = (body["provider"] as? String ?? Self.ranchModel.provider, model)
          if let fallbacks = body["fallbacks"] { Self.savedFallbacks = fallbacks as? [[String: String]] }
        }
        var bot = body
        bot["id"] = request.url!.lastPathComponent
        bot["activity"] = "idle"
        object = bot
        if ["settings", "models"].contains(Self.designFixture?["screen"] as? String ?? "") {
          if Self.designFixture?["settingsModelError"] as? Bool == true, body["confirmModel"] as? Bool != true {
            status = 409; object = ["error": Self.designFixture?["modelWarning"] ?? "Confirm this model before saving.", "confirmRequired": true]
          } else if Self.designFixture?["settingsSaveError"] as? Bool == true, !Self.settingsSaveFailed {
            Self.settingsSaveFailed = true; status = 503
            object = ["error": Self.designFixture?["saveError"] ?? "Settings could not be saved."]
          } else {
            let id = request.url!.lastPathComponent
            Self.settingsOverrides[id] = (Self.bots.first { $0["id"] as? String == id } ?? [:]).merging(bot) { _, new in new }
          }
        }
      }
      let data =
        (try? JSONSerialization.data(withJSONObject: object, options: [.fragmentsAllowed]))
        ?? Data()
      let response = HTTPURLResponse(
        url: request.url!, statusCode: status, httpVersion: nil,
        headerFields: ["Content-Type": "application/json"])!
      client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
      client?.urlProtocol(self, didLoad: data)
      client?.urlProtocolDidFinishLoading(self)
    }
    /// Design-only Memory transport. Mutations use the same whole-document revision contract as the server.
    /// Called under the fixture lock; the legacy experience fixture remains separate.
    private static func memoryResponse(path: String, method: String, body: [String: Any]) -> (status: Int, object: [String: Any]) {
      let fixture = designFixture!, mode = fixture["mode"] as? String ?? "loaded"
      let messages = fixture["memoryMessages"] as! [String: String]
      let config = fixture["memoryFixture"] as! [String: String]
      if designMemory == nil {
        designMemory = (fixture["memoryStates"] as? [String: [String: Any]])?[mode] ?? fixture["memory"] as? [String: Any]
      }
      func reject(_ code: Int, _ key: String) -> (Int, [String: Any]) { (code, ["error": messages[key] ?? key]) }
      if method == "GET" {
        guard path == "/api/bots/ranch/memory" else { return reject(400, "Unexpected memory read") }
        if mode == "load-error", designFailures.insert("memory-read").inserted { return reject(409, "loadError") }
        if mode == "reload-error", designFailures.contains("memory-write"), designFailures.insert("memory-reload").inserted { return reject(409, "loadError") }
        return (200, designMemory!)
      }
      guard ["PATCH", "DELETE"].contains(method), let target = path.split(separator: "/").last.map(String.init), ["memory", "user"].contains(target),
        path == "/api/bots/ranch/memory/" + target,
        var documents = designMemory?["documents"] as? [[String: Any]], let index = documents.firstIndex(where: { $0["target"] as? String == target }),
        let revision = body["revision"] as? String, revision.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil else { return reject(400, "Invalid memory mutation") }
      let document = documents[index], entries = document["entries"] as! [[String: String]], profile = designMemory!["profile"] as! String
      guard revision == document["revision"] as? String else { return reject(409, "conflict") }
      guard document["enabled"] as? Bool == true else { return reject(409, "disabled") }
      func digest(_ parts: [Any]) -> String {
        let data = try! JSONSerialization.data(withJSONObject: parts, options: [.withoutEscapingSlashes])
        return SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
      }
      func replace(_ texts: [String]) {
        documents[index]["entries"] = texts.map { ["id": digest([profile, target, $0]), "text": $0] }
        documents[index]["revision"] = digest([profile, target, texts])
        documents[index]["charCount"] = texts.joined(separator: config["delimiter"]!).unicodeScalars.count
        designMemory!["documents"] = documents
      }
      if ["conflict", "paused", "reload-error"].contains(mode), designFailures.insert("memory-write").inserted {
        if mode == "conflict" { replace(entries.map { $0["text"]! } + [config["externalEntry"]!]) }
        return reject(409, mode == "conflict" ? "conflict" : "paused")
      }
      let texts: [String]
      if method == "DELETE" {
        guard Set(body.keys) == ["entryId", "revision"], let id = body["entryId"] as? String, entries.contains(where: { $0["id"] == id }) else { return reject(400, "Invalid memory deletion") }
        texts = entries.filter { $0["id"] != id }.map { $0["text"]! }
      } else {
        guard Set(body.keys) == ["entries", "revision"], let replacements = body["entries"] as? [[String: String]], replacements.count <= 100,
          replacements.allSatisfy({ entry in Set(entry.keys).isSubset(of: ["id", "text"]) && !(entry["text"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && (entry["id"] == nil || entries.contains { $0["id"] == entry["id"] }) }) else { return reject(400, "Invalid memory replacement") }
        texts = replacements.map { $0["text"]!.trimmingCharacters(in: .whitespacesAndNewlines) }
        guard Set(texts).count == texts.count else { return reject(400, "Memory entries must be unique.") }
        guard texts.joined(separator: config["delimiter"]!).unicodeScalars.count <= document["charLimit"] as! Int else { return reject(400, "tooLong") }
      }
      replace(texts)
      designMemory!["refresh"] = ["revision": config["refreshRevision"]!, "state": "next_turn", "busy": false, "message": messages["nextTurn"]!]
      print("DESIGN_MEMORY_WRITE method=\(method) target=\(target) revision=\(revision) entries=\(texts.count)")
      return (200, designMemory!)
    }
    nonisolated(unsafe) static var streamStarted = false
    /// `AGENT_INTERFACE_UI_CONVERSATION_DELAY_MS`: how long each conversation read waits, in seconds.
    static let conversationDelay = Double(ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_CONVERSATION_DELAY_MS"] ?? "")
      .flatMap { $0 > 0 ? $0 / 1000 : nil }
    /// The chats that have been on screen (reported presence); the conversation reads waiting for that;
    /// and the reads whose wait is over, which load at once when started again.
    nonisolated(unsafe) static var openedChats: Set<String> = []
    nonisolated(unsafe) static var parkedReads: [Parked] = []
    nonisolated(unsafe) static var delayedReads: Set<ObjectIdentifier> = []
    /// A conversation read waiting to be answered, with the run loop that started it, which the URL
    /// loading client must be called on.
    struct Parked: @unchecked Sendable {
      let read: FixtureProtocol, runLoop: CFRunLoop, botId: String
      /// Starts the read again on its own run loop after `delay`, when it loads at once. Call under `lock`.
      func answer(after delay: Double) {
        FixtureProtocol.delayedReads.insert(ObjectIdentifier(read))
        DispatchQueue.global().asyncAfter(deadline: .now() + delay) {
          CFRunLoopPerformBlock(runLoop, CFRunLoopMode.commonModes.rawValue) { read.startLoading() }
          CFRunLoopWakeUp(runLoop)
        }
      }
    }
    /// The chat's event stream open now, and the run loop that started loading it, which the URL loading
    /// client must be called on. The app may reopen its stream, so each chunk goes to the newest one.
    nonisolated(unsafe) static weak var liveStream: FixtureProtocol?
    nonisolated(unsafe) static var liveRunLoop: CFRunLoop?
    nonisolated(unsafe) static var streamSaved = false
    /// The chat's event stream: after a pause, a reply that grows a few characters at a time, then a
    /// change notice once it is saved, so the app reads the saved copy.
    private func streamReplyThenSave(started: Bool) {
      let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "text/event-stream"])!
      client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
      client?.urlProtocol(self, didLoad: Data(": ok\n\n".utf8))
      Self.liveStream = self; Self.liveRunLoop = CFRunLoopGetCurrent()
      guard !started else { return }
      // The short chat's reply waits longer, so a test can scroll first, and arrives in bigger pieces.
      let short = ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_STREAM_SETTLE"] == "short"
      let text = short ? TranscriptFixtures.longStreamReply : TranscriptFixtures.streamReply, botId = request.url!.pathComponents[3]
      let pause = short ? 6.0 : 2.5, piece = short ? 160 : 12
      func send(after delay: Double, _ chunk: @escaping @Sendable () -> Data) {
        DispatchQueue.global().asyncAfter(deadline: .now() + delay) {
          Self.lock.lock()
          let stream = Self.liveStream, runLoop = Self.liveRunLoop
          let data = chunk()
          Self.lock.unlock()
          guard let stream, let runLoop else { return }
          CFRunLoopPerformBlock(runLoop, CFRunLoopMode.commonModes.rawValue) { stream.client?.urlProtocol(stream, didLoad: data) }
          CFRunLoopWakeUp(runLoop)
        }
      }
      let steps = stride(from: piece, to: text.count, by: piece).map { $0 } + [text.count]
      for (index, length) in steps.enumerated() {
        send(after: pause + Double(index) * 0.25) {
          let patch: [String: Any] = ["botId": botId, "message": ["id": "stream-session-inflight", "role": "assistant", "text": String(text.prefix(length))],
            "activity": ["state": "thinking", "runId": "stream-run"], "toolCalls": []]
          return Data("event: inflight\ndata: ".utf8) + (try! JSONSerialization.data(withJSONObject: patch)) + Data("\n\n".utf8)
        }
      }
      send(after: pause + Double(steps.count) * 0.25 + 0.5) {
        Self.messages.append(["id": "stream-saved", "role": "assistant", "text": text, "createdAt": "2026-10-01T07:21:10.000Z"])
        Self.streamSaved = true
        return Data("event: message\ndata: saved\n\n".utf8)
      }
    }
    override func stopLoading() {}
    private func respond(raw data: Data, type: String) {
      let response = HTTPURLResponse(
        url: request.url!, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": type])!
      client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
      client?.urlProtocol(self, didLoad: data)
      client?.urlProtocolDidFinishLoading(self)
    }
    /// An 8 kHz, 8-bit mono WAV of silence.
    static func silence(seconds: Int) -> Data {
      let samples = 8_000 * seconds
      var data = Data("RIFF".utf8)
      func append(_ value: UInt32) { withUnsafeBytes(of: value.littleEndian) { data.append(contentsOf: $0) } }
      func append(_ value: UInt16) { withUnsafeBytes(of: value.littleEndian) { data.append(contentsOf: $0) } }
      append(UInt32(36 + samples))
      data.append(Data("WAVEfmt ".utf8))
      append(UInt32(16)); append(UInt16(1)); append(UInt16(1)); append(UInt32(8_000)); append(UInt32(8_000))
      append(UInt16(1)); append(UInt16(8))
      data.append(Data("data".utf8))
      append(UInt32(samples))
      data.append(Data(repeating: 128, count: samples))
      return data
    }
  }

  /// Transcript fixtures for the chat UX catch-up (I1). Explicit synthetic content.
  enum TranscriptFixtures {
    /// A day with routine runs: one before the first message, one between turns, one delivered
    /// into the chat (shown once, as its message) and one still running. Synthetic.
    static var routineMessages: [[String: Any]] { [
      ["id": "rr-q1", "role": "user", "text": "Plan the week's chores.", "sender": ["id": "native-test", "name": "Local test member"], "createdAt": "2026-10-02T14:00:00Z"],
      ["id": "rr-a1", "role": "assistant", "text": "Monday fences, Wednesday feed, Friday the truck.", "createdAt": "2026-10-02T14:00:20Z"],
      ["id": "rr-d1", "role": "user", "text": "[Cron delivery: Morning brief]\nClear skies, a light north wind.", "createdAt": "2026-10-02T15:00:20Z"],
      ["id": "rr-q2", "role": "user", "text": "Thanks.", "sender": ["id": "native-test", "name": "Local test member"], "createdAt": "2026-10-02T16:00:00Z"],
      ["id": "rr-a2", "role": "assistant", "text": "Any time.", "createdAt": "2026-10-02T16:00:05Z"],
    ] }
    static var routineRuns: [[String: Any]] { [
      ["id": "rr-cert-1", "routineId": "cert", "routineName": "Certificate check", "startedAt": "2026-10-02T13:00:00Z", "finishedAt": "2026-10-02T13:00:04Z",
       "status": "failed", "error": "cameras.ranch.example expires in 3 days.", "preview": "FAILED", "previewOnly": true],
      ["id": "rr-brief", "routineId": "brief", "routineName": "Morning brief", "startedAt": "2026-10-02T15:00:00Z", "finishedAt": "2026-10-02T15:00:15Z", "status": "succeeded", "previewOnly": false],
      ["id": "rr-cert-2", "routineId": "cert", "routineName": "Certificate check", "startedAt": "2026-10-02T15:30:00Z", "finishedAt": "2026-10-02T15:30:04Z",
       "status": "succeeded", "preview": "All 3 certificates are valid for at least 60 days.", "previewOnly": false],
      ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_SKIPPED_RUN"] == "1"
        ? ["id": "rr-quiet", "routineId": "quiet", "routineName": "Feed inventory", "startedAt": "2026-10-02T16:30:00Z",
           "status": "skipped", "skipReason": "Quiet hours prevented this run.", "nextRunAt": "2026-10-03T16:30:00Z", "previewOnly": false]
        : ["id": "rr-feed", "routineId": "feed", "routineName": "Feed inventory", "startedAt": "2026-10-02T16:30:00Z", "status": "running", "preview": "This run is still in progress.", "previewOnly": true],
    ] }
    static let routineOutputs = [
      "rr-cert-2": "## Certificates\n\n- **home.ranch.example** valid until Dec 19\n- **gate.ranch.example** valid until Jan 8\n- **cameras.ranch.example** renewed today",
      "rr-cert-1": "- cameras.ranch.example: expires in 3 days",
      "rr-feed": "This run is still in progress.",
    ]
    static let longSession = "fixture-long-session"
    static var questions: [[String: Any]] { [
      ["id": "plan", "prompt": "Your plan", "options": ["First", "Second"]],
      ["id": "extras", "prompt": "What should come along?", "options": ["Hay", "Water", "Feed"], "multiple": true],
      ["id": "note", "prompt": "Anything else?"],
    ] }
    static var work: [[String: Any]] { [
      ["id": "work-prompt", "role": "user", "text": "Check the north gate and show me the battery script.", "createdAt": "2026-10-24T15:00:00.000Z",
       "sender": ["id": "native-test", "name": "Local test member"]],
      ["id": "work-search", "role": "assistant", "text": "", "createdAt": "2026-10-24T15:00:04.000Z",
       "toolCall": ["id": "work-call", "name": "web_search", "arguments": "{\"query\":\"north gate battery\"}", "status": "completed",
         "result": "{\"ok\":true}", "startedAt": "2026-10-24T15:00:04.000Z", "completedAt": "2026-10-24T15:00:21.000Z"]],
      ["id": "work-child", "role": "assistant", "text": "", "createdAt": "2026-10-24T15:01:30.000Z",
       "toolCall": ["id": "work-delegate", "name": "delegate_task", "arguments": "{\"goal\":\"Review the gate sensor log\"}", "status": "completed",
         "result": "Gate sensor log reviewed.", "startedAt": "2026-10-24T15:00:30.000Z", "completedAt": "2026-10-24T15:01:30.000Z"]],
      ["id": "work-answer", "role": "assistant", "createdAt": "2026-10-24T15:02:14.000Z", "reasoning": "The gate log shows a low battery.\nA replacement script is simplest.",
       "text": "The north gate battery is low. Here is the check script:\n\n```swift\n// Reads the gate battery\nlet level = try await gate.battery()\nif level < 0.2 { print(\"Replace soon: \\(level)\") }\n```\n\n| Gate | Battery |\n| --- | ---: |\n| North | 18% |\n| South, back | 76% |"],
    ] }
    /// As the web's `PREVIEW_PROGRESS`: two progress lines (`interim`), the second one long with Markdown, three
    /// tool calls between and after them, then the answer. The work folds under the lines and above the answer.
    static var progress: [[String: Any]] {
      let call = { (id: String, name: String, arguments: String, result: String, start: String, end: String) -> [String: Any] in
        ["id": "progress-\(id)", "role": "assistant", "text": "", "createdAt": end,
         "toolCall": ["id": "progress-call-\(id)", "name": name, "arguments": arguments, "status": "completed", "result": result, "startedAt": start, "completedAt": end]]
      }
      return [
        ["id": "progress-ask", "role": "user", "text": "Set up the sign-up links for the barn dance and check Saturday's forecast for Austin.",
         "createdAt": "2026-10-01T15:00:00.000Z", "sender": ["id": "native-test", "name": "Local test member"]],
        ["id": "progress-1", "role": "assistant", "interim": true, "createdAt": "2026-10-01T15:00:04.000Z",
         "text": "I'll look up Saturday's forecast for Austin, then create the sign-up links."],
        call("search", "web_search", "{\"query\":\"Austin forecast Saturday\"}", "{\"high\":68,\"low\":47,\"rain\":\"10%\"}", "2026-10-01T15:00:05.000Z", "2026-10-01T15:00:21.000Z"),
        call("form", "forms.create", "{\"title\":\"Barn dance sign-up\"}", "{\"ok\":true}", "2026-10-01T15:00:25.000Z", "2026-10-01T15:01:02.000Z"),
        ["id": "progress-2", "role": "assistant", "interim": true, "createdAt": "2026-10-01T15:01:10.000Z",
         "text": "Both links are created and reachable. I also verified the shared calendar exposes **68 tools** across `calendar`, `forms` and `maps`, and none needed new permissions. Next I'll check the forecast against the [dance start time](https://example.invalid/barn-dance) and write up the plan."],
        call("plan", "calendar.get_event", "{}", "{\"start\":\"19:00\"}", "2026-10-01T15:01:12.000Z", "2026-10-01T15:01:40.000Z"),
        ["id": "progress-answer", "role": "assistant", "createdAt": "2026-10-01T15:01:52.000Z",
         "text": "### Saturday looks good\n\nIt will be **68 degrees** at the 7 PM start, dropping to 47 overnight, with a **10% chance of rain**. I would keep the dance in the barn and leave the doors open.\n\n| Link | Purpose |\n| --- | --- |\n| Sign-up form | Names and dishes |\n| Carpool sheet | Rides from town |\n\nBoth links are live. Explicit fixture, nothing was created."],
      ]
    }
    static var nestedCode: [[String: Any]] { [
      ["id": "nested-ask", "role": "user", "text": "How do I reset the north gate?", "createdAt": "2026-10-01T15:00:00.000Z",
       "sender": ["id": "native-test", "name": "Local test member"]],
      ["id": "nested-steps", "role": "assistant", "createdAt": "2026-10-01T15:00:20.000Z",
       "text": "Here is the reset.\n\n1. Stop the gate at the panel.\n2. Run this from the barn laptop:\n\n   ```sh\n   gate reset --north\n   ```\n\n3. Wait for the green light.\n\nIt reopens on its own after that."],
      ["id": "nested-follow-up", "role": "user", "text": "Done, the light is green. Will it close again tonight?", "createdAt": "2026-10-01T15:04:00.000Z",
       "sender": ["id": "native-test", "name": "Local test member"]],
      ["id": "nested-answer", "role": "assistant", "createdAt": "2026-10-01T15:04:08.000Z",
       "text": "Yes. It closes at 9 PM on its usual schedule, and the evening check confirms it."],
    ] }
    static var bubbleReview: [[String: Any]] { [
      ["id": "review-ask", "role": "user", "text": "Send me the gate batteries every morning.", "createdAt": "2026-10-01T06:50:00.000Z",
       "sender": ["id": "native-test", "name": "Local test member"]],
      ["id": "review-delivery", "role": "user", "createdAt": "2026-10-01T07:00:00.000Z",
       "text": "[Cron delivery: Gate batteries]\nThis morning's levels:\n\n| Gate | Battery | Last checked |\n| --- | ---: | --- |\n| North | 18% | 6:40 AM |\n| South | 92% | 6:41 AM |\n| Barn | 64% | 6:43 AM |"],
      ["id": "review-follow-up", "role": "user", "text": "Which one first?", "createdAt": "2026-10-01T07:05:00.000Z",
       "sender": ["id": "native-test", "name": "Local test member"]],
      ["id": "review-answer", "role": "assistant", "createdAt": "2026-10-01T07:05:10.000Z",
       "text": "Start with the north gate.\n\n> Check the gate before you leave.\n\n| Gate | Battery | Replace |\n| --- | ---: | --- |\n| North | 18% | Today |\n| Barn | 64% | Next month |"],
    ] }
    static var streamAsk: [String: Any] { ["id": "stream-ask", "role": "user", "text": "How did the gates do overnight?", "createdAt": "2026-10-01T07:20:00.000Z",
      "sender": ["id": "native-test", "name": "Local test member"]] }
    /// Taller than a phone's screen, with a last line a test can look for.
    static let longStreamReply = "Checking every gate on the ranch.\n\n"
      + (1...24).map { "Gate \($0) held its charge overnight and the latch closed on the first try." }.joined(separator: "\n\n")
      + "\n\nThat is every gate checked."
    static let streamReply = "Checking the gates now.\n\nNorth dropped overnight, so it goes first.\n\n| Gate | Battery |\n| --- | ---: |\n| North | 12% |\n| Barn | 61% |\n\nI'll remind you tonight."
    static var failed: [[String: Any]] { [
      ["id": "retry-prompt", "role": "user", "text": "Is the north gate closed?", "sender": ["id": "native-test", "name": "Local test member"]],
      ["id": "retry-tool", "role": "tool", "text": "Weather service timed out.", "toolCall": ["id": "retry-call", "name": "gate_status", "status": "failed", "error": "Timed out"]],
    ] }
    /// `GET /search?q=&botId=` against the long history, as the server matches words. Other
    /// searches keep the general fixture's answer.
    static func searchHits(_ url: URL, _ messages: [[String: Any]]) -> [[String: Any]]? {
      let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
      guard ProcessInfo.processInfo.environment["AGENT_INTERFACE_UI_LONG_HISTORY"] == "1",
        let botId = query.first(where: { $0.name == "botId" })?.value, let q = query.first(where: { $0.name == "q" })?.value
      else { return nil }
      return messages.enumerated().compactMap { index, message in
        guard let text = message["text"] as? String, text.localizedStandardContains(q), let id = message["id"] as? String else { return nil }
        return ["botId": botId, "botName": "Ranch hand", "sessionId": longSession, "title": "Fixture history", "snippet": text, "messageId": id, "offset": index]
      }
    }
  }
  /// A connection the fixture loses on cue, for the connection-state UI tests and screenshots.
  /// `AGENT_INTERFACE_UI_LOSE_CONNECTION` names it: `app` (requests never reach the server),
  /// `offline` (the device has no network, as `NetworkReachability` then says too), `runtime`
  /// (bootstrap finds the assistant runtime closed and conversation reads answer 502) or `chat`
  /// (only conversation reads fail, as one failed runtime call answers). It is lost from `AGENT_INTERFACE_UI_LOSE_AT`,
  /// seconds since 1970 on the shared simulator clock, and comes back after
  /// `AGENT_INTERFACE_UI_LOSE_FOR` seconds when that is set.
  enum UIConnectionLoss: String, Sendable {
    case app, offline, runtime, chat
    case signIn = "sign-in"
    nonisolated static var now: UIConnectionLoss? {
      let environment = ProcessInfo.processInfo.environment
      guard environment["AGENT_INTERFACE_UI_FIXTURE"] == "1",
        let loss = environment["AGENT_INTERFACE_UI_LOSE_CONNECTION"].flatMap(UIConnectionLoss.init(rawValue:)),
        let at = environment["AGENT_INTERFACE_UI_LOSE_AT"].flatMap(Double.init)
      else { return nil }
      let elapsed = Date().timeIntervalSince1970 - at
      guard elapsed >= 0 else { return nil }
      if let lasts = environment["AGENT_INTERFACE_UI_LOSE_FOR"].flatMap(Double.init), elapsed >= lasts { return nil }
      return loss
    }
  }
#endif
