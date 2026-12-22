import Foundation

/// A Markdown block, parsed the way the web's parser reads a reply
/// (src/components/markdown-parser.ts): CommonMark blocks, GFM tables and task lists, display
/// math and Mermaid diagrams, and raw HTML skipped.
indirect enum MarkdownBlock: Equatable {
  /// Inline Markdown with soft line breaks already collapsed to spaces. A `\n` is a hard break.
  case paragraph(String)
  case heading(level: Int, text: String)
  case code(language: String?, text: String)
  case quote([MarkdownBlock])
  case list(MarkdownList)
  case rule
  case table(MarkdownTable)
  /// A closed ```mermaid fence, drawn as a diagram. While it streams in it is still `.code`.
  case mermaid(String)
  /// Display math in TeX: a closed ```math, ```latex, ```tex or ```katex fence, or a `$$` block.
  case math(String)
}
struct MarkdownList: Equatable {
  /// The first number of an ordered list, which later items count up from. Nil for bullets.
  var start: Int?
  var items: [MarkdownListItem]
}
struct MarkdownListItem: Equatable {
  /// Set for a GFM task item: whether it is checked.
  var task: Bool?
  var blocks: [MarkdownBlock]
}
struct MarkdownTable: Equatable {
  enum Alignment: Equatable { case leading, center, trailing }
  var header: [String]
  var alignments: [Alignment]
  /// Rows padded or cut to the header's width, as GFM does.
  var rows: [[String]]
}

enum Markdown {
  /// The deepest quotes and lists nest, counting a list and its item as two levels as the web does
  /// (`MAX_NESTING` in src/components/markdown-parser.ts). A marker past it reads as literal text.
  /// 100 is markdown-it's default `maxNesting` and comrak's `MAX_LIST_DEPTH`.
  static let maxNesting = 100

  static func parse(_ source: String, softBreaks: Bool = false) -> [MarkdownBlock] {
    blocks(normalizedLines(MarkdownReferences.resolve(unifiedNewlines(source)))[...], softBreaks: softBreaks)
  }
  static func normalizedLines(_ source: String) -> [String] {
    unifiedNewlines(source).components(separatedBy: "\n").map(expandTabs)
  }
  static func unifiedNewlines(_ source: String) -> String {
    // Bytes, not characters: "\r\n" is one Character, which a search for "\r" would miss.
    guard source.utf8.contains(13) else { return source }
    return source.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
  }

  /// Parses the unsettled end of a streamed reply, `source` with unified newlines, and finds where
  /// the next parse of a longer copy can start instead. That is the last block at the margin that
  /// follows a blank line, does not start with a list marker and is not the still-growing last
  /// line. No block before it reads past that line, whose start can no longer change, and an
  /// unclosed fence or HTML block swallows it, so it never counts as a block start. Returns the
  /// blocks and, for that cut, the UTF-8 length of the text before it and the blocks it holds.
  static func parseTail(_ source: String) -> (blocks: [MarkdownBlock], settledBytes: Int, settledBlocks: Int) {
    let raw = source.components(separatedBy: "\n")
    let lines = raw.map(expandTabs)
    var cut: (line: Int, blocks: Int)?
    let result = blocks(lines[...]) { index, count in
      guard index > 0, index < lines.count - 1, isBlank(lines[index - 1]), indent(lines[index]) == 0,
        listMarker(lines[index]) == nil
      else { return }
      cut = (index, count)
    }
    guard let cut else { return (result, 0, 0) }
    return (result, raw[..<cut.line].reduce(0) { $0 + $1.utf8.count + 1 }, cut.blocks)
  }

  // MARK: Blocks

  /// `blockStart` hears each top-level line where a block starts with nothing pending, and how
  /// many blocks came before it.
  /// `depth` counts the quotes and lists around these lines, for `maxNesting`.
  static func blocks(
    _ lines: ArraySlice<String>,
    softBreaks: Bool = false,
    depth: Int = 0,
    blockStart: ((Int, Int) -> Void)? = nil
  ) -> [MarkdownBlock] {
    var result: [MarkdownBlock] = []
    var paragraph: [String] = []
    var index = lines.startIndex
    func flush() {
      if !paragraph.isEmpty { result.append(.paragraph(joinParagraph(paragraph, softBreaks: softBreaks))) }
      paragraph = []
    }
    while index < lines.endIndex {
      let line = lines[index]
      if isBlank(line) { flush(); index += 1; continue }
      if paragraph.isEmpty { blockStart?(index - lines.startIndex, result.count) }
      let spaces = indent(line)
      if spaces >= 4 {
        // Indented text continues a paragraph; otherwise it is an indented code block.
        if !paragraph.isEmpty { paragraph.append(line); index += 1; continue }
        result.append(indentedCode(lines, &index))
        continue
      }
      let content = String(line.dropFirst(spaces))
      if !paragraph.isEmpty, let level = setextLevel(content) {
        result.append(.heading(level: level, text: joinParagraph(paragraph, softBreaks: softBreaks)))
        paragraph = []; index += 1; continue
      }
      if let fence = fenceOpening(content) {
        flush(); result.append(fencedCode(lines, &index, fence: fence, indent: spaces)); continue
      }
      if let opening = mathOpening(content) {
        flush(); result.append(mathBlock(lines, &index, opening: opening)); continue
      }
      if let heading = atxHeading(content) { flush(); result.append(heading); index += 1; continue }
      if isRule(content) { flush(); result.append(.rule); index += 1; continue }
      // Past the nesting cap, a quote or list marker is literal text.
      if depth + 1 <= maxNesting, content.hasPrefix(">") {
        flush(); result.append(quote(lines, &index, softBreaks: softBreaks, depth: depth + 1)); continue
      }
      if depth + 2 <= maxNesting, let marker = listMarker(line), paragraph.isEmpty || marker.canInterruptParagraph {
        flush(); result.append(list(lines, &index, first: marker, softBreaks: softBreaks, depth: depth + 2)); continue
      }
      if let end = htmlBlockEnd(lines, index, interruptsParagraph: !paragraph.isEmpty) {
        flush(); index = end; continue
      }
      if let table = table(lines, &index) { flush(); result.append(table); continue }
      paragraph.append(content)
      index += 1
    }
    flush()
    return result
  }

  /// Whether a line starts a block that ends a lazy paragraph continuation.
  static func startsBlock(_ line: String) -> Bool {
    guard !isBlank(line), indent(line) < 4 else { return false }
    let content = String(line.dropFirst(indent(line)))
    return fenceOpening(content) != nil || mathOpening(content) != nil || atxHeading(content) != nil || isRule(content)
      || content.hasPrefix(">") || listMarker(line)?.canInterruptParagraph == true
  }

  private static func indentedCode(_ lines: ArraySlice<String>, _ index: inout Int) -> MarkdownBlock {
    var code: [String] = []
    while index < lines.endIndex, isBlank(lines[index]) || indent(lines[index]) >= 4 {
      code.append(isBlank(lines[index]) ? "" : String(lines[index].dropFirst(4)))
      index += 1
    }
    while code.last == "" { code.removeLast() }
    return .code(language: nil, text: code.joined(separator: "\n"))
  }

  struct Fence { var character: Character; var length: Int; var info: String }
  /// A ``` or ~~~ fence of three or more, whose first info word names the language.
  static func fenceOpening(_ content: String) -> Fence? {
    guard let first = content.first, first == "`" || first == "~" else { return nil }
    let length = content.prefix { $0 == first }.count
    guard length >= 3 else { return nil }
    let info = content.dropFirst(length).trimmingCharacters(in: .whitespaces)
    if first == "`" && info.contains("`") { return nil }
    return Fence(character: first, length: length, info: info.split(separator: " ").first.map(String.init) ?? "")
  }
  /// Fence languages that hold TeX, as on the web.
  static let mathLanguages: Set<String> = ["math", "latex", "tex", "katex"]
  private static func fencedCode(_ lines: ArraySlice<String>, _ index: inout Int, fence: Fence, indent opening: Int) -> MarkdownBlock {
    var body: [String] = []
    var closed = false
    index += 1
    while index < lines.endIndex {
      let line = lines[index]
      let spaces = indent(line)
      let content = line.dropFirst(spaces)
      index += 1
      if spaces < 4, content.prefix(while: { $0 == fence.character }).count >= fence.length,
        content.drop(while: { $0 == fence.character }).allSatisfy({ $0 == " " || $0 == "\t" })
      { closed = true; break }
      // Content loses as much indentation as the opening fence had.
      body.append(String(line.dropFirst(min(spaces, opening))))
    }
    let text = body.joined(separator: "\n")
    // Only a closed fence becomes a figure, so a diagram or formula still streaming in reads as code.
    if closed, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      let language = fence.info.lowercased()
      if language == "mermaid" { return .mermaid(text) }
      if mathLanguages.contains(language) { return .math(text) }
    }
    return .code(language: fence.info.isEmpty ? nil : fence.info, text: text)
  }

  enum MathOpening: Equatable {
    /// `$$` alone: the formula follows on the next lines, up to a line ending in `$$`.
    case open
    /// `$$ … $$` on one line.
    case line(String)
  }
  /// A display-math block's first line, as the web's `mathFenceOpening` reads it.
  static func mathOpening(_ content: String) -> MathOpening? {
    guard content.hasPrefix("$$") else { return nil }
    let rest = content.dropFirst(2)
    guard rest.contains("$$") else { return rest.allSatisfy { $0 == " " || $0 == "\t" } ? .open : nil }
    let trimmed = rest.reversed().drop { $0 == " " || $0 == "\t" }.reversed()
    guard String(trimmed).hasSuffix("$$"), trimmed.count > 2 else { return nil }
    return .line(String(trimmed.dropLast(2)))
  }
  /// A `$$` block. One still open at the end of the text reads as TeX code, as on the web.
  private static func mathBlock(_ lines: ArraySlice<String>, _ index: inout Int, opening: MathOpening) -> MarkdownBlock {
    index += 1
    if case .line(let tex) = opening { return .math(tex) }
    var body: [String] = []
    while index < lines.endIndex {
      let line = lines[index]
      index += 1
      let trimmed = String(line.reversed().drop { $0 == " " || $0 == "\t" }.reversed())
      if trimmed.hasSuffix("$$") {
        let rest = String(trimmed.dropLast(2).drop { $0 == " " })
        if !isBlank(rest) { body.append(rest) }
        return .math(body.joined(separator: "\n"))
      }
      body.append(line)
    }
    return .code(language: "math", text: body.joined(separator: "\n"))
  }

  static func atxHeading(_ content: String) -> MarkdownBlock? {
    let level = content.prefix { $0 == "#" }.count
    guard (1...6).contains(level) else { return nil }
    let rest = content.dropFirst(level)
    guard rest.isEmpty || rest.first == " " || rest.first == "\t" else { return nil }
    var text = rest.trimmingCharacters(in: .whitespaces)
    // An optional closing run of #s, separated by a space, is not part of the text.
    if text.allSatisfy({ $0 == "#" }) { text = "" }
    else if let range = text.range(of: #"[ \t]+#+$"#, options: .regularExpression) { text = String(text[..<range.lowerBound]) }
    return .heading(level: level, text: text)
  }
  static func setextLevel(_ content: String) -> Int? {
    let trimmed = content.trimmingCharacters(in: .whitespaces)
    guard let first = trimmed.first, first == "=" || first == "-", trimmed.allSatisfy({ $0 == first }) else { return nil }
    return first == "=" ? 1 : 2
  }
  static func isRule(_ content: String) -> Bool {
    let marks = content.filter { $0 != " " && $0 != "\t" }
    guard let first = marks.first, "-*_".contains(first), marks.count >= 3 else { return false }
    return marks.allSatisfy { $0 == first }
  }

  private static func quote(_ lines: ArraySlice<String>, _ index: inout Int, softBreaks: Bool, depth: Int) -> MarkdownBlock {
    var inner: [String] = []
    while index < lines.endIndex {
      let line = lines[index]
      let spaces = indent(line)
      if spaces < 4, line.dropFirst(spaces).hasPrefix(">") {
        var rest = String(line.dropFirst(spaces + 1))
        if rest.hasPrefix(" ") { rest.removeFirst() }
        inner.append(rest)
      } else if !isBlank(line), let last = inner.last, !isBlank(last), !startsBlock(line) {
        inner.append(line)  // A lazy continuation of the quoted paragraph.
      } else { break }
      index += 1
    }
    return .quote(blocks(inner[...], softBreaks: softBreaks, depth: depth))
  }

  struct ListMarker {
    var indent: Int
    var ordered: Bool
    var number: Int
    /// The bullet character, or the `.` or `)` after an ordered number.
    var symbol: Character
    /// The column the item's content starts at; continuation lines indent at least this far.
    var contentIndent: Int
    var rest: String
    /// An empty item, or an ordered one not starting at 1, cannot interrupt a paragraph.
    var canInterruptParagraph: Bool { !rest.isEmpty && (!ordered || number == 1) }
  }
  static func listMarker(_ line: String) -> ListMarker? {
    let spaces = indent(line)
    guard spaces < 4 else { return nil }
    let content = line.dropFirst(spaces)
    guard let first = content.first else { return nil }
    var marker = ListMarker(indent: spaces, ordered: false, number: 0, symbol: first, contentIndent: 0, rest: "")
    var width = 1
    if !"-*+".contains(first) {
      let digits = content.prefix { ("0"..."9").contains($0) }
      guard (1...9).contains(digits.count), let delimiter = content.dropFirst(digits.count).first,
        delimiter == "." || delimiter == ")"
      else { return nil }
      marker.ordered = true; marker.number = Int(digits) ?? 1; marker.symbol = delimiter; width = digits.count + 1
    }
    let after = content.dropFirst(width)
    let gap = after.prefix { $0 == " " }.count
    guard after.isEmpty || gap > 0 else { return nil }
    let text = after.dropFirst(gap)
    // Five or more spaces start indented code inside the item, one column after the marker.
    let used = text.isEmpty || gap > 4 ? 1 : gap
    marker.contentIndent = spaces + width + used
    marker.rest = text.isEmpty ? "" : String(after.dropFirst(used))
    return marker
  }
  private static func list(
    _ lines: ArraySlice<String>, _ index: inout Int, first: ListMarker, softBreaks: Bool, depth: Int
  ) -> MarkdownBlock {
    var items: [[String]] = []
    var current = [first.rest]
    var contentIndent = first.contentIndent
    index += 1
    func sibling(_ line: String) -> ListMarker? {
      guard let marker = listMarker(line), marker.ordered == first.ordered, marker.symbol == first.symbol,
        marker.indent < contentIndent
      else { return nil }
      return marker
    }
    while index < lines.endIndex {
      let line = lines[index]
      if isBlank(line) {
        // A blank line stays in the list only when the list continues after it.
        var next = index
        while next < lines.endIndex, isBlank(lines[next]) { next += 1 }
        guard next < lines.endIndex, indent(lines[next]) >= contentIndent || sibling(lines[next]) != nil else { break }
        current.append(contentsOf: Array(repeating: "", count: next - index))
        index = next
        continue
      }
      if indent(line) >= contentIndent {
        current.append(String(line.dropFirst(contentIndent)))
      } else if let marker = sibling(line) {
        items.append(current); current = [marker.rest]; contentIndent = marker.contentIndent
      } else if listMarker(line) != nil {
        break  // Another kind of marker starts a new list, even one that could not interrupt a paragraph.
      } else if let last = current.last, !isBlank(last), !startsBlock(line) {
        current.append(String(line.dropFirst(indent(line))))  // A lazy paragraph continuation.
      } else { break }
      index += 1
    }
    items.append(current)
    return .list(MarkdownList(start: first.ordered ? first.number : nil, items: items.map { listItem($0, softBreaks: softBreaks, depth: depth) }))
  }
  private static func listItem(_ lines: [String], softBreaks: Bool, depth: Int) -> MarkdownListItem {
    var lines = lines
    var task: Bool?
    if let first = lines.first, let range = first.range(of: #"^\[[ xX]\][ \t]+(?=\S)"#, options: .regularExpression) {
      task = first[first.index(after: first.startIndex)] != " "
      lines[0] = String(first[range.upperBound...])
    }
    return MarkdownListItem(task: task, blocks: blocks(lines[...], softBreaks: softBreaks, depth: depth))
  }

  /// A GFM table: a header row with pipes, then a delimiter row with as many cells.
  private static func table(_ lines: ArraySlice<String>, _ index: inout Int) -> MarkdownBlock? {
    let header = lines[index]
    guard header.contains("|"), index + 1 < lines.endIndex,
      let alignments = delimiterRow(lines[index + 1]),
      tableCells(header).count == alignments.count
    else { return nil }
    let width = alignments.count
    var rows: [[String]] = []
    index += 2
    while index < lines.endIndex, !isBlank(lines[index]), !startsBlock(lines[index]) {
      let cells = tableCells(lines[index])
      rows.append(Array(cells.prefix(width)) + Array(repeating: "", count: max(0, width - cells.count)))
      index += 1
    }
    return .table(MarkdownTable(header: tableCells(header), alignments: alignments, rows: rows))
  }
  static func delimiterRow(_ line: String) -> [MarkdownTable.Alignment]? {
    guard indent(line) < 4, line.contains("-") else { return nil }
    let cells = tableCells(line)
    guard !cells.isEmpty, cells.count > 1 || line.contains("|") else { return nil }
    var result: [MarkdownTable.Alignment] = []
    for cell in cells {
      guard cell.range(of: #"^:?-+:?$"#, options: .regularExpression) != nil else { return nil }
      result.append(cell.hasPrefix(":") && cell.hasSuffix(":") ? .center : cell.hasSuffix(":") ? .trailing : .leading)
    }
    return result
  }
  static func tableCells(_ row: String) -> [String] {
    var cells: [String] = []
    var cell = ""
    var escaped = false
    for c in row {
      if escaped {
        if c != "|" { cell.append("\\") }
        cell.append(c)
        escaped = false
      } else if c == "\\" {
        escaped = true
      } else if c == "|" {
        cells.append(cell.trimmingCharacters(in: .whitespaces))
        cell = ""
      } else {
        cell.append(c)
      }
    }
    if escaped { cell.append("\\") }
    cells.append(cell.trimmingCharacters(in: .whitespaces))
    let trimmed = row.trimmingCharacters(in: .whitespaces)
    if trimmed.hasPrefix("|") { cells.removeFirst() }
    if trimmed.hasSuffix("|") && !trimmed.hasSuffix("\\|") && !cells.isEmpty { cells.removeLast() }
    return cells
  }

  static let htmlBlockTags: Set<String> = [
    "address", "article", "aside", "base", "basefont", "blockquote", "body", "caption", "center", "col",
    "colgroup", "dd", "details", "dialog", "dir", "div", "dl", "dt", "fieldset", "figcaption", "figure",
    "footer", "form", "frame", "frameset", "h1", "h2", "h3", "h4", "h5", "h6", "head", "header", "hr",
    "html", "iframe", "legend", "li", "link", "main", "menu", "menuitem", "nav", "noframes", "ol",
    "optgroup", "option", "p", "param", "search", "section", "summary", "table", "tbody", "td", "tfoot",
    "th", "thead", "title", "tr", "track", "ul",
  ]
  private static let openTag = try! NSRegularExpression(pattern: #"^</?([A-Za-z][A-Za-z0-9-]*)(?=[ \t>]|/>|$)"#)
  private static let completeTag = try! NSRegularExpression(
    pattern: #"^(?:<[A-Za-z][A-Za-z0-9-]*(?:\s+[A-Za-z_:][A-Za-z0-9_.:-]*(?:\s*=\s*(?:[^\s"'=<>`]+|'[^']*'|"[^"]*"))?)*\s*/?>|</[A-Za-z][A-Za-z0-9-]*\s*>)\s*$"#)
  /// The line after a raw HTML block, which the web skips. Nil when the line does not start one.
  static func htmlBlockEnd(_ lines: ArraySlice<String>, _ index: Int, interruptsParagraph: Bool) -> Int? {
    let content = String(lines[index].dropFirst(indent(lines[index])))
    guard content.hasPrefix("<") else { return nil }
    let lower = content.lowercased()
    func through(_ terminator: String) -> Int {
      var end = index
      while end < lines.endIndex {
        if lines[end].lowercased().contains(terminator) { return end + 1 }
        end += 1
      }
      return end
    }
    func untilBlank() -> Int {
      var end = index
      while end < lines.endIndex, !isBlank(lines[end]) { end += 1 }
      return end
    }
    for tag in ["script", "pre", "style", "textarea"] where lower.hasPrefix("<" + tag) {
      let next = lower.dropFirst(tag.count + 1).first
      if next == nil || next == " " || next == ">" || next == "\t" { return through("</\(tag)>") }
    }
    if content.hasPrefix("<!--") { return through("-->") }
    if content.hasPrefix("<?") { return through("?>") }
    if content.hasPrefix("<![CDATA[") { return through("]]>") }
    if content.range(of: "^<![A-Za-z]", options: .regularExpression) != nil { return through(">") }
    let range = NSRange(content.startIndex..., in: content)
    if let match = openTag.firstMatch(in: content, range: range), let name = Range(match.range(at: 1), in: content),
      htmlBlockTags.contains(content[name].lowercased())
    { return untilBlank() }
    if !interruptsParagraph, completeTag.firstMatch(in: content, range: range) != nil { return untilBlank() }
    return nil
  }

  // MARK: Inline

  /// Paragraph lines joined as CommonMark does: a line break is a space unless the line ends
  /// in two spaces or a backslash, which make a hard break, or `softBreaks` is enabled.
  static func joinParagraph(_ lines: [String], softBreaks: Bool = false) -> String {
    var result = ""
    for (index, raw) in lines.enumerated() {
      let line = String(raw.drop { $0 == " " || $0 == "\t" })
      let trimmed = String(line.reversed().drop { $0 == " " || $0 == "\t" }.reversed())
      if index == lines.count - 1 { result += trimmed; break }
      let backslashes = trimmed.reversed().prefix { $0 == "\\" }.count
      if line.hasSuffix("  ") { result += trimmed + "\n" }
      else if backslashes % 2 == 1 { result += trimmed.dropLast() + "\n" }
      else if softBreaks { result += trimmed + "\n" }
      else { result += trimmed + " " }
    }
    return result
  }

  /// A first-party `/api/files/...` Markdown image rendered inline as a thumbnail opening Quick Look.
  struct ManagedImage: Equatable {
    var path: String
    var alt: String
    /// The decoded file ID from `/api/files/<id>`, or nil if invalid.
    var fileId: String? {
      guard let components = URLComponents(string: path),
        components.path.hasPrefix("/api/files/")
      else { return nil }
      let raw = String(components.path.dropFirst("/api/files/".count))
      let decoded = raw.removingPercentEncoding ?? raw
      guard !decoded.isEmpty, !decoded.contains("/") else { return nil }
      return decoded
    }
  }
  enum InlinePiece: Equatable {
    case text(String)
    case managedImage(ManagedImage)
  }

  /// The file ID a link to `/api/files/<id>` opens, or nil when the link names none or its path,
  /// read as written, could leave the files route: a dot segment or an escaped dot or separator,
  /// as the web's `isSignedFilePath` refuses.
  static func managedFileId(_ url: URL) -> String? {
    guard let raw = URLComponents(url: url, resolvingAgainstBaseURL: true)?.percentEncodedPath,
      isManagedFilePath(raw),
      let id = String(raw.dropFirst("/api/files/".count)).removingPercentEncoding,
      !id.isEmpty, !id.contains("/"), !id.contains("\\"), id != ".", id != ".."
    else { return nil }
    return id
  }

  /// Whether `raw` resolves safely to a first-party `/api/files/...` path (matching web `isSignedFilePath`).
  static func isManagedFilePath(_ raw: String) -> Bool {
    guard raw.hasPrefix("/api/files/") else { return false }
    guard let components = URLComponents(string: raw),
      components.scheme == nil, components.host == nil,
      components.path.hasPrefix("/api/files/")
    else { return false }
    let rest = String(components.path.dropFirst("/api/files/".count))
    guard !rest.isEmpty else { return false }
    let lower = rest.lowercased()
    if lower.contains("%2e") || lower.contains("%2f") || lower.contains("%5c") { return false }
    return !rest.split(separator: "/").contains { $0 == "." || $0 == ".." }
  }

  /// Splits paragraph text into inline text runs and first-party `/api/files/...` images while
  /// leaving code spans and external image URLs untouched.
  static func paragraphPieces(_ text: String) -> [InlinePiece] {
    guard text.contains("![") && text.contains("/api/files/") else { return [.text(text)] }
    var pieces: [InlinePiece] = []
    var buffer = ""
    var plain = ""
    var index = text.startIndex
    func appendText(_ chunk: String) {
      guard !chunk.isEmpty else { return }
      if case .text(let existing) = pieces.last {
        pieces[pieces.count - 1] = .text(existing + chunk)
      } else {
        pieces.append(.text(chunk))
      }
    }
    func flushPlain() {
      guard !plain.isEmpty else { return }
      let ns = plain as NSString
      let matches = image.matches(in: plain, range: NSRange(location: 0, length: ns.length))
      var last = 0
      for match in matches {
        let url = ns.substring(with: match.range(at: 2))
        guard isManagedFilePath(url) else { continue }
        let before = ns.substring(with: NSRange(location: last, length: match.range.location - last))
        buffer += before
        if !buffer.isEmpty { appendText(buffer); buffer = "" }
        let alt = ns.substring(with: match.range(at: 1))
        pieces.append(.managedImage(ManagedImage(path: url, alt: alt)))
        last = match.range.location + match.range.length
      }
      if last < ns.length {
        buffer += ns.substring(with: NSRange(location: last, length: ns.length - last))
      }
      plain = ""
    }
    while index < text.endIndex {
      let c = text[index]
      if c == "\\", text.index(after: index) < text.endIndex {
        plain += text[index...text.index(after: index)]
        index = text.index(index, offsetBy: 2)
        continue
      }
      if c == "`" {
        let run = text[index...].prefix { $0 == "`" }
        let after = text.index(index, offsetBy: run.count)
        if let close = closingBackticks(text, from: after, count: run.count) {
          flushPlain()
          buffer += text[index..<close]
          index = close
          continue
        }
        plain += run
        index = after
        continue
      }
      plain.append(c)
      index = text.index(after: index)
    }
    flushPlain()
    if !buffer.isEmpty { appendText(buffer) }
    return pieces.isEmpty ? [.text(text)] : pieces
  }

  /// Whether a paragraph consists solely of one or more first-party `/api/files/...` images.
  static func isOnlyManagedImages(_ text: String) -> Bool {
    let pieces = paragraphPieces(text)
    var sawImage = false
    for piece in pieces {
      switch piece {
      case .managedImage: sawImage = true
      case .text(let value):
        if !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return false }
      }
    }
    return sawImage
  }

  private static let image = try! NSRegularExpression(
    pattern: #"(?<!\\)!\[((?:[^\[\]\\]|\\.)*)\]\(\s*<?([^\s<>()]*)>?(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)"#)
  private static let inlineHTML = try! NSRegularExpression(
    pattern: #"(?<!\\)(?:<!--[\s\S]*?-->|</?[A-Za-z][A-Za-z0-9-]*(?:\s+[^<>]*?)?\s*/?>)"#)
  private static let inlineTag = try! NSRegularExpression(
    pattern: #"(?<!\\)</?[A-Za-z][A-Za-z0-9-]*(?:\s+[^<>]*?)?\s*/?>"#)
  /// Inline source for SwiftUI's parser: images become the web's "Open image" links, inline
  /// HTML tags are dropped like `skipHtml`, and inline math becomes Unicode between `mathMarks`.
  /// Code spans are left as written.
  static func inlineSource(_ text: String) -> String {
    guard text.contains("<") || text.contains("![") || text.contains("$") else { return text }
    var result = ""
    var plain = ""
    var index = text.startIndex
    func flushPlain() { result += rewrite(plain); plain = "" }
    while index < text.endIndex {
      let c = text[index]
      if c == "\\", text.index(after: index) < text.endIndex {
        plain += text[index...text.index(after: index)]
        index = text.index(index, offsetBy: 2)
        continue
      }
      if c == "`" {
        let run = text[index...].prefix { $0 == "`" }
        let after = text.index(index, offsetBy: run.count)
        if let close = closingBackticks(text, from: after, count: run.count) {
          flushPlain()
          result += text[index..<close]
          index = close
          continue
        }
        plain += run
        index = after
        continue
      }
      plain.append(c)
      index = text.index(after: index)
    }
    flushPlain()
    return result
  }
  private static func closingBackticks(_ text: String, from start: String.Index, count: Int) -> String.Index? {
    var index = start
    while index < text.endIndex {
      if text[index] == "`" {
        let run = text[index...].prefix { $0 == "`" }
        let end = text.index(index, offsetBy: run.count)
        if run.count == count { return end }
        index = end
      } else { index = text.index(after: index) }
    }
    return nil
  }
  private static func rewrite(_ text: String) -> String {
    let text = text.contains("$") ? inlineMath(text) : text
    guard text.contains("<") || text.contains("![") else { return text }
    let images = NSMutableString(string: text)
    for match in image.matches(in: text, range: NSRange(location: 0, length: images.length)).reversed() {
      let alt = images.substring(with: match.range(at: 1)), url = images.substring(with: match.range(at: 2))
      let replacement = url.isEmpty ? (alt.isEmpty ? "Image unavailable" : alt)
        : "[\(alt.isEmpty ? "Open image" : "Open image: \(alt)")](\(url))"
      images.replaceCharacters(in: match.range, with: replacement)
    }
    let value = images as String
    // No comment opened after the last `-->` can close, so that tail is searched for tags alone;
    // otherwise each unclosed `<!--` there would rescan the rest of the text.
    let ns = value as NSString
    let lastClose = ns.range(of: "-->", options: .backwards)
    let split = lastClose.location == NSNotFound ? 0 : lastClose.location + lastClose.length
    let head = ns.substring(to: split), tail = ns.substring(from: split)
    return inlineHTML.stringByReplacingMatches(in: head, range: NSRange(location: 0, length: split), withTemplate: "")
      + inlineTag.stringByReplacingMatches(in: tail, range: NSRange(location: 0, length: ns.length - split), withTemplate: "")
  }

  /// Private-use characters around inline math in the source handed to SwiftUI's parser. They pass
  /// through it as text, and `attributed` swaps them for the formula's style.
  static let mathMarks: (open: Character, close: Character) = ("\u{E000}", "\u{E001}")
  /// Inline `$…$` and `$$…$$` as Unicode between `mathMarks`, by the web's rules: a single `$` needs
  /// TeX against it on both sides and no digit after its closer, so "$5 to $10" stays text. The
  /// formula's punctuation is escaped, so SwiftUI's parser reads none of it as Markdown.
  static func inlineMath(_ text: String) -> String {
    let chars = Array(text)
    var result = ""
    var index = 0
    // Where a scan for a closer already failed. Whether a `$` closes does not depend on its opener,
    // so every opener a failed scan passed fails too, and none scans the rest of the line again.
    var noDisplayCloserFrom = Int.max
    var inlineFailedUntil = -1
    func formula(_ tex: String) -> String {
      let unicode = TeX.unicode(tex).replacingOccurrences(of: "\n", with: "  ")
      var escaped = ""
      for c in unicode {
        if c.isASCII, c.isPunctuation || c.isSymbol { escaped.append("\\") }
        escaped.append(c)
      }
      return String(mathMarks.open) + escaped + String(mathMarks.close)
    }
    while index < chars.count {
      let c = chars[index]
      if c == "\\", index + 1 < chars.count {
        result.append(c); result.append(chars[index + 1]); index += 2; continue
      }
      guard c == "$" else { result.append(c); index += 1; continue }
      if index + 1 < chars.count, chars[index + 1] == "$" {
        var end = index + 2
        if end >= noDisplayCloserFrom { end = chars.count }
        while end + 1 < chars.count, !(chars[end] == "$" && chars[end + 1] == "$") { end += 1 }
        if end + 1 >= chars.count { noDisplayCloserFrom = min(noDisplayCloserFrom, index + 2) }
        let inner = end + 1 < chars.count ? String(chars[(index + 2)..<end]) : ""
        if !inner.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
          result += formula(inner.trimmingCharacters(in: .whitespacesAndNewlines))
          index = end + 2
          continue
        }
        // Not display math: the first `$` is text and the second may still open inline math, as on the web.
        result.append(c); index += 1; continue
      }
      var closer: Int?
      if index >= inlineFailedUntil, index + 1 < chars.count, !chars[index + 1].isWhitespace {
        var scan = index + 1
        while scan < chars.count, chars[scan] != "\n" {
          if chars[scan] == "\\" { scan += 2; continue }
          if chars[scan] == "$" {
            let next = scan + 1 < chars.count ? chars[scan + 1] : nil
            if !chars[scan - 1].isWhitespace, !(next?.isASCII == true && next?.isNumber == true), next != "$" {
              closer = scan; break
            }
          }
          scan += 1
        }
        if closer == nil { inlineFailedUntil = scan }
      }
      guard let closer else { result.append(c); index += 1; continue }
      result += formula(String(chars[(index + 1)..<closer]))
      index = closer + 1
    }
    return result
  }
  /// Gives inline math, between `mathMarks`, the italic of TeX's variables and drops the marks.
  private static func styleMath(_ value: inout AttributedString) {
    while let open = value.characters.firstIndex(of: mathMarks.open) {
      let start = value.characters.index(after: open)
      guard let close = value.characters[start...].firstIndex(of: mathMarks.close) else {
        value.removeSubrange(open..<start)
        continue
      }
      if start < close { value[start..<close].inlinePresentationIntent = .emphasized }
      value.removeSubrange(close..<value.characters.index(after: close))
      value.removeSubrange(open..<start)
    }
  }

  /// Whether `text` contains any CommonMark/GFM inline trigger byte that could change its
  /// attributed rendering relative to plain text.
  private static func hasInlineMarkdownSyntax(_ text: String) -> Bool {
    for byte in text.utf8 {
      switch byte {
      case 0x2A, 0x5F, 0x60, 0x5B, 0x5D, 0x7E, 0x5C, 0x3C, 0x26, 0x21, 0x24: // * _ ` [ ] ~ \ < & ! $
        return true
      default:
        continue
      }
    }
    return false
  }
  private static func hasBareLinkCandidate(_ text: String) -> Bool {
    text.contains("://") || text.contains("www.") || text.contains("@")
  }

  /// Inline Markdown as attributed text, with bare URLs and email addresses linked like GFM.
  static func attributed(_ text: String) -> AttributedString {
    if !hasInlineMarkdownSyntax(text) && !hasBareLinkCandidate(text) {
      return AttributedString(text)
    }
    let source = inlineSource(text)
    var value = (try? AttributedString(markdown: source, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)))
      ?? AttributedString(source)
    if source.contains(mathMarks.open) { styleMath(&value) }
    autolink(&value)
    return value
  }
  // A link cannot start after `+` either, as on the web: an address's own characters never begin
  // one mid-run, so no run of them is rescanned from each of its positions.
  private static let bareLink = try! NSRegularExpression(
    pattern: #"(?<![\w/@.:+-])(?:(?:https?://|www\.)[^\s<]+|[A-Za-z0-9._+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)"#)
  /// The GFM literal autolinks in plain text, ending before trailing punctuation and unmatched parentheses.
  static func bareLinks(_ text: String) -> [(range: NSRange, url: URL)] {
    guard hasBareLinkCandidate(text) else { return [] }
    return bareLink.matches(in: text, range: NSRange(location: 0, length: (text as NSString).length)).compactMap { match in
      var candidate = (text as NSString).substring(with: match.range)
      // Counted once and kept current, so a long tail of `)` trims in linear time.
      let open = candidate.filter { $0 == "(" }.count
      var close = candidate.filter { $0 == ")" }.count
      while let last = candidate.last {
        if "?!.,:*_~'\"".contains(last) {
          candidate.removeLast()
        } else if last == ")", close > open {
          candidate.removeLast()
          close -= 1
        } else { break }
      }
      let address: String
      if candidate.contains("@") && !candidate.contains("://") && !candidate.hasPrefix("www.") { address = "mailto:" + candidate }
      else { address = candidate.hasPrefix("www.") ? "http://" + candidate : candidate }
      guard candidate.count > 4, let url = URL(string: address) else { return nil }
      return (NSRange(location: match.range.location, length: (candidate as NSString).length), url)
    }
  }
  private static func autolink(_ value: inout AttributedString) {
    let text = String(value.characters)
    guard hasBareLinkCandidate(text) else { return }
    for link in bareLinks(text) {
      guard let range = Range(link.range, in: value) else { continue }
      let taken = value[range].runs.contains { run in
        run.link != nil || run.inlinePresentationIntent?.contains(.code) == true
      }
      if !taken { value[range].link = link.url }
    }
  }

  // MARK: Lines

  static func expandTabs(_ line: String) -> String {
    guard line.contains("\t") else { return line }
    var result = ""
    var column = 0
    var leading = true
    for c in line {
      if leading && c == "\t" {
        let width = 4 - column % 4
        result += String(repeating: " ", count: width)
        column += width
      } else {
        if c != " " { leading = false }
        result.append(c)
        column += 1
      }
    }
    return result
  }
  static func indent(_ line: String) -> Int { line.prefix { $0 == " " }.count }
  static func isBlank(_ line: String) -> Bool { line.allSatisfy { $0 == " " || $0 == "\t" } }
}

/// A table copied out of a reply: as GFM Markdown, which keeps its inline formatting and alignment,
/// or as CSV of the text a reader sees, which spreadsheets open.
extension MarkdownTable {
  var markdown: String {
    func row(_ cells: [String]) -> String {
      "| " + cells.map { $0.replacingOccurrences(of: "|", with: "\\|").replacingOccurrences(of: "\n", with: " ") }
        .joined(separator: " | ") + " |"
    }
    let delimiter = alignments.map { alignment -> String in
      switch alignment {
      case .leading: "---"
      case .center: ":---:"
      case .trailing: "---:"
      }
    }
    return ([row(header), "| " + delimiter.joined(separator: " | ") + " |"] + rows.map(row)).joined(separator: "\n")
  }
  /// RFC 4180: a field with a comma, quote or line break is quoted, and its quotes doubled.
  var csv: String {
    func field(_ cell: String) -> String {
      let text = String(Markdown.attributed(cell).characters)
      guard text.contains(where: { $0 == "," || $0 == "\"" || $0.isNewline }) else { return text }
      return "\"" + text.replacingOccurrences(of: "\"", with: "\"\"") + "\""
    }
    return ([header] + rows).map { $0.map(field).joined(separator: ",") }.joined(separator: "\r\n")
  }
}
