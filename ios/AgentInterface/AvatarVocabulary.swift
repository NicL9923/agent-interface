import Foundation

/// A name the server owns, such as an avatar shape. It is a struct rather than a closed enum so
/// a value this app version has never seen decodes, draws with the fallback art, and encodes back
/// unchanged. The app must not drop or rewrite what it does not know when it saves settings.
/// The known names are static members: `.blob` compiles, a misspelled `.bolb` does not.
protocol OpenVocabulary: RawRepresentable, Hashable, Codable, Sendable where RawValue == String {
  init(rawValue: String)
}
extension OpenVocabulary {
  init(from decoder: Decoder) throws {
    self.init(rawValue: try decoder.singleValueContainer().decode(String.self))
  }
  func encode(to encoder: Encoder) throws {
    var container = encoder.singleValueContainer()
    try container.encode(rawValue)
  }
}

/// How an avatar is drawn: a character (geometric silhouette), a whimsical wisp, or an uploaded portrait.
/// Retired mascots decode as characters; see `AvatarConfig.init(from:)`.
struct AvatarMode: OpenVocabulary {
  let rawValue: String
  init(rawValue: String) { self.rawValue = rawValue }
  static let geometric = Self(rawValue: "geometric")
  static let wisp = Self(rawValue: "wisp")
  static let portrait = Self(rawValue: "portrait")
  static let all: [AvatarMode] = [.geometric, .wisp, .portrait]
}

/// An avatar silhouette, like `avatarShapes` in src/shared/types.ts. The named shapes and their
/// art are generated into AvatarCatalog.swift.
struct AvatarShape: OpenVocabulary {
  let rawValue: String
  init(rawValue: String) { self.rawValue = rawValue }
  /// Every shape in picker order, group by group.
  static let all: [AvatarShape] = AvatarCatalog.groups.flatMap(\.shapes)
  /// The outline and face this shape draws with. One from newer data than this build draws as the blob.
  var art: AvatarCatalog.Art { AvatarCatalog.art[self] ?? AvatarCatalog.art[.blob]! }
  /// The name under its picker tile, and what VoiceOver calls it.
  var label: String { AvatarCatalog.labels[self] ?? rawValue.capitalized }
}

struct AvatarEyes: OpenVocabulary {
  let rawValue: String
  init(rawValue: String) { self.rawValue = rawValue }
  static let round = Self(rawValue: "round")
  static let oval = Self(rawValue: "oval")
  static let visor = Self(rawValue: "visor")
  static let spark = Self(rawValue: "spark")
  static let dots = Self(rawValue: "dots")
  static let sleepy = Self(rawValue: "sleepy")
  static let cat = Self(rawValue: "cat")
  static let pixel = Self(rawValue: "pixel")
  static let cyclops = Self(rawValue: "cyclops")
  static let none = Self(rawValue: "none")
  /// Alias for `AvatarEyes.none` safe to use in `AvatarEyes?` contexts where `.none` means `nil`.
  static let plain = none
  /// In picker order, matching `["oval", ...avatarEyes.filter(e => e !== "oval")]`.
  static let all: [AvatarEyes] = [
    .oval, .round, .visor, .spark, .dots, .sleepy, .cat, .pixel, .cyclops, .none,
  ]
}

struct AvatarAccessory: OpenVocabulary {
  let rawValue: String
  init(rawValue: String) { self.rawValue = rawValue }
  /// No accessory. Not named `none`, which would read as the optional's nil.
  static let plain = Self(rawValue: "none")
  static let hat = Self(rawValue: "hat")
  static let glasses = Self(rawValue: "glasses")
  static let all: [AvatarAccessory] = [.plain, .hat, .glasses]
}

struct AvatarFinish: OpenVocabulary {
  let rawValue: String
  init(rawValue: String) { self.rawValue = rawValue }
  static let flat = Self(rawValue: "flat")
  static let duotone = Self(rawValue: "duotone")
  static let soft3D = Self(rawValue: "soft-3d")
  static let ink = Self(rawValue: "ink")
  static let grain = Self(rawValue: "grain")
  static let all: [AvatarFinish] = [.flat, .duotone, .soft3D, .ink, .grain]
}

struct AvatarPattern: OpenVocabulary {
  let rawValue: String
  init(rawValue: String) { self.rawValue = rawValue }
  static let plain = Self(rawValue: "none")
  static let belly = Self(rawValue: "belly")
  static let stripes = Self(rawValue: "stripes")
  static let spots = Self(rawValue: "spots")
  static let split = Self(rawValue: "split")
  static let blush = Self(rawValue: "blush")
  static let all: [AvatarPattern] = [.plain, .belly, .stripes, .spots, .split, .blush]
}

struct AvatarMouth: OpenVocabulary {
  let rawValue: String
  init(rawValue: String) { self.rawValue = rawValue }
  static let plain = Self(rawValue: "none")
  static let smile = Self(rawValue: "smile")
  static let cat = Self(rawValue: "cat")
  static let o = Self(rawValue: "o")
  static let mustache = Self(rawValue: "mustache")
  static let all: [AvatarMouth] = [.plain, .smile, .cat, .o, .mustache]
}

struct AvatarHeadwear: OpenVocabulary {
  let rawValue: String
  init(rawValue: String) { self.rawValue = rawValue }
  static let plain = Self(rawValue: "none")
  static let hat = Self(rawValue: "hat")
  static let beanie = Self(rawValue: "beanie")
  static let crown = Self(rawValue: "crown")
  static let headphones = Self(rawValue: "headphones")
  static let sprout = Self(rawValue: "sprout")
  static let halo = Self(rawValue: "halo")
  static let antenna = Self(rawValue: "antenna")
  static let bow = Self(rawValue: "bow")
  static let all: [AvatarHeadwear] = [
    .plain, .hat, .beanie, .crown, .headphones, .sprout, .halo, .antenna, .bow,
  ]
}

struct AvatarEyewear: OpenVocabulary {
  let rawValue: String
  init(rawValue: String) { self.rawValue = rawValue }
  static let plain = Self(rawValue: "none")
  static let glasses = Self(rawValue: "glasses")
  static let shades = Self(rawValue: "shades")
  static let monocle = Self(rawValue: "monocle")
  static let starGlasses = Self(rawValue: "star-glasses")
  static let all: [AvatarEyewear] = [.plain, .glasses, .shades, .monocle, .starGlasses]
}

struct AvatarFlair: OpenVocabulary {
  let rawValue: String
  init(rawValue: String) { self.rawValue = rawValue }
  static let plain = Self(rawValue: "none")
  static let loop = Self(rawValue: "loop")
  static let sparkles = Self(rawValue: "sparkles")
  static let haloRing = Self(rawValue: "halo-ring")
  static let all: [AvatarFlair] = [.plain, .loop, .sparkles, .haloRing]
}

struct AvatarVibe: OpenVocabulary {
  let rawValue: String
  init(rawValue: String) { self.rawValue = rawValue }
  static let calm = Self(rawValue: "calm")
  static let lively = Self(rawValue: "lively")
  static let energetic = Self(rawValue: "energetic")
  static let still = Self(rawValue: "still")
  static let all: [AvatarVibe] = [.calm, .lively, .energetic, .still]
}

struct WispVariant: OpenVocabulary {
  let rawValue: String
  init(rawValue: String) { self.rawValue = rawValue }
  static let loop = Self(rawValue: "loop")
  static let orbit = Self(rawValue: "orbit")
  static let ribbon = Self(rawValue: "ribbon")
  static let scribble = Self(rawValue: "scribble")
  static let spirit = Self(rawValue: "spirit")
  static let thread = Self(rawValue: "thread")
  static let all: [WispVariant] = [.loop, .orbit, .ribbon, .scribble, .spirit, .thread]
}

struct WispStrokeStyle: OpenVocabulary {
  let rawValue: String
  init(rawValue: String) { self.rawValue = rawValue }
  static let smooth = Self(rawValue: "smooth")
  static let tapered = Self(rawValue: "tapered")
  static let sketch = Self(rawValue: "sketch")
  static let dotted = Self(rawValue: "dotted")
  static let all: [WispStrokeStyle] = [.smooth, .tapered, .sketch, .dotted]
}

struct WispCoreStyle: OpenVocabulary {
  let rawValue: String
  init(rawValue: String) { self.rawValue = rawValue }
  static let solid = Self(rawValue: "solid")
  static let soft = Self(rawValue: "soft")
  static let ring = Self(rawValue: "ring")
  static let plain = Self(rawValue: "none")
  static let all: [WispCoreStyle] = [.solid, .soft, .ring, .plain]
}

struct WispEyes: OpenVocabulary {
  let rawValue: String
  init(rawValue: String) { self.rawValue = rawValue }
  static let plain = Self(rawValue: "none")
  static let dots = Self(rawValue: "dots")
  static let oval = Self(rawValue: "oval")
  static let spark = Self(rawValue: "spark")
  static let all: [WispEyes] = [.plain, .dots, .oval, .spark]
}
