import XCTest
@testable import AgentInterface

@MainActor final class PreferencesEditingTests: XCTestCase {
  private func preferences(_ sections: [BotSection]) -> Preferences {
    var value = Preferences()
    value.sections = sections
    return value
  }
  private let house = BotSection(id: "house", name: "Around the house", botIds: ["ranch"])
  private let kids = BotSection(id: "kids", name: "Kids", botIds: ["tutor"])

  func testMovingABotLeavesItInExactlyOneSection() {
    // Older data could list an assistant in two sections; one move settles it.
    var start = preferences([house, kids])
    start.sections[1].botIds.append("ranch")
    let moved = start.moving(bot: "ranch", toSection: "kids")
    XCTAssertEqual(moved.sections.map(\.botIds), [[], ["tutor", "ranch"]])
    XCTAssertEqual(moved.section(of: "ranch")?.id, "kids")
    let removed = moved.moving(bot: "ranch", toSection: nil)
    XCTAssertNil(removed.section(of: "ranch"))
    XCTAssertEqual(removed.sections.map(\.botIds), [[], ["tutor"]])
  }

  func testMovingToAMissingSectionOnlyRemovesTheBot() {
    let moved = preferences([house]).moving(bot: "ranch", toSection: "gone")
    XCTAssertEqual(moved.sections.map(\.botIds), [[]])
  }

  func testFollowingIsASetWithoutDuplicates() {
    let once = Preferences().settingFollow("ranch", true).settingFollow("ranch", true)
    XCTAssertEqual(once.followBots, ["ranch"])
    XCTAssertTrue(once.isFollowing("ranch"))
    XCTAssertEqual(once.settingFollow("ranch", false).followBots, [])
  }

  func testAddingASectionNormalizesWhitespaceAndRejectsBlankOverLimitDuplicatesAndLimit() throws {
    XCTAssertNil(Preferences().addingSection(named: "   "))
    let added = try XCTUnwrap(Preferences().addingSection(named: "  Kids   Corner  ", id: "k"))
    XCTAssertEqual(added.sections, [BotSection(id: "k", name: "Kids Corner", botIds: [])])
    XCTAssertNil(added.addingSection(named: "kids corner"), "Duplicates are rejected case-insensitively")
    XCTAssertNil(Preferences().addingSection(named: String(repeating: "a", count: 101)), "Names over 100 chars are rejected")
    let exact = try XCTUnwrap(Preferences().addingSection(named: String(repeating: "a", count: 100)))
    XCTAssertEqual(exact.sections[0].name.count, Preferences.sectionNameLimit)
    let cafe = try XCTUnwrap(Preferences().addingSection(named: "Cafe", id: "c1"))
    XCTAssertNotNil(cafe.addingSection(named: "Café", id: "c2"), "Diacritics are distinct")
    let full = preferences((0..<Preferences.sectionLimit).map { BotSection(id: "\($0)", name: "S\($0)", botIds: []) })
    XCTAssertFalse(full.canAddSection)
    XCTAssertNil(full.addingSection(named: "One more"))
  }

  func testRenamingRejectsBlankOverLimitAndDuplicatesAndNormalizesWhitespace() {
    let start = preferences([house, kids])
    XCTAssertEqual(start.renamingSection("house", to: ""), start, "Blank rename leaves existing name unchanged")
    XCTAssertEqual(start.renamingSection("house", to: String(repeating: "b", count: 101)), start, "Over-limit rename rejected")
    XCTAssertEqual(start.renamingSection("house", to: "kids"), start, "Duplicate of another section rejected")
    XCTAssertEqual(start.renamingSection("house", to: "  Around   the\thouse  ").sections[0].name, "Around the house")
    XCTAssertEqual(BotSection(id: "empty", name: "", botIds: []).displayName, "Untitled section")
  }

  func testReorderingMatchesListMoveSemantics() {
    let c = BotSection(id: "c", name: "C", botIds: [])
    let start = preferences([house, kids, c])
    XCTAssertEqual(start.movingSections(fromOffsets: [0], toOffset: 3).sections.map(\.id), ["kids", "c", "house"])
    XCTAssertEqual(start.movingSections(fromOffsets: [2], toOffset: 0).sections.map(\.id), ["c", "house", "kids"])
    XCTAssertEqual(start.movingSections(fromOffsets: [0, 1], toOffset: 3).sections.map(\.id), ["c", "house", "kids"])
    XCTAssertEqual(start.movingSections(fromOffsets: [1], toOffset: 1).sections.map(\.id), ["house", "kids", "c"])
  }

  func testRemovingASectionReturnsItsAssistantsToTheRemainingList() {
    let bots = ["ranch", "tutor"].map { Bot(id: $0, name: $0, model: "m", shared: true, activity: .idle) }
    let removed = preferences([house, kids]).removingSection("house")
    XCTAssertEqual(removed.assistantGroups(bots).map(\.id), ["section:kids", "remaining"])
    XCTAssertEqual(removed.assistantGroups(bots).last?.bots.map(\.id), ["ranch"])
  }

  func testSummariesCountPlainly() {
    XCTAssertEqual(HomeSummary.following(0), "Not following any assistants")
    XCTAssertEqual(HomeSummary.following(1), "Following 1 assistant")
    XCTAssertEqual(HomeSummary.following(3), "Following 3 assistants")
    XCTAssertEqual(HomeSummary.assistants(0), "No assistants")
    XCTAssertEqual(HomeSummary.assistants(2), "2 assistants")
  }

  // MARK: Picked times

  func testAPickedTimeIsSavedOnceAfterItRestsOrWhenTheScreenCloses() async throws {
    let picked = PickedTime()
    var sent: [String] = []
    picked.choose("07:00", after: .seconds(60)) { sent.append($0) }
    picked.choose("07:30", after: .seconds(60)) { sent.append($0) }
    XCTAssertEqual(picked.value, "07:30", "The wheel shows the choice before it is saved")
    XCTAssertEqual(sent, [])
    await picked.flush()?.value
    XCTAssertEqual(sent, ["07:30"])
    XCTAssertNil(picked.value)
    await picked.flush()?.value
    XCTAssertEqual(sent, ["07:30"], "Closing again sends nothing more")
    picked.choose("08:15", after: .milliseconds(20)) { sent.append($0) }
    try await until { sent == ["07:30", "08:15"] }
    picked.choose("09:00", after: .seconds(60)) { sent.append($0) }
    let unsent = await picked.take()
    XCTAssertEqual(unsent, "09:00", "Turning the brief off carries the time not yet sent")
    XCTAssertNil(picked.value)
    await picked.flush()?.value
    XCTAssertEqual(sent, ["07:30", "08:15"], "It is not sent a second time on its own")
  }

  /// The later of two saves at once could be the older one, turning a brief back on.
  func testAnotherChangeWaitsForAPickedTimeAlreadyOnItsWay() async throws {
    let picked = PickedTime()
    var order: [String] = []
    var answer: CheckedContinuation<Void, Never>?
    picked.choose("08:15", after: .seconds(60)) { time in
      await withCheckedContinuation { answer = $0 }
      order.append(time)
    }
    picked.flush()
    let change = Task {
      let unsent = await picked.take()
      order.append("off")
      return unsent
    }
    try await until { answer != nil }
    XCTAssertEqual(order, [], "The change waits while the time is still being saved")
    answer?.resume()
    let unsent = await change.value
    XCTAssertNil(unsent)
    XCTAssertEqual(order, ["08:15", "off"])
  }
}
