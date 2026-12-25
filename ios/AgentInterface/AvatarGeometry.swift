import SwiftUI

/// A minimal absolute SVG path reader (M L H V Q C Z) so artwork matches the web strings.
enum SVGPath {
  private enum Token {
    case command(Character)
    case number(Double)
  }
  static func parse(_ d: String) -> Path {
    var tokens: [Token] = []
    var number = ""
    func flush() {
      if let value = Double(number) { tokens.append(.number(value)) }
      number = ""
    }
    for character in d {
      if character.isLetter {
        flush()
        tokens.append(.command(character))
      } else if character == "-" {
        flush()
        number = "-"
      } else if character.isNumber || character == "." {
        number.append(character)
      } else {
        flush()
      }
    }
    flush()
    var path = Path()
    var index = 0
    var command: Character = "M"
    var current = CGPoint.zero
    func value() -> Double {
      guard index < tokens.count, case .number(let v) = tokens[index] else { return 0 }
      index += 1
      return v
    }
    func point() -> CGPoint {
      let x = value()
      return CGPoint(x: x, y: value())
    }
    while index < tokens.count {
      if case .command(let c) = tokens[index] {
        command = c
        index += 1
        if c == "Z" || c == "z" { path.closeSubpath() }
        continue
      }
      switch command {
      case "M":
        current = point()
        path.move(to: current)
        command = "L"
      case "L":
        current = point()
        path.addLine(to: current)
      case "H":
        current.x = value()
        path.addLine(to: current)
      case "V":
        current.y = value()
        path.addLine(to: current)
      case "Q":
        let control = point()
        current = point()
        path.addQuadCurve(to: current, control: control)
      case "C":
        let c1 = point()
        let c2 = point()
        current = point()
        path.addCurve(to: current, control1: c1, control2: c2)
      default: index += 1
      }
    }
    return path
  }
}

struct PointVector: Equatable {
  var values: [Double]
  var magnitudeSquared: Double { values.reduce(0) { $0 + $1 * $1 } }
  func mixed(with other: PointVector, _ amount: Double) -> PointVector {
    PointVector(values: zip(values, other.values).map { $0 + ($1 - $0) * amount })
  }
  var polygon: Path {
    var p = Path()
    for i in stride(from: 0, to: values.count, by: 2) {
      let point = CGPoint(x: values[i], y: values[i + 1])
      if i == 0 { p.move(to: point) } else { p.addLine(to: point) }
    }
    p.closeSubpath()
    return p
  }
}

/// Every avatar outline, with its outside sampled into 72 equal perimeter positions so any shape
/// can morph into any other without a discontinuous path replacement.
enum AvatarGeometry {
  static func svg(_ shape: AvatarShape) -> String { shape.art.path }
  /// An outline without its holes, such as a mug's handle. A shape morphs along its outside only:
  /// walking a hole after the outside would draw a line between the two.
  static func outside(_ d: String) -> String {
    guard let end = d.firstIndex(of: "Z") else { return d }
    return String(d[...end])
  }
  /// Where an avatar's face sits: its shape's anchor, or the blob's for a shape this build does not know.
  static func face(for avatar: AvatarConfig) -> AvatarCatalog.Face { avatar.drawnShape.art.face }
  static let paths = Dictionary(uniqueKeysWithValues: AvatarConfig.shapes.map { ($0, SVGPath.parse(svg($0))) })
  static let cached = Dictionary(uniqueKeysWithValues: AvatarConfig.shapes.map { ($0, points($0)) })
  /// The exact outline, holes and all, drawn whenever no morph is under way.
  static func path(_ shape: AvatarShape) -> Path { paths[shape] ?? paths[.blob]! }
  static func sampled(_ shape: AvatarShape) -> PointVector { cached[shape] ?? cached[.blob]! }
  static func points(_ shape: AvatarShape) -> PointVector { points(of: outside(svg(shape))) }
  /// The outline drawn `progress` (eased, 0 to 1) into a morph from `from`: the samples on their
  /// way, then the exact outline, holes and all, once the morph lands or when there is none.
  static func body(_ shape: AvatarShape, from: PointVector?, progress: Double) -> Path {
    guard let from, progress < 1 else { return path(shape) }
    return from.mixed(with: sampled(shape), progress).polygon
  }
  static func points(of d: String) -> PointVector {
    var all: [CGPoint] = []
    var current = CGPoint.zero
    var start = CGPoint.zero
    SVGPath.parse(d).cgPath.applyWithBlock { elementPointer in
      let element = elementPointer.pointee
      switch element.type {
      case .moveToPoint:
        current = element.points[0]
        start = current
        all.append(current)
      case .addLineToPoint:
        current = element.points[0]
        all.append(current)
      case .addQuadCurveToPoint:
        let from = current
        let control = element.points[0]
        let end = element.points[1]
        for i in 1...30 {
          let t = Double(i) / 30
          let u = 1 - t
          all.append(
            CGPoint(
              x: u * u * from.x + 2 * u * t * control.x + t * t * end.x,
              y: u * u * from.y + 2 * u * t * control.y + t * t * end.y))
        }
        current = end
      case .addCurveToPoint:
        let from = current
        let c1 = element.points[0]
        let c2 = element.points[1]
        let end = element.points[2]
        for i in 1...40 {
          let t = Double(i) / 40
          let u = 1 - t
          let a = u * u * u
          let b = 3 * u * u * t
          let c = 3 * u * t * t
          let d = t * t * t
          all.append(
            CGPoint(
              x: a * from.x + b * c1.x + c * c2.x + d * end.x,
              y: a * from.y + b * c1.y + c * c2.y + d * end.y))
        }
        current = end
      case .closeSubpath: all.append(start)
      @unknown default: break
      }
    }
    let lengths = zip(all, all.dropFirst()).map { hypot($1.x - $0.x, $1.y - $0.y) }
    let total = lengths.reduce(0, +)
    var samples: [CGPoint] = []
    // Positions only move forward along the outline, so one walk over its segments places them all.
    var segment = 0
    var sum = 0.0
    for index in 0..<72 {
      let position = total * Double(index) / 72
      while sum + lengths[segment] < position && segment < lengths.count - 1 {
        sum += lengths[segment]
        segment += 1
      }
      let t = lengths[segment] == 0 ? 0 : (position - sum) / lengths[segment]
      let a = all[segment]
      let b = all[segment + 1]
      samples.append(CGPoint(x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t))
    }
    return PointVector(values: aligned(samples).flatMap { [Double($0.x), Double($0.y)] })
  }
  /// Twice the area the points enclose: positive when they run clockwise on screen, where y grows down.
  static func signedArea(_ points: [CGPoint]) -> Double {
    var sum = 0.0
    for (point, next) in zip(points, points.dropFirst() + points.prefix(1)) {
      sum += Double(point.x * next.y - next.x * point.y)
    }
    return sum
  }
  /// The same samples, clockwise, starting at the top: the sample nearest the vertical through the
  /// middle of the shape, among those above the middle. Sample `i` of one shape moves to sample `i`
  /// of the next, so two outlines that start on different sides or run opposite ways would cross
  /// over each other mid-morph and the body would collapse to a sliver.
  static func aligned(_ points: [CGPoint]) -> [CGPoint] {
    let ordered = signedArea(points) < 0 ? Array(points.reversed()) : points
    guard !ordered.isEmpty else { return ordered }
    let cx = ordered.reduce(0.0) { $0 + Double($1.x) } / Double(ordered.count)
    let cy = ordered.reduce(0.0) { $0 + Double($1.y) } / Double(ordered.count)
    var start: Int?
    for (i, point) in ordered.enumerated() where Double(point.y) < cy {
      guard let best = start.map({ ordered[$0] }) else { start = i; continue }
      let closer = abs(Double(point.x) - cx) - abs(Double(best.x) - cx)
      // Within a millionth of a unit two samples are equally central, and the higher one starts.
      if closer < -1e-6 || (closer <= 1e-6 && point.y < best.y) { start = i }
    }
    guard let start, start > 0 else { return ordered }
    return Array(ordered[start...] + ordered[..<start])
  }
}
