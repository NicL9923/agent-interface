import Foundation

/// Shared sRGB hex parsing, WCAG 2.x luminance and contrast, and Björn Ottosson's OKLab color math.
enum ColorMath {
  /// Parses `#RGB` or `#RRGGBB` into 8-bit RGB channels.
  /// When `requireHash` is true, a leading `#` and strictly ASCII hex digits are required.
  /// When false, leading and trailing `#` characters are trimmed to accept bare 3- or 6-digit hex strings.
  static func parseHex(_ color: String, requireHash: Bool = true) -> (r: Int, g: Int, b: Int)? {
    var digits: String
    if requireHash {
      guard color.hasPrefix("#") else { return nil }
      digits = String(color.dropFirst())
      guard digits.count == 3 || digits.count == 6,
        digits.allSatisfy({ $0.isASCII && $0.isHexDigit })
      else { return nil }
      if digits.count == 3 {
        digits = digits.map { "\($0)\($0)" }.joined()
      }
    } else {
      digits = color.trimmingCharacters(in: CharacterSet(charactersIn: "#"))
      if digits.count == 3 {
        digits = digits.map { "\($0)\($0)" }.joined()
      }
      guard digits.count == 6 else { return nil }
    }
    guard let value = Int(digits, radix: 16) else { return nil }
    return ((value >> 16) & 255, (value >> 8) & 255, value & 255)
  }

  static func clamp01(_ value: Double) -> Double {
    min(max(value, 0), 1)
  }

  static func linear(_ c: Double) -> Double {
    c <= 0.04045 ? c / 12.92 : pow((c + 0.055) / 1.055, 2.4)
  }

  static func encoded(_ c: Double) -> Double {
    c <= 0.0031308 ? 12.92 * c : 1.055 * pow(c, 1.0 / 2.4) - 0.055
  }

  /// WCAG 2.x relative luminance in [0, 1] from 8-bit sRGB channels.
  static func relativeLuminance(r: Int, g: Int, b: Int) -> Double {
    0.2126 * linear(Double(r) / 255)
      + 0.7152 * linear(Double(g) / 255)
      + 0.0722 * linear(Double(b) / 255)
  }

  /// WCAG 2.x relative luminance in [0, 1], or nil for an invalid hex color.
  static func relativeLuminance(_ hex: String, requireHash: Bool = true) -> Double? {
    guard let rgb = parseHex(hex, requireHash: requireHash) else { return nil }
    return relativeLuminance(r: rgb.r, g: rgb.g, b: rgb.b)
  }

  /// WCAG contrast ratio between two relative luminances.
  static func contrast(_ a: Double, _ b: Double) -> Double {
    (max(a, b) + 0.05) / (min(a, b) + 0.05)
  }
}

/// Björn Ottosson's OKLab, over sRGB.
enum OKLab {
  struct Value { var l: Double; var a: Double; var b: Double }

  static func from(red: Double, green: Double, blue: Double) -> Value {
    let r = ColorMath.linear(red), g = ColorMath.linear(green), b = ColorMath.linear(blue)
    let l = cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
    let m = cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
    let s = cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
    return Value(
      l: 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
      a: 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
      b: 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s
    )
  }

  /// Linear sRGB channels, which fall outside 0...1 for a color sRGB cannot show.
  static func linearRGB(lightness: Double, a: Double, b: Double) -> (Double, Double, Double) {
    let lRoot = lightness + 0.3963377774 * a + 0.2158037573 * b
    let mRoot = lightness - 0.1055613458 * a - 0.0638541728 * b
    let sRoot = lightness - 0.0894841775 * a - 1.291485548 * b
    let l = lRoot * lRoot * lRoot
    let m = mRoot * mRoot * mRoot
    let s = sRoot * sRoot * sRoot
    return (
      4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
      -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
      -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s
    )
  }

  static func inGamut(lightness: Double, a: Double, b: Double) -> Bool {
    let (r, g, bl) = linearRGB(lightness: lightness, a: a, b: b)
    return r >= -1e-6 && r <= 1 + 1e-6
      && g >= -1e-6 && g <= 1 + 1e-6
      && bl >= -1e-6 && bl <= 1 + 1e-6
  }

  /// The most chroma, at most `chroma`, that sRGB shows at this lightness and hue.
  static func largestChromaInGamut(lightness: Double, hue: Double, upTo chroma: Double) -> Double {
    if chroma <= 0 { return 0 }
    if inGamut(lightness: lightness, a: chroma * cos(hue), b: chroma * sin(hue)) { return chroma }
    var low = 0.0, high = chroma
    for _ in 0..<40 {
      let middle = (low + high) / 2
      if inGamut(lightness: lightness, a: middle * cos(hue), b: middle * sin(hue)) {
        low = middle
      } else {
        high = middle
      }
    }
    return low
  }

  static func rgb(lightness: Double, a: Double, b: Double) -> (Int, Int, Int) {
    let (r, g, bl) = linearRGB(lightness: lightness, a: a, b: b)
    func byte(_ c: Double) -> Int {
      Int((ColorMath.encoded(ColorMath.clamp01(c)) * 255).rounded(.toNearestOrAwayFromZero))
    }
    return (byte(r), byte(g), byte(bl))
  }
}
