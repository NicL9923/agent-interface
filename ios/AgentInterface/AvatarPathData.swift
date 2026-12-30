import SwiftUI

/// Every fixed SVG path the avatars draw apart from the shape outlines, copied from
/// src/components/Avatar.tsx. The raw value is the path string itself, so AvatarArtParityTests can
/// compare the set with the paths tests/avatars/avatar-art-parity.test.ts finds there. The outlines come
/// from AvatarCatalog.swift.
enum AvatarPathData: String, CaseIterable {
  case hatCrown = "M-20 -2 Q-21 -20 -10 -21 Q0 -16 10 -21 Q21 -20 20 -2Z"
  case hatBand = "M-20.3 -7 Q0 -3 20.3 -7 L20 -2 Q0 2 -20 -2Z"
  case hatBrim = "M-37 -4 Q-34 5 0 5 Q34 5 37 -4 Q38 -8 33 -6 Q0 2 -33 -6 Q-38 -8 -37 -4Z"
  case beanieDome = "M-22 -2 C-22 -20 -12 -24 0 -24 C12 -24 22 -20 22 -2Z"
  case beanieCuff = "M-24 -6 Q0 -10 24 -6 L23 2 Q0 -2 -23 2Z"
  case beanieRibs = "M-13 -5 V0 M-4 -6 V-1 M5 -6 V-1 M14 -5 V0"
  case crownBody = "M-20 0 L-23 -19 L-10 -9 L0 -23 L10 -9 L23 -19 L20 0Z"
  case crownBand = "M-20 0 Q0 3 20 0 L19 -5 Q0 -2 -19 -5Z"
  case headphonesOuterBand = "M-34 26 C-36 -18 36 -18 34 26"
  case headphonesInnerBand = "M-31 18 C-30 -12 30 -12 31 18"
  case sproutStem = "M0 1 Q-1 -9 0 -17"
  case sproutLeafLeft = "M0 -13 C-6 -24 -18 -23 -19 -14 C-13 -9 -4 -9 0 -13Z"
  case sproutLeafRight = "M0 -15 C6 -25 18 -24 19 -15 C13 -10 4 -10 0 -15Z"
  case antennaBase = "M-7 0 Q0 -4 7 0Z"
  case antennaStem = "M0 -1 V-19"
  case bowLeft = "M-2 -6 C-11 -16 -22 -14 -21 -5 C-20 3 -9 2 -2 -4Z"
  case bowRight = "M2 -6 C11 -16 22 -14 21 -5 C20 3 9 2 2 -4Z"
  case shadesLens = "M-13 -7 H13 Q14 7 6 9 H-6 Q-14 7 -13 -7Z"
  case shadesGlint = "M-8 -4 L-3 3 M-4 -4 L0 2"
  case monocleChain = "M12 4 Q16 15 11 25"
  case starLens = "M0 -14 L3.8 -4.8 L13.6 -4.4 L5.9 1.8 L8.5 11.4 L0 5.8 L-8.5 11.4 L-5.9 1.8 L-13.6 -4.4 L-3.8 -4.8Z"
  case sleepyEyeLower = "M-7.5 -1 C-7.5 6.2 7.5 6.2 7.5 -1Z"
  case sleepyEyeLid = "M-8.5 -1.5 H8.5"
  case catEye = "M-7.5 -2 Q1 -8.5 7.5 2 Q-1 8 -7.5 -2Z"
  case mouthSmile = "M-7 -1 Q0 6.5 7 -1"
  case mouthCat = "M-8 0 Q-4 5.5 0 0.5 Q4 5.5 8 0"
  case mouthMustache = "M0 -1 C-3 -4.5 -9 -4.5 -12 -0.5 C-14 2 -11 5 -7.5 3.5 C-4.5 2.2 -2 2 0 1 C2 2 4.5 2.2 7.5 3.5 C11 5 14 2 12 -0.5 C9 -4.5 3 -4.5 0 -1Z"
  case soft3dHighlight = "M24 26 Q35 15 52 17"
  case patternSplit = "M58 -6 L108 -6 L108 108 L40 108Z"
  case bang = "M42.5 21 Q50 12 57.5 21 L54.5 61 Q50 68 45.5 61Z"
  case spark = "M0 -10 L3.2 -3.2 L10 0 L3.2 3.2 L0 10 L-3.2 3.2 L-10 0 L-3.2 -3.2Z"
  case happyEye = "M-7 3 Q0 -8 7 3"
  case handle = "M8 8 L19 19"
  case lensGlint = "M-6 -3 Q-5 -6 -2 -7"
  case keyboard = "M-27 4 H27 L24 10 H-24Z"
  case pageLeft = "M0 -10 Q-12 -15 -24 -11 V7 Q-12 3 0 8Z"
  case pageRight = "M0 -10 Q12 -15 24 -11 V7 Q12 3 0 8Z"
  case textLines = "M-19 -6 Q-11 -9 -4 -6 M-19 -1 Q-11 -4 -4 -1 M4 -6 Q11 -9 19 -6 M4 -1 Q11 -4 19 -1"
  case spine = "M-25 8 Q-12 4 0 9 Q12 4 25 8"
  case eraser = "M-3.2 -22 H3.2 V-25.5 Q3.2 -27 0 -27 Q-3.2 -27 -3.2 -25.5Z"
  case tip = "M-3.2 0 L0 6 L3.2 0Z"

  /// The parsed path, built once.
  var path: Path { Self.parsed[self]! }
  private static let parsed = Dictionary(uniqueKeysWithValues: allCases.map { ($0, SVGPath.parse($0.rawValue)) })
}
