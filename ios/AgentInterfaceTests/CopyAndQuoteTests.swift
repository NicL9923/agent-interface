import SwiftUI
import UIKit
import UniformTypeIdentifiers
import XCTest
@testable import AgentInterface

/// Copying a table as HTML or a picture, and quoting a passage of a reply.
@MainActor final class CopyAndQuoteTests: XCTestCase {
  // MARK: Tables copied as HTML and as a picture

  private let table = MarkdownTable(header: ["Name", "**Amount**", "Note"], alignments: [.leading, .trailing, .center],
    rows: [["Ada & co", "1,200", "[docs](https://example.com/a?b=1&c=2)"], ["x > y", "`x`", "*soon* ~~never~~"]])

  func testATableCopiesAsEscapedHTMLWithItsAlignmentAndInlineStyles() {
    let html = TableExport.html(table)
    XCTAssertEqual(html, """
      <table><thead><tr><th>Name</th><th style="text-align: right"><strong>Amount</strong></th>\
      <th style="text-align: center">Note</th></tr></thead><tbody>\
      <tr><td>Ada &amp; co</td><td style="text-align: right">1,200</td>\
      <td style="text-align: center"><a href="https://example.com/a?b=1&amp;c=2">docs</a></td></tr>\
      <tr><td>x &gt; y</td><td style="text-align: right"><code>x</code></td>\
      <td style="text-align: center"><em>soon</em> <del>never</del></td></tr></tbody></table>
      """)
    XCTAssertTrue(TableExport.html(table, rightToLeft: true).hasPrefix(#"<table dir="rtl">"#))
    let headerOnly = MarkdownTable(header: ["A"], alignments: [.leading], rows: [])
    XCTAssertEqual(TableExport.html(headerOnly), "<table><thead><tr><th>A</th></tr></thead></table>")
    XCTAssertEqual(TableExport.inlineHTML("[x](javascript:alert(1))"), "x", "Only web and mail links stay links")
    XCTAssertEqual(TableExport.escape(#"a"b'c"#), "a&quot;b&#39;c")
  }

  func testTheHTMLCopyCarriesRichAndPlainFlavors() throws {
    let markup = TableExport.html(table)
    let item = TableExport.htmlItem(markup)
    XCTAssertEqual(item[UTType.html.identifier] as? String, #"<meta charset="utf-8">"# + markup)
    XCTAssertEqual(item[UTType.utf8PlainText.identifier] as? String, markup, "A plain-text paste gets the markup itself")
  }

  func testATablePictureKeepsTheScreenDensityUnlessThatMakesItTooLarge() throws {
    XCTAssertEqual(TableExport.pngScale(size: CGSize(width: 300, height: 120), displayScale: 3), 3)
    XCTAssertEqual(TableExport.pngScale(size: CGSize(width: 4_096, height: 200), displayScale: 3), 2)
    XCTAssertEqual(TableExport.pngScale(size: .zero, displayScale: 2), 2)
    XCTAssertEqual(TableExport.pngScale(size: CGSize(width: 10, height: 10), displayScale: 0), 1)

    let png = try XCTUnwrap(TableExport.png(table, scheme: .dark, displayScale: 2))
    XCTAssertEqual(Array(png.prefix(4)), [0x89, 0x50, 0x4E, 0x47], "The copy is PNG data")
    let image = try XCTUnwrap(UIImage(data: png)?.cgImage)
    XCTAssertGreaterThan(image.width, 32 * 2, "The picture holds the table and its 16-point margins")
    XCTAssertGreaterThan(image.height, 32 * 2)
  }

  // MARK: Quoting a passage of a reply

  func testAPassageIsTheSelectedWordsTrimmedAndSafeForAStaleRange() {
    let text = "First line.\n\nSecond line holds the answer."
    XCTAssertEqual(PassageQuote.selection(in: text, range: NSRange(location: 13, length: 11)), "Second line")
    XCTAssertEqual(PassageQuote.selection(in: text, range: NSRange(location: 13, length: 500)), "Second line holds the answer.")
    XCTAssertEqual(PassageQuote.selection(in: text, range: NSRange(location: 500, length: 3)), "")
    XCTAssertEqual(PassageQuote.selection(in: text, range: NSRange(location: NSNotFound, length: 0)), "")
    XCTAssertEqual(PassageQuote.selection(in: "🐎 gate", range: NSRange(location: 0, length: 2)), "🐎", "Ranges count UTF-16 units")
    XCTAssertEqual(PassageQuote.passage("\n  the gate is latched \n"), "the gate is latched")
    XCTAssertNil(PassageQuote.passage(" \n\t"))
    XCTAssertEqual(PassageQuote.summary("one"), "1 word selected")
    XCTAssertEqual(PassageQuote.summary("the north\ngate"), "3 words selected")
    XCTAssertEqual(ReplyQuote.block("Second line\nholds it"), "> Second line\n> holds it\n\n")
  }

  func testOnlyASettledReplyCanBeQuotedAPassageAtATime() {
    XCTAssertTrue(PassageQuote.quotable(Message(id: "a1", role: "assistant", text: "It is latched.")))
    XCTAssertFalse(PassageQuote.quotable(Message(id: "u1", role: "user", text: "Is it latched?")))
    XCTAssertFalse(PassageQuote.quotable(Message(id: "a2-inflight", role: "assistant", text: "Still writing")))
    XCTAssertFalse(PassageQuote.quotable(Message(id: "a3", role: "assistant", text: "")))
    var progress = Message(id: "a4", role: "assistant", text: "I'll check the gate first.")
    progress.interim = true
    XCTAssertFalse(PassageQuote.quotable(progress), "A progress line is never the answer")
    XCTAssertEqual(ReplyQuote.quote("Anything", store: nil), .refused, "With no open chat nothing is quoted")
  }
}
