import Darwin
import XCTest

@testable import WildBotsMacCore

final class FolderBookTests: XCTestCase {
  var box: Sandbox!
  var book: FolderBook!
  var project: String!
  var grants: [FolderGrant]!

  override func setUpWithError() throws {
    box = try Sandbox()
    book = FolderBook()
    project = box.home + "/project"
    grants = [FolderGrant(name: "project", path: project)]
  }

  func make(_ path: String) throws { try FileManager.default.createDirectory(atPath: path, withIntermediateDirectories: true) }
  func move(_ from: String, _ to: String) throws { try FileManager.default.moveItem(atPath: from, toPath: to) }

  /// A drive mounted after login: the folder is not there at first, then is.
  func testAFolderThatAppearsLaterIsOpenedOnTheNextTry() throws {
    XCTAssertTrue(book.refresh(grants).handles.isEmpty)
    XCTAssertNotNil(book.refresh(grants).errors[project])
    try make(project)
    let ready = book.refresh(grants)
    XCTAssertEqual(ready.handles.map(\.path), [project])
    XCTAssertEqual(ready.errors, [:])
    XCTAssertTrue(book.refresh(grants).handles.first === ready.handles.first, "an open folder is kept, not reopened")
  }

  func testTheSameFolderReturningIsOpenedAgain() throws {
    try make(project)
    XCTAssertEqual(book.refresh(grants).handles.count, 1)
    try move(project, box.home + "/away")
    XCTAssertTrue(book.refresh(grants).handles.isEmpty)
    try move(box.home + "/away", project)
    XCTAssertEqual(book.refresh(grants).handles.count, 1)
  }

  /// Retrying must not turn "something else is at that path now" into access to it.
  func testADifferentFolderAtAGrantedPathIsNeverAdoptedUntilItIsAddedAgain() throws {
    try make(project)
    XCTAssertEqual(book.refresh(grants).handles.count, 1)
    try move(project, box.home + "/original")
    try make(project)
    box.write(project + "/other.txt", "someone else's")
    for _ in 0..<3 {
      let state = book.refresh(grants)
      XCTAssertTrue(state.handles.isEmpty)
      XCTAssertTrue(state.errors[project]?.contains("not the one you shared") == true, "\(state.errors)")
    }
    // Removing and adding it again is the person saying yes to this one.
    XCTAssertTrue(book.refresh([]).handles.isEmpty)
    XCTAssertEqual(book.refresh(grants).handles.count, 1)
  }

  func testALinkPlantedAtAGrantedPathIsRefused() throws {
    try make(project)
    XCTAssertEqual(book.refresh(grants).handles.count, 1)
    try move(project, box.home + "/original")
    try FileManager.default.createSymbolicLink(atPath: project, withDestinationPath: box.outside)
    let state = book.refresh(grants)
    XCTAssertTrue(state.handles.isEmpty)
    XCTAssertTrue(state.errors[project]?.contains("symbolic link") == true, "\(state.errors)")
  }
}
