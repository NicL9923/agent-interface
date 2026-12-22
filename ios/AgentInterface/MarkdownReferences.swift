import Foundation

/// Reference links and footnotes are defined once and used anywhere in a reply, but each paragraph is
/// converted on its own, so the uses are rewritten before parsing, as the web resolves them across the
/// whole reply. Matches the web's rules for what `src/components/markdown-parser.ts` renders.
enum MarkdownReferences {
  private static let linkDefinition = try! NSRegularExpression(
    pattern: #"^ {0,3}\[((?:\\.|[^\\\[\]^])(?:\\.|[^\\\[\]])*)\]:[ \t]*(<[^<>]*>|[^ \t]+)(?:[ \t]+(?:"[^"]*"|'[^']*'|\([^()]*\)))?[ \t]*$"#)
  private static let footnoteDefinition = try! NSRegularExpression(pattern: #"^ {0,3}\[\^([^\]\s\\]+)\]:[ \t]?(.*)$"#)
  /// `[^note]`, `[text][label]`, `[text][]` or `[label]`, not an inline link's own `[text](…)`.
  private static let use = try! NSRegularExpression(
    pattern: #"(?<!\\)(!?)\[((?:\\.|\[(?:\\.|[^\\\[\]])*\]|[^\\\[\]])+)\](?:\[((?:\\.|[^\\\[\]])*)\])?(?![\(\[])"#)

  private static func label(_ value: String) -> String {
    value.split(whereSeparator: \.isWhitespace).joined(separator: " ").lowercased()
  }
  private static func groups(_ pattern: NSRegularExpression, _ line: String) -> [String]? {
    let text = line as NSString
    guard let match = pattern.firstMatch(in: line, range: NSRange(location: 0, length: text.length)) else { return nil }
    return (1..<match.numberOfRanges).map {
      match.range(at: $0).location == NSNotFound ? "" : text.substring(with: match.range(at: $0))
    }
  }
  private static func fence(_ line: String) -> String? {
    let trimmed = line.drop(while: { $0 == " " })
    guard line.count - trimmed.count < 4, let mark = trimmed.first, mark == "`" || mark == "~" else { return nil }
    let run = trimmed.prefix(while: { $0 == mark })
    return run.count >= 3 ? String(run) : nil
  }

  /// A heading or rule, which ends a paragraph, so a definition may follow it at once.
  private static let endsParagraph = try! NSRegularExpression(
    pattern: #"^ {0,3}(?:#{1,6}(?:[ \t].*)?|=+|(?:-[ \t]*)+|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$"#)
  private static let rule = try! NSRegularExpression(pattern: #"^ *(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$"#)
  private static let listItem = try! NSRegularExpression(pattern: #"^( *(?:[-*+]|\d{1,9}[.)]))([ \t]+|$)"#)
  /// The column a list item's own text starts at. Nil for anything else, such as a rule drawn as `- - -`.
  private static func itemText(_ line: String) -> Int? {
    guard !matches(rule, line), let found = groups(listItem, line) else { return nil }
    return found[0].count + ((1...4).contains(found[1].count) ? found[1].count : 1)
  }
  private static func matches(_ pattern: NSRegularExpression, _ line: String) -> Bool { groups(pattern, line) != nil }

  static func resolve(_ source: String) -> String {
    // Almost every reply defines nothing, and is left as it is.
    guard source.contains("]:") else { return source }
    var links: [String: String] = [:]
    var notes: [String: [String]] = [:]
    // Text outside code, in runs, and code kept as written.
    var runs: [(code: Bool, lines: [String])] = []
    func keep(_ line: String, code: Bool) {
      if runs.last?.code == code { runs[runs.count - 1].lines.append(line) }
      else { runs.append((code, [line])) }
    }
    var open: String?
    var note: String?
    var canDefine = true
    // Where the text of each list item still open starts, outermost first.
    var items: [Int] = []
    var inCode = false
    func leaveItems(before indent: Int) { while let last = items.last, last > indent { items.removeLast() } }
    var blankInNote = false
    for line in source.components(separatedBy: "\n") {
      if let marker = open {
        keep(line, code: true)
        if fence(line)?.hasPrefix(marker) == true && line.trimmingCharacters(in: .whitespaces).allSatisfy({ $0 == marker.first }) { open = nil; canDefine = true }
        continue
      }
      let blank = line.allSatisfy(\.isWhitespace)
      if let current = note {
        if blank { blankInNote = true; continue }
        if line.hasPrefix("    ") || !blankInNote && fence(line) == nil && groups(footnoteDefinition, line) == nil && groups(linkDefinition, line) == nil {
          if blankInNote { notes[current]?.append("") }
          notes[current]?.append(line.trimmingCharacters(in: .whitespaces))
          blankInNote = false
          continue
        }
        note = nil; blankInNote = false; canDefine = true
        keep("", code: false)
      }
      let indent = line.prefix(while: { $0 == " " }).count
      if let marker = fence(line) { leaveItems(before: indent); open = marker; keep(line, code: true); continue }
      if let found = groups(footnoteDefinition, line) {
        leaveItems(before: indent)
        let name = label(found[0])
        // The first definition of a label wins.
        if notes[name] == nil { notes[name] = [found[1]]; note = name } else { note = "" }
        continue
      }
      if canDefine, let found = groups(linkDefinition, line) {
        leaveItems(before: indent)
        let name = label(found[0])
        var destination = found[1]
        if destination.hasPrefix("<") { destination = String(destination.dropFirst().dropLast()) }
        if links[name] == nil { links[name] = destination }
        keep("", code: false)
        continue
      }
      if blank { canDefine = true; keep(line, code: false); continue }
      let ends = matches(endsParagraph, line)
      let text = indent < (items.last ?? 0) + 4 ? itemText(line) : nil
      // A paragraph's next line stays in its item however little it is indented.
      if canDefine || ends || text != nil { leaveItems(before: indent) }
      // Four spaces past the text around it are code after anything but a paragraph.
      inCode = (canDefine || inCode) && indent >= (items.last ?? 0) + 4
      if let text, !inCode { items.append(text) }
      // A definition cannot interrupt a paragraph.
      canDefine = inCode || ends
      keep(line, code: inCode)
    }
    guard !links.isEmpty || !notes.isEmpty else { return source }

    var order: [String] = []
    func rewrite(_ text: String) -> String {
      outsideCodeSpans(text) { plain in
        let value = plain as NSString
        var result = "", end = 0
        for match in use.matches(in: plain, range: NSRange(location: 0, length: value.length)) {
          func part(_ index: Int) -> String? {
            match.range(at: index).location == NSNotFound ? nil : value.substring(with: match.range(at: index))
          }
          let bang = part(1) ?? "", words = part(2) ?? "", named = part(3)
          let replacement: String
          if words.hasPrefix("^"), named == nil, notes[label(String(words.dropFirst()))] != nil {
            let name = label(String(words.dropFirst()))
            if !order.contains(name) { order.append(name) }
            replacement = bang + superscript(order.firstIndex(of: name)! + 1)
          } else if let destination = links[label(named?.isEmpty == false ? named! : words)] {
            replacement = "\(bang)[\(words)](<\(destination)>)"
          } else {
            continue
          }
          result += value.substring(with: NSRange(location: end, length: match.range.location - end)) + replacement
          end = NSMaxRange(match.range)
        }
        return result + value.substring(from: end)
      }
    }
    var resolved = runs.map { run in
      run.code ? run.lines.joined(separator: "\n") : rewrite(run.lines.joined(separator: "\n"))
    }.joined(separator: "\n")
    // Notes in the order they were first used; one nothing uses is left out, as on the web.
    var written = 0, listed: [String] = []
    while written < order.count {
      let lines = notes[order[written]] ?? []
      written += 1
      let marker = "\(written). "
      let indent = String(repeating: " ", count: marker.count)
      listed.append(marker + rewrite(lines.joined(separator: "\n")).components(separatedBy: "\n").joined(separator: "\n" + indent))
    }
    if !listed.isEmpty {
      while resolved.hasSuffix("\n") { resolved.removeLast() }
      resolved += "\n\n---\n\n" + listed.joined(separator: "\n")
    }
    return resolved
  }

  private static func superscript(_ number: Int) -> String {
    String(String(number).compactMap { $0.wholeNumberValue.map { Array("⁰¹²³⁴⁵⁶⁷⁸⁹")[$0] } })
  }

  /// Applies `change` to the text between backtick code spans, which keep theirs as written.
  private static func outsideCodeSpans(_ text: String, _ change: (String) -> String) -> String {
    let characters = Array(text)
    var result = "", plain = "", index = 0
    func run(from start: Int) -> Int {
      var end = start
      while end < characters.count && characters[end] == "`" { end += 1 }
      return end - start
    }
    while index < characters.count {
      guard characters[index] == "`" else { plain.append(characters[index]); index += 1; continue }
      let length = run(from: index)
      var search = index + length
      var close: Int?
      while search < characters.count {
        if characters[search] != "`" { search += 1; continue }
        let found = run(from: search)
        if found == length { close = search + found; break }
        search += found
      }
      guard let close else { plain += String(repeating: "`", count: length); index += length; continue }
      result += change(plain) + String(characters[index..<close])
      plain = ""
      index = close
    }
    return result + change(plain)
  }
}
