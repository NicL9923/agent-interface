import Foundation

/// UTF-16 code unit length checks matching JavaScript string length, browser `maxLength`,
/// and server Zod `.max()` limits.
enum Utf16Limit {
  /// Clips `value` to at most `limit` UTF-16 code units without splitting any character.
  static func clip(_ value: String, to limit: Int) -> String {
    guard value.utf16.count > limit else { return value }
    var used = 0
    var end = value.startIndex
    // Whole characters only, so an emoji or CRLF is never split.
    for index in value.indices {
      let size = value[index].utf16.count
      if used + size > limit { break }
      used += size
      end = value.index(after: index)
    }
    return String(value[..<end])
  }

  static func fits(_ value: String, _ limit: Int) -> Bool {
    value.utf16.count <= limit
  }
}
