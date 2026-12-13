import CoreGraphics
import Foundation

/// Elastic spring squash-and-stretch plus hop for tap-to-boop interactions.
struct AvatarBoopScale: Equatable, Sendable {
  var scaleX: Double
  var scaleY: Double
  var lift: Double
}

extension AvatarMotion {
  /// Scales a motion plan's continuous loop tempo according to the avatar's motion vibe.
  static func vibeTempo(_ tempo: Double, vibe: AvatarVibe?) -> Double {
    tempo * AvatarStyle.vibeConfig(vibe).tempoScale
  }

  /// Modulates a computed pose according to the avatar's motion vibe. `still` freezes at restingPose;
  /// `lively` (or nil) returns the pose unchanged. Full face tumbles (`pitch`) and blinks stay crisp.
  static func applyVibePose(_ pose: Pose, vibe: AvatarVibe?) -> Pose {
    let cfg = AvatarStyle.vibeConfig(vibe)
    if cfg.still { return restingPose }
    let a = cfg.amplitude
    if a == 1 { return pose }
    var next = pose
    next.yaw = pose.yaw * a
    next.lift = pose.lift * a
    next.shiftX = pose.shiftX * a
    next.roll = pose.roll * a
    next.scaleX = 1 + (pose.scaleX - 1) * a
    next.scaleY = 1 + (pose.scaleY - 1) * a
    next.gazeX = clamp(pose.gazeX * a, -1.2, 1.2)
    next.gazeY = clamp(pose.gazeY * a, -1.2, 1.2)
    next.symbolTilt = pose.symbolTilt * a
    next.eyeScale = 1 + (pose.eyeScale - 1) * a
    return next
  }

  /// Elastic spring squash-and-stretch plus hop for tap-to-boop interactions (`boopAge` in seconds).
  /// Returns neutral `(scaleX: 1, scaleY: 1, lift: 0)` outside `[0, 0.65)`.
  static func boopScale(_ boopAge: Double?) -> AvatarBoopScale {
    guard let age = boopAge, age.isFinite, age >= 0, age < 0.65 else {
      return AvatarBoopScale(scaleX: 1, scaleY: 1, lift: 0)
    }
    let decay = exp(-age * 7)
    let osc = sin(age * 24) * decay
    let hop = age < 0.38 ? sin(Double.pi * age / 0.38) * exp(-age * 3) : 0
    return AvatarBoopScale(
      scaleX: 1 + 0.14 * osc,
      scaleY: 1 - 0.12 * osc,
      lift: -6 * hop
    )
  }
}

/// A 2D point in the wisp's 0...100 (or flair's -8...108) coordinate space.
struct WispPoint: Equatable, Sendable {
  var x: Double
  var y: Double
  var cgPoint: CGPoint { CGPoint(x: x, y: y) }
}

/// One cubic Bezier segment with two control points and an endpoint.
struct WispCubic: Equatable, Sendable {
  var c1: WispPoint
  var c2: WispPoint
  var to: WispPoint
}

/// A piecewise cubic Bezier path, open or closed.
struct WispCubicPath: Equatable, Sendable {
  var start: WispPoint
  var segments: [WispCubic]
  var closed: Bool
}

/// Visual shape for a wisp spark particle.
enum WispSparkKind: String, Equatable, Sendable, Codable {
  case dot
  case star
}

/// One calligraphic or dashed stroke in a wisp or character flair frame.
struct WispStroke: Equatable, Sendable {
  var points: [WispPoint]
  var cubic: WispCubicPath? = nil
  var width: Double
  var opacity: Double
  var dashed: Bool = false
  var dash: [Double]? = nil
  var taper: Bool = false
  var closed: Bool = false
  var back: Bool = false
}

/// A floating accent spark in a wisp or character flair frame.
struct WispSpark: Equatable, Sendable {
  var x: Double
  var y: Double
  var r: Double
  var opacity: Double
  var kind: WispSparkKind = .dot
}

/// The central organic pebble core of a wisp avatar.
struct WispCore: Equatable, Sendable {
  var cx: Double
  var cy: Double
  var rx: Double
  var ry: Double
  var rotation: Double
  var opacity: Double
  var contour: WispCubicPath
}

/// Eye placement and expression offsets for a wisp avatar with eyes enabled.
struct WispEyeOffset: Equatable, Sendable {
  var x: Double
  var y: Double
  var scale: Double
  var blink: Double
  var happy: Double
}

/// Complete deterministic vector frame for rendering a wisp avatar in SwiftUI Canvas.
struct WispFrame: Equatable, Sendable {
  var core: WispCore
  var backStrokes: [WispStroke]
  var frontStrokes: [WispStroke]
  var sparks: [WispSpark]
  var eyeOffset: WispEyeOffset
  var shakeX: Double
}

/// Pure deterministic vector engine for Claude Duet-style wispy avatars and character flairs.
/// Mirrors src/components/avatar-wisp.ts 1-to-1 in Double precision.
enum AvatarWisp {
  private static let tau = AvatarMotion.tau
  private static let pebbleCx = 50.5
  private static let pebbleCy = 50.5
  private static let pebbleBaseRx = 33.5
  private static let pebbleBaseRy = 34.0
  private static let baseStrokeWidth = 5.0
  private static let taperTipFraction = 0.12

  private static func clamp(_ value: Double, _ minValue: Double, _ maxValue: Double) -> Double {
    min(max(value, minValue), maxValue)
  }

  /// Deterministic hash in [0, 1) keyed by integer seed and feature index.
  static func wispHash(_ seed: Int, _ index: Int) -> Double {
    let x = sin(Double(seed) * 12.9898 + Double(index) * 78.233 + 37.719) * 43758.5453
    return x - floor(x)
  }

  /// Rotates a point `(x, y)` around `(cx, cy)` by `angle` radians.
  private static func rotatePoint(
    _ x: Double, _ y: Double, angle: Double, cx: Double = 50, cy: Double = 50
  ) -> WispPoint {
    let c = cos(angle)
    let s = sin(angle)
    let dx = x - cx
    let dy = y - cy
    return WispPoint(x: cx + dx * c - dy * s, y: cy + dx * s + dy * c)
  }

  /// Unit left-normal from a tangent vector with optional chord fallback.
  private static func tangentNormal(
    _ tx: Double, _ ty: Double, fallbackTx: Double = 0, fallbackTy: Double = 0
  ) -> (Double, Double) {
    let len = hypot(tx, ty)
    if len >= 1e-6 { return (-ty / len, tx / len) }
    let fLen = hypot(fallbackTx, fallbackTy)
    if fLen >= 1e-6 { return (-fallbackTy / fLen, fallbackTx / fLen) }
    return (0, -1)
  }

  /// Unit left-normal at vertex `index` of a polyline.
  private static func polylineNormal(_ points: [WispPoint], index: Int) -> (Double, Double) {
    let prev = points[max(0, index - 1)]
    let next = points[min(points.count - 1, index + 1)]
    return tangentNormal(next.x - prev.x, next.y - prev.y)
  }

  /// Applies a point transform uniformly to a cubic Bezier path.
  private static func transformCubicPath(
    _ path: WispCubicPath, _ fn: (WispPoint) -> WispPoint
  ) -> WispCubicPath {
    WispCubicPath(
      start: fn(path.start),
      segments: path.segments.map { seg in
        WispCubic(c1: fn(seg.c1), c2: fn(seg.c2), to: fn(seg.to))
      },
      closed: path.closed
    )
  }

  /// Samples points evenly in parameter `u` along each segment of a cubic Bezier path.
  static func sampleCubicPath(_ path: WispCubicPath, samplesPerSegment: Int = 12) -> [WispPoint] {
    let steps = max(1, samplesPerSegment)
    var out: [WispPoint] = [path.start]
    out.reserveCapacity(1 + path.segments.count * steps)
    var prev = path.start
    for seg in path.segments {
      let x0 = prev.x
      let y0 = prev.y
      let c1x = seg.c1.x
      let c1y = seg.c1.y
      let c2x = seg.c2.x
      let c2y = seg.c2.y
      let x3 = seg.to.x
      let y3 = seg.to.y
      for s in 1...steps {
        let u = Double(s) / Double(steps)
        let v = 1 - u
        let a = v * v * v
        let b = 3 * v * v * u
        let c = 3 * v * u * u
        let d = u * u * u
        out.append(
          WispPoint(
            x: a * x0 + b * c1x + c * c2x + d * x3,
            y: a * y0 + b * c1y + c * c2y + d * y3
          )
        )
      }
      prev = seg.to
    }
    return out
  }

  /// Converts a cubic Bezier path to a compact SVG path string with 2-decimal coordinates.
  static func cubicPathToSvgPath(_ path: WispCubicPath) -> String {
    func fmt(_ v: Double) -> String { String(format: "%.2f", v) }
    var out = "M\(fmt(path.start.x)) \(fmt(path.start.y))"
    for seg in path.segments {
      out +=
        " C\(fmt(seg.c1.x)) \(fmt(seg.c1.y)) \(fmt(seg.c2.x)) \(fmt(seg.c2.y)) \(fmt(seg.to.x)) \(fmt(seg.to.y))"
    }
    return path.closed ? "\(out) Z" : out
  }

  /// Generates an exact closed calligraphic polygon that keeps full confident width through the
  /// middle 76% of total arc length and tapers smoothly only on the outermost 12% at each tip,
  /// clamping inside offsets by local curvature radius so tight cursive loops never bowtie.
  static func taperedRibbonPolygon(_ points: [WispPoint], maxWidth: Double) -> [WispPoint] {
    let n = points.count
    guard n >= 2, maxWidth.isFinite, maxWidth > 0 else { return [] }
    var dists: [Double] = [0]
    dists.reserveCapacity(n)
    var total = 0.0
    for i in 1..<n {
      total += hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y)
      dists.append(total)
    }
    var left: [WispPoint] = []
    var right: [WispPoint] = []
    left.reserveCapacity(n)
    right.reserveCapacity(n)
    for i in 0..<n {
      let u = total > 1e-6 ? dists[i] / total : Double(i) / Double(n - 1)
      let (nx, ny) = polylineNormal(points, index: i)
      let profile: Double
      if i == 0 || i == n - 1 {
        profile = 0
      } else {
        let edge = min(u, 1 - u)
        profile =
          edge >= taperTipFraction
          ? 1
          : sin((Double.pi * 0.5 * edge) / taperTipFraction)
      }
      let hw = maxWidth * 0.5 * profile
      var hwLeft = hw
      var hwRight = hw
      if i > 0, i < n - 1, hw > 0 {
        let v1x = points[i].x - points[i - 1].x
        let v1y = points[i].y - points[i - 1].y
        let v2x = points[i + 1].x - points[i].x
        let v2y = points[i + 1].y - points[i].y
        let l1 = hypot(v1x, v1y)
        let l2 = hypot(v2x, v2y)
        let ds = 0.5 * (l1 + l2)
        if l1 >= 1e-6, l2 >= 1e-6 {
          let cross = v1x * v2y - v1y * v2x
          let dot = v1x * v2x + v1y * v2y
          let turn = atan2(cross, dot)
          let absTurn = abs(turn)
          if absTurn > 1e-4 {
            let maxInside = (ds / absTurn) * 0.85
            if cross > 0 {
              hwLeft = min(hw, maxInside)
            } else if cross < 0 {
              hwRight = min(hw, maxInside)
            }
          }
        }
      }
      let p = points[i]
      left.append(WispPoint(x: p.x + nx * hwLeft, y: p.y + ny * hwLeft))
      right.append(WispPoint(x: p.x - nx * hwRight, y: p.y - ny * hwRight))
    }
    return left + right.reversed()
  }

  /// Converts a list of points to a compact SVG path string with 2-decimal coordinates.
  static func pointsToSvgPath(_ points: [WispPoint], closed: Bool = false) -> String {
    guard let first = points.first else { return "" }
    func fmt(_ v: Double) -> String { String(format: "%.2f", v) }
    var out = "M\(fmt(first.x)) \(fmt(first.y))"
    for p in points.dropFirst() {
      out += " L\(fmt(p.x)) \(fmt(p.y))"
    }
    return closed ? "\(out) Z" : out
  }

  /// Gentle ±0.9u organic drift envelope tapering to zero at endpoints.
  private static func sketchDrift(_ u: Double, phase: Double) -> Double {
    let env = sin(Double.pi * u)
    return (0.65 * sin(u * Double.pi * 3.5 + phase) + 0.25 * cos(u * Double.pi * 7 + phase * 1.7))
      * env
  }

  /// Builds a subtle hand-drawn secondary pass offset perpendicular to a spine polyline,
  /// tapering back to zero at the endpoints for `strokeStyle == .sketch`.
  static func sketchEchoPoints(_ points: [WispPoint], seed: Int) -> [WispPoint] {
    let n = points.count
    if n == 0 { return [] }
    if n == 1 { return [points[0]] }
    let phase = wispHash(seed, 19) * tau
    var out: [WispPoint] = []
    out.reserveCapacity(n)
    for i in 0..<n {
      let u = Double(i) / Double(n - 1)
      let (nx, ny) = polylineNormal(points, index: i)
      let offset = sketchDrift(u, phase: phase)
      out.append(WispPoint(x: points[i].x + nx * offset, y: points[i].y + ny * offset))
    }
    return out
  }

  /// Builds a subtle hand-drawn secondary cubic Bezier pass for `strokeStyle == .sketch`,
  /// keeping endpoints anchored and drifting gently (±0.9u) through the interior.
  private static func sketchEchoCubic(_ path: WispCubicPath, seed: Int) -> WispCubicPath {
    let m = path.segments.count
    if m == 0 { return path }
    let phase = wispHash(seed, 19) * tau
    var anchors: [WispPoint] = [path.start]
    anchors.reserveCapacity(m + 1)
    for seg in path.segments { anchors.append(seg.to) }
    var anchorShifts: [(Double, Double)] = []
    anchorShifts.reserveCapacity(m + 1)
    for k in 0...m {
      if k == 0 || k == m {
        anchorShifts.append((0, 0))
      } else {
        let (nx, ny) = polylineNormal(anchors, index: k)
        let d = sketchDrift(Double(k) / Double(m), phase: phase)
        anchorShifts.append((nx * d, ny * d))
      }
    }
    var segments: [WispCubic] = []
    segments.reserveCapacity(m)
    for (k, seg) in path.segments.enumerated() {
      let p0 = anchors[k]
      let p1 = anchors[k + 1]
      let chordX = p1.x - p0.x
      let chordY = p1.y - p0.y
      let (n1x, n1y) = tangentNormal(
        seg.c1.x - p0.x, seg.c1.y - p0.y, fallbackTx: chordX, fallbackTy: chordY
      )
      let (n2x, n2y) = tangentNormal(
        p1.x - seg.c2.x, p1.y - seg.c2.y, fallbackTx: chordX, fallbackTy: chordY
      )
      let d1 = sketchDrift((Double(k) + 1.0 / 3.0) / Double(m), phase: phase)
      let d2 = sketchDrift((Double(k) + 2.0 / 3.0) / Double(m), phase: phase)
      let nextShift = anchorShifts[k + 1]
      segments.append(
        WispCubic(
          c1: WispPoint(x: seg.c1.x + n1x * d1, y: seg.c1.y + n1y * d1),
          c2: WispPoint(x: seg.c2.x + n2x * d2, y: seg.c2.y + n2y * d2),
          to: WispPoint(x: seg.to.x + nextShift.0, y: seg.to.y + nextShift.1)
        )
      )
    }
    return WispCubicPath(start: path.start, segments: segments, closed: path.closed)
  }

  /// Splits a depth-tagged polyline into back (`front == false`) and front (`front == true`) runs.
  private static func splitByDepth(
    _ samples: [(point: WispPoint, front: Bool)],
    width: Double,
    opacity: Double,
    taper: Bool = false
  ) -> (back: [WispStroke], front: [WispStroke]) {
    var back: [WispStroke] = []
    var front: [WispStroke] = []
    var run: [WispPoint] = []
    var runFront: Bool? = nil
    func flush() {
      if run.count > 1, let isFront = runFront {
        let stroke = WispStroke(
          points: run,
          width: width,
          opacity: opacity,
          taper: taper,
          back: !isFront
        )
        if isFront { front.append(stroke) } else { back.append(stroke) }
      }
      run = []
    }
    for sample in samples {
      if let current = runFront, sample.front != current {
        let last = run.last
        flush()
        if let last { run.append(last) }
      }
      runFront = sample.front
      run.append(sample.point)
    }
    flush()
    return (back, front)
  }

  private static func pt(_ x: Double, _ y: Double) -> WispPoint {
    WispPoint(x: x, y: y)
  }

  private static func seg(
    _ c1x: Double, _ c1y: Double, _ c2x: Double, _ c2y: Double, _ x: Double, _ y: Double
  ) -> WispCubic {
    WispCubic(c1: pt(c1x, c1y), c2: pt(c2x, c2y), to: pt(x, y))
  }

  /// Base organic hand-cut gouache pebble contour (5 smooth closed cubic segments).
  private static let pebbleBase = WispCubicPath(
    start: pt(45, 17.5),
    segments: [
      seg(63, 17, 75, 25, 82, 40),
      seg(89, 55, 83, 68, 69, 77),
      seg(57, 85, 45, 86, 32, 78),
      seg(20, 71, 15, 59, 17, 43),
      seg(18, 27, 28, 18, 45, 17.5),
    ],
    closed: true
  )

  /// Applies subtle seeded per-anchor variation (±1.2u) while keeping C1 tangents smooth.
  private static func seededPebble(_ seed: Int) -> WispCubicPath {
    var shifts: [(Double, Double)] = []
    shifts.reserveCapacity(5)
    for k in 0..<5 {
      shifts.append((
        (wispHash(seed, 40 + k * 2) - 0.5) * 2.4,
        (wispHash(seed, 41 + k * 2) - 0.5) * 2.4
      ))
    }
    func add(_ p: WispPoint, _ s: (Double, Double)) -> WispPoint {
      WispPoint(x: p.x + s.0, y: p.y + s.1)
    }
    let segments = pebbleBase.segments.enumerated().map { k, s -> WispCubic in
      let next = (k + 1) % 5
      return WispCubic(
        c1: add(s.c1, shifts[k]),
        c2: add(s.c2, shifts[next]),
        to: add(s.to, shifts[next])
      )
    }
    return WispCubicPath(
      start: add(pebbleBase.start, shifts[0]),
      segments: segments,
      closed: true
    )
  }

  /// Authored resting cursive spines for all 6 wisp variants in 0...100 space.
  private static let restingLoop = WispCubicPath(
    start: pt(11.7, 60.4),
    segments: [
      seg(18, 65, 26.8, 62, 33, 56.4),
      seg(41, 49.2, 43.5, 39, 37, 39),
      seg(31.3, 39, 28.5, 51.9, 33, 56.4),
      seg(38.2, 61.6, 48.8, 66.6, 55.5, 60.4),
      seg(62.4, 54.0, 74.2, 38.5, 60.0, 37.8),
      seg(51.0, 37.4, 46.2, 54.0, 55.5, 60.4),
      seg(64.1, 66.2, 78.5, 68.9, 89.9, 52.8),
    ],
    closed: false
  )

  private static let restingOrbit = WispCubicPath(
    start: pt(9.5, 64.5),
    segments: [
      seg(19, 67, 34, 62, 46, 53.5),
      seg(58, 45, 64, 36, 53, 35.5),
      seg(42, 35, 37, 49, 46, 57.5),
      seg(55, 66, 74, 63, 90.5, 41.5),
    ],
    closed: false
  )

  private static let restingRibbon = WispCubicPath(
    start: pt(10.5, 65.5),
    segments: [
      seg(19, 64, 29, 56, 36, 45.5),
      seg(43, 35, 45, 27, 38, 28.5),
      seg(31, 30, 30, 46, 39, 55),
      seg(48, 64, 60, 66, 67, 57),
      seg(73, 49, 67, 43, 60, 47.5),
      seg(53, 52, 60, 67, 73, 66),
      seg(81, 65.5, 87, 60, 91, 53.5),
    ],
    closed: false
  )

  private static let restingScribble = WispCubicPath(
    start: pt(9.5, 61.5),
    segments: [
      seg(16, 65, 23, 61, 27.5, 55),
      seg(32, 49, 33, 41.5, 28, 42),
      seg(23, 42.5, 22, 52, 27.5, 57),
      seg(33, 62, 42, 63, 48, 55),
      seg(54, 47, 56, 35, 49, 35.5),
      seg(42.5, 36, 40.5, 49, 47, 57),
      seg(53.5, 65, 65, 64, 71, 56),
      seg(76, 49, 77, 41.5, 71.5, 42),
      seg(66, 42.5, 64.5, 53, 71, 58.5),
      seg(77, 63.5, 85, 62.5, 91.5, 54),
    ],
    closed: false
  )

  private static let restingSpirit = WispCubicPath(
    start: pt(11, 63.5),
    segments: [
      seg(21, 67, 35, 64, 45, 55),
      seg(56, 45, 60, 28, 50, 26.5),
      seg(40, 25, 36, 43, 44, 54.5),
      seg(52, 66, 67, 66, 77, 58),
      seg(84, 52.5, 87, 43, 82, 37.5),
    ],
    closed: false
  )

  private static let restingThread = WispCubicPath(
    start: pt(9, 59.5),
    segments: [
      seg(22, 65.5, 38, 64, 51, 58.5),
      seg(62, 53.8, 68, 44.5, 61, 43.5),
      seg(54, 42.5, 51, 52, 57.5, 57.5),
      seg(64, 63, 78, 63, 91.5, 55.5),
    ],
    closed: false
  )

  private static func restingSpine(for variant: WispVariant) -> WispCubicPath {
    switch variant {
    case .orbit: restingOrbit
    case .ribbon: restingRibbon
    case .scribble: restingScribble
    case .spirit: restingSpirit
    case .thread: restingThread
    default: restingLoop
    }
  }

  private struct TrochoidConfig {
    var P: Double
    var A: Double
    var H: Double
    var T: Double
    var baseline: Double
    var lean: Double
    var tiltDeg: Double
  }

  private static func trochoidConfig(for variant: WispVariant, thinking: Bool) -> TrochoidConfig {
    if thinking {
      switch variant {
      case .orbit:
        return TrochoidConfig(P: 45, A: 14.5, H: 20, T: 1.35, baseline: 62, lean: 4.6, tiltDeg: -8)
      case .ribbon:
        return TrochoidConfig(P: 35, A: 12.8, H: 26.8, T: 1.35, baseline: 65, lean: 1.7, tiltDeg: 0)
      case .scribble:
        return TrochoidConfig(P: 25, A: 9.8, H: 19.5, T: 1.35, baseline: 62, lean: 1.8, tiltDeg: 0)
      case .spirit:
        return TrochoidConfig(P: 48, A: 14.8, H: 28.5, T: 1.35, baseline: 66, lean: 2.9, tiltDeg: 0)
      case .thread:
        return TrochoidConfig(P: 44, A: 8.8, H: 14.0, T: 1.35, baseline: 62, lean: 1.6, tiltDeg: 0)
      default:
        return TrochoidConfig(P: 36, A: 13.2, H: 23.5, T: 1.35, baseline: 63, lean: 2.4, tiltDeg: 0)
      }
    }
    switch variant {
    case .orbit:
      return TrochoidConfig(P: 54, A: 17, H: 24, T: 0.95, baseline: 62, lean: 5.5, tiltDeg: -8)
    case .ribbon:
      return TrochoidConfig(P: 42, A: 15, H: 32, T: 0.95, baseline: 65, lean: 2.0, tiltDeg: 0)
    case .scribble:
      return TrochoidConfig(P: 30, A: 11.5, H: 23, T: 0.95, baseline: 62, lean: 2.2, tiltDeg: 0)
    case .spirit:
      return TrochoidConfig(P: 58, A: 17.5, H: 34, T: 0.95, baseline: 66, lean: 3.5, tiltDeg: 0)
    case .thread:
      return TrochoidConfig(P: 52, A: 10.5, H: 16.5, T: 0.95, baseline: 62, lean: 2.0, tiltDeg: 0)
    default:
      return TrochoidConfig(P: 44, A: 15.5, H: 28, T: 0.95, baseline: 63, lean: 2.8, tiltDeg: 0)
    }
  }

  /// Generates a smooth 28-segment rolling cursive trochoid cubic Bezier curve over `u ∈ [9, 91]`
  /// using exact analytic derivatives `dx/du, dy/du` converted via Hermite-to-cubic control handles.
  private static func buildTrochoidCubic(
    cfg: TrochoidConfig,
    phase: Double,
    seedTiltRad: Double,
    hasEyes: Bool
  ) -> WispCubicPath {
    let uStart = 9.0
    let uEnd = 91.0
    let segCount = 28
    let du = (uEnd - uStart) / Double(segCount)
    let baseline = hasEyes ? cfg.baseline + 4 : cfg.baseline
    let H = hasEyes ? cfg.H * 0.72 : cfg.H
    let dTheta = tau / cfg.P

    func evalAt(_ u: Double) -> (x: Double, y: Double, dx: Double, dy: Double) {
      let leftDist = u - uStart
      let rightDist = uEnd - u
      let q: Double
      let dq: Double
      if leftDist <= rightDist {
        if leftDist < 26 {
          q = clamp(leftDist / 26, 0, 1)
          dq = leftDist > 0 ? 1 / 26 : 0
        } else {
          q = 1
          dq = 0
        }
      } else if rightDist < 26 {
        q = clamp(rightDist / 26, 0, 1)
        dq = rightDist > 0 ? -1 / 26 : 0
      } else {
        q = 1
        dq = 0
      }
      let E = q * q * (3 - 2 * q)
      let dE = 6 * q * (1 - q) * dq
      let theta = tau * ((u - 50) / cfg.P - phase)
      let cosT = cos(theta)
      let sinT = sin(theta)
      let W = E * (1 + cosT) * 0.5
      let dW = 0.5 * dE * (1 + cosT) - 0.5 * E * sinT * dTheta
      let x = u - cfg.A * (E * E) * sinT + cfg.lean * W
      let dx = 1 - cfg.A * (2 * E * dE * sinT + E * E * cosT * dTheta) + cfg.lean * dW
      let y = baseline - H * W
      let dy = -H * dW
      return (x, y, dx, dy)
    }

    var samples: [(x: Double, y: Double, dx: Double, dy: Double)] = []
    samples.reserveCapacity(segCount + 1)
    for i in 0...segCount {
      samples.append(evalAt(uStart + Double(i) * du))
    }
    var segments: [WispCubic] = []
    segments.reserveCapacity(segCount)
    for i in 0..<segCount {
      let a = samples[i]
      let b = samples[i + 1]
      segments.append(
        WispCubic(
          c1: WispPoint(x: a.x + (du / 3) * a.dx, y: a.y + (du / 3) * a.dy),
          c2: WispPoint(x: b.x - (du / 3) * b.dx, y: b.y - (du / 3) * b.dy),
          to: WispPoint(x: b.x, y: b.y)
        )
      )
    }
    let raw = WispCubicPath(
      start: WispPoint(x: samples[0].x, y: samples[0].y),
      segments: segments,
      closed: false
    )
    let totalTilt = (cfg.tiltDeg * Double.pi) / 180 + seedTiltRad
    if abs(totalTilt) < 1e-6 { return raw }
    let pivotY = baseline - H * 0.35
    return transformCubicPath(raw) { p in
      rotatePoint(p.x, p.y, angle: totalTilt, cx: 50, cy: pivotY)
    }
  }

  private enum RollingKind {
    case working
    case thinking
  }

  private struct StateParams {
    var breathTempo: Double
    var breathY: Double
    var bloom: Double
    var coreOpacity: Double
    var strokeOpacity: Double
    var eyeScale: Double
    var eyeHappy: Double
    var rolling: RollingKind?
  }

  private static func stateParams(_ state: ActivityState, safeT: Double, frozen: Bool)
    -> StateParams
  {
    switch state {
    case .thinking:
      return StateParams(
        breathTempo: 1.15, breathY: 0.018, bloom: frozen ? 1 : 0.97,
        coreOpacity: 1, strokeOpacity: 0.96, eyeScale: 0.88, eyeHappy: 0,
        rolling: frozen ? nil : .thinking
      )
    case .working:
      return StateParams(
        breathTempo: 1.45, breathY: 0.022, bloom: frozen ? 1 : 1.03,
        coreOpacity: 1, strokeOpacity: 1, eyeScale: 0.96, eyeHappy: 0,
        rolling: frozen ? nil : .working
      )
    case .waiting:
      return StateParams(
        breathTempo: 4.8 / 3.6, breathY: 0.024, bloom: 1,
        coreOpacity: 0.96, strokeOpacity: 0.92, eyeScale: 0.88, eyeHappy: 0,
        rolling: nil
      )
    case .blocked:
      return StateParams(
        breathTempo: 1.2, breathY: 0.012, bloom: 0.95,
        coreOpacity: 1, strokeOpacity: 1, eyeScale: 1.12, eyeHappy: 0,
        rolling: nil
      )
    case .done:
      let celebratePop =
        (frozen || safeT >= 0.65)
        ? 0
        : 0.07 * sin(Double.pi * pow(safeT / 0.65, 0.75))
      return StateParams(
        breathTempo: 1, breathY: 0.014, bloom: 1 + celebratePop,
        coreOpacity: 1, strokeOpacity: 1, eyeScale: 1.05, eyeHappy: 1,
        rolling: nil
      )
    case .failed:
      return StateParams(
        breathTempo: 0.5, breathY: 0.008, bloom: 0.96,
        coreOpacity: 0.86, strokeOpacity: 0.86, eyeScale: 0.85, eyeHappy: 0,
        rolling: nil
      )
    case .disconnected:
      return StateParams(
        breathTempo: 0, breathY: 0, bloom: 0.98,
        coreOpacity: 0.62, strokeOpacity: 0.68, eyeScale: 0.86, eyeHappy: 0,
        rolling: nil
      )
    case .interrupted:
      return StateParams(
        breathTempo: 0, breathY: 0, bloom: 0.98,
        coreOpacity: 0.8, strokeOpacity: 0.82, eyeScale: 0.82, eyeHappy: 0,
        rolling: nil
      )
    case .idle, .unknown:
      return StateParams(
        breathTempo: 1, breathY: 0.014, bloom: 1,
        coreOpacity: 1, strokeOpacity: 1, eyeScale: 1, eyeHappy: 0,
        rolling: nil
      )
    }
  }

  /// Applies the chosen `strokeStyle` (smooth, tapered, sketch, dotted) to a stroke list.
  private static func styleStrokes(
    _ strokes: [WispStroke],
    style: WispStrokeStyle,
    seed: Int,
    opacityScale: Double
  ) -> [WispStroke] {
    var out: [WispStroke] = []
    out.reserveCapacity(style == .sketch ? strokes.count * 2 : strokes.count)
    for (i, stroke) in strokes.enumerated() {
      let baseOpacity = clamp(stroke.opacity * opacityScale, 0, 1)
      switch style {
      case .tapered:
        var next = stroke
        next.opacity = baseOpacity
        next.taper = true
        next.dashed = false
        next.dash = nil
        out.append(next)
      case .dotted:
        var next = stroke
        next.opacity = baseOpacity
        next.taper = false
        next.dashed = true
        next.dash = [0.1, 8.8]
        out.append(next)
      case .sketch:
        var primary = stroke
        primary.opacity = baseOpacity
        primary.taper = false
        out.append(primary)
        var echo = stroke
        if let cubic = stroke.cubic {
          let echoCubic = sketchEchoCubic(cubic, seed: seed + i * 17)
          echo.cubic = echoCubic
          echo.points = sampleCubicPath(
            echoCubic, samplesPerSegment: echoCubic.segments.count > 14 ? 4 : 12
          )
        } else {
          echo.points = sketchEchoPoints(stroke.points, seed: seed + i * 17)
        }
        echo.width = stroke.width * 0.48
        echo.opacity = clamp(baseOpacity * 0.42, 0, 1)
        echo.taper = false
        out.append(echo)
      default:
        var next = stroke
        next.opacity = baseOpacity
        next.taper = false
        out.append(next)
      }
    }
    return out
  }

  /// Computes one deterministic animation frame for any of the 6 Claude Duet wisp variants.
  static func wispFrame(
    variant: WispVariant,
    seed: Int,
    state: ActivityState,
    t: Double,
    still: Bool,
    strokeStyle: WispStrokeStyle = .smooth,
    vibe: AvatarVibe? = nil,
    boopAge: Double? = nil,
    hasEyes: Bool = false
  ) -> WispFrame {
    let safeT = (t.isFinite && t > 0) ? t : 0
    let vc = AvatarStyle.vibeConfig(vibe)
    let frozen =
      still || vc.still || state == .disconnected || state == .interrupted || state == .unknown
    let params = stateParams(state, safeT: safeT, frozen: frozen)

    let failDamp = state == .failed ? max(0, 1 - safeT / 0.65) : 1
    let amp = frozen ? 0 : vc.amplitude * failDamp
    let breathT = frozen ? 0 : safeT * vc.tempoScale * params.breathTempo * failDamp
    let breathAngle = (tau / 4.8) * breathT
    let breathWave = sin(breathAngle)

    let seedPhase = wispHash(seed, 1)
    let seedRotDeg = (wispHash(seed, 3) - 0.5) * 10
    let spineTiltRad = ((wispHash(seed, 10) - 0.5) * 8 * Double.pi) / 180
    let spineScaleX = 1 + (wispHash(seed, 11) - 0.5) * 0.06
    let spineScaleY = 1 + (wispHash(seed, 12) - 0.5) * 0.06

    let boop =
      frozen
      ? AvatarBoopScale(scaleX: 1, scaleY: 1, lift: 0)
      : AvatarMotion.boopScale(boopAge)
    let boopBurst: Double
    if !frozen, let age = boopAge, age.isFinite, age >= 0, age < 0.55 {
      boopBurst = sin((Double.pi * age) / 0.55) * exp(-age * 2.2)
    } else {
      boopBurst = 0
    }

    let shakeX =
      (!frozen && state == .failed && safeT < 0.5)
      ? 4.2 * sin(safeT * 44) * (1 - safeT / 0.5)
      : 0
    let quiverX =
      (!frozen && state == .blocked && safeT < 0.75)
      ? 0.8 * sin(safeT * 38) * (1 - safeT / 0.75) * amp
      : 0

    let floatX = 0.45 * cos(breathAngle * 0.7) * amp
    let floatY =
      (state == .waiting ? -1.6 * breathWave * amp : -0.55 * breathWave * amp) + boop.lift

    // Organic hand-cut pebble core with seeded anchor variation, ±5° rotation, breathing & boop.
    let coreScaleX = params.bloom * (1 - params.breathY * 0.5 * breathWave * amp) * boop.scaleX
    let coreScaleY = params.bloom * (1 + params.breathY * breathWave * amp) * boop.scaleY
    let coreRotation = seedRotDeg + 1.2 * sin(breathAngle * 0.7) * amp
    let coreRotRad = (coreRotation * Double.pi) / 180
    let coreCx = pebbleCx + floatX
    let coreCy = pebbleCy + floatY
    let coreRx = max(1, pebbleBaseRx * coreScaleX)
    let coreRy = max(1, pebbleBaseRy * coreScaleY)

    let coreContour = transformCubicPath(seededPebble(seed)) { p in
      let sx = pebbleCx + (p.x - pebbleCx) * coreScaleX
      let sy = pebbleCy + (p.y - pebbleCy) * coreScaleY
      let r = rotatePoint(sx, sy, angle: coreRotRad, cx: pebbleCx, cy: pebbleCy)
      return WispPoint(x: r.x + floatX, y: r.y + floatY)
    }

    // Single continuous bold cursive pen stroke cleanly on top of the pebble.
    let strokeCubic: WispCubicPath
    if let rolling = params.rolling {
      let cfg = trochoidConfig(for: variant, thinking: rolling == .thinking)
      let phase = seedPhase + (safeT * vc.tempoScale) / cfg.T
      let rawTrochoid = buildTrochoidCubic(
        cfg: cfg, phase: phase, seedTiltRad: spineTiltRad * 0.5, hasEyes: hasEyes
      )
      strokeCubic = transformCubicPath(rawTrochoid) { p in
        WispPoint(
          x: pebbleCx + (p.x - pebbleCx) * boop.scaleX + floatX,
          y: pebbleCy + (p.y - pebbleCy) * boop.scaleY + floatY
        )
      }
    } else {
      let baseSpine = restingSpine(for: variant)
      let swayX = (state == .idle ? 0.8 * sin(breathAngle * 0.85) * amp : 0) + quiverX
      let swayY = state == .idle ? -0.65 * breathWave * amp : 0
      let blockedCompress = state == .blocked ? 0.88 : 1.0
      let strokeScaleX = params.bloom * boop.scaleX
      let strokeScaleY = params.bloom * boop.scaleY
      strokeCubic = transformCubicPath(baseSpine) { p in
        let px = pebbleCx + (p.x - pebbleCx) * spineScaleX
        let py = 52 + (p.y - 52) * spineScaleY
        let rt = rotatePoint(px, py, angle: spineTiltRad, cx: pebbleCx, cy: 52)
        var y = 60 + (rt.y - 60) * blockedCompress
        if hasEyes {
          y = 64 + (y - 60) * 0.72
        }
        let fx = pebbleCx + (rt.x - pebbleCx) * strokeScaleX + floatX + swayX
        let fy = pebbleCy + (y - pebbleCy) * strokeScaleY + floatY + swayY
        return WispPoint(x: fx, y: fy)
      }
    }

    let samplesPerSegment = strokeCubic.segments.count > 14 ? 4 : 12
    let strokePoints = sampleCubicPath(strokeCubic, samplesPerSegment: samplesPerSegment)
    let rawFront = [
      WispStroke(
        points: strokePoints,
        cubic: strokeCubic,
        width: baseStrokeWidth,
        opacity: 1,
        back: false
      )
    ]

    let frontStrokes = styleStrokes(
      rawFront, style: strokeStyle, seed: seed + 101, opacityScale: params.strokeOpacity
    )

    let eyeClock = frozen ? 0 : safeT * vc.tempoScale + seedPhase * tau
    let stateEyeY: Double = state == .thinking ? -1.0 : (state == .waiting ? 1.2 : 0)
    let eyeOffset = WispEyeOffset(
      x: 1.2 * sin(breathAngle * 0.85) * amp,
      y: -19.5 + stateEyeY + 0.6 * cos(breathAngle * 1.1) * amp,
      scale: params.eyeScale * (1 + 0.12 * boopBurst),
      blink: frozen ? 1 : AvatarMotion.blinkAt(eyeClock),
      happy: params.eyeHappy
    )

    return WispFrame(
      core: WispCore(
        cx: coreCx,
        cy: coreCy,
        rx: coreRx,
        ry: coreRy,
        rotation: coreRotation,
        opacity: params.coreOpacity,
        contour: coreContour
      ),
      backStrokes: [],
      frontStrokes: frontStrokes,
      sparks: [],
      eyeOffset: eyeOffset,
      shakeX: shakeX
    )
  }

  /// Generates Duet-style ambient flair strokes and sparks worn around geometric characters.
  static func flairStrokes(
    _ flair: AvatarFlair, t: Double, still: Bool
  ) -> (back: [WispStroke], front: [WispStroke], sparks: [WispSpark]) {
    let safeT = (!still && t.isFinite && t > 0) ? t : 0

    switch flair {
    case .loop:
      let steps = 36
      let tilt = -0.26 + 0.08 * sin(safeT * 1.2)
      let rx = 45.0
      let ry = 15.0
      let head = 0.65 + safeT * 1.15
      let arcSpan = tau * 0.82
      var samples: [(point: WispPoint, front: Bool)] = []
      samples.reserveCapacity(steps + 1)
      for i in 0...steps {
        let psi = head - arcSpan + (arcSpan * Double(i)) / Double(steps)
        let pt = rotatePoint(50 + rx * cos(psi), 54 + ry * sin(psi), angle: tilt, cx: 50, cy: 54)
        samples.append((pt, sin(psi) >= 0))
      }
      let split = splitByDepth(samples, width: 3.4, opacity: 0.88, taper: true)
      let tip = samples[steps].point
      return (
        back: split.back,
        front: split.front,
        sparks: [WispSpark(x: tip.x, y: tip.y, r: 2.1, opacity: 0.9, kind: .star)]
      )

    case .sparkles:
      let anchors: [(x: Double, y: Double, phase: Double)] = [
        (14, 22, 0),
        (86, 20, 1.5),
        (12, 72, 3.1),
        (88, 68, 4.4),
        (50, 8, 2.2),
      ]
      let sparks = anchors.enumerated().map { (i, anchor) -> WispSpark in
        let twinkle = 0.68 + 0.32 * sin(safeT * 2.6 + anchor.phase)
        let bob = sin(safeT * 1.8 + anchor.phase) * 2.2
        return WispSpark(
          x: anchor.x,
          y: anchor.y + bob,
          r: (i < 2 ? 2.8 : 2.0) * twinkle,
          opacity: clamp(0.48 + 0.48 * twinkle, 0, 1),
          kind: i % 2 == 0 ? .star : .dot
        )
      }
      return (back: [], front: [], sparks: sparks)

    case .haloRing:
      let steps = 28
      let cy = 9 + sin(safeT * 1.7) * 1.5
      let tilt = 0.06 * sin(safeT * 1.1)
      var samples: [(point: WispPoint, front: Bool)] = []
      samples.reserveCapacity(steps + 1)
      for i in 0...steps {
        let psi = (Double(i) / Double(steps)) * tau
        let pt = rotatePoint(50 + 23 * cos(psi), cy + 6.2 * sin(psi), angle: tilt, cx: 50, cy: cy)
        samples.append((pt, sin(psi) >= 0))
      }
      let split = splitByDepth(samples, width: 3.0, opacity: 0.9)
      return (
        back: split.back,
        front: split.front,
        sparks: [
          WispSpark(x: 24, y: cy - 1, r: 1.7, opacity: 0.78, kind: .star),
          WispSpark(x: 76, y: cy + 1, r: 1.4, opacity: 0.65, kind: .dot),
        ]
      )

    default:
      return (back: [], front: [], sparks: [])
    }
  }
}
