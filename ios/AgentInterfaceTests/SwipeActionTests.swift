import XCTest
@testable import AgentInterface

/// Home's swipe action: how far commits it, and which drags it follows.
@MainActor final class SwipeActionTests: XCTestCase {
  /// The commit point is a finger distance, the same at every text size.
  func testTheSwipeThresholdIsAFixedDistance() {
    XCTAssertEqual(SwipeAction.threshold, 96)
    XCTAssertEqual(SwipeAction.offset(forTravel: 50), -50)
    XCTAssertEqual(SwipeAction.offset(forTravel: 96), -96)
    XCTAssertEqual(SwipeAction.offset(forTravel: 196), -121, "Past the threshold the row moves a quarter as far")
    XCTAssertEqual(SwipeAction.offset(forTravel: -40), 0, "A drag back to the right never pushes the row right")
  }

  func testOnlyMostlyLeftwardDragsTrackAndCommit() {
    XCTAssertTrue(SwipeAction.shouldTrack(CGSize(width: -40, height: 10)))
    XCTAssertFalse(SwipeAction.shouldTrack(CGSize(width: -40, height: 50)), "Mostly vertical is a scroll")
    XCTAssertFalse(SwipeAction.shouldTrack(CGSize(width: 40, height: 0)), "Rightward is not this action")
    XCTAssertTrue(SwipeAction.commits(CGSize(width: -100, height: 4), axis: .horizontal, enabled: true))
    XCTAssertTrue(SwipeAction.commits(CGSize(width: -100, height: 140), axis: .horizontal, enabled: true),
      "An armed horizontal swipe that drifted down still commits on lift")
    XCTAssertFalse(SwipeAction.commits(CGSize(width: -110, height: 4), axis: .vertical, enabled: true),
      "A vertical scroll that drifted left never commits")
    XCTAssertFalse(SwipeAction.commits(CGSize(width: -110, height: 4), axis: nil, enabled: true),
      "An unlocked drag never commits")
    XCTAssertFalse(SwipeAction.commits(CGSize(width: -90, height: 4), axis: .horizontal, enabled: true), "Short of the threshold")
    XCTAssertFalse(SwipeAction.commits(CGSize(width: -100, height: 4), axis: .horizontal, enabled: false))
  }

  /// A drag keeps the axis its first movement chose, so a scroll that drifts sideways never pulls the row, and a swipe
  /// that drifts down keeps following the finger.
  func testADragKeepsTheAxisItStartedOn() {
    var scroll = SwipeAction.next(CGSize(width: -10, height: 40), enabled: true, from: .init())
    XCTAssertEqual(scroll.axis, .vertical)
    scroll = SwipeAction.next(CGSize(width: -120, height: 40), enabled: true, from: scroll)
    XCTAssertEqual(scroll.offset, 0, "A scroll stays a scroll")

    var swipe = SwipeAction.next(CGSize(width: -30, height: 5), enabled: true, from: .init())
    XCTAssertEqual(swipe.axis, .horizontal)
    XCTAssertEqual(swipe.offset, -30)
    swipe = SwipeAction.next(CGSize(width: -60, height: 70), enabled: true, from: swipe)
    XCTAssertEqual(swipe.offset, -60, "A swipe keeps following the finger")

    XCTAssertEqual(SwipeAction.next(CGSize(width: -60, height: 0), enabled: false, from: .init()).offset, 0)
  }
}
