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

/// A 2D point in the avatar's -8...108 (center 50, 50) coordinate space.
struct WispPoint: Equatable, Sendable {
  var x: Double
  var y: Double
  var cgPoint: CGPoint { CGPoint(x: x, y: y) }
}

/// Visual shape for a wisp spark particle.
enum WispSparkKind: String, Equatable, Sendable, Codable {
  case dot
  case star
}

/// One calligraphic or dashed stroke in a wisp or character flair frame.
struct WispStroke: Equatable, Sendable {
  var points: [WispPoint]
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

/// The central luminous core ellipse of a wisp avatar.
struct WispCore: Equatable, Sendable {
  var cx: Double
  var cy: Double
  var rx: Double
  var ry: Double
  var rotation: Double
  var opacity: Double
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

  /// Unit left-normal at vertex `index` of a polyline.
  private static func polylineNormal(_ points: [WispPoint], index: Int) -> (Double, Double) {
    let prev = points[max(0, index - 1)]
    let next = points[min(points.count - 1, index + 1)]
    let tx = next.x - prev.x
    let ty = next.y - prev.y
    let len = hypot(tx, ty)
    if len < 1e-6 { return (0, -1) }
    return (-ty / len, tx / len)
  }

  /// Generates an exact closed calligraphic polygon tapering smoothly from tip to tip with
  /// `sin(pi * u)^0.7`. Both SVG `<path>` and SwiftUI `Path` fill these vertices identically.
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
      let profile = (i == 0 || i == n - 1) ? 0.0 : pow(max(0, sin(Double.pi * u)), 0.7)
      let hw = maxWidth * 0.5 * profile
      let p = points[i]
      left.append(WispPoint(x: p.x + nx * hw, y: p.y + ny * hw))
      right.append(WispPoint(x: p.x - nx * hw, y: p.y - ny * hw))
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
      let env = sin(Double.pi * u)
      let offset =
        (1.15 * sin(u * Double.pi * 3.5 + phase) + 0.55 * cos(u * Double.pi * 7 + phase * 1.7))
        * env
      out.append(WispPoint(x: points[i].x + nx * offset, y: points[i].y + ny * offset))
    }
    return out
  }

  /// Extracts a continuous sub-polyline over `[startFrac, endFrac]` (in `[0, 1]`).
  private static func slicePolyline(
    _ points: [WispPoint], startFrac: Double, endFrac: Double
  ) -> [WispPoint] {
    let n = points.count
    if n < 2 { return points }
    let a = clamp(startFrac, 0, 1)
    let b = clamp(endFrac, a, 1)
    let maxIndex = n - 1
    let fStart = a * Double(maxIndex)
    let fEnd = b * Double(maxIndex)
    func sampleAt(_ pos: Double) -> WispPoint {
      let i0 = min(maxIndex, Int(floor(pos)))
      let i1 = min(maxIndex, i0 + 1)
      let frac = pos - Double(i0)
      return WispPoint(
        x: points[i0].x + (points[i1].x - points[i0].x) * frac,
        y: points[i0].y + (points[i1].y - points[i0].y) * frac
      )
    }
    var result: [WispPoint] = [sampleAt(fStart)]
    let lo = Int(floor(fStart)) + 1
    let hi = Int(ceil(fEnd)) - 1
    if lo <= hi {
      for i in lo...hi {
        result.append(points[i])
      }
    }
    result.append(sampleAt(fEnd))
    return result
  }

  /// Clamped slice matching JS `Array.prototype.slice(start, end)` semantics.
  private static func sliceSamples<T>(_ items: [T], start: Int, end: Int) -> [T] {
    let lo = max(0, min(start, items.count))
    let hi = max(lo, min(end, items.count))
    return Array(items[lo..<hi])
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

  private struct StateParams {
    var speed: Double
    var breath: Double
    var bloom: Double
    var tighten: Double
    var sparkBoost: Double
    var jitter: Double
    var retrace: Bool
    var coreOpacity: Double
    var strokeOpacity: Double
    var eyeScale: Double
    var eyeHappy: Double
  }

  private static func stateParams(_ state: ActivityState, safeT: Double, frozen: Bool)
    -> StateParams
  {
    switch state {
    case .thinking:
      return StateParams(
        speed: 1.4, breath: 0.025, bloom: 0.94, tighten: 0.89, sparkBoost: 0.72, jitter: 0,
        retrace: !frozen, coreOpacity: 1, strokeOpacity: 0.96, eyeScale: 0.86, eyeHappy: 0
      )
    case .working:
      return StateParams(
        speed: 2.05, breath: 0.04, bloom: 1.05, tighten: 1, sparkBoost: 1, jitter: 0,
        retrace: false, coreOpacity: 1, strokeOpacity: 1, eyeScale: 0.94, eyeHappy: 0
      )
    case .waiting:
      return StateParams(
        speed: 0.55, breath: 0.055, bloom: 1.03, tighten: 1.04, sparkBoost: 0.4, jitter: 0,
        retrace: false, coreOpacity: 0.96, strokeOpacity: 0.9, eyeScale: 0.88, eyeHappy: 0
      )
    case .blocked:
      return StateParams(
        speed: 2.4, breath: 0.02, bloom: 0.9, tighten: 0.84, sparkBoost: 0.9,
        jitter: frozen ? 0 : 1.35, retrace: false, coreOpacity: 1, strokeOpacity: 1,
        eyeScale: 1.12, eyeHappy: 0
      )
    case .done:
      let celebratePop =
        frozen
        ? 0
        : 0.07 * sin(Double.pi * min(1, safeT / 0.85)) * exp(-safeT * 1.3)
      return StateParams(
        speed: 1.15, breath: 0.036, bloom: 1.08 + celebratePop, tighten: 1.06, sparkBoost: 1.15,
        jitter: 0, retrace: false, coreOpacity: 1, strokeOpacity: 1, eyeScale: 1.05, eyeHappy: 1
      )
    case .failed:
      return StateParams(
        speed: 0.35, breath: 0.012, bloom: 0.92, tighten: 0.96, sparkBoost: 0.15, jitter: 0,
        retrace: false, coreOpacity: 0.86, strokeOpacity: 0.82, eyeScale: 0.85, eyeHappy: 0
      )
    case .disconnected:
      return StateParams(
        speed: 0, breath: 0, bloom: 0.96, tighten: 1, sparkBoost: 0.2, jitter: 0,
        retrace: false, coreOpacity: 0.62, strokeOpacity: 0.68, eyeScale: 0.86, eyeHappy: 0
      )
    case .interrupted:
      return StateParams(
        speed: 0, breath: 0, bloom: 0.98, tighten: 1, sparkBoost: 0.25, jitter: 0,
        retrace: false, coreOpacity: 0.8, strokeOpacity: 0.82, eyeScale: 0.82, eyeHappy: 0
      )
    case .idle, .unknown:
      return StateParams(
        speed: 1, breath: 0.03, bloom: 1, tighten: 1, sparkBoost: 0.55, jitter: 0,
        retrace: false, coreOpacity: 1, strokeOpacity: 0.96, eyeScale: 1, eyeHappy: 0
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
        next.dash = [1.5, 5.2]
        out.append(next)
      case .sketch:
        var primary = stroke
        primary.opacity = baseOpacity
        primary.taper = false
        out.append(primary)
        var echo = stroke
        echo.points = sketchEchoPoints(stroke.points, seed: seed + i * 17)
        echo.width = stroke.width * 0.56
        echo.opacity = clamp(baseOpacity * 0.46, 0, 1)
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

  /// Computes one deterministic animation frame for any of the 6 whimsical wisp variants.
  static func wispFrame(
    variant: WispVariant,
    seed: Int,
    state: ActivityState,
    t: Double,
    still: Bool,
    strokeStyle: WispStrokeStyle = .smooth,
    vibe: AvatarVibe? = nil,
    boopAge: Double? = nil
  ) -> WispFrame {
    let safeT = (t.isFinite && t > 0) ? t : 0
    let vc = AvatarStyle.vibeConfig(vibe)
    let frozen =
      still || vc.still || state == .disconnected || state == .interrupted || state == .unknown
    let params = stateParams(state, safeT: safeT, frozen: frozen)

    // Failure damps smoothly into subdued stillness after 0.5 s.
    let failDamp = state == .failed ? max(0, 1 - safeT / 0.65) : 1
    let motionT = frozen ? 0 : safeT * vc.tempoScale * params.speed * failDamp
    let amp = frozen ? 0 : vc.amplitude * failDamp

    let seedPhase = wispHash(seed, 1) * tau
    let tiltSign = wispHash(seed, 2) < 0.5 ? -1.0 : 1.0
    let tiltJitter = (wispHash(seed, 3) - 0.5) * 0.24
    let scaleJitter = 0.94 + wispHash(seed, 4) * 0.12
    let aspectJitter = (wispHash(seed, 5) - 0.5) * 0.06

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

    let breathWave = sin(motionT * 1.9)
    let floatY = -1.6 * sin(motionT * 1.35) * amp + boop.lift
    let floatX = 0.9 * cos(motionT * 0.95) * amp
    func knotJitter(_ index: Int) -> Double {
      params.jitter > 0 ? params.jitter * sin(motionT * 14 + Double(index) * 2.1) : 0
    }

    // Retrace window used during `thinking` to smoothly trace along primary curves.
    let retraceStart = params.retrace ? 0.38 * (0.5 - 0.5 * cos(motionT * 2.1)) : 0
    let retraceEnd = params.retrace ? retraceStart + 0.62 : 1
    func maybeRetrace(_ pts: [WispPoint]) -> [WispPoint] {
      params.retrace ? slicePolyline(pts, startFrac: retraceStart, endFrac: retraceEnd) : pts
    }

    var coreCx = 50 + floatX
    var coreCy = 50 + floatY
    var coreRx = 24 * scaleJitter * params.bloom
    var coreRy = 24 * scaleJitter * params.bloom
    var coreRotation = tiltJitter * (180 / Double.pi) * 0.5 + 3.5 * sin(motionT * 0.8) * amp

    var rawBack: [WispStroke] = []
    var rawFront: [WispStroke] = []
    var sparks: [WispSpark] = []

    switch variant {
    case .orbit:
      // Soft core orbited by 2-3 tilted calligraphic elliptical ribbons cleanly split by depth.
      coreRx =
        20.5 * scaleJitter * params.bloom * (1 + params.breath * breathWave * amp) * boop.scaleX
      coreRy =
        20.5 * scaleJitter * params.bloom * (1 - params.breath * 0.7 * breathWave * amp)
        * boop.scaleY

      let ringCount = wispHash(seed, 6) > 0.45 ? 3 : 2
      let steps = 36
      for k in 0..<ringCount {
        let dir = k % 2 == 0 ? 1.0 : -1.0
        let rx = (37 + Double(k) * 2.5) * params.tighten * params.bloom
        let ry = (13.5 + Double(k) * 2.2) * params.tighten * params.bloom
        let tilt =
          (Double(k) * Double.pi / Double(ringCount) - 0.35) * tiltSign
          + tiltJitter
          + 0.08 * amp * sin(motionT + Double(k))
        let head = seedPhase + Double(k) * 2.1 + motionT * dir * (1.25 + Double(k) * 0.25)
        let arcSpan = params.retrace ? tau * 0.58 : tau * 0.82
        var samples: [(point: WispPoint, front: Bool)] = []
        samples.reserveCapacity(steps + 1)
        for i in 0...steps {
          let psi = head - arcSpan + (arcSpan * Double(i)) / Double(steps)
          let lx = rx * cos(psi)
          let ly = ry * sin(psi)
          let pt = rotatePoint(50 + lx, 50 + floatY + ly, angle: tilt, cx: 50, cy: 50 + floatY)
          samples.append((WispPoint(x: pt.x + knotJitter(i + k), y: pt.y), sin(psi) >= 0))
        }
        let split = splitByDepth(
          samples,
          width: k == 0 ? 4.4 : 3.4,
          opacity: k == 0 ? 0.96 : 0.78
        )
        rawBack.append(contentsOf: split.back)
        rawFront.append(contentsOf: split.front)

        let tip = samples[steps].point
        sparks.append(
          WispSpark(
            x: tip.x,
            y: tip.y,
            r: k == 0 ? 2.4 : 1.7,
            opacity: clamp(0.85 * params.sparkBoost, 0, 1),
            kind: k == 0 ? .star : .dot
          )
        )
      }

    case .ribbon:
      // Flowing S-curve kite-tail ribbon weaving around the core with a travelling harmonic wave.
      coreCx = 48 + floatX
      coreCy = 48 + floatY
      coreRx =
        21.5 * scaleJitter * params.bloom * (1 + params.breath * breathWave * amp) * boop.scaleX
      coreRy =
        21.5 * scaleJitter * params.bloom * (1 - params.breath * 0.7 * breathWave * amp)
        * boop.scaleY

      let steps = 44
      var samples: [(point: WispPoint, front: Bool)] = []
      var echoPts: [WispPoint] = []
      samples.reserveCapacity(steps + 1)
      echoPts.reserveCapacity(steps + 1)
      for i in 0...steps {
        let u = Double(i) / Double(steps)
        let wave = 4.6 * sin(u * Double.pi * 3 - motionT * 2.6) * amp
        let sCurve = sin((u - 0.5) * Double.pi * 2.2) * 20 * params.tighten
        let lx = 10 + u * 80 + sin(u * Double.pi * 2) * 5 * tiltSign + knotJitter(i)
        let ly = 72 - u * 44 + floatY + sCurve * tiltSign + wave
        let pt = rotatePoint(lx, ly, angle: tiltJitter * 0.5, cx: 50, cy: 50 + floatY)
        samples.append((pt, u >= 0.36))
        echoPts.append(WispPoint(x: pt.x - 4.5 * tiltSign, y: pt.y + 5.5))
      }
      let trimmedSamples: [(point: WispPoint, front: Bool)]
      if params.retrace {
        let lo = Int(floor(retraceStart * Double(steps)))
        let hi = max(lo + 2, Int(ceil(retraceEnd * Double(steps))) + 1)
        trimmedSamples = sliceSamples(samples, start: lo, end: hi)
      } else {
        trimmedSamples = samples
      }
      let split = splitByDepth(trimmedSamples, width: 5.2, opacity: 0.96)
      rawBack.append(contentsOf: split.back)
      rawFront.append(contentsOf: split.front)
      rawBack.append(
        WispStroke(
          points: maybeRetrace(Array(echoPts.prefix(Int(floor(Double(steps) * 0.72))))),
          width: 2.6,
          opacity: 0.5,
          back: true
        )
      )

      for k in 0..<3 {
        let u = clamp(0.14 + Double(k) * 0.36 + 0.04 * sin(motionT * 2 + Double(k)), 0.05, 0.95)
        let idx = min(steps, Int((u * Double(steps)).rounded(.toNearestOrAwayFromZero)))
        let p = samples[idx].point
        sparks.append(
          WispSpark(
            x: p.x + Double(k - 1) * 5,
            y: p.y - 7 - Double(k) * 1.5,
            r: k == 1 ? 2.3 : 1.6,
            opacity: clamp(0.75 * params.sparkBoost, 0, 1),
            kind: k == 1 ? .star : .dot
          )
        )
      }

    case .scribble:
      // Loose hand-drawn continuous yarn loop that tightens on thinking and blooms on done.
      coreRx =
        21 * scaleJitter * params.bloom * (1 + params.breath * breathWave * amp) * boop.scaleX
      coreRy =
        21 * scaleJitter * params.bloom * (1 - params.breath * 0.7 * breathWave * amp)
        * boop.scaleY

      let steps = 64
      let p1 = wispHash(seed, 7) * tau
      let p2 = wispHash(seed, 8) * tau
      var samples: [(point: WispPoint, front: Bool)] = []
      samples.reserveCapacity(steps + 1)
      for i in 0...steps {
        let u = Double(i) / Double(steps)
        let theta = u * tau * 2.2 + seedPhase * 0.4 + motionT * 0.65 * tiltSign
        let radial =
          (31
            + 7.5 * cos(2 * theta + p1 + motionT * 1.2 * amp)
            + 4.5 * sin(3 * theta + p2 - motionT * 1.5 * amp))
          * params.tighten
          * params.bloom
        let x = 50 + cos(theta) * radial + knotJitter(i)
        let y = 50 + floatY + sin(theta) * radial * 0.88
        let front = sin(theta * 1.5 + p1) >= 0
        samples.append((WispPoint(x: x, y: y), front))
      }
      let trimmed: [(point: WispPoint, front: Bool)]
      if params.retrace {
        let lo = Int(floor(retraceStart * Double(steps)))
        let hi = max(lo + 2, Int(ceil(retraceEnd * Double(steps))) + 1)
        trimmed = sliceSamples(samples, start: lo, end: hi)
      } else {
        trimmed = samples
      }
      let split = splitByDepth(trimmed, width: 3.8, opacity: 0.94)
      rawBack.append(contentsOf: split.back)
      rawFront.append(contentsOf: split.front)

      for k in 0..<2 {
        let a = p2 + Double(k) * 2.8 + motionT * 1.1
        sparks.append(
          WispSpark(
            x: 50 + cos(a) * 39 * params.bloom,
            y: 50 + floatY + sin(a) * 34 * params.bloom,
            r: 1.9,
            opacity: clamp(0.65 * params.sparkBoost, 0, 1),
            kind: k == 0 ? .dot : .star
          )
        )
      }

    case .spirit:
      // Ghibli-inspired tapered will-o'-the-wisp rising teardrop flame with drifting ember sparks.
      coreCy = 55 + floatY
      coreRx =
        18 * scaleJitter * params.bloom * (1 + params.breath * breathWave * amp) * boop.scaleX
      coreRy =
        21.5 * scaleJitter * params.bloom * (1 - params.breath * 0.6 * breathWave * amp)
        * boop.scaleY
      coreRotation = 4 * sin(motionT * 1.6) * amp

      let steps = 32
      let tipSway = (6 * tiltSign + 5.5 * sin(motionT * 2.3) * amp) * params.tighten
      var leftFlame: [WispPoint] = []
      var rightFlame: [WispPoint] = []
      var innerCurl: [WispPoint] = []
      leftFlame.reserveCapacity(steps + 1)
      rightFlame.reserveCapacity(steps + 1)
      innerCurl.reserveCapacity(steps + 1)
      for i in 0...steps {
        let u = Double(i) / Double(steps)
        let belly = sin(pow(u, 0.72) * Double.pi)
        let sway =
          tipSway * u * u + 2.4 * sin(u * Double.pi * 2.5 - motionT * 3.1) * amp * u
        let y = 84 - u * 72 + floatY * 0.6
        let width = 26 * belly * params.tighten * params.bloom
        leftFlame.append(WispPoint(x: 50 - width + sway + knotJitter(i), y: y))
        rightFlame.append(WispPoint(x: 50 + width + sway - knotJitter(i), y: y))
        let curlX =
          50
          + sway * 0.85
          + sin(u * Double.pi * 2.2 - motionT * 2.4) * (10 * (1 - u * 0.5)) * tiltSign
        innerCurl.append(WispPoint(x: curlX, y: 78 - u * 56 + floatY * 0.7))
      }
      rawBack.append(
        WispStroke(points: maybeRetrace(leftFlame), width: 4.5, opacity: 0.92, back: true)
      )
      rawFront.append(
        WispStroke(points: maybeRetrace(rightFlame), width: 4.5, opacity: 0.96, back: false)
      )
      rawFront.append(
        WispStroke(points: maybeRetrace(innerCurl), width: 3.1, opacity: 0.76, back: false)
      )

      // 4 drifting rising ember sparks that wrap smoothly without popping.
      for k in 0..<4 {
        let base = wispHash(seed, 20 + k)
        let progress = (base + motionT * (0.28 + Double(k) * 0.06)).truncatingRemainder(
          dividingBy: 1
        )
        let fade = sin(Double.pi * progress)
        let angle = (wispHash(seed, 30 + k) - 0.5) * 1.4
        sparks.append(
          WispSpark(
            x: 50 + sin(angle + motionT * 1.2 + Double(k)) * (14 + progress * 16),
            y: 74 - progress * 64 + floatY * 0.4,
            r: (1.5 + Double(k % 2) * 0.8) * (0.6 + 0.5 * fade),
            opacity: clamp(fade * 0.95 * params.sparkBoost, 0, 1),
            kind: k % 2 == 0 ? .dot : .star
          )
        )
      }

    case .thread:
      // Minimalist warm dot orbited by a whimsical dotted arc thread with travelling beads.
      coreRx =
        16.5 * scaleJitter * params.bloom * (1 + params.breath * breathWave * amp) * boop.scaleX
      coreRy =
        16.5 * scaleJitter * params.bloom * (1 - params.breath * 0.7 * breathWave * amp)
        * boop.scaleY

      let steps = 40
      var arcPts: [WispPoint] = []
      var backPts: [WispPoint] = []
      arcPts.reserveCapacity(steps + 1)
      for i in 0...steps {
        let u = Double(i) / Double(steps)
        let angle =
          -Double.pi * 0.82 + u * Double.pi * 1.65 + tiltJitter + 0.14 * sin(motionT) * amp
        let radius =
          (33 + 6 * sin(u * Double.pi * 2 + seedPhase * 0.5)) * params.tighten * params.bloom
        let x = 50 + cos(angle) * radius + knotJitter(i)
        let y = 50 + floatY + sin(angle) * radius * 0.84
        arcPts.append(WispPoint(x: x, y: y))
        if i <= steps / 2 {
          backPts.append(
            WispPoint(
              x: 50 - cos(angle) * (radius * 0.72),
              y: 50 + floatY - sin(angle) * (radius * 0.62)
            )
          )
        }
      }
      let trimmedArc = maybeRetrace(arcPts)
      rawFront.append(
        WispStroke(
          points: trimmedArc,
          width: 3.1,
          opacity: 0.92,
          dashed: true,
          dash: [3.2, 5.4],
          back: false
        )
      )
      rawBack.append(
        WispStroke(
          points: maybeRetrace(backPts),
          width: 2.2,
          opacity: 0.48,
          dashed: true,
          dash: [2.2, 5.8],
          back: true
        )
      )

      // 3 travelling beads gliding along the arc thread.
      for k in 0..<3 {
        let pos = (0.16 + Double(k) * 0.33 + motionT * 0.22).truncatingRemainder(dividingBy: 1)
        let idx = min(steps, Int(floor(pos * Double(steps))))
        let nextIdx = min(steps, idx + 1)
        let frac = pos * Double(steps) - Double(idx)
        let bx = arcPts[idx].x + (arcPts[nextIdx].x - arcPts[idx].x) * frac
        let by = arcPts[idx].y + (arcPts[nextIdx].y - arcPts[idx].y) * frac
        sparks.append(
          WispSpark(
            x: bx,
            y: by,
            r: k == 1 ? 3.5 : 2.5,
            opacity: clamp(0.95 * max(params.sparkBoost, 0.55), 0, 1),
            kind: .dot
          )
        )
      }

    default:
      // `.loop` (and fallback for unrecognized future wisp variants):
      // Claude Duet flagship: warm circle crossed by a sweeping cursive double-loop ribbon.
      coreRx =
        25 * scaleJitter * params.bloom * (1 + params.breath * breathWave * amp) * boop.scaleX
      coreRy =
        25 * scaleJitter * params.bloom * (1 - params.breath * 0.8 * breathWave * amp + aspectJitter)
        * boop.scaleY

      let steps = 48
      var samples: [(point: WispPoint, front: Bool)] = []
      samples.reserveCapacity(steps + 1)
      for i in 0...steps {
        let u = Double(i) / Double(steps)
        let phi = (u - 0.5) * tau * 2 + Double.pi
        let env = sin(u * Double.pi)
        let ripple = 2.6 * amp * sin(u * Double.pi * 2 - motionT * 2.2)
        let lx =
          50
          + (u - 0.5) * 84 * params.tighten
          - 11.2 * sin(phi) * env * params.tighten
          + knotJitter(i)
        let ly =
          50
          + floatY
          - 13.8 * cos(phi) * env * params.tighten
          + 5 * (u - 0.5) * -tiltSign
          + ripple
        let pt = rotatePoint(lx, ly, angle: tiltJitter * 0.6, cx: 50, cy: 50 + floatY)
        let front = -cos(phi) >= -0.05
        samples.append((pt, front))
      }
      let trimmed: [(point: WispPoint, front: Bool)]
      if params.retrace {
        let lo = Int(floor(retraceStart * Double(steps)))
        let hi = max(lo + 2, Int(ceil(retraceEnd * Double(steps))) + 1)
        trimmed = sliceSamples(samples, start: lo, end: hi)
      } else {
        trimmed = samples
      }
      let split = splitByDepth(trimmed, width: 4.8, opacity: 0.96)
      rawBack.append(contentsOf: split.back)
      rawFront.append(contentsOf: split.front)

      for k in 0..<2 {
        let a = seedPhase + Double(k) * Double.pi + motionT * 0.75 * (k == 0 ? 1 : -1)
        let rOrbit = (35 + Double(k) * 5) * params.bloom
        sparks.append(
          WispSpark(
            x: 50 + cos(a) * rOrbit,
            y: 50 + floatY + sin(a) * (rOrbit * 0.62) - 4,
            r: 1.7 + 0.5 * sin(motionT * 3 + Double(k) * 2),
            opacity: clamp(0.55 * params.sparkBoost, 0, 1),
            kind: k == 0 ? .star : .dot
          )
        )
      }
    }

    // Celebratory extra sparks on `done` state.
    if state == .done {
      for k in 0..<4 {
        let a = -Double.pi * 0.85 + Double(k) * (Double.pi * 0.56) + 0.12 * sin(motionT * 2 + Double(k))
        let dist = 36 + Double(k % 2) * 5 + 2 * sin(motionT * 3 + Double(k)) * amp
        sparks.append(
          WispSpark(
            x: 50 + cos(a) * dist,
            y: 48 + floatY + sin(a) * dist * 0.85,
            r: k % 2 == 0 ? 2.6 : 1.9,
            opacity: 0.92,
            kind: .star
          )
        )
      }
    }

    // Exclamation-style pulse spark on `blocked` state.
    if state == .blocked {
      let pulse = frozen ? 1.0 : 0.72 + 0.28 * sin(motionT * 6)
      sparks.append(
        WispSpark(
          x: 50,
          y: 12 + floatY * 0.5,
          r: 3.1 * pulse,
          opacity: 0.98,
          kind: .star
        )
      )
    }

    // Radial spark burst on tap-to-boop!
    if boopBurst > 0.02, let age = boopAge {
      let progress = age / 0.55
      for k in 0..<4 {
        let a = Double(k) * (Double.pi / 2) + Double.pi / 4
        let dist = 24 + progress * 20
        sparks.append(
          WispSpark(
            x: coreCx + cos(a) * dist,
            y: coreCy + sin(a) * dist,
            r: 2.4 * boopBurst,
            opacity: clamp(boopBurst, 0, 1),
            kind: k % 2 == 0 ? .star : .dot
          )
        )
      }
    }

    let backStrokes = styleStrokes(
      rawBack, style: strokeStyle, seed: seed, opacityScale: params.strokeOpacity
    )
    let frontStrokes = styleStrokes(
      rawFront, style: strokeStyle, seed: seed + 101, opacityScale: params.strokeOpacity
    )

    let eyeClock = frozen ? 0 : safeT * vc.tempoScale + seedPhase
    let stateEyeY: Double = state == .thinking ? -2.2 : (state == .waiting ? 1.8 : 0)
    let eyeOffset = WispEyeOffset(
      x: 2.2 * sin(motionT * 0.85) * amp,
      y: stateEyeY + 1.1 * cos(motionT * 1.1) * amp,
      scale: params.eyeScale * (1 + 0.12 * boopBurst),
      blink: frozen ? 1 : AvatarMotion.blinkAt(eyeClock),
      happy: params.eyeHappy
    )

    return WispFrame(
      core: WispCore(
        cx: coreCx,
        cy: coreCy,
        rx: max(1, coreRx),
        ry: max(1, coreRy),
        rotation: coreRotation,
        opacity: params.coreOpacity
      ),
      backStrokes: backStrokes,
      frontStrokes: frontStrokes,
      sparks: sparks,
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
