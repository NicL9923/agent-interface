import XCTest

/// SwiftUI gives a field's title to VoiceOver only as a placeholder, which is gone once the field holds text.
/// `HintField` keeps the name, so every text field is one.
final class FieldNameRuleTests: XCTestCase {
  func testEveryTextFieldKeepsItsNameOnceItHoldsText() throws {
    let app = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("AgentInterface")
    let files = try XCTUnwrap(FileManager.default.enumerator(at: app, includingPropertiesForKeys: nil))
      .compactMap { $0 as? URL }.filter { $0.pathExtension == "swift" && $0.lastPathComponent != "LiquidGlass.swift" }
    XCTAssertFalse(files.isEmpty, "The app sources are readable from \(app.path)")
    let bare = try files.flatMap { file in
      try String(contentsOf: file, encoding: .utf8).components(separatedBy: "\n").enumerated()
        .filter { $0.element.contains(/\b(TextField|SecureField)\(/) }.map { "\(file.lastPathComponent):\($0.offset + 1)" }
    }
    XCTAssertEqual(bare, [], "Use `HintField`, which keeps its name for VoiceOver.")
  }
}
