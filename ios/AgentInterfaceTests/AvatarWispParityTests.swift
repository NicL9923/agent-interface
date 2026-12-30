import XCTest

@testable import AgentInterface

/// Checks `AvatarStyle`, `AvatarWisp`, and the vibe/boop helpers on `AvatarMotion` against the web's
/// answer key in `Motion/avatar-wisp.json`, written by `tests/avatars/avatar-wisp-parity.test.ts`.
/// After an intended web change, run `UPDATE_WISP=1 pnpm exec vitest run tests/avatars/avatar-wisp-parity.test.ts`,
/// commit the samples, and match the Swift engines until this passes.
@MainActor
final class AvatarWispParityTests: XCTestCase {
  private static let accuracy = 1e-4

  private struct Samples: Decodable {
    struct HashSample: Decodable {
      var seed: Int
      var index: Int
      var value: Double
    }
    struct ColorSample: Decodable {
      var hex: String
      var accent: String
      var highlight: String
      var shadow: String
      var wispInk: String
      var wispInkDark: String
    }
    struct VibeConfigSample: Decodable {
      var tempoScale: Double
      var amplitude: Double
      var still: Bool
    }
    struct VibeSample: Decodable {
      var vibe: String
      var config: VibeConfigSample
      var tempo: Double
      var pose: [String: Double]
      /// The same vibe partway through a spin.
      var spin: [String: Double]
    }
    struct BoopScaleSample: Decodable {
      var scaleX: Double
      var scaleY: Double
      var lift: Double
    }
    struct BoopSample: Decodable {
      var age: Double
      var scale: BoopScaleSample
    }
    struct TaperedSample: Decodable {
      var spine: [[Double]]
      var maxWidth: Double
      var polygon: [[Double]]
      var svgPath: String
    }
    struct TaperedTightSample: Decodable {
      var spine: [[Double]]
      var maxWidth: Double
      var polygon: [[Double]]
    }
    struct CubicSvgSample: Decodable {
      var coreContour: String
      var frontStroke: String
    }
    struct CubicSegmentSample: Decodable {
      var c1: [Double]
      var c2: [Double]
      var to: [Double]
    }
    struct CubicPathSample: Decodable {
      var start: [Double]
      var segments: [CubicSegmentSample]
      var closed: Bool
    }
    struct SketchEchoSample: Decodable {
      var spine: [[Double]]
      var seed: Int
      var points: [[Double]]
    }
    struct StrokeSample: Decodable {
      var points: [[Double]]
      var cubic: CubicPathSample?
      var width: Double
      var opacity: Double
      var dashed: Bool?
      var dash: [Double]?
      var taper: Bool?
      var closed: Bool?
      var back: Bool?
    }
    struct SparkSample: Decodable {
      var x: Double
      var y: Double
      var r: Double
      var opacity: Double
      var kind: String?
    }
    struct FlairResultSample: Decodable {
      var back: [StrokeSample]
      var front: [StrokeSample]
      var sparks: [SparkSample]
    }
    struct FlairSample: Decodable {
      var flair: String
      var t: Double
      var still: Bool
      var result: FlairResultSample
    }
    struct FrameInputSample: Decodable {
      var variant: String
      var seed: Int
      var state: String
      var t: Double
      var still: Bool
      var strokeStyle: String?
      var vibe: String?
      var boopAge: Double?
      var hasEyes: Bool?
    }
    struct CoreSample: Decodable {
      var cx: Double
      var cy: Double
      var rx: Double
      var ry: Double
      var rotation: Double
      var opacity: Double
      var contour: CubicPathSample
    }
    struct EyeOffsetSample: Decodable {
      var x: Double
      var y: Double
      var scale: Double
      var blink: Double
      var happy: Double
    }
    struct FrameDataSample: Decodable {
      var core: CoreSample
      var backStrokes: [StrokeSample]
      var frontStrokes: [StrokeSample]
      var sparks: [SparkSample]
      var eyeOffset: EyeOffsetSample
      var shakeX: Double
    }
    struct FrameSample: Decodable {
      var input: FrameInputSample
      var frame: FrameDataSample
    }

    var hashes: [HashSample]
    var colors: [ColorSample]
    var vibes: [VibeSample]
    var boops: [BoopSample]
    var tapered: TaperedSample
    var taperedTight: TaperedTightSample
    var cubicSvg: CubicSvgSample
    var sketchEcho: SketchEchoSample
    var flairs: [FlairSample]
    var frames: [FrameSample]
  }

  private func samples() throws -> Samples {
    let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .appendingPathComponent("Motion", isDirectory: true)
      .appendingPathComponent("avatar-wisp.json")
    return try JSONDecoder().decode(Samples.self, from: Data(contentsOf: url))
  }

  private func points(_ pairs: [[Double]]) -> [WispPoint] {
    pairs.map { WispPoint(x: $0[0], y: $0[1]) }
  }

  private func poseFields(_ pose: AvatarMotion.Pose) -> [String: Double] {
    [
      "yaw": pose.yaw, "lift": pose.lift, "shiftX": pose.shiftX, "roll": pose.roll,
      "scaleX": pose.scaleX, "scaleY": pose.scaleY, "gazeX": pose.gazeX, "gazeY": pose.gazeY,
      "blink": pose.blink, "trails": pose.trails, "sweep": pose.sweep,
      "symbolTilt": pose.symbolTilt, "pitch": pose.pitch, "eyeScale": pose.eyeScale,
      "ticks": pose.ticks, "tickSide": pose.tickSide,
    ]
  }

  private func assertPointsMatch(
    _ actual: [WispPoint], _ expected: [[Double]], _ label: String
  ) {
    XCTAssertEqual(actual.count, expected.count, "\(label) point count")
    for (i, (a, e)) in zip(actual, expected).enumerated() {
      XCTAssertEqual(a.x, e[0], accuracy: Self.accuracy, "\(label)[\(i)].x")
      XCTAssertEqual(a.y, e[1], accuracy: Self.accuracy, "\(label)[\(i)].y")
    }
  }

  private func assertCubicMatch(
    _ actual: WispCubicPath, _ expected: Samples.CubicPathSample, _ label: String
  ) {
    XCTAssertEqual(actual.closed, expected.closed, "\(label).closed")
    XCTAssertEqual(actual.start.x, expected.start[0], accuracy: Self.accuracy, "\(label).start.x")
    XCTAssertEqual(actual.start.y, expected.start[1], accuracy: Self.accuracy, "\(label).start.y")
    XCTAssertEqual(actual.segments.count, expected.segments.count, "\(label).segments count")
    for (i, (a, e)) in zip(actual.segments, expected.segments).enumerated() {
      XCTAssertEqual(a.c1.x, e.c1[0], accuracy: Self.accuracy, "\(label)[\(i)].c1.x")
      XCTAssertEqual(a.c1.y, e.c1[1], accuracy: Self.accuracy, "\(label)[\(i)].c1.y")
      XCTAssertEqual(a.c2.x, e.c2[0], accuracy: Self.accuracy, "\(label)[\(i)].c2.x")
      XCTAssertEqual(a.c2.y, e.c2[1], accuracy: Self.accuracy, "\(label)[\(i)].c2.y")
      XCTAssertEqual(a.to.x, e.to[0], accuracy: Self.accuracy, "\(label)[\(i)].to.x")
      XCTAssertEqual(a.to.y, e.to[1], accuracy: Self.accuracy, "\(label)[\(i)].to.y")
    }
  }

  private func assertStrokesMatch(
    _ actual: [WispStroke], _ expected: [Samples.StrokeSample], _ label: String
  ) {
    XCTAssertEqual(actual.count, expected.count, "\(label) stroke count")
    for (i, (a, e)) in zip(actual, expected).enumerated() {
      let item = "\(label)[\(i)]"
      XCTAssertEqual(a.width, e.width, accuracy: Self.accuracy, "\(item).width")
      XCTAssertEqual(a.opacity, e.opacity, accuracy: Self.accuracy, "\(item).opacity")
      XCTAssertEqual(a.dashed, e.dashed ?? false, "\(item).dashed")
      XCTAssertEqual(a.taper, e.taper ?? false, "\(item).taper")
      XCTAssertEqual(a.closed, e.closed ?? false, "\(item).closed")
      XCTAssertEqual(a.back, e.back ?? false, "\(item).back")
      XCTAssertEqual(a.dash?.count, e.dash?.count, "\(item).dash count")
      if let aDash = a.dash, let eDash = e.dash {
        for (j, (av, ev)) in zip(aDash, eDash).enumerated() {
          XCTAssertEqual(av, ev, accuracy: Self.accuracy, "\(item).dash[\(j)]")
        }
      }
      if let eCubic = e.cubic {
        if let aCubic = a.cubic {
          assertCubicMatch(aCubic, eCubic, "\(item).cubic")
        } else {
          XCTFail("\(item).cubic expected non-nil")
        }
      } else {
        XCTAssertNil(a.cubic, "\(item).cubic expected nil")
      }
      assertPointsMatch(a.points, e.points, "\(item).points")
    }
  }

  private func assertSparksMatch(
    _ actual: [WispSpark], _ expected: [Samples.SparkSample], _ label: String
  ) {
    XCTAssertEqual(actual.count, expected.count, "\(label) spark count")
    for (i, (a, e)) in zip(actual, expected).enumerated() {
      let item = "\(label)[\(i)]"
      XCTAssertEqual(a.x, e.x, accuracy: Self.accuracy, "\(item).x")
      XCTAssertEqual(a.y, e.y, accuracy: Self.accuracy, "\(item).y")
      XCTAssertEqual(a.r, e.r, accuracy: Self.accuracy, "\(item).r")
      XCTAssertEqual(a.opacity, e.opacity, accuracy: Self.accuracy, "\(item).opacity")
      XCTAssertEqual(a.kind.rawValue, e.kind ?? "dot", "\(item).kind")
    }
  }

  func testHashesMatchTheWeb() throws {
    let samples = try samples().hashes
    XCTAssertFalse(samples.isEmpty)
    for sample in samples {
      XCTAssertEqual(
        AvatarWisp.wispHash(sample.seed, sample.index),
        sample.value,
        accuracy: Self.accuracy,
        "seed=\(sample.seed) index=\(sample.index)"
      )
    }
  }

  func testOklchColorDerivationsMatchTheWeb() throws {
    let samples = try samples().colors
    XCTAssertFalse(samples.isEmpty)
    for sample in samples {
      XCTAssertEqual(AvatarStyle.deriveAccentColor(sample.hex), sample.accent, "accent \(sample.hex)")
      XCTAssertEqual(
        AvatarStyle.deriveHighlightColor(sample.hex), sample.highlight, "highlight \(sample.hex)"
      )
      XCTAssertEqual(AvatarStyle.deriveShadowColor(sample.hex), sample.shadow, "shadow \(sample.hex)")
      XCTAssertEqual(
        AvatarStyle.defaultWispInk(sample.hex, darkSurface: false), sample.wispInk,
        "wispInk \(sample.hex)"
      )
      XCTAssertEqual(
        AvatarStyle.defaultWispInk(sample.hex, darkSurface: true), sample.wispInkDark,
        "wispInkDark \(sample.hex)"
      )
    }
    // Invalid hex inputs return unchanged for derivations and fallback to dark/light ink by surface.
    XCTAssertNil(AvatarStyle.oklchFromHex("not-a-color"))
    XCTAssertNil(AvatarStyle.relativeLuminance("1084FE"))
    XCTAssertNil(AvatarStyle.contrastRatio("#1084FE", "bad"))
    XCTAssertEqual(AvatarStyle.deriveAccentColor("bad"), "bad")
    XCTAssertEqual(AvatarStyle.defaultWispInk("bad"), AvatarStyle.wispDarkInk)
    XCTAssertEqual(AvatarStyle.defaultWispInk("bad", darkSurface: true), AvatarStyle.wispLightInk)
  }

  func testVibesAndBoopScaleMatchTheWeb() throws {
    let all = try samples()
    XCTAssertEqual(all.vibes.count, AvatarVibe.all.count)
    let basePose = AvatarMotion.pose(.working, 1.25, reduce: false)
    let spinPose = AvatarMotion.pose(
      .working, 1.7, reduce: false,
      plan: AvatarMotion.Plan(gesture: AvatarMotion.Gesture(kind: .spin, side: 1, start: 1)))
    for sample in all.vibes {
      let vibe = AvatarVibe(rawValue: sample.vibe)
      let cfg = AvatarStyle.vibeConfig(vibe)
      XCTAssertEqual(cfg.tempoScale, sample.config.tempoScale, accuracy: Self.accuracy, sample.vibe)
      XCTAssertEqual(cfg.amplitude, sample.config.amplitude, accuracy: Self.accuracy, sample.vibe)
      XCTAssertEqual(cfg.still, sample.config.still, sample.vibe)
      XCTAssertEqual(
        AvatarMotion.vibeTempo(1.08, vibe: vibe), sample.tempo, accuracy: Self.accuracy, sample.vibe
      )
      let actualPose = poseFields(AvatarMotion.applyVibePose(basePose, vibe: vibe))
      XCTAssertEqual(Set(actualPose.keys), Set(sample.pose.keys), "\(sample.vibe) pose fields")
      for (key, value) in sample.pose {
        XCTAssertEqual(
          actualPose[key] ?? .nan, value, accuracy: Self.accuracy, "\(sample.vibe) pose.\(key)"
        )
      }
      let actualSpin = poseFields(AvatarMotion.applyVibePose(spinPose, vibe: vibe))
      XCTAssertEqual(Set(actualSpin.keys), Set(sample.spin.keys), "\(sample.vibe) spin fields")
      for (key, value) in sample.spin {
        XCTAssertEqual(
          actualSpin[key] ?? .nan, value, accuracy: Self.accuracy, "\(sample.vibe) spin.\(key)"
        )
      }
    }

    XCTAssertFalse(all.boops.isEmpty)
    for sample in all.boops {
      let actual = AvatarMotion.boopScale(sample.age)
      XCTAssertEqual(actual.scaleX, sample.scale.scaleX, accuracy: Self.accuracy, "boop \(sample.age) scaleX")
      XCTAssertEqual(actual.scaleY, sample.scale.scaleY, accuracy: Self.accuracy, "boop \(sample.age) scaleY")
      XCTAssertEqual(actual.lift, sample.scale.lift, accuracy: Self.accuracy, "boop \(sample.age) lift")
    }
    XCTAssertEqual(AvatarMotion.boopScale(nil), AvatarBoopScale(scaleX: 1, scaleY: 1, lift: 0))
  }

  func testTaperedRibbonAndSketchEchoMatchTheWeb() throws {
    let all = try samples()
    let taperedSpine = points(all.tapered.spine)
    let polygon = AvatarWisp.taperedRibbonPolygon(taperedSpine, maxWidth: all.tapered.maxWidth)
    assertPointsMatch(polygon, all.tapered.polygon, "tapered.polygon")
    XCTAssertEqual(AvatarWisp.pointsToSvgPath(polygon, closed: true), all.tapered.svgPath)

    let tightSpine = points(all.taperedTight.spine)
    let tightPoly = AvatarWisp.taperedRibbonPolygon(tightSpine, maxWidth: all.taperedTight.maxWidth)
    assertPointsMatch(tightPoly, all.taperedTight.polygon, "taperedTight.polygon")

    let sampleLoop = AvatarWisp.wispFrame(
      variant: .loop, seed: 12, state: .idle, t: 0, still: true
    )
    XCTAssertEqual(
      AvatarWisp.cubicPathToSvgPath(sampleLoop.core.contour), all.cubicSvg.coreContour
    )
    let frontCubic = try XCTUnwrap(sampleLoop.frontStrokes.first?.cubic)
    XCTAssertEqual(AvatarWisp.cubicPathToSvgPath(frontCubic), all.cubicSvg.frontStroke)

    let echoSpine = points(all.sketchEcho.spine)
    let echo = AvatarWisp.sketchEchoPoints(echoSpine, seed: all.sketchEcho.seed)
    assertPointsMatch(echo, all.sketchEcho.points, "sketchEcho.points")
  }

  func testFlairStrokesMatchTheWeb() throws {
    let flairs = try samples().flairs
    XCTAssertEqual(flairs.count, AvatarFlair.all.count * 2)
    for sample in flairs {
      let label = "flair=\(sample.flair) t=\(sample.t) still=\(sample.still)"
      let actual = AvatarWisp.flairStrokes(
        AvatarFlair(rawValue: sample.flair), t: sample.t, still: sample.still
      )
      assertStrokesMatch(actual.back, sample.result.back, "\(label) back")
      assertStrokesMatch(actual.front, sample.result.front, "\(label) front")
      assertSparksMatch(actual.sparks, sample.result.sparks, "\(label) sparks")
    }
  }

  func testWispFramesMatchTheWeb() throws {
    let frames = try samples().frames
    XCTAssertGreaterThan(frames.count, 35)
    for sample in frames {
      let input = sample.input
      let state = try XCTUnwrap(ActivityState(rawValue: input.state), input.state)
      let label =
        "\(input.variant) seed=\(input.seed) state=\(input.state) t=\(input.t) still=\(input.still) stroke=\(input.strokeStyle ?? "smooth") vibe=\(input.vibe ?? "-") eyes=\(input.hasEyes ?? false)"
      let actual = AvatarWisp.wispFrame(
        variant: WispVariant(rawValue: input.variant),
        seed: input.seed,
        state: state,
        t: input.t,
        still: input.still,
        strokeStyle: input.strokeStyle.map(WispStrokeStyle.init(rawValue:)) ?? .smooth,
        vibe: input.vibe.map(AvatarVibe.init(rawValue:)),
        boopAge: input.boopAge,
        hasEyes: input.hasEyes ?? false
      )
      let expected = sample.frame
      XCTAssertEqual(actual.core.cx, expected.core.cx, accuracy: Self.accuracy, "\(label) core.cx")
      XCTAssertEqual(actual.core.cy, expected.core.cy, accuracy: Self.accuracy, "\(label) core.cy")
      XCTAssertEqual(actual.core.rx, expected.core.rx, accuracy: Self.accuracy, "\(label) core.rx")
      XCTAssertEqual(actual.core.ry, expected.core.ry, accuracy: Self.accuracy, "\(label) core.ry")
      XCTAssertEqual(
        actual.core.rotation, expected.core.rotation, accuracy: Self.accuracy, "\(label) core.rotation"
      )
      XCTAssertEqual(
        actual.core.opacity, expected.core.opacity, accuracy: Self.accuracy, "\(label) core.opacity"
      )
      assertCubicMatch(actual.core.contour, expected.core.contour, "\(label) core.contour")
      assertStrokesMatch(actual.backStrokes, expected.backStrokes, "\(label) backStrokes")
      assertStrokesMatch(actual.frontStrokes, expected.frontStrokes, "\(label) frontStrokes")
      assertSparksMatch(actual.sparks, expected.sparks, "\(label) sparks")
      XCTAssertEqual(
        actual.eyeOffset.x, expected.eyeOffset.x, accuracy: Self.accuracy, "\(label) eyeOffset.x"
      )
      XCTAssertEqual(
        actual.eyeOffset.y, expected.eyeOffset.y, accuracy: Self.accuracy, "\(label) eyeOffset.y"
      )
      XCTAssertEqual(
        actual.eyeOffset.scale, expected.eyeOffset.scale, accuracy: Self.accuracy,
        "\(label) eyeOffset.scale"
      )
      XCTAssertEqual(
        actual.eyeOffset.blink, expected.eyeOffset.blink, accuracy: Self.accuracy,
        "\(label) eyeOffset.blink"
      )
      XCTAssertEqual(
        actual.eyeOffset.happy, expected.eyeOffset.happy, accuracy: Self.accuracy,
        "\(label) eyeOffset.happy"
      )
      XCTAssertEqual(actual.shakeX, expected.shakeX, accuracy: Self.accuracy, "\(label) shakeX")
    }
  }

  func testPresetsAndRandomAvatarGenerator() {
    XCTAssertEqual(
      AvatarStyle.avatarPresets.map(\.id),
      [
        "duet-loop", "starlight-orbit", "paper-ribbon", "forest-spirit",
        "space-ranger", "cozy-cat", "retro-bot", "sunny-sprout",
      ]
    )
    XCTAssertEqual(AvatarStyle.avatarPresets.filter { $0.avatar.mode == .wisp }.count, 4)
    XCTAssertEqual(AvatarStyle.avatarPresets.filter { $0.avatar.mode == .geometric }.count, 4)

    var step = 0
    let deterministic: () -> Double = {
      defer { step += 1 }
      return Double((step * 37) % 100) / 100.0
    }
    let wisp = AvatarStyle.randomAvatar(mode: .wisp, using: deterministic)
    XCTAssertEqual(wisp.mode, .wisp)
    XCTAssertNotNil(wisp.variant)
    XCTAssertNotNil(wisp.seed)

    let character = AvatarStyle.randomAvatar(mode: .geometric, using: deterministic)
    XCTAssertEqual(character.mode, .geometric)
    XCTAssertNotNil(character.shape)
    XCTAssertNotEqual(character.eyes, AvatarEyes.none)
  }
}
