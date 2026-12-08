import Foundation

/// Home sections and followed assistants, edited the same way from Settings and an assistant's
/// profile. Each edit returns a new value for the caller to save through the preferences queue.
/// An assistant belongs to at most one section, and every move keeps it that way.
extension Preferences {
  static let sectionLimit = 30
  static let sectionNameLimit = 100

  /// The section an assistant appears under on home. Older data can list it twice; home uses the first.
  func section(of botId: String) -> BotSection? { sections.first { $0.botIds.contains(botId) } }

  /// Puts an assistant in one section, or in none with a nil id, removing it from every other.
  /// Its place in a section it already sits in is kept.
  func moving(bot botId: String, toSection sectionId: String?) -> Preferences {
    var next = self
    for index in next.sections.indices where next.sections[index].id != sectionId {
      next.sections[index].botIds.removeAll { $0 == botId }
    }
    if let sectionId, let index = next.sections.firstIndex(where: { $0.id == sectionId }),
      !next.sections[index].botIds.contains(botId)
    {
      next.sections[index].botIds.append(botId)
    }
    return next
  }

  enum SectionNameCheck: Equatable {
    case valid(String)
    case invalid(String)
  }

  /// Trims and collapses internal whitespace runs (`\s+ -> " "`), matching `checkSectionName` in `src/app/preferences-editing.ts`.
  static func normalizedSectionName(_ name: String) -> String {
    name.trimmingCharacters(in: .whitespacesAndNewlines)
      .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
  }

  /// Validates a section name: non-empty, <= 100 UTF-16 code units, and unique case-insensitively
  /// without folding diacritics (so `"Café"` != `"Cafe"`), matching `src/app/preferences-editing.ts`.
  func checkSectionName(_ name: String, exceptId: String? = nil) -> SectionNameCheck {
    let trimmed = Self.normalizedSectionName(name)
    if trimmed.isEmpty { return .invalid("Enter a section name.") }
    if trimmed.utf16.count > Self.sectionNameLimit {
      return .invalid("Use \(Self.sectionNameLimit) characters or fewer.")
    }
    let lowered = trimmed.localizedLowercase
    let taken = sections.contains {
      $0.id != exceptId && $0.name.localizedLowercase == lowered
    }
    return taken ? .invalid("You already have a section called \(trimmed).") : .valid(trimmed)
  }

  /// Creates a new section and moves an assistant into it. Returns nil when the name is empty,
  /// over 100 characters, duplicates an existing section, or no more sections fit.
  func moving(bot botId: String, toNewSection name: String, id: String = UUID().uuidString) -> Preferences? {
    addingSection(named: name, id: id)?.moving(bot: botId, toSection: id)
  }

  func isFollowing(_ botId: String) -> Bool { followBots.contains(botId) }

  func settingFollow(_ botId: String, _ following: Bool) -> Preferences {
    var next = self
    next.followBots.removeAll { $0 == botId }
    if following { next.followBots.append(botId) }
    return next
  }

  var canAddSection: Bool { sections.count < Self.sectionLimit }

  /// Appends an empty section, or returns nil when the name is empty, >100 chars, duplicate, or the limit is reached.
  func addingSection(named name: String, id: String = UUID().uuidString) -> Preferences? {
    guard canAddSection, case .valid(let trimmed) = checkSectionName(name) else { return nil }
    var next = self
    next.sections.append(BotSection(id: id, name: trimmed, botIds: []))
    return next
  }

  /// Renames a section when the new name is valid (non-empty, <=100 chars, not a duplicate of another section).
  func renamingSection(_ id: String, to name: String) -> Preferences {
    guard case .valid(let trimmed) = checkSectionName(name, exceptId: id),
      let index = sections.firstIndex(where: { $0.id == id })
    else { return self }
    var next = self
    next.sections[index].name = trimmed
    return next
  }

  func removingSection(_ id: String) -> Preferences {
    var next = self
    next.sections.removeAll { $0.id == id }
    return next
  }

  /// List reordering: the sections at `offsets` move, in order, to land before `destination`.
  func movingSections(fromOffsets offsets: IndexSet, toOffset destination: Int) -> Preferences {
    var next = self
    let moved = offsets.filter { next.sections.indices.contains($0) }.map { next.sections[$0] }
    let insertAt = destination - offsets.filter { $0 < destination }.count
    next.sections = next.sections.enumerated().filter { !offsets.contains($0.offset) }.map(\.element)
    next.sections.insert(contentsOf: moved, at: min(max(insertAt, 0), next.sections.count))
    return next
  }
}

extension BotSection {
  /// A section renamed to nothing still needs a readable title.
  var displayName: String {
    let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? "Untitled section" : trimmed
  }
}
