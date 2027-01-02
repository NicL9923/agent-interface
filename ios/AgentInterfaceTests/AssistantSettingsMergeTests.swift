import XCTest
@testable import AgentInterface

/// Assistant settings keep the person's edits through a reload.
@MainActor final class AssistantSettingsMergeTests: XCTestCase {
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
    edited.fallbacks = .ordered([])
    edited.confirmMainCleared = true; edited.harness = "codex"; edited.credentialId = "c"
    var loaded = BotInput(); loaded.name = "server"; loaded.provider = "server"
    XCTAssertEqual(edited.rebased(from: base, onto: loaded), edited)
  }
}
