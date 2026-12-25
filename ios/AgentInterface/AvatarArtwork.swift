import SwiftUI

/// Static artwork from src/components/Avatar.tsx, parsed once.
private enum AvatarArt {
  static let hatCrown = AvatarPathData.hatCrown.path
  static let hatBand = AvatarPathData.hatBand.path
  static let hatBrim = AvatarPathData.hatBrim.path
  static let beanieDome = AvatarPathData.beanieDome.path
  static let beanieCuff = AvatarPathData.beanieCuff.path
  static let beanieRibs = AvatarPathData.beanieRibs.path
  static let crownBody = AvatarPathData.crownBody.path
  static let crownBand = AvatarPathData.crownBand.path
  static let headphonesOuterBand = AvatarPathData.headphonesOuterBand.path
  static let headphonesInnerBand = AvatarPathData.headphonesInnerBand.path
  static let sproutStem = AvatarPathData.sproutStem.path
  static let sproutLeafLeft = AvatarPathData.sproutLeafLeft.path
  static let sproutLeafRight = AvatarPathData.sproutLeafRight.path
  static let antennaBase = AvatarPathData.antennaBase.path
  static let antennaStem = AvatarPathData.antennaStem.path
  static let bowLeft = AvatarPathData.bowLeft.path
  static let bowRight = AvatarPathData.bowRight.path
  static let shadesLens = AvatarPathData.shadesLens.path
  static let shadesGlint = AvatarPathData.shadesGlint.path
  static let monocleChain = AvatarPathData.monocleChain.path
  static let starLens = AvatarPathData.starLens.path
  static let sleepyEyeLower = AvatarPathData.sleepyEyeLower.path
  static let sleepyEyeLid = AvatarPathData.sleepyEyeLid.path
  static let catEye = AvatarPathData.catEye.path
  static let mouthSmile = AvatarPathData.mouthSmile.path
  static let mouthCat = AvatarPathData.mouthCat.path
  static let mouthMustache = AvatarPathData.mouthMustache.path
  static let soft3dHighlight = AvatarPathData.soft3dHighlight.path
  static let patternSplit = AvatarPathData.patternSplit.path
  static let bang = AvatarPathData.bang.path
  static let spark = AvatarPathData.spark.path
  static let happyEye = AvatarPathData.happyEye.path
  static let unitCircle = circle(0, 0, 1)
  static let grainShadowA = grainGrid(dx: 2, dy: 2, r: 1.0)
  static let grainHighlight = grainGrid(dx: 6, dy: 6, r: 0.9)
  static let grainShadowB = grainGrid(dx: 6, dy: 2, r: 0.6)
  static let trailColors = ["#ff729d", "#85bcfb", "#b790fc", "#92d899"].map { Color(hex: $0) }
  static let trailOrbits: [(Double, Double, Double)] = [
    (58, 13, -0.24), (56, 16, 0.16), (60, 11, 0.38), (54, 18, -0.48),
  ]
  static let blush = Color(hex: "#FF7A9E").opacity(0.4)
  static let shadesFill = Color(hex: "#1F2329")
  static let shadesStroke = Color(hex: "#14171C")
  static let monocleGlass = Color(hex: "#FFF8DC").opacity(0.18)
  static let monocleGold = Color(hex: "#E0A82E")
  static let starGlassesFill = Color(hex: "#FFE45E").opacity(0.22)
  static let starGlassesStroke = Color(hex: "#F5B82E")
  static let hatCrownColor = Color(hex: "#3a2f28")
  static let hatBandColor = Color(hex: "#b48156")
  static let hatBrimColor = Color(hex: "#302925")
  static let crownFill = Color(hex: "#F4B942")
  static let crownStroke = Color(hex: "#C58B1B")
  static let crownBandFill = Color(hex: "#E09F24")
  static let crownJewel = Color(hex: "#FFF4C8")
  static let headphonesBand = Color(hex: "#34383F")
  static let headphonesCup = Color(hex: "#2A2D33")
  static let sproutStemColor = Color(hex: "#3B8C52")
  static let sproutLeafLeftColor = Color(hex: "#52B76A")
  static let sproutLeafRightColor = Color(hex: "#6BCB77")
  static let haloOuter = Color(hex: "#F7C948")
  static let haloInner = Color(hex: "#FFF4C2").opacity(0.85)
  static let antennaMetal = Color(hex: "#4A5260")
  static let antennaBulb = Color(hex: "#FFCE45")
  static let antennaGlint = Color(hex: "#FFFDF5")
  static let bowRibbon = Color(hex: "#FF5D8F")
  static let bowKnot = Color(hex: "#E03E72")
  static func circle(_ x: Double, _ y: Double, _ r: Double) -> Path {
    Path(ellipseIn: CGRect(x: x - r, y: y - r, width: r * 2, height: r * 2))
  }
  static func ellipse(_ x: Double, _ y: Double, _ rx: Double, _ ry: Double) -> Path {
    Path(ellipseIn: CGRect(x: x - rx, y: y - ry, width: rx * 2, height: ry * 2))
  }
  private static func grainGrid(dx: Double, dy: Double, r: Double) -> Path {
    var path = Path()
    for y in stride(from: 0.0, to: 104.0, by: 8.0) {
      for x in stride(from: 0.0, to: 104.0, by: 8.0) {
        path.addEllipse(in: CGRect(x: x + dx - r, y: y + dy - r, width: r * 2, height: r * 2))
      }
    }
    return path
  }
}

/// The held props from `PropArt` in src/components/Avatar.tsx. Their colors are fixed, as on
/// the web, so a prop reads the same on any body color and in light or dark appearance.
private enum AvatarPropArt {
  static let handle = AvatarPathData.handle.path
  static let lensGlint = AvatarPathData.lensGlint.path
  static let screen = Path(
    roundedRect: CGRect(x: -21, y: -23, width: 42, height: 27), cornerRadius: 4, style: .circular)
  static let keyboard = AvatarPathData.keyboard.path
  static let pageLeft = AvatarPathData.pageLeft.path
  static let pageRight = AvatarPathData.pageRight.path
  static let textLines = AvatarPathData.textLines.path
  static let spine = AvatarPathData.spine.path
  static let paper = Path(
    roundedRect: CGRect(x: -15, y: 2, width: 26, height: 20), cornerRadius: 2.5, style: .circular)
  static let pencil = Path(
    roundedRect: CGRect(x: -3.2, y: -22, width: 6.4, height: 22), cornerRadius: 1.2,
    style: .circular)
  static let eraser = AvatarPathData.eraser.path
  static let tip = AvatarPathData.tip.path
  static let ink = Color(hex: "#2b201b")
  static let handleWood = Color(hex: "#b07a4a")
  static let lensGlass = Color(hex: "#d9f2ff").opacity(0.55)
  static let screenFill = Color(hex: "#cfd5dc")
  static let screenDot = Color(hex: "#9aa4ae")
  static let keyboardFill = Color(hex: "#aab3bc")
  static let ledGreen = Color(hex: "#7bd88f")
  static let pageFill = Color(hex: "#fff8ec")
  static let pageLines = Color(hex: "#b9ab96")
  static let spineRed = Color(hex: "#c0503a")
  static let noteLines = Color(hex: "#9db7d6")
  static let pencilBody = Color(hex: "#ffc94a")
  static let eraserPink = Color(hex: "#f28fa0")
  static let tipWood = Color(hex: "#f2d1a8")

  static func style(_ width: Double) -> StrokeStyle {
    StrokeStyle(lineWidth: width, lineCap: .round, lineJoin: .round)
  }
  /// Fills a shape and traces it with the web's dark outline.
  static func outlined(_ context: GraphicsContext, _ path: Path, _ fill: Color) {
    context.fill(path, with: .color(fill))
    context.stroke(path, with: .color(ink), style: style(2.2))
  }

  /// Draws a prop in avatar units, positioned by `propMotion` and scaled by `grow`.
  static func draw(_ root: GraphicsContext, prop: AvatarProp, t: Double, grow: Double) {
    let place = AvatarMotion.propMotion(prop, t)
    let scale = grow * (prop == .search ? 1.3 : 1)
    guard scale > 0.001 else { return }
    var context = root
    context.translateBy(x: place.x, y: place.y)
    context.rotate(by: .degrees(place.rotate))
    context.scaleBy(x: scale, y: scale)
    switch prop {
    case .search:
      context.stroke(handle, with: .color(ink), style: style(6.5))
      context.stroke(handle, with: .color(handleWood), style: style(3.6))
      let lens = AvatarArt.circle(0, 0, 11)
      context.fill(lens, with: .color(lensGlass))
      context.stroke(lens, with: .color(ink), style: style(3.4))
      context.stroke(lensGlint, with: .color(.white.opacity(0.9)), style: style(2))
    case .computer:
      outlined(context, screen, screenFill)
      context.fill(AvatarArt.circle(0, -10, 3), with: .color(screenDot))
      outlined(context, keyboard, keyboardFill)
      context.fill(
        AvatarArt.circle(16, 7, 1.1), with: .color(ledGreen.opacity(0.5 + 0.5 * sin(t * 5))))
    case .read:
      outlined(context, pageLeft, pageFill)
      outlined(context, pageRight, pageFill)
      context.stroke(textLines, with: .color(pageLines), style: style(1.4))
      context.stroke(spine, with: .color(spineRed), style: style(3))
    case .write:
      var note = context
      note.translateBy(x: 0, y: 12)
      note.rotate(by: .degrees(-8))
      note.translateBy(x: 0, y: -12)
      outlined(note, paper, pageFill)
      // The first line writes itself out, then starts over.
      var lines = Path()
      lines.move(to: CGPoint(x: -10, y: 9))
      lines.addLine(to: CGPoint(x: -10 + 16 * (t * 0.5).truncatingRemainder(dividingBy: 1), y: 9))
      lines.move(to: CGPoint(x: -10, y: 15))
      lines.addLine(to: CGPoint(x: 2, y: 15))
      note.stroke(lines, with: .color(noteLines), style: style(1.6))
      var pen = context
      pen.rotate(by: .degrees(38))
      outlined(pen, pencil, pencilBody)
      outlined(pen, eraser, eraserPink)
      outlined(pen, tip, tipWood)
    }
  }
}

/// Resolved avatar palette derived once outside the animation timeline rather than per frame.
struct AvatarPaint {
  var body: Color
  var accent: Color
  var highlight: Color
  var shadow: Color
  var edge: Color?
  var ink: Color
  var eyeInk: Color
  var wispInk: Color

  init(avatar: AvatarConfig, darkSurface: Bool) {
    let isWisp = avatar.mode == .wisp
    let colorHex = avatar.color ?? (isWisp ? "#D97757" : "#1084FE")
    body = Color(hex: colorHex)
    let faceInk = Color(hex: AvatarMotion.faceInk(colorHex))
    ink = faceInk
    eyeInk = avatar.eyeColor.map { Color(hex: $0) } ?? faceInk
    edge = AvatarMotion.bodyEdge(colorHex).map { Color(hex: $0) }
    if isWisp {
      wispInk = Color(hex: avatar.inkColor ?? AvatarStyle.defaultWispInk(colorHex, darkSurface: darkSurface))
      highlight = (avatar.coreStyle ?? .solid) == .soft ? Color(hex: AvatarStyle.deriveHighlightColor(colorHex)) : body
      accent = body
      shadow = body
    } else {
      let finish = avatar.finish ?? .flat
      let pattern = avatar.pattern ?? .plain
      let headwear = avatar.effectiveHeadwear
      let flair = avatar.flair ?? .plain
      let needsAccent = finish == .duotone || pattern == .belly || pattern == .stripes || pattern == .spots
        || pattern == .split || headwear == .beanie || headwear == .crown || headwear == .headphones || flair != .plain
      let needsHighlight = finish == .soft3D || finish == .grain || headwear == .beanie
      let needsShadow = finish == .soft3D || finish == .grain || headwear == .beanie
      accent = needsAccent ? Color(hex: avatar.accentColor ?? AvatarStyle.deriveAccentColor(colorHex)) : body
      highlight = needsHighlight ? Color(hex: AvatarStyle.deriveHighlightColor(colorHex)) : body
      shadow = needsShadow ? Color(hex: AvatarStyle.deriveShadowColor(colorHex)) : body
      wispInk = finish == .ink ? Color(hex: AvatarStyle.defaultWispInk(colorHex)) : faceInk
    }
  }
}

/// Draws one frame of a drawn avatar (geometric character in 116-unit viewBox or wisp in 100-unit box).
struct AvatarArtwork {
  var avatar: AvatarConfig
  var state: ActivityState
  var frame: AvatarMotion.Frame
  var body: Path
  var bodyColor: Color
  /// The avatar's point size. Emphasis marks are lost at list sizes, so only larger ones draw them.
  var size: Double = 48
  /// Whether the avatar sits on a dark UI surface (used to pick high-contrast auto wisp ink).
  var darkSurface: Bool = false
  var paint: AvatarPaint

  init(
    avatar: AvatarConfig, state: ActivityState, frame: AvatarMotion.Frame, body: Path,
    bodyColor: Color, size: Double = 48, darkSurface: Bool = false, paint: AvatarPaint? = nil
  ) {
    self.avatar = avatar
    self.state = state
    self.frame = frame
    self.body = body
    self.bodyColor = bodyColor
    self.size = size
    self.darkSurface = darkSurface
    self.paint = paint ?? AvatarPaint(avatar: avatar, darkSurface: darkSurface)
  }

  func draw(_ root: GraphicsContext) {
    if avatar.mode == .wisp {
      drawWisp(root)
    } else {
      drawGeometric(root)
    }
  }

  private func roundStroke(_ width: Double) -> StrokeStyle {
    StrokeStyle(lineWidth: width, lineCap: .round, lineJoin: .round)
  }

  private func wispOpticalScale(_ size: Double) -> Double {
    if size <= 28 { return 1.16 }
    if size <= 44 { return 1.06 }
    return 1.0
  }

  private func cubicPath(_ cubic: WispCubicPath) -> Path {
    var path = Path()
    path.move(to: cubic.start.cgPoint)
    for seg in cubic.segments {
      path.addCurve(to: seg.to.cgPoint, control1: seg.c1.cgPoint, control2: seg.c2.cgPoint)
    }
    if cubic.closed { path.closeSubpath() }
    return path
  }

  private func drawWispStrokes(
    _ context: GraphicsContext, strokes: [WispStroke], color: Color, widthScale: Double = 1
  ) {
    for stroke in strokes {
      let scaledWidth = stroke.width * widthScale
      if stroke.taper {
        guard stroke.points.count >= 2 else { continue }
        let poly = AvatarWisp.taperedRibbonPolygon(stroke.points, maxWidth: scaledWidth)
        guard poly.count >= 3 else { continue }
        var path = Path()
        path.addLines(poly.map(\.cgPoint))
        path.closeSubpath()
        context.fill(path, with: .color(color.opacity(stroke.opacity)))
      } else {
        let path: Path
        if let cubic = stroke.cubic {
          path = cubicPath(cubic)
        } else {
          guard stroke.points.count >= 2 else { continue }
          var poly = Path()
          poly.addLines(stroke.points.map(\.cgPoint))
          if stroke.closed { poly.closeSubpath() }
          path = poly
        }
        let dash: [CGFloat]
        if stroke.dashed {
          let raw = stroke.dash ?? [0.1, 8.8]
          dash =
            raw.count >= 2
            ? [CGFloat(raw[0]), CGFloat(raw[1] * widthScale)]
            : raw.map { CGFloat($0) }
        } else {
          dash = []
        }
        let style = StrokeStyle(
          lineWidth: scaledWidth, lineCap: .round, lineJoin: .round, dash: dash)
        context.stroke(path, with: .color(color.opacity(stroke.opacity)), style: style)
      }
    }
  }

  private func drawSparks(
    _ context: GraphicsContext, sparks: [WispSpark], starColor: Color, dotColor: Color
  ) {
    for spark in sparks {
      if spark.kind == .star {
        var star = context
        star.translateBy(x: spark.x, y: spark.y)
        let s = spark.r / 10
        star.scaleBy(x: s, y: s)
        star.fill(AvatarArt.spark, with: .color(starColor.opacity(spark.opacity)))
      } else {
        context.fill(
          AvatarArt.circle(spark.x, spark.y, spark.r),
          with: .color(dotColor.opacity(spark.opacity)))
      }
    }
  }

  private func drawHeldProp(_ root: GraphicsContext) {
    // A held prop pops in when the harness starts a new kind of tool. It sits outside the body's
    // transform, so the avatar sways and looks at it while the prop keeps its own motion.
    guard let prop = frame.prop else { return }
    var held = root
    held.opacity = AvatarMotion.smoothstep(frame.propAge / 0.2)
    guard held.opacity > 0.001 else { return }
    held.drawLayerIfTranslucent { context in
      AvatarPropArt.draw(
        context, prop: prop, t: frame.clock, grow: AvatarMotion.popIn(frame.propAge / 0.4))
    }
  }

  private func drawWisp(_ root: GraphicsContext) {
    let variant = avatar.variant ?? .loop
    let strokeStyle = avatar.strokeStyle ?? .smooth
    let coreStyle = avatar.coreStyle ?? .solid
    let wispEyeStyle = avatar.effectiveWispEyes
    let hasEyes = wispEyeStyle != .plain
    let wispInk = paint.wispInk
    let wispEdge = paint.edge
    let opticalScale = wispOpticalScale(size)
    let isStill = frame.still || AvatarStyle.vibeConfig(avatar.vibe).still
    let wisp = AvatarWisp.wispFrame(
      variant: variant, seed: avatar.seed ?? 0, state: state, t: frame.t, still: isStill,
      strokeStyle: strokeStyle, vibe: avatar.vibe, boopAge: frame.boopAge, hasEyes: hasEyes)

    var scene = root
    if wisp.shakeX != 0 { scene.translateBy(x: wisp.shakeX, y: 0) }

    drawWispStrokes(scene, strokes: wisp.backStrokes, color: wispInk, widthScale: opticalScale)

    if coreStyle != .plain {
      let pebble = cubicPath(wisp.core.contour)
      var coreCtx = scene
      coreCtx.opacity = wisp.core.opacity
      coreCtx.drawLayerIfTranslucent { layer in
        switch coreStyle {
        case .solid:
          layer.fill(pebble, with: .color(bodyColor))
          if let wispEdge {
            layer.stroke(
              pebble, with: .color(wispEdge), style: StrokeStyle(lineWidth: 2.2))
          }
        case .soft:
          var soft = layer
          soft.translateBy(x: wisp.core.cx, y: wisp.core.cy)
          soft.scaleBy(x: 1.08, y: 1.08)
          soft.translateBy(x: -wisp.core.cx, y: -wisp.core.cy)
          let gradient = Gradient(stops: [
            .init(
              color: paint.highlight.opacity(0.98),
              location: 0),
            .init(color: bodyColor.opacity(0.88), location: 0.58),
            .init(color: bodyColor.opacity(0), location: 1),
          ])
          let center = CGPoint(
            x: wisp.core.cx - wisp.core.rx * 0.16,
            y: wisp.core.cy - wisp.core.ry * 0.24)
          let radius = max(wisp.core.rx, wisp.core.ry) * 1.16
          soft.fill(
            pebble,
            with: .radialGradient(gradient, center: center, startRadius: 0, endRadius: radius))
        case .ring:
          layer.stroke(pebble, with: .color(bodyColor), style: roundStroke(3.8))
        default:
          break
        }
      }
    }

    if hasEyes {
      let wispEyeInk = (coreStyle == .solid || coreStyle == .soft) ? paint.ink : wispInk
      let eyeSpacing = 7.5 * (wisp.core.rx / 33.5)
      let wispEyeScale = (wisp.core.rx / 33.5) * 0.88 * wisp.eyeOffset.scale
      let eyeBlink = max(wisp.eyeOffset.blink, 0.08)
      for direction in [-1.0, 1.0] {
        var eyeCtx = scene
        eyeCtx.opacity = wisp.core.opacity
        eyeCtx.translateBy(
          x: wisp.core.cx + wisp.eyeOffset.x + direction * eyeSpacing,
          y: wisp.core.cy + wisp.eyeOffset.y)
        if wisp.eyeOffset.happy > 0.5 {
          let s = wispEyeScale * 0.52
          eyeCtx.scaleBy(x: s, y: s)
          eyeCtx.stroke(AvatarArt.happyEye, with: .color(wispEyeInk), style: roundStroke(4.5))
        } else {
          eyeCtx.scaleBy(x: wispEyeScale, y: wispEyeScale * eyeBlink)
          if wispEyeStyle == .dots {
            eyeCtx.fill(AvatarArt.circle(0, 0, 3.4), with: .color(wispEyeInk))
          } else if wispEyeStyle == .oval {
            eyeCtx.fill(
              Path(
                roundedRect: CGRect(x: -3.4, y: -6.2, width: 6.8, height: 12.4), cornerRadius: 3.4,
                style: .circular), with: .color(wispEyeInk))
          } else if wispEyeStyle == .spark {
            eyeCtx.scaleBy(x: 0.6, y: 0.6)
            eyeCtx.fill(AvatarArt.spark, with: .color(wispEyeInk))
          }
        }
      }
    }

    drawWispStrokes(scene, strokes: wisp.frontStrokes, color: wispInk, widthScale: opticalScale)

    if !wisp.sparks.isEmpty {
      let dotSparkColor = wispEdge != nil ? wispInk : bodyColor
      drawSparks(scene, sparks: wisp.sparks, starColor: wispInk, dotColor: dotSparkColor)
    }

    drawHeldProp(root)
  }

  private func drawGeometric(_ root: GraphicsContext) {
    let pose = frame.pose
    let face = frame.expression
    let bang = frame.morph.bang
    let symbolic = bang
    let color = paint.body
    let rawEyes = avatar.eyes ?? .oval
    let style: AvatarEyes = AvatarEyes.all.contains(rawEyes) ? rawEyes : .oval
    let finish = avatar.finish ?? .flat
    let pattern = avatar.pattern ?? .plain
    let mouth = avatar.mouth ?? .plain
    let headwear = avatar.effectiveHeadwear
    let eyewear = avatar.effectiveEyewear
    let flair = avatar.flair ?? .plain
    let accentColor = paint.accent
    let highlightColor = paint.highlight
    let shadowColor = paint.shadow
    let anchor = AvatarGeometry.face(for: avatar)
    let edge = paint.edge
    let ink = paint.ink
    let eyeInk = paint.eyeInk
    let eyeScale = anchor.scale
    let eyeWidth = avatar.eyeWidth ?? 1
    let eyeHeight = avatar.eyeHeight ?? 1
    let eyeSpacing = avatar.eyeSpacing ?? 1
    let rig = AvatarMotion.faceRig(
      anchor, pose: pose, state: state, eyes: style, eyeWidth: eyeWidth, eyeSpacing: eyeSpacing)
    let fit = rig.fit
    let eyeY = rig.eyeY
    let open = max(face.open * pose.blink * eyeHeight * eyeScale, 0.04)
    // A pitched face rolls everything painted on it around the sphere.
    let roll = rig.roll
    // Dots replace pills outright; other eye styles shrink toward a dot instead.
    let drawsPill = style == .oval
    let dotShrink = drawsPill ? 1 + 0.12 * face.dot : 1 - 0.3 * face.dot
    let pillHeight = 25 - 14 * face.dot
    let isStill = frame.still || AvatarStyle.vibeConfig(avatar.vibe).still
    let flairData =
      flair != .plain ? AvatarWisp.flairStrokes(flair, t: frame.clock, still: isStill) : nil

    let bodyOpacity = 1 - AvatarMotion.smoothstep(symbolic)
    if bodyOpacity > 0.001 {
      var group = root
      group.opacity = bodyOpacity
      group.translateBy(x: pose.shiftX, y: pose.lift)
      group.translateBy(x: 50, y: 60)
      group.rotate(by: .degrees(pose.roll))
      group.translateBy(x: -50, y: -60)
      group.translateBy(x: 50, y: 94)
      group.scaleBy(x: pose.scaleX * (1 - 0.3 * bang), y: pose.scaleY)
      group.translateBy(x: -50, y: -94)
      let bodyScale = 1 - 0.45 * symbolic
      group.translateBy(x: 50, y: 50)
      group.scaleBy(x: bodyScale, y: bodyScale)
      group.translateBy(x: -50, y: -50)
      group.drawLayerIfTranslucent { layer in
        let arcs =
          frame.trailLevel > 0.01
          ? AvatarArt.trailOrbits.enumerated().map { i, orbit in
            AvatarMotion.orbitArcs(
              head: -frame.sweep - Double(i) * 0.9, length: 1.5, rx: orbit.0, ry: orbit.1,
              tilt: orbit.2)
          } : []
        func trails(front: Bool) {
          guard !arcs.isEmpty else { return }
          var trail = layer
          trail.opacity = frame.trailLevel * 0.9
          trail.drawLayer { context in
            for (i, arc) in arcs.enumerated() {
              for run in front ? arc.front : arc.back {
                var path = Path()
                path.addLines(run)
                context.stroke(path, with: .color(AvatarArt.trailColors[i]), style: roundStroke(3))
              }
            }
          }
        }
        trails(front: false)
        if let flairData, !flairData.back.isEmpty {
          drawWispStrokes(layer, strokes: flairData.back, color: accentColor)
        }
        // Nonzero filling leaves a hole, such as a mug's handle, wound against the outside open.
        drawGeometricBodyFill(
          layer, finish: finish, accentColor: accentColor, highlightColor: highlightColor,
          shadowColor: shadowColor)

        var clippedBody = layer
        clippedBody.clip(to: body)
        if finish == .grain {
          clippedBody.fill(AvatarArt.grainShadowA, with: .color(shadowColor.opacity(0.2)))
          clippedBody.fill(AvatarArt.grainHighlight, with: .color(highlightColor.opacity(0.22)))
          clippedBody.fill(AvatarArt.grainShadowB, with: .color(shadowColor.opacity(0.14)))
        }
        if finish == .soft3D {
          clippedBody.stroke(
            AvatarArt.soft3dHighlight, with: .color(highlightColor.opacity(0.38)),
            style: roundStroke(4.5))
        }
        drawGeometricPattern(clippedBody, pattern: pattern, anchor: anchor, accentColor: accentColor)

        if roll.visible {
          var faceLayer = clippedBody
          // The clip stays on the body while the painted face rolls beneath it.
          faceLayer.translateBy(x: 0, y: anchor.cy + roll.y)
          faceLayer.scaleBy(x: 1, y: roll.scale)
          faceLayer.translateBy(x: 0, y: -anchor.cy)

          if pattern == .blush {
            let cheekSpread = (anchor.spacing / 2) * eyeSpacing * fit + 7 * eyeScale * fit
            let reach = anchor.radius / AvatarMotion.faceRadius
            for direction in [-1.0, 1.0] {
              let p = AvatarMotion.project(
                direction * cheekSpread + pose.gazeX * 3.5 * reach, yaw: pose.yaw,
                radius: anchor.radius)
              guard p.visible else { continue }
              faceLayer.fill(
                AvatarArt.ellipse(
                  anchor.cx + p.x, eyeY + 11 * eyeScale * fit,
                  7.5 * eyeScale * p.scale * fit, 4.6 * eyeScale * fit),
                with: .color(AvatarArt.blush))
            }
          }

          if style != .none {
            for placed in rig.eyes {
              let p = placed.projection
              guard p.visible else { continue }
              let side = style == .cyclops ? 1.0 : -placed.direction
              // Near eyes read a little larger as the face turns, and a pop of surprise grows both.
              let grow = AvatarMotion.perspective(p.scale) * pose.eyeScale * dotShrink * fit
              var eye = faceLayer
              eye.translateBy(x: placed.x, y: eyeY)
              if face.happy < 0.999 {
                var shape = eye
                shape.opacity = 1 - face.happy
                let squint = 1 + (1 - min(face.open, 1)) * 0.4
                let widthScale = p.scale * eyeWidth * eyeScale * grow * squint
                shape.scaleBy(x: widthScale, y: open * grow)
                drawGeometricEyeShape(
                  shape, style: style, side: side, face: face, pillHeight: pillHeight,
                  eyeInk: eyeInk)
              }
              if face.happy > 0.01 {
                var arc = eye
                arc.opacity = face.happy
                let happyBoost = style == .cyclops ? 1.35 : 1.0
                arc.scaleBy(
                  x: p.scale * eyeWidth * eyeScale * fit * happyBoost,
                  y: eyeScale * fit * happyBoost)
                arc.stroke(AvatarArt.happyEye, with: .color(eyeInk), style: roundStroke(4.5))
              }
            }
          }

          drawGeometricMouth(
            faceLayer, mouth: mouth, style: style, rig: rig, eyeScale: eyeScale, fit: fit,
            face: face, pose: pose, eyeInk: eyeInk)
          drawGeometricEyewear(
            faceLayer, eyewear: eyewear, style: style, rig: rig, eyeScale: eyeScale, fit: fit,
            ink: ink)
        }

        if finish == .ink {
          layer.stroke(
            body, with: .color(paint.wispInk),
            style: StrokeStyle(lineWidth: 3.2, lineJoin: .round))
        } else if let edge {
          layer.stroke(body, with: .color(edge), style: StrokeStyle(lineWidth: 2.2))
        }

        if headwear != .plain {
          drawGeometricHeadwear(
            layer, headwear: headwear, rig: rig, accentColor: accentColor,
            highlightColor: highlightColor, shadowColor: shadowColor)
        }
        if size >= 40 && pose.ticks > 0.01 {
          var marks = layer
          marks.opacity = min(pose.ticks, 1)
          marks.stroke(
            AvatarMotion.tickPath(level: pose.ticks, side: pose.tickSide, top: anchor.top),
            with: .color(bodyColor), style: roundStroke(4.2))
        }
        if let flairData {
          if !flairData.front.isEmpty {
            drawWispStrokes(layer, strokes: flairData.front, color: accentColor)
          }
          if !flairData.sparks.isEmpty {
            drawSparks(layer, sparks: flairData.sparks, starColor: accentColor, dotColor: accentColor)
          }
        }
        trails(front: true)
      }
    }
    drawHeldProp(root)
    if bang > 0.01 {
      var symbol = root
      symbol.opacity = AvatarMotion.smoothstep(bang)
      symbol.translateBy(x: 50, y: 80)
      symbol.rotate(by: .degrees(pose.symbolTilt))
      symbol.translateBy(x: 0, y: -30)
      symbol.scaleBy(x: 0.4 + 0.6 * bang, y: 0.4 + 0.6 * bang)
      symbol.translateBy(x: -50, y: -50)
      // The symbol stands in for the body, so a very light one keeps the body's soft edge.
      symbol.drawLayerIfTranslucent { context in
        for mark in [AvatarArt.bang, AvatarArt.circle(50, 79, 7.5)] {
          context.fill(mark, with: .color(color))
          if let edge {
            context.stroke(mark, with: .color(edge), style: StrokeStyle(lineWidth: 2.2))
          }
        }
      }
    }
  }

  private func drawGeometricBodyFill(
    _ layer: GraphicsContext, finish: AvatarFinish, accentColor: Color, highlightColor: Color,
    shadowColor: Color
  ) {
    switch finish {
    case .duotone:
      let bounds = body.boundingRect
      layer.fill(
        body,
        with: .linearGradient(
          Gradient(colors: [bodyColor, accentColor]),
          startPoint: CGPoint(x: bounds.minX, y: bounds.minY),
          endPoint: CGPoint(x: bounds.maxX, y: bounds.maxY)))
    case .soft3D:
      let bounds = body.boundingRect
      let center = CGPoint(x: bounds.minX + bounds.width * 0.34, y: bounds.minY + bounds.height * 0.28)
      let radius = max(bounds.width, bounds.height) * 0.72
      layer.fill(
        body,
        with: .radialGradient(
          Gradient(stops: [
            .init(color: highlightColor, location: 0),
            .init(color: bodyColor, location: 0.56),
            .init(color: shadowColor, location: 1),
          ]),
          center: center, startRadius: 0, endRadius: radius))
    default:
      layer.fill(body, with: .color(bodyColor))
    }
  }

  private func drawGeometricPattern(
    _ context: GraphicsContext, pattern: AvatarPattern, anchor: AvatarCatalog.Face,
    accentColor: Color
  ) {
    switch pattern {
    case .belly:
      context.fill(
        AvatarArt.ellipse(anchor.cx, 80, 28, 22), with: .color(accentColor.opacity(0.55)))
    case .stripes:
      let fill = GraphicsContext.Shading.color(accentColor.opacity(0.42))
      for y in [24.0, 48.0, 72.0] {
        context.fill(
          Path(
            roundedRect: CGRect(x: -4, y: y, width: 108, height: 9), cornerRadius: 4.5,
            style: .circular), with: fill)
      }
    case .spots:
      let fill = GraphicsContext.Shading.color(accentColor.opacity(0.48))
      for spot in [(22.0, 26.0, 7.5), (78.0, 28.0, 6.0), (18.0, 68.0, 8.5), (82.0, 70.0, 7.0), (52.0, 84.0, 6.5)] {
        context.fill(AvatarArt.circle(spot.0, spot.1, spot.2), with: fill)
      }
    case .split:
      context.fill(AvatarArt.patternSplit, with: .color(accentColor.opacity(0.65)))
    default:
      break
    }
  }

  private func drawGeometricEyeShape(
    _ shape: GraphicsContext, style: AvatarEyes, side: Double, face: AvatarMotion.Expression,
    pillHeight: Double, eyeInk: Color
  ) {
    switch style {
    case .spark:
      shape.fill(AvatarArt.spark, with: .color(eyeInk))
    case .visor:
      shape.fill(
        Path(
          roundedRect: CGRect(x: -10, y: -4.5, width: 20, height: 9), cornerRadius: 4.5,
          style: .circular), with: .color(eyeInk))
    case .round:
      shape.fill(AvatarArt.circle(0, 0, 7.5), with: .color(eyeInk))
    case .dots:
      shape.fill(AvatarArt.circle(0, 0, 4.2), with: .color(eyeInk))
    case .sleepy:
      shape.fill(AvatarArt.sleepyEyeLower, with: .color(eyeInk))
      shape.stroke(AvatarArt.sleepyEyeLid, with: .color(eyeInk), style: roundStroke(2.8))
    case .cat:
      var catCtx = shape
      if side < 0 { catCtx.scaleBy(x: -1, y: 1) }
      catCtx.fill(AvatarArt.catEye, with: .color(eyeInk))
    case .pixel:
      shape.fill(
        Path(
          roundedRect: CGRect(x: -5.5, y: -6.5, width: 11, height: 13), cornerRadius: 1,
          style: .circular), with: .color(eyeInk))
      shape.fill(Path(CGRect(x: -3, y: -4, width: 3, height: 3)), with: .color(bodyColor))
    case .cyclops:
      shape.fill(AvatarArt.circle(0, 0, 13.5), with: .color(eyeInk))
      shape.fill(AvatarArt.circle(0, 0, 7.2), with: .color(bodyColor))
      shape.fill(AvatarArt.circle(0, 0, 4.2), with: .color(eyeInk))
      shape.fill(AvatarArt.circle(-2.4, -2.4, 1.8), with: .color(bodyColor))
    default:
      var ovalCtx = shape
      ovalCtx.rotate(by: .degrees(face.tilt * side))
      ovalCtx.fill(
        Path(
          roundedRect: CGRect(x: -5.5, y: -pillHeight / 2, width: 11, height: pillHeight),
          cornerRadius: 5.5, style: .circular), with: .color(eyeInk))
    }
  }

  private func drawGeometricMouth(
    _ faceLayer: GraphicsContext, mouth: AvatarMouth, style: AvatarEyes, rig: AvatarMotion.FaceRig,
    eyeScale: Double, fit: Double, face: AvatarMotion.Expression, pose: AvatarMotion.Pose,
    eyeInk: Color
  ) {
    guard mouth != .plain, rig.center.visible else { return }
    let mouthY = rig.eyeY + (style == .cyclops ? 18 : 13.5) * eyeScale * fit
    let smileBoost = 1 + 0.14 * face.happy + 0.12 * (pose.eyeScale - 1)
    var mouthCtx = faceLayer
    mouthCtx.translateBy(x: rig.centerX, y: mouthY)
    mouthCtx.scaleBy(x: rig.center.scale * eyeScale * fit, y: eyeScale * fit)
    switch mouth {
    case .smile:
      mouthCtx.scaleBy(x: smileBoost, y: smileBoost)
      mouthCtx.stroke(AvatarArt.mouthSmile, with: .color(eyeInk), style: roundStroke(2.8))
    case .cat:
      mouthCtx.scaleBy(x: smileBoost, y: smileBoost)
      mouthCtx.stroke(AvatarArt.mouthCat, with: .color(eyeInk), style: roundStroke(2.6))
    case .o:
      mouthCtx.fill(
        AvatarArt.ellipse(0, 0, 3.6 * smileBoost, 4.6 * smileBoost), with: .color(eyeInk))
    case .mustache:
      mouthCtx.scaleBy(x: smileBoost, y: 1)
      mouthCtx.fill(AvatarArt.mouthMustache, with: .color(eyeInk))
    default:
      break
    }
  }

  private func drawGeometricEyewear(
    _ faceLayer: GraphicsContext, eyewear: AvatarEyewear, style: AvatarEyes,
    rig: AvatarMotion.FaceRig, eyeScale: Double, fit: Double, ink: Color
  ) {
    guard eyewear != .plain else { return }
    let lensScale = style == .cyclops ? eyeScale * fit * 1.25 : eyeScale * fit
    let targets =
      eyewear == .monocle && style != .cyclops ? rig.eyes.filter { $0.direction > 0 } : rig.eyes
    for placed in targets {
      let p = placed.projection
      guard p.visible else { continue }
      var lensCtx = faceLayer
      lensCtx.translateBy(x: placed.x, y: rig.eyeY)
      switch eyewear {
      case .glasses:
        lensCtx.stroke(
          AvatarArt.ellipse(0, 0, 12.5 * lensScale * p.scale, 12.5 * lensScale),
          with: .color(ink), lineWidth: 2.5)
      case .shades:
        lensCtx.scaleBy(x: p.scale * lensScale, y: lensScale)
        lensCtx.fill(AvatarArt.shadesLens, with: .color(AvatarArt.shadesFill))
        lensCtx.stroke(
          AvatarArt.shadesLens, with: .color(AvatarArt.shadesStroke),
          style: StrokeStyle(lineWidth: 2))
        lensCtx.stroke(
          AvatarArt.shadesGlint, with: .color(.white.opacity(0.38)), style: roundStroke(1.6))
      case .monocle:
        let ring = AvatarArt.ellipse(0, 0, 13 * lensScale * p.scale, 13 * lensScale)
        lensCtx.fill(ring, with: .color(AvatarArt.monocleGlass))
        lensCtx.stroke(
          ring, with: .color(AvatarArt.monocleGold), style: StrokeStyle(lineWidth: 2.6))
        var chainCtx = lensCtx
        chainCtx.scaleBy(x: p.scale * lensScale, y: lensScale)
        chainCtx.stroke(
          AvatarArt.monocleChain, with: .color(AvatarArt.monocleGold), style: roundStroke(1.8))
      case .starGlasses:
        lensCtx.scaleBy(x: p.scale * lensScale, y: lensScale)
        lensCtx.fill(AvatarArt.starLens, with: .color(AvatarArt.starGlassesFill))
        lensCtx.stroke(
          AvatarArt.starLens, with: .color(AvatarArt.starGlassesStroke),
          style: StrokeStyle(lineWidth: 2.2, lineJoin: .round))
      default:
        break
      }
    }
    guard style != .cyclops, rig.center.visible else { return }
    let cx = rig.centerX
    let cs = rig.center.scale
    let eyeY = rig.eyeY
    switch eyewear {
    case .glasses:
      var bridge = Path()
      bridge.move(to: CGPoint(x: cx - 4 * cs, y: eyeY - 2))
      bridge.addQuadCurve(
        to: CGPoint(x: cx + 4 * cs, y: eyeY - 2), control: CGPoint(x: cx, y: eyeY - 5))
      faceLayer.stroke(bridge, with: .color(ink), style: roundStroke(2.5))
    case .shades:
      var bridge = Path()
      bridge.move(to: CGPoint(x: cx - 6 * cs, y: eyeY - 5 * lensScale))
      bridge.addLine(to: CGPoint(x: cx + 6 * cs, y: eyeY - 5 * lensScale))
      faceLayer.stroke(bridge, with: .color(AvatarArt.shadesStroke), style: roundStroke(3.2))
    case .starGlasses:
      var bridge = Path()
      bridge.move(to: CGPoint(x: cx - 5 * cs, y: eyeY - 2))
      bridge.addQuadCurve(
        to: CGPoint(x: cx + 5 * cs, y: eyeY - 2), control: CGPoint(x: cx, y: eyeY - 5))
      faceLayer.stroke(bridge, with: .color(AvatarArt.starGlassesStroke), style: roundStroke(2.4))
    default:
      break
    }
  }

  private func drawGeometricHeadwear(
    _ layer: GraphicsContext, headwear: AvatarHeadwear, rig: AvatarMotion.FaceRig,
    accentColor: Color, highlightColor: Color, shadowColor: Color
  ) {
    var hat = layer
    hat.translateBy(x: rig.hatX, y: rig.hatY)
    hat.scaleBy(x: rig.hatScale, y: rig.hatScale)
    switch headwear {
    case .hat:
      hat.fill(AvatarArt.hatCrown, with: .color(AvatarArt.hatCrownColor))
      hat.fill(AvatarArt.hatBand, with: .color(AvatarArt.hatBandColor))
      hat.fill(AvatarArt.hatBrim, with: .color(AvatarArt.hatBrimColor))
    case .beanie:
      hat.fill(AvatarArt.circle(0, -25, 5.5), with: .color(accentColor))
      hat.fill(AvatarArt.beanieDome, with: .color(accentColor))
      hat.fill(AvatarArt.beanieCuff, with: .color(shadowColor))
      hat.stroke(
        AvatarArt.beanieRibs, with: .color(highlightColor.opacity(0.6)), style: roundStroke(1.6))
    case .crown:
      hat.fill(AvatarArt.crownBody, with: .color(AvatarArt.crownFill))
      hat.stroke(
        AvatarArt.crownBody, with: .color(AvatarArt.crownStroke),
        style: StrokeStyle(lineWidth: 1.6, lineJoin: .round))
      hat.fill(AvatarArt.crownBand, with: .color(AvatarArt.crownBandFill))
      hat.fill(AvatarArt.circle(0, -10, 2.6), with: .color(accentColor))
      hat.fill(AvatarArt.circle(-11, -6, 1.8), with: .color(AvatarArt.crownJewel))
      hat.fill(AvatarArt.circle(11, -6, 1.8), with: .color(AvatarArt.crownJewel))
    case .headphones:
      hat.stroke(
        AvatarArt.headphonesOuterBand, with: .color(AvatarArt.headphonesBand),
        style: roundStroke(5.5))
      hat.stroke(AvatarArt.headphonesInnerBand, with: .color(accentColor), style: roundStroke(2.2))
      hat.fill(
        Path(
          roundedRect: CGRect(x: -41, y: 18, width: 11, height: 22), cornerRadius: 5.5,
          style: .circular), with: .color(AvatarArt.headphonesCup))
      hat.fill(
        Path(
          roundedRect: CGRect(x: -39, y: 21, width: 4, height: 16), cornerRadius: 2,
          style: .circular), with: .color(accentColor))
      hat.fill(
        Path(
          roundedRect: CGRect(x: 30, y: 18, width: 11, height: 22), cornerRadius: 5.5,
          style: .circular), with: .color(AvatarArt.headphonesCup))
      hat.fill(
        Path(
          roundedRect: CGRect(x: 35, y: 21, width: 4, height: 16), cornerRadius: 2,
          style: .circular), with: .color(accentColor))
    case .sprout:
      hat.stroke(
        AvatarArt.sproutStem, with: .color(AvatarArt.sproutStemColor), style: roundStroke(3.2))
      hat.fill(AvatarArt.sproutLeafLeft, with: .color(AvatarArt.sproutLeafLeftColor))
      hat.fill(AvatarArt.sproutLeafRight, with: .color(AvatarArt.sproutLeafRightColor))
    case .halo:
      let halo = AvatarArt.ellipse(0, -19, 22, 6.2)
      hat.stroke(halo, with: .color(AvatarArt.haloOuter), style: StrokeStyle(lineWidth: 4))
      hat.stroke(
        halo, with: .color(AvatarArt.haloInner),
        style: StrokeStyle(lineWidth: 1.4))
    case .antenna:
      hat.fill(AvatarArt.antennaBase, with: .color(AvatarArt.antennaMetal))
      hat.stroke(
        AvatarArt.antennaStem, with: .color(AvatarArt.antennaMetal), style: roundStroke(3))
      let bulb = AvatarArt.circle(0, -22, 5)
      hat.fill(bulb, with: .color(AvatarArt.antennaBulb))
      hat.stroke(bulb, with: .color(AvatarArt.antennaMetal), style: StrokeStyle(lineWidth: 1.6))
      hat.fill(AvatarArt.circle(-1.5, -23.5, 1.4), with: .color(AvatarArt.antennaGlint))
    case .bow:
      hat.fill(AvatarArt.bowLeft, with: .color(AvatarArt.bowRibbon))
      hat.fill(AvatarArt.bowRight, with: .color(AvatarArt.bowRibbon))
      hat.fill(AvatarArt.circle(0, -5, 4.5), with: .color(AvatarArt.bowKnot))
    default:
      break
    }
  }
}

extension GraphicsContext {
  /// Draws `content` as one group: into an offscreen layer composited at this context's opacity when the group fades,
  /// so its overlapping parts do not show through each other, and straight into this context when it is opaque, which
  /// looks the same and skips allocating a layer every frame.
  func drawLayerIfTranslucent(_ content: (inout GraphicsContext) -> Void) {
    if opacity >= 0.999 {
      var context = self
      content(&context)
    } else {
      drawLayer(content: content)
    }
  }
}
