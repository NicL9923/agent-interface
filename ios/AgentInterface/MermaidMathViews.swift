import CoreText
import SwiftUI
import UIKit

// Math and Mermaid diagrams in replies, drawn natively without a web view or a package. The web
// typesets math with KaTeX and draws diagrams with Pele (src/components/MessageMarkdown.tsx); here
// TeX becomes Unicode text, and flowcharts and sequence diagrams are laid out and drawn in a Canvas.
// Other diagram types show their source with a note. Every figure keeps its source a tap away.

// MARK: TeX

/// TeX as Unicode text: Greek letters, operators and arrows as their characters, fractions as a/b,
/// roots as √, scripts as superscript and subscript characters where Unicode has them, and
/// environments such as matrices, cases and aligned equations as one line per row.
enum TeX {
  static func unicode(_ source: String) -> String { unicode(source, depth: 0) }
  private static func unicode(_ source: String, depth: Int) -> String {
    guard depth < Reader.maxDepth else { return source }
    var reader = Reader(Array(source), depth: depth)
    let text = reader.expression(until: nil)
    return text.split(separator: "\n", omittingEmptySubsequences: true)
      .map { line in line.split(separator: " ", omittingEmptySubsequences: true).joined(separator: " ") }
      .filter { !$0.isEmpty }
      .joined(separator: "\n")
  }

  /// Why `source` cannot be read as TeX, or nil. The web shows KaTeX's reason; this names the
  /// mistakes a reply most often makes: a brace or environment left open, or closed twice.
  static func problem(_ source: String) -> String? {
    var depth = 0
    var escaped = false
    for c in source {
      if escaped { escaped = false; continue }
      if c == "\\" { escaped = true; continue }
      if c == "{" { depth += 1 }
      if c == "}" {
        depth -= 1
        if depth < 0 { return "There is a closing brace without an opening one." }
      }
    }
    if depth > 0 { return "A brace is never closed." }
    let begins = source.components(separatedBy: "\\begin{").count - 1
    let ends = source.components(separatedBy: "\\end{").count - 1
    if begins != ends { return "Each \\begin needs a matching \\end." }
    return nil
  }

  static let symbols: [String: String] = [
    // Greek
    "alpha": "α", "beta": "β", "gamma": "γ", "delta": "δ", "epsilon": "ϵ", "varepsilon": "ε", "zeta": "ζ",
    "eta": "η", "theta": "θ", "vartheta": "ϑ", "iota": "ι", "kappa": "κ", "lambda": "λ", "mu": "μ", "nu": "ν",
    "xi": "ξ", "omicron": "ο", "pi": "π", "varpi": "ϖ", "rho": "ρ", "varrho": "ϱ", "sigma": "σ", "varsigma": "ς",
    "tau": "τ", "upsilon": "υ", "phi": "ϕ", "varphi": "φ", "chi": "χ", "psi": "ψ", "omega": "ω",
    "Gamma": "Γ", "Delta": "Δ", "Theta": "Θ", "Lambda": "Λ", "Xi": "Ξ", "Pi": "Π", "Sigma": "Σ",
    "Upsilon": "Υ", "Phi": "Φ", "Psi": "Ψ", "Omega": "Ω",
    // Operators and relations
    "times": "×", "div": "÷", "cdot": "⋅", "pm": "±", "mp": "∓", "ast": "∗", "star": "⋆", "circ": "∘",
    "bullet": "•", "oplus": "⊕", "ominus": "⊖", "otimes": "⊗", "odot": "⊙", "setminus": "∖",
    "leq": "≤", "le": "≤", "geq": "≥", "ge": "≥", "neq": "≠", "ne": "≠", "approx": "≈", "equiv": "≡",
    "sim": "∼", "simeq": "≃", "cong": "≅", "propto": "∝", "ll": "≪", "gg": "≫", "prec": "≺", "succ": "≻",
    "preceq": "⪯", "succeq": "⪰", "doteq": "≐", "models": "⊨", "vdash": "⊢", "dashv": "⊣",
    "in": "∈", "notin": "∉", "ni": "∋", "subset": "⊂", "subseteq": "⊆", "supset": "⊃", "supseteq": "⊇",
    "subsetneq": "⊊", "supsetneq": "⊋", "cup": "∪", "cap": "∩", "bigcup": "⋃", "bigcap": "⋂",
    "sqcup": "⊔", "sqcap": "⊓", "uplus": "⊎", "wedge": "∧", "land": "∧", "vee": "∨", "lor": "∨",
    "neg": "¬", "lnot": "¬", "forall": "∀", "exists": "∃", "nexists": "∄", "emptyset": "∅", "varnothing": "∅",
    "perp": "⊥", "parallel": "∥", "mid": "∣", "nmid": "∤", "angle": "∠", "triangle": "△", "square": "□",
    "sum": "∑", "prod": "∏", "coprod": "∐", "int": "∫", "iint": "∬", "iiint": "∭", "oint": "∮",
    "partial": "∂", "nabla": "∇", "infty": "∞", "hbar": "ℏ", "ell": "ℓ", "Re": "ℜ", "Im": "ℑ", "aleph": "ℵ",
    "wp": "℘", "degree": "°", "prime": "′", "surd": "√", "top": "⊤", "bot": "⊥", "therefore": "∴",
    "because": "∵", "cdots": "⋯", "ldots": "…", "dots": "…", "vdots": "⋮", "ddots": "⋱",
    // Arrows
    "to": "→", "rightarrow": "→", "leftarrow": "←", "gets": "←", "leftrightarrow": "↔", "Rightarrow": "⇒",
    "Leftarrow": "⇐", "Leftrightarrow": "⇔", "implies": "⟹", "impliedby": "⟸", "iff": "⟺", "mapsto": "↦",
    "longrightarrow": "⟶", "longleftarrow": "⟵", "longmapsto": "⟼", "uparrow": "↑", "downarrow": "↓",
    "updownarrow": "↕", "Uparrow": "⇑", "Downarrow": "⇓", "nearrow": "↗", "searrow": "↘", "nwarrow": "↖",
    "swarrow": "↙", "hookrightarrow": "↪", "hookleftarrow": "↩", "rightleftharpoons": "⇌",
    // Delimiters
    "langle": "⟨", "rangle": "⟩", "lfloor": "⌊", "rfloor": "⌋", "lceil": "⌈", "rceil": "⌉",
    "lvert": "|", "rvert": "|", "vert": "|", "lVert": "‖", "rVert": "‖", "Vert": "‖", "backslash": "∖",
    "lbrace": "{", "rbrace": "}",
    // Spacing
    "quad": "\u{2003}", "qquad": "\u{2003}\u{2003}", "enspace": "\u{2002}", "thinspace": "\u{2009}",
  ]
  /// Operator names TeX sets upright.
  static let functions: Set<String> = [
    "sin", "cos", "tan", "cot", "sec", "csc", "arcsin", "arccos", "arctan", "sinh", "cosh", "tanh", "coth",
    "log", "ln", "lg", "exp", "lim", "liminf", "limsup", "max", "min", "sup", "inf", "det", "dim", "ker",
    "deg", "gcd", "lcm", "arg", "hom", "Pr", "mod", "argmax", "argmin", "tr", "rank",
  ]
  /// Commands that change only size or style, which Unicode text cannot show.
  static let ignored: Set<String> = [
    "left", "right", "middle", "big", "Big", "bigg", "Bigg", "bigl", "bigr", "Bigl", "Bigr", "biggl", "biggr",
    "Biggl", "Biggr", "displaystyle", "textstyle", "scriptstyle", "scriptscriptstyle", "limits", "nolimits",
    "nonumber", "notag", "label", "tag", "allowbreak", "relax",
  ]
  static let fractions: [String: String] = [
    "1/2": "½", "1/3": "⅓", "2/3": "⅔", "1/4": "¼", "3/4": "¾", "1/5": "⅕", "2/5": "⅖", "3/5": "⅗",
    "4/5": "⅘", "1/6": "⅙", "5/6": "⅚", "1/8": "⅛", "3/8": "⅜", "5/8": "⅝", "7/8": "⅞",
  ]
  static let superscripts: [Character: Character] = [
    "0": "⁰", "1": "¹", "2": "²", "3": "³", "4": "⁴", "5": "⁵", "6": "⁶", "7": "⁷", "8": "⁸", "9": "⁹",
    "+": "⁺", "-": "⁻", "−": "⁻", "=": "⁼", "(": "⁽", ")": "⁾", "a": "ᵃ", "b": "ᵇ", "c": "ᶜ", "d": "ᵈ",
    "e": "ᵉ", "f": "ᶠ", "g": "ᵍ", "h": "ʰ", "i": "ⁱ", "j": "ʲ", "k": "ᵏ", "l": "ˡ", "m": "ᵐ", "n": "ⁿ",
    "o": "ᵒ", "p": "ᵖ", "r": "ʳ", "s": "ˢ", "t": "ᵗ", "u": "ᵘ", "v": "ᵛ", "w": "ʷ", "x": "ˣ", "y": "ʸ",
    "z": "ᶻ", "A": "ᴬ", "B": "ᴮ", "D": "ᴰ", "E": "ᴱ", "G": "ᴳ", "H": "ᴴ", "I": "ᴵ", "J": "ᴶ", "K": "ᴷ",
    "L": "ᴸ", "M": "ᴹ", "N": "ᴺ", "O": "ᴼ", "P": "ᴾ", "R": "ᴿ", "T": "ᵀ", "U": "ᵁ", "V": "ⱽ", "W": "ᵂ",
    "α": "ᵅ", "β": "ᵝ", "γ": "ᵞ", "δ": "ᵟ", "ε": "ᵋ", "θ": "ᶿ", "ι": "ᶥ", "φ": "ᵠ", "ϕ": "ᵠ", "χ": "ᵡ",
    "′": "′", "∗": "*", "*": "*",
  ]
  static let subscripts: [Character: Character] = [
    "0": "₀", "1": "₁", "2": "₂", "3": "₃", "4": "₄", "5": "₅", "6": "₆", "7": "₇", "8": "₈", "9": "₉",
    "+": "₊", "-": "₋", "−": "₋", "=": "₌", "(": "₍", ")": "₎", "a": "ₐ", "e": "ₑ", "h": "ₕ", "i": "ᵢ",
    "j": "ⱼ", "k": "ₖ", "l": "ₗ", "m": "ₘ", "n": "ₙ", "o": "ₒ", "p": "ₚ", "r": "ᵣ", "s": "ₛ", "t": "ₜ",
    "u": "ᵤ", "v": "ᵥ", "x": "ₓ", "β": "ᵦ", "γ": "ᵧ", "ρ": "ᵨ", "φ": "ᵩ", "ϕ": "ᵩ", "χ": "ᵪ",
  ]
  /// `^` or `_` applied: the script's characters raised or lowered, or `^(…)` where Unicode lacks one.
  static func script(_ text: String, superscript: Bool) -> String {
    let compact = text.filter { $0 != " " }
    guard !compact.isEmpty else { return "" }
    let table = superscript ? superscripts : subscripts
    let mapped = compact.compactMap { table[$0] }
    if mapped.count == compact.count { return String(mapped) }
    let mark = superscript ? "^" : "_"
    return compact.count == 1 ? mark + compact : "\(mark)(\(compact))"
  }
  /// A fraction's part keeps parentheses when it is more than one term.
  static func operand(_ text: String) -> String {
    let trimmed = text.trimmingCharacters(in: .whitespaces)
    let compound = trimmed.contains { " +-−±∓×÷⋅/=<>≤≥,".contains($0) }
    return compound ? "(\(trimmed))" : trimmed
  }
  static func doubleStruck(_ c: Character) -> String {
    let special: [Character: String] = ["C": "ℂ", "H": "ℍ", "N": "ℕ", "P": "ℙ", "Q": "ℚ", "R": "ℝ", "Z": "ℤ"]
    if let value = special[c] { return value }
    return offset(c, upper: 0x1D538, lower: 0x1D552, digit: 0x1D7D8)
  }
  static func script(letter c: Character) -> String {
    let special: [Character: String] = [
      "B": "ℬ", "E": "ℰ", "F": "ℱ", "H": "ℋ", "I": "ℐ", "L": "ℒ", "M": "ℳ", "R": "ℛ", "e": "ℯ", "g": "ℊ", "o": "ℴ",
    ]
    if let value = special[c] { return value }
    return offset(c, upper: 0x1D49C, lower: 0x1D4B6, digit: nil)
  }
  static func bold(_ c: Character) -> String { offset(c, upper: 0x1D400, lower: 0x1D41A, digit: 0x1D7CE) }
  private static func offset(_ c: Character, upper: UInt32, lower: UInt32, digit: UInt32?) -> String {
    guard let ascii = c.asciiValue else { return String(c) }
    let base: UInt32?
    switch ascii {
    case 65...90: base = upper + UInt32(ascii - 65)
    case 97...122: base = lower + UInt32(ascii - 97)
    case 48...57: base = digit.map { $0 + UInt32(ascii - 48) }
    default: base = nil
    }
    return base.flatMap(Unicode.Scalar.init).map { String(Character($0)) } ?? String(c)
  }

  private struct Reader {
    /// A step costs about 4 KB of stack in an arm64 debug build, and a background thread has 512 KB.
    /// Fifty steps, or 25 nested roots, stay near 200 KB.
    static let maxDepth = 50
    /// Extra steps for an environment, which takes about 12 KB with its options and cells. Ten may
    /// nest; a deeper one shows its source.
    static let environmentDepth = 3
    let chars: [Character]
    var index = 0
    var depth: Int
    init(_ chars: [Character], depth: Int = 0) { self.chars = chars; self.depth = depth }

    /// Reads up to `closer`, which it consumes, or to the end.
    mutating func expression(until closer: Character?) -> String {
      guard depth < Self.maxDepth else {
        guard index < chars.count else { return "" }
        defer { index += 1 }
        return String(chars[index])
      }
      depth += 1
      defer { depth -= 1 }
      var out = ""
      while index < chars.count {
        let c = chars[index]
        if let closer, c == closer { index += 1; return out }
        switch c {
        case "{":
          index += 1
          out += expression(until: "}")
        case "}":
          index += 1
        case "^", "_":
          index += 1
          out += TeX.script(argument(), superscript: c == "^")
        case "\\":
          out += command()
        case "~":
          out += " "; index += 1
        case "'":
          out += "′"; index += 1
        case "\n", "\t":
          out += " "; index += 1
        case "-":
          out += "−"; index += 1
        case "*":
          out += "∗"; index += 1
        default:
          out.append(c); index += 1
        }
      }
      return out
    }
    /// A command's or script's argument: a braced group, a command, or one character.
    mutating func argument() -> String {
      while index < chars.count, chars[index] == " " { index += 1 }
      guard index < chars.count else { return "" }
      guard depth < Self.maxDepth else {
        defer { index += 1 }
        return String(chars[index])
      }
      depth += 1
      defer { depth -= 1 }
      switch chars[index] {
      case "{":
        index += 1
        return expression(until: "}")
      case "\\":
        return command()
      default:
        defer { index += 1 }
        return String(chars[index])
      }
    }
    /// A braced argument read as plain text, for `\text` and environment names.
    mutating func rawArgument() -> String {
      while index < chars.count, chars[index] == " " { index += 1 }
      guard index < chars.count, chars[index] == "{" else { return index < chars.count ? argument() : "" }
      index += 1
      var depth = 1
      var text = ""
      while index < chars.count {
        let c = chars[index]
        index += 1
        if c == "\\", index < chars.count { text.append(chars[index]); index += 1; continue }
        if c == "{" { depth += 1 } else if c == "}" { depth -= 1; if depth == 0 { break } }
        text.append(c)
      }
      return text
    }
    mutating func optionalArgument() -> String? {
      while index < chars.count, chars[index] == " " { index += 1 }
      guard index < chars.count, chars[index] == "[" else { return nil }
      index += 1
      return expression(until: "]")
    }
    mutating func command() -> String {
      index += 1  // The backslash.
      guard index < chars.count else { return "" }
      // Past the limit the backslash stays, and the caller shows the rest of the command as text.
      guard depth < Self.maxDepth else { return "\\" }
      depth += 1
      defer { depth -= 1 }
      let first = chars[index]
      guard first.isLetter, first.isASCII else {
        index += 1
        switch first {
        case "\\": return "\n"
        case ",": return "\u{2009}"
        case ":", ">", ";", " ": return " "
        case "!": return ""
        case "|": return "‖"
        default: return String(first)
        }
      }
      var name = ""
      while index < chars.count, chars[index].isLetter, chars[index].isASCII { name.append(chars[index]); index += 1 }
      if let symbol = TeX.symbols[name] { return symbol }
      if TeX.functions.contains(name) { return name == "mod" ? " mod " : name }
      if TeX.ignored.contains(name) {
        if name == "label" || name == "tag" { _ = rawArgument(); return "" }
        // `\left.` and `\right.` stand for no delimiter.
        if index < chars.count, chars[index] == "." { index += 1 }
        return ""
      }
      switch name {
      case "frac", "dfrac", "tfrac", "cfrac":
        let numerator = argument().trimmingCharacters(in: .whitespaces)
        let denominator = argument().trimmingCharacters(in: .whitespaces)
        if let glyph = TeX.fractions["\(numerator)/\(denominator)"] { return glyph }
        return TeX.operand(numerator) + "/" + TeX.operand(denominator)
      case "binom", "dbinom", "tbinom":
        let n = argument(), k = argument()
        return "C(\(n.trimmingCharacters(in: .whitespaces)), \(k.trimmingCharacters(in: .whitespaces)))"
      case "sqrt":
        let degree = optionalArgument()?.trimmingCharacters(in: .whitespaces)
        let radicand = argument().trimmingCharacters(in: .whitespaces)
        let sign = degree == "3" ? "∛" : degree == "4" ? "∜" : degree.map { TeX.script($0, superscript: true) + "√" } ?? "√"
        return sign + TeX.operand(radicand)
      case "text", "textrm", "textit", "textbf", "textsf", "texttt", "textnormal", "mbox", "hbox", "mathrm",
        "operatorname", "emph":
        let text = name == "mathrm" || name == "operatorname" ? argument() : rawArgument()
        return name == "operatorname" || name == "mathrm" ? text.filter { $0 != " " } : text
      case "mathit", "mathsf", "mathtt", "mathfrak", "boldsymbol", "pmb", "bm":
        return argument()
      case "mathbf":
        return argument().map(TeX.bold).joined()
      case "mathbb":
        return argument().map(TeX.doubleStruck).joined()
      case "mathcal", "mathscr":
        return argument().map { TeX.script(letter: $0) }.joined()
      case "hat", "widehat": return accent("\u{0302}")
      case "bar": return accent("\u{0304}")
      case "overline": return accent("\u{0305}", each: true)
      case "underline": return accent("\u{0332}", each: true)
      case "vec", "overrightarrow": return accent("\u{20D7}")
      case "dot": return accent("\u{0307}")
      case "ddot": return accent("\u{0308}")
      case "tilde", "widetilde": return accent("\u{0303}")
      case "check": return accent("\u{030C}")
      case "acute": return accent("\u{0301}")
      case "grave": return accent("\u{0300}")
      case "not":
        let next = argument()
        return next == "=" ? "≠" : next == "∈" ? "∉" : next + "\u{0338}"
      case "pmod": return " (mod \(argument().trimmingCharacters(in: .whitespaces)))"
      case "bmod": return " mod "
      case "color":
        _ = rawArgument(); return ""
      case "textcolor", "colorbox":
        _ = rawArgument(); return argument()
      case "overset", "underset", "stackrel":
        _ = argument(); return argument()
      case "overbrace", "underbrace", "boxed", "cancel", "bcancel", "xcancel", "fbox":
        return argument()
      case "phantom", "hphantom", "vphantom":
        _ = argument(); return ""
      case "hspace", "kern", "mkern", "mspace":
        _ = rawArgument(); return " "
      case "begin":
        return environment(rawArgument())
      case "end":
        _ = rawArgument(); return ""
      default:
        return name
      }
    }
    /// A combining accent on the argument's last character, or on every character for a line over or under it.
    mutating func accent(_ mark: String, each: Bool = false) -> String {
      let text = argument()
      guard let last = text.last else { return "" }
      if each { return text.map { String($0) + mark }.joined() }
      return String(text.dropLast()) + String(last) + mark
    }
    /// An environment's body, one line per row. `&` aligns columns, so it becomes space.
    mutating func environment(_ name: String) -> String {
      depth += Self.environmentDepth
      defer { depth -= Self.environmentDepth }
      if name == "array" || name == "alignat" || name == "alignat*" { _ = rawArgument() }
      var envDepth = 0, braces = 0
      var rows: [[String]] = [[]]
      var cell = ""
      while index < chars.count {
        if chars[index] == "\\", matches("\\end{" + name + "}"), envDepth == 0, braces == 0 {
          index += 6 + name.count
          break
        }
        if matches("\\begin{") { envDepth += 1 } else if matches("\\end{") { envDepth -= 1 }
        let c = chars[index]
        if c == "{" { braces += 1 } else if c == "}" { braces -= 1 }
        if envDepth == 0, braces == 0, c == "&" {
          rows[rows.count - 1].append(cell); cell = ""; index += 1; continue
        }
        if c == "\\", index + 1 < chars.count {
          if envDepth == 0, braces == 0, chars[index + 1] == "\\" {
            rows[rows.count - 1].append(cell); cell = ""; rows.append([]); index += 2
            _ = optionalArgument()  // `\\[4pt]` spacing.
            continue
          }
          // An escaped character, such as `\&`, is the character, never a column break.
          cell.append(c); cell.append(chars[index + 1]); index += 2
          continue
        }
        cell.append(c); index += 1
      }
      rows[rows.count - 1].append(cell)
      let nestedDepth = depth
      let lines = rows.map { row in row.map { TeX.unicode($0, depth: nestedDepth) } }
        .filter { row in !row.allSatisfy { $0.trimmingCharacters(in: .whitespaces).isEmpty } }
      let aligned = ["align", "align*", "aligned", "alignat", "alignat*", "split", "eqnarray", "eqnarray*", "flalign", "flalign*"]
      // An em space keeps columns apart; plain spaces collapse like TeX's.
      let separator = aligned.contains(name) ? " " : "\u{2003}"
      let brackets: [String: (String, String)] = [
        "pmatrix": ("(", ")"), "bmatrix": ("[", "]"), "Bmatrix": ("{", "}"), "vmatrix": ("|", "|"),
        "Vmatrix": ("‖", "‖"), "smallmatrix": ("", ""), "matrix": ("", ""),
      ]
      let text = lines.enumerated().map { row, cells in
        let body = cells.map { $0.trimmingCharacters(in: .whitespaces) }.joined(separator: separator)
        if let pair = brackets[name], !pair.0.isEmpty { return "\(pair.0) \(body) \(pair.1)" }
        if name == "cases" || name == "dcases" { return (row == 0 ? "{ " : "\u{2003}") + body }
        return body
      }.joined(separator: "\n")
      return "\n" + text + "\n"
    }
    private func matches(_ text: String) -> Bool {
      let pattern = Array(text)
      guard index + pattern.count <= chars.count else { return false }
      return Array(chars[index..<(index + pattern.count)]) == pattern
    }
  }
}

// MARK: Mermaid

/// A Mermaid diagram this app can draw. The web draws every type Pele knows; here flowcharts and
/// sequence diagrams are drawn and others show their source.
enum MermaidDiagram: Equatable, Sendable {
  case flowchart(MermaidFlowchart)
  case sequence(MermaidSequence)

  enum Problem: Error, Equatable, Sendable {
    /// A diagram type this app shows as source, named as its source names it.
    case unsupported(String)
    case invalid(String)
    var message: String {
      switch self {
      case .unsupported(let kind): "This app shows \(kind) diagrams as source. The web app draws them."
      case .invalid(let reason): "Couldn't draw this diagram. \(reason)"
      }
    }
  }

  static func parse(_ source: String) -> Result<MermaidDiagram, Problem> {
    // A statement may end in `;`, which says nothing more. Labels can hold `;` (`#quot;`), so lines are not split on it.
    let lines = Markdown.unifiedNewlines(source).components(separatedBy: "\n")
      .map { $0.trimmingCharacters(in: .whitespaces) }
      .map { $0.hasSuffix(";") ? String($0.dropLast()).trimmingCharacters(in: .whitespaces) : $0 }
      .filter { !$0.isEmpty && !$0.hasPrefix("%%") }
    // A front-matter block (`---` … `---`) sets a title or theme, which the drawing does not need.
    var body = lines[...]
    if body.first == "---", let end = body.dropFirst().firstIndex(of: "---") { body = body[(end + 1)...] }
    guard let header = body.first else { return .failure(.invalid("The diagram is empty.")) }
    let keyword = header.split(separator: " ").first.map(String.init) ?? header
    switch keyword {
    case "flowchart", "graph", "flowchart-elk":
      return MermaidFlowchart.parse(header: header, lines: Array(body.dropFirst())).map(MermaidDiagram.flowchart)
    case "sequenceDiagram":
      return MermaidSequence.parse(Array(body.dropFirst())).map(MermaidDiagram.sequence)
    default:
      let known = [
        "classDiagram": "class", "stateDiagram": "state", "stateDiagram-v2": "state", "erDiagram": "entity relationship",
        "gantt": "Gantt", "pie": "pie chart", "journey": "user journey", "gitGraph": "git graph", "mindmap": "mind map",
        "timeline": "timeline", "quadrantChart": "quadrant chart", "xychart-beta": "XY chart", "sankey-beta": "Sankey",
        "block-beta": "block", "requirementDiagram": "requirement", "C4Context": "C4", "kanban": "kanban",
        "architecture-beta": "architecture", "packet-beta": "packet", "radar-beta": "radar",
      ]
      if let kind = known[keyword] { return .failure(.unsupported(kind)) }
      return .failure(.invalid("\"\(keyword)\" is not a Mermaid diagram type."))
    }
  }

  /// A label's text: Mermaid's `<br>` and `\n` break lines, quotes and Markdown marks are dropped.
  static func label(_ raw: String) -> String {
    var text = raw.trimmingCharacters(in: .whitespaces)
    if text.count >= 2, text.hasPrefix("\""), text.hasSuffix("\"") { text = String(text.dropFirst().dropLast()) }
    if text.hasPrefix("`"), text.hasSuffix("`"), text.count >= 2 { text = String(text.dropFirst().dropLast()) }
    for mark in ["<br/>", "<br />", "<br>", "\\n"] { text = text.replacingOccurrences(of: mark, with: "\n") }
    text = text.replacingOccurrences(of: "#quot;", with: "\"").replacingOccurrences(of: "#amp;", with: "&")
      .replacingOccurrences(of: "#lt;", with: "<").replacingOccurrences(of: "#gt;", with: ">")
    return text.split(separator: "\n", omittingEmptySubsequences: false)
      .map { $0.trimmingCharacters(in: .whitespaces).replacingOccurrences(of: "**", with: "") }
      .joined(separator: "\n")
  }
}

struct MermaidFlowchart: Equatable, Sendable {
  enum Direction: Equatable, Sendable { case down, up, right, left }
  enum Shape: Equatable, Sendable { case rectangle, rounded, stadium, circle, diamond, hexagon, cylinder, subroutine }
  struct Node: Equatable, Sendable {
    var id: String
    var label: String
    var shape: Shape
  }
  struct Edge: Equatable, Sendable {
    enum Stroke: Equatable, Sendable { case solid, dotted, thick }
    var from: String
    var to: String
    var label: String?
    var stroke: Stroke = .solid
    var arrowAtEnd = true
    var arrowAtStart = false
  }
  var direction: Direction
  var nodes: [Node]
  var edges: [Edge]

  static func direction(_ token: Substring?) -> Direction {
    switch token?.uppercased() {
    case "LR": .right
    case "RL": .left
    case "BT": .up
    default: .down
    }
  }

  static let maxNodes = 500
  static let maxEdges = 1_000

  static func parse(header: String, lines: [String]) -> Result<MermaidFlowchart, MermaidDiagram.Problem> {
    var chart = MermaidFlowchart(direction: direction(header.split(separator: " ").dropFirst().first), nodes: [], edges: [])
    var known: [String: Int] = [:]
    func declare(_ reference: NodeReference) {
      if let at = known[reference.id] {
        // A later mention with a shape gives the node its label, as Mermaid does.
        if let label = reference.label { chart.nodes[at].label = label; chart.nodes[at].shape = reference.shape }
      } else {
        known[reference.id] = chart.nodes.count
        chart.nodes.append(Node(id: reference.id, label: reference.label ?? reference.id, shape: reference.shape))
      }
    }
    let skipped = ["classDef", "class", "style", "linkStyle", "click", "direction", "accTitle", "accDescr", "title"]
    for line in lines {
      let first = line.split(separator: " ").first.map(String.init) ?? line
      if skipped.contains(first) || first == "end" { continue }
      // Subgraphs are drawn as their nodes alone; their title is not a node.
      if first == "subgraph" { continue }
      var scanner = FlowScanner(line)
      guard var sources = scanner.references() else {
        return .failure(.invalid("Line \"\(line)\" doesn't start with a node."))
      }
      sources.forEach(declare)
      if chart.nodes.count > Self.maxNodes {
        return .failure(.invalid("The flowchart has too many nodes to draw."))
      }
      while !scanner.atEnd {
        guard let link = scanner.link() else {
          return .failure(.invalid("Line \"\(line)\" has something other than a link after a node."))
        }
        guard let targets = scanner.references() else {
          return .failure(.invalid("A link in \"\(line)\" doesn't lead to a node."))
        }
        targets.forEach(declare)
        if chart.nodes.count > Self.maxNodes {
          return .failure(.invalid("The flowchart has too many nodes to draw."))
        }
        for source in sources {
          for target in targets {
            if chart.edges.count >= Self.maxEdges {
              return .failure(.invalid("The flowchart has too many links to draw."))
            }
            chart.edges.append(Edge(
              from: source.id, to: target.id, label: link.label, stroke: link.stroke,
              arrowAtEnd: link.arrowAtEnd, arrowAtStart: link.arrowAtStart))
          }
        }
        sources = targets
      }
    }
    guard !chart.nodes.isEmpty else { return .failure(.invalid("The flowchart has no nodes.")) }
    return .success(chart)
  }

  struct NodeReference { var id: String; var label: String?; var shape: Shape }
  struct Link { var label: String?; var stroke: Edge.Stroke; var arrowAtEnd: Bool; var arrowAtStart: Bool }

  /// Reads one flowchart statement: nodes joined by `&`, then links and more nodes.
  struct FlowScanner {
    let chars: [Character]
    var index = 0
    init(_ line: String) { chars = Array(line) }
    var atEnd: Bool { mutating get { skipSpaces(); return index >= chars.count } }

    mutating func skipSpaces() { while index < chars.count, chars[index] == " " || chars[index] == "\t" { index += 1 } }

    mutating func references() -> [NodeReference]? {
      var result: [NodeReference] = []
      repeat {
        guard let reference = reference() else { return nil }
        result.append(reference)
        skipSpaces()
      } while consume("&")
      return result
    }

    mutating func reference() -> NodeReference? {
      skipSpaces()
      var id = ""
      while index < chars.count {
        let c = chars[index]
        // `-` belongs to an ID unless it starts a link.
        if c.isLetter || c.isNumber || c == "_" || (c == "." && !startsLink()) || (c == "-" && !startsLink()) {
          id.append(c); index += 1
        } else { break }
      }
      guard !id.isEmpty else { return nil }
      // `A:::className` styles a node.
      if consume(":::") { while index < chars.count, chars[index].isLetter || chars[index].isNumber || chars[index] == "_" || chars[index] == "-" { index += 1 } }
      let shapes: [(String, String, Shape)] = [
        ("([", "])", .stadium), ("[[", "]]", .subroutine), ("[(", ")]", .cylinder), ("((", "))", .circle),
        ("{{", "}}", .hexagon), ("[/", "/]", .rectangle), ("[\\", "\\]", .rectangle), ("[/", "\\]", .rectangle),
        ("[\\", "/]", .rectangle), ("[", "]", .rectangle), ("(", ")", .rounded), ("{", "}", .diamond), (">", "]", .rectangle),
      ]
      for (open, close, shape) in shapes where starts(with: open) {
        let start = index + open.count
        // A quoted label can hold the shape's own brackets.
        let quoteEnd = start < chars.count && chars[start] == "\"" ? find("\"", from: start + 1) : nil
        guard let end = find(close, from: (quoteEnd ?? start - 1) + 1) else { continue }
        index = end + close.count
        return NodeReference(id: id, label: MermaidDiagram.label(String(chars[start..<end])), shape: shape)
      }
      return NodeReference(id: id, label: nil, shape: .rectangle)
    }

    /// `-->`, `---`, `-.->`, `==>`, `<-->`, `--o`, `--x`, each with an optional `|label|`, or a
    /// label written inside the link, as `-- text -->`.
    mutating func link(allowTextLabel: Bool = true) -> Link? {
      skipSpaces()
      let start = index
      let arrowAtStart = consume("<")
      guard index < chars.count, "-=.".contains(chars[index]) else { index = start; return nil }
      var body = ""
      while index < chars.count, "-=.".contains(chars[index]) { body.append(chars[index]); index += 1 }
      guard body.count >= 2 else { index = start; return nil }
      var arrowAtEnd = false
      if index < chars.count, ">ox".contains(chars[index]) { arrowAtEnd = true; index += 1 }
      var label: String?
      if allowTextLabel, !arrowAtEnd, index < chars.count, chars[index] == " " {
        // `-- text -->`: the text runs to the next link.
        let textStart = index
        while index < chars.count, !(startsLink() && index > textStart) { index += 1 }
        let text = String(chars[textStart..<index]).trimmingCharacters(in: .whitespaces)
        if index < chars.count, !text.isEmpty, let closing = link(allowTextLabel: false) {
          return Link(label: MermaidDiagram.label(text), stroke: Self.stroke(body + "-"), arrowAtEnd: closing.arrowAtEnd, arrowAtStart: arrowAtStart)
        }
        index = textStart
      }
      skipSpaces()
      if consume("|"), let end = find("|", from: index) {
        label = MermaidDiagram.label(String(chars[index..<end]))
        index = end + 1
      }
      return Link(label: label, stroke: Self.stroke(body), arrowAtEnd: arrowAtEnd, arrowAtStart: arrowAtStart)
    }
    static func stroke(_ body: String) -> Edge.Stroke {
      body.contains("=") ? .thick : body.contains(".") ? .dotted : .solid
    }
    private func startsLink() -> Bool {
      var probe = index
      if probe < chars.count, chars[probe] == "<" { probe += 1 }
      var count = 0
      while probe < chars.count, "-=.".contains(chars[probe]) { count += 1; probe += 1 }
      return count >= 2
    }
    private func starts(with text: String) -> Bool {
      let pattern = Array(text)
      return index + pattern.count <= chars.count && Array(chars[index..<(index + pattern.count)]) == pattern
    }
    private mutating func consume(_ text: String) -> Bool {
      skipSpaces()
      guard starts(with: text) else { return false }
      index += text.count
      return true
    }
    private func find(_ text: String, from start: Int) -> Int? {
      let pattern = Array(text)
      var probe = start
      while probe + pattern.count <= chars.count {
        if Array(chars[probe..<(probe + pattern.count)]) == pattern { return probe }
        probe += 1
      }
      return nil
    }
  }
}

struct MermaidSequence: Equatable, Sendable {
  struct Participant: Equatable, Sendable { var id: String; var label: String }
  enum Step: Equatable, Sendable {
    case message(from: String, to: String, text: String, dashed: Bool, arrow: Bool)
    case note(over: [String], side: NoteSide, text: String)
  }
  enum NoteSide: Equatable, Sendable { case over, left, right }
  var participants: [Participant]
  var steps: [Step]

  static func parse(_ lines: [String]) -> Result<MermaidSequence, MermaidDiagram.Problem> {
    var sequence = MermaidSequence(participants: [], steps: [])
    func ensure(_ id: String) {
      if !sequence.participants.contains(where: { $0.id == id }) { sequence.participants.append(Participant(id: id, label: id)) }
    }
    let arrows = ["-->>", "->>", "-->", "->", "--x", "-x", "--)", "-)"]
    let blocks = ["loop", "alt", "else", "opt", "par", "and", "critical", "option", "break", "rect", "end", "box"]
    for line in lines {
      let first = line.split(separator: " ").first.map(String.init) ?? line
      if first == "participant" || first == "actor" {
        let rest = line.dropFirst(first.count).trimmingCharacters(in: .whitespaces)
        let parts = rest.components(separatedBy: " as ")
        let id = parts[0].trimmingCharacters(in: .whitespaces)
        let label = parts.count > 1 ? MermaidDiagram.label(parts.dropFirst().joined(separator: " as ")) : id
        if let at = sequence.participants.firstIndex(where: { $0.id == id }) { sequence.participants[at].label = label }
        else { sequence.participants.append(Participant(id: id, label: label)) }
        continue
      }
      if first.lowercased() == "note" {
        let rest = line.dropFirst(first.count).trimmingCharacters(in: .whitespaces)
        guard let colon = rest.firstIndex(of: ":") else { return .failure(.invalid("A note needs text after a colon.")) }
        let place = rest[..<colon].trimmingCharacters(in: .whitespaces).lowercased()
        let side: NoteSide = place.hasPrefix("left of") ? .left : place.hasPrefix("right of") ? .right : .over
        let names = rest[..<colon].trimmingCharacters(in: .whitespaces)
          .replacingOccurrences(of: "^(?i)(left of|right of|over)\\s+", with: "", options: .regularExpression)
          .split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }
        names.forEach(ensure)
        sequence.steps.append(.note(over: names, side: side, text: MermaidDiagram.label(String(rest[rest.index(after: colon)...]))))
        continue
      }
      if blocks.contains(first) || ["activate", "deactivate", "autonumber", "title", "accTitle", "accDescr", "create", "destroy", "links", "link"].contains(first) {
        continue
      }
      guard let colon = line.firstIndex(of: ":") else {
        return .failure(.invalid("Line \"\(line)\" is not a message, note or participant."))
      }
      let route = String(line[..<colon])
      // The first arrow in the line, and the longest one where several start there (`-->>` over `-->`).
      let found = arrows.compactMap { token -> (token: String, range: Range<String.Index>)? in
        route.range(of: token).map { range in (token, range) }
      }
      guard let arrow = found.min(by: { a, b in
        a.range.lowerBound < b.range.lowerBound || (a.range.lowerBound == b.range.lowerBound && a.token.count > b.token.count)
      }) else { return .failure(.invalid("Line \"\(line)\" has no arrow between participants.")) }
      let from = route[..<arrow.range.lowerBound].trimmingCharacters(in: .whitespaces)
      // `+` and `-` after an arrow activate and deactivate, which the drawing leaves out.
      let to = route[arrow.range.upperBound...].trimmingCharacters(in: .whitespaces).trimmingCharacters(in: CharacterSet(charactersIn: "+-"))
      guard !from.isEmpty, !to.isEmpty else { return .failure(.invalid("A message in \"\(line)\" is missing a participant.")) }
      ensure(from); ensure(to)
      sequence.steps.append(.message(
        from: from, to: to, text: MermaidDiagram.label(String(line[line.index(after: colon)...])),
        dashed: arrow.token.hasPrefix("--"), arrow: arrow.token != "->" && arrow.token != "-->"))
    }
    guard !sequence.participants.isEmpty else { return .failure(.invalid("The sequence diagram has no participants.")) }
    return .success(sequence)
  }
}

/// A diagram laid out: shapes, lines and labels in points, ready to draw, and a description for VoiceOver.
struct MermaidScene: Equatable, Sendable {
  enum Shape: Equatable, Sendable { case rectangle, rounded, stadium, circle, diamond, hexagon, cylinder, subroutine, note }
  struct Box: Equatable, Sendable {
    var label: String
    var shape: Shape
    var frame: CGRect
  }
  struct Line: Equatable, Sendable {
    var points: [CGPoint]
    var label: String?
    var labelCenter: CGPoint?
    var dashed = false
    var thick = false
    var arrowAtEnd = true
    var arrowAtStart = false
    /// A lifeline in a sequence diagram: drawn faint, behind everything.
    var guide = false
  }
  var size: CGSize
  var boxes: [Box]
  var lines: [Line]
  var summary: String

  static let padding = CGSize(width: 14, height: 9)
  static let margin: CGFloat = 12
  /// The size of a label's text, line by line: the widest line by the line count.
  static func textSize(_ label: String, measure: (String) -> CGSize) -> CGSize {
    let sizes = label.split(separator: "\n", omittingEmptySubsequences: false).map { measure(String($0)) }
    let lineHeight = sizes.map(\.height).max() ?? 0
    return CGSize(width: ceil(sizes.map(\.width).max() ?? 0), height: ceil(lineHeight * CGFloat(max(sizes.count, 1))))
  }

  // MARK: Flowchart layout

  /// A layered layout: each node one rank past its furthest predecessor (cycles broken where a
  /// depth-first walk meets them), ranks ordered by the mean place of their neighbors to keep lines
  /// from crossing, and each rank centered across the widest.
  static func layout(_ chart: MermaidFlowchart, measure: (String) -> CGSize) -> MermaidScene {
    let ids = chart.nodes.map(\.id)
    let position = Dictionary(uniqueKeysWithValues: ids.enumerated().map { ($1, $0) })
    let links = chart.edges.compactMap { edge -> (Int, Int)? in
      guard let from = position[edge.from], let to = position[edge.to] else { return nil }
      return (from, to)
    }
    // Back edges, found by a depth-first walk in the order nodes appear, do not set ranks.
    var state = [Int](repeating: 0, count: ids.count)  // 0 unseen, 1 on the path, 2 done
    var back = Set<Int>()
    var outgoing = [[(edge: Int, to: Int)]](repeating: [], count: ids.count)
    for (index, link) in links.enumerated() { outgoing[link.0].append((index, link.1)) }
    // Iterative DFS preserves visit order and back-edge detection without recursing per node.
    var stack: [(node: Int, next: Int)] = []
    for start in ids.indices where state[start] == 0 {
      state[start] = 1
      stack.append((start, 0))
      while let top = stack.last {
        let edges = outgoing[top.node]
        if top.next < edges.count {
          stack[stack.count - 1].next = top.next + 1
          let (edge, to) = edges[top.next]
          if state[to] == 1 {
            back.insert(edge)
          } else if state[to] == 0 {
            state[to] = 1
            stack.append((to, 0))
          }
        } else {
          state[top.node] = 2
          stack.removeLast()
        }
      }
    }
    var rank = [Int](repeating: 0, count: ids.count)
    // Longest path over the forward edges, relaxed until stable; a DAG settles within the node count.
    for _ in 0..<max(ids.count, 1) {
      var changed = false
      for (index, link) in links.enumerated() where !back.contains(index) && link.0 != link.1 {
        if rank[link.1] < rank[link.0] + 1 { rank[link.1] = rank[link.0] + 1; changed = true }
      }
      if !changed { break }
    }
    let rankCount = (rank.max() ?? 0) + 1
    var layers = [[Int]](repeating: [], count: rankCount)
    for node in ids.indices { layers[rank[node]].append(node) }
    var place = [Double](repeating: 0, count: ids.count)
    func renumber() { for layer in layers { for (index, node) in layer.enumerated() { place[node] = Double(index) } } }
    renumber()
    var neighbors = [[Int]](repeating: [], count: ids.count), predecessors = neighbors, successors = neighbors
    for link in links where link.0 != link.1 {
      neighbors[link.0].append(link.1); neighbors[link.1].append(link.0)
      if rank[link.0] < rank[link.1] { predecessors[link.1].append(link.0); successors[link.0].append(link.1) }
      else if rank[link.1] < rank[link.0] { predecessors[link.0].append(link.1); successors[link.1].append(link.0) }
    }
    for sweep in 0..<6 {
      let down = sweep % 2 == 0
      for layerIndex in (down ? Array(layers.indices.dropFirst()) : Array(layers.indices.dropLast().reversed())) {
        let keyed = layers[layerIndex].map { node -> (Int, Double) in
          let around = down ? predecessors[node] : successors[node]
          return (node, around.isEmpty ? place[node] : around.map { place[$0] }.reduce(0, +) / Double(around.count))
        }
        layers[layerIndex] = keyed.enumerated().sorted { ($0.element.1, $0.offset) < ($1.element.1, $1.offset) }.map(\.element.0)
        renumber()
      }
    }

    let horizontal = chart.direction == .right || chart.direction == .left
    let sizes = chart.nodes.map { node -> CGSize in
      let text = textSize(node.label, measure: measure)
      var size = CGSize(width: text.width + padding.width * 2, height: text.height + padding.height * 2)
      switch node.shape {
      case .diamond: size = CGSize(width: size.width * 1.5, height: size.height * 1.5)
      case .circle: let side = max(size.width, size.height); size = CGSize(width: side, height: side)
      case .hexagon: size.width += size.height * 0.5
      case .stadium: size.width += size.height * 0.5
      case .cylinder: size.height += 10
      case .subroutine: size.width += 12
      default: break
      }
      return CGSize(width: ceil(size.width), height: ceil(size.height))
    }
    let labelled = chart.edges.compactMap(\.label).map { textSize($0, measure: measure) }
    let labelRoom = horizontal ? (labelled.map(\.width).max() ?? 0) : (labelled.map(\.height).max() ?? 0)
    let rankGap: CGFloat = 40 + labelRoom, nodeGap: CGFloat = 24
    // Along the flow ("main") and across it ("cross").
    func main(_ size: CGSize) -> CGFloat { horizontal ? size.width : size.height }
    func cross(_ size: CGSize) -> CGFloat { horizontal ? size.height : size.width }
    let layerMain = layers.map { layer in layer.map { main(sizes[$0]) }.max() ?? 0 }
    let layerCross = layers.map { layer in layer.map { cross(sizes[$0]) }.reduce(0, +) + nodeGap * CGFloat(max(layer.count - 1, 0)) }
    let totalCross = layerCross.max() ?? 0
    let totalMain = layerMain.reduce(0, +) + rankGap * CGFloat(max(layers.count - 1, 0))
    var frames = [CGRect](repeating: .zero, count: ids.count)
    var mainOffset: CGFloat = 0
    for (layerIndex, layer) in layers.enumerated() {
      var crossOffset = (totalCross - layerCross[layerIndex]) / 2
      for node in layer {
        let size = sizes[node]
        let mainStart = mainOffset + (layerMain[layerIndex] - main(size)) / 2
        let flowStart = chart.direction == .up || chart.direction == .left ? totalMain - mainStart - main(size) : mainStart
        frames[node] = horizontal
          ? CGRect(x: margin + flowStart, y: margin + crossOffset, width: size.width, height: size.height)
          : CGRect(x: margin + crossOffset, y: margin + flowStart, width: size.width, height: size.height)
        crossOffset += cross(size) + nodeGap
      }
      mainOffset += layerMain[layerIndex] + rankGap
    }

    var lines: [Line] = []
    for (index, edge) in chart.edges.enumerated() {
      guard index < links.count else { break }
      let (from, to) = links[index]
      let start = frames[from], end = frames[to]
      var points: [CGPoint]
      if from == to {
        // A loop on the node's far side.
        let right = start.maxX, top = start.midY - start.height / 4, bottom = start.midY + start.height / 4
        points = [CGPoint(x: right, y: top), CGPoint(x: right + 18, y: top), CGPoint(x: right + 18, y: bottom), CGPoint(x: right, y: bottom)]
      } else {
        points = [
          boundary(of: start, shape: chart.nodes[from].shape, toward: CGPoint(x: end.midX, y: end.midY)),
          boundary(of: end, shape: chart.nodes[to].shape, toward: CGPoint(x: start.midX, y: start.midY)),
        ]
      }
      let center = points.count == 2
        ? CGPoint(x: (points[0].x + points[1].x) / 2, y: (points[0].y + points[1].y) / 2)
        : CGPoint(x: points[1].x + 4, y: (points[1].y + points[2].y) / 2)
      lines.append(Line(
        points: points, label: edge.label, labelCenter: edge.label == nil ? nil : center,
        dashed: edge.stroke == .dotted, thick: edge.stroke == .thick, arrowAtEnd: edge.arrowAtEnd,
        arrowAtStart: edge.arrowAtStart))
    }
    let boxes = chart.nodes.enumerated().map { index, node in
      Box(label: node.label, shape: Shape(node.shape), frame: frames[index])
    }
    let width = (frames.map(\.maxX).max() ?? 0) + margin + (chart.edges.contains { $0.from == $0.to } ? 24 : 0)
    let height = (frames.map(\.maxY).max() ?? 0) + margin
    let name = [MermaidFlowchart.Direction.down: "top to bottom", .up: "bottom to top", .right: "left to right", .left: "right to left"][chart.direction]!
    let label = Dictionary(chart.nodes.map { ($0.id, $0.label.replacingOccurrences(of: "\n", with: " ")) }, uniquingKeysWith: { first, _ in first })
    var summary = ["Flowchart, \(name), \(chart.nodes.count) \(chart.nodes.count == 1 ? "step" : "steps")."]
    summary += chart.edges.map { edge in
      "\(label[edge.from] ?? edge.from) to \(label[edge.to] ?? edge.to)" + (edge.label.map { ", \($0.replacingOccurrences(of: "\n", with: " "))" } ?? "") + "."
    }
    let unlinked = chart.nodes.filter { node in !chart.edges.contains { $0.from == node.id || $0.to == node.id } }
    summary += unlinked.map { "\(label[$0.id] ?? $0.id)." }
    return MermaidScene(size: CGSize(width: ceil(width), height: ceil(height)), boxes: boxes, lines: lines, summary: summary.joined(separator: " "))
  }

  /// Where a line from a node's center toward `target` leaves the node's outline.
  static func boundary(of frame: CGRect, shape: MermaidFlowchart.Shape, toward target: CGPoint) -> CGPoint {
    let center = CGPoint(x: frame.midX, y: frame.midY)
    let dx = target.x - center.x, dy = target.y - center.y
    guard dx != 0 || dy != 0 else { return center }
    let halfWidth = frame.width / 2, halfHeight = frame.height / 2
    let scale: CGFloat
    switch shape {
    case .diamond:
      scale = 1 / (abs(dx) / halfWidth + abs(dy) / halfHeight)
    case .circle:
      scale = halfWidth / (dx * dx + dy * dy).squareRoot()
    default:
      scale = min(dx == 0 ? .infinity : halfWidth / abs(dx), dy == 0 ? .infinity : halfHeight / abs(dy))
    }
    return CGPoint(x: center.x + dx * scale, y: center.y + dy * scale)
  }

  // MARK: Sequence layout

  /// Participants side by side, far enough apart for the widest message between them, and one row
  /// per message or note, top to bottom.
  static func layout(_ sequence: MermaidSequence, measure: (String) -> CGSize) -> MermaidScene {
    let ids = sequence.participants.map(\.id)
    let column = Dictionary(uniqueKeysWithValues: ids.enumerated().map { ($1, $0) })
    let heads = sequence.participants.map { participant -> CGSize in
      let text = textSize(participant.label, measure: measure)
      return CGSize(width: ceil(max(text.width + padding.width * 2, 72)), height: ceil(text.height + padding.height * 2))
    }
    var centers: [CGFloat] = []
    for (index, head) in heads.enumerated() {
      centers.append(index == 0 ? margin + head.width / 2 : centers[index - 1] + heads[index - 1].width / 2 + 24 + head.width / 2)
    }
    var tail: CGFloat = 0  // Room past the last participant for a message to itself.
    for step in sequence.steps {
      guard case .message(let from, let to, let text, _, _) = step, let a = column[from], let b = column[to] else { continue }
      let need = textSize(text, measure: measure).width + 24
      if a == b {
        if a + 1 < centers.count {
          let deficit = need + 16 - (centers[a + 1] - centers[a])
          if deficit > 0 { for index in (a + 1)..<centers.count { centers[index] += deficit } }
        } else { tail = max(tail, need + 16 - heads[a].width / 2) }
        continue
      }
      let (left, right) = (min(a, b), max(a, b))
      let deficit = need - (centers[right] - centers[left])
      if deficit > 0 { for index in right..<centers.count { centers[index] += deficit } }
    }
    let headHeight = heads.map(\.height).max() ?? 0
    var boxes = heads.enumerated().map { index, size in
      Box(label: sequence.participants[index].label, shape: .rectangle,
          frame: CGRect(x: centers[index] - size.width / 2, y: margin, width: size.width, height: headHeight))
    }
    var lines: [Line] = []
    var y = margin + headHeight + 16
    var summary = ["Sequence diagram between \(sequence.participants.map(\.label).joined(separator: ", "))."]
    let name = Dictionary(sequence.participants.map { ($0.id, $0.label) }, uniquingKeysWith: { first, _ in first })
    for step in sequence.steps {
      switch step {
      case .message(let from, let to, let text, let dashed, let arrow):
        guard let a = column[from], let b = column[to] else { continue }
        let label = textSize(text, measure: measure)
        y += label.height + 4
        if a == b {
          let x = centers[a]
          lines.append(Line(
            points: [CGPoint(x: x, y: y), CGPoint(x: x + 28, y: y), CGPoint(x: x + 28, y: y + 16), CGPoint(x: x, y: y + 16)],
            label: text, labelCenter: CGPoint(x: x + 32 + label.width / 2, y: y - label.height / 2 - 2),
            dashed: dashed, arrowAtEnd: arrow))
          y += 16
        } else {
          lines.append(Line(
            points: [CGPoint(x: centers[a], y: y), CGPoint(x: centers[b], y: y)], label: text,
            labelCenter: CGPoint(x: (centers[a] + centers[b]) / 2, y: y - label.height / 2 - 3),
            dashed: dashed, arrowAtEnd: arrow))
        }
        y += 18
        summary.append("\(name[from] ?? from) to \(name[to] ?? to): \(text.replacingOccurrences(of: "\n", with: " ")).")
      case .note(let over, let side, let text):
        let columns = over.compactMap { column[$0] }
        guard let first = columns.min(), let last = columns.max() else { continue }
        let size = textSize(text, measure: measure)
        let width = size.width + padding.width * 2, height = size.height + padding.height * 2
        let x: CGFloat
        switch side {
        case .left: x = centers[first] - 12 - width
        case .right: x = centers[last] + 12
        case .over:
          let middle = (centers[first] + centers[last]) / 2
          x = middle - max(width, centers[last] - centers[first] + 48) / 2
        }
        let noteWidth = side == .over ? max(width, centers[last] - centers[first] + 48) : width
        boxes.append(Box(label: text, shape: .note, frame: CGRect(x: x, y: y, width: noteWidth, height: height)))
        y += height + 14
        summary.append("Note: \(text.replacingOccurrences(of: "\n", with: " ")).")
      }
    }
    let bottom = y + 4
    lines.insert(contentsOf: centers.map { x in
      Line(points: [CGPoint(x: x, y: margin + headHeight), CGPoint(x: x, y: bottom)], dashed: true, arrowAtEnd: false, guide: true)
    }, at: 0)
    // Notes left of the first participant can reach past the margin; everything moves right to fit.
    let minX = min(boxes.map(\.frame.minX).min() ?? margin, margin)
    let shift = margin - minX
    if shift > 0 {
      boxes = boxes.map { var box = $0; box.frame = box.frame.offsetBy(dx: shift, dy: 0); return box }
      lines = lines.map { line in
        var moved = line
        moved.points = line.points.map { CGPoint(x: $0.x + shift, y: $0.y) }
        moved.labelCenter = line.labelCenter.map { CGPoint(x: $0.x + shift, y: $0.y) }
        return moved
      }
    }
    let labelEdges = lines.compactMap { line -> CGFloat? in
      guard let label = line.label, let center = line.labelCenter else { return nil }
      return center.x + textSize(label, measure: measure).width / 2
    }
    let width = max(boxes.map(\.frame.maxX).max() ?? 0, labelEdges.max() ?? 0, (centers.last ?? 0) + shift + tail) + margin
    return MermaidScene(size: CGSize(width: ceil(width), height: ceil(bottom + margin)), boxes: boxes, lines: lines, summary: summary.joined(separator: " "))
  }
}

extension MermaidScene.Shape {
  init(_ shape: MermaidFlowchart.Shape) {
    switch shape {
    case .rectangle: self = .rectangle
    case .rounded: self = .rounded
    case .stadium: self = .stadium
    case .circle: self = .circle
    case .diamond: self = .diamond
    case .hexagon: self = .hexagon
    case .cylinder: self = .cylinder
    case .subroutine: self = .subroutine
    }
  }
}

// MARK: Views

/// Laid-out diagrams by text size and source, so a reply that scrolls back into view does not lay out again.
@MainActor enum MermaidCache {
  private static var scenes: [String: Result<MermaidScene, MermaidDiagram.Problem>] = [:]
  private static var order: [String] = []
  static func scene(_ source: String, size: DynamicTypeSize) -> Result<MermaidScene, MermaidDiagram.Problem> {
    let key = "\(size)\u{0}\(source)"
    if let cached = scenes[key] { return cached }
    let font = MermaidFigure.font(size)
    let measure = { (text: String) -> CGSize in (text as NSString).size(withAttributes: [.font: font]) }
    let result = MermaidDiagram.parse(source).map { diagram -> MermaidScene in
      switch diagram {
      case .flowchart(let chart): MermaidScene.layout(chart, measure: measure)
      case .sequence(let sequence): MermaidScene.layout(sequence, measure: measure)
      }
    }
    if order.count >= 50 { scenes[order.removeFirst()] = nil }
    scenes[key] = result
    order.append(key)
    return result
  }
}

/// The header every figure shares with a code block: its kind, a source toggle and a copy button.
private struct FigureHeader: View {
  var title: String
  var toggle: (shown: Bool, show: String, hide: String)?
  var copyLabel: String
  var onToggle: () -> Void
  var onCopy: () -> Void
  var copied: Bool
  var body: some View {
    HStack(spacing: 10) {
      Text(title).font(.caption).foregroundStyle(Palette.muted).lineLimit(1)
      Spacer()
      if let toggle {
        Button(action: onToggle) {
          Text(toggle.shown ? toggle.hide : toggle.show)
            .font(.caption).frame(minHeight: 44).contentShape(Rectangle())
        }.accessibilityAddTraits(toggle.shown ? .isSelected : [])
          .accessibilityIdentifier("figureSourceToggle")
      }
      Button(action: onCopy) {
        Label(copied ? "Copied" : copyLabel, systemImage: copied ? "checkmark" : "doc.on.doc")
          .font(.caption).frame(minHeight: 44).contentShape(Rectangle())
      }.accessibilityIdentifier("figureCopyButton")
    }.padding(.horizontal, 12)
  }
}

/// Copies a figure's source and shows Copied for a moment, as a code block does.
@MainActor @Observable private final class SourceCopy {
  var copied = false
  private var reset: Task<Void, Never>?
  func copy(_ text: String, announcement: String) {
    UIPasteboard.general.string = text
    copied = true
    AccessibilityNotification.Announcement(announcement).post()
    reset?.cancel()
    reset = Task { @MainActor [weak self] in
      try? await Task.sleep(for: .seconds(2))
      guard !Task.isCancelled else { return }
      self?.copied = false
    }
  }
}

private struct FigureSource: View {
  var text: String
  var label: String
  var body: some View {
    ScrollView(.horizontal) {
      Text(text).font(MarkdownCodeBlock.codeFont).textSelection(.enabled).padding(14)
    }.accessibilityLabel(label)
  }
}

/// A closed ```mermaid fence: the diagram, with its source a tap away. Types this app cannot draw,
/// and diagrams it cannot read, show the source and say why.
struct MermaidFigure: View {
  var source: String
  @Environment(\.colorScheme) private var scheme
  @Environment(\.dynamicTypeSize) private var typeSize
  @State private var showSource = false
  @State private var copy = SourceCopy()

  static func font(_ size: DynamicTypeSize) -> UIFont {
    UIFont.preferredFont(forTextStyle: .footnote, compatibleWith: UITraitCollection(preferredContentSizeCategory: UIContentSizeCategory(size)))
  }

  var body: some View {
    let result = MermaidCache.scene(source, size: typeSize)
    let scene = try? result.get()
    VStack(alignment: .leading, spacing: 0) {
      FigureHeader(
        title: "Mermaid diagram",
        toggle: scene == nil ? nil : (shown: showSource, show: "Show source", hide: "Show diagram"),
        copyLabel: "Copy source", onToggle: { showSource.toggle() },
        onCopy: { copy.copy(source, announcement: "Source copied.") }, copied: copy.copied)
      Rectangle().fill(Palette.line).frame(height: 1)
      if case .failure(let problem) = result {
        Text(problem.message).font(.footnote).foregroundStyle(Palette.muted)
          .padding(.horizontal, 14).padding(.top, 10).accessibilityIdentifier("mermaidProblem")
      }
      if let scene, !showSource {
        ScrollView(.horizontal) {
          MermaidCanvas(scene: scene, font: Self.font(typeSize)).padding(.vertical, 6)
        }.frame(maxWidth: .infinity)
      } else {
        FigureSource(text: source, label: "Mermaid source")
      }
    }.background(Palette.raised(scheme), in: RoundedRectangle(cornerRadius: 12))
      .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Palette.line))
      .sensoryFeedback(.selection, trigger: copy.copied) { _, now in now }
      .contextMenu {
        Button("Copy source", systemImage: "doc.on.doc") { copy.copy(source, announcement: "Source copied.") }
      }
  }
}

/// A laid-out diagram drawn in the app's colors, read to VoiceOver as its summary.
struct MermaidCanvas: View {
  var scene: MermaidScene
  var font: UIFont
  @Environment(\.colorScheme) private var scheme
  var body: some View {
    Canvas { context, _ in
      let ink = Color.primary
      for line in scene.lines where line.guide {
        context.stroke(path(line.points), with: .color(Palette.line), style: StrokeStyle(lineWidth: 1, dash: [4, 4]))
      }
      for line in scene.lines where !line.guide {
        let style = StrokeStyle(lineWidth: line.thick ? 2.5 : 1.25, lineCap: .round, lineJoin: .round, dash: line.dashed ? [5, 4] : [])
        context.stroke(path(line.points), with: .color(Palette.muted), style: style)
        if line.arrowAtEnd, line.points.count >= 2 {
          context.fill(arrowhead(at: line.points[line.points.count - 1], from: line.points[line.points.count - 2]), with: .color(Palette.muted))
        }
        if line.arrowAtStart, line.points.count >= 2 {
          context.fill(arrowhead(at: line.points[0], from: line.points[1]), with: .color(Palette.muted))
        }
      }
      for box in scene.boxes {
        let outline = Self.outline(box.shape, in: box.frame)
        context.fill(outline, with: .color(box.shape == .note ? Palette.surface(scheme) : Palette.rail(scheme)))
        context.stroke(outline, with: .color(box.shape == .note ? Palette.line : Palette.muted), lineWidth: 1)
        if box.shape == .subroutine {
          var bars = Path()
          for x in [box.frame.minX + 6, box.frame.maxX - 6] { bars.move(to: CGPoint(x: x, y: box.frame.minY)); bars.addLine(to: CGPoint(x: x, y: box.frame.maxY)) }
          context.stroke(bars, with: .color(Palette.muted), lineWidth: 1)
        }
        draw(box.label, at: CGPoint(x: box.frame.midX, y: box.frame.midY + (box.shape == .cylinder ? 4 : 0)), in: context, color: ink)
      }
      for line in scene.lines {
        guard let label = line.label, let center = line.labelCenter, !label.isEmpty else { continue }
        let size = MermaidScene.textSize(label) { ($0 as NSString).size(withAttributes: [.font: font]) }
        let backing = CGRect(x: center.x - size.width / 2 - 4, y: center.y - size.height / 2 - 1, width: size.width + 8, height: size.height + 2)
        context.fill(Path(roundedRect: backing, cornerRadius: 4), with: .color(Palette.raised(scheme)))
        draw(label, at: center, in: context, color: Palette.muted)
      }
    }
    .frame(width: scene.size.width, height: scene.size.height)
    .accessibilityElement()
    .accessibilityLabel(scene.summary)
    .accessibilityAddTraits(.isImage)
    .accessibilityIdentifier("mermaidDiagram")
  }

  private func draw(_ label: String, at center: CGPoint, in context: GraphicsContext, color: Color) {
    let lines = label.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
    let lineHeight = font.lineHeight
    var y = center.y - lineHeight * CGFloat(lines.count - 1) / 2
    for line in lines {
      context.draw(Text(line).font(Font(font as CTFont)).foregroundStyle(color), at: CGPoint(x: center.x, y: y), anchor: .center)
      y += lineHeight
    }
  }
  private func path(_ points: [CGPoint]) -> Path {
    var path = Path()
    path.addLines(points)
    return path
  }
  private func arrowhead(at tip: CGPoint, from tail: CGPoint) -> Path {
    let angle = atan2(tip.y - tail.y, tip.x - tail.x)
    let length: CGFloat = 8, spread: CGFloat = .pi / 7
    var path = Path()
    path.move(to: tip)
    path.addLine(to: CGPoint(x: tip.x - length * cos(angle - spread), y: tip.y - length * sin(angle - spread)))
    path.addLine(to: CGPoint(x: tip.x - length * cos(angle + spread), y: tip.y - length * sin(angle + spread)))
    path.closeSubpath()
    return path
  }
  static func outline(_ shape: MermaidScene.Shape, in rect: CGRect) -> Path {
    switch shape {
    case .rectangle, .subroutine, .note:
      return Path(roundedRect: rect, cornerRadius: shape == .note ? 2 : 3)
    case .rounded:
      return Path(roundedRect: rect, cornerRadius: 10)
    case .stadium:
      return Path(roundedRect: rect, cornerRadius: rect.height / 2)
    case .circle:
      return Path(ellipseIn: rect)
    case .diamond:
      var path = Path()
      path.addLines([CGPoint(x: rect.midX, y: rect.minY), CGPoint(x: rect.maxX, y: rect.midY), CGPoint(x: rect.midX, y: rect.maxY), CGPoint(x: rect.minX, y: rect.midY)])
      path.closeSubpath()
      return path
    case .hexagon:
      let inset = rect.height / 4
      var path = Path()
      path.addLines([
        CGPoint(x: rect.minX + inset, y: rect.minY), CGPoint(x: rect.maxX - inset, y: rect.minY), CGPoint(x: rect.maxX, y: rect.midY),
        CGPoint(x: rect.maxX - inset, y: rect.maxY), CGPoint(x: rect.minX + inset, y: rect.maxY), CGPoint(x: rect.minX, y: rect.midY),
      ])
      path.closeSubpath()
      return path
    case .cylinder:
      let cap: CGFloat = 5
      var path = Path()
      path.move(to: CGPoint(x: rect.minX, y: rect.minY + cap))
      path.addLine(to: CGPoint(x: rect.minX, y: rect.maxY - cap))
      path.addQuadCurve(to: CGPoint(x: rect.maxX, y: rect.maxY - cap), control: CGPoint(x: rect.midX, y: rect.maxY + cap))
      path.addLine(to: CGPoint(x: rect.maxX, y: rect.minY + cap))
      path.addQuadCurve(to: CGPoint(x: rect.minX, y: rect.minY + cap), control: CGPoint(x: rect.midX, y: rect.minY - cap))
      path.addQuadCurve(to: CGPoint(x: rect.maxX, y: rect.minY + cap), control: CGPoint(x: rect.midX, y: rect.minY + cap * 3))
      return path
    }
  }
}

/// Display math: the formula as Unicode text, with its TeX a tap away. TeX it cannot read shows
/// as TeX with the reason, as the web shows KaTeX's.
struct MathFigure: View {
  var source: String
  @Environment(\.colorScheme) private var scheme
  @State private var showSource = false
  @State private var copy = SourceCopy()
  var body: some View {
    let problem = TeX.problem(source)
    VStack(alignment: .leading, spacing: 0) {
      FigureHeader(
        title: "Math", toggle: problem == nil ? (shown: showSource, show: "Show TeX", hide: "Show formula") : nil,
        copyLabel: "Copy TeX",
        onToggle: { showSource.toggle() }, onCopy: { copy.copy(source, announcement: "TeX copied.") }, copied: copy.copied)
      Rectangle().fill(Palette.line).frame(height: 1)
      if let problem {
        Text("Couldn't typeset this formula. \(problem)").font(.footnote).foregroundStyle(Palette.muted)
          .padding(.horizontal, 14).padding(.top, 10).accessibilityIdentifier("mathProblem")
      }
      if problem == nil, !showSource {
        ScrollView(.horizontal) {
          Text(TeX.unicode(source)).font(.system(.title3, design: .serif)).italic()
            .multilineTextAlignment(.center).textSelection(.enabled).padding(14)
        }.frame(maxWidth: .infinity).accessibilityIdentifier("mathFormula")
      } else {
        FigureSource(text: source, label: "TeX source")
      }
    }.background(Palette.raised(scheme), in: RoundedRectangle(cornerRadius: 12))
      .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Palette.line))
      .sensoryFeedback(.selection, trigger: copy.copied) { _, now in now }
      .contextMenu {
        Button("Copy TeX", systemImage: "doc.on.doc") { copy.copy(source, announcement: "TeX copied.") }
      }
  }
}
