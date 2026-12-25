import SwiftUI
import XCTest
@testable import AgentInterface

/// The system builds an alert's fields itself, from the text fields it finds in the alert's actions.
@MainActor final class HintFieldTests: XCTestCase {
  func testAnAlertShowsItsFieldsAndTheirHints() async throws {
    let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
    let window = UIWindow(windowScene: scene)
    let controller = UIHostingController(rootView: AlertWithFields())
    window.rootViewController = controller
    window.isHidden = false
    defer { window.isHidden = true }
    try await until { (controller.presentedViewController as? UIAlertController)?.textFields?.count == 2 }
    let fields = try XCTUnwrap((controller.presentedViewController as? UIAlertController)?.textFields)
    XCTAssertEqual(fields.map { $0.attributedPlaceholder?.string ?? $0.placeholder }, ["Name", "New API key"])
    XCTAssertEqual(fields.map(\.isSecureTextEntry), [false, true])
  }
}

private struct AlertWithFields: View {
  @State private var shown = false
  @State private var name = ""
  @State private var key = ""
  var body: some View {
    Text("Lists").onAppear { shown = true }.alert("New list", isPresented: $shown) {
      HintField("Name", text: $name)
      HintField(secure: "New API key", text: $key)
      Button("Cancel", role: .cancel) {}
    }
  }
}
