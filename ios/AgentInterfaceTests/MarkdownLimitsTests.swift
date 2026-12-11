import XCTest
@testable import AgentInterface

/// Replies built to overflow the stack or stall the parser, as the web tests them
/// (tests/markdown-limits.test.ts). A stack overflow cannot be caught in Swift, so the cap is the
/// only guard.
final class MarkdownLimitsTests: XCTestCase {
  /// How deep quotes and lists nest, counting a list and its item as the web does: two levels.
  private func depth(_ blocks: [MarkdownBlock]) -> Int {
    var deepest = 0
    var pending: [([MarkdownBlock], Int)] = [(blocks, 0)]
    while let (level, depth) = pending.popLast() {
      deepest = max(deepest, depth)
      for block in level {
        switch block {
        case .quote(let inner): pending.append((inner, depth + 1))
        case .list(let list): for item in list.items { pending.append((item.blocks, depth + 2)) }
        default: break
        }
      }
    }
    return deepest
  }
  /// The text of the innermost paragraph.
  private func innermost(_ blocks: [MarkdownBlock]) -> String? {
    var level = blocks
    while let block = level.first {
      switch block {
      case .quote(let inner): level = inner
      case .list(let list): level = list.items.first?.blocks ?? []
      case .paragraph(let text): return text
      default: return nil
      }
    }
    return nil
  }

  func testDeeplyNestedQuotesAndListsParseWithinTheCap() {
    let shapes = [
      String(repeating: ">", count: 10_000) + " a",
      String(repeating: "- ", count: 10_000) + "a",
      String(repeating: "1. ", count: 10_000) + "a",
      String(repeating: "> - ", count: 10_000) + "a",
    ]
    for text in shapes {
      let blocks = Markdown.parse(text)
      XCTAssertGreaterThan(depth(blocks), 10, String(text.prefix(8)))
      XCTAssertLessThanOrEqual(depth(blocks), Markdown.maxNesting, String(text.prefix(8)))
      XCTAssertTrue(innermost(blocks)?.hasSuffix("a") == true, String(text.prefix(8)))
    }
  }

  func testMarkersPastTheCapReadAsLiteralText() {
    let blocks = Markdown.parse(String(repeating: ">", count: Markdown.maxNesting + 3) + " deep")
    XCTAssertEqual(depth(blocks), Markdown.maxNesting)
    XCTAssertEqual(innermost(blocks), ">>> deep")
  }

  func testNestingUpToTheCapIsUnchanged() {
    let blocks = Markdown.parse(String(repeating: ">", count: Markdown.maxNesting) + " a")
    XCTAssertEqual(depth(blocks), Markdown.maxNesting)
    XCTAssertEqual(innermost(blocks), "a")
    let list = Markdown.parse("- - - a")
    XCTAssertEqual(depth(list), 6)
    XCTAssertEqual(innermost(list), "a")
  }

  /// Each shape scanned to the end of its line or text once per opener before its scan was bounded.
  func testSlowShapesParseInLinearTime() {
    func fill(_ unit: String, _ length: Int) -> String {
      String(repeating: unit, count: length / unit.count)
    }
    let shapes: [(String, () -> Void)] = [
      ("unclosed inline math", { _ = Markdown.inlineMath(fill("$a ", 40_000)) }),
      ("a URL literal followed by parentheses", { _ = Markdown.bareLinks("www.a" + fill(")", 40_000)) }),
      ("unclosed HTML comments", { _ = Markdown.inlineSource("a " + fill("<!-- ", 40_000)) }),
      ("an email-shaped run joined by plus signs", { _ = Markdown.bareLinks(fill("a+", 40_000) + "@") }),
    ]
    for (name, run) in shapes {
      let started = Date()
      run()
      // Each took many seconds before; after, well under a tenth of this on the simulator.
      XCTAssertLessThan(Date().timeIntervalSince(started), 2, name)
    }
  }

  func testSlowShapesKeepTheirMeaningWhereTheyClose() {
    XCTAssertEqual(Markdown.bareLinks("see www.a.com/x_(y)))").map(\.url.absoluteString), ["http://www.a.com/x_(y)"])
    XCTAssertEqual(Markdown.bareLinks("mail x+y@ranch.test").map(\.url.absoluteString), ["mailto:x+y@ranch.test"])
    XCTAssertEqual(Markdown.inlineSource("a <!-- x --> b <!-- c"), "a  b <!-- c")
    XCTAssertTrue(Markdown.inlineMath("$a $b c$ d").contains(Markdown.mathMarks.open))
    XCTAssertTrue(Markdown.inlineMath("$$a$$ $$ b").contains(Markdown.mathMarks.open))
  }

  /// The web refuses a percent-escaped dot segment or separator (`isSignedFilePath`); so does iOS.
  func testFileLinksRejectEscapedDotSegmentsAndSeparators() throws {
    func id(_ link: String) throws -> String? { Markdown.managedFileId(try XCTUnwrap(URL(string: link))) }
    XCTAssertEqual(try id("/api/files/barn.png"), "barn.png")
    XCTAssertEqual(try id("/api/files/barn%20photo.png"), "barn photo.png")
    XCTAssertEqual(try id("https://app.example/api/files/barn.png"), "barn.png")
    for link in [
      "/api/files/%2e%2e", "/api/files/%2E%2E", "/api/files/%2e", "/api/files/..",
      "/api/files/%252e%252e", "/api/files/a%2Fb", "/api/files/a%5Cb", "/api/files/", "/files/barn.png",
    ] {
      XCTAssertNil(try id(link), link)
    }
  }

  /// The tokenizer scans each character once, so hostile code that stalls highlight.js on the web
  /// colors at the limit's full length promptly.
  func testSyntaxHighlighterStaysLinearOnHostileCode() {
    let limit = SyntaxHighlighter.limit
    let shapes: [(String, String)] = [
      ("markdown", String(repeating: "[](", count: limit / 3)),
      ("java", String(repeating: "_a_", count: limit / 3)),
      ("bash", String(repeating: "${`\n", count: limit / 4)),
      ("rust", String(repeating: "r#\"\n", count: limit / 4)),
      ("c", String(repeating: "'aaaa", count: limit / 5)),
      ("html", String(repeating: "<a b='", count: limit / 6)),
    ]
    for (language, code) in shapes {
      let started = Date()
      _ = SyntaxHighlighter.tokens(code, language: language)
      XCTAssertLessThan(Date().timeIntervalSince(started), 2, language)
    }
  }
}
