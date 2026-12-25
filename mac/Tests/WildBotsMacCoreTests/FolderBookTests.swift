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

  func testReleaseUnderVolumeClosesDescriptorHoldsReopenAndRefusesReplacement() throws {
    var now = Date(timeIntervalSince1970: 1_000_000)
    let timedBook = FolderBook(now: { now })
    let volume = box.root + "/fake-volume"
    let folder = volume + "/work"
    let other = box.home + "/other"
    try make(folder)
    try make(other)
    let allGrants = [FolderGrant(name: "work", path: folder), FolderGrant(name: "other", path: other)]

    let (releasedFd, otherFd): (Int32, Int32) = {
      let opened = timedBook.refresh(allGrants)
      XCTAssertEqual(opened.handles.count, 2)
      return (opened.handles[0].fd, opened.handles[1].fd)
    }()
    XCTAssertNotEqual(fcntl(releasedFd, F_GETFD), -1)
    XCTAssertNotEqual(fcntl(otherFd, F_GETFD), -1)

    XCTAssertTrue(timedBook.release(under: volume))
    XCTAssertEqual(fcntl(releasedFd, F_GETFD), -1)
    XCTAssertEqual(errno, EBADF)
    XCTAssertNotEqual(fcntl(otherFd, F_GETFD), -1, "folders on other volumes stay open")

    // Within the 30 s eject hold window, refresh does not reopen the released folder.
    now = now.addingTimeInterval(15)
    let held = timedBook.refresh(allGrants)
    XCTAssertEqual(held.handles.map(\.path), [other])
    XCTAssertTrue(held.errors[folder]?.contains("ejected") == true)

    // After the hold expires, the same folder reopens cleanly.
    now = now.addingTimeInterval(20)
    let reopened = timedBook.refresh(allGrants)
    XCTAssertEqual(reopened.handles.map(\.path), [folder, other])
    XCTAssertEqual(reopened.errors, [:])

    // A volume mount/unmount clears the hold immediately, and a replacement folder is still refused.
    XCTAssertTrue(timedBook.release(under: volume))
    try move(folder, box.root + "/moved-away")
    try make(folder)
    timedBook.volumeDidChange(under: volume)
    let replaced = timedBook.refresh(allGrants)
    XCTAssertEqual(replaced.handles.map(\.path), [other])
    XCTAssertTrue(replaced.errors[folder]?.contains("not the one you shared") == true, "\(replaced.errors)")
  }
}
