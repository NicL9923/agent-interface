import CoreGraphics
import Foundation
@testable import AgentInterface

extension AvatarMotion {
  /// Emphasis marks: three short strokes fanning out from beside the top of the head on `side`,
  /// growing with `level`. Returned as path data in avatar units, as on the web.
  static func tickMarks(level: Double, side: Double, top: Double) -> [String] {
    func f(_ v: CGFloat) -> String { String(format: "%.2f", Double(v)) }
    return tickSegments(level: level, side: side, top: top).map { "M\(f($0.x)) \(f($0.y)) L\(f($1.x)) \(f($1.y))" }
  }
}

extension AvatarWisp {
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
}
