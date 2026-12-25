import Foundation

/// Port of `replyTitle` in `src/shared/plain-text.ts`: skips fenced/indented code blocks,
/// formats table header rows with `" · "`, and strips inline Markdown (links, images, code spans,
/// emphasis, HTML tags, escapes) while keeping identifiers like `a_b` and `__init__` intact.
enum PlainTextTitle {
  private static let readChars = 1000
  private static let htmlTag = try! NSRegularExpression(pattern: #"^</?[A-Za-z][A-Za-z0-9-]*(?:\s[^<>]*)?/?>"#)
  private static let thematicBreak = try! NSRegularExpression(pattern: #"^[ \t]{0,3}(?:(\*[ \t]*){3,}|(-[ \t]*){3,}|(_[ \t]*){3,})$"#)
  private static let linkDef = try! NSRegularExpression(pattern: #"^[ \t]{0,3}\[[^\]\n]+\]:[ \t]*\S+"#)
  private static let tableSep = try! NSRegularExpression(pattern: #"^\|?(?:[ \t]*:?-{1,}:?[ \t]*\|)+[ \t]*:?-{1,}:?[ \t]*\|?$|^[ \t]*\|[ \t]*:?-{1,}:?[ \t]*\|[ \t]*$"#)
  private static let blankLine = try! NSRegularExpression(pattern: #"^[ \t]*$"#)
  private static let fenceOpen = try! NSRegularExpression(pattern: #"^([ \t]{0,3})(`{3,}|~{3,})(.*)$"#)
  private static let fenceClose = try! NSRegularExpression(pattern: #"^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$"#)
  private static let atxHeading = try! NSRegularExpression(pattern: #"^[ \t]{0,3}#{1,6}(?:[ \t]+(.*?))?[ \t]*$"#)
  private static let blankParagraphBreak = try! NSRegularExpression(pattern: #"\n[ \t]*\n"#)
  private static let asciiPunct: Set<Character> = Set("!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~")

  private enum Block {
    case prose([String])
    case code([String])
    case table([[String]])
  }

  private static func matches(_ regex: NSRegularExpression, _ text: String) -> Bool {
    regex.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) != nil
  }

  private static func sliceMarkdown(_ markdown: String) -> String {
    let normalized = String(markdown.prefix(readChars * 2))
      .replacingOccurrences(of: "\r\n", with: "\n")
      .replacingOccurrences(of: "\r", with: "\n")
    if normalized.count <= readChars { return normalized }
    let head = String(normalized.prefix(readChars))
    let matches = blankParagraphBreak.matches(in: head, range: NSRange(head.startIndex..., in: head))
    if let last = matches.last, let range = Range(last.range, in: head), range.lowerBound > head.startIndex {
      return String(head[..<range.lowerBound])
    }
    return head
  }

  private static func stripContainers(_ raw: String) -> (text: String, listStart: Bool, prefixLen: Int) {
    let chars = Array(raw)
    var i = 0
    var listStart = false
    while i < chars.count {
      var spaces = 0
      while i + spaces < chars.count && chars[i + spaces] == " " && spaces < 4 { spaces += 1 }
      if spaces == 4 { break }
      let pos = i + spaces
      if pos >= chars.count { break }
      let ch = chars[pos]
      if ch == ">" {
        i = pos + 1
        if i < chars.count && chars[i] == " " { i += 1 }
        continue
      }
      if (ch == "-" || ch == "*" || ch == "+"), pos + 1 < chars.count, chars[pos + 1] == " " || chars[pos + 1] == "\t" {
        if matches(thematicBreak, String(chars[i...])) { break }
        listStart = true
        i = pos + 2
        continue
      }
      if ch >= "0" && ch <= "9" {
        var digits = pos
        while digits < chars.count && digits - pos < 9 && chars[digits] >= "0" && chars[digits] <= "9" { digits += 1 }
        if digits > pos, digits + 1 < chars.count,
          chars[digits] == "." || chars[digits] == ")",
          chars[digits + 1] == " " || chars[digits + 1] == "\t"
        {
          listStart = true
          i = digits + 2
          continue
        }
      }
      break
    }
    return (String(chars[i...]), listStart, i)
  }

  private static func splitTableRow(_ line: String) -> [String] {
    var trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.hasPrefix("|") { trimmed.removeFirst() }
    if trimmed.hasSuffix("|") && !trimmed.hasSuffix("\\|") { trimmed.removeLast() }
    let chars = Array(trimmed)
    var cells: [String] = []
    var current = ""
    var inCode = 0
    var i = 0
    while i < chars.count {
      let ch = chars[i]
      if ch == "\\" && i + 1 < chars.count && chars[i + 1] == "|" {
        current.append("|")
        i += 2
        continue
      }
      if ch == "`" {
        var run = 1
        while i + run < chars.count && chars[i + run] == "`" { run += 1 }
        if inCode == 0 { inCode = run } else if inCode == run { inCode = 0 }
        current.append(contentsOf: chars[i..<(i + run)])
        i += run
        continue
      }
      if ch == "|" && inCode == 0 {
        cells.append(current.trimmingCharacters(in: .whitespacesAndNewlines))
        current = ""
      } else {
        current.append(ch)
      }
      i += 1
    }
    cells.append(current.trimmingCharacters(in: .whitespacesAndNewlines))
    return cells
  }

  private static func parseBlocks(_ source: String) -> [Block] {
    let lines = source.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
    var blocks: [Block] = []
    var fenceChar: Character?
    var fenceLen = 0
    var fenceIndent = 0
    var fenceLines: [String]?
    var inHtmlComment = false
    var inParagraph = false
    var afterDefinition = false
    var openProse: [String]?
    var openIndentCode: [String]?

    func flushProse() {
      if let lines = openProse { blocks.append(.prose(lines)); openProse = nil }
      inParagraph = false
    }
    func flushIndentCode() {
      if let lines = openIndentCode { blocks.append(.code(lines)); openIndentCode = nil }
    }

    var i = 0
    while i < lines.count {
      let raw = lines[i]
      defer { i += 1 }

      if inHtmlComment {
        if let end = raw.range(of: "-->") {
          inHtmlComment = false
          let rest = String(raw[end.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
          if !rest.isEmpty { flushProse(); blocks.append(.prose([rest])) }
        }
        continue
      }

      if var currentFence = fenceLines {
        var body = raw
        let quoteStripped = body.replacingOccurrences(of: #"^(?:[ \t]{0,3}> ?)+"#, with: "", options: .regularExpression)
        if quoteStripped != body {
          body = quoteStripped
        } else if fenceIndent > 0 {
          var strip = 0
          var idx = body.startIndex
          while strip < fenceIndent && idx < body.endIndex && body[idx] == " " {
            idx = body.index(after: idx); strip += 1
          }
          body = String(body[idx...])
        }
        if let closeMatch = fenceClose.firstMatch(in: body, range: NSRange(body.startIndex..., in: body)),
          let markerRange = Range(closeMatch.range(at: 1), in: body),
          let ch = body[markerRange].first, ch == fenceChar, body[markerRange].count >= fenceLen
        {
          blocks.append(.code(currentFence))
          fenceLines = nil; fenceChar = nil; fenceLen = 0; fenceIndent = 0
          continue
        }
        currentFence.append(body)
        fenceLines = currentFence
        continue
      }

      if matches(blankLine, raw) {
        flushProse(); flushIndentCode(); afterDefinition = false
        continue
      }

      if !inParagraph && !afterDefinition && (raw.hasPrefix("    ") || raw.hasPrefix("\t")) {
        flushProse()
        let codeLine = raw.hasPrefix("\t") ? String(raw.dropFirst()) : String(raw.dropFirst(4))
        openIndentCode = (openIndentCode ?? []) + [codeLine]
        continue
      }
      flushIndentCode()

      let container = stripContainers(raw)
      let text = container.text
      if container.listStart { flushProse(); afterDefinition = false }
      if matches(blankLine, text) { flushProse(); continue }

      if let commentRange = text.range(of: #"^[ \t]{0,3}<!--"#, options: .regularExpression) {
        flushProse()
        if let close = text[commentRange.upperBound...].range(of: "-->") {
          let rest = String(text[close.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
          if !rest.isEmpty { blocks.append(.prose([rest])) }
        } else {
          inHtmlComment = true
        }
        continue
      }

      if let fm = fenceOpen.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)),
        let indentRange = Range(fm.range(at: 1), in: text),
        let markerRange = Range(fm.range(at: 2), in: text),
        let restRange = Range(fm.range(at: 3), in: text),
        let ch = text[markerRange].first,
        ch == "~" || !text[restRange].contains("`")
      {
        flushProse()
        fenceChar = ch
        fenceLen = text[markerRange].count
        fenceIndent = container.prefixLen + text[indentRange].count
        fenceLines = []
        afterDefinition = false
        continue
      }

      if matches(thematicBreak, text) { flushProse(); afterDefinition = false; continue }
      if !inParagraph && matches(linkDef, text) { afterDefinition = true; continue }

      if let hm = atxHeading.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) {
        flushProse(); afterDefinition = false
        let rawBody = Range(hm.range(at: 1), in: text).map { String(text[$0]) } ?? ""
        let body = rawBody.replacingOccurrences(of: #"[ \t]+#+[ \t]*$"#, with: "", options: .regularExpression)
        if !body.isEmpty { blocks.append(.prose([body])) }
        continue
      }

      if text.contains("|") && i + 1 < lines.count {
        let nextStripped = stripContainers(lines[i + 1]).text.trimmingCharacters(in: .whitespacesAndNewlines)
        if matches(tableSep, nextStripped) {
          flushProse(); afterDefinition = false
          var rows: [[String]] = [splitTableRow(text)]
          i += 1
          while i + 1 < lines.count {
            let candidate = stripContainers(lines[i + 1]).text
            if candidate.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !candidate.contains("|") { break }
            rows.append(splitTableRow(candidate))
            i += 1
          }
          blocks.append(.table(rows))
          continue
        }
      }

      afterDefinition = false
      openProse = (openProse ?? []) + [text.trimmingCharacters(in: .whitespacesAndNewlines)]
      inParagraph = true
    }

    if let fenceLines { blocks.append(.code(fenceLines)) }
    flushProse(); flushIndentCode()
    return blocks
  }

  private static func findMatchingBracket(_ chars: [Character], open: Int, limit: Int) -> Int {
    var depth = 0
    var i = open
    while i < limit {
      let ch = chars[i]
      if ch == "\\" { i += 2; continue }
      if ch == "`" {
        var run = 1
        while i + run < limit && chars[i + run] == "`" { run += 1 }
        var j = i + run
        var found = false
        while j < limit {
          if chars[j] == "`" {
            var closeRun = 1
            while j + closeRun < limit && chars[j + closeRun] == "`" { closeRun += 1 }
            if closeRun == run { i = j + closeRun; found = true; break }
            j += closeRun
          } else { j += 1 }
        }
        if !found { i += run }
        continue
      }
      if ch == "[" { depth += 1 }
      else if ch == "]" { depth -= 1; if depth == 0 { return i } }
      i += 1
    }
    return -1
  }

  private static func findLinkCloseParen(_ chars: [Character], open: Int, limit: Int) -> Int {
    var depth = 0
    var quote: Character?
    var i = open
    while i < limit {
      let ch = chars[i]
      if ch == "\\" { i += 2; continue }
      if let q = quote { if ch == q { quote = nil }; i += 1; continue }
      if ch == "\"" || ch == "'" { quote = ch; i += 1; continue }
      if ch == "(" { depth += 1 }
      else if ch == ")" { depth -= 1; if depth == 0 { return i } }
      i += 1
    }
    return -1
  }

  private static func stripInline(_ input: String) -> String {
    let source = Array(input)
    var outChars: [Character] = []
    var protectedChar: [Bool] = []
    func pushLiteral(_ str: String) { for ch in str { outChars.append(ch); protectedChar.append(true) } }
    func pushPlain(_ ch: Character) { outChars.append(ch); protectedChar.append(false) }

    var failedTicks: Set<Int> = []
    var noMoreCloseBracket = false

    func processRange(_ from: Int, _ to: Int) {
      var i = from
      while i < to {
        let ch = source[i]
        if ch == "\\" && i + 1 < to && asciiPunct.contains(source[i + 1]) {
          pushLiteral(String(source[i + 1])); i += 2; continue
        }
        if ch == "`" {
          var run = 1
          while i + run < to && source[i + run] == "`" { run += 1 }
          if !failedTicks.contains(run) {
            var close = -1
            var j = i + run
            while j < to {
              if source[j] == "`" {
                var closeRun = 1
                while j + closeRun < to && source[j + closeRun] == "`" { closeRun += 1 }
                if closeRun == run { close = j; break }
                j += closeRun
              } else { j += 1 }
            }
            if close != -1 {
              var inner = String(source[(i + run)..<close]).replacingOccurrences(of: "\n", with: " ")
              if inner.count >= 2 && inner.hasPrefix(" ") && inner.hasSuffix(" ") && inner.contains(where: { $0 != " " }) {
                inner = String(inner.dropFirst().dropLast())
              }
              pushLiteral(inner)
              i = close + run
              continue
            }
            failedTicks.insert(run)
          }
          pushLiteral(String(source[i..<(i + run)]))
          i += run
          continue
        }
        if ch == "<" {
          let slice = String(source[i..<to])
          if slice.hasPrefix("<!--"), let end = slice.dropFirst(4).range(of: "-->") {
            let advance = slice.distance(from: slice.startIndex, to: end.upperBound)
            i += advance; continue
          }
          if let m = htmlTag.firstMatch(in: slice, range: NSRange(slice.startIndex..., in: slice)),
            let range = Range(m.range, in: slice)
          {
            i += slice.distance(from: slice.startIndex, to: range.upperBound)
            continue
          }
        }
        if (ch == "[" || (ch == "!" && i + 1 < to && source[i + 1] == "[")) && !noMoreCloseBracket {
          let openBracket = ch == "!" ? i + 1 : i
          let closeBracket = findMatchingBracket(source, open: openBracket, limit: to)
          if closeBracket == -1 {
            noMoreCloseBracket = true
          } else if closeBracket + 1 < to && source[closeBracket + 1] == "(" {
            let closeParen = findLinkCloseParen(source, open: closeBracket + 1, limit: to)
            if closeParen != -1 {
              processRange(openBracket + 1, closeBracket)
              i = closeParen + 1
              continue
            }
          }
        }
        pushPlain(ch)
        i += 1
      }
    }

    processRange(0, source.count)

    struct DelimRun { var char: Character; var start: Int; var count: Int; var canOpen: Bool; var canClose: Bool }
    var runs: [DelimRun] = []
    var i = 0
    while i < outChars.count {
      let ch = outChars[i]
      if !protectedChar[i] && (ch == "*" || ch == "_" || ch == "~") {
        let start = i
        while i < outChars.count && !protectedChar[i] && outChars[i] == ch { i += 1 }
        let count = i - start
        let prev: Character? = start > 0 ? outChars[start - 1] : nil
        let next: Character? = i < outChars.count ? outChars[i] : nil
        let prevSpace = prev == nil || prev!.isWhitespace
        let nextSpace = next == nil || next!.isWhitespace
        let prevPunct = prev.map { $0.isPunctuation || $0.isSymbol } ?? false
        let nextPunct = next.map { $0.isPunctuation || $0.isSymbol } ?? false
        let leftFlanking = !nextSpace && (!nextPunct || prevSpace || prevPunct)
        let rightFlanking = !prevSpace && (!prevPunct || nextSpace || nextPunct)
        let canOpen: Bool
        let canClose: Bool
        if ch == "_" {
          let prevWord = prev.map { $0.isLetter || $0.isNumber } ?? false
          let nextWord = next.map { $0.isLetter || $0.isNumber } ?? false
          canOpen = leftFlanking && (!rightFlanking || prevPunct) && !prevWord
          canClose = rightFlanking && (!leftFlanking || nextPunct) && !nextWord
        } else if ch == "~" {
          canOpen = leftFlanking && count <= 2
          canClose = rightFlanking && count <= 2
        } else {
          canOpen = leftFlanking
          canClose = rightFlanking
        }
        if canOpen || canClose { runs.append(DelimRun(char: ch, start: start, count: count, canOpen: canOpen, canClose: canClose)) }
      } else { i += 1 }
    }

    var drop = Array(repeating: false, count: outChars.count)
    var stacks: [Character: [DelimRun]] = ["*": [], "_": [], "~": []]
    for item in runs {
      var run = item
      var stack = stacks[run.char] ?? []
      if run.canClose {
        while run.count > 0 && !stack.isEmpty {
          var opener = stack[stack.count - 1]
          if run.char == "~" && opener.count != run.count { break }
          let used = min(opener.count, run.count, 2)
          for k in 0..<used {
            drop[opener.start + opener.count - 1 - k] = true
            drop[run.start + k] = true
          }
          opener.count -= used
          run.start += used
          run.count -= used
          if opener.count == 0 { stack.removeLast() } else { stack[stack.count - 1] = opener }
        }
      }
      if run.canOpen && run.count > 0 { stack.append(run) }
      stacks[run.char] = stack
    }

    var result = ""
    result.reserveCapacity(outChars.count)
    for idx in outChars.indices where !drop[idx] { result.append(outChars[idx]) }
    return result
  }

  private static func oneLine(_ text: String) -> String {
    text.replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
      .trimmingCharacters(in: .whitespacesAndNewlines)
  }

  private static func tableRowText(_ row: [String]) -> String {
    row.map { stripInline($0).trimmingCharacters(in: .whitespacesAndNewlines) }
      .filter { !$0.isEmpty }
      .joined(separator: " · ")
  }

  /// The same block order and code fallback as markdownPlain on web.
  static func preview(_ markdown: String) -> String {
    var prose: [String] = [], code: [String] = []
    for block in parseBlocks(sliceMarkdown(markdown)) {
      switch block {
      case .prose(let lines): prose.append(stripInline(lines.joined(separator: " ")))
      case .table(let rows): prose.append(rows.map(tableRowText).filter { !$0.isEmpty }.joined(separator: " · "))
      case .code(let lines): code += lines
      }
    }
    let words = oneLine(prose.joined(separator: " "))
    return words.isEmpty ? oneLine(code.joined(separator: " ")) : words
  }

  static func replyTitle(_ markdown: String) -> String {
    let blocks = parseBlocks(sliceMarkdown(markdown))
    var text = ""
    for block in blocks {
      switch block {
      case .code: continue
      case .table(let rows):
        let header = tableRowText(rows.first ?? [])
        if !header.isEmpty { text = header }
      case .prose(let lines):
        if let firstLine = lines.map({ oneLine(stripInline($0)) }).first(where: { !$0.isEmpty }) {
          text = firstLine
        }
      }
      if !text.isEmpty { break }
    }
    let title = oneLine(text)
    guard !title.isEmpty else { return "Saved reply" }
    guard title.count > 80 else { return title }
    let prefix = String(title.prefix(79))
    if let boundary = prefix.lastIndex(of: " "), boundary > prefix.startIndex {
      return String(prefix[..<boundary]) + "…"
    }
    return prefix + "…"
  }
}
