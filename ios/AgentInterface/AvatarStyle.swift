import Foundation

/// OKLCH color coordinates with hue `h` in radians, mirroring `OklchColor` in src/components/avatar-style.ts.
struct OklchColor: Equatable, Sendable {
  var l: Double
  var c: Double
  var h: Double
}

/// Motion personality parameters for both geometric rigs and wisp animations.
struct VibeConfig: Equatable, Sendable {
  var tempoScale: Double
  var amplitude: Double
  var still: Bool
}

/// A curated starter avatar shown in the picker.
struct AvatarPreset: Identifiable, Equatable, Sendable {
  var id: String
  var name: String
  var avatar: AvatarConfig
}

/// Pure, view-free style and color derivation engine for both geometric and wisp avatars.
/// Mirrors src/components/avatar-style.ts 1-to-1 in Double precision.
enum AvatarStyle {
  static let wispDarkInk = "#141413"
  static let wispLightInk = "#FAF9F5"
  private static let degToRad = Double.pi / 180

  /// Converts a `#RRGGBB` (or `#RGB`) hex string to OKLCH (hue in radians).
  static func oklchFromHex(_ hex: String) -> OklchColor? {
    guard let rgb = ColorMath.parseHex(hex, requireHash: true) else { return nil }
    let lab = OKLab.from(red: Double(rgb.r) / 255, green: Double(rgb.g) / 255, blue: Double(rgb.b) / 255)
    return OklchColor(
      l: lab.l,
      c: sqrt(lab.a * lab.a + lab.b * lab.b),
      h: atan2(lab.b, lab.a)
    )
  }

  /// Converts OKLCH (hue in radians) to uppercase `#RRGGBB`, fitting chroma cleanly into sRGB.
  static func hexFromOklch(_ l: Double, _ c: Double, _ h: Double) -> String {
    let lightness = ColorMath.clamp01(l)
    let fitted = OKLab.largestChromaInGamut(lightness: lightness, hue: h, upTo: max(0, c))
    let (rb, gb, bb) = OKLab.rgb(lightness: lightness, a: fitted * cos(h), b: fitted * sin(h))
    return String(format: "#%02X%02X%02X", rb, gb, bb)
  }

  /// WCAG 2.x relative luminance in [0, 1], or nil for an invalid hex color.
  static func relativeLuminance(_ hex: String) -> Double? {
    ColorMath.relativeLuminance(hex, requireHash: true)
  }

  /// WCAG contrast ratio between two hex colors, or nil if either is invalid.
  static func contrastRatio(_ aHex: String, _ bHex: String) -> Double? {
    guard let a = relativeLuminance(aHex), let b = relativeLuminance(bHex) else { return nil }
    return ColorMath.contrast(a, b)
  }

  /// Harmonious secondary color shifted in OKLCH hue and lightness for duotone gradients
  /// and clipped body patterns. Returns invalid inputs unchanged.
  static func deriveAccentColor(_ hex: String) -> String {
    guard let oklch = oklchFromHex(hex) else { return hex }
    let shiftL = oklch.l < 0.55 ? 0.12 : -0.12
    let nextL = min(0.88, max(0.22, oklch.l + shiftL))
    if oklch.c < 0.03 {
      return hexFromOklch(nextL, max(oklch.c, 0.015), 0.6)
    }
    let nextH = oklch.h + 34 * degToRad
    let nextC = min(max(oklch.c * 1.05, 0.06), 0.24)
    return hexFromOklch(nextL, nextC, nextH)
  }

  /// Brighter OKLCH tint for soft-3d specular highlight. Returns invalid inputs unchanged.
  static func deriveHighlightColor(_ hex: String) -> String {
    guard let oklch = oklchFromHex(hex) else { return hex }
    let nextL = min(0.97, oklch.l + max(0.12, (1 - oklch.l) * 0.36))
    let nextC = oklch.c * 0.72
    return hexFromOklch(nextL, nextC, oklch.h)
  }

  /// Deeper OKLCH shade for soft-3d rim shadows and ink outlines. Returns invalid inputs unchanged.
  static func deriveShadowColor(_ hex: String) -> String {
    guard let oklch = oklchFromHex(hex) else { return hex }
    let nextL = max(0.14, oklch.l - max(0.14, oklch.l * 0.32))
    let nextC = oklch.c * 0.88
    let nextH = oklch.c < 0.02 ? oklch.h : oklch.h - 8 * degToRad
    return hexFromOklch(nextL, nextC, nextH)
  }

  /// High-contrast crisp ink for wisp strokes: Anthropic charcoal `#141413` vs warm ivory `#FAF9F5`.
  /// On light surfaces, chooses the higher WCAG contrast against the pebble color.
  /// On dark surfaces, prefers warm ivory `#FAF9F5` so overhanging tails stay crisp unless the pebble
  /// itself is very pale (`luminance > 0.58`), in which case charcoal `#141413` is kept.
  static func defaultWispInk(_ hex: String, darkSurface: Bool = false) -> String {
    guard let lum = relativeLuminance(hex) else { return darkSurface ? wispLightInk : wispDarkInk }
    if darkSurface {
      return lum > 0.58 ? wispDarkInk : wispLightInk
    }
    let darkLum = relativeLuminance(wispDarkInk)!
    let lightLum = relativeLuminance(wispLightInk)!
    let darkScore = ColorMath.contrast(lum, darkLum)
    let lightScore = ColorMath.contrast(lum, lightLum)
    return darkScore >= lightScore ? wispDarkInk : wispLightInk
  }

  /// Effective headwear, honoring legacy `accessory == .hat` when `headwear` is absent.
  static func effectiveHeadwear(_ avatar: AvatarConfig) -> AvatarHeadwear {
    avatar.headwear ?? (avatar.accessory == .hat ? .hat : .plain)
  }

  /// Effective eyewear, honoring legacy `accessory == .glasses` when `eyewear` is absent.
  static func effectiveEyewear(_ avatar: AvatarConfig) -> AvatarEyewear {
    avatar.eyewear ?? (avatar.accessory == .glasses ? .glasses : .plain)
  }

  /// Maps layered headwear/eyewear back to the legacy `accessory` field for older clients.
  static func legacyAccessory(headwear: AvatarHeadwear?, eyewear: AvatarEyewear?)
    -> AvatarAccessory
  {
    if headwear == .hat { return .hat }
    if eyewear == .glasses { return .glasses }
    return .plain
  }

  /// Motion personality parameters for both geometric rigs and wisp animations.
  static func vibeConfig(_ vibe: AvatarVibe?) -> VibeConfig {
    switch vibe ?? .lively {
    case .calm: return VibeConfig(tempoScale: 0.72, amplitude: 0.65, still: false)
    case .energetic: return VibeConfig(tempoScale: 1.28, amplitude: 1.28, still: false)
    case .still: return VibeConfig(tempoScale: 0, amplitude: 0, still: true)
    default: return VibeConfig(tempoScale: 1, amplitude: 1, still: false)
    }
  }

  /// Curated starter avatars: 4 whimsical wisps and 4 expressive characters.
  static let avatarPresets: [AvatarPreset] = [
    AvatarPreset(
      id: "duet-loop",
      name: "Duet Loop",
      avatar: AvatarConfig.wisp(
        variant: .loop,
        color: "#D97757",
        strokeStyle: .smooth,
        coreStyle: .solid,
        seed: 12,
        eyes: .plain,
        vibe: .lively
      )
    ),
    AvatarPreset(
      id: "starlight-orbit",
      name: "Starlight Orbit",
      avatar: AvatarConfig.wisp(
        variant: .orbit,
        color: "#5B6CFF",
        inkColor: "#FAF9F5",
        strokeStyle: .smooth,
        coreStyle: .soft,
        seed: 42,
        eyes: .spark,
        vibe: .calm
      )
    ),
    AvatarPreset(
      id: "paper-ribbon",
      name: "Paper Ribbon",
      avatar: AvatarConfig.wisp(
        variant: .ribbon,
        color: "#E8A84C",
        strokeStyle: .sketch,
        coreStyle: .ring,
        seed: 73,
        eyes: .dots,
        vibe: .lively
      )
    ),
    AvatarPreset(
      id: "forest-spirit",
      name: "Forest Spirit",
      avatar: AvatarConfig.wisp(
        variant: .spirit,
        color: "#34A87C",
        strokeStyle: .tapered,
        coreStyle: .soft,
        seed: 88,
        eyes: .oval,
        vibe: .energetic
      )
    ),
    AvatarPreset(
      id: "space-ranger",
      name: "Space Ranger",
      avatar: AvatarConfig(
        mode: .geometric,
        shape: .rocket,
        color: "#1084FE",
        eyes: .visor,
        accessory: .plain,
        finish: .soft3D,
        pattern: .stripes,
        mouth: .smile,
        headwear: .antenna,
        eyewear: .plain,
        flair: .sparkles,
        vibe: .energetic
      )
    ),
    AvatarPreset(
      id: "cozy-cat",
      name: "Cozy Cat",
      avatar: AvatarConfig(
        mode: .geometric,
        shape: .cat,
        color: "#FF9800",
        eyes: .cat,
        accessory: .plain,
        finish: .duotone,
        pattern: .blush,
        mouth: .cat,
        headwear: .beanie,
        eyewear: .plain,
        flair: .plain,
        vibe: .calm
      )
    ),
    AvatarPreset(
      id: "retro-bot",
      name: "Retro Bot",
      avatar: AvatarConfig(
        mode: .geometric,
        shape: .squircle,
        color: "#9159FE",
        eyes: .pixel,
        accessory: .glasses,
        finish: .ink,
        pattern: .belly,
        mouth: .o,
        headwear: .headphones,
        eyewear: .glasses,
        flair: .loop,
        vibe: .lively
      )
    ),
    AvatarPreset(
      id: "sunny-sprout",
      name: "Sunny Sprout",
      avatar: AvatarConfig(
        mode: .geometric,
        shape: .pebble,
        color: "#00BCA6",
        eyes: .spark,
        accessory: .plain,
        finish: .grain,
        pattern: .spots,
        mouth: .smile,
        headwear: .sprout,
        eyewear: .plain,
        flair: .haloRing,
        vibe: .lively
      )
    ),
  ]

  static let randomPalette: [String] = [
    "#D97757",
    "#1084FE",
    "#00BCA6",
    "#FF6700",
    "#9159FE",
    "#FF309B",
    "#34A87C",
    "#E8A84C",
    "#5B6CFF",
    "#FF263C",
    "#4E9F7F",
    "#C86D8E",
  ]

  private static let activeVibes: [AvatarVibe] = [.calm, .lively, .energetic]
  private static let nonSeasonalShapes: [AvatarShape] = AvatarCatalog.groups
    .filter { $0.id != "seasonal" }
    .flatMap(\.shapes)
  private static let visibleEyes: [AvatarEyes] = AvatarEyes.all.filter { $0 != .none }
  private static let wearableHeadwear: [AvatarHeadwear] = AvatarHeadwear.all.filter {
    $0 != .plain
  }
  private static let wearableEyewear: [AvatarEyewear] = AvatarEyewear.all.filter { $0 != .plain }
  private static let visibleFlairs: [AvatarFlair] = AvatarFlair.all.filter { $0 != .plain }

  private static func pick<T>(_ items: [T], using rand: () -> Double) -> T {
    let index = min(items.count - 1, Int(floor(ColorMath.clamp01(rand()) * Double(items.count))))
    return items[index]
  }

  /// Deterministic-when-seeded generator for the "Surprise me" picker button.
  static func randomAvatar(
    mode: AvatarMode,
    using rand: () -> Double = { Double.random(in: 0..<1) }
  ) -> AvatarConfig {
    if mode == .wisp {
      let seed = min(999, Int(floor(ColorMath.clamp01(rand()) * 1000)))
      return AvatarConfig.wisp(
        variant: pick(WispVariant.all, using: rand),
        color: pick(randomPalette, using: rand),
        strokeStyle: pick(WispStrokeStyle.all, using: rand),
        coreStyle: pick(WispCoreStyle.all, using: rand),
        seed: seed,
        eyes: pick(WispEyes.all, using: rand),
        vibe: pick(activeVibes, using: rand)
      )
    }
    let headwear: AvatarHeadwear = rand() < 0.45 ? .plain : pick(wearableHeadwear, using: rand)
    let eyewear: AvatarEyewear = rand() < 0.6 ? .plain : pick(wearableEyewear, using: rand)
    let flair: AvatarFlair = rand() < 0.55 ? .plain : pick(visibleFlairs, using: rand)
    return AvatarConfig(
      mode: .geometric,
      shape: pick(nonSeasonalShapes, using: rand),
      color: pick(randomPalette, using: rand),
      eyes: pick(visibleEyes, using: rand),
      accessory: legacyAccessory(headwear: headwear, eyewear: eyewear),
      finish: pick(AvatarFinish.all, using: rand),
      pattern: pick(AvatarPattern.all, using: rand),
      mouth: pick(AvatarMouth.all, using: rand),
      headwear: headwear,
      eyewear: eyewear,
      flair: flair,
      vibe: pick(activeVibes, using: rand)
    )
  }
}
