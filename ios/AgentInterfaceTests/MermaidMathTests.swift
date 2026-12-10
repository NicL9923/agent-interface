import SwiftUI
import XCTest
@testable import AgentInterface

/// Math and Mermaid in replies, against what the web's parser and renderer do
/// (src/components/markdown-parser.ts, MessageMarkdown.tsx and tests/markdown-parser.test.ts).
@MainActor final class MermaidMathTests: XCTestCase {
  private func parse(_ text: String) -> [MarkdownBlock] { Markdown.parse(text) }
  /// Fixed metrics, so layouts do not depend on the simulator's fonts.
  private let measure = { (text: String) -> CGSize in CGSize(width: CGFloat(text.count) * 8, height: 16) }

  // MARK: Blocks

  func testOnlyAClosedFenceBecomesAFigure() {
    XCTAssertEqual(parse("```mermaid\nflowchart LR\n  A --> B\n```\n\nAfter"), [.mermaid("flowchart LR\n  A --> B"), .paragraph("After")])
    XCTAssertEqual(parse("```Mermaid\ngraph TD\n```"), [.mermaid("graph TD")])
    XCTAssertEqual(parse("~~~latex\nx^2\n~~~"), [.math("x^2")])
    for language in ["math", "tex", "katex"] { XCTAssertEqual(parse("```\(language)\na\n```"), [.math("a")], language) }
    // Still streaming in, or empty: code, as on the web.
    XCTAssertEqual(parse("```mermaid\nflowchart LR"), [.code(language: "mermaid", text: "flowchart LR")])
    XCTAssertEqual(parse("```math\n\n```"), [.code(language: "math", text: "")])
    XCTAssertEqual(parse("```python\nx = 1\n```"), [.code(language: "python", text: "x = 1")])
  }

  func testDisplayMathBlocksAloneOrOnOneLine() {
    XCTAssertEqual(parse("$$\na\n\nb\n$$\n\nAfter"), [.math("a\n\nb"), .paragraph("After")])
    XCTAssertEqual(parse("$$ E = mc^2 $$"), [.math(" E = mc^2 ")])
    XCTAssertEqual(parse("$$\nx = 1"), [.code(language: "math", text: "x = 1")])
    XCTAssertEqual(parse("Intro\n$$\nx\n$$"), [.paragraph("Intro"), .math("x")])
    // The web keeps the closing line's text up to its `$$`, space and all.
    XCTAssertEqual(parse("$$\nx = 1 $$"), [.math("x = 1 ")])
    // Text after the closing `$$` makes a paragraph with display math inline.
    XCTAssertEqual(parse("$$x$$ is the area"), [.paragraph("$$x$$ is the area")])
    XCTAssertEqual(parse("| a |\n| - |\n| 1 |\n$$\nx\n$$").count, 2)
    // A `$$` inside a code fence is code.
    XCTAssertEqual(parse("```\n$$\n```"), [.code(language: nil, text: "$$")])
  }

  func testAStreamedReplyWithMathAndDiagramsParsesAsAWholeParseAtEveryPatch() {
    let reply = """
      Intro.

      $$
      a

      b
      $$

      Then a diagram:

      ```mermaid
      flowchart LR
        A --> B
      ```

      Inline $x^2$ costs $5.

      - item

        $$
        y
        $$

      Done.

      """
    let characters = Array(reply)
    for chunk in [1, 5] {
      let cache = MarkdownCache()
      for end in stride(from: chunk, through: characters.count + chunk - 1, by: chunk) {
        let prefix = String(characters[..<min(end, characters.count)])
        XCTAssertEqual(cache.streamingBlocks(prefix).blocks, Markdown.parse(prefix), "chunk \(chunk), length \(prefix.count)")
      }
    }
  }

  func testFiguresStandOutsideReplyBubbles() {
    XCTAssertFalse(ReplyBubbles.isProse(.math("x")))
    XCTAssertFalse(ReplyBubbles.isProse(.mermaid("graph TD")))
    XCTAssertFalse(ReplyBubbles.isProse(.list(MarkdownList(start: nil, items: [MarkdownListItem(blocks: [.paragraph("a"), .math("x")])]))))
    XCTAssertTrue(ReplyBubbles.isProse(.paragraph("Costs $5 to $10")))
  }

  func testSelectTextShowsTheFormulaAndTheDiagramSource() {
    let text = "$$\n\\frac{1}{2}\n$$\n\n```mermaid\ngraph TD\nA-->B\n```"
    XCTAssertEqual(SelectableText().attributed(Message(id: "reply", role: "assistant", text: text)).string, "½\n\ngraph TD\nA-->B")
  }

  // MARK: Inline math

  private func math(_ text: String) -> (text: String, formulas: [String]) {
    let value = Markdown.attributed(text)
    let formulas = value.runs.filter { $0.inlinePresentationIntent == .emphasized }.map { String(value[$0.range].characters) }
    return (String(value.characters), formulas)
  }

  func testInlineMathFollowsTheWebsRulesAndLeavesPricesAlone() {
    let cases: [(String, String, [String])] = [
      ("Area $\\pi r^2$ and hay runs $5 to $10.", "Area π r² and hay runs $5 to $10.", ["π r²"]),
      ("between $5-$10", "between $5-$10", []),
      ("$20,000 and $30,000", "$20,000 and $30,000", []),
      ("costs $ 5$", "costs $ 5$", []),
      ("escaped \\$x\\$", "escaped $x$", []),
      ("`$x$` stays code", "$x$ stays code", []),
      ("$x_{ij}$ indexes", "xᵢⱼ indexes", ["xᵢⱼ"]),
      ("$$\\frac{a}{b}$$ inline", "a/b inline", ["a/b"]),
      ("no closer $x", "no closer $x", []),
      ("$$x$ reads a dollar, then math", "$x reads a dollar, then math", ["x"]),
    ]
    for (source, text, formulas) in cases {
      let result = math(source)
      XCTAssertEqual(result.text, text, source)
      XCTAssertEqual(result.formulas, formulas, source)
    }
  }

  func testMarkdownMarksInsideMathStayText() {
    let value = Markdown.attributed("See $[a, b]$ and $\\text{*not bold*}$.")
    XCTAssertEqual(String(value.characters), "See [a, b] and *not bold*.")
    XCTAssertFalse(value.runs.contains { $0.link != nil || $0.inlinePresentationIntent?.contains(.stronglyEmphasized) == true })
    XCTAssertFalse(String(value.characters).contains(Markdown.mathMarks.open))
  }

  // MARK: TeX

  func testTeXReadsAsUnicode() {
    let cases: [(String, String)] = [
      ("\\frac{1}{2}", "½"),
      ("\\frac12", "½"),
      ("\\frac{a+b}{c}", "(a+b)/c"),
      ("\\sqrt{x^2 + 1}", "√(x² + 1)"),
      ("\\sqrt[3]{8}", "∛8"),
      ("\\alpha + \\beta \\leq \\Gamma", "α + β ≤ Γ"),
      ("e^{i\\pi} = -1", "e^(iπ) = −1"),
      ("x_{n+1}", "xₙ₊₁"),
      ("\\mathbb{R}^n", "ℝⁿ"),
      ("\\text{if } x > 0", "if x > 0"),
      ("\\hat{x}", "x\u{0302}"),
      ("\\sum_{i=1}^{n} i", "∑ᵢ₌₁ⁿ i"),
      ("\\lim_{x \\to 0}", "lim_(x→0)"),
      ("\\left( \\frac{a}{b} \\right)", "( a/b )"),
      ("\\not\\in", "∉"),
      ("\\unknowncommand", "unknowncommand"),
      ("\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}", "( a\u{2003}b )\n( c\u{2003}d )"),
      ("\\begin{aligned} x &= 1 \\\\ y &= 2 \\end{aligned}", "x = 1\ny = 2"),
      ("f(x) = \\begin{cases} 1 & x > 0 \\\\ 0 & \\text{otherwise} \\end{cases}", "f(x) =\n{ 1\u{2003}x > 0\n\u{2003}0\u{2003}otherwise"),
      ("\\begin{matrix} a \\& b \\end{matrix}", "a & b"),
    ]
    for (tex, unicode) in cases { XCTAssertEqual(TeX.unicode(tex), unicode, tex) }
  }

  func testTeXItCannotReadSaysWhy() {
    XCTAssertEqual(TeX.problem("\\frac{a"), "A brace is never closed.")
    XCTAssertEqual(TeX.problem("a}"), "There is a closing brace without an opening one.")
    XCTAssertEqual(TeX.problem("\\begin{cases} x"), "Each \\begin needs a matching \\end.")
    XCTAssertNil(TeX.problem("\\{x\\} + \\frac{a}{b}"))
  }

  // MARK: Mermaid parsing

  func testFlowchartsReadNodesShapesAndEveryKindOfLink() throws {
    let source = """
      flowchart LR
        A[North gate] -->|open| B(Barn)
        B --> C{Hay?}
        C -- yes --> D((Feed))
        C -.-> A
        A & B ==> E[[Log]];
        F[("Store [main]")] <--> A
      """
    guard case .success(.flowchart(let chart)) = MermaidDiagram.parse(source) else { return XCTFail("\(MermaidDiagram.parse(source))") }
    XCTAssertEqual(chart.direction, .right)
    XCTAssertEqual(chart.nodes.map(\.id), ["A", "B", "C", "D", "E", "F"])
    XCTAssertEqual(chart.nodes.map(\.label), ["North gate", "Barn", "Hay?", "Feed", "Log", "Store [main]"])
    XCTAssertEqual(chart.nodes.map(\.shape), [.rectangle, .rounded, .diamond, .circle, .subroutine, .cylinder])
    typealias Edge = MermaidFlowchart.Edge
    XCTAssertEqual(chart.edges, [
      Edge(from: "A", to: "B", label: "open"),
      Edge(from: "B", to: "C"),
      Edge(from: "C", to: "D", label: "yes"),
      Edge(from: "C", to: "A", stroke: .dotted),
      Edge(from: "A", to: "E", stroke: .thick),
      Edge(from: "B", to: "E", stroke: .thick),
      Edge(from: "F", to: "A", arrowAtStart: true),
    ])
  }

  func testFlowchartLabelsHeadersAndFrontMatter() throws {
    guard case .success(.flowchart(let chart)) = MermaidDiagram.parse("---\ntitle: Gates\n---\ngraph TD;\n  A[\"Say #quot;hi#quot;<br>now\"]-->B;\n  B -. later .-> C")
    else { return XCTFail("did not parse") }
    XCTAssertEqual(chart.direction, .down)
    XCTAssertEqual(chart.nodes[0].label, "Say \"hi\"\nnow")
    XCTAssertEqual(chart.edges.last, MermaidFlowchart.Edge(from: "B", to: "C", label: "later", stroke: .dotted))
  }

  func testSequenceDiagramsReadParticipantsMessagesAndNotes() {
    let source = """
      sequenceDiagram
        participant A as Alice
        actor B
        A->>B: Hello
        B-->>A: Hi back
        A->>A: Think
        Note over A,B: Done
        loop Every day
          A-)B: Ping
        end
      """
    guard case .success(.sequence(let sequence)) = MermaidDiagram.parse(source) else { return XCTFail("did not parse") }
    XCTAssertEqual(sequence.participants, [.init(id: "A", label: "Alice"), .init(id: "B", label: "B")])
    XCTAssertEqual(sequence.steps, [
      .message(from: "A", to: "B", text: "Hello", dashed: false, arrow: true),
      .message(from: "B", to: "A", text: "Hi back", dashed: true, arrow: true),
      .message(from: "A", to: "A", text: "Think", dashed: false, arrow: true),
      .note(over: ["A", "B"], side: .over, text: "Done"),
      .message(from: "A", to: "B", text: "Ping", dashed: false, arrow: true),
    ])
  }

  func testDiagramsItCannotDrawSayWhy() {
    let cases: [(String, MermaidDiagram.Problem)] = [
      ("pie title Pets\n  \"Dogs\" : 3", .unsupported("pie chart")),
      ("classDiagram\n  A <|-- B", .unsupported("class")),
      ("this is not a diagram", .invalid("\"this\" is not a Mermaid diagram type.")),
      ("", .invalid("The diagram is empty.")),
      ("flowchart TD\n  --> B", .invalid("Line \"--> B\" doesn't start with a node.")),
      ("sequenceDiagram\n  Alice says hi", .invalid("Line \"Alice says hi\" is not a message, note or participant.")),
    ]
    for (source, problem) in cases {
      guard case .failure(let found) = MermaidDiagram.parse(source) else { XCTFail(source); continue }
      XCTAssertEqual(found, problem, source)
    }
    XCTAssertEqual(MermaidDiagram.Problem.unsupported("pie chart").message, "This app shows pie chart diagrams as source. The web app draws them.")
  }

  // MARK: Layout

  private struct NotAFlowchart: Error { var result: Result<MermaidDiagram, MermaidDiagram.Problem> }
  private func flowchart(_ source: String) throws -> MermaidScene {
    let result = MermaidDiagram.parse(source)
    guard case .success(.flowchart(let chart)) = result else { throw NotAFlowchart(result: result) }
    return MermaidScene.layout(chart, measure: measure)
  }

  func testFlowchartsRankEachNodePastItsFurthestPredecessor() throws {
    let scene = try flowchart("flowchart TD\nA[Start] --> B[Middle]\nB --> C[End]\nA --> C")
    let (a, b, c) = (scene.boxes[0].frame, scene.boxes[1].frame, scene.boxes[2].frame)
    XCTAssertLessThan(a.maxY, b.minY)
    XCTAssertLessThan(b.maxY, c.minY)
    // A line leaves and enters at the outlines.
    XCTAssertEqual(scene.lines[0].points.first!.y, a.maxY, accuracy: 0.5)
    XCTAssertEqual(scene.lines[0].points.last!.y, b.minY, accuracy: 0.5)
    for box in scene.boxes { XCTAssertTrue(CGRect(origin: .zero, size: scene.size).contains(box.frame), box.label) }

    let across = try flowchart("flowchart LR\nA --> B")
    XCTAssertLessThan(across.boxes[0].frame.maxX, across.boxes[1].frame.minX)
    let upward = try flowchart("flowchart BT\nA --> B")
    XCTAssertGreaterThan(upward.boxes[0].frame.minY, upward.boxes[1].frame.maxY)
  }

  func testFlowchartsBreakCyclesAndDrawLoopsOnANode() throws {
    let cycle = try flowchart("flowchart TD\nA --> B\nB --> A")
    XCTAssertLessThan(cycle.boxes[0].frame.maxY, cycle.boxes[1].frame.minY)
    let loop = try flowchart("flowchart TD\nA --> A")
    XCTAssertEqual(loop.lines[0].points.count, 4)
    XCTAssertGreaterThan(loop.size.width, loop.boxes[0].frame.maxX + 18)
  }

  func testFlowchartsOrderRanksToUncrossLines() throws {
    let scene = try flowchart("flowchart TD\nA\nB\nC\nD\nA --> D\nB --> C")
    let frame = Dictionary(uniqueKeysWithValues: scene.boxes.map { ($0.label, $0.frame) })
    XCTAssertLessThan(frame["A"]!.midX, frame["B"]!.midX)
    XCTAssertLessThan(frame["D"]!.midX, frame["C"]!.midX)
  }

  func testDiagramsDescribeThemselvesToVoiceOver() throws {
    XCTAssertEqual(try flowchart("flowchart LR\nA[North gate] -->|open| B[Barn]\nC[Lone]").summary,
      "Flowchart, left to right, 3 steps. North gate to Barn, open. Lone.")
    guard case .success(.sequence(let sequence)) = MermaidDiagram.parse("sequenceDiagram\nA->>B: Hi") else { return XCTFail() }
    XCTAssertEqual(MermaidScene.layout(sequence, measure: measure).summary, "Sequence diagram between A, B. A to B: Hi.")
  }

  func testSequenceColumnsMakeRoomForTheirMessages() throws {
    let long = "A much longer message here"
    guard case .success(.sequence(let sequence)) = MermaidDiagram.parse("sequenceDiagram\nA->>B: Hi\nB->>C: \(long)\nC->>C: Self\nNote left of A: Early")
    else { return XCTFail() }
    let scene = MermaidScene.layout(sequence, measure: measure)
    let lifelines = scene.lines.filter(\.guide)
    XCTAssertEqual(lifelines.count, 3)
    let centers = lifelines.map { $0.points[0].x }
    XCTAssertGreaterThanOrEqual(centers[2] - centers[1], CGFloat(long.count) * 8 + 24)
    let messages = scene.lines.filter { !$0.guide }
    XCTAssertEqual(messages.map(\.label), ["Hi", long, "Self"])
    XCTAssertLessThan(messages[0].points[0].y, messages[1].points[0].y)
    XCTAssertEqual(messages[2].points.count, 4)
    // A note left of the first participant moves everything right instead of leaving the canvas.
    for box in scene.boxes { XCTAssertGreaterThanOrEqual(box.frame.minX, MermaidScene.margin - 0.5, box.label) }
    for line in scene.lines { for point in line.points { XCTAssertLessThanOrEqual(point.x, scene.size.width) } }
  }

  func testACanvasDrawsAtItsSceneSize() throws {
    let scene = try flowchart("flowchart TD\nA((Start)) --> B{Choice}\nB -->|yes| C[(Store)]\nB -.-> D{{Done}}")
    let image = try XCTUnwrap(ImageRenderer(content: MermaidCanvas(scene: scene, font: .systemFont(ofSize: 13))).uiImage)
    XCTAssertEqual(image.size, scene.size)
  }

  // MARK: Tables

  func testTablesCopyAsTheWebsHTMLAndAsAnImage() throws {
    let table = MarkdownTable(header: ["a", "b\"<"], alignments: [.leading, .center], rows: [["1", ""]])
    // The same string tests/markdown-figures-ui.test.ts pins for the web's tableToHtml.
    XCTAssertEqual(table.html,
      "<table style=\"border-collapse:collapse\"><thead><tr>"
        + "<th style=\"border:1px solid #d0d7de;padding:6px 10px;vertical-align:top;text-align:left;background:#f3f4f6;font-weight:600\">a</th>"
        + "<th style=\"border:1px solid #d0d7de;padding:6px 10px;vertical-align:top;text-align:center;background:#f3f4f6;font-weight:600\">b&quot;&lt;</th>"
        + "</tr></thead><tbody><tr>"
        + "<td style=\"border:1px solid #d0d7de;padding:6px 10px;vertical-align:top;text-align:left\">1</td>"
        + "<td style=\"border:1px solid #d0d7de;padding:6px 10px;vertical-align:top;text-align:center\"></td>"
        + "</tr></tbody></table>")
    XCTAssertEqual(MarkdownTable(header: ["**Bold** & [link](https://a.test)"], alignments: [.trailing], rows: []).html,
      "<table style=\"border-collapse:collapse\"><thead><tr><th style=\"border:1px solid #d0d7de;padding:6px 10px;vertical-align:top;text-align:right;background:#f3f4f6;font-weight:600\">Bold &amp; link</th></tr></thead></table>")
    let image = try XCTUnwrap(MarkdownTableView.image(table))
    XCTAssertGreaterThan(image.size.width, 20)
    XCTAssertEqual(image.scale, 2)
  }
}
