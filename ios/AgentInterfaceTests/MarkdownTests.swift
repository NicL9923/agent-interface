import SwiftUI
import UIKit
import XCTest
@testable import AgentInterface

/// The native Markdown parser against what the web's CommonMark and GFM parser renders
/// (src/components/markdown-parser.ts).
@MainActor final class MarkdownTests: XCTestCase {
  func testCodeKeepsEqualGlyphWidthsUnderTheRoundedAppFontAndScales() throws {
    func width(_ text: String, size: DynamicTypeSize) throws -> CGFloat {
      let renderer = ImageRenderer(content: Text(text).font(MarkdownCodeBlock.codeFont)
        .fixedSize().fontDesign(.rounded).environment(\.dynamicTypeSize, size))
      return try XCTUnwrap(renderer.uiImage).size.width
    }
    let normal = try width("iiiiiiii", size: .large)
    let accessible = try width("iiiiiiii", size: .accessibility3)
    XCTAssertGreaterThan(normal, 10)
    XCTAssertEqual(normal, try width("MMMMMMMM", size: .large), accuracy: 1)
    XCTAssertEqual(accessible, try width("MMMMMMMM", size: .accessibility3), accuracy: 1)
    XCTAssertGreaterThan(accessible, normal * 1.5)
  }

  /// Select text shows a reply as rendered, so a selection copies words without Markdown marks.
  func testSelectTextRendersAReplyWithoutMarkdownMarks() throws {
    let source = """
      # Feed plan
      Give the **mare** extra *hay* and `2 scoops`.

      - Barn
        1. Water
      - [x] Gate

      > Check the fence.

      | Horse | Hay |
      | --- | --- |
      | Mare and foal | 2 |
      | *left | right* |

      ```
      let x = **1**
      ```
      Before
      ```agent-ui
      {"version":1,"cards":[{"id":"shopping","type":"checklist","title":"Groceries","items":[{"id":"milk","text":"Milk"}]}]}
      ```
      """
    let rendered = SelectableText().attributed(Message(id: "reply", role: "assistant", text: source))
    XCTAssertEqual(rendered.string, """
      Feed plan

      Give the mare extra hay and 2 scoops.

      • Barn
      1. Water
      ☑ Gate

      Check the fence.

      Horse\tHay
      Mare and foal\t2
      *left\tright*

      let x = **1**

      Before

      Groceries
      Milk
      """)
    let text = rendered.string as NSString
    func font(_ word: String) throws -> UIFont {
      try XCTUnwrap(rendered.attribute(.font, at: text.range(of: word).location, effectiveRange: nil) as? UIFont)
    }
    XCTAssertTrue(try font("mare").fontDescriptor.symbolicTraits.contains(.traitBold))
    XCTAssertTrue(try font("hay").fontDescriptor.symbolicTraits.contains(.traitItalic))
    XCTAssertTrue(try font("2 scoops").fontDescriptor.symbolicTraits.contains(.traitMonoSpace))
    XCTAssertFalse(try font("Give").fontDescriptor.symbolicTraits.contains(.traitBold))
    // Every row shares tab stops past the widest first cell, here a body cell, so the columns line up.
    func stops(_ word: String) -> [CGFloat] {
      (rendered.attribute(.paragraphStyle, at: text.range(of: word).location, effectiveRange: nil) as? NSParagraphStyle)?
        .tabStops.map(\.location) ?? []
    }
    let widest = ["Horse", "Mare and foal", "*left"].map { rendered.attributedSubstring(from: text.range(of: $0)).size().width }.max() ?? 0
    XCTAssertEqual(stops("Horse").count, 1)
    XCTAssertGreaterThan(stops("Horse").first ?? 0, widest)
    XCTAssertEqual(stops("Mare"), stops("Horse"))
    XCTAssertEqual(stops("*left"), stops("Horse"))
    let quote = rendered.attribute(.paragraphStyle, at: text.range(of: "Check").location, effectiveRange: nil) as? NSParagraphStyle
    XCTAssertEqual(quote?.headIndent, 16, "A quote is indented rather than marked with >")
    // A person's own message shows exactly as typed: the transcript does not render its Markdown either.
    XCTAssertEqual(SelectableText().attributed(Message(id: "mine", role: "user", text: "**not bold** # here")).string, "**not bold** # here")
  }

  /// A paragraph's style comes from its first character, so a list marker and the quote it opens share one.
  func testSelectTextKeepsAQuoteIndentBehindAListMarker() throws {
    let rendered = SelectableText().attributed(Message(id: "reply", role: "assistant", text: "- > Quoted text"))
    XCTAssertEqual(rendered.string, "• Quoted text")
    let marker = try XCTUnwrap(rendered.attribute(.paragraphStyle, at: 0, effectiveRange: nil) as? NSParagraphStyle)
    XCTAssertEqual(marker.firstLineHeadIndent, 0)
    XCTAssertGreaterThan(marker.headIndent, 16, "Wrapped lines keep the quote's indent past the marker")
    XCTAssertEqual(rendered.attribute(.paragraphStyle, at: 2, effectiveRange: nil) as? NSParagraphStyle, marker)
  }

  func testSelectTextKeepsATablesColumnsBehindAListMarker() throws {
    let rendered = SelectableText().attributed(Message(id: "reply", role: "assistant",
      text: "- | Horse | Hay |\n  | --- | --- |\n  | Mare and foal | 2 |"))
    XCTAssertEqual(rendered.string, "• Horse\tHay\nMare and foal\t2")
    let text = rendered.string as NSString
    func stops(_ word: String) -> [CGFloat] {
      (rendered.attribute(.paragraphStyle, at: text.range(of: word).location, effectiveRange: nil) as? NSParagraphStyle)?
        .tabStops.map(\.location) ?? []
    }
    XCTAssertEqual(stops("Mare").count, 1)
    XCTAssertEqual(stops("Horse"), stops("Mare"), "The header row keeps the table's stops under the marker's style")
  }

  func testSelectTextFollowsTheReadersTextSize() throws {
    func bodySize(_ size: DynamicTypeSize) throws -> CGFloat {
      let rendered = SelectableText(size: size).attributed(Message(id: "reply", role: "assistant", text: "Hay"))
      return try XCTUnwrap(rendered.attribute(.font, at: 0, effectiveRange: nil) as? UIFont).pointSize
    }
    XCTAssertGreaterThan(try bodySize(.accessibility3), try bodySize(.large) * 1.5)
  }

  @MainActor func testSelectableTextCoordinatorRebuildsOnlyWhenMessageOrSizeChanges() {
    let coordinator = SelectableTextView.Coordinator()
    let view = UITextView()
    var builds = 0
    coordinator.build = { message, size in
      builds += 1
      return SelectableText(size: size).attributed(message)
    }
    let first = Message(id: "reply", role: "assistant", text: "First reply")
    let second = Message(id: "reply", role: "assistant", text: "Updated reply")

    coordinator.update(view, message: first, typeSize: .large)
    coordinator.update(view, message: first, typeSize: .large)
    XCTAssertEqual(builds, 1, "Repeated updates with the same message and size skip rebuilding")
    XCTAssertEqual(view.attributedText.string, "First reply")

    coordinator.update(view, message: first, typeSize: .accessibility2)
    XCTAssertEqual(builds, 2, "A Dynamic Type change rebuilds the attributed string")

    coordinator.update(view, message: second, typeSize: .accessibility2)
    XCTAssertEqual(builds, 3, "A message change rebuilds the attributed string")
    XCTAssertEqual(view.attributedText.string, "Updated reply")
  }

  func testSelectTextShowsEveryWordACardShows() throws {
    let card: [String: Any] = ["id": "reply", "type": "email", "title": "Reply to Sam", "to": ["sam@example.com"],
      "cc": ["ann@example.com"], "subject": "Saturday", "body": "Hi Sam,\nSee you then."]
    let data = try JSONSerialization.data(withJSONObject: ["version": 1, "cards": [card]])
    let reply = "```agent-ui\n" + String(decoding: data, as: UTF8.self) + "\n```"
    XCTAssertEqual(SelectableText().attributed(Message(id: "reply", role: "assistant", text: reply)).string, """
      Reply to Sam
      To: sam@example.com
      Cc: ann@example.com
      Subject: Saturday
      Hi Sam,
      See you then.
      """)
  }

  private func parse(_ text: String) -> [MarkdownBlock] { Markdown.parse(text) }
  private func links(_ text: String) -> [String] {
    Markdown.attributed(text).runs.compactMap { $0.link?.absoluteString }
  }

  func testNestedListsFollowTheItemContentIndent() {
    XCTAssertEqual(parse("- Barn\n  - Hay\n  - Feed\n- House"), [.list(MarkdownList(start: nil, items: [
      MarkdownListItem(blocks: [.paragraph("Barn"), .list(MarkdownList(start: nil, items: [
        MarkdownListItem(blocks: [.paragraph("Hay")]), MarkdownListItem(blocks: [.paragraph("Feed")]),
      ]))]),
      MarkdownListItem(blocks: [.paragraph("House")]),
    ]))])
    // Under "1. ", content starts at column 3, so a bullet at column 2 starts a new list instead.
    XCTAssertEqual(parse("1. Step\n   - Detail"), [.list(MarkdownList(start: 1, items: [
      MarkdownListItem(blocks: [.paragraph("Step"), .list(MarkdownList(start: nil, items: [MarkdownListItem(blocks: [.paragraph("Detail")])]))]),
    ]))])
    XCTAssertEqual(parse("1. Step\n  - Detail").count, 2)
    // A blank line between items keeps one list; a lazy line continues the item's paragraph.
    XCTAssertEqual(parse("- One\n\n- Two\nmore"), [.list(MarkdownList(start: nil, items: [
      MarkdownListItem(blocks: [.paragraph("One")]), MarkdownListItem(blocks: [.paragraph("Two more")]),
    ]))])
    XCTAssertEqual(parse("- One\n\nAfter"), [.list(MarkdownList(start: nil, items: [MarkdownListItem(blocks: [.paragraph("One")])])), .paragraph("After")])
  }

  func testOrderedListsCountFromTheirFirstNumber() {
    guard case .list(let list) = parse("3. Gate\n7. Fence\n1. Water").first else { return XCTFail("Expected a list") }
    XCTAssertEqual(list.start, 3)
    XCTAssertEqual((0..<3).map { MarkdownListView.marker(list, index: $0, depth: 0) }, ["3.", "4.", "5."])
    XCTAssertEqual(MarkdownListView.marker(MarkdownList(start: nil, items: []), index: 0, depth: 1), "◦")
    // A different delimiter starts a new list, and only "1." may interrupt a paragraph.
    XCTAssertEqual(parse("1. A\n2) B").count, 2)
    XCTAssertEqual(parse("The count was\n2. Not a list"), [.paragraph("The count was 2. Not a list")])
    XCTAssertEqual(parse("Steps\n1. First").count, 2)
  }

  func testTaskItemsAreReadOnlyChecks() {
    XCTAssertEqual(parse("- [x] Finished **work**\n* [ ] Pending\n- [ ]"), [
      .list(MarkdownList(start: nil, items: [
        MarkdownListItem(task: true, blocks: [.paragraph("Finished **work**")]),
      ])),
      .list(MarkdownList(start: nil, items: [
        MarkdownListItem(task: false, blocks: [.paragraph("Pending")]),
      ])),
      .list(MarkdownList(start: nil, items: [MarkdownListItem(blocks: [.paragraph("[ ]")])])),
    ])
  }

  func testQuotesNestBlocksAndTakeLazyLines() {
    XCTAssertEqual(parse("> Quoted\nlazy line\n> - item\n\nAfter"), [
      .quote([.paragraph("Quoted lazy line"), .list(MarkdownList(start: nil, items: [MarkdownListItem(blocks: [.paragraph("item")])]))]),
      .paragraph("After"),
    ])
    XCTAssertEqual(parse("> outer\n> > inner"), [.quote([.paragraph("outer"), .quote([.paragraph("inner")])])])
  }

  func testRulesAndHeadings() {
    XCTAssertEqual(parse("---\n***\n_ _ _\n- - -"), [.rule, .rule, .rule, .rule])
    XCTAssertEqual(parse("Title\n---"), [.heading(level: 2, text: "Title")])
    XCTAssertEqual(parse("Title\n==="), [.heading(level: 1, text: "Title")])
    XCTAssertEqual(parse("# One\n###### Six ###\n####### Seven\n#Tag"), [
      .heading(level: 1, text: "One"), .heading(level: 6, text: "Six"), .paragraph("####### Seven #Tag"),
    ])
    XCTAssertEqual(parse("## C# notes"), [.heading(level: 2, text: "C# notes")])
    let heading = Markdown.attributed("**Bold** title")
    XCTAssertTrue(heading.runs.contains { $0.inlinePresentationIntent?.contains(.stronglyEmphasized) == true })
    XCTAssertEqual(String(heading.characters), "Bold title")
    XCTAssertEqual(MarkdownBlockView.headingFont(1), .title2.weight(.semibold))
    XCTAssertEqual(MarkdownBlockView.headingFont(2), .title3.weight(.semibold))
    XCTAssertEqual(MarkdownBlockView.headingFont(5), .headline)
  }

  func testFencesOfEitherKindAndAnyLength() {
    XCTAssertEqual(parse("~~~python\nprint(1)\n~~~"), [.code(language: "python", text: "print(1)")])
    XCTAssertEqual(parse("````md\n```\ninner\n```\n````"), [.code(language: "md", text: "```\ninner\n```")])
    XCTAssertEqual(parse("```swift title=\"A\"\nlet a = 1\n```"), [.code(language: "swift", text: "let a = 1")])
    // An indented fence removes its own indent from each line, and a ~~~ line does not close ```.
    XCTAssertEqual(parse("  ```js\n  let a\n    b\n  ~~~\n  ```\nAfter"), [.code(language: "js", text: "let a\n  b\n~~~"), .paragraph("After")])
    XCTAssertEqual(parse("```\nunclosed\n\nstill code"), [.code(language: nil, text: "unclosed\n\nstill code")])
    XCTAssertEqual(parse("    indented\n    code\n\nText"), [.code(language: nil, text: "indented\ncode"), .paragraph("Text")])
    XCTAssertEqual(parse("Para\n    continues"), [.paragraph("Para continues")])
  }

  func testSoftBreaksAreSpacesAndHardBreaksStay() {
    XCTAssertEqual(parse("one\ntwo\n  three"), [.paragraph("one two three")])
    XCTAssertEqual(parse("one  \ntwo"), [.paragraph("one\ntwo")])
    XCTAssertEqual(parse("one\\\ntwo"), [.paragraph("one\ntwo")])
    XCTAssertEqual(parse("one\\\\\ntwo"), [.paragraph("one\\\\ two")])
    XCTAssertEqual(parse("a\r\nb"), [.paragraph("a b")])
    // 1:1 user messages opt into softBreaks so single Enter newlines remain line breaks.
    XCTAssertEqual(Markdown.parse("line 1\nline 2\n\n> quoted 1\n> quoted 2", softBreaks: true), [
      .paragraph("line 1\nline 2"),
      .quote([.paragraph("quoted 1\nquoted 2")]),
    ])
  }

  func testManagedFileImagesSplitInlineAndRejectUnsafePaths() {
    XCTAssertTrue(Markdown.isManagedFilePath("/api/files/barn-photo.png"))
    XCTAssertFalse(Markdown.isManagedFilePath("/api/files/"))
    XCTAssertFalse(Markdown.isManagedFilePath("/api/files/../secret"))
    XCTAssertFalse(Markdown.isManagedFilePath("/api/files/%2e%2e/secret"))
    XCTAssertFalse(Markdown.isManagedFilePath("https://example.test/api/files/photo.png"))

    XCTAssertEqual(
      Markdown.paragraphPieces("Here: ![Barn](/api/files/barn-1) and ![External](https://x.test/a.png)"),
      [
        .text("Here: "),
        .managedImage(.init(path: "/api/files/barn-1", alt: "Barn")),
        .text(" and ![External](https://x.test/a.png)"),
      ])
    XCTAssertEqual(
      Markdown.paragraphPieces("`![Code](/api/files/not-image)`"),
      [.text("`![Code](/api/files/not-image)`")])
    XCTAssertTrue(Markdown.isOnlyManagedImages("![Barn](/api/files/barn-1)"))
    XCTAssertFalse(Markdown.isOnlyManagedImages("Look: ![Barn](/api/files/barn-1)"))
  }

  func testCodeBlockCollapseThresholdAndPreview() {
    let shortCode = (1...24).map { "line \($0)" }.joined(separator: "\n")
    let longCode = (1...30).map { "line \($0)" }.joined(separator: "\n")
    XCTAssertEqual(MarkdownCodeBlock.lineCount(shortCode + "\n"), 24)
    XCTAssertEqual(MarkdownCodeBlock.lineCount(longCode), 30)
    XCTAssertFalse(MarkdownCodeBlock.isCollapsible(shortCode, settled: true))
    XCTAssertFalse(MarkdownCodeBlock.isCollapsible(longCode, settled: false), "Never collapse while streaming")
    XCTAssertTrue(MarkdownCodeBlock.isCollapsible(longCode, settled: true))
    XCTAssertEqual(MarkdownCodeBlock.lineCount(MarkdownCodeBlock.previewText(longCode)), 18)
  }

  func testRawHTMLIsSkippedLikeSkipHtml() {
    XCTAssertEqual(parse("<div>\nhidden\n</div>\n\nShown"), [.paragraph("Shown")])
    XCTAssertEqual(parse("<!-- note\nstill note -->\nText"), [.paragraph("Text")])
    XCTAssertEqual(parse("<script>\nalert(1)\n</script>\nText"), [.paragraph("Text")])
    XCTAssertEqual(parse("<custom-tag>\n\nText"), [.paragraph("Text")])
    // A lone tag cannot interrupt a paragraph, so it stays inline and is stripped there.
    XCTAssertEqual(parse("Text\n<span>"), [.paragraph("Text <span>")])
    XCTAssertEqual(Markdown.inlineSource("a <b>bold</b> `<i>` <https://x.test> c<br/>"), "a bold `<i>` <https://x.test> c")
    XCTAssertEqual(String(Markdown.attributed("Use List<String> here").characters), "Use List here")
  }

  func testImagesBecomeTheWebsOpenImageLinks() {
    XCTAssertEqual(Markdown.inlineSource("![Chart](https://x.test/c.png \"Title\")"), "[Open image: Chart](https://x.test/c.png)")
    XCTAssertEqual(Markdown.inlineSource("![](https://x.test/c.png)"), "[Open image](https://x.test/c.png)")
    XCTAssertEqual(Markdown.inlineSource("![Map]()"), "Map")
    XCTAssertEqual(Markdown.inlineSource("![]()"), "Image unavailable")
    XCTAssertEqual(Markdown.inlineSource("`![a](b)` \\![c](d)"), "`![a](b)` \\![c](d)")
    let image = Markdown.attributed("![Chart](https://x.test/c.png)")
    XCTAssertEqual(String(image.characters), "Open image: Chart")
    XCTAssertEqual(links("![Chart](https://x.test/c.png)"), ["https://x.test/c.png"])
  }

  func testBareURLsAndEmailsAreLinkedOutsideCodeAndLinks() {
    XCTAssertEqual(links("See https://example.com/a_(b). Then www.ranch.test, or mail hand@ranch.test!"),
      ["https://example.com/a_(b)", "http://www.ranch.test", "mailto:hand@ranch.test"])
    XCTAssertEqual(links("(https://example.com/x)"), ["https://example.com/x"])
    XCTAssertEqual(links("`https://example.com` and [site](https://a.test) https://b.test"), ["https://a.test", "https://b.test"])
    XCTAssertEqual(links("no link in example.com or http:/broken"), [])
  }

  func testTablesNeedADelimiterRowAndKeepItsAlignment() {
    XCTAssertEqual(parse("| L | C | R |\n|:--|:-:|--:|\n| 1 | 2 |\n| a | b | c | d |\n\nAfter"), [
      .table(MarkdownTable(header: ["L", "C", "R"], alignments: [.leading, .center, .trailing], rows: [["1", "2", ""], ["a", "b", "c"]])),
      .paragraph("After"),
    ])
    XCTAssertEqual(parse("a | b\nnot a --- delimiter"), [.paragraph("a | b not a --- delimiter")])
    XCTAssertEqual(parse("a | b\n--- | --- | ---"), [.paragraph("a | b --- | --- | ---")])
    XCTAssertEqual(parse("Intro\n| A | B |\n| --- | --- |\n| 1 | 2 |"), [
      .paragraph("Intro"), .table(MarkdownTable(header: ["A", "B"], alignments: [.leading, .leading], rows: [["1", "2"]])),
    ])
    XCTAssertEqual(Markdown.tableCells("| First | | Last |"), ["First", "", "Last"])
    XCTAssertEqual(Markdown.tableCells("| A\\|B | C |"), ["A|B", "C"])
    XCTAssertEqual(Markdown.tableCells("A | B"), ["A", "B"])
    XCTAssertEqual(MarkdownTableView.alignment(.trailing), .trailing)
  }

  func testReferenceLinksAndFootnotesResolveAcrossTheReply() {
    XCTAssertEqual(
      MarkdownReferences.resolve("Call [the plumber][1] or [Ann][].\n\n[1]: tel:5550100\n[ann]: <https://example.test/a b> \"Ann\""),
      "Call [the plumber](<tel:5550100>) or [Ann](<https://example.test/a b>).\n\n\n")
    XCTAssertEqual(
      MarkdownReferences.resolve("Water early[^b] and often[^a].\n\n[^a]: Twice a week.\n[^b]: Before nine,\n    says [the almanac][al].\n[^unused]: Never shown.\n\n[al]: https://example.test"),
      "Water early¹ and often².\n\n---\n\n1. Before nine,\n   says [the almanac](<https://example.test>).\n2. Twice a week.")
    let code = "Use `[x][1]`.\n\n```\n[x][1]\n[1]: not a definition\n```"
    XCTAssertEqual(MarkdownReferences.resolve(code), code)
    XCTAssertEqual(MarkdownReferences.resolve("[1]: https://example.test\n[inline](https://kept.test) and [other]"),
      "\n[inline](https://kept.test) and [other]")
    let indented = "Uses [x][1].\n\n    let x = arr[1]\n\n    let y = arr[1]\n\n[1]: https://example.test"
    XCTAssertEqual(MarkdownReferences.resolve(indented),
      "Uses [x](<https://example.test>).\n\n    let x = arr[1]\n\n    let y = arr[1]\n\n", "Indented code stays as written")
    XCTAssertEqual(MarkdownReferences.resolve("- Call\n\n    [Ann][1]\n\n[1]: tel:5550100"),
      "- Call\n\n    [Ann](<tel:5550100>)\n\n", "Inside a list the same indent continues the item")
    XCTAssertEqual(MarkdownReferences.resolve("See [1].\n\n## Sources\n[1]: https://example.test"),
      "See [1](<https://example.test>).\n\n## Sources\n", "A definition may follow a heading at once")
    // Code stays as written after a list has ended, whatever ended it, and four spaces past an item's own text.
    let link = "[1]: https://example.test"
    for (source, resolved) in [
      ("- Step 1\n\n\(link)\n\n    let x = arr[1]", "- Step 1\n\n\n\n    let x = arr[1]"),
      ("- Step 1\n\n```\nfoo\n```\n\n    let x = arr[1]\n\n\(link)", "- Step 1\n\n```\nfoo\n```\n\n    let x = arr[1]\n\n"),
      ("See [1].\n\n- - -\n\n    let x = arr[1]\n\n\(link)", "See [1](<https://example.test>).\n\n- - -\n\n    let x = arr[1]\n\n"),
      ("- Item\n\n        let x = arr[1]\n\n\(link)", "- Item\n\n        let x = arr[1]\n\n"),
      ("- One\n  - Two\n\n      More on [1]\n\n\(link)", "- One\n  - Two\n\n      More on [1](<https://example.test>)\n\n"),
      ("1. One\nstill one\n\n    More on [1]\n\n\(link)", "1. One\nstill one\n\n    More on [1](<https://example.test>)\n\n"),
    ] { XCTAssertEqual(MarkdownReferences.resolve(source), resolved, source) }
    let plain = "Reading [1]: no definition here."
    XCTAssertEqual(MarkdownReferences.resolve(plain), plain)
    guard case .paragraph(let text) = Markdown.parse("See [the guide][g].\n\n[g]: https://example.test/g").first else {
      return XCTFail("Expected one paragraph")
    }
    XCTAssertEqual(Markdown.attributed(text).runs.compactMap(\.link), [URL(string: "https://example.test/g")])
  }
}

extension MarkdownTests {
  func testCachedParsingMatchesFreshParsingAsFencesAndTablesFinish() {
    let cache = MarkdownCache()
    let variants = ["hello", "```swift\nlet x", "```swift\nlet x = 1\n```", "| One | Two |\n| --- | --- |\n| 1", "| One | Two |\n| --- | --- |\n| 1 | 2 |"]
    for text in variants { XCTAssertEqual(cache.blocks(text), Markdown.parse(text)); XCTAssertEqual(cache.blocks(text), Markdown.parse(text)) }
    cache.clear(); XCTAssertEqual(cache.blocks(variants[0]), Markdown.parse(variants[0]))
  }
}
