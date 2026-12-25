import XCTest
@testable import AgentInterface

extension Routine {
  func with(id: String, name: String) -> Routine {
    var copy = self
    copy.id = id
    copy.name = name
    return copy
  }
}
